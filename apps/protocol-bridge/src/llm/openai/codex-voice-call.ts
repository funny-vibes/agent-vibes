import {
  GptRequestError,
  readGptProvider,
  resolveGptHistoryPolicy,
  type GptHistoryPolicy,
  type GptProvider,
} from "../shared/gpt-api-contract"

const MAX_REALTIME_SDP_LENGTH = 1_000_000
const MAX_REALTIME_SESSION_LENGTH = 64_000

export const DEFAULT_CODEX_VOICE_MODEL = "gpt-live-1-codex"

export interface CodexRealtimeCallRequest {
  sdp: string
  session: Record<string, unknown>
  provider: GptProvider
  historyPolicy: GptHistoryPolicy
}

export interface CodexRealtimeCallResult {
  callId: string
  sdp: string
  transport: "codex-voice"
  /** Internal account binding; never serialize credentials to callers. */
  accountKey?: string
}

export class CodexRealtimeRequestError extends Error {
  constructor(
    message: string,
    public readonly param: string | null = null
  ) {
    super(message)
    this.name = "CodexRealtimeRequestError"
  }
}

export class CodexRealtimeServiceError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message)
    this.name = "CodexRealtimeServiceError"
  }
}

export interface RealtimeSdpOptions {
  provider?: unknown
  historyPolicy?: unknown
}

/**
 * The voices Codex voice speaks with, and its default.
 */
export const CODEX_VOICE_VOICES: readonly string[] = [
  "juniper",
  "maple",
  "spruce",
  "ember",
  "vale",
  "breeze",
  "arbor",
  "sol",
  "cove",
]
export const CODEX_VOICE_DEFAULT_VOICE = "cove"

export function isCodexVoiceSession(session: Record<string, unknown>): boolean {
  return typeof session.model === "string" && /^gpt-live/.test(session.model)
}

export function resolveCodexVoice(session: Record<string, unknown>): {
  voice: string
  replaced?: string
} {
  const requested = requestedVoice(session)
  if (requested && CODEX_VOICE_VOICES.includes(requested.toLowerCase())) {
    return { voice: requested.toLowerCase() }
  }
  if (requested) {
    throw new GptRequestError(
      `Unsupported Codex voice: ${requested}`,
      "session.voice"
    )
  }
  return { voice: CODEX_VOICE_DEFAULT_VOICE }
}

/** The fields Codex voice accepts at call creation, in its own shape. */
export function buildCodexVoiceSession(
  session: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { model: session.model }
  if (typeof session.instructions === "string") {
    out.instructions = session.instructions
  }
  out.audio = { output: { voice: resolveCodexVoice(session).voice } }
  if (isRecord(session.delegation)) out.delegation = session.delegation
  if (Array.isArray(session.initial_items)) {
    out.initial_items = session.initial_items
  }
  return out
}

export function codexVoiceCallUrl(callUrl: string): string {
  const url = new URL(callUrl)
  url.searchParams.set("intent", "quicksilver")
  url.searchParams.set("architecture", "avas")
  return url.toString()
}

/** The call id Codex voice names in the Location of a created call. */
export function codexVoiceCallId(location: string | null): string | null {
  if (!location) return null
  const segments = location.split("?")[0]!.split("/").filter(Boolean)
  const last = segments[segments.length - 1]
  return last && /^(rtc_[A-Za-z0-9_-]+|[0-9a-f-]{36})$/.test(last) ? last : null
}

function normalizeSdp(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new CodexRealtimeRequestError(
      "sdp is required and must be a string",
      "sdp"
    )
  }
  if (value.length > MAX_REALTIME_SDP_LENGTH) {
    throw new CodexRealtimeRequestError(
      `sdp exceeds ${MAX_REALTIME_SDP_LENGTH} characters`,
      "sdp"
    )
  }
  if (!/^v=0(?:\r?\n|$)/.test(value)) {
    throw new CodexRealtimeRequestError(
      "sdp must be a browser-generated WebRTC offer",
      "sdp"
    )
  }
  if (!/(?:^|\r?\n)m=audio\s/.test(value)) {
    throw new CodexRealtimeRequestError(
      "sdp must include an audio media section",
      "sdp"
    )
  }
  if (!/(?:^|\r?\n)m=application\s.*webrtc-datachannel/.test(value)) {
    throw new CodexRealtimeRequestError(
      "sdp must include a WebRTC data channel for Realtime events",
      "sdp"
    )
  }
  return value
}

