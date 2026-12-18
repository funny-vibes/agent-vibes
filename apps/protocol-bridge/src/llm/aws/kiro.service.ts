/**
 * Official Kiro CLI V3 Responses and V2 Event Stream backend.
 */

import { Injectable, Logger, OnModuleInit } from "@nestjs/common"
import { ConfigService } from "@nestjs/config"
import * as crypto from "crypto"
import { randomUUID } from "crypto"
import * as fs from "fs"
import { HttpProxyAgent } from "http-proxy-agent"
import { HttpsProxyAgent } from "https-proxy-agent"
import * as path from "path"
import { SocksProxyAgent } from "socks-proxy-agent"
import { requireOptionalExactDurableIdentifier } from "../../context/durable-identifier"
import { PersistenceService } from "../../persistence"
import type { CreateMessageDto } from "../../protocol/anthropic/dto/create-message.dto"
import type { AnthropicResponse, ContentBlock } from "../../shared/anthropic"
import {
  getAccountConfigPathCandidates,
  resolveDefaultAccountConfigPath,
} from "../../shared/protocol-bridge-paths"
import { UsageStatsService } from "../../usage"
import {
  clearAccountDisablement,
  disableAccount,
  isAccountAvailableForModel,
  isAccountDisabled,
  markAccountCooldown,
  markAccountSuccess,
  type CooldownableAccount,
} from "../shared/account-cooldown"
import {
  BackendAccountStateStore,
  type PersistedBackendAccountState,
} from "../shared/backend-account-state-store"
import {
  classifyBackendError,
  RETRY_POLICY,
  type BackendErrorClass,
} from "../shared/backend-error-class"
import {
  BackendAccountPoolUnavailableError,
  BackendApiError,
} from "../shared/backend-errors"
import {
  BackendPoolEntryState,
  BackendPoolStatus,
} from "../shared/backend-pool-status"
import {
  assertProviderPhysicalDispatch,
  isProviderAttemptRetryableError,
  ProviderAttemptRetryableError,
  runProviderPhysicalDispatch,
  type ProviderPhysicalDispatch,
} from "../shared/provider-physical-dispatch"
import {
  CLAUDE_CURSOR_DISPLAY_MODELS,
  doesModelSupportThinking,
  detectModelFamily,
  type CursorDisplayModel,
} from "../shared/model-registry"
import { resolveThinkingIntentFromDto } from "../shared/thinking-intent"
import type {
  ThinkingIntent,
  ThinkingIntentEffort,
} from "../shared/thinking-types"
import {
  pollKiroBuilderIdDeviceFlow,
  startKiroBuilderIdDeviceFlow,
  type KiroDeviceAuthSession,
  type KiroDevicePollResult,
} from "./builderid-device-flow"
import { parseKiroEventStream } from "./event-stream"
import { buildKiroCliHeaders } from "./headers"
import {
  writeKiroCliLogin,
  writeKiroIdeLogin,
  type KiroIdeExportInput,
} from "./local-export"
import {
  discoverLocalKiroTokens,
  type DiscoveredKiroToken,
} from "./local-import"
import { refreshKiroToken, type KiroAuthMethod } from "./oidc"
import { discoverKiroCliTokens } from "./cli-import"
import {
  buildKiroResponsesRequest,
  parseKiroResponsesStream,
} from "./responses"
import type { KiroAdditionalModelRequestFields } from "./protocol-types"
import {
  KIRO_ENDPOINTS,
  getKiroProfileRegion,
  type KiroEndpoint,
  type KiroPayload,
  type KiroStreamCallback,
  type KiroToolUse,
} from "./protocol-types"
import {
  getKiroUsageLimits,
  listAvailableProfileArn,
  listKiroAvailableModels,
  type KiroModelInfo,
} from "./rest-api"
import { claudeToKiro, mapKiroModel } from "./translator"
import { buildTerseLanguageAnchor } from "../shared/language-directive"

interface KiroAccount extends CooldownableAccount {
  label?: string
  source: "env" | "file"
  stateKey: string
  authMethod: KiroAuthMethod
  provider?: string
  region: string
  accessToken: string
  refreshToken: string
  expiresAt: number
  clientId?: string
  clientSecret?: string
  registrationExpiresAt?: number
  profileArn?: string
  proxyUrl?: string
  maxContextTokens?: number
  priority: number
  /** Kiro API Key (headless mode) — when set, used directly as Bearer token. */
  kiroApiKey?: string
  /** Promise guard so concurrent refreshes share one HTTP call. */
  refreshPromise?: Promise<void>
  /** Runtime-only endpoint cooldowns, keyed by model + endpoint. */
  endpointStates: Map<string, KiroEndpointCooldownState>
}

interface KiroEndpointCooldownState {
  cooldownUntil: number
  quotaExhausted: boolean
  backoffLevel: number
}

interface KiroAccountFileEntry {
  label?: string
  authMethod?: string
  region?: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  clientId?: string
  clientSecret?: string
  registrationExpiresAt?: number
  profileArn?: string
  provider?: string
  proxyUrl?: string
  maxContextTokens?: number
  priority?: number
  /** Kiro API Key (headless mode, format: ksk_xxxxxxxx) */
  kiroApiKey?: string
}

interface KiroAccountConfigFile {
  accounts?: KiroAccountFileEntry[]
}

export interface KiroSyncResult {
  synced: boolean
  imported: number
  skipped: number
  accountCount: number
  path: string
  sources: string[]
}

type KiroLocalLoginKind = "ide" | "cli"

interface KiroLocalLoginTarget {
  authMethod: KiroAuthMethod
  region: string
  stateKey?: string
  clientId?: string
  label?: string
  updatedAt?: string
}

interface KiroLocalLoginTargetsFile {
  ide?: KiroLocalLoginTarget
  cli?: KiroLocalLoginTarget
}

type PersistedKiroAccountState = PersistedBackendAccountState

export interface KiroQuotaSnapshot {
  label: string
  state: "ready" | "disabled" | "error"
  email: string | null
  subscriptionType: string | null
  usageCurrent: number | null
  usageLimit: number | null
  usagePercent: number | null
  nextResetDate: string | null
  currentOverages: number | null
  overageCharges: number | null
  overageRate: number | null
  overageCap: number | null
  error: string | null
}

const TOKEN_REFRESH_SKEW_SECONDS = 120
// Streaming generations are bounded by an inactivity (idle) watchdog plus a
// first-event deadline rather than a single absolute deadline: a long Opus
// turn (extended thinking + large output over a big context) can legitimately
// stream for many minutes while events keep flowing, and an absolute cap would
// abort it mid-stream. `STREAM_REQUEST_TIMEOUT_MS` is kept only as a generous
// backstop ceiling against a truly runaway stream.
const STREAM_REQUEST_TIMEOUT_MS = 30 * 60_000
// First-event deadline kept at the legacy absolute value so a slow first
// token (large context / server-side thinking, or a slow compaction summary)
// is never killed earlier than before; the idle deadline then takes over once
// events start flowing.
const STREAM_FIRST_CHUNK_TIMEOUT_MS = 5 * 60_000
const STREAM_IDLE_TIMEOUT_MS = 2 * 60_000
const ENDPOINT_QUOTA_BACKOFF_BASE_MS = 30_000
const ENDPOINT_QUOTA_BACKOFF_MAX_MS = 15 * 60_000
// A bounded, process-local routing map, not an upstream prompt-cache TTL.
const MAX_CONVERSATION_ACCOUNT_BINDINGS = 1024

/**
 * Per-request abort handle for a streaming Kiro generation.
 *
 * `signal` is fed to both `fetch` and the event-stream parser. The watchdog
 * behind it stays armed with the first-event deadline until the first upstream
 * event arrives, after which `noteActivity()` resets it to the idle deadline
 * on every subsequent event so an actively-streaming turn never times out.
 * `describeTimeout()` renders which deadline tripped for the error message.
 */
interface KiroStreamRequestGuard {
  signal: AbortSignal
  noteActivity(): void
  dispose(): void
  describeTimeout(): string
}

@Injectable()
export class KiroService implements OnModuleInit {
  private readonly logger = new Logger(KiroService.name)
  private accounts: KiroAccount[] = []
  private accountIndex = 0
  private accountsConfigPath: string | null = null
  private accountStateStore: BackendAccountStateStore
  private readonly conversationAccounts = new Map<string, string>()
  /**
   * Active Builder ID device-auth sessions, keyed by sessionId.  Sessions are
   * created by `startBuilderIdLogin()` and consumed by `pollBuilderIdLogin()`.
   * They are evicted automatically once their device code expires.
   */
  private readonly deviceAuthSessions = new Map<string, KiroDeviceAuthSession>()
  /** Dynamically discovered models from the Kiro API. */
  private discoveredModels: KiroModelInfo[] = []

  constructor(
    private readonly configService: ConfigService,
    private readonly persistence: PersistenceService,
    private readonly usageStats: UsageStatsService
  ) {
    this.accountStateStore = new BackendAccountStateStore(
      this.persistence,
      this.logger
    )
  }

  async onModuleInit(): Promise<void> {
    this.accounts = this.loadAllAccountsFromFile()

    const persistedStates = this.accountStateStore.loadStates("kiro")
    for (const account of this.accounts) {
      this.applyPersistedAccountState(
        account,
        persistedStates.get(account.stateKey)
      )
    }
    this.persistAccountStates()
    // Yield once so OnModuleInit is genuinely async; this lets concurrent
    // bootstrap tasks (DB warmup, account discovery in other backends) run.
    await Promise.resolve()

    this.logger.log(
      `Kiro backend initialized: ${this.accounts.length} account(s)`
    )
    // Deduplicate labels so logs and dashboard can distinguish accounts.
    this.deduplicateAccountLabels()
    for (const account of this.accounts) {
      const stateSummary = isAccountDisabled(account)
        ? `disabled (${account.disabledReason || "permanent"})`
        : account.cooldownUntil > 0 || account.modelStates.size > 0
          ? "cooldown"
          : "ready"
      this.logger.log(
        `  -> ${account.label || "unnamed"} [${account.source}]: authMethod=${account.authMethod}, region=${account.region}, state=${stateSummary}`
      )
    }
    if (this.accounts.length === 0) {
      this.logger.log(
        "No Kiro credentials configured. Add entries to data/kiro-accounts.json to enable."
      )
    }

    // Startup probe: verify token freshness + profileArn for each account.
    for (const account of this.accounts) {
      if (isAccountDisabled(account)) continue
      try {
        await this.ensureFreshToken(account)
        await this.ensureProfileArn(account)
        this.mirrorLocalLoginsIfSelected(account)
        this.logger.log(
          `  [Kiro] Startup probe OK: ${account.label || account.stateKey.slice(0, 12)} ` +
            `(token expires=${account.expiresAt ? new Date(account.expiresAt * 1000).toISOString() : "unknown"}, ` +
            `profileArn=${account.profileArn ? "resolved" : "pending"})`
        )
        // Discover available models from the first healthy account.
        if (this.discoveredModels.length === 0) {
          await this.refreshDiscoveredModels(account)
        }
      } catch (error) {
        this.logger.warn(
          `  [Kiro] Startup probe FAILED for ${account.label || account.stateKey.slice(0, 12)}: ${(error as Error).message}`
        )
      }
    }

    // Start background token refresh loop (every 15 minutes).
    this.startBackgroundRefresh()

    // Startup warmup: prime the upstream Bedrock model instance with a tiny
    // generateAssistantResponse so the first user request does not pay the
    // cold-start tax (observed ~20s first_semantic_event_ms vs ~5s warm).
    // On by default — set KIRO_WARMUP_ON_START=0 to opt out (e.g. for tight
    // quota environments where the startup probe is already enough).
    void this.maybeRunStartupWarmup()
  }

  /**
   * Best-effort startup warmup. Sends a minimal `generateAssistantResponse`
   * request per ready account so Bedrock can warm the model instance + KV
   * cache before the first real user turn arrives.
   *
   * On by default; set `KIRO_WARMUP_ON_START` to a falsy value
   * (0/false/no/off) to opt out. Failures are swallowed — warmup is purely
   * an optimization and must never block module init.
   */
  private async maybeRunStartupWarmup(): Promise<void> {
    const flag = (process.env.KIRO_WARMUP_ON_START || "").trim().toLowerCase()
    if (flag === "0" || flag === "false" || flag === "no" || flag === "off") {
      return
    }
    if (this.accounts.length === 0) return

    const warmupModel = this.discoveredModels[0]?.modelId
    if (!warmupModel) return

    // Limit warmup parallelism to one account at a time so a configuration
    // mistake (e.g. all 5 accounts down) cannot stampede.
    for (const account of this.accounts) {
      if (isAccountDisabled(account)) continue
      try {
        await this.warmupAccount(account, warmupModel)
      } catch (error) {
        this.logger.debug?.(
          `[Kiro][Warmup] account=${this.accountTag(account)} model=${warmupModel} skipped: ${(error as Error).message}`
        )
      }
    }
  }

  private async warmupAccount(
    account: KiroAccount,
    model: string
  ): Promise<void> {
    if (!this.supportsModel(model)) return
    if (!this.hasAvailableEndpointForModel(account, model, Date.now())) return

    const startedAt = Date.now()
    // Minimal DTO: no system, no tools, no thinking. The goal is purely to
    // make the upstream allocate / warm the model instance. We cap output to
    // a tiny number of tokens; Bedrock will still complete quickly.
    const dto: CreateMessageDto = {
      model,
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 8,
      stream: true,
    } as unknown as CreateMessageDto

    let firstEventAt = 0
    const callback: KiroStreamCallback = {
      onText: () => {
        if (firstEventAt === 0) firstEventAt = Date.now()
      },
      onComplete: () => {
        if (firstEventAt === 0) firstEventAt = Date.now()
      },
      onError: () => {
        if (firstEventAt === 0) firstEventAt = Date.now()
      },
    }

    // Hard cap warmup to 20s so a slow upstream cannot stall the queue.
    const abort = AbortSignal.timeout(20_000)
    await runProviderPhysicalDispatch({
      plan: {
        scope: `kiro:warmup:${account.stateKey}:${crypto.randomUUID()}`,
        backend: "kiro",
        model,
        request: dto,
      },
      signal: abort,
      maxAttempts: 1,
      execute: (dispatch) => this.callKiro(dispatch, account, callback, abort),
    })
    const totalMs = Date.now() - startedAt
    const ttfbMs = firstEventAt > 0 ? firstEventAt - startedAt : -1
    this.logger.log(
      `[Kiro][Warmup] account=${this.accountTag(account)} model=${model} ` +
        `total=${totalMs}ms ttfb=${ttfbMs >= 0 ? `${ttfbMs}ms` : "n/a"}`
    )
  }

  isAvailable(): boolean {
    return this.accounts.some((account) => !isAccountDisabled(account))
  }

  checkAvailability(): Promise<boolean> {
    return Promise.resolve(this.isAvailable())
  }

  supportsModel(model: string): boolean {
    if (!this.isAvailable()) return false
    return this.findDiscoveredModel(model) !== undefined
  }

  /**
   * Estimate the JSON request-body size (in UTF-8 bytes) that this DTO
   * will occupy on the wire AFTER translation into Kiro's
   * `conversationState` shape.
   *
   * This must be measured on the *translated* payload, not the raw
   * Anthropic DTO: the Anthropic shape carries the full tool-definition
   * array (71 CC CLI tools × full JSON schema), structured content
   * blocks, and a system-prompt array — all of which `claudeToKiro`
   * either collapses (content blocks → plain strings), drops, or moves.
   * Measured in production: a request whose Anthropic DTO serializes to
   * ~4.14 MB translates to a ~1.54 MB Kiro payload. Gating on the raw
   * DTO size (the previous behaviour) false-rejected requests that the
   * Kiro gateway would have accepted.
   *
   * profileArn is irrelevant to size (a short ARN string), so we pass a
   * representative account or omit it — the byte count is dominated by
   * message/tool content either way.
   */
  estimateWireBytes(dto: CreateMessageDto): number {
    requireOptionalExactDurableIdentifier(
      dto._conversationId,
      "Kiro wire estimate conversation key"
    )
    const account = this.accounts.find((a) => !isAccountDisabled(a))
    try {
      const selected = account ?? ({ profileArn: undefined } as KiroAccount)
      const endpoints = this.getBaseOrderedEndpoints(selected)
      const disabled =
        this.prepareAdditionalModelRequestFields(dto)?.thinking?.type ===
        "disabled"
      const endpoint = disabled
        ? endpoints.find((entry) => entry.protocol !== "responses")!
        : endpoints[0]!
      const { payload } = this.buildTransportRequest(dto, selected, endpoint)
      return Buffer.byteLength(JSON.stringify(payload), "utf-8")
    } catch {
      // Translation failed (malformed DTO). Fall back to the raw DTO
      // size so the gate still has a non-zero signal rather than
      // silently waving an unbounded request through.
      try {
        return Buffer.byteLength(JSON.stringify(dto), "utf-8")
      } catch {
        return 0
      }
    }
  }

