import { Injectable, Logger } from "@nestjs/common"
import { createHash } from "node:crypto"
import { OpenaiCompatService } from "../../llm/openai/openai-compat.service"
import {
  OpenaiFilesError,
  OpenaiFilesService,
} from "../../llm/openai/openai-files.service"
import { isAbortLikeError } from "../../llm/shared/abort-signal"
import { ModelRouterService } from "../../llm/shared/model-router.service"
import { UsageStatsService } from "../../usage"
import type { CodexResponsesContext } from "./codex-responses.service"
import type { OpenAiResponsesRequest } from "./openai-types"

const RESPONSES_TIMEOUT_MS = 300_000

export interface OpenaiCompatResponsesRoutingDecision {
  handle: boolean
  accountKey?: string
}

function collectFileIdsFromValue(value: unknown, out: Set<string>): void {
  if (!value || typeof value !== "object") return
  if (Array.isArray(value)) {
    for (const item of value) collectFileIdsFromValue(item, out)
    return
  }
  const obj = value as Record<string, unknown>
  if (typeof obj.file_id === "string" && obj.file_id.trim()) {
    out.add(obj.file_id.trim())
  }
  if (Array.isArray(obj.content)) {
    collectFileIdsFromValue(obj.content, out)
  }
  if (Array.isArray(obj.output)) {
    collectFileIdsFromValue(obj.output, out)
  }
}

export function extractResponsesFileIds(
  input: OpenAiResponsesRequest["input"]
): string[] {
  if (typeof input === "string" || input == null) return []
  const ids = new Set<string>()
  collectFileIdsFromValue(input, ids)
  return [...ids]
}

function containsVideoReference(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value)) {
    return value.some((item) => containsVideoReference(item))
  }
  const obj = value as Record<string, unknown>
  if (
    obj.type === "input_video_reference" ||
    obj.type === "video_metadata_call" ||
    obj.type === "video_read_call"
  ) {
    return true
  }
  if (Array.isArray(obj.content) && containsVideoReference(obj.content)) {
    return true
  }
  if (Array.isArray(obj.output) && containsVideoReference(obj.output)) {
    return true
  }
  return false
}

export function requestUsesOpenAiVideoOrFiles(
  req: OpenAiResponsesRequest
): boolean {
  if (extractResponsesFileIds(req.input).length > 0) return true
  if (containsVideoReference(req.input)) return true
  if (
    Array.isArray(req.tools) &&
    req.tools.some(
      (tool) =>
        tool &&
        typeof tool === "object" &&
        (tool as unknown as Record<string, unknown>).type === "video_read"
    )
  ) {
    return true
  }
  return false
}

export function prepareOpenAiCompatResponsesPayload(
  req: OpenAiResponsesRequest,
  model: string,
  stream: boolean
): Record<string, unknown> {
  const wire = structuredClone(req) as Record<string, unknown>
  wire.model = model
  wire.stream = stream
  delete wire.provider
  delete wire.history_policy
  delete wire.allow_temporary_history
  return wire
}

async function readUpstreamError(
  response: Response
): Promise<{ message: string; code: string; param: string | null }> {
  const fallback = {
    message: `OpenAI Responses upstream returned HTTP ${response.status}`,
    code: "responses_upstream_rejected",
    param: null as string | null,
  }
  const raw = await response.text().catch(() => "")
  if (!raw.trim()) return fallback
  try {
    const parsed = JSON.parse(raw) as {
      error?: { message?: unknown; code?: unknown; param?: unknown }
    }
    const err = parsed?.error
    if (err && typeof err === "object") {
      return {
        message:
          typeof err.message === "string" && err.message.trim()
            ? err.message
            : fallback.message,
        code:
          typeof err.code === "string" && err.code.trim()
            ? err.code
            : fallback.code,
        param: typeof err.param === "string" ? err.param : null,
      }
    }
  } catch {
    // Non-JSON upstream error
  }
  return {
    ...fallback,
    message: raw.slice(0, 400),
  }
}

