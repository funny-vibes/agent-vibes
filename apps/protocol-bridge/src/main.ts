import fastifyCors from "@fastify/cors"
import {
  BadRequestException,
  Logger,
  type LogLevel,
  ValidationPipe,
} from "@nestjs/common"
import { NestFactory } from "@nestjs/core"
import {
  FastifyAdapter,
  NestFastifyApplication,
} from "@nestjs/platform-fastify"
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger"
import { execSync } from "child_process"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { AppModule } from "./app.module"
import type { ForwardProxyServer } from "./forward-proxy"
import { ModelRouterService } from "./llm/shared/model-router.service"
import { rotateActiveLogFileIfNeeded } from "./shared/active-log-rotation"
import { createBridgeLogStream } from "./shared/bridge-log-file"
import { resolveRuntimeBridgeMode } from "./shared/bridge-mode"
import { registerContentTypeParsers } from "./shared/content-type-parsers"
import { registerRequestHooks } from "./shared/request-hooks"

const ACTIVE_LOG_MAX_BYTES = 10 * 1024 * 1024
const ACTIVE_LOG_MAINTENANCE_INTERVAL_MS = 60_000

function startActiveLogMaintenance(logger: Logger): void {
  const activePath = process.env.AGENT_VIBES_ACTIVE_LOG_FILE?.trim()
  const previousPath = process.env.AGENT_VIBES_PREVIOUS_LOG_FILE?.trim()
  if (!activePath || !previousPath) return

  const rotate = () => {
    try {
      const rotated = rotateActiveLogFileIfNeeded({
        activePath,
        previousPath,
        maxBytes: ACTIVE_LOG_MAX_BYTES,
      })
      if (rotated) {
        logger.log(
          `Rotated active bridge log after reaching ${ACTIVE_LOG_MAX_BYTES} bytes`
        )
      }
    } catch (error) {
      logger.warn(`Failed to rotate active bridge log: ${String(error)}`)
    }
  }

  rotate()
  const timer = setInterval(rotate, ACTIVE_LOG_MAINTENANCE_INTERVAL_MS)
  timer.unref()
}

// ── Global crash guards ───────────────────────────────────────────────
// The bridge is a long-lived daemon spawned detached from the IDE
// extension host. Without these handlers a single unhandled promise
// rejection (e.g. an OAuth token refresh that rejects on a bad Claude
// account) terminates the whole process under Node's default policy,
// which the extension surfaces as "the whole extension crashed". Log the
// failure and keep serving — request-scoped errors are already rendered
// into proper HTTP/SSE error envelopes by the controllers, so a stray
// rejection escaping a non-awaited path must not be fatal.
//
// Installed at module top-level so the guards are active regardless of
// entry point (direct `main.ts` or the SEA `sea-entry.ts`, which imports
// this module).
const crashGuardLogger = new Logger("CrashGuard")

process.on("unhandledRejection", (reason: unknown) => {
  const detail =
    reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
  crashGuardLogger.error(`Unhandled promise rejection (non-fatal): ${detail}`)
})

process.on("uncaughtException", (error: Error) => {
  crashGuardLogger.error(
    `Uncaught exception (non-fatal): ${error.stack ?? error.message}`
  )
})

// ── Auto-configure NODE_EXTRA_CA_CERTS for mkcert CA ──────────────────
// Electron/Node.js does NOT read macOS System Keychain for TLS trust.
// This ensures the mkcert root CA is trusted by all Node.js HTTPS clients.
if (!process.env.NODE_EXTRA_CA_CERTS) {
  try {
    const caRoot = execSync("mkcert -CAROOT", {
      encoding: "utf-8",
      stdio: "pipe",
    }).trim()
    const caRootPem = path.join(caRoot, "rootCA.pem")
    if (fs.existsSync(caRootPem)) {
      process.env.NODE_EXTRA_CA_CERTS = caRootPem
    }
  } catch {
    // mkcert not installed or not in PATH — ignore
  }
}