function normalizeSession(value: unknown): Record<string, unknown> {
  if (value == null) {
    return { type: "realtime", model: DEFAULT_CODEX_VOICE_MODEL }
  }
  if (!isRecord(value)) {
    throw new CodexRealtimeRequestError(
      "session must be a JSON object",
      "session"
    )
  }

  const serialized = JSON.stringify(value)
  if (serialized.length > MAX_REALTIME_SESSION_LENGTH) {
    throw new CodexRealtimeRequestError(
      `session exceeds ${MAX_REALTIME_SESSION_LENGTH} characters`,
      "session"
    )
  }

  const type = value.type ?? "realtime"
  if (type !== "realtime") {
    throw new CodexRealtimeRequestError(
      "session.type must be realtime",
      "session.type"
    )
  }

  const model = value.model ?? DEFAULT_CODEX_VOICE_MODEL
  if (
    typeof model !== "string" ||
    model.trim() === "" ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(model)
  ) {
    throw new CodexRealtimeRequestError(
      "session.model must be a valid model identifier",
      "session.model"
    )
  }

  return { ...value, type, model }
}

export function normalizeCodexRealtimeCallRequest(
  value: unknown
): CodexRealtimeCallRequest {
  if (!isRecord(value)) {
    throw new CodexRealtimeRequestError(
      "request body must be a JSON object",
      null
    )
  }

  if (value.session != null && !isRecord(value.session)) {
    throw new GptRequestError("session must be a JSON object", "session")
  }
  const rawSession = isRecord(value.session) ? value.session : {}
  for (const field of [
    "provider",
    "history_policy",
    "allow_temporary_history",
  ]) {
    if (
      value[field] !== undefined &&
      rawSession[field] !== undefined &&
      value[field] !== rawSession[field]
    ) {
      throw new GptRequestError(
        `${field} conflicts with session.${field}`,
        field
      )
    }
  }
  const provider =
    readGptProvider(value.provider ?? rawSession.provider) ?? "codex"
  const session = normalizeSession(
    rawSession.model === undefined
      ? { ...rawSession, model: DEFAULT_CODEX_VOICE_MODEL }
      : value.session
  )
  if (!isCodexVoiceSession(session)) {
    throw new GptRequestError(
      "Codex voice requires a gpt-live* model",
      "session.model"
    )
  }
  const historyPolicy = resolveGptHistoryPolicy({
    history_policy: value.history_policy ?? rawSession.history_policy,
    allow_temporary_history:
      value.allow_temporary_history ?? rawSession.allow_temporary_history,
  })
  const allowed = [
    "type",
    "model",
    "voice",
    "audio",
    "provider",
    "history_policy",
    "allow_temporary_history",
    "instructions",
    "delegation",
    "initial_items",
  ]
  for (const field of Object.keys(session)) {
    if (!allowed.includes(field)) {
      throw new GptRequestError(
        `Unsupported session.${field} for codex`,
        `session.${field}`
      )
    }
  }
  if (session.audio !== undefined) {
    if (
      !isRecord(session.audio) ||
      Object.keys(session.audio).some((key) => key !== "output") ||
      !isRecord(session.audio.output) ||
      Object.keys(session.audio.output).some((key) => key !== "voice")
    ) {
      throw new GptRequestError(
        "Only session.audio.output.voice is supported",
        "session.audio"
      )
    }
    if (
      session.voice !== undefined &&
      session.audio.output.voice !== undefined &&
      session.voice !== session.audio.output.voice
    ) {
      throw new GptRequestError(
        "session.voice conflicts with session.audio.output.voice",
        "session.voice"
      )
    }
  }
  const requested =
    session.voice ??
    (isRecord(session.audio) && isRecord(session.audio.output)
      ? session.audio.output.voice
      : undefined)
  if (
    requested !== undefined &&
    (typeof requested !== "string" || !requested.trim())
  ) {
    throw new GptRequestError(
      "voice must be a non-empty string",
      "session.voice"
    )
  }
  if (
    session.instructions !== undefined &&
    typeof session.instructions !== "string"
  ) {
    throw new GptRequestError(
      "instructions must be a string",
      "session.instructions"
    )
  }
  if (
    session.initial_items !== undefined &&
    !Array.isArray(session.initial_items)
  ) {
    throw new GptRequestError(
      "initial_items must be an array",
      "session.initial_items"
    )
  }
  if (session.delegation !== undefined && !isRecord(session.delegation)) {
    throw new GptRequestError(
      "delegation must be an object",
      "session.delegation"
    )
  }
  for (const field of [
    "provider",
    "history_policy",
    "allow_temporary_history",
  ]) {
    delete session[field]
  }
  return { sdp: normalizeSdp(value.sdp), session, provider, historyPolicy }
}