function extractUsageTokens(usage: unknown): {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
} {
  if (!usage || typeof usage !== "object") {
    return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
  }
  const u = usage as Record<string, unknown>
  const details =
    u.input_tokens_details && typeof u.input_tokens_details === "object"
      ? (u.input_tokens_details as Record<string, unknown>)
      : undefined
  const num = (v: unknown) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0
  return {
    inputTokens: num(u.input_tokens),
    cachedInputTokens: num(details?.cached_tokens),
    outputTokens: num(u.output_tokens),
  }
}

/**
 * Native OpenAI Platform Responses API passthrough backed by `OpenaiCompatService`.
 *
 * Keeps `/v1/responses` payloads untouched (including `input_video_reference`,
 * `input_file` with `file_id`, and OpenAI server-side `video_read` tools) and
 * pins requests referencing uploaded files to the exact OpenAI API-key account
 * that owns those `file_id`s.
 */
@Injectable()
export class OpenaiCompatResponsesService {
  private readonly logger = new Logger(OpenaiCompatResponsesService.name)

  constructor(
    private readonly compatible: OpenaiCompatService,
    private readonly files: OpenaiFilesService,
    private readonly modelRouter: ModelRouterService,
    private readonly usage: UsageStatsService
  ) {}

  shouldHandle(
    req: OpenAiResponsesRequest,
    context: CodexResponsesContext
  ): OpenaiCompatResponsesRoutingDecision {
    const ownerHash = createHash("sha256").update(context.owner).digest("hex")
    const fileIds = extractResponsesFileIds(req.input)
    const resolution = this.files.resolveOwningAccountKey(ownerHash, fileIds)
    const usesVideoOrFiles = requestUsesOpenAiVideoOrFiles(req)

    if (req.provider === "codex") {
      if (resolution.matchedCount > 0 || usesVideoOrFiles) {
        throw new OpenaiFilesError(
          400,
          "invalid_request_error",
          "Requests using OpenAI Files API (/v1/files) or video_read require an OpenAI API-key account and cannot use provider: codex",
          "provider"
        )
      }
      return { handle: false }
    }

    if (resolution.matchedCount > 0 || usesVideoOrFiles) {
      return {
        handle: true,
        accountKey: resolution.accountKey,
      }
    }

    const route = this.modelRouter.resolveModel(req.model)
    if (route.backend === "openai-compat") {
      return { handle: true }
    }

    return { handle: false }
  }

  async create(
    req: OpenAiResponsesRequest,
    context: CodexResponsesContext,
    accountKey?: string
  ): Promise<Record<string, unknown>> {
    context.signal?.throwIfAborted()
    const model = this.modelRouter.resolveModel(req.model).model
    const lease = this.acquireAccount(model, accountKey)
    const payload = prepareOpenAiCompatResponsesPayload(req, model, false)
    const startedAt = Date.now()

    this.logger.log(
      `[OpenAI-Compat/NativeResponses] Non-stream request: model=${model}, account=${lease.label}`
    )

    try {
      const response = await fetch(lease.endpoint, {
        method: "POST",
        headers: lease.headers(lease.accessToken, false),
        body: JSON.stringify(payload),
        signal: context.signal
          ? AbortSignal.any([
              context.signal,
              AbortSignal.timeout(RESPONSES_TIMEOUT_MS),
            ])
          : AbortSignal.timeout(RESPONSES_TIMEOUT_MS),
        ...(lease.dispatcher ? { dispatcher: lease.dispatcher } : {}),
      } as RequestInit)

      if (!response.ok) {
        const detail = await readUpstreamError(response)
        if (
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 429
        ) {
          lease.abandon()
        } else {
          lease.reject(response.status, detail.message)
        }
        throw new OpenaiFilesError(
          response.status,
          detail.code,
          detail.message,
          detail.param
        )
      }

      const data = (await response.json()) as Record<string, unknown>
      lease.accept()
      const tokens = extractUsageTokens(data.usage)
      this.usage.recordOpenAiCompatUsage({
        transport: "responses-native",
        modelName: model,
        accountKey: lease.accountKey,
        accountLabel: lease.label,
        ...tokens,
        durationMs: Date.now() - startedAt,
      })
      return data
    } catch (error) {
      lease.abandon()
      if (error instanceof OpenaiFilesError) throw error
      if (context.signal?.aborted || isAbortLikeError(error)) throw error
      throw new OpenaiFilesError(
        502,
        "responses_upstream_failed",
        error instanceof Error
          ? error.message
          : "OpenAI Responses request failed"
      )
    }
  }

