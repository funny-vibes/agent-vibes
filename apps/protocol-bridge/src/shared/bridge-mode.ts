import * as fs from "fs"
import * as os from "os"
import * as path from "path"

export type BridgeMode = "full" | "gateway"

export const CURSOR_SESSION_LIFECYCLE_TOKEN = Symbol.for(
  "AGENT_VIBES_CURSOR_SESSION_LIFECYCLE"
)
export const CURSOR_CONNECT_STREAM_TOKEN = Symbol.for(
  "AGENT_VIBES_CURSOR_CONNECT_STREAM"
)

export interface CursorSessionCacheClearResult {
  clearedLoadedSessions: number
  clearedPersistedSessions: number
  clearedToolResultDirs: number
  warnings: string[]
}

export interface CursorSessionLifecycleHealthPort {
  getAnalyticsSummary(limit?: number): unknown
  clearAllSessionCaches(): CursorSessionCacheClearResult
}

export interface CursorRuntimeActivityHealthSnapshot {
  busySessionCount: number
  pendingRecoverySessionCount: number
  canRestartWithoutInterruptingRuns: boolean
}

export interface CursorConnectStreamHealthPort {
  getRuntimeActivitySnapshot(): CursorRuntimeActivityHealthSnapshot
}

export function getEnvFileCandidates(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  moduleDir: string = __dirname
): string[] {
  const codexHome = env.CODEX_HOME || path.join(os.homedir(), ".codex")
  return Array.from(
    new Set([
      path.resolve(cwd, "apps/protocol-bridge/.env.local"),
      path.resolve(cwd, "apps/protocol-bridge/.env"),
      path.resolve(cwd, ".env.local"),
      path.resolve(cwd, ".env"),
      path.resolve(moduleDir, "../../.env.local"),
      path.resolve(moduleDir, "../../.env"),
      path.join(codexHome, ".env.local"),
      path.join(codexHome, ".env"),
    ])
  )
}

export function resolveBridgeMode(raw?: string | null): BridgeMode {
  if (raw === undefined || raw === null) {
    return "full"
  }
  const normalized = raw.trim().toLowerCase()
  if (!normalized || normalized === "full") {
    return "full"
  }
  if (normalized === "gateway") {
    return "gateway"
  }
  throw new Error(
    `Invalid BRIDGE_MODE "${raw}". Expected one of: full, gateway`
  )
}

function readEnvKeyFromFile(filePath: string, key: string): string | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined
    const content = fs.readFileSync(filePath, "utf8")
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith("#")) continue
      const normalized = line.startsWith("export ")
        ? line.slice("export ".length).trim()
        : line
      const eqIndex = normalized.indexOf("=")
      if (eqIndex <= 0) continue
      const name = normalized.slice(0, eqIndex).trim()
      if (name !== key) continue
      let value = normalized.slice(eqIndex + 1).trim()
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }
      return value
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Resolve runtime BRIDGE_MODE before NestJS ConfigModule initializes.
 * Checks process.env first, then falls back to the same .env candidate list
 * used by ConfigModule (skipped automatically under Jest unless envFiles are
 * explicitly supplied).
 */
export function resolveRuntimeBridgeMode(
  env: NodeJS.ProcessEnv = process.env,
  envFiles?: string[]
): BridgeMode {
  if (env.BRIDGE_MODE !== undefined) {
    return resolveBridgeMode(env.BRIDGE_MODE)
  }

  const isTestEnv = env.NODE_ENV === "test" || Boolean(env.JEST_WORKER_ID)
  if (!envFiles && isTestEnv) {
    return "full"
  }

  const candidates = envFiles ?? getEnvFileCandidates(env)
  for (const candidate of candidates) {
    const fileValue = readEnvKeyFromFile(candidate, "BRIDGE_MODE")
    if (fileValue !== undefined) {
      return resolveBridgeMode(fileValue)
    }
  }

  return "full"
}

export function isGatewayMode(
  env: NodeJS.ProcessEnv = process.env,
  envFiles?: string[]
): boolean {
  return resolveRuntimeBridgeMode(env, envFiles) === "gateway"
}