async function bootstrap() {
  // ── Debug Mode ─────────────────────────────────────────────────────
  // npm run start       → quiet (warnings/errors captured in the log)
  // npm run start:debug → verbose (all levels + full file logging)
  const isDebug = process.env.LOG_DEBUG === "true"
  const nestLogLevels: LogLevel[] = isDebug
    ? ["verbose", "debug", "log", "warn", "error"]
    : ["warn", "error"]

  // ── File Logging ──────────────────────────────────────────────────
  const logDir =
    process.env.AGENT_VIBES_LOG_DIR?.trim() ||
    path.join(os.tmpdir(), "agent-vibes-logs")
  const origStdoutWrite = process.stdout.write.bind(process.stdout)
  const origStderrWrite = process.stderr.write.bind(process.stderr)
  const logStream = createBridgeLogStream(logDir, (error) => {
    // Bypass the tee: reporting a log write error through it would recurse.
    origStderrWrite(`Bridge file logging error: ${String(error)}\n`)
  })

  logStream.write(
    `\n${"=".repeat(60)}\n[${new Date().toISOString()}] Agent Vibes server starting (debug=${isDebug})\n${"=".repeat(60)}\n`
  )

  if (isDebug) {
    // Debug: tee ALL stdout to log file
    process.stdout.write = ((
      chunk: string | Uint8Array,
      ...args: unknown[]
    ): boolean => {
      logStream.write(chunk)
      return origStdoutWrite(chunk, ...(args as []))
    }) as typeof process.stdout.write
  } else {
    // Normal: only capture warnings/errors/stack traces to log file
    const ISSUE_PATTERN = /\b(WARN|ERROR|Error|Exception|FATAL|reject|fail)/i
    const STACK_PATTERN = /^\s+at\s/
    let lastWasError = false

    process.stdout.write = ((
      chunk: string | Uint8Array,
      ...args: unknown[]
    ): boolean => {
      const text =
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString()
      if (ISSUE_PATTERN.test(text)) {
        lastWasError = true
        logStream.write(chunk)
      } else if (lastWasError && STACK_PATTERN.test(text)) {
        logStream.write(chunk)
      } else {
        lastWasError = false
      }
      return origStdoutWrite(chunk, ...(args as []))
    }) as typeof process.stdout.write
  }

  // stderr always goes to log file (crash diagnostics)
  process.stderr.write = ((
    chunk: string | Uint8Array,
    ...args: unknown[]
  ): boolean => {
    logStream.write(chunk)
    return origStderrWrite(chunk, ...(args as []))
  }) as typeof process.stderr.write
  // ── End File Logging ───────────────────────────────────────────────

  const logger = new Logger("Bootstrap")
  startActiveLogMaintenance(logger)

  // Check if SSL certificates exist for HTTP/2
  // Priority: ~/.agent-vibes/certs/ (extension-generated) > apps/protocol-bridge/certs/ (mkcert)
  const agentVibesCertsDir = path.join(
    process.env.AGENT_VIBES_DATA_DIR || path.join(os.homedir(), ".agent-vibes"),
    "certs"
  )
  const certCandidates = [
    {
      cert: path.join(agentVibesCertsDir, "server.pem"),
      key: path.join(agentVibesCertsDir, "server-key.pem"),
    },
    {
      cert: path.join(__dirname, "..", "certs", "localhost.crt"),
      key: path.join(__dirname, "..", "certs", "localhost.key"),
    },
  ]
  const foundCerts = certCandidates.find(
    (c) => fs.existsSync(c.cert) && fs.existsSync(c.key)
  )
  const certPath = foundCerts?.cert
  const keyPath = foundCerts?.key
  const useHttp2 =
    certPath != null && keyPath != null && process.env.USE_HTTP2 !== "false"

  // Create Fastify adapter with HTTP/2 support
  const fastifyAdapter = new FastifyAdapter(
    useHttp2
      ? {
          logger: false,
          bodyLimit: 52428800, // 50MB
          http2: true,
          https: {
            allowHTTP1: true, // Allow HTTP/1.1 fallback (required for pf rdr on lo0)
            key: fs.readFileSync(keyPath),
            cert: fs.readFileSync(certPath),
          },
          // CRITICAL: Disable response buffering for SSE streaming
          // This ensures chunks are sent immediately to prevent Cursor timeout
          disableRequestLogging: true,
          requestIdHeader: false,
        }
      : {
          logger: false,
          bodyLimit: 52428800, // 50MB
          // CRITICAL: Disable response buffering for SSE streaming
          disableRequestLogging: true,
          requestIdHeader: false,
        }
  )

  const bridgeMode = resolveRuntimeBridgeMode()
  const isGateway = bridgeMode === "gateway"

  // Get Fastify instance BEFORE creating NestJS app
  const fastifyInstance = fastifyAdapter.getInstance()

  // Register custom content type parsers BEFORE NestJS initialization
  // This must be done before NestFactory.create() to avoid conflicts with NestJS default parsers
  registerContentTypeParsers(fastifyInstance, logger, {
    includeCursorConnectRpc: !isGateway,
  })

  // Create NestJS application
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.register(bridgeMode),
    fastifyAdapter,
    { logger: nestLogLevels }
  )
  app.enableShutdownHooks()

  // Enable CORS
  await fastifyInstance.register(fastifyCors, {
    origin: "*",
    methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
    allowedHeaders: "*",
    exposedHeaders: [
      "Location",
      "Retry-After",
      "X-Agent-Vibes-Provider",
      "X-Agent-Vibes-Realtime-Protocol",
      "X-Agent-Vibes-History-Policy",
    ],
    credentials: false,
  })

  // Register request logging hooks
  registerRequestHooks(fastifyInstance, logger, {
    includeCursorLogging: !isGateway,
  })
  if (!isGateway) {
    const { registerCursorOfficialPassthroughHook } =
      require("./protocol/cursor/cursor-official-passthrough") as {
        registerCursorOfficialPassthroughHook: (
          fastify: typeof fastifyInstance,
          log: Logger
        ) => void
      }
    registerCursorOfficialPassthroughHook(fastifyInstance, logger)
  }

  // Global validation pipe
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      skipMissingProperties: true,
      exceptionFactory: (errors) => {
        logger.error(`[ValidationPipe] Validation failed:`)
        errors.forEach((error, index) => {
          logger.error(
            `[ValidationPipe] Error ${index + 1}: property=${error.property}, ` +
              `constraints=${JSON.stringify(error.constraints)}, ` +
              `value type=${typeof error.value}`
          )
        })
        // Return default BadRequestException
        return new BadRequestException(errors)
      },
    })
  )

  // Swagger documentation (skip in SEA mode to avoid circular dep in bundled code)
  const isSea = (() => {
    try {
      return require("node:sea").isSea()
    } catch {
      return false
    }
  })()
  if (!isSea) {
    const config = new DocumentBuilder()
      .setTitle("Agent Vibes Protocol Bridge API")
      .setDescription(
        isGateway
          ? "Multi-protocol AI gateway exposing OpenAI, Anthropic, Google Gemini, MCP, and operational control surfaces."
          : "Multi-protocol AI gateway exposing OpenAI, Anthropic, Google Gemini, MCP, Cursor ConnectRPC, and operational control surfaces."
      )
      .setVersion("1.0")
      .addApiKey({ type: "apiKey", name: "x-api-key", in: "header" }, "api-key")
      .addBearerAuth(
        {
          type: "http",
          scheme: "bearer",
          description: "PROXY_API_KEY via Authorization: Bearer <key>",
        },
        "bearer"
      )
      .addApiKey(
        { type: "apiKey", name: "x-goog-api-key", in: "header" },
        "google-api-key"
      )
      .addBearerAuth(
        {
          type: "http",
          scheme: "bearer",
          description: "MCP_API_KEY (separate from PROXY_API_KEY)",
        },
        "mcp-key"
      )
      .build()

    const document = SwaggerModule.createDocument(app, config)
    SwaggerModule.setup("docs", app, document)
  }

  const port = process.env.PORT || 2026
  await app.listen(port, "0.0.0.0")

  // ── Forward Proxy (SSH remote-development mode) ───────────────────
  // Optional HTTP CONNECT proxy that lets a remote SSH host route Cursor
  // traffic back to this bridge through an `ssh -R` reverse tunnel,
  // without requiring root on the remote machine.
  //
  // Disabled when:
  //   • BRIDGE_MODE=gateway (unless FORWARD_PROXY_ENABLED=true explicitly)
  //   • FORWARD_PROXY_ENABLED=false
  //   • FORWARD_PROXY_PORT is set to "0"
  // Defaults to 127.0.0.1:18080 (loopback only) in full mode.
  const forwardProxyEnabled = isGateway
    ? process.env.FORWARD_PROXY_ENABLED === "true" &&
      process.env.FORWARD_PROXY_PORT !== "0"
    : process.env.FORWARD_PROXY_ENABLED !== "false" &&
      process.env.FORWARD_PROXY_PORT !== "0"
  let forwardProxy: ForwardProxyServer | null = null
  if (forwardProxyEnabled) {
    const forwardProxyPort = Number.parseInt(
      process.env.FORWARD_PROXY_PORT || "18080",
      10
    )
    if (Number.isFinite(forwardProxyPort) && forwardProxyPort > 0) {
      const bridgePortNumeric = Number.parseInt(String(port), 10) || 2026
      const { ForwardProxyServer: ForwardProxyServerCtor } =
        require("./forward-proxy") as {
          ForwardProxyServer: typeof ForwardProxyServer
        }
      forwardProxy = new ForwardProxyServerCtor({
        port: forwardProxyPort,
        bridgePort: bridgePortNumeric,
        bindHost: process.env.FORWARD_PROXY_BIND || "127.0.0.1",
      })
      try {
        await forwardProxy.start()
      } catch (err) {
        logger.warn(
          `Forward proxy failed to start on port ${forwardProxyPort}: ${err instanceof Error ? err.message : String(err)}`
        )
        forwardProxy = null
      }
    }
  }

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      void (async () => {
        await forwardProxy?.stop()
      })()
    })
  }

  const protocol = useHttp2 ? "https" : "http"
  const http2Status = useHttp2
    ? "ENABLED (HTTP/2 only)"
    : "DISABLED (HTTP/1.1 only)"

  // ── Startup Banner ─────────────────────────────────────────────────
  // Brand colors from design-vibes (24-bit true color ANSI)
  const c = {
    reset: "\x1b[0m",
    bold: "\x1b[1m",
    dim: "\x1b[2m",
    white: "\x1b[97m",
    // design-vibes brand palette
    red: "\x1b[38;2;242;78;30m", // #F24E1E
    orange: "\x1b[38;2;255;114;98m", // #FF7262
    purple: "\x1b[38;2;162;89;255m", // #A259FF
    blue: "\x1b[38;2;26;188;254m", // #1ABCFE
    green: "\x1b[38;2;10;207;131m", // #0ACF83
    yellow: "\x1b[38;2;255;199;0m", // #FFC700
  }
  const W = 62 // inner width (between ║ chars)
  // eslint-disable-next-line no-control-regex
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "")
  const pad = (s: string, w = W) =>
    s + " ".repeat(Math.max(0, w - strip(s).length))
  const line = (content: string) =>
    `${c.blue}║${c.reset} ${pad(content, W - 1)}${c.blue}║${c.reset}`
  const empty = line("")
  const sep = `${c.blue}╠${"═".repeat(W)}╣${c.reset}`

  const serverUrl = `${protocol}://localhost:${port}`

  // Funny Vibes ASCII Art Logo (medium size)
  const logo = [
    `${c.bold}${c.red} ██▀▀▀ ${c.orange}█  █ ${c.red}█▄  █ ${c.orange}█▄  █ ${c.red}█  █${c.reset}   ${c.bold}${c.blue}█  █ ${c.green}█ ${c.blue}██▀▀▄ ${c.green}██▀▀▀ ${c.blue}██▀▀▀${c.reset}`,
    `${c.bold}${c.red} █▀▀   ${c.orange}█  █ ${c.red}█ █ █ ${c.orange}█ █ █ ${c.red} ▀▀█${c.reset}   ${c.bold}${c.blue}▀▄▄▀ ${c.green}█ ${c.blue}█▀▀▄  ${c.green}█▀▀   ${c.blue}▀▀▀█${c.reset}`,
    `${c.bold}${c.red} ▀    ${c.orange}▀▀▀▀ ${c.red}▀  ▀▀ ${c.orange}▀  ▀▀ ${c.red}  ▀${c.reset}    ${c.bold}${c.blue} ▀▀  ${c.green}▀ ${c.blue}▀▀▀   ${c.green}▀▀▀▀  ${c.blue}▀▀▀▀${c.reset}`,
  ]

  // Get backend availability from ModelRouterService
  const modelRouter = app.get(ModelRouterService)
  const ok = `${c.green}✓${c.reset}`
  const no = `${c.red}✗${c.reset}`

  const googleStatus = modelRouter.isGoogleAvailable ? ok : no
  const openaiCompatStatus = modelRouter.isOpenaiCompatAvailable ? ok : no
  const codexStatus = modelRouter.isCodexAvailable ? ok : no

  // Determine GPT routing target
  const responsesApiMode = (() => {
    const m = (process.env.OPENAI_COMPAT_USE_RESPONSES_API || "")
      .trim()
      .toLowerCase()
    if (["always", "true", "1"].includes(m)) return "always" as const
    if (["never", "false", "0"].includes(m)) return "never" as const
    return "auto" as const
  })()

  let gptRoute = `${c.red}NOT CONFIGURED${c.reset}`
  if (modelRouter.isOpenaiCompatAvailable) {
    const modeHint =
      responsesApiMode === "always"
        ? " (Responses API)"
        : responsesApiMode === "auto"
          ? " (Auto Fallback)"
          : ""
    gptRoute = `${c.green}OpenAI-Compat${c.reset}${c.dim}${modeHint}${c.reset}`
  } else if (modelRouter.isCodexAvailable) {
    gptRoute = `${c.green}Codex${c.reset}`
  }

  console.log(`
${logo.join("\n")}

${c.blue}╔${"═".repeat(W)}╗${c.reset}
${c.blue}║${c.reset}${pad("", Math.floor((W - 30) / 2))}${c.bold}${c.blue}⚡ Agent Vibes Proxy Server ⚡${c.reset}${pad("", Math.ceil((W - 30) / 2))}${c.blue}║${c.reset}
${sep}
${empty}
${line(`${c.green}▸${c.reset} Server    ${c.bold}${c.green}${serverUrl}${c.reset}`)}
${line(`${c.green}▸${c.reset} API Docs  ${c.bold}${c.green}${serverUrl}/docs${c.reset}`)}
${line(`${c.green}▸${c.reset} Bridge    ${c.bold}${c.white}${isGateway ? "GATEWAY (API-only)" : "FULL (API + Cursor)"}${c.reset}`)}
${line(`${c.green}▸${c.reset} HTTP/2    ${c.bold}${c.white}${http2Status}${c.reset}`)}
${line(`${c.green}▸${c.reset} SSH proxy ${c.bold}${c.white}${forwardProxy ? `http://127.0.0.1:${process.env.FORWARD_PROXY_PORT || 18080}` : "DISABLED"}${c.reset}`)}
${line(`${c.green}▸${c.reset} Log Mode  ${c.bold}${c.white}${isDebug ? "DEBUG (verbose + file log)" : "NORMAL (quiet)"}${c.reset}`)}
${empty}
${sep}
${line(`${c.yellow}${c.bold}Backends${c.reset}`)}
${line(`  ${googleStatus} Google Cloud Code    ${c.dim}(Gemini + Claude)${c.reset}`)}
${line(`  ${openaiCompatStatus} OpenAI-Compatible    ${c.dim}(GPT/O-series)${c.reset} ${responsesApiMode === "always" ? `${c.yellow}[Responses API]${c.reset}` : responsesApiMode === "never" ? `${c.dim}[Chat Completions]${c.reset}` : `${c.green}[Auto Fallback]${c.reset}`}`)}
${modelRouter.isCodexAvailable ? line(`  ${codexStatus} Codex (OpenAI)       ${c.dim}(GPT/O-series reverse proxy)${c.reset}`) : line(`  ${c.dim}· Codex (OpenAI)       (covered by OpenAI-Compat)${c.reset}`)}
${empty}
${sep}
${line(`${c.yellow}${c.bold}Model Routing${c.reset}`)}
${line(`  Gemini / Claude     ${c.dim}→${c.reset}  ${c.green}Google Cloud Code${c.reset}`)}
${line(`  GPT / O-series      ${c.dim}→${c.reset}  ${gptRoute}`)}
${empty}
${sep}
${line(`${c.orange}${c.bold}API Endpoints${c.reset}`)}
${line(`  ${c.purple}POST${c.reset} /v1/responses        ${c.dim}·· OpenAI Responses API (native)${c.reset}`)}
${line(`  ${c.purple}POST${c.reset} /v1/files            ${c.dim}·· OpenAI Files API (video/files)${c.reset}`)}
${line(`  ${c.purple}POST${c.reset} /v1/messages         ${c.dim}·· Anthropic Messages API (native)${c.reset}`)}
${line(`  ${c.purple}POST${c.reset} /v1beta/models/*     ${c.dim}·· Google Gemini API (native)${c.reset}`)}
${line(`  ${c.purple}POST${c.reset} /v1/realtime/calls   ${c.dim}·· Codex Realtime Voice${c.reset}`)}
${line(`  ${c.purple}GET ${c.reset} /v1/models           ${c.dim}·· List available models${c.reset}`)}${isGateway ? "" : `\n${line(`  ${c.purple}POST${c.reset} /agent.v1.*          ${c.dim}·· Cursor gRPC endpoints${c.reset}`)}`}
${line(`  ${c.purple}GET ${c.reset} /health              ${c.dim}·· Health check${c.reset}`)}
${empty}
${c.blue}╚${"═".repeat(W)}╝${c.reset}
`)
}

bootstrap().catch((error: unknown) => {
  console.error("Failed to start server:", error)
  process.exit(1)
})