  async *stream(
    req: OpenAiResponsesRequest,
    context: CodexResponsesContext,
    accountKey?: string
  ): AsyncGenerator<string, void, unknown> {
    context.signal?.throwIfAborted()
    const model = this.modelRouter.resolveModel(req.model).model
    const lease = this.acquireAccount(model, accountKey)
    const payload = prepareOpenAiCompatResponsesPayload(req, model, true)
    const startedAt = Date.now()

    this.logger.log(
      `[OpenAI-Compat/NativeResponses] Stream request: model=${model}, account=${lease.label}`
    )

    let response: Response
    try {
      response = await fetch(lease.endpoint, {
        method: "POST",
        headers: lease.headers(lease.accessToken, true),
        body: JSON.stringify(payload),
        signal: context.signal
          ? AbortSignal.any([
              context.signal,
              AbortSignal.timeout(RESPONSES_TIMEOUT_MS),
            ])
          : AbortSignal.timeout(RESPONSES_TIMEOUT_MS),
        ...(lease.dispatcher ? { dispatcher: lease.dispatcher } : {}),
      } as RequestInit)
    } catch (error) {
      lease.abandon()
      if (context.signal?.aborted || isAbortLikeError(error)) throw error
      throw new OpenaiFilesError(
        502,
        "responses_upstream_failed",
        error instanceof Error
          ? error.message
          : "OpenAI Responses stream failed"
      )
    }

    if (!response.ok) {
      const detail = await readUpstreamError(response)
      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 429
      ) {
        lease.abandon()
      } else {
        lease.reject(response.status, detail.message)
      }
      throw new OpenaiFilesError(
        response.status,
        detail.code,
        detail.message,
        detail.param
      )
    }

    if (!response.body) {
      lease.abandon()
      throw new OpenaiFilesError(
        502,
        "responses_invalid_stream",
        "OpenAI Responses upstream returned an empty stream"
      )
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let usageTokens = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }

    const inspectFrameForUsage = (frame: string) => {
      const dataLines = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
      if (dataLines.length === 0) return
      const joined = dataLines.join("\n")
      if (!joined || joined === "[DONE]") return
      try {
        const parsed = JSON.parse(joined) as {
          type?: string
          response?: { usage?: unknown }
        }
        if (parsed.type === "response.completed" && parsed.response?.usage) {
          usageTokens = extractUsageTokens(parsed.response.usage)
        }
      } catch {
        // Ignore non-JSON SSE data frames
      }
    }

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const normalized = buffer.replace(/\r\n/g, "\n")
        const parts = normalized.split("\n\n")
        buffer = parts.pop() ?? ""
        for (const frame of parts) {
          const trimmed = frame.trim()
          if (!trimmed) continue
          inspectFrameForUsage(trimmed)
          yield `${trimmed}\n\n`
        }
      }

      buffer += decoder.decode()
      const trailing = buffer.replace(/\r\n/g, "\n").trim()
      if (trailing) {
        inspectFrameForUsage(trailing)
        yield `${trailing}\n\n`
      }

      lease.accept()
      this.usage.recordOpenAiCompatUsage({
        transport: "responses-native",
        modelName: model,
        accountKey: lease.accountKey,
        accountLabel: lease.label,
        ...usageTokens,
        durationMs: Date.now() - startedAt,
      })
    } catch (error) {
      lease.abandon()
      if (context.signal?.aborted || isAbortLikeError(error)) throw error
      throw error
    } finally {
      reader.releaseLock()
    }
  }

  private acquireAccount(model: string, accountKey?: string) {
    const lease = this.compatible.acquireNativeApiAccount({
      endpoint: "responses",
      model,
      accountKey,
      preferOfficial: true,
      defaultLabel: "OpenAI Responses API",
    })
    if (!lease) {
      throw new OpenaiFilesError(
        503,
        "responses_account_unavailable",
        accountKey
          ? "The OpenAI API-key account that owns the referenced file is currently unavailable"
          : "No OpenAI API-key account is configured for native Responses / video / file requests"
      )
    }
    return lease
  }
}
