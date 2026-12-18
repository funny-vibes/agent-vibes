import { Injectable } from "@nestjs/common"
import { OpenaiCompatService } from "./openai-compat.service"
import { CodexService } from "./codex.service"
import { UsageStatsService } from "../../usage"
import { isAbortLikeError } from "../shared/abort-signal"

export class AudioError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}
export interface AudioRequest {
  model: string
  provider?: "codex" | "openai-compat"
  endpoint: "audio/transcriptions" | "audio/speech"
  body: FormData | Record<string, unknown>
  signal?: AbortSignal
}
/** File audio uses an explicitly selected account pool. It never creates a
 * chat turn or silently changes provider/model after a failed audio dispatch. */
@Injectable()
export class FileAudioService {
  constructor(
    private readonly codex: CodexService,
    private readonly compatible: OpenaiCompatService,
    private readonly usage: UsageStatsService
  ) {}

  async request(input: AudioRequest): Promise<Response> {
    input.signal?.throwIfAborted()
    const provider = input.provider ?? "openai-compat"
    const lease =
      provider === "codex"
        ? await this.codex.acquireCodexAudioAccount(input.model, input.endpoint)
        : this.compatible.acquireAudioAccount(input.model, input.endpoint)
    if (!lease)
      throw new AudioError(
        503,
        "audio_account_unavailable",
        "No API audio account is configured; Codex OAuth chat and Live access do not grant file Audio API access"
      )
    const start = Date.now()
    let token = lease.accessToken
    let refreshed = false
    try {
      for (;;) {
        const headers = lease.headers(token)
        const multipart = input.body instanceof FormData
        if (multipart) {
          for (const key of Object.keys(headers))
            if (key.toLowerCase() === "content-type") delete headers[key]
        }
        const response = await fetch(lease.endpoint, {
          method: "POST",
          headers,
          body: multipart
            ? (input.body as FormData)
            : JSON.stringify(input.body),
          signal: input.signal
            ? AbortSignal.any([input.signal, AbortSignal.timeout(120000)])
            : AbortSignal.timeout(120000),
          ...(lease.dispatcher ? { dispatcher: lease.dispatcher } : {}),
        } as RequestInit)
        if (response.status === 401 && !refreshed) {
          await response.body?.cancel()
          refreshed = true
          const next = await lease.refreshAccessToken(
            "Codex file audio HTTP 401"
          )
          if (next) {
            token = next
            continue
          }
        }
        if (!response.ok) {
          await response.body?.cancel()
          if (
            response.status >= 400 &&
            response.status < 500 &&
            response.status !== 429
          )
            lease.abandon()
          else
            lease.reject(
              response.status,
              "file audio upstream rejected request"
            )
          throw new AudioError(
            response.status,
            "audio_upstream_rejected",
            `Audio upstream returned HTTP ${response.status}`
          )
        }
        const contentType = response.headers.get("content-type") || ""
        if (
          input.endpoint === "audio/speech" &&
          !/^(audio\/|application\/octet-stream)/i.test(contentType)
        ) {
          await response.body?.cancel()
          lease.abandon()
          throw new AudioError(
            502,
            "audio_invalid_response",
            "Audio upstream did not return audio"
          )
        }
        lease.accept()
        // Report only supplied token usage. No duration-to-token estimates.
        const usage = this.usage
        const record = (raw?: Record<string, unknown>) => {
          const n = (key: string) =>
            typeof raw?.[key] === "number" &&
            Number.isSafeInteger(raw[key]) &&
            raw[key] >= 0
              ? raw[key]
              : 0
          const writeUsage =
            provider === "codex"
              ? usage.recordCodexUsage.bind(usage)
              : usage.recordOpenAiCompatUsage.bind(usage)
          writeUsage({
            transport: input.endpoint,
            modelName: input.model,
            accountKey: lease.accountKey,
            accountLabel: lease.label,
            inputTokens: n("input_tokens"),
            cachedInputTokens: 0,
            outputTokens: n("output_tokens"),
            durationMs: Date.now() - start,
          })
        }
        if (input.endpoint === "audio/transcriptions") {
          const data = (await response.json()) as Record<string, unknown>
          if (typeof data.text !== "string")
            throw new AudioError(
              502,
              "audio_invalid_response",
              "Audio upstream returned no transcript"
            )
          record(
            data.usage && typeof data.usage === "object"
              ? (data.usage as Record<string, unknown>)
              : undefined
          )
          return Response.json(data, {
            headers: {
              "X-Agent-Vibes-Provider": provider,
              "X-Agent-Vibes-Model": input.model,
            },
          })
        }
        if (!response.body)
          throw new AudioError(
            502,
            "audio_invalid_response",
            "Audio upstream returned no audio stream"
          )
        const reader = response.body.getReader()
        let recorded = false
        const finish = () => {
          if (!recorded) {
            recorded = true
            record()
          }
        }
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const chunk = await reader.read()
              if (chunk.done) {
                finish()
                controller.close()
              } else controller.enqueue(chunk.value)
            } catch (error) {
              finish()
              controller.error(error)
            }
          },
          async cancel(reason) {
            finish()
            await reader.cancel(reason)
          },
        })
        return new Response(body, {
          headers: {
            "Content-Type": contentType,
            "X-Agent-Vibes-Provider": provider,
            "X-Agent-Vibes-Model": input.model,
          },
        })
      }
    } catch (error) {
      lease.abandon()
      if (error instanceof AudioError) throw error
      if (input.signal?.aborted || isAbortLikeError(error)) throw error
      // A lost response is not permission to make another paid request.
      throw new AudioError(
        502,
        "audio_result_unknown",
        "The audio request did not return a confirmed result"
      )
    }
  }
}
