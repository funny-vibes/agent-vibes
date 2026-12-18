/** Official CLI management-plane operations used for profiles, usage and models. */

import { HttpProxyAgent } from "http-proxy-agent"
import { HttpsProxyAgent } from "https-proxy-agent"
import { SocksProxyAgent } from "socks-proxy-agent"
import { buildKiroCliHeaders } from "./headers"
import { getKiroProfileRegion } from "./protocol-types"

export interface KiroRestRequestContext {
  accessToken: string
  proxyUrl?: string
  /** When set to "API_KEY", adds a `tokentype: API_KEY` header to requests. */
  tokenType?: "API_KEY"
  region?: string
  profileArn?: string
}

interface ListProfilesResponse {
  profiles?: Array<{ arn?: string }>
}

function buildProxyDispatcher(proxyUrl?: string): unknown {
  if (!proxyUrl) return undefined
  const trimmed = proxyUrl.trim()
  if (!trimmed) return undefined
  try {
    const url = new URL(trimmed)
    if (
      url.protocol === "socks:" ||
      url.protocol === "socks5:" ||
      url.protocol === "socks4:"
    ) {
      return new SocksProxyAgent(trimmed)
    }
    if (url.protocol === "http:") {
      return new HttpProxyAgent(trimmed)
    }
    if (url.protocol === "https:") {
      return new HttpsProxyAgent(trimmed)
    }
  } catch {
    // ignore malformed proxy URL
  }
  return undefined
}

async function callKiroManagement(
  operation: string,
  body: Record<string, unknown> & {
    origin?: string
    profileArn?: string
    isEmailRequired?: boolean
  },
  ctx: KiroRestRequestContext
): Promise<Response> {
  const region = getKiroProfileRegion(ctx.profileArn, ctx.region)
  const url = new URL(`https://management.${region}.kiro.dev/`)
  for (const key of ["origin", "profileArn", "isEmailRequired"] as const) {
    if (body[key] !== undefined) url.searchParams.set(key, String(body[key]))
  }
  const headers: Record<string, string> = {
    ...buildKiroCliHeaders(),
    "Content-Type": "application/x-amz-json-1.0",
    "X-Amz-Target": operation,
    Accept: "application/json",
    Authorization: `Bearer ${ctx.accessToken}`,
  }
  if (ctx.tokenType) headers["tokentype"] = ctx.tokenType
  const fetchOptions: RequestInit & { dispatcher?: unknown } = {
    method: "POST",
    body: JSON.stringify(body),
    headers,
    signal: AbortSignal.timeout(30_000),
  }
  const dispatcher = buildProxyDispatcher(ctx.proxyUrl)
  if (dispatcher) fetchOptions.dispatcher = dispatcher
  return fetch(url.toString(), fetchOptions)
}

/**
 * Resolve the account profile ARN by calling
 * `AmazonCodeWhispererService.ListAvailableProfiles` and returning the first ARN.
 *
 * Returns null when the upstream returns no profiles; the caller may then
 * fall back to refreshing the OIDC token (which also returns profileArn).
 */
export async function listAvailableProfileArn(
  ctx: KiroRestRequestContext
): Promise<string | null> {
  const response = await callKiroManagement(
    "AmazonCodeWhispererService.ListAvailableProfiles",
    { maxResults: 10 },
    ctx
  )
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    throw new Error(
      `ListAvailableProfiles failed: HTTP ${response.status} ${text.slice(0, 240)}`
    )
  }
  const body = (await response.json()) as ListProfilesResponse
  const profile = body.profiles?.find(
    (entry) => typeof entry.arn === "string" && entry.arn.trim() !== ""
  )
  return profile?.arn?.trim() || null
}

// ── Usage / Subscription info ─────────────────────────────────────────

export interface KiroUsageLimitsResponse {
  usageBreakdownList?: Array<{
    resourceType?: string
    currentUsage?: number
    currentUsageWithPrecision?: number
    usageLimit?: number
    usageLimitWithPrecision?: number
    currency?: string
    unit?: string
    overageRate?: number
    currentOverages?: number
    currentOveragesWithPrecision?: number
    overageCharges?: number
    overageCap?: number
    overageCapWithPrecision?: number
    freeTrialInfo?: {
      currentUsage?: number
      usageLimit?: number
      freeTrialStatus?: string
      freeTrialExpiry?: string | number
    }
  }>
  nextDateReset?: string | number
  subscriptionInfo?: {
    subscriptionName?: string
    subscriptionTitle?: string
    type?: string
    status?: string
  }
  userInfo?: {
    email?: string
    userId?: string
  }
}

/**
 * Fetch the account's usage limits and subscription info from the Kiro API.
 * Matches the captured official CLI `AmazonCodeWhispererService.GetUsageLimits`.
 */
export async function getKiroUsageLimits(
  ctx: KiroRestRequestContext
): Promise<KiroUsageLimitsResponse> {
  const response = await callKiroManagement(
    "AmazonCodeWhispererService.GetUsageLimits",
    { profileArn: ctx.profileArn, isEmailRequired: true },
    ctx
  )
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    throw new Error(
      `getUsageLimits failed: HTTP ${response.status} ${text.slice(0, 240)}`
    )
  }
  return (await response.json()) as KiroUsageLimitsResponse
}

// ── Model discovery ───────────────────────────────────────────────────

export interface KiroModelInfo {
  modelId: string
  modelName: string
  description?: string
  rateMultiplier?: number
  rateUnit?: string
  supportedInputTypes?: string[]
  additionalModelRequestFieldsSchema?: Record<string, unknown>
  tokenLimits?: {
    maxInputTokens?: number
    maxOutputTokens?: number
  }
  promptCaching?: {
    supportsPromptCaching?: boolean
    minimumTokensPerCacheCheckpoint?: number
    maximumCacheCheckpointsPerRequest?: number
  }
}

interface ListModelsResponse {
  models?: KiroModelInfo[]
  defaultModel?: KiroModelInfo
  nextToken?: string
}

/**
 * Fetch the list of available models from the Kiro API.
 * Matches the captured official CLI management-plane operation.
 */
export async function listKiroAvailableModels(
  ctx: KiroRestRequestContext
): Promise<KiroModelInfo[]> {
  const models: KiroModelInfo[] = []
  let nextToken: string | undefined
  do {
    const response = await callKiroManagement(
      "KiroControlPlaneBearerService.ListAvailableModels",
      { origin: "KIRO_CLI", profileArn: ctx.profileArn, nextToken },
      ctx
    )
    if (!response.ok) {
      throw new Error(`ListAvailableModels failed: HTTP ${response.status}`)
    }
    const body = (await response.json()) as ListModelsResponse
    if (Array.isArray(body.models)) models.push(...body.models)
    nextToken = body.nextToken
  } while (nextToken)
  return models
}
