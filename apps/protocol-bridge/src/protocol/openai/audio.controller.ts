import {
  Body,
  Controller,
  HttpException,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common"
import {
  ApiConsumes,
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from "@nestjs/swagger"
import type { FastifyReply, FastifyRequest } from "fastify"
import { Readable } from "node:stream"
import {
  FileAudioService,
  AudioError,
} from "../../llm/openai/file-audio.service"
import { RequiredApiKeyGuard } from "../../shared/required-api-key.guard"
import { GptRequestError } from "../../llm/shared/gpt-api-contract"
import { openAiErrorTypeFromStatus } from "./openai-error"

const MAX_FILE = 25 * 1024 * 1024
const fail = (message: string, param: string): never => {
  throw new GptRequestError(message, param)
}
export async function parseTranscription(
  body: unknown,
  contentType: string
): Promise<{ model: string; body: FormData }> {
  if (!Buffer.isBuffer(body) || !/^multipart\/form-data;/i.test(contentType))
    fail("Send a multipart audio file", "file")
  const form = await new Response(new Uint8Array(body as Buffer), {
    headers: { "Content-Type": contentType },
  })
    .formData()
    .catch(() => fail("Invalid multipart body", "file"))
  for (const key of new Set(form.keys()))
    if (key !== "timestamp_granularities[]" && form.getAll(key).length !== 1)
      fail("Duplicate audio parameter", key)
  const file = form.get("file"),
    model = form.get("model")
  if (!(file instanceof Blob) || !file.size || file.size > MAX_FILE)
    fail("Send a nonempty audio file no larger than 25 MB", "file")
  if (typeof model !== "string" || !model.trim() || model.length > 200)
    fail("model is required", "model")
  const format = form.get("response_format")
  if (
    format &&
    (typeof format !== "string" || !["json", "verbose_json"].includes(format))
  )
    fail(
      "Supported transcription formats: json, verbose_json",
      "response_format"
    )
  if (form.get("stream") === "true")
    fail(
      "File transcription streaming is not supported by this endpoint",
      "stream"
    )
  return { model: model as string, body: form }
}
export function parseSpeech(body: unknown): {
  model: string
  body: Record<string, unknown>
} {
  if (!body || typeof body !== "object" || Array.isArray(body))
    fail("Send a speech request object", "input")
  const value = body as Record<string, unknown>
  if (
    typeof value.model !== "string" ||
    !value.model.trim() ||
    value.model.length > 200
  )
    fail("model is required", "model")
  if (
    typeof value.input !== "string" ||
    !value.input.trim() ||
    value.input.length > 4096
  )
    fail("input must contain 1-4096 characters", "input")
  if (typeof value.voice !== "string" || !value.voice.trim())
    fail("voice is required", "voice")
  if (
    value.response_format &&
    (typeof value.response_format !== "string" ||
      !["mp3", "opus", "aac", "flac", "wav", "pcm"].includes(
        value.response_format
      ))
  )
    fail("Unsupported audio format", "response_format")
  if (value.stream_format && value.stream_format !== "audio")
    fail("Only audio streaming is supported", "stream_format")
  if (
    value.speed !== undefined &&
    (typeof value.speed !== "number" ||
      !Number.isFinite(value.speed) ||
      value.speed < 0.25 ||
      value.speed > 4)
  )
    fail("speed must be 0.25-4", "speed")
  return { model: value.model as string, body: value }
}
@ApiTags("OpenAI API")
@Controller("v1/audio")
@UseGuards(RequiredApiKeyGuard)
@ApiSecurity("api-key")
@ApiSecurity("bearer")
export class AudioController {
  constructor(private readonly audio: FileAudioService) {}
  @Post("transcriptions")
  @ApiConsumes("multipart/form-data")
  @ApiOperation({
    summary: "Transcribe an audio file through the selected API audio account",
  })
  async transcribe(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res() res: FastifyReply
  ) {
    return this.run("audio/transcriptions", req, res, () =>
      parseTranscription(body, String(req.headers["content-type"] || ""))
    )
  }
  @Post("speech")
  @ApiConsumes("application/json")
  @ApiOperation({
    summary:
      "Synthesize the exact supplied text through the selected API audio account",
  })
  async speech(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res() res: FastifyReply
  ) {
    return this.run("audio/speech", req, res, () =>
      Promise.resolve(parseSpeech(body))
    )
  }
  private async run(
    endpoint: "audio/transcriptions" | "audio/speech",
    req: FastifyRequest,
    res: FastifyReply,
    parse: () => Promise<{
      model: string
      body: FormData | Record<string, unknown>
    }>
  ) {
    const controller = new AbortController()
    const abort = () => {
      if (!res.raw.writableEnded) controller.abort()
    }
    req.raw.once("aborted", abort)
    res.raw.once("close", abort)
    try {
      const provider = req.headers["x-agent-vibes-provider"]
      if (
        provider !== undefined &&
        provider !== "codex" &&
        provider !== "openai-compat"
      )
        fail("Select codex or openai-compat explicitly", "provider")
      const input = await parse()
      const result = await this.audio.request({
        ...input,
        provider: (provider ?? "openai-compat") as "codex" | "openai-compat",
        endpoint,
        signal: controller.signal,
      })
      res.code(200).header("Cache-Control", "no-store")
      for (const name of [
        "content-type",
        "x-agent-vibes-provider",
        "x-agent-vibes-model",
      ]) {
        const value = result.headers.get(name)
        if (value) res.header(name, value)
      }
      if (endpoint === "audio/transcriptions")
        return res.send(await result.json())
      return await res.send(
        Readable.fromWeb(
          result.body as import("node:stream/web").ReadableStream
        )
      )
    } catch (error) {
      if (error instanceof GptRequestError || error instanceof AudioError) {
        const status = error instanceof GptRequestError ? 400 : error.status
        throw new HttpException(
          {
            error: {
              message: error.message,
              type: openAiErrorTypeFromStatus(status),
              code: error.code,
              param: error instanceof GptRequestError ? error.param : null,
            },
          },
          status
        )
      }
      throw error
    } finally {
      req.raw.off("aborted", abort)
      res.raw.off("close", abort)
    }
  }
}
