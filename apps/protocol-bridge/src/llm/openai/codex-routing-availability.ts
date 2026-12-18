import {
  resolveCodexUsageBucket,
  type CodexUsageBucket,
} from "./codex-usage-cache"
import { CODEX_WEEKLY_WINDOW_MINUTES } from "./codex-rate-limit-policy"
import type { CodexRateLimitSnapshot } from "../shared/backend-pool-status"

export const CODEX_ROUTING_SNAPSHOT_TTL_MS = 5 * 60_000

/** Deliberately excludes identity, credentials, balances and upstream errors. */
export interface CodexRoutingCandidate {
  eligible: boolean
  cooldownUntil: number
  snapshot: CodexRateLimitSnapshot | null
  usage?: {
    bucket: CodexUsageBucket
    scope: "model" | "mapped_account" | "account"
  }
}

export interface CodexRoutingModelAvailability {
  model: string
  state: "available" | "unavailable" | "unknown"
  reason: string
  observedAt: string | null
  expiresAt: string | null
  retryAt: string | null
}

export function aggregateCodexRoutingAvailability(
  model: string,
  candidates: readonly CodexRoutingCandidate[],
  now: number
): CodexRoutingModelAvailability {
  const result = (
    state: CodexRoutingModelAvailability["state"],
    reason: string,
    observedAt: number | null = null,
    expiresAt: number | null = null,
    retryAt: number | null = null
  ): CodexRoutingModelAvailability => ({
    model,
    state,
    reason,
    observedAt: observedAt === null ? null : new Date(observedAt).toISOString(),
    expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    retryAt: retryAt === null ? null : new Date(retryAt).toISOString(),
  })
  const eligible = candidates.filter((candidate) => candidate.eligible)
  if (!eligible.length)
    return result("unavailable", "no_eligible_account", now, now + 15_000)
  let unknown = false
  const blocked: CodexRoutingModelAvailability[] = []
  for (const candidate of eligible) {
    if (
      !Number.isFinite(candidate.cooldownUntil) ||
      candidate.cooldownUntil > 8.64e15
    ) {
      unknown = true
      continue
    }
    if (candidate.cooldownUntil > now) {
      blocked.push(
        result(
          "unavailable",
          "cooldown",
          now,
          Math.min(
            now + CODEX_ROUTING_SNAPSHOT_TTL_MS,
            candidate.cooldownUntil
          ),
          candidate.cooldownUntil
        )
      )
      continue
    }
    const usage = resolveCodexUsageBucket(candidate.usage?.bucket, now)
    if (
      candidate.usage &&
      candidate.usage.bucket.observedAt >=
        (candidate.snapshot?.updatedAt || 0) &&
      !usage
    ) {
      // An expired denial must not resurrect an older positive header snapshot.
      unknown = true
      continue
    }
    if (usage && usage.observedAt >= (candidate.snapshot?.updatedAt || 0)) {
      const reason = `fresh_${candidate.usage!.scope}_usage`
      if (usage.state === "available")
        return result("available", reason, usage.observedAt, usage.expiresAt)
      blocked.push(
        result(
          "unavailable",
          reason,
          usage.observedAt,
          usage.expiresAt,
          usage.retryAt
        )
      )
      continue
    }
    const snapshot = candidate.snapshot
    const windows = snapshot
      ? [snapshot.primary, snapshot.secondary].filter(
          (window) => window != null
        )
      : []
    // Require both quota windows: a partial header must not hide exhaustion.
    if (
      !snapshot ||
      snapshot.model !== model ||
      windows.length !== 2 ||
      !Number.isFinite(snapshot.updatedAt) ||
      snapshot.updatedAt > now ||
      snapshot.updatedAt <= 0 ||
      windows.some(
        (window) =>
          !Number.isFinite(window.usedPercent) ||
          window.usedPercent < 0 ||
          !Number.isFinite(window.resetsAt) ||
          window.resetsAt === null ||
          window.resetsAt * 1000 <= now ||
          window.resetsAt * 1000 > 8.64e15
      )
    ) {
      unknown = true
      continue
    }
    const expiresAt = Math.min(
      snapshot.updatedAt + CODEX_ROUTING_SNAPSHOT_TTL_MS,
      ...windows.map((window) => window.resetsAt! * 1000)
    )
    if (expiresAt <= now) {
      unknown = true
      continue
    }
    const exhausted = windows.filter((window) =>
      window.windowMinutes === CODEX_WEEKLY_WINDOW_MINUTES
        ? window.usedPercent > 99
        : window.usedPercent >= 100
    )
    if (!exhausted.length)
      return result(
        "available",
        "fresh_quota_snapshot",
        snapshot.updatedAt,
        expiresAt
      )
    blocked.push(
      result(
        "unavailable",
        "quota_exhausted",
        snapshot.updatedAt,
        expiresAt,
        Math.max(...exhausted.map((window) => window.resetsAt! * 1000))
      )
    )
  }
  if (unknown) return result("unknown", "missing_or_stale_quota_snapshot")
  return result(
    "unavailable",
    "all_eligible_accounts_blocked",
    Math.min(...blocked.map((entry) => Date.parse(entry.observedAt!))),
    Math.min(...blocked.map((entry) => Date.parse(entry.expiresAt!))),
    blocked.some((entry) => entry.retryAt !== null)
      ? Math.min(
          ...blocked
            .filter((entry) => entry.retryAt !== null)
            .map((entry) => Date.parse(entry.retryAt!))
        )
      : null
  )
}