function parseMultipartField(
  part: string
): { name: string; value: string } | null {
  const separator = part.indexOf("\r\n\r\n")
  if (separator < 0) return null

  const rawHeaders = part.slice(0, separator)
  const disposition = rawHeaders
    .split("\r\n")
    .find((line) => /^content-disposition:/i.test(line))
  const name = disposition?.match(/(?:^|;)\s*name="([^"]+)"/i)?.[1]
  if (!name) return null

  return {
    name,
    value: part.slice(separator + 4).replace(/\r\n$/, ""),
  }
}

export function parseRealtimeMultipartBody(
  body: Buffer,
  contentType: string
): CodexRealtimeCallRequest {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i)
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2]
  if (!boundary) {
    throw new CodexRealtimeRequestError("multipart boundary is missing", null)
  }

  const fields = new Map<string, string>()
  for (const rawPart of body.toString("utf8").split(`--${boundary}`)) {
    const part = rawPart.replace(/^\r\n/, "")
    if (!part || part === "--\r\n" || part === "--") continue
    const field = parseMultipartField(part)
    if (!field) continue
    if (fields.has(field.name)) {
      throw new CodexRealtimeRequestError(
        `multipart field ${field.name} must appear only once`,
        field.name
      )
    }
    fields.set(field.name, field.value)
  }

  const rawSession = fields.get("session")
  let session: unknown
  if (rawSession != null) {
    try {
      session = JSON.parse(rawSession)
    } catch {
      throw new CodexRealtimeRequestError(
        "session must contain valid JSON",
        "session"
      )
    }
  }

  return normalizeCodexRealtimeCallRequest({
    sdp: fields.get("sdp"),
    provider: fields.get("provider"),
    history_policy: fields.get("history_policy"),
    session,
  })
}

export function parseCodexRealtimeCallRequest(
  body: unknown,
  contentType: string,
  sdpOptions: RealtimeSdpOptions = {}
): CodexRealtimeCallRequest {
  const normalizedContentType = contentType.toLowerCase()
  if (normalizedContentType.startsWith("multipart/form-data")) {
    if (!Buffer.isBuffer(body)) {
      throw new CodexRealtimeRequestError(
        "multipart request body is unavailable",
        null
      )
    }
    return parseRealtimeMultipartBody(body, contentType)
  }

  if (
    normalizedContentType.startsWith("application/sdp") ||
    normalizedContentType.startsWith("text/plain")
  ) {
    const sdp = Buffer.isBuffer(body) ? body.toString("utf8") : body
    return normalizeCodexRealtimeCallRequest({
      sdp,
      provider: sdpOptions.provider,
      history_policy: sdpOptions.historyPolicy,
    })
  }

  return normalizeCodexRealtimeCallRequest(body)
}

function requestedVoice(session: Record<string, unknown>): string | null {
  if (typeof session.voice === "string" && session.voice.trim()) {
    return session.voice.trim()
  }
  const audio = isRecord(session.audio) ? session.audio : null
  const output = audio && isRecord(audio.output) ? audio.output : null
  return output && typeof output.voice === "string" && output.voice.trim()
    ? output.voice.trim()
    : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}
