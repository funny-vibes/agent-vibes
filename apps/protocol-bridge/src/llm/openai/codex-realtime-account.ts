import type { Dispatcher } from "undici"

export const CODEX_VOICE_POOL_MODEL = "codex-voice"

export interface CodexRealtimeAccountLease {
  readonly accountKey: string
  readonly label: string
  readonly accessToken: string
  readonly proxyUrl?: string
  refreshAccessToken(reason: string): Promise<string | null>
  accept(): void
  reject(statusCode: number, detail?: string, retryAfterSeconds?: number): void
  /**
   * Settle the lease without a verdict on the account.
   *
   * For a request *we* abandoned where upstream never got the chance to answer.
   */
  abandon(): void
}

/**
 * A lease for a Codex voice call: the account, plus how its Codex backend is
 * reached — the call endpoint, the Codex identity headers for a token, and
 * the account's proxy.
 */
export interface CodexVoiceAccountLease extends CodexRealtimeAccountLease {
  readonly callUrl: string
  headers(accessToken: string): Record<string, string>
  readonly dispatcher?: Dispatcher
}

export interface CodexAudioAccountLease extends CodexRealtimeAccountLease {
  readonly endpoint: string
  headers(accessToken: string): Record<string, string>
  readonly dispatcher?: Dispatcher
}
