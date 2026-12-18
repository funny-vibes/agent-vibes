import { createHash } from "node:crypto"
export const CODEX_USAGE_POLL_MS = 60_000
export const CODEX_USAGE_TTL_MS = 120_000
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"

export interface CodexUsageBucket {
  allowed: boolean | null
  observedAt: number
  expiresAt: number
  retryAt: number | null
  invalidReset: boolean
}
export interface CodexUsageSnapshot {
  ordinary: CodexUsageBucket | null
  models: Record<string, CodexUsageBucket>
  additionalBucketCount: number
}

/** Never derive a credential-bearing URL from arbitrary account configuration. */
export function isOfficialCodexUsageOrigin(baseUrl: string): boolean {
  return (
    baseUrl === "https://chatgpt.com/backend-api/codex" ||
    baseUrl === "https://chatgpt.com/backend-api/codex/"
  )
}
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}
function bucket(value: unknown, now: number): CodexUsageBucket | null {
  const input = record(value)
  if (!input) return null
  // Official Codex uses backend `allowed`, not display percentage, as permission.
  const allowed =
    typeof input.allowed === "boolean" &&
    !(input.allowed === true && input.limit_reached === true)
      ? input.allowed
      : null
  const windows = [input.primary_window, input.secondary_window].filter(
    (x) => x != null
  )
  const resets = windows.map((x) => record(x)?.reset_at)
  const invalidReset = resets.some(
    (x) =>
      typeof x !== "number" ||
      !Number.isSafeInteger(x) ||
      x <= now / 1000 ||
      x > 8.64e12
  )
  const validResets = resets
    .filter(
      (x): x is number =>
        typeof x === "number" &&
        Number.isSafeInteger(x) &&
        x > now / 1000 &&
        x <= 8.64e12
    )
    .map((x) => x * 1000)
  return {
    allowed,
    observedAt: now,
    expiresAt: Math.min(now + CODEX_USAGE_TTL_MS, ...validResets),
    retryAt:
      allowed === false && validResets.length ? Math.max(...validResets) : null,
    invalidReset,
  }
}

/** Whitelist only routing evidence, discarding identity, credits and balances. */
export function parseCodexUsageSnapshot(
  payload: unknown,
  now: number
): CodexUsageSnapshot | null {
  const input = record(payload)
  if (!input || !Number.isFinite(now)) return null
  const ordinary = bucket(input.rate_limit, now)
  const models: Record<string, CodexUsageBucket> = Object.create(
    null
  ) as Record<string, CodexUsageBucket>
  // Metered feature names are not authoritative model IDs; Reserve's
  // normal_model_slug is not permission to spend the ordinary model bucket.
  // Keep ordinary and extra buckets separate until an explicit mapping exists.
  const additionalBucketCount = Array.isArray(input.additional_rate_limits)
    ? input.additional_rate_limits.length
    : 0
  const modelUsage = record(input.model_usage)
  if (modelUsage) {
    for (const [model, value] of Object.entries(modelUsage)) {
      if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(model)) continue
      const entry = record(value)
      if (!entry || typeof entry.available !== "boolean") continue
      const retryRaw = entry.available_at
      const retry =
        typeof retryRaw === "string" && /^\d{4}-\d{2}-\d{2}T/.test(retryRaw)
          ? Date.parse(retryRaw)
          : typeof retryRaw === "number"
            ? retryRaw * 1000
            : null
      const validRetry =
        retry !== null &&
        Number.isFinite(retry) &&
        retry > now &&
        retry <= 8.64e15
          ? retry
          : null
      models[model] = {
        allowed: entry.available,
        observedAt: now,
        expiresAt: Math.min(
          now + CODEX_USAGE_TTL_MS,
          entry.available ? Infinity : (validRetry ?? Infinity)
        ),
        retryAt: entry.available ? null : validRetry,
        invalidReset: false,
      }
    }
  }
  return ordinary || Object.keys(models).length
    ? { ordinary, models, additionalBucketCount }
    : null
}

export function resolveCodexUsageBucket(
  bucket: CodexUsageBucket | null | undefined,
  now: number
) {
  if (
    !bucket ||
    bucket.allowed === null ||
    bucket.invalidReset ||
    bucket.observedAt > now ||
    bucket.expiresAt <= now
  )
    return null
  return {
    state: bucket.allowed ? ("available" as const) : ("unavailable" as const),
    observedAt: bucket.observedAt,
    expiresAt: bucket.expiresAt,
    retryAt: bucket.retryAt,
  }
}

export interface CodexUsagePollState {
  identity: string
  attemptedAt: number
  snapshot: CodexUsageSnapshot | null
  diagnostic:
    | "not_polled"
    | "ok"
    | "http_error"
    | "network_error"
    | "invalid_payload"
    | "unsupported_origin"
    | "missing_token"
}

function identity(slot: object): string {
  const value = slot as Record<string, unknown>
  const tokenData = record(value.tokenData)
  return createHash("sha256")
    .update(
      JSON.stringify([
        value.baseUrl,
        value.accountId,
        value.workspaceId,
        value.apiKey,
        value.accessToken,
        value.refreshToken,
        tokenData?.accessToken,
      ])
    )
    .digest("hex")
}

/** The caller owns transport and existing credentials. No generation or refresh. */
export class CodexUsageCache {
  private readonly states = new WeakMap<object, CodexUsagePollState>()
  private readonly pending = new WeakSet<object>()
  get(slot: object): CodexUsagePollState | undefined {
    const state = this.states.get(slot)
    return state?.identity === identity(slot) ? state : undefined
  }
  async poll(
    slot: object,
    baseUrl: string,
    token: string | undefined,
    fetchUsage: () => Promise<{ ok: boolean; json: () => Promise<unknown> }>,
    now = Date.now()
  ): Promise<void> {
    if (
      this.pending.has(slot) ||
      now - (this.get(slot)?.attemptedAt ?? -Infinity) < CODEX_USAGE_POLL_MS
    )
      return
    const state: CodexUsagePollState = {
      identity: identity(slot),
      attemptedAt: now,
      snapshot: this.get(slot)?.snapshot || null,
      diagnostic: "not_polled",
    }
    this.states.set(slot, state)
    if (!isOfficialCodexUsageOrigin(baseUrl)) {
      state.diagnostic = "unsupported_origin"
      return
    }
    if (!token) {
      state.diagnostic = "missing_token"
      return
    }
    this.pending.add(slot)
    try {
      const response = await fetchUsage()
      if (!response.ok) {
        state.diagnostic = "http_error"
        return
      }
      const parsed = parseCodexUsageSnapshot(await response.json(), Date.now())
      if (parsed) {
        state.snapshot = {
          ordinary: parsed.ordinary || state.snapshot?.ordinary || null,
          models: { ...state.snapshot?.models, ...parsed.models },
          additionalBucketCount: parsed.additionalBucketCount,
        }
      }
      state.diagnostic = parsed ? "ok" : "invalid_payload"
    } catch {
      state.diagnostic = "network_error"
    } finally {
      this.pending.delete(slot)
    }
  }
}

/** Bound memory and never expose response text in diagnostics. */
export async function readCodexUsageJson(response: Response): Promise<unknown> {
  if (!response.body) return null
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 256 * 1024) {
        await reader.cancel()
        throw new Error("Usage response too large")
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
}