  getConfiguredMaxContextTokens(model: string): number | undefined {
    if (!this.supportsModel(model)) return undefined
    // Check discovered model token limits first. This must use the same alias
    // mapping as supportsModel(); otherwise Cursor IDs like
    // "claude-opus-4-7-thinking" miss Kiro's "claude-opus-4.7" metadata and
    // incorrectly fall back to the generic Claude cap.
    const discovered = this.findDiscoveredModel(model)
    if (discovered?.tokenLimits?.maxInputTokens) {
      return discovered.tokenLimits.maxInputTokens
    }
    let resolved: number | undefined
    for (const account of this.accounts) {
      if (isAccountDisabled(account)) continue
      const limit = account.maxContextTokens
      if (typeof limit !== "number" || limit <= 0) continue
      resolved = resolved === undefined ? limit : Math.min(resolved, limit)
    }
    return resolved
  }

  private findDiscoveredModel(model: string): KiroModelInfo | undefined {
    const normalizedModel = model.toLowerCase().trim()
    const mappedModel = mapKiroModel(normalizedModel).toLowerCase()
    return this.discoveredModels.find((m) => {
      const discoveredId = m.modelId.toLowerCase()
      return discoveredId === normalizedModel || discoveredId === mappedModel
    })
  }

  getPublicModelIds(): string[] {
    return this.discoveredModels
      .filter((model) => model.modelId !== "auto")
      .map((model) => model.modelId)
  }

  getCursorDisplayModels(): CursorDisplayModel[] {
    return this.discoveredModels
      .filter((model) => model.modelId.toLowerCase().trim() !== "auto")
      .map((model) => {
        const modelId = model.modelId.trim()
        const mappedModelId = mapKiroModel(modelId).toLowerCase()
        const curatedModel =
          CLAUDE_CURSOR_DISPLAY_MODELS.find(
            (candidate) =>
              candidate.isThinking &&
              mapKiroModel(candidate.name).toLowerCase() === mappedModelId
          ) ||
          CLAUDE_CURSOR_DISPLAY_MODELS.find(
            (candidate) =>
              mapKiroModel(candidate.name).toLowerCase() === mappedModelId
          )

        const displayName = model.modelName.trim() || modelId
        return {
          ...(curatedModel || {
            name: modelId,
            displayName,
            shortName: displayName,
          }),
          family: detectModelFamily(modelId),
          isThinking:
            !!model.additionalModelRequestFieldsSchema ||
            doesModelSupportThinking(modelId) ||
            /thinking/i.test(`${modelId} ${model.modelName}`),
          supportsImages: model.supportedInputTypes?.includes("IMAGE"),
          contextTokenLimit: model.tokenLimits?.maxInputTokens,
          contextTokenLimitForMaxMode: model.tokenLimits?.maxInputTokens,
        }
      })
  }

  getDiscoveredModels(): KiroModelInfo[] {
    return this.discoveredModels
  }

  getPoolStatus(): BackendPoolStatus {
    const now = Date.now()
    const entries = this.accounts.map((account) => {
      const modelCooldowns = Array.from(account.modelStates.entries())
        .filter(([, state]) => state.cooldownUntil > now)
        .map(([model, state]) => ({
          model,
          cooldownUntil: state.cooldownUntil,
          quotaExhausted: state.quotaExhausted,
          backoffLevel: state.backoffLevel,
        }))
        .sort((left, right) => left.cooldownUntil - right.cooldownUntil)
      const endpointCooldowns = Array.from(account.endpointStates.entries())
        .filter(([, state]) => state.cooldownUntil > now)
        .map(([key, state]) => {
          const [model = "", endpoint = ""] = key.split("\0")
          return {
            model,
            endpoint,
            cooldownUntil: state.cooldownUntil,
            quotaExhausted: state.quotaExhausted,
            backoffLevel: state.backoffLevel,
          }
        })
        .sort((left, right) => left.cooldownUntil - right.cooldownUntil)

      let state: BackendPoolEntryState = "ready"
      if (isAccountDisabled(account)) state = "disabled"
      else if (account.cooldownUntil > now) state = "cooldown"
      else if (modelCooldowns.length > 0) state = "model_cooldown"
      else if (endpointCooldowns.length > 0) state = "degraded"

      return {
        id: account.stateKey,
        label: account.label || account.stateKey.slice(0, 12),
        state: state as BackendPoolEntryState,
        cooldownUntil: account.cooldownUntil,
        disabledAt: account.disabledAt,
        disabledReason: account.disabledReason,
        source: account.source,
        baseUrl: KIRO_ENDPOINTS[0]!.url,
        proxyUrl: account.proxyUrl,
        maxContextTokens: account.maxContextTokens,
        priority: account.priority,
        modelCooldowns,
        endpointCooldowns,
      }
    })

    return {
      backend: "kiro",
      kind: "account-pool",
      configured: this.accounts.length > 0,
      total: entries.length,
      available: entries.filter(
        (entry) =>
          entry.state === "ready" ||
          entry.state === "degraded" ||
          entry.state === "model_cooldown"
      ).length,
      ready: entries.filter((entry) => entry.state === "ready").length,
      degraded: entries.filter((entry) => entry.state === "degraded").length,
      modelCooldown: entries.filter((entry) => entry.state === "model_cooldown")
        .length,
      cooling: entries.filter((entry) => entry.state === "cooldown").length,
      disabled: entries.filter((entry) => entry.state === "disabled").length,
      unavailable: 0,
      configPath: this.accountsConfigPath,
      statePath: "~/.agent-vibes/pgdata/agent-vibes.db",
      entries,
    }
  }

  // ── Public entry points ─────────────────────────────────────────────────

  async sendClaudeMessage(
    dispatch: ProviderPhysicalDispatch<CreateMessageDto>
  ): Promise<AnthropicResponse> {
    this.requireKiroPhysicalDispatch(dispatch, "Kiro non-stream dispatch")
    const account = this.selectKiroPhysicalAccount(dispatch)
    return this.executeNonStream(dispatch, account)
  }

  async *sendClaudeMessageStream(
    dispatch: ProviderPhysicalDispatch<CreateMessageDto>,
    abortSignal?: AbortSignal
  ): AsyncGenerator<string, void, unknown> {
    this.requireKiroPhysicalDispatch(dispatch, "Kiro stream dispatch")
    const account = this.selectKiroPhysicalAccount(dispatch)
    yield* this.executeStream(dispatch, account, abortSignal)
  }

  // ── One-click sync from local Kiro / AWS SSO cache ──────────────────────

  /**
   * Discover Kiro credentials cached locally (by Kiro IDE or AWS CLI / SSO)
   * and merge them into `kiro-accounts.json`.  Returns a summary describing
   * how many accounts were imported plus the destination path so the
   * dashboard can display it.
   */
  async syncFromLocalCaches(): Promise<KiroSyncResult> {
    return this.syncDiscoveredTokens(discoverLocalKiroTokens())
  }

  async syncFromCli(): Promise<KiroSyncResult> {
    return this.syncDiscoveredTokens(discoverKiroCliTokens())
  }

  private async syncDiscoveredTokens(
    tokens: DiscoveredKiroToken[]
  ): Promise<KiroSyncResult> {
    const path = this.getAccountsFilePath()

    if (tokens.length === 0) {
      return {
        synced: false,
        imported: 0,
        skipped: 0,
        accountCount: this.readAccountsFile().length,
        path,
        sources: [],
      }
    }

    let imported = 0
    let skipped = 0
    const sources: string[] = []

    for (const token of tokens) {
      const ok = await this.upsertAccountFromDiscovered(token)
      if (ok) {
        imported += 1
        sources.push(token.sourcePath)
      } else {
        skipped += 1
      }
    }

    // Reload in-memory accounts so the next request sees the new state.
    this.reloadAccounts()

    return {
      synced: imported > 0,
      imported,
      skipped,
      accountCount: this.accounts.length,
      path,
      sources,
    }
  }

  // ── Builder ID one-click login (OAuth device flow) ──────────────────────

  /**
   * Start an AWS Builder ID device authorization session.  The dashboard
   * should immediately open the returned `verificationUriComplete` in the
   * user's browser, then poll `pollBuilderIdLogin()` until completion.
   */
  async startBuilderIdLogin(options?: {
    region?: string
    proxyUrl?: string
  }): Promise<{
    sessionId: string
    verificationUri: string
    verificationUriComplete: string
    userCode: string
    intervalMs: number
    expiresAt: number
  }> {
    this.evictExpiredDeviceSessions()

    const session = await startKiroBuilderIdDeviceFlow({
      region: options?.region,
      proxyUrl: options?.proxyUrl,
    })
    this.deviceAuthSessions.set(session.sessionId, session)
    this.logger.log(
      `[Kiro] Builder ID device flow started (session=${session.sessionId.slice(0, 8)}, userCode=${session.userCode})`
    )

    return {
      sessionId: session.sessionId,
      verificationUri: session.verificationUri,
      verificationUriComplete: session.verificationUriComplete,
      userCode: session.userCode,
      intervalMs: session.intervalMs,
      expiresAt: session.expiresAt,
    }
  }

  /**
   * Poll the OIDC token endpoint for the given session.  Returns a
   * `pending`/`slow_down` status while the user has not yet approved, or
   * `completed` once the token is issued (and persisted).
   */
  async pollBuilderIdLogin(
    sessionId: string,
    options?: { proxyUrl?: string }
  ): Promise<
    | { status: "pending"; intervalMs: number }
    | { status: "slow_down"; intervalMs: number }
    | { status: "completed"; accountCount: number; path: string }
    | { status: "expired" }
  > {
    this.evictExpiredDeviceSessions()
    const session = this.deviceAuthSessions.get(sessionId)
    if (!session) {
      return { status: "expired" }
    }

    let result: KiroDevicePollResult
    try {
      result = await pollKiroBuilderIdDeviceFlow(session, options?.proxyUrl)
    } catch (error) {
      this.deviceAuthSessions.delete(sessionId)
      throw error
    }

    if (result.status === "pending") {
      return { status: "pending", intervalMs: session.intervalMs }
    }
    if (result.status === "slow_down") {
      session.intervalMs = Math.min(60_000, session.intervalMs + 5_000)
      return { status: "slow_down", intervalMs: session.intervalMs }
    }

    // Success — persist, then evict the session.
    this.deviceAuthSessions.delete(sessionId)
    const path = this.getAccountsFilePath()
    this.upsertAccountFromBuilderId(result, session)
    this.reloadAccounts()
    return {
      status: "completed",
      accountCount: this.accounts.length,
      path,
    }
  }

  /**
   * Cancel an active device flow.  Idempotent.
   */
  cancelBuilderIdLogin(sessionId: string): boolean {
    return this.deviceAuthSessions.delete(sessionId)
  }

  // ── Force-login an existing pool account into local Kiro IDE ─────────

  private async prepareKiroLocalLogin(
    identity: {
      authMethod?: string
      region?: string
      refreshToken?: string
      accessToken?: string
      clientId?: string
      kiroApiKey?: string
      label?: string
    },
    targetName = "Kiro IDE"
  ): Promise<
    | {
        success: true
        label: string
        exportInput: KiroIdeExportInput
        account: KiroAccount
      }
    | {
        success: false
        label: string
        error: string
      }
  > {
    const account = this.findInMemoryAccount(identity)
    const label =
      account?.label || identity.label || identity.region || "Kiro account"

    if (!account) {
      return {
        success: false,
        label,
        error: "Matching Kiro account not found in the pool",
      }
    }

    if (account.authMethod === "api_key") {
      return {
        success: false,
        label,
        error: `API-key accounts cannot be pushed to the ${targetName} login (no OAuth token pair)`,
      }
    }

    await this.ensureFreshToken(account, { force: true })
    await this.ensureProfileArn(account)

    return {
      success: true,
      label,
      exportInput: {
        authMethod: account.authMethod === "social" ? "social" : "idc",
        region: account.region,
        accessToken: account.accessToken,
        refreshToken: account.refreshToken,
        expiresAt: account.expiresAt,
        profileArn: account.profileArn,
        provider: account.provider,
        clientId: account.clientId,
        clientSecret: account.clientSecret,
        registrationExpiresAt: account.registrationExpiresAt,
      },
      account,
    }
  }

