/** Forwardable Claude Code request headers, checked against the local 2.1.302 client.
 * Authentication and hop-by-hop headers belong to the bridge, not the caller.
 */
export const CLAUDE_CODE_FORWARDED_HEADERS = [
  "anthropic-version",
  "anthropic-beta",
  "anthropic-dangerous-direct-browser-access",
  "anthropic-client-platform",
  "x-app",
  "user-agent",
  "x-stainless-lang",
  "x-stainless-runtime",
  "x-stainless-runtime-version",
  "x-stainless-package-version",
  "x-stainless-os",
  "x-stainless-arch",
  "x-stainless-retry-count",
  "x-stainless-timeout",
  "x-stainless-helper-method",
  "x-claude-code-session-id",
  "x-client-request-id",
] as const

export function isClaudeOAuthToken(apiKey: string | null | undefined): boolean {
  return apiKey?.startsWith("sk-ant-oat") === true
}

/** A frontend-shaping hint, never an authentication or authorization check. */
export function looksLikeRealCcCliRequest(
  body: Record<string, unknown> | undefined,
  forwardHeaders?: Record<string, string | undefined>
): boolean {
  if (!body) return false

  const userAgent = forwardHeaders?.["user-agent"]?.toLowerCase().trim() || ""
  const uaSignal = userAgent.startsWith("claude-cli/")

  const system = body.system
  const firstBlockText =
    Array.isArray(system) &&
    system.length > 0 &&
    system[0] &&
    typeof system[0] === "object" &&
    typeof (system[0] as { text?: unknown }).text === "string"
      ? (system[0] as { text: string }).text
      : ""
  const billingSignal = firstBlockText.startsWith("x-anthropic-billing-header:")

  const metadata = body.metadata
  const userId =
    metadata && typeof metadata === "object"
      ? (metadata as { user_id?: unknown }).user_id
      : undefined
  const userIdSignal = typeof userId === "string" && userId.trim().length > 0

  // A lone user-agent or metadata field does not identify the frontend.
  const signalCount =
    (uaSignal ? 1 : 0) + (billingSignal ? 1 : 0) + (userIdSignal ? 1 : 0)
  return signalCount >= 2
}
