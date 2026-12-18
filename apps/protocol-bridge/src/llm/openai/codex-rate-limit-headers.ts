import type { CodexRateLimitWindow } from "../shared/backend-pool-status"

export type CodexRateLimitTier = "primary" | "secondary"

export interface CodexRateLimitHeaderWindows {
  primary: CodexRateLimitWindow | null
  secondary: CodexRateLimitWindow | null
}

export function parseCodexRateLimitHeaders(
  headers: Pick<Headers, "get">
): CodexRateLimitHeaderWindows {
  return {
    primary: parseCodexRateLimitWindow(headers, "primary"),
    secondary: parseCodexRateLimitWindow(headers, "secondary"),
  }
}

export function parseCodexRateLimitWindow(
  headers: Pick<Headers, "get">,
  tier: CodexRateLimitTier
): CodexRateLimitWindow | null {
  const usedPercentStr = headers.get(`x-codex-${tier}-used-percent`)
  if (!usedPercentStr) {
    return null
  }

  const usedPercent = parseFloat(usedPercentStr)
  if (!Number.isFinite(usedPercent)) {
    return null
  }

  const windowMinutesStr = headers.get(`x-codex-${tier}-window-minutes`)
  const windowMinutes = windowMinutesStr ? parseInt(windowMinutesStr, 10) : null

  const resetsAtStr = headers.get(`x-codex-${tier}-reset-at`)
  const resetsAt = resetsAtStr ? parseInt(resetsAtStr, 10) : null

  return {
    usedPercent,
    windowMinutes: Number.isFinite(windowMinutes) ? windowMinutes : null,
    resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
  }
}

export function formatCodexRateLimitWindow(
  label: string,
  window: CodexRateLimitWindow
): string {
  const left = Math.max(0, 100 - window.usedPercent).toFixed(0)
  const windowMinutes =
    typeof window.windowMinutes === "number" &&
    Number.isFinite(window.windowMinutes)
      ? `${window.windowMinutes}m`
      : "unknown"
  const resetAt =
    typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt)
      ? new Date(window.resetsAt * 1000).toISOString()
      : "unknown"

  return `${label}=${left}% left (window=${windowMinutes}, resetAt=${resetAt})`
}

/**
 * Codex emits these quota updates on both WebSocket and SSE response streams.
 * Schema: openai/codex, codex-rs/codex-api/src/rate_limits.rs.
 * Only the default Codex bucket belongs to an active text-model snapshot;
 * never attribute unrelated metered buckets or credit balances to that model.
 */
export function parseCodexRateLimitEvent(
  payload: Record<string, unknown>
): CodexRateLimitHeaderWindows | null {
  if (payload.type !== "codex.rate_limits") return null
  const limit = payload.metered_limit_name ?? payload.limit_name
  if (limit !== undefined && limit !== null && limit !== "codex") return null
  const limits = payload.rate_limits
  if (!limits || typeof limits !== "object" || Array.isArray(limits))
    return null
  const parseWindow = (value: unknown): CodexRateLimitWindow | null => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null
    const window = value as Record<string, unknown>
    const used = window.used_percent
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0)
      return null
    const minutes = window.window_minutes
    const reset = window.reset_at
    return {
      usedPercent: used,
      windowMinutes:
        typeof minutes === "number" &&
        Number.isSafeInteger(minutes) &&
        minutes > 0
          ? minutes
          : null,
      resetsAt:
        typeof reset === "number" &&
        Number.isSafeInteger(reset) &&
        reset > 0 &&
        reset <= 8.64e12
          ? reset
          : null,
    }
  }
  const details = limits as Record<string, unknown>
  const primary = parseWindow(details.primary)
  const secondary = parseWindow(details.secondary)
  return primary || secondary ? { primary, secondary } : null
}