  /**
   * Push an existing pool account's credentials into the local Kiro IDE login
   * cache (`~/.aws/sso/cache/kiro-auth-token.json`, plus the client
   * registration file for IdC accounts) so the desktop Kiro IDE signs in as
   * that account. This is the Kiro analogue of activating a Codex CLI account.
   *
   * The token is refreshed first (and profileArn resolved) so the IDE receives
   * a live access token rather than a possibly-expired one. API-key accounts
   * cannot be force-logged-in because the IDE login cache requires an
   * OAuth-style access/refresh token pair.
   */
  async forceLoginToKiroIde(identity: {
    authMethod?: string
    region?: string
    refreshToken?: string
    accessToken?: string
    clientId?: string
    kiroApiKey?: string
    label?: string
  }): Promise<{
    success: boolean
    label: string
    tokenPath?: string
    registrationPath?: string
    profilePath?: string
    error?: string
  }> {
    try {
      const prepared = await this.prepareKiroLocalLogin(identity)
      if (!prepared.success) return prepared

      const result = writeKiroIdeLogin(prepared.exportInput)
      this.rememberLocalLoginTarget("ide", prepared.account)

      this.logger.log(
        `[Kiro] Force-logged ${prepared.label} into local Kiro IDE (${result.tokenPath})`
      )
      return {
        success: true,
        label: prepared.label,
        tokenPath: result.tokenPath,
        registrationPath: result.registrationPath,
        profilePath: result.profilePath,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const label = identity.label || identity.region || "Kiro account"
      this.logger.warn(`[Kiro] IDE force-login failed for ${label}: ${message}`)
      return { success: false, label, error: message }
    }
  }

  /**
   * Push an existing pool account's credentials into the local Kiro CLI login
   * database. Kiro CLI currently accepts these pool credentials via its
   * `kirocli:social:token` entry; writing the IdC-shaped CLI token makes
   * `whoami` pass but chat fails with an invalid bearer token.
   */
  async forceLoginToKiroCli(identity: {
    authMethod?: string
    region?: string
    refreshToken?: string
    accessToken?: string
    clientId?: string
    kiroApiKey?: string
    label?: string
  }): Promise<{
    success: boolean
    label: string
    dbPath?: string
    tokenPath?: string
    error?: string
  }> {
    try {
      const prepared = await this.prepareKiroLocalLogin(identity, "Kiro CLI")
      if (!prepared.success) return prepared

      const result = writeKiroCliLogin(prepared.exportInput)
      this.rememberLocalLoginTarget("cli", prepared.account)

      this.logger.log(
        `[Kiro] Force-logged ${prepared.label} into local Kiro CLI (${result.dbPath}, ${result.tokenPath})`
      )
      return {
        success: true,
        label: prepared.label,
        dbPath: result.dbPath,
        tokenPath: result.tokenPath,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const label = identity.label || identity.region || "Kiro account"
      this.logger.warn(`[Kiro] CLI force-login failed for ${label}: ${message}`)
      return { success: false, label, error: message }
    }
  }

  /**
   * Locate an in-memory account by the same stable identity the dashboard and
   * `findMatchingEntryIndex` use (authMethod + region, then refresh/access
   * token, or clientId for IdC; api_key matches on the key itself).
   */
  private findInMemoryAccount(identity: {
    authMethod?: string
    region?: string
    refreshToken?: string
    accessToken?: string
    clientId?: string
    kiroApiKey?: string
  }): KiroAccount | undefined {
    const norm = (value: unknown): string =>
      typeof value === "string" ? value.trim() : ""
    const normRegion = (value: unknown): string => norm(value) || "us-east-1"
    const wantAuth: KiroAuthMethod =
      identity.authMethod === "api_key" || identity.authMethod === "apikey"
        ? "api_key"
        : identity.authMethod === "social"
          ? "social"
          : "idc"
    const wantRegion = normRegion(identity.region)
    const wantRefresh = norm(identity.refreshToken)
    const wantAccess = norm(identity.accessToken)
    const wantClient = norm(identity.clientId)
    const wantApiKey = norm(identity.kiroApiKey)

    return this.accounts.find((account) => {
      if (account.authMethod !== wantAuth) return false
      if (normRegion(account.region) !== wantRegion) return false
      if (wantAuth === "api_key") {
        return wantApiKey !== "" && wantApiKey === norm(account.kiroApiKey)
      }
      if (
        wantRefresh &&
        norm(account.refreshToken) &&
        wantRefresh === norm(account.refreshToken)
      ) {
        return true
      }
      if (
        wantAccess &&
        norm(account.accessToken) &&
        wantAccess === norm(account.accessToken)
      ) {
        return true
      }
      if (wantAuth !== "idc") return false
      return wantClient !== "" && wantClient === norm(account.clientId)
    })
  }

  // ── Quota / usage info ──────────────────────────────────────────────────

  /**
   * Fetch usage/subscription info for all active Kiro accounts.
   * Returns a snapshot array suitable for the dashboard quota panel.
   */
  async getQuotaSnapshots(): Promise<KiroQuotaSnapshot[]> {
    const results: KiroQuotaSnapshot[] = []
    for (const account of this.accounts) {
      if (isAccountDisabled(account)) {
        results.push({
          label: account.label || account.stateKey.slice(0, 12),
          state: "disabled",
          email: null,
          subscriptionType: null,
          usageCurrent: null,
          usageLimit: null,
          usagePercent: null,
          nextResetDate: null,
          currentOverages: null,
          overageCharges: null,
          overageRate: null,
          overageCap: null,
          error: account.disabledReason || "disabled",
        })
        continue
      }
      try {
        await this.ensureFreshToken(account)
        await this.ensureProfileArn(account)
        const usage = await getKiroUsageLimits({
          accessToken: account.accessToken,
          proxyUrl: account.proxyUrl,
          profileArn: account.profileArn,
          region: account.region,
          tokenType: account.authMethod === "api_key" ? "API_KEY" : undefined,
        })
        const breakdown = usage.usageBreakdownList?.[0]
        const current = breakdown?.currentUsage ?? 0
        const limit = breakdown?.usageLimit ?? 0
        const percent = limit > 0 ? Math.round((current / limit) * 100) : null
        const subType = parseSubscriptionType(
          usage.subscriptionInfo?.subscriptionTitle ||
            usage.subscriptionInfo?.subscriptionName ||
            usage.subscriptionInfo?.type ||
            ""
        )
        const email = usage.userInfo?.email || null
        let nextReset: string | null = null
        if (usage.nextDateReset) {
          const ts =
            typeof usage.nextDateReset === "number"
              ? usage.nextDateReset
              : Number.parseFloat(String(usage.nextDateReset))
          if (Number.isFinite(ts) && ts > 0) {
            nextReset = new Date(ts > 1e12 ? ts : ts * 1000).toISOString()
          }
        }
        results.push({
          label: account.label || email || account.stateKey.slice(0, 12),
          state: "ready",
          email,
          subscriptionType: subType,
          usageCurrent: current,
          usageLimit: limit,
          usagePercent: percent,
          nextResetDate: nextReset,
          currentOverages:
            typeof breakdown?.currentOveragesWithPrecision === "number"
              ? breakdown.currentOveragesWithPrecision
              : typeof breakdown?.currentOverages === "number"
                ? breakdown.currentOverages
                : null,
          overageCharges:
            typeof breakdown?.overageCharges === "number"
              ? breakdown.overageCharges
              : null,
          overageRate:
            typeof breakdown?.overageRate === "number"
              ? breakdown.overageRate
              : null,
          overageCap:
            typeof breakdown?.overageCap === "number"
              ? breakdown.overageCap
              : null,
          error: null,
        })
      } catch (error) {
        results.push({
          label: account.label || account.stateKey.slice(0, 12),
          state: "error",
          email: null,
          subscriptionType: null,
          usageCurrent: null,
          usageLimit: null,
          usagePercent: null,
          nextResetDate: null,
          currentOverages: null,
          overageCharges: null,
          overageRate: null,
          overageCap: null,
          error: (error as Error).message || "unknown error",
        })
      }
    }
    return results
  }

  // ── Manual paste fallback ───────────────────────────────────────────────

  /**
   * Parse a raw JSON paste (Kiro IDE export, AWS SSO cache file, or our own
   * `kiro-accounts.json` shape) and import any usable token entries.
   */
  importFromRawJson(raw: string): {
    imported: number
    skipped: number
    accountCount: number
    path: string
  } {
    const trimmed = (raw || "").trim()
    if (!trimmed) {
      return {
        imported: 0,
        skipped: 0,
        accountCount: this.accounts.length,
        path: this.getAccountsFilePath(),
      }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      throw new Error("Provided text is not valid JSON")
    }

    const candidates = this.flattenManualPayload(parsed)
    let imported = 0
    let skipped = 0

    for (const candidate of candidates) {
      if (this.upsertAccountFromManualEntry(candidate)) {
        imported += 1
      } else {
        skipped += 1
      }
    }

    this.reloadAccounts()
    return {
      imported,
      skipped,
      accountCount: this.accounts.length,
      path: this.getAccountsFilePath(),
    }
  }

  // ── Account loading ─────────────────────────────────────────────────────

  private loadAllAccountsFromFile(): KiroAccount[] {
    const candidates = getAccountConfigPathCandidates("kiro-accounts.json")
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue
      try {
        const content = fs.readFileSync(candidate, "utf-8")
        const data = JSON.parse(content) as KiroAccountConfigFile
        if (!data.accounts || !Array.isArray(data.accounts)) {
          continue
        }
        this.accountsConfigPath = candidate
        const records: KiroAccount[] = []
        for (const entry of data.accounts) {
          const built = this.buildAccountRecord(entry, "file")
          if (built) records.push(built)
        }
        if (records.length > 0) {
          this.logger.log(
            `Loaded ${records.length} Kiro account(s) from ${candidate}`
          )
        }
        return records
      } catch (error) {
        this.logger.warn(
          `Failed to load Kiro accounts from ${candidate}: ${(error as Error).message}`
        )
      }
    }
    return []
  }

  private buildAccountRecord(
    entry: KiroAccountFileEntry,
    source: "env" | "file"
  ): KiroAccount | null {
    const accessToken = (entry.accessToken || "").trim()
    const refreshToken = (entry.refreshToken || "").trim()
    const kiroApiKey = (entry.kiroApiKey || "").trim()

    // API Key mode: only needs kiroApiKey, no accessToken/refreshToken required.
    const isApiKey =
      entry.authMethod === "api_key" ||
      entry.authMethod === "apikey" ||
      (kiroApiKey && !refreshToken && !accessToken)

    if (!isApiKey && !accessToken && !refreshToken) {
      this.logger.warn(
        `Skipping Kiro account "${entry.label || "(unnamed)"}": both accessToken and refreshToken are empty`
      )
      return null
    }
    if (isApiKey && !kiroApiKey) {
      this.logger.warn(
        `Skipping Kiro account "${entry.label || "(unnamed)"}": authMethod=api_key but kiroApiKey is empty`
      )
      return null
    }

    const authMethod: KiroAuthMethod = isApiKey
      ? "api_key"
      : entry.authMethod === "social"
        ? "social"
        : "idc"

    if (authMethod === "idc" && (!entry.clientId || !entry.clientSecret)) {
      this.logger.warn(
        `Kiro account "${entry.label}": IdC auth needs clientId and clientSecret; refresh will fail.`
      )
    }

    // For API Key accounts, use the key itself as the stable identity for stateKey.
    const stateKeyInput =
      authMethod === "api_key" ? kiroApiKey : refreshToken || accessToken

    const stateKey = crypto
      .createHash("sha256")
      .update(authMethod)
      .update("\0")
      .update(entry.region || "")
      .update("\0")
      .update(entry.clientId || "")
      .update("\0")
      .update(stateKeyInput)
      .digest("hex")

    return {
      label: entry.label,
      source,
      stateKey,
      authMethod,
      provider: entry.provider?.trim() || undefined,
      region: (entry.region || "us-east-1").trim() || "us-east-1",
      // For API Key accounts, use the key as the access token directly.
      accessToken: authMethod === "api_key" ? kiroApiKey : accessToken,
      refreshToken,
      expiresAt: typeof entry.expiresAt === "number" ? entry.expiresAt : 0,
      clientId:
        authMethod === "idc" ? entry.clientId?.trim() || undefined : undefined,
      clientSecret:
        authMethod === "idc"
          ? entry.clientSecret?.trim() || undefined
          : undefined,
      registrationExpiresAt:
        typeof entry.registrationExpiresAt === "number"
          ? entry.registrationExpiresAt
          : undefined,
      profileArn: entry.profileArn?.trim() || undefined,
      proxyUrl: entry.proxyUrl?.trim() || undefined,
      maxContextTokens:
        typeof entry.maxContextTokens === "number" && entry.maxContextTokens > 0
          ? Math.floor(entry.maxContextTokens)
          : undefined,
      priority:
        typeof entry.priority === "number" && Number.isFinite(entry.priority)
          ? entry.priority
          : 0,
      kiroApiKey: authMethod === "api_key" ? kiroApiKey : undefined,
      cooldownUntil: 0,
      modelStates: new Map(),
      endpointStates: new Map(),
    }
  }

  // ── Account selection ──────────────────────────────────────────────────

  private resolveCooldownModel(model: string | undefined): string {
    return mapKiroModel(model || "")
  }

  /**
   * Render a stable, human-friendly identifier for log lines: prefer the
   * `(label) [stateKeyShort]` form so two accounts that share a label
   * (e.g. two Google social logins) are still distinguishable in the log.
   */
  private accountTag(account: KiroAccount): string {
    const short = account.stateKey.slice(0, 8)
    if (account.label) return `${account.label} [${short}]`
    return `account ${short}`
  }

  /**
   * Find the next available account (round-robin, cooldown-aware) WITHOUT
   * advancing the global pointer. The caller is responsible for updating
   * `accountIndex` once it commits to using the picked account.
   *
   * Selection order:
   *   1. Eligible (not in cooldown for `model`, not excluded, has at least
   *      one warm endpoint).
   *   2. Among eligible, prefer the **lowest historical backoff level** for
   *      this model — accounts that have been recently 429'd into L2/L3/L4
   *      are dropped to the back of the queue even after their cooldown
   *      expires, so the next request lands on a healthier account first.
   *      This avoids the pathological pattern where one always-stressed
   *      account (e.g. k2) keeps absorbing the first request of every turn,
   *      stealing 1-2s on a guaranteed 429 before we switch.
   *   3. Among accounts at the same backoff level, fall back to round-robin
   *      using `accountIndex + startOffset` as the starting point.
   */
  private findAvailableAccount(
    model: string,
    options?: {
      exclude?: Set<string>
      startOffset?: number
      now?: number
      protocol?: KiroEndpoint["protocol"]
    }
  ): KiroAccount | null {
    if (this.accounts.length === 0) return null
    const now = options?.now ?? Date.now()
    const exclude = options?.exclude
    const startOffset = options?.startOffset ?? 0

    // Collect every eligible account along with its rotation rank so the
    // scoring stage can break ties deterministically.
    const eligible: Array<{ account: KiroAccount; rotationRank: number }> = []
    for (let offset = 0; offset < this.accounts.length; offset++) {
      const idx =
        (this.accountIndex + startOffset + offset) % this.accounts.length
      const account = this.accounts[idx]!
      if (exclude && exclude.has(account.stateKey)) continue
      if (
        isAccountAvailableForModel(account, model, now) &&
        this.hasAvailableEndpointForModel(
          account,
          model,
          now,
          options?.protocol
        )
      ) {
        eligible.push({ account, rotationRank: offset })
      }
    }
    if (eligible.length === 0) return null

    // Score each candidate:
    //   1. Higher configured priority wins (matching AnthropicApiService)
    //   2. Lower historical backoffLevel for this model (0 if never 429'd)
    //   3. Lower rotationRank, so ties keep round-robin behaviour
    eligible.sort((a, b) => {
      if (a.account.priority !== b.account.priority) {
        return b.account.priority - a.account.priority
      }
      const aLevel = a.account.modelStates.get(model)?.backoffLevel ?? 0
      const bLevel = b.account.modelStates.get(model)?.backoffLevel ?? 0
      if (aLevel !== bLevel) return aLevel - bLevel
      return a.rotationRank - b.rotationRank
    })
    return eligible[0]!.account
  }

  private hasAvailableEndpointForModel(
    account: KiroAccount,
    model: string,
    now: number,
    protocol?: KiroEndpoint["protocol"]
  ): boolean {
    return this.getOrderedEndpoints(account, model, now).some(
      (endpoint) => protocol === undefined || endpoint.protocol === protocol
    )
  }

  private indexOfAccount(account: KiroAccount): number {
    return this.accounts.findIndex((a) => a.stateKey === account.stateKey)
  }

  /**
   * When multiple accounts share the same label, append a `#N` suffix so
   * logs and the dashboard can distinguish them.
   */
  private deduplicateAccountLabels(): void {
    const seen = new Map<string, number>()
    for (const account of this.accounts) {
      const base = account.label || "unnamed"
      const count = (seen.get(base) ?? 0) + 1
      seen.set(base, count)
      if (count > 1) {
        account.label = `${base} #${count}`
      }
    }
    // If the first occurrence also has duplicates, tag it as #1.
    for (const [base, count] of seen.entries()) {
      if (count <= 1) continue
      const first = this.accounts.find(
        (a) => a.label === base || (!a.label && base === "unnamed")
      )
      if (first) {
        first.label = `${base} #1`
      }
    }
  }

  private pickAccountOrThrow(
    model: string,
    conversationId?: string,
    protocol?: KiroEndpoint["protocol"]
  ): KiroAccount {
    if (this.accounts.length === 0) {
      throw new BackendAccountPoolUnavailableError(
        "No Kiro accounts configured",
        { backend: "kiro" }
      )
    }

    const bindingKey =
      conversationId === undefined
        ? undefined
        : JSON.stringify([model, conversationId])
    const boundKey =
      bindingKey === undefined
        ? undefined
        : this.conversationAccounts.get(bindingKey)
    const bound = this.accounts.find((account) => account.stateKey === boundKey)
    const now = Date.now()
    // Keep a usable conversation on its existing account instead of rotating
    // its prompt prefix across accounts. Cooldown/disablement still wins.
    const reusable =
      bound &&
      isAccountAvailableForModel(bound, model, now) &&
      this.hasAvailableEndpointForModel(bound, model, now, protocol)
    const picked = reusable
      ? bound
      : this.findAvailableAccount(model, { protocol })
    if (picked) {
      if (!reusable) {
        const idx = this.indexOfAccount(picked)
        if (idx >= 0) this.accountIndex = (idx + 1) % this.accounts.length
      }
      if (bindingKey !== undefined) {
        this.conversationAccounts.delete(bindingKey)
        this.conversationAccounts.set(bindingKey, picked.stateKey)
        if (
          this.conversationAccounts.size > MAX_CONVERSATION_ACCOUNT_BINDINGS
        ) {
          const oldest = this.conversationAccounts.keys().next().value!
          this.conversationAccounts.delete(oldest)
        }
      }
      return picked
    }

    const recovery = this.getEarliestRecoveryForModel(model)
    const retryAfterSeconds =
      recovery && recovery.retryAfterMs > 0
        ? Math.ceil(recovery.retryAfterMs / 1000)
        : undefined
    throw new BackendAccountPoolUnavailableError(
      "All Kiro accounts are cooling down",
      {
        backend: "kiro",
        retryAfterSeconds,
      }
    )
  }

  /**
   * Provider entry boundary: the frozen request belongs to an already-active
   * physical attempt. Account selection below is one-time preparation for
   * that attempt, never an internal account-failover loop.
   */
  private requireKiroPhysicalDispatch(
    dispatch: ProviderPhysicalDispatch<CreateMessageDto>,
    label: string
  ): Readonly<CreateMessageDto> {
    assertProviderPhysicalDispatch({
      dispatch,
      backend: "kiro",
      label,
    })
    if (dispatch.request.model !== dispatch.attempt.model) {
      throw new Error(
        `${label} request model does not match its physical attempt model`
      )
    }
    requireOptionalExactDurableIdentifier(
      dispatch.request._conversationId,
      `${label} conversation key`
    )
    return dispatch.request
  }

  private selectKiroPhysicalAccount(
    dispatch: ProviderPhysicalDispatch<CreateMessageDto>
  ): KiroAccount {
    const model = this.resolveCooldownModel(dispatch.attempt.model)
    let account: KiroAccount | undefined
    try {
      const protocol =
        this.prepareAdditionalModelRequestFields(dispatch.request)?.thinking
          ?.type === "disabled"
          ? "eventstream"
          : undefined
      account = this.pickAccountOrThrow(
        model,
        dispatch.request._conversationId,
        protocol
      )
      return account
    } catch (error) {
      throw this.toRetryableKiroPhysicalFailure(error, model, account)
    }
  }

  // ── Token refresh ───────────────────────────────────────────────────────

  /**
   * Ensure the account has a fresh access token.
   *
   * - When `force=false` (default), only refresh if the token is missing or
   *   within {@link TOKEN_REFRESH_SKEW_SECONDS} of expiry.
   * - When `force=true`, refresh unconditionally. Used after the upstream
   *   service rejects the token with 401/403 even though our local clock
   *   thinks it is still valid (the social/IdC provider may have rotated
   *   or revoked the token server-side).
   */
  private async ensureFreshToken(
    account: KiroAccount,
    options?: { force?: boolean }
  ): Promise<void> {
    // API Key accounts never need token refresh — the key is used directly.
    if (account.authMethod === "api_key") return

    const force = options?.force === true
    const nowSec = Math.floor(Date.now() / 1000)
    const needsRefresh =
      force ||
      !account.accessToken ||
      (account.expiresAt > 0 &&
        nowSec >= account.expiresAt - TOKEN_REFRESH_SKEW_SECONDS)
    if (!needsRefresh) return

    if (account.refreshPromise) {
      await account.refreshPromise
      return
    }

    const refreshTask = (async () => {
      if (!account.refreshToken) {
        throw new Error("Kiro account has no refreshToken")
      }
      try {
        const result = await refreshKiroToken({
          authMethod: account.authMethod,
          refreshToken: account.refreshToken,
          clientId: account.clientId,
          clientSecret: account.clientSecret,
          region: account.region,
          proxyUrl: account.proxyUrl,
        })
        const previousCredentials = {
          accessToken: account.accessToken,
          refreshToken: account.refreshToken,
        }
        account.accessToken = result.accessToken
        account.refreshToken = result.refreshToken
        account.expiresAt = result.expiresAt
        if (result.profileArn) {
          account.profileArn = result.profileArn
        }
        // Persist to disk so next restart has fresh token.
        this.persistTokenToDisk(account, previousCredentials)
        this.mirrorLocalLoginsIfSelected(account)
        this.logger.log(
          `[Kiro] Refreshed access token for ${account.label || account.stateKey.slice(0, 12)} (expiresAt=${account.expiresAt})`
        )
      } catch (refreshError) {
        // Refresh failed (e.g. one-time refresh token already used).
        // Fallback: try to re-read from local AWS SSO cache, but only
        // accept tokens whose authMethod matches the current account so
        // we never marry a Builder ID registration to a Google/GitHub
        // social token (or vice-versa).
        this.logger.warn(
          `[Kiro] Token refresh failed for ${account.label || account.stateKey.slice(0, 12)}: ${(refreshError as Error).message}; trying local cache fallback`
        )
        const tokens = discoverLocalKiroTokens()
        const sameMethod = tokens.filter(
          (t) => t.authMethod === account.authMethod
        )
        const fresh =
          sameMethod.find(
            (t) => t.accessToken && t.accessToken !== account.accessToken
          ) || sameMethod[0]
        if (fresh && fresh.accessToken) {
          account.accessToken = fresh.accessToken
          account.refreshToken = fresh.refreshToken
          account.expiresAt = fresh.expiresAt
          if (account.authMethod === "idc") {
            if (fresh.clientId) account.clientId = fresh.clientId
            if (fresh.clientSecret) account.clientSecret = fresh.clientSecret
          } else {
            // Social accounts must not carry idc credentials, regardless of
            // what we fished out of the cache directory.
            account.clientId = undefined
            account.clientSecret = undefined
          }
          if (fresh.profileArn) account.profileArn = fresh.profileArn
          this.persistTokenToDisk(account)
          this.logger.log(
            `[Kiro] Recovered ${account.authMethod} token from local cache for ${account.label || account.stateKey.slice(0, 12)}`
          )
        } else {
          // No working fallback. If the provider permanently rejected the
          // refresh credentials, disable the account so a later physical
          // attempt selects a different eligible account and background
          // refresh stops hammering it.
          this.disableAccountIfPermanentAuthFailure(account, refreshError)
          throw refreshError
        }
      }
    })()
    account.refreshPromise = refreshTask
    try {
      await refreshTask
    } finally {
      account.refreshPromise = undefined
    }
  }

  private async ensureProfileArn(account: KiroAccount): Promise<void> {
    // API Key accounts do not use profileArn.
    if (account.authMethod === "api_key") return
    if (account.profileArn) return

    // Resolve a missing profile through the CLI management operation on
    // transient failures (network / 5xx / 429), then fall back to a token
    // refresh whose response may carry the profileArn (social accounts).
    // IdC/Enterprise accounts get their ARN from ListAvailableProfiles; the
    // upstream rejects generateAssistantResponse with HTTP 400
    // "profileArn is required" when it is missing, so resolving it here is
    // mandatory, not best-effort.
    const MAX_ATTEMPTS = 3
    let backoffMs = 200
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        const arn = await listAvailableProfileArn({
          accessToken: account.accessToken,
          proxyUrl: account.proxyUrl,
          region: account.region,
        })
        if (arn) {
          account.profileArn = arn
          this.persistAccountStates()
          // Cache to disk too so a restart skips re-resolution.
          this.persistTokenToDisk(account)
          this.logger.log(
            `[Kiro] Resolved profileArn for ${account.label || account.stateKey.slice(0, 12)}`
          )
          return
        }
        // Empty profile list is authoritative — stop retrying and try the
        // refresh fallback below.
        break
      } catch (error) {
        const message = (error as Error).message
        const isTransient =
          /HTTP 5\d\d|HTTP 429/.test(message) || !/HTTP \d/.test(message)
        if (!isTransient || attempt === MAX_ATTEMPTS) {
          this.logger.debug?.(
            `[Kiro] ListAvailableProfiles failed for ${account.label || ""}: ${message}`
          )
          break
        }
        await new Promise((resolve) => setTimeout(resolve, backoffMs))
        backoffMs *= 2
      }
    }

    // Fallback: a forced token refresh may return profileArn (social).
    if (account.refreshToken) {
      try {
        await this.ensureFreshToken(account, { force: true })
        if (account.profileArn) {
          this.persistAccountStates()
          this.logger.log(
            `[Kiro] Resolved profileArn via refresh for ${account.label || account.stateKey.slice(0, 12)}`
          )
        }
      } catch (error) {
        this.logger.debug?.(
          `[Kiro] profileArn refresh fallback failed for ${account.label || ""}: ${(error as Error).message}`
        )
      }
    }
  }

  // ── Endpoint helpers ────────────────────────────────────────────────────

  private getBaseOrderedEndpoints(account: KiroAccount): KiroEndpoint[] {
    const region = getKiroProfileRegion(account.profileArn, account.region)
    return KIRO_ENDPOINTS.map((endpoint) => ({
      ...endpoint,
      url: endpoint.url.replace(".us-east-1.", `.${region}.`),
    }))
  }

  private getOrderedEndpoints(
    account: KiroAccount,
    model?: string,
    now: number = Date.now()
  ): KiroEndpoint[] {
    const endpoints = this.getBaseOrderedEndpoints(account)
    if (!model) return endpoints
    return endpoints.filter((endpoint) =>
      this.isEndpointAvailableForModel(account, endpoint, model, now)
    )
  }

  private endpointCooldownKey(endpoint: KiroEndpoint, model: string): string {
    return `${model}\0${endpoint.name}`
  }

  private isEndpointAvailableForModel(
    account: KiroAccount,
    endpoint: KiroEndpoint,
    model: string,
    now: number = Date.now()
  ): boolean {
    const key = this.endpointCooldownKey(endpoint, model)
    const state = account.endpointStates.get(key)
    if (!state) return true
    if (state.cooldownUntil > now) return false
    if (state.cooldownUntil > 0) {
      account.endpointStates.set(key, {
        ...state,
        cooldownUntil: 0,
      })
    }
    return true
  }

  private getActiveEndpointCooldownUntil(
    account: KiroAccount,
    endpoint: KiroEndpoint,
    model: string,
    now: number = Date.now()
  ): number {
    const key = this.endpointCooldownKey(endpoint, model)
    const state = account.endpointStates.get(key)
    if (!state) return 0
    if (state.cooldownUntil > now) return state.cooldownUntil
    if (state.cooldownUntil > 0) {
      account.endpointStates.set(key, {
        ...state,
        cooldownUntil: 0,
      })
    }
    return 0
  }

  private getEarliestRecoveryForModel(
    model: string
  ): { earliestRecovery: number; retryAfterMs: number } | null {
    const now = Date.now()
    let earliest = Infinity

    for (const account of this.accounts) {
      if (isAccountDisabled(account)) continue

      const globalOrModelRecovery = Math.max(
        account.cooldownUntil > now ? account.cooldownUntil : 0,
        account.modelStates.get(model)?.cooldownUntil ?? 0
      )
      const activeEndpointRecoveries = this.getBaseOrderedEndpoints(account)
        .map((endpoint) =>
          this.getActiveEndpointCooldownUntil(account, endpoint, model, now)
        )
        .filter((cooldownUntil) => cooldownUntil > now)
      const allEndpointsCooling =
        activeEndpointRecoveries.length ===
        this.getBaseOrderedEndpoints(account).length
      const endpointRecovery = allEndpointsCooling
        ? Math.min(...activeEndpointRecoveries)
        : 0
      const accountRecovery = Math.max(globalOrModelRecovery, endpointRecovery)

      if (accountRecovery <= now) {
        return null
      }
      earliest = Math.min(earliest, accountRecovery)
    }

    if (earliest === Infinity) return null
    return {
      earliestRecovery: earliest,
      retryAfterMs: Math.max(0, earliest - now),
    }
  }

  private markEndpointCooldown(
    account: KiroAccount,
    endpoint: KiroEndpoint,
    model: string,
    retryAfterHeader?: string
  ): void {
    const key = this.endpointCooldownKey(endpoint, model)
    const existing = account.endpointStates.get(key)
    const backoffLevel = existing?.backoffLevel ?? 0
    const delayMs = retryAfterHeader
      ? parseEndpointRetryAfterMs(
          retryAfterHeader,
          ENDPOINT_QUOTA_BACKOFF_BASE_MS
        )
      : nextEndpointQuotaCooldown(backoffLevel)

    account.endpointStates.set(key, {
      cooldownUntil: Date.now() + delayMs,
      quotaExhausted: true,
      backoffLevel: backoffLevel + 1,
    })

    this.logger.warn(
      `[Kiro] Endpoint ${endpoint.name} 429 for ${this.accountTag(account)} ` +
        `model=${model}; endpoint cooldown ${formatEndpointDuration(delayMs)} ` +
        `(backoff L${backoffLevel + 1}); next physical attempt will reselect`
    )
  }

  private markEndpointSuccess(
    account: KiroAccount,
    endpoint: KiroEndpoint,
    model: string
  ): void {
    account.endpointStates.delete(this.endpointCooldownKey(endpoint, model))
  }

  private markAccountQuotaCooldownIfEndpointsExhausted(
    account: KiroAccount,
    model: string,
    retryAfterHeader?: string
  ): boolean {
    if (this.hasAvailableEndpointForModel(account, model, Date.now())) {
      return false
    }

    markAccountCooldown(
      account,
      429,
      model,
      retryAfterHeader,
      this.accountTag(account)
    )
    this.persistAccountStates()
    this.logger.warn(
      `[Kiro] All endpoints are cooling for ${this.accountTag(account)} ` +
        `model=${model}; skipping this account until quota recovery`
    )
    return true
  }

  private buildProxyDispatcher(account: KiroAccount): unknown {
    const proxyUrl = account.proxyUrl
    if (!proxyUrl) return undefined
    try {
      const url = new URL(proxyUrl)
      if (
        url.protocol === "socks:" ||
        url.protocol === "socks4:" ||
        url.protocol === "socks5:"
      ) {
        return new SocksProxyAgent(proxyUrl)
      }
      if (url.protocol === "http:") return new HttpProxyAgent(proxyUrl)
      if (url.protocol === "https:") return new HttpsProxyAgent(proxyUrl)
    } catch {
      // ignore
    }
    return undefined
  }

  // ── Core call ───────────────────────────────────────────────────────────

  /**
   * Resolve the per-request `additionalModelRequestFields` we want the
   * Kiro backend to honour for this DTO.
   *
   * Background: the Kiro `claude-opus-4.7` family advertises (via
   * `ListAvailableModels.additionalModelRequestFieldsSchema`) a
   * `thinking: { type: "adaptive" | "disabled", display: ... }` knob plus
   * an `output_config.effort` knob. When the wire payload omits the field,
   * the backend falls back to its model default — which on Opus 4.7 means
   * adaptive thinking with summarized display. Empirically that adds 5–40
   * seconds of `reasoningContentEvent` frames before any tool/assistant
   * output even on trivial tool continuations, dominating turn latency.
   *
   * We translate the bridge-internal `ThinkingIntent` (built upstream from
   * the Cursor request and/or `dto.thinking`) into the wire shape Kiro
   * accepts, so callers who explicitly disabled thinking get a true
   * non-thinking call instead of silently falling back to Opus 4.7's
   * default adaptive mode.
   *
   * Returns `undefined` when no override is needed (caller wants the
   * model default). Callers that want a non-thinking call must pass an
   * intent of `{ mode: "disabled" }` upstream.
   */
  private prepareAdditionalModelRequestFields(
    dto: CreateMessageDto
  ): KiroAdditionalModelRequestFields | undefined {
    const intent = resolveThinkingIntentFromDto(dto)
    if (!intent) return undefined
    if (intent.mode === "disabled") {
      const schema = this.findDiscoveredModel(
        dto.model
      )?.additionalModelRequestFieldsSchema
      const props = schema?.properties as
        | {
            reasoning?: { properties?: { effort?: { enum?: unknown[] } } }
            thinking?: { properties?: { type?: { enum?: unknown[] } } }
          }
        | undefined
      if (props?.reasoning?.properties?.effort?.enum?.includes("none")) {
        return { output_config: { effort: "none" } }
      }
      const types = props?.thinking?.properties?.type?.enum
      if (Array.isArray(types) && !types.includes("disabled")) {
        throw new BackendApiError(
          `Kiro model ${dto.model} does not support disabling thinking`,
          {
            backend: "kiro",
            statusCode: 400,
            errorClass: "request_shape_invalid",
          }
        )
      }
    }
    const fields = this.intentToKiroFields(intent)
    const display = dto.thinking?.display
    if (
      fields?.thinking &&
      (display === "omitted" || display === "summarized")
    ) {
      fields.thinking.display = display
    }
    return fields
  }

  private intentToKiroFields(
    intent: ThinkingIntent
  ): KiroAdditionalModelRequestFields | undefined {
    switch (intent.mode) {
      case "disabled":
        return { thinking: { type: "disabled", display: "omitted" } }
      case "adaptive": {
        const out: KiroAdditionalModelRequestFields = {
          thinking: { type: "adaptive", display: "summarized" },
        }
        const effort = this.normalizeKiroEffort(intent.effort)
        if (effort) out.output_config = { effort }
        return out
      }
      case "explicit_effort": {
        const effort = this.normalizeKiroEffort(intent.effort)
        const out: KiroAdditionalModelRequestFields = {
          thinking: { type: "adaptive", display: "summarized" },
        }
        if (effort) out.output_config = { effort }
        return out
      }
      case "explicit_budget":
        // Kiro accepts effort levels rather than `budget_tokens`. Preserve
        // Cursor's budget semantics by projecting the token budget onto the
        // same ordered levels used by its reasoning selector.
        return {
          thinking: { type: "adaptive", display: "summarized" },
          output_config: {
            effort: this.convertKiroBudgetToEffort(intent.budgetTokens),
          },
        }
      default:
        return undefined
    }
  }

  private normalizeKiroEffort(
    effort: ThinkingIntentEffort | undefined
  ): "low" | "medium" | "high" | "xhigh" | "max" | undefined {
    switch (effort) {
      case "minimal":
      case "low":
        return "low"
      case "medium":
        return "medium"
      case "high":
        return "high"
      case "xhigh":
        return "xhigh"
      case "max":
      case "ultra":
        return "max"
      default:
        return undefined
    }
  }

  private convertKiroBudgetToEffort(
    budgetTokens: number
  ): "low" | "medium" | "high" | "xhigh" | "max" {
    if (budgetTokens <= 1024) return "low"
    if (budgetTokens <= 8192) return "medium"
    if (budgetTokens <= 24576) return "high"
    if (budgetTokens <= 32768) return "xhigh"
    return "max"
  }

  /**
   * Classify a Kiro runtime non-2xx response into the unified
   * BackendErrorClass taxonomy. Reads the structured `reason` field
   * from the JSON body (a stable upstream enum) ahead of any prose
   * matching, so this classifier survives upstream rephrasing.
   *
   * See backend-error-class.ts for the cross-provider taxonomy and
   * downstream retry policy.
   */
  private classifyKiroResponseError(
    status: number,
    responseText: string
  ): { errorClass: BackendErrorClass; maxTokens?: number } {
    if (status === 401 || status === 403) {
      return { errorClass: "auth_failed" }
    }
    if (status === 429) {
      return { errorClass: "rate_limited" }
    }
    if (status >= 500 && status < 600) {
      return { errorClass: "transient_5xx" }
    }
    if (status !== 400) {
      return { errorClass: "unknown" }
    }

    // 400: dispatch on the structured `reason` enum first.
    let reason: string | undefined
    try {
      const parsed = JSON.parse(responseText) as Record<string, unknown>
      const candidate = typeof parsed.reason === "string" ? parsed.reason : ""
      if (candidate) reason = candidate
    } catch {
      // body wasn't JSON; fall through to prose match.
    }

    if (reason === "CONTENT_LENGTH_EXCEEDS_THRESHOLD") {
      return {
        errorClass: "context_length_exceeded",
        // Kiro doesn't return the actual / max numbers — its reject is
        // wire-byte based (~2.15 MB JSON body), not token based, and
        // the upstream error body carries no counters. The Anthropic
        // envelope renderer (formatAnthropicMessage) emits the bare
        // "prompt is too long" string in that case, which CC CLI still
        // matches via its case-insensitive substring check at
        // services/api/errors.ts:564 — the precise N/M numbers are
        // only used by the reactive-compact gap math, which falls back
        // to a heuristic step when the numbers are missing.
        maxTokens: undefined,
      }
    }

    // No structured enum — last-resort classification on prose. Tools
    // / schema / validation are bridge-debuggable shape problems; the
    // rest are generic 4xx that we don't auto-recover.
    if (
      /toolconfig|tool_config_missing|tool config|schema|validation/i.test(
        responseText
      )
    ) {
      return { errorClass: "tool_schema_invalid" }
    }
    // Defense in depth: if `reason` was missing but the prose still
    // describes a length error, classify it correctly.
    if (
      /input is too long|input content length exceeds|exceeds threshold|prompt is too long/i.test(
        responseText
      )
    ) {
      return { errorClass: "context_length_exceeded" }
    }
    return { errorClass: "request_shape_invalid" }
  }

  /**
   * Tag a parser-side stream failure with the unified BackendError
   * taxonomy so the router / fallback layer can act on it.
   *
   * The "Kiro stream closed without producing any assistant content"
   * case (event-stream.ts) is a real, observed failure mode where AWS
   * closes the connection cleanly mid-flight on long compaction
   * summary requests. Without an explicit class tag the surrounding
   * catch site re-throws a bare Error which `classifyBackendError`
   * maps to `unknown` — that class disables both same-account retry
   * and cross-backend fallback in RETRY_POLICY, so the request would
   * dead-end here. Tagging it as `transient_5xx` matches its
   * semantics (upstream produced no useful response) and unlocks the
   * retry / fallback ladder.
   *
   * Non-empty-stream errors are passed through unchanged — the caller
   * sees the original error type and message.
   */
  private tagKiroStreamParseError(error: unknown): unknown {
    if (
      error instanceof Error &&
      !(error instanceof BackendApiError) &&
      (error.message.startsWith("Kiro stream closed without producing") ||
        error.message.startsWith("Kiro event stream") ||
        error.message.startsWith("Kiro Responses stream"))
    ) {
      return new BackendApiError(error.message, {
        backend: "kiro",
        statusCode: 502,
        errorClass: "transient_5xx",
      })
    }
    return error
  }

  /**
   * Detect whether an error is an AbortError thrown by fetch() when the
   * AbortSignal fires. Node's undici throws a DOMException with name
   * "AbortError", while older environments may throw a plain Error with
   * "aborted" in the message.
   */
  private isAbortError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false
    const e = error as { name?: string; code?: string; message?: string }
    if (e.name === "AbortError") return true
    if (e.code === "ABORT_ERR") return true
    if (e.name === "TimeoutError") return true
    if (/abort/i.test(e.message ?? "")) return true
    return false
  }

  private resolveEnvTimeoutMs(envName: string, fallbackMs: number): number {
    const raw = (process.env[envName] || "").trim()
    if (!raw) return fallbackMs
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed <= 0) {
      this.logger.warn(`[Kiro] Ignoring invalid ${envName}=${raw}`)
      return fallbackMs
    }
    return Math.max(1_000, Math.floor(parsed))
  }

  private resolveStreamRequestTimeoutMs(): number {
    return this.resolveEnvTimeoutMs(
      "KIRO_STREAM_REQUEST_TIMEOUT_MS",
      STREAM_REQUEST_TIMEOUT_MS
    )
  }

  private resolveStreamFirstChunkTimeoutMs(): number {
    return this.resolveEnvTimeoutMs(
      "KIRO_STREAM_FIRST_CHUNK_TIMEOUT_MS",
      STREAM_FIRST_CHUNK_TIMEOUT_MS
    )
  }

  private resolveStreamIdleTimeoutMs(): number {
    return this.resolveEnvTimeoutMs(
      "KIRO_STREAM_IDLE_TIMEOUT_MS",
      STREAM_IDLE_TIMEOUT_MS
    )
  }

  private createStreamRequestGuard(
    externalSignal?: AbortSignal
  ): KiroStreamRequestGuard {
    const firstChunkMs = this.resolveStreamFirstChunkTimeoutMs()
    const idleMs = this.resolveStreamIdleTimeoutMs()
    const ceilingMs = this.resolveStreamRequestTimeoutMs()

    // Inactivity watchdog: armed with the first-event deadline up front
    // (covers connect / time-to-first-token), then reset to the idle
    // deadline on every upstream event via noteActivity().
    const idleController = new AbortController()
    let idleTimer: NodeJS.Timeout | undefined
    let receivedFirstChunk = false
    let idleFired = false

    const armIdle = (ms: number): void => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        idleFired = true
        idleController.abort(
          new DOMException(
            receivedFirstChunk
              ? `Kiro stream idle for ${idleMs}ms`
              : `Kiro stream produced no event within ${firstChunkMs}ms`,
            "TimeoutError"
          )
        )
      }, ms)
      // Never let the watchdog keep the event loop alive on its own.
      idleTimer.unref?.()
    }
    armIdle(firstChunkMs)

    const ceilingSignal = AbortSignal.timeout(ceilingMs)
    const signals: AbortSignal[] = [ceilingSignal, idleController.signal]
    if (externalSignal) signals.push(externalSignal)

    return {
      signal: AbortSignal.any(signals),
      noteActivity(): void {
        if (idleFired) return
        receivedFirstChunk = true
        armIdle(idleMs)
      },
      dispose(): void {
        if (idleTimer) {
          clearTimeout(idleTimer)
          idleTimer = undefined
        }
      },
      describeTimeout(): string {
        if (idleFired) {
          return receivedFirstChunk
            ? `no events for ${idleMs}ms (idle timeout)`
            : `no first event within ${firstChunkMs}ms`
        }
        return `the ${ceilingMs}ms absolute ceiling`
      },
    }
  }

  private isTimeoutAbort(error: unknown, signal?: AbortSignal): boolean {
    const reason: unknown = signal?.reason
    if (reason && typeof reason === "object") {
      const name = (reason as { name?: string }).name
      if (name === "TimeoutError") return true
    }
    if (reason instanceof Error && /timeout/i.test(reason.message)) return true
    if (typeof reason === "string" && /timeout/i.test(reason)) return true

    if (error && typeof error === "object") {
      const e = error as { name?: string; message?: string }
      if (e.name === "TimeoutError") return true
      if (/timeout/i.test(e.message ?? "")) return true
    }
    return false
  }

  /**
   * Extract a human-readable abort reason from the error or signal.
   */
  private extractAbortReason(
    error: unknown,
    abortSignal?: AbortSignal
  ): string {
    // AbortSignal.reason is the value passed to controller.abort(reason)
    const signalReason: unknown = abortSignal?.reason
    if (signalReason instanceof Error) return signalReason.message
    if (typeof signalReason === "string") return signalReason
    const errorMessage = (error as Error)?.message
    if (errorMessage) return errorMessage
    return "unknown abort reason"
  }

  private buildTransportRequest(
    dto: CreateMessageDto,
    account: KiroAccount,
    endpoint: KiroEndpoint
  ) {
    if (endpoint.protocol === "responses") {
      return buildKiroResponsesRequest(
        dto,
        account.profileArn,
        this.prepareAdditionalModelRequestFields(dto)
      )
    }
    const payload = this.buildKiroPayload(dto, account)
    payload.conversationState.currentMessage.userInputMessage.origin =
      endpoint.origin
    return { payload, reverseToolMap: new Map<string, string>() }
  }

  private buildKiroPayload(
    dto: CreateMessageDto,
    account: KiroAccount
  ): KiroPayload {
    const fields = this.prepareAdditionalModelRequestFields(dto)
    const payload = claudeToKiro(dto, {
      thinking: fields?.thinking,
      effort: fields?.output_config?.effort,
      profileArn: account.profileArn,
      conversationId: dto._conversationId,
    })

    // Splice the previous turn(s)' reasoning digest into the user content.
    // The wire path does not carry structured thinking blocks across turns,
    // so the bridge-level continuity strategy for kiro is `text_preamble`
    // (see backend-capability.ts). The send-time pipeline in
    // cursor-connect-stream.ts owns the projection — it derives from the
    // exact durable graph candidate, applies budget arithmetic, frames the
    // text as `<previous_thinking>...</previous_thinking>`, and hands the
    // ready-to-splice payload over via `dto._lastThinkingSummary`. We
    // splice it raw — no additional framing — so the contract is:
    //
    //   `dto._lastThinkingSummary` is wire-ready preamble text, including
    //   its own XML envelope and trailing blank line. Producers (and only
    //   producers) decide its shape.
    const summary = dto._lastThinkingSummary
    if (typeof summary === "string" && summary.length > 0) {
      const userMsg = payload.conversationState.currentMessage.userInputMessage
      const existing = userMsg.content || ""
      userMsg.content = summary + existing
      this.logger.log?.(
        `[Kiro] Injected previous-turn reasoning preamble: ${summary.length} chars`
      )
    }

    // Kiro folds the system prompt into user content, so the language
    // directive ends up buried before the user's latest message and loses
    // recency over long turns (the visible output can briefly drift even
    // though the directive is present). Re-assert a terse, config-driven
    // anchor at the very END of the outbound content so recency pins the
    // output/thinking language. The anchor reads the user's configured
    // Response Language (or allowlist-detected language); it is empty — and
    // thus a no-op — when neither is set.
    const langAnchor = buildTerseLanguageAnchor(dto.messages, {
      skip: dto._clientIsClaudeCode === true,
    })
    if (langAnchor) {
      const userMsg = payload.conversationState.currentMessage.userInputMessage
      const base = userMsg.content || ""
      userMsg.content = base ? `${base}\n\n${langAnchor}` : langAnchor
    }

    return payload
  }

  /**
   * Send exactly one Kiro generation. Credential/profile preparation and one
   * endpoint selection happen before the send; every account, endpoint,
   * timeout, and status retry is surfaced to the physical-attempt owner.
   */
  private async callKiro(
    dispatch: ProviderPhysicalDispatch<CreateMessageDto>,
    account: KiroAccount,
    callback: KiroStreamCallback,
    abortSignal?: AbortSignal
  ): Promise<{
    httpStatus: number
    endpointName: string
    account: KiroAccount
  }> {
    const dto = this.requireKiroPhysicalDispatch(
      dispatch,
      "Kiro physical transport"
    )
    const model = this.resolveCooldownModel(dto.model)
    const recoverInlineToolCalls =
      Array.isArray(dto.tools) && dto.tools.length > 0

    try {
      await this.ensureFreshToken(account)
      await this.ensureProfileArn(account)
    } catch (error) {
      throw this.toRetryableKiroPhysicalFailure(error, model, account)
    }

    const fields = this.prepareAdditionalModelRequestFields(dto)
    const candidates = this.getOrderedEndpoints(account, model)
    // The V2 model schema explicitly supports disabled thinking; V3's
    // captured Responses path expresses effort rather than a thinking.type.
    const endpoint =
      fields?.thinking?.type === "disabled"
        ? candidates.find((candidate) => candidate.protocol !== "responses")
        : candidates[0]
    if (!endpoint) {
      const recovery = this.getEarliestRecoveryForModel(model)
      throw new ProviderAttemptRetryableError(
        "No Kiro endpoint is available for this physical dispatch",
        {
          backend: "kiro",
          errorClass: "rate_limited",
          statusCode: 429,
          retryAfterMs: recovery?.retryAfterMs,
          maxRetries: RETRY_POLICY.rate_limited.maxRetries,
        }
      )
    }

    const { payload, reverseToolMap } = this.buildTransportRequest(
      dto,
      account,
      endpoint
    )

    const url = endpoint.url
    const headers: Record<string, string> = {
      ...buildKiroCliHeaders(
        endpoint.protocol === "responses" ? account.profileArn : undefined
      ),
      ...(endpoint.protocol === "responses"
        ? { "x-amzn-kiro-origin": "AI_EDITOR" }
        : {}),
      "Content-Type":
        endpoint.protocol === "responses"
          ? "application/json"
          : "application/x-amz-json-1.0",
      Accept: endpoint.protocol === "responses" ? "text/event-stream" : "*/*",
      Authorization: `Bearer ${account.accessToken}`,
    }
    if (endpoint.amzTarget) {
      headers["X-Amz-Target"] = endpoint.amzTarget
    }
    if (account.authMethod === "api_key") {
      headers["tokentype"] = "API_KEY"
    }

    const streamGuard = this.createStreamRequestGuard(abortSignal)
    const fetchOptions: RequestInit & { dispatcher?: unknown } = {
      method: "POST",
      headers,
      signal: streamGuard.signal,
    }
    const dispatcher = this.buildProxyDispatcher(account)
    if (dispatcher) fetchOptions.dispatcher = dispatcher

    try {
      const bodyStr = JSON.stringify(payload)
      this.logger.debug(
        "[Kiro] Physical request payload prepared (" +
          bodyStr.length +
          " bytes)"
      )
      this.logger.log(
        "[Kiro] -> " +
          endpoint.name +
          " POST " +
          url +
          " (account=" +
          this.accountTag(account) +
          ", model=" +
          model +
          ")"
      )
      const response = await fetch(url, {
        ...fetchOptions,
        body: bodyStr,
      })

      if (response.status === 429) {
        const retryAfterHeader =
          response.headers.get("retry-after") || undefined
        const retryAfterMs = retryAfterHeader
          ? parseEndpointRetryAfterMs(
              retryAfterHeader,
              ENDPOINT_QUOTA_BACKOFF_BASE_MS
            )
          : undefined
        this.markEndpointCooldown(account, endpoint, model, retryAfterHeader)
        this.markAccountQuotaCooldownIfEndpointsExhausted(
          account,
          model,
          retryAfterHeader
        )
        response.body?.cancel().catch(() => undefined)
        throw new ProviderAttemptRetryableError(
          "Kiro endpoint " + endpoint.name + " returned 429",
          {
            backend: "kiro",
            errorClass: "rate_limited",
            statusCode: 429,
            retryAfterMs,
            maxRetries: RETRY_POLICY.rate_limited.maxRetries,
          }
        )
      }

      if (!response.ok) {
        const text = await response.text().catch(() => "")
        const status = response.status
        const { errorClass, maxTokens } = this.classifyKiroResponseError(
          status,
          text
        )
        this.logger.warn(
          "[Kiro] Endpoint " +
            endpoint.name +
            " HTTP " +
            status +
            " for " +
            this.accountTag(account) +
            ": " +
            text.slice(0, 240)
        )
        response.body?.cancel().catch(() => undefined)

        if (errorClass === "auth_failed") {
          let refreshed = false
          if (account.authMethod !== "api_key") {
            try {
              await this.ensureFreshToken(account, { force: true })
              refreshed = true
            } catch (refreshError) {
              this.logger.warn(
                "[Kiro] Credential refresh after HTTP " +
                  status +
                  " failed for " +
                  this.accountTag(account) +
                  ": " +
                  (refreshError instanceof Error
                    ? refreshError.message
                    : String(refreshError))
              )
            }
          }
          if (!refreshed) {
            markAccountCooldown(
              account,
              status,
              model,
              undefined,
              this.accountTag(account)
            )
          }
          this.persistAccountStates()
          throw new ProviderAttemptRetryableError(
            "Kiro authentication failed; retry on a new physical attempt",
            {
              backend: "kiro",
              errorClass: "auth_failed",
              statusCode: status,
              maxRetries: RETRY_POLICY.auth_failed.maxRetries,
            }
          )
        }

        throw new BackendApiError(
          "Kiro endpoint " +
            endpoint.name +
            " HTTP " +
            status +
            ": " +
            text.slice(0, 200),
          {
            backend: "kiro",
            statusCode: status,
            errorClass,
            maxTokens,
          }
        )
      }

      if (!response.body) {
        throw new BackendApiError("Kiro response has no body", {
          backend: "kiro",
          statusCode: 502,
          errorClass: "transient_5xx",
        })
      }

      const streamCallback: KiroStreamCallback =
        dto.thinking?.display === "omitted"
          ? {
              ...callback,
              onText: (text, thinking) => {
                if (!thinking) callback.onText?.(text, false)
              },
            }
          : callback
      try {
        if (endpoint.protocol === "responses") {
          await parseKiroResponsesStream(
            response.body,
            streamCallback,
            reverseToolMap,
            streamGuard.signal,
            () => streamGuard.noteActivity()
          )
        } else
          await parseKiroEventStream(
            response.body,
            streamCallback,
            streamGuard.signal,
            () => streamGuard.noteActivity(),
            { recoverInlineToolCalls }
          )
      } catch (parseError) {
        throw this.tagKiroStreamParseError(parseError)
      }

      this.logger.log(
        "[Kiro] <- " +
          endpoint.name +
          " stream completed (account=" +
          this.accountTag(account) +
          ", model=" +
          model +
          ")"
      )
      this.markEndpointSuccess(account, endpoint, model)
      markAccountSuccess(account, model)
      clearAccountDisablement(account)
      this.persistAccountStates()
      return {
        httpStatus: response.status,
        endpointName: endpoint.name,
        account,
      }
    } catch (error) {
      if (isProviderAttemptRetryableError(error)) {
        throw error
      }

      if (this.isAbortError(error)) {
        const reason = this.extractAbortReason(error, streamGuard.signal)
        if (abortSignal?.aborted) {
          throw new BackendApiError("Kiro request aborted: " + reason, {
            backend: "kiro",
            statusCode: 499,
            permanent: true,
            errorClass: "client_aborted",
          })
        }
        if (this.isTimeoutAbort(error, streamGuard.signal)) {
          throw new ProviderAttemptRetryableError(
            "Kiro request timed out (" + streamGuard.describeTimeout() + ")",
            {
              backend: "kiro",
              errorClass: "transient_network",
              statusCode: 504,
              maxRetries: RETRY_POLICY.transient_network.maxRetries,
            }
          )
        }
        throw new BackendApiError("Kiro request aborted: " + reason, {
          backend: "kiro",
          statusCode: 499,
          permanent: true,
          errorClass: "client_aborted",
        })
      }

      throw this.toRetryableKiroPhysicalFailure(error, model, account)
    } finally {
      streamGuard.dispose()
    }
  }

  /**
   * Update health/credentials for one completed physical failure and return
   * the outer retry decision. This method never switches account, endpoint,
   * or transport and never sends the model request again.
   */
  private toRetryableKiroPhysicalFailure(
    error: unknown,
    model: string,
    account?: KiroAccount
  ): ProviderAttemptRetryableError {
    if (isProviderAttemptRetryableError(error)) {
      return error
    }

    const errorClass = classifyBackendError(error)
    const policy = RETRY_POLICY[errorClass]
    if (!policy.retryableSameRequest && !policy.retryableDifferentAccount) {
      throw error
    }

    const backendError = error instanceof BackendApiError ? error : undefined
    const statusCode =
      backendError?.statusCode ??
      (errorClass === "rate_limited"
        ? 429
        : errorClass === "auth_failed"
          ? 401
          : errorClass === "transient_5xx"
            ? 503
            : undefined)
    const retryAfterMs =
      backendError?.retryAfterSeconds === undefined
        ? undefined
        : Math.max(0, backendError.retryAfterSeconds * 1_000)

    if (
      account &&
      statusCode !== undefined &&
      statusCode !== 429 &&
      errorClass !== "client_aborted"
    ) {
      markAccountCooldown(
        account,
        statusCode,
        model,
        backendError?.retryAfterSeconds?.toString(),
        this.accountTag(account)
      )
      this.persistAccountStates()
    }

    return new ProviderAttemptRetryableError(
      "Kiro physical dispatch failed before acceptance: " +
        (error instanceof Error ? error.message : String(error)),
      {
        backend: "kiro",
        errorClass,
        statusCode,
        retryAfterMs,
        maxRetries: policy.maxRetries,
        actualTokens: backendError?.actualTokens,
        maxTokens: backendError?.maxTokens,
      }
    )
  }
  private estimateRequestInputTokens(dto: CreateMessageDto): number {
    let total = 0
    const sumString = (s: string | undefined): void => {
      if (s) total += Math.max(1, Math.ceil(s.length / 4))
    }

    if (typeof dto.system === "string") {
      sumString(dto.system)
    } else if (Array.isArray(dto.system)) {
      for (const block of dto.system) {
        if (block && typeof block === "object") {
          const text = (block as { text?: string }).text
          sumString(text)
        }
      }
    }

    if (Array.isArray(dto.tools)) {
      for (const tool of dto.tools) {
        sumString(tool?.name)
        sumString(tool?.description)
        if (tool?.input_schema) {
          sumString(JSON.stringify(tool.input_schema))
        }
      }
    }

    for (const msg of dto.messages || []) {
      if (typeof msg.content === "string") {
        sumString(msg.content)
        continue
      }
      if (!Array.isArray(msg.content)) continue
      for (const block of msg.content) {
        if (!block || typeof block !== "object") continue
        const blockObj = block as unknown as Record<string, unknown>
        if (typeof blockObj.text === "string") sumString(blockObj.text)
        if (typeof blockObj.input === "object") {
          sumString(JSON.stringify(blockObj.input))
        }
        if (typeof blockObj.content === "string") sumString(blockObj.content)
        if (Array.isArray(blockObj.content)) {
          for (const inner of blockObj.content) {
            if (inner && typeof inner === "object") {
              const innerText = (inner as { text?: string }).text
              sumString(innerText)
            }
          }
        }
      }
    }

    return total
  }

  private getStreamUsageRecord(
    account: KiroAccount,
    dto: CreateMessageDto,
    inputTokens: number,
    outputTokens: number,
    durationMs: number
  ): void {
    this.usageStats.recordKiroUsage({
      transport: "messages",
      modelName: mapKiroModel(dto.model || dto._requestedModel || ""),
      accountKey: account.stateKey,
      accountLabel: account.label || account.stateKey.slice(0, 12),
      inputTokens,
      outputTokens,
      durationMs,
    })
  }

  // ── Non-streaming ──────────────────────────────────────────────────────

  private async executeNonStream(
    dispatch: ProviderPhysicalDispatch<CreateMessageDto>,
    initialAccount: KiroAccount
  ): Promise<AnthropicResponse> {
    const dto = dispatch.request
    const account = initialAccount
    const startedAt = Date.now()
    const textParts: string[] = []
    const thinkingParts: string[] = []
    const toolUses: KiroToolUse[] = []
    const collected = {
      inputTokens: 0,
      outputTokens: 0,
      stopReason: "",
    }

    // Kiro's captured usage has no cache-token breakdown. Keep the existing
    // input estimate, but never subtract locally guessed cache hits from it.
    const estimatedInputTokens = this.estimateRequestInputTokens(dto)

    const callback: KiroStreamCallback = {
      onText: (text, isThinking) => {
        if (isThinking) thinkingParts.push(text)
        else textParts.push(text)
      },
      onToolUse: (tu) => {
        // 工具名按原样透传（与抓包一致），无需反向映射。
        toolUses.push(tu)
      },
      onComplete: (input, output) => {
        collected.inputTokens = input
        collected.outputTokens = output
      },
      onStopReason: (reason) => {
        collected.stopReason = reason
      },
    }

    await this.callKiro(dispatch, account, callback)

    if (collected.inputTokens <= 0) {
      collected.inputTokens = estimatedInputTokens
    }

    this.getStreamUsageRecord(
      account,
      dto,
      collected.inputTokens,
      collected.outputTokens,
      Date.now() - startedAt
    )

    const blocks: ContentBlock[] = []
    if (thinkingParts.length > 0) {
      blocks.push({ type: "thinking", thinking: thinkingParts.join("") })
    }
    const text = textParts.join("")
    if (text) blocks.push({ type: "text", text })
    for (const tu of toolUses) {
      blocks.push({
        type: "tool_use",
        id: tu.toolUseId,
        name: tu.name,
        input: tu.input,
      })
    }

    return {
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      content: blocks,
      model: mapKiroModel(dto.model || ""),
      stop_reason:
        collected.stopReason || (toolUses.length > 0 ? "tool_use" : "end_turn"),
      usage: {
        input_tokens: collected.inputTokens,
        output_tokens: collected.outputTokens,
      },
    }
  }

  // ── Streaming ──────────────────────────────────────────────────────────

  private async *executeStream(
    dispatch: ProviderPhysicalDispatch<CreateMessageDto>,
    initialAccount: KiroAccount,
    abortSignal?: AbortSignal
  ): AsyncGenerator<string, void, unknown> {
    const dto = dispatch.request
    const account = initialAccount
    const startedAt = Date.now()
    const messageId = `msg_${randomUUID()}`
    const modelId = mapKiroModel(dto.model || "")

    const estimatedInputTokens = this.estimateRequestInputTokens(dto)

    const events: string[] = []
    const eventQueue: Array<{ resolve?: () => void }> = []
    let finished = false
    let streamError: Error | null = null

    const emit = (event: string) => {
      events.push(event)
      const waiter = eventQueue.shift()
      if (waiter?.resolve) waiter.resolve()
    }

    const waitForNext = () =>
      new Promise<void>((resolve) => {
        eventQueue.push({ resolve })
      })

    const buildUsageObject = (
      inputTokens: number,
      outputTokens: number
    ): Record<string, unknown> => {
      return {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
      }
    }

    // Cache counters are omitted: the upstream has not reported them.
    emit(
      sseEvent("message_start", {
        type: "message_start",
        message: {
          id: messageId,
          type: "message",
          role: "assistant",
          model: modelId,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: buildUsageObject(estimatedInputTokens, 0),
        },
      })
    )

    let textBlockOpen = false
    let thinkingBlockOpen = false
    let textBlockIndex = 0
    let blockCounter = 0
    const toolUseBlockMeta = new Map<string, number>()
    let collectedInput = 0
    let collectedOutput = 0
    let collectedStopReason = ""

    const closeTextBlock = () => {
      if (!textBlockOpen) return
      emit(
        sseEvent("content_block_stop", {
          type: "content_block_stop",
          index: textBlockIndex,
        })
      )
      textBlockOpen = false
    }

    const closeThinkingBlock = () => {
      if (!thinkingBlockOpen) return
      emit(
        sseEvent("content_block_stop", {
          type: "content_block_stop",
          index: textBlockIndex,
        })
      )
      thinkingBlockOpen = false
    }

    const callback: KiroStreamCallback = {
      onText: (text, isThinking) => {
        if (isThinking) {
          if (textBlockOpen) closeTextBlock()
          if (!thinkingBlockOpen) {
            textBlockIndex = blockCounter++
            thinkingBlockOpen = true
            emit(
              sseEvent("content_block_start", {
                type: "content_block_start",
                index: textBlockIndex,
                content_block: { type: "thinking", thinking: "" },
              })
            )
          }
          emit(
            sseEvent("content_block_delta", {
              type: "content_block_delta",
              index: textBlockIndex,
              delta: { type: "thinking_delta", thinking: text },
            })
          )
        } else {
          if (thinkingBlockOpen) closeThinkingBlock()
          if (!textBlockOpen) {
            textBlockIndex = blockCounter++
            textBlockOpen = true
            emit(
              sseEvent("content_block_start", {
                type: "content_block_start",
                index: textBlockIndex,
                content_block: { type: "text", text: "" },
              })
            )
          }
          emit(
            sseEvent("content_block_delta", {
              type: "content_block_delta",
              index: textBlockIndex,
              delta: { type: "text_delta", text },
            })
          )
        }
      },
      onToolUse: (tu) => {
        if (textBlockOpen) closeTextBlock()
        if (thinkingBlockOpen) closeThinkingBlock()
        // 工具名按原样透传（与抓包一致），无需反向映射。
        const idx = blockCounter++
        toolUseBlockMeta.set(tu.toolUseId, idx)
        emit(
          sseEvent("content_block_start", {
            type: "content_block_start",
            index: idx,
            content_block: {
              type: "tool_use",
              id: tu.toolUseId,
              name: tu.name,
              input: {},
            },
          })
        )
        emit(
          sseEvent("content_block_delta", {
            type: "content_block_delta",
            index: idx,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify(tu.input),
            },
          })
        )
        emit(
          sseEvent("content_block_stop", {
            type: "content_block_stop",
            index: idx,
          })
        )
      },
      onComplete: (input, output) => {
        collectedInput = input
        collectedOutput = output
      },
      onStopReason: (reason) => {
        collectedStopReason = reason
      },
    }

    const runner = (async () => {
      let completedNormally = false
      try {
        await this.callKiro(dispatch, account, callback, abortSignal)
        completedNormally = true
      } catch (error) {
        streamError = error as Error
      } finally {
        // Always close any opened content blocks to keep block_start /
        // block_stop frames balanced — the consumer's SSE parser treats
        // an unbalanced frame count as a protocol violation regardless
        // of whether the turn succeeded or errored.
        if (textBlockOpen) closeTextBlock()
        if (thinkingBlockOpen) closeThinkingBlock()

        // CRITICAL: only emit message_delta + message_stop when the
        // upstream stream actually finished. On error, emitting these
        // looks to CC CLI like a well-formed `stop_reason: end_turn`
        // turn with empty content — the compact summary path then
        // accepts the empty assistant text as success, replaces history
        // with an empty <summary>, and the next turn immediately
        // recreates the over-cap condition. The error path must let
        // the BackendApiError surface so the controller can render an
        // SSE `event: error` instead, which CC CLI maps to either a
        // PTL retry (truncateHeadForPTLRetry, MAX_PTL_RETRIES=3) or a
        // visible "Failed to generate conversation summary" failure —
        // both safe outcomes vs. silent corruption.
        if (completedNormally) {
          if (collectedInput <= 0) {
            collectedInput = estimatedInputTokens
          }
          const stopReason =
            collectedStopReason ||
            (toolUseBlockMeta.size > 0 ? "tool_use" : "end_turn")
          emit(
            sseEvent("message_delta", {
              type: "message_delta",
              delta: { stop_reason: stopReason, stop_sequence: null },
              usage: buildUsageObject(collectedInput, collectedOutput),
            })
          )
          emit(sseEvent("message_stop", { type: "message_stop" }))
        }
        finished = true
        const waiter = eventQueue.shift()
        if (waiter?.resolve) waiter.resolve()
      }
    })()

    try {
      while (true) {
        if (events.length > 0) {
          yield events.shift()!
          continue
        }
        if (finished) break
        await waitForNext()
      }
      while (events.length > 0) {
        yield events.shift()!
      }
    } finally {
      try {
        await runner
      } catch {
        // already captured into streamError
      }
      this.getStreamUsageRecord(
        account,
        dto,
        collectedInput,
        collectedOutput,
        Date.now() - startedAt
      )
    }

    if (streamError) {
      throw streamError as Error
    }
  }

  // ── Persistence ────────────────────────────────────────────────────────

  private applyPersistedAccountState(
    account: KiroAccount,
    state?: PersistedKiroAccountState
  ): void {
    if (!state) return
    const now = Date.now()
    if (typeof state.disabledAt === "number" && state.disabledAt > 0) {
      account.disabledAt = state.disabledAt
      account.disabledReason = state.disabledReason
      account.disabledStatusCode = state.disabledStatusCode
      account.disabledMessage = state.disabledMessage
      account.cooldownUntil = 0
      account.modelStates.clear()
      return
    }
    if (typeof state.cooldownUntil === "number" && state.cooldownUntil > now) {
      account.cooldownUntil = state.cooldownUntil
    }
    if (Array.isArray(state.modelStates)) {
      for (const ms of state.modelStates) {
        if (
          !ms ||
          typeof ms.model !== "string" ||
          typeof ms.cooldownUntil !== "number" ||
          ms.cooldownUntil <= now
        ) {
          continue
        }
        account.modelStates.set(ms.model, {
          cooldownUntil: ms.cooldownUntil,
          quotaExhausted: !!ms.quotaExhausted,
          backoffLevel:
            typeof ms.backoffLevel === "number" ? ms.backoffLevel : 0,
        })
      }
    }
  }

  private serializeAccountState(
    account: KiroAccount
  ): PersistedKiroAccountState | null {
    if (
      !isAccountDisabled(account) &&
      account.cooldownUntil <= 0 &&
      account.modelStates.size === 0
    ) {
      return null
    }
    const record: PersistedKiroAccountState = {
      stateKey: account.stateKey,
      label: account.label,
      updatedAt: Date.now(),
    }
    if (isAccountDisabled(account)) {
      record.disabledAt = account.disabledAt
      record.disabledReason = account.disabledReason
      record.disabledStatusCode = account.disabledStatusCode
      record.disabledMessage = account.disabledMessage
      return record
    }
    if (account.cooldownUntil > 0) {
      record.cooldownUntil = account.cooldownUntil
    }
    if (account.modelStates.size > 0) {
      record.modelStates = Array.from(account.modelStates.entries()).map(
        ([model, state]) => ({
          model,
          cooldownUntil: state.cooldownUntil,
          quotaExhausted: state.quotaExhausted,
          backoffLevel: state.backoffLevel,
        })
      )
    }
    return record
  }

  private persistAccountStates(): void {
    this.accountStateStore.replaceStates(
      "kiro",
      this.accounts
        .map((account) => this.serializeAccountState(account))
        .filter((record): record is PersistedKiroAccountState => record != null)
    )
  }

  // ── Account file helpers (sync / login support) ────────────────────────

  /** Resolve the canonical accounts JSON path (cached after first load). */
  private getAccountsFilePath(): string {
    return (
      this.accountsConfigPath ||
      resolveDefaultAccountConfigPath("kiro-accounts.json")
    )
  }

  private getLocalLoginTargetsPath(): string {
    return path.join(
      path.dirname(this.getAccountsFilePath()),
      "kiro-local-login-targets.json"
    )
  }

  private readLocalLoginTargets(): KiroLocalLoginTargetsFile {
    const filePath = this.getLocalLoginTargetsPath()
    if (!fs.existsSync(filePath)) return {}
    try {
      const parsed = JSON.parse(
        fs.readFileSync(filePath, "utf-8")
      ) as KiroLocalLoginTargetsFile
      return parsed && typeof parsed === "object" ? parsed : {}
    } catch (error) {
      this.logger.warn(
        `[Kiro] Failed to read local login targets: ${(error as Error).message}`
      )
      return {}
    }
  }

  private writeLocalLoginTargets(targets: KiroLocalLoginTargetsFile): void {
    const filePath = this.getLocalLoginTargetsPath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(targets, null, 2) + "\n", {
      mode: 0o600,
    })
  }

  private rememberLocalLoginTarget(
    kind: KiroLocalLoginKind,
    account: KiroAccount
  ): void {
    const targets = this.readLocalLoginTargets()
    targets[kind] = {
      authMethod: account.authMethod,
      region: account.region,
      stateKey: account.stateKey,
      clientId: account.clientId,
      label: account.label,
      updatedAt: new Date().toISOString(),
    }
    this.writeLocalLoginTargets(targets)
  }

  private accountMatchesLocalLoginTarget(
    account: KiroAccount,
    target: KiroLocalLoginTarget | undefined
  ): boolean {
    if (!target) return false
    if (account.authMethod !== target.authMethod) return false
    const normalize = (value: unknown) =>
      typeof value === "string" ? value.trim() : ""
    const accountRegion = normalize(account.region || "us-east-1")
    const targetRegion = normalize(target.region || "us-east-1")
    if (accountRegion !== targetRegion) return false
    if (target.stateKey && target.stateKey === account.stateKey) return true
    if (target.clientId && target.clientId === account.clientId) return true
    return !!target.label && target.label === account.label
  }

  private buildLocalLoginExportInput(account: KiroAccount): KiroIdeExportInput {
    return {
      authMethod: account.authMethod === "social" ? "social" : "idc",
      region: account.region,
      accessToken: account.accessToken,
      refreshToken: account.refreshToken,
      expiresAt: account.expiresAt,
      profileArn: account.profileArn,
      provider: account.provider,
      clientId: account.clientId,
      clientSecret: account.clientSecret,
      registrationExpiresAt: account.registrationExpiresAt,
    }
  }

  private mirrorLocalLoginsIfSelected(account: KiroAccount): void {
    if (account.authMethod === "api_key") return
    if (!account.accessToken || !account.refreshToken) return

    const targets = this.readLocalLoginTargets()
    const exportInput = this.buildLocalLoginExportInput(account)

    if (this.accountMatchesLocalLoginTarget(account, targets.ide)) {
      try {
        writeKiroIdeLogin(exportInput)
        this.logger.log(
          `[Kiro] Mirrored refreshed token into local Kiro IDE for ${account.label || account.stateKey.slice(0, 12)}`
        )
      } catch (error) {
        this.logger.warn(
          `[Kiro] Failed to mirror refreshed token into local Kiro IDE: ${(error as Error).message}`
        )
      }
    }

    if (this.accountMatchesLocalLoginTarget(account, targets.cli)) {
      try {
        writeKiroCliLogin(exportInput)
        this.logger.log(
          `[Kiro] Mirrored refreshed token into local Kiro CLI for ${account.label || account.stateKey.slice(0, 12)}`
        )
      } catch (error) {
        this.logger.warn(
          `[Kiro] Failed to mirror refreshed token into local Kiro CLI: ${(error as Error).message}`
        )
      }
    }
  }

  /** Read the accounts JSON file as a list, returning [] when missing. */
  private readAccountsFile(): KiroAccountFileEntry[] {
    const filePath = this.getAccountsFilePath()
    if (!fs.existsSync(filePath)) return []
    try {
      const parsed = JSON.parse(
        fs.readFileSync(filePath, "utf-8")
      ) as KiroAccountConfigFile
      return Array.isArray(parsed.accounts) ? parsed.accounts : []
    } catch (error) {
      this.logger.warn(
        `Failed to parse ${filePath}: ${(error as Error).message}`
      )
      return []
    }
  }

  /** Persist the account list to the canonical accounts JSON path. */
  private writeAccountsFile(entries: KiroAccountFileEntry[]): void {
    const filePath = this.getAccountsFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(
      filePath,
      JSON.stringify({ accounts: entries }, null, 2) + "\n"
    )
    this.accountsConfigPath = filePath
  }

  private getCredentialFingerprint(account: KiroAccount): string {
    const material =
      account.kiroApiKey?.trim() ||
      account.refreshToken?.trim() ||
      account.accessToken?.trim() ||
      ""
    return material
      ? crypto.createHash("sha256").update(material).digest("hex").slice(0, 16)
      : ""
  }

  /**
   * Hot-reload Kiro accounts from disk without clobbering active in-memory
   * cooldowns, endpoint states, or env-backed accounts.
   * Returns total number of added/updated/removed accounts.
   */
  reloadAccounts(): number {
    const freshFileAccounts = this.loadAllAccountsFromFile()
    const freshByKey = new Map(freshFileAccounts.map((a) => [a.stateKey, a]))
    const existingByKey = new Map(this.accounts.map((a) => [a.stateKey, a]))
    const persisted = this.accountStateStore.loadStates("kiro")

    let added = 0
    let updated = 0
    let removed = 0

    const nextAccounts: KiroAccount[] = this.accounts.filter(
      (account) => account.source === "env"
    )

    for (const fresh of freshFileAccounts) {
      const existing = existingByKey.get(fresh.stateKey)
      if (!existing || existing.source !== "file") {
        this.applyPersistedAccountState(fresh, persisted.get(fresh.stateKey))
        nextAccounts.push(fresh)
        added++
        continue
      }

      const previousFingerprint = this.getCredentialFingerprint(existing)
      let changed = false

      if (existing.label !== fresh.label) {
        existing.label = fresh.label
        changed = true
      }
      if (existing.provider !== fresh.provider) {
        existing.provider = fresh.provider
        changed = true
      }
      if (existing.region !== fresh.region) {
        existing.region = fresh.region
        changed = true
      }
      if (existing.accessToken !== fresh.accessToken) {
        existing.accessToken = fresh.accessToken
        changed = true
      }
      if (existing.refreshToken !== fresh.refreshToken) {
        existing.refreshToken = fresh.refreshToken
        changed = true
      }
      if (existing.expiresAt !== fresh.expiresAt) {
        existing.expiresAt = fresh.expiresAt
        changed = true
      }
      if (existing.clientId !== fresh.clientId) {
        existing.clientId = fresh.clientId
        changed = true
      }
      if (existing.clientSecret !== fresh.clientSecret) {
        existing.clientSecret = fresh.clientSecret
        changed = true
      }
      if (existing.registrationExpiresAt !== fresh.registrationExpiresAt) {
        existing.registrationExpiresAt = fresh.registrationExpiresAt
        changed = true
      }
      if (existing.profileArn !== fresh.profileArn) {
        existing.profileArn = fresh.profileArn
        changed = true
      }
      if (existing.proxyUrl !== fresh.proxyUrl) {
        existing.proxyUrl = fresh.proxyUrl
        changed = true
      }
      if (existing.maxContextTokens !== fresh.maxContextTokens) {
        existing.maxContextTokens = fresh.maxContextTokens
        changed = true
      }
      if (existing.priority !== fresh.priority) {
        existing.priority = fresh.priority
        changed = true
      }
      if (existing.kiroApiKey !== fresh.kiroApiKey) {
        existing.kiroApiKey = fresh.kiroApiKey
        changed = true
      }

      const nextFingerprint = this.getCredentialFingerprint(existing)
      if (
        isAccountDisabled(existing) &&
        nextFingerprint &&
        nextFingerprint !== previousFingerprint
      ) {
        clearAccountDisablement(existing)
        changed = true
      }

      if (changed) {
        updated++
      }
      nextAccounts.push(existing)
    }

    const removedKeys = new Set<string>()
    for (const account of this.accounts) {
      if (account.source === "file" && !freshByKey.has(account.stateKey)) {
        removed++
        removedKeys.add(account.stateKey)
      }
    }

    if (removedKeys.size > 0) {
      for (const [
        bindingKey,
        stateKey,
      ] of this.conversationAccounts.entries()) {
        if (removedKeys.has(stateKey)) {
          this.conversationAccounts.delete(bindingKey)
        }
      }
    }

    this.accounts = nextAccounts
    this.accountIndex =
      this.accounts.length > 0 ? this.accountIndex % this.accounts.length : 0
    this.deduplicateAccountLabels()

    const totalChanges = added + updated + removed
    if (totalChanges > 0) {
      this.persistAccountStates()
      this.logger.log(
        `[Hot-reload] Kiro reconcile: +${added} ~${updated} -${removed}, total=${this.accounts.length}`
      )
    }
    return totalChanges
  }

  /**
   * Classify a token-refresh failure. Returns `permanent: true` only when the
   * provider rejects the refresh credentials themselves (revoked/expired
   * refresh token, invalid client) — as opposed to a local precondition
   * (missing clientId/clientSecret, empty refresh token) or a transient
   * network/5xx failure. Permanent failures should disable the account so we
   * stop retrying it every 15 minutes.
   */
  private classifyRefreshFailure(error: unknown): {
    permanent: boolean
    statusCode?: number
  } {
    const message = error instanceof Error ? error.message : String(error)
    // Local preconditions — never disable. The account may still refresh on
    // demand from the local Kiro IDE cache (e.g. IDE-mirrored IdC tokens).
    if (
      /requires clientId and clientSecret/i.test(message) ||
      /no refreshToken/i.test(message) ||
      /refresh token is empty/i.test(message)
    ) {
      return { permanent: false }
    }
    const httpMatch = message.match(/HTTP (\d{3})/)
    const statusCode = httpMatch ? Number(httpMatch[1]) : undefined
    if (statusCode === 401 || statusCode === 403) {
      return { permanent: true, statusCode }
    }
    if (
      /invalid_grant|invalid_client|access_denied|bad credentials/i.test(
        message
      )
    ) {
      return { permanent: true, statusCode }
    }
    return { permanent: false, statusCode }
  }

  /**
   * Permanently disable the account (and persist the state) when a refresh
   * failure indicates its credentials are irrecoverably rejected. Returns
   * whether the account was disabled.
   */
  private disableAccountIfPermanentAuthFailure(
    account: KiroAccount,
    error: unknown
  ): boolean {
    const { permanent, statusCode } = this.classifyRefreshFailure(error)
    if (!permanent) return false
    disableAccount(account, "refresh_token_rejected", {
      statusCode,
      message: error instanceof Error ? error.message : String(error),
      accountLabel: account.label || account.stateKey.slice(0, 12),
    })
    this.persistAccountStates()
    return true
  }

  /**
   * Background token refresh loop — runs every 15 minutes.
   * Refreshes tokens proactively and persists them to disk so the next
   * bridge restart has fresh credentials.
   */
  private startBackgroundRefresh(): void {
    const INTERVAL_MS = 15 * 60_000 // 15 minutes
    const loop = async () => {
      for (const account of this.accounts) {
        if (isAccountDisabled(account)) continue
        if (!account.refreshToken) continue
        // IdC/Builder ID accounts without client credentials cannot be
        // refreshed against the AWS OIDC endpoint (the call fails its local
        // precondition every time). They are refreshed on demand from the
        // local Kiro IDE cache in ensureFreshToken, so skip the doomed
        // background attempt instead of logging a warning every cycle.
        if (
          account.authMethod === "idc" &&
          (!account.clientId || !account.clientSecret)
        ) {
          continue
        }
        const nowSec = Math.floor(Date.now() / 1000)
        const needsRefresh =
          !account.accessToken ||
          (account.expiresAt > 0 &&
            nowSec >= account.expiresAt - TOKEN_REFRESH_SKEW_SECONDS)
        if (!needsRefresh) continue

        try {
          await this.ensureFreshToken(account)
        } catch (error) {
          if (this.disableAccountIfPermanentAuthFailure(account, error)) {
            continue
          }
          this.logger.warn(
            `[Kiro] Background refresh failed for ${account.label || account.stateKey.slice(0, 12)}: ${(error as Error).message}`
          )
        }
      }
      await this.refreshModelCatalog()
    }
    setInterval(() => void loop(), INTERVAL_MS)
  }

  /**
   * Write the refreshed token back to kiro-accounts.json so the next
   * bridge restart picks up fresh credentials.
   */
  private persistTokenToDisk(
    account: KiroAccount,
    previousCredentials?: { accessToken: string; refreshToken: string }
  ): void {
    try {
      const entries = this.readAccountsFile()
      const idx = this.findMatchingEntryIndex(entries, {
        authMethod: account.authMethod,
        region: account.region,
        refreshToken: previousCredentials?.refreshToken ?? account.refreshToken,
        accessToken: previousCredentials?.accessToken ?? account.accessToken,
        clientId: account.clientId,
      })
      if (idx >= 0) {
        entries[idx] = {
          ...entries[idx],
          accessToken: account.accessToken,
          refreshToken: account.refreshToken,
          expiresAt: account.expiresAt,
          profileArn: account.profileArn,
          registrationExpiresAt: account.registrationExpiresAt,
        }
        this.writeAccountsFile(entries)
      }
    } catch (error) {
      this.logger.warn(
        `[Kiro] Failed to persist refreshed token: ${(error as Error).message}`
      )
    }
  }

  async refreshModelCatalog(): Promise<void> {
    const account = this.accounts.find((entry) => !isAccountDisabled(entry))
    if (!account) return
    try {
      await this.ensureFreshToken(account)
      await this.ensureProfileArn(account)
      await this.refreshDiscoveredModels(account)
    } catch (error) {
      this.logger.warn(`Kiro model refresh failed: ${(error as Error).message}`)
    }
  }

  /** Fetch and cache the official CLI management-plane model catalog. */
  private async refreshDiscoveredModels(account: KiroAccount): Promise<void> {
    try {
      const models = await listKiroAvailableModels({
        accessToken: account.accessToken,
        proxyUrl: account.proxyUrl,
        profileArn: account.profileArn,
        region: account.region,
        tokenType: account.authMethod === "api_key" ? "API_KEY" : undefined,
      })
      this.discoveredModels = models
      this.logger.log(
        `  [Kiro] Discovered ${models.length} model(s): ${models.map((m) => m.modelId).join(", ")}`
      )
    } catch (error) {
      this.logger.warn(
        `  [Kiro] Model discovery failed: ${(error as Error).message}`
      )
    }
  }

  /** Drop expired device-auth sessions from the in-memory map. */
  private evictExpiredDeviceSessions(): void {
    const now = Date.now()
    for (const [id, session] of this.deviceAuthSessions.entries()) {
      if (session.expiresAt <= now) {
        this.deviceAuthSessions.delete(id)
      }
    }
  }

  /**
   * Match an existing entry by `(authMethod, region, refreshToken|accessToken)`
   * — the same triple we use to build `stateKey`.
   *
   * `authMethod` is a hard filter: a Kiro IDE social refresh token MUST NOT
   * match an old Builder ID entry (or vice-versa) even if they happen to
   * share a refresh token / accessToken / clientId field.  When the user
   * switches identity, we want a clean overwrite — not a merge that keeps
   * the stale `clientId/clientSecret/profileArn`.
   */
  private findMatchingEntryIndex(
    entries: KiroAccountFileEntry[],
    candidate: {
      authMethod: KiroAuthMethod
      region: string
      refreshToken?: string
      accessToken?: string
      clientId?: string
      kiroApiKey?: string
    }
  ): number {
    const normalize = (value: unknown) =>
      typeof value === "string" ? value.trim() : ""
    const wantRefresh = normalize(candidate.refreshToken)
    const wantAccess = normalize(candidate.accessToken)
    const wantApiKey = normalize(candidate.kiroApiKey)

    return entries.findIndex((entry) => {
      const entryAuth: KiroAuthMethod =
        entry.authMethod === "api_key" || entry.authMethod === "apikey"
          ? "api_key"
          : entry.authMethod === "social"
            ? "social"
            : "idc"
      if (entryAuth !== candidate.authMethod) return false
      if (
        normalize(entry.region || "us-east-1") !==
        normalize(candidate.region || "us-east-1")
      ) {
        return false
      }
      // API key accounts are identified solely by the kiroApiKey value.
      if (candidate.authMethod === "api_key") {
        const entryApiKey = normalize(entry.kiroApiKey)
        return wantApiKey !== "" && wantApiKey === entryApiKey
      }
      const entryRefresh = normalize(entry.refreshToken)
      const entryAccess = normalize(entry.accessToken)
      if (wantRefresh && entryRefresh && wantRefresh === entryRefresh) {
        return true
      }
      if (wantAccess && entryAccess && wantAccess === entryAccess) {
        return true
      }
      // For IdC accounts a stable clientId is enough to pin the identity;
      // for social accounts there is no such anchor so we require token
      // match above.
      if (candidate.authMethod !== "idc") return false
      const wantClient = normalize(candidate.clientId)
      const entryClient = normalize(entry.clientId)
      return wantClient !== "" && wantClient === entryClient
    })
  }

  /** Upsert a discovered local cache entry into the accounts file. */
  private upsertAccountFromDiscovered(
    token: DiscoveredKiroToken
  ): Promise<boolean> {
    let entries = this.readAccountsFile()

    // If the user just switched identity (e.g. logged out of Builder ID and
    // back in via Google), there may still be a stale opposite-authMethod
    // entry that points at the SAME Kiro account.  We can't know that from
    // tokens alone, but if the previous entry only differs from the new
    // one by authMethod (same region, same accessToken or refreshToken) we
    // drop it so the dashboard does not display a phantom IdC row anymore.
    const oppositeAuth: KiroAuthMethod =
      token.authMethod === "idc" ? "social" : "idc"
    const staleIdx = this.findMatchingEntryIndex(entries, {
      authMethod: oppositeAuth,
      region: token.region,
      refreshToken: token.refreshToken,
      accessToken: token.accessToken,
    })
    if (staleIdx >= 0) {
      this.logger.log(
        `[Kiro] Removing stale ${oppositeAuth} entry shadowed by new ${token.authMethod} login`
      )
      entries = entries.filter((_, i) => i !== staleIdx)
    }

    const idx = this.findMatchingEntryIndex(entries, {
      authMethod: token.authMethod,
      region: token.region,
      refreshToken: token.refreshToken,
      accessToken: token.accessToken,
      clientId: token.clientId,
    })

    const existing = idx >= 0 ? entries[idx] : undefined
    const defaultLabel =
      token.authMethod === "idc"
        ? "Kiro Builder ID"
        : token.provider
          ? `Kiro Social (${token.provider})`
          : "Kiro Social"

    // Build the merged entry from scratch with explicit field-by-field
    // selection so social entries cannot inherit stale idc fields and
    // vice-versa.  Mutable fields (label/proxyUrl/priority/etc.) are
    // preserved from the existing entry; identity fields are overwritten.
    const merged: KiroAccountFileEntry = {
      label: existing?.label || defaultLabel,
      authMethod: token.authMethod,
      region: token.region,
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAt: token.expiresAt || undefined,
      registrationExpiresAt:
        token.registrationExpiresAt || existing?.registrationExpiresAt,
      profileArn: token.profileArn || existing?.profileArn,
      provider: token.provider || existing?.provider,
      proxyUrl: existing?.proxyUrl,
      maxContextTokens: existing?.maxContextTokens,
      priority: existing?.priority,
    }
    if (token.authMethod === "idc") {
      merged.clientId = token.clientId
      merged.clientSecret = token.clientSecret
    }

    if (idx >= 0) {
      entries[idx] = merged
    } else {
      entries.push(merged)
    }
    this.writeAccountsFile(entries)
    this.logger.log(
      `[Kiro] Synced ${token.authMethod} account from local cache (${path.basename(token.sourcePath)}, region=${token.region}${token.provider ? `, provider=${token.provider}` : ""})`
    )
    return Promise.resolve(true)
  }

  /** Persist a freshly minted Builder ID token. */
  private upsertAccountFromBuilderId(
    result: {
      accessToken: string
      refreshToken: string
      expiresAt: number
      clientId: string
      clientSecret: string
      registrationExpiresAt?: number
      region: string
    },
    session: KiroDeviceAuthSession
  ): void {
    const entries = this.readAccountsFile()
    const idx = this.findMatchingEntryIndex(entries, {
      authMethod: "idc",
      region: result.region,
      refreshToken: result.refreshToken,
      accessToken: result.accessToken,
      clientId: result.clientId,
    })

    const merged: KiroAccountFileEntry = {
      ...(idx >= 0 ? entries[idx] : {}),
      label:
        (idx >= 0 && entries[idx]!.label) ||
        `Kiro Builder ID (${session.userCode})`,
      authMethod: "idc",
      region: result.region,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      expiresAt: result.expiresAt,
      clientId: result.clientId,
      clientSecret: result.clientSecret,
      registrationExpiresAt: result.registrationExpiresAt,
    }
    if (idx >= 0) {
      entries[idx] = merged
    } else {
      entries.push(merged)
    }
    this.writeAccountsFile(entries)
    this.logger.log(
      `[Kiro] Builder ID login completed; account written to ${this.getAccountsFilePath()}`
    )
  }

  /** Flatten a manual paste into a list of account-shaped candidates. */
  private flattenManualPayload(payload: unknown): KiroAccountFileEntry[] {
    const candidates: KiroAccountFileEntry[] = []

    const pushIfShaped = (value: unknown): void => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return
      const obj = value as Record<string, unknown>
      const access = typeof obj.accessToken === "string" ? obj.accessToken : ""
      const refresh =
        typeof obj.refreshToken === "string" ? obj.refreshToken : ""
      const apiKey = typeof obj.kiroApiKey === "string" ? obj.kiroApiKey : ""
      const authMethodRaw =
        typeof obj.authMethod === "string" ? obj.authMethod : undefined
      const provider =
        typeof obj.provider === "string" ? obj.provider.trim() : undefined
      const isSocial =
        provider?.toLowerCase() === "google" ||
        provider?.toLowerCase() === "github"
      const isApiKey =
        authMethodRaw === "api_key" ||
        authMethodRaw === "apikey" ||
        (apiKey && !access && !refresh)
      if (!isApiKey && !access && !refresh) return
      candidates.push({
        label:
          (typeof obj.label === "string" ? obj.label.trim() : "") ||
          (typeof obj.email === "string" ? obj.email.trim() : undefined),
        authMethod: isApiKey
          ? "api_key"
          : (authMethodRaw ?? (isSocial ? "social" : undefined)),
        provider,
        profileArn:
          typeof obj.profileArn === "string" ? obj.profileArn : undefined,
        region: typeof obj.region === "string" ? obj.region : undefined,
        accessToken: access,
        refreshToken: refresh,
        kiroApiKey: apiKey || undefined,
        expiresAt:
          typeof obj.expiresAt === "number" ? obj.expiresAt : undefined,
        clientId: typeof obj.clientId === "string" ? obj.clientId : undefined,
        clientSecret:
          typeof obj.clientSecret === "string" ? obj.clientSecret : undefined,
        proxyUrl: typeof obj.proxyUrl === "string" ? obj.proxyUrl : undefined,
      })
    }

    if (Array.isArray(payload)) {
      for (const item of payload) pushIfShaped(item)
      return candidates
    }
    if (payload && typeof payload === "object") {
      const obj = payload as Record<string, unknown>
      if (Array.isArray(obj.accounts)) {
        for (const item of obj.accounts) pushIfShaped(item)
        return candidates
      }
      pushIfShaped(payload)
    }
    return candidates
  }

  /** Upsert a single manually pasted entry; returns true on change. */
  private upsertAccountFromManualEntry(
    candidate: KiroAccountFileEntry
  ): boolean {
    const entries = this.readAccountsFile()
    const apiKey = (candidate.kiroApiKey || "").trim()
    const refresh = (candidate.refreshToken || "").trim()
    const access = (candidate.accessToken || "").trim()
    const isApiKey =
      candidate.authMethod === "api_key" ||
      candidate.authMethod === "apikey" ||
      (apiKey && !refresh && !access)
    const authMethod: KiroAuthMethod = isApiKey
      ? "api_key"
      : candidate.authMethod === "social"
        ? "social"
        : "idc"
    const region = (candidate.region || "us-east-1").trim() || "us-east-1"
    if (isApiKey) {
      if (!apiKey) return false
    } else if (!refresh && !access) {
      return false
    }

    const idx = this.findMatchingEntryIndex(entries, {
      authMethod,
      region,
      refreshToken: refresh,
      accessToken: access,
      clientId: candidate.clientId,
      kiroApiKey: apiKey,
    })

    const fallbackLabel = isApiKey
      ? "Kiro API Key"
      : authMethod === "idc"
        ? "Kiro Builder ID"
        : "Kiro Social"

    const merged: KiroAccountFileEntry = {
      ...(idx >= 0 ? entries[idx] : {}),
      label:
        candidate.label ||
        (idx >= 0 ? entries[idx]!.label : undefined) ||
        fallbackLabel,
      authMethod,
      region,
      provider:
        candidate.provider || (idx >= 0 ? entries[idx]!.provider : undefined),
      profileArn:
        candidate.profileArn ||
        (idx >= 0 ? entries[idx]!.profileArn : undefined),
      accessToken: isApiKey
        ? undefined
        : access || (idx >= 0 ? entries[idx]!.accessToken : undefined),
      refreshToken: isApiKey
        ? undefined
        : refresh || (idx >= 0 ? entries[idx]!.refreshToken : undefined),
      kiroApiKey: isApiKey
        ? apiKey
        : idx >= 0
          ? entries[idx]!.kiroApiKey
          : undefined,
      expiresAt: isApiKey
        ? undefined
        : candidate.expiresAt ||
          (idx >= 0 ? entries[idx]!.expiresAt : undefined),
      clientId:
        authMethod === "idc"
          ? candidate.clientId ||
            (idx >= 0 ? entries[idx]!.clientId : undefined)
          : undefined,
      clientSecret:
        authMethod === "idc"
          ? candidate.clientSecret ||
            (idx >= 0 ? entries[idx]!.clientSecret : undefined)
          : undefined,
      proxyUrl:
        candidate.proxyUrl || (idx >= 0 ? entries[idx]!.proxyUrl : undefined),
    }

    if (idx >= 0) {
      entries[idx] = merged
    } else {
      entries.push(merged)
    }
    this.writeAccountsFile(entries)
    return true
  }
}

function sseEvent(eventName: string, data: Record<string, unknown>): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`
}

function parseSubscriptionType(raw: string): string {
  const upper = (raw || "").toUpperCase()
  if (upper.includes("PRO_PLUS") || upper.includes("PROPLUS")) return "PRO_PLUS"
  if (upper.includes("POWER")) return "POWER"
  if (upper.includes("PRO")) return "PRO"
  return "FREE"
}

function nextEndpointQuotaCooldown(backoffLevel: number): number {
  const delay = ENDPOINT_QUOTA_BACKOFF_BASE_MS * Math.pow(2, backoffLevel)
  return Math.min(delay, ENDPOINT_QUOTA_BACKOFF_MAX_MS)
}

function parseEndpointRetryAfterMs(
  retryAfterHeader: string,
  defaultMs: number
): number {
  const seconds = Number.parseFloat(retryAfterHeader)
  if (!Number.isFinite(seconds) || seconds <= 0) return defaultMs
  return Math.ceil(seconds * 1000)
}

function formatEndpointDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}min`
  return `${(ms / 3_600_000).toFixed(1)}h`
}
