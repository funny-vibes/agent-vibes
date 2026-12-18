import {
  readGptProvider,
  resolveGptHistoryPolicy,
} from "../../llm/shared/gpt-api-contract"
import { once } from "node:events"
import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  Logger,
  Post,
  Res,
  Req,
  UseGuards,
} from "@nestjs/common"
import { ApiOperation, ApiSecurity, ApiTags } from "@nestjs/swagger"
import type { FastifyReply, FastifyRequest } from "fastify"
import { ApiKeyGuard } from "../../shared/api-key.guard"
import { ChatCompletionsService } from "./chat-completions.service"
import { renderOpenAiError } from "./openai-error"
import type {
  OpenAiChatCompletionRequest,
  OpenAiCompletionRequest,
  OpenAiResponsesRequest,
} from "./openai-types"

/**
 * OpenAI-compatible inbound endpoints.
 *
 * Exposes the standard OpenAI surface so any OpenAI SDK pointed at this
 * bridge (baseURL = http://host:port/v1) works unchanged:
 *   - POST /v1/chat/completions
 *   - POST /v1/responses
 *   - POST /v1/completions      (legacy text completion)
 *
 * Model listing (GET /v1/models) is served by the Anthropic MessagesController
 * which already registers that route; its payload carries OpenAI-compatible
 * `object`/`created`/`owned_by` fields, so a single endpoint satisfies both
 * protocol surfaces and avoids a Fastify duplicate-route error.
 *
 * Auth reuses ApiKeyGuard: `Authorization: Bearer <PROXY_API_KEY>` (the OpenAI
 * SDK default) or `x-api-key`. When PROXY_API_KEY is unset, all requests pass
 * (local development).
 */
@ApiTags("OpenAI API")
@Controller("v1")
@UseGuards(ApiKeyGuard)
@ApiSecurity("api-key")
@ApiSecurity("bearer")
export class ChatCompletionsController {
  private static readonly SLOW_REQUEST_WARN_MS = 30_000
  private readonly logger = new Logger(ChatCompletionsController.name)

  constructor(
    private readonly chatCompletionsService: ChatCompletionsService
  ) {}

  private attachClientAbort(
    res: FastifyReply | undefined,
    meta: {
      endpoint: string
      model: string
      stream: boolean
      startedAt: number
    }
  ): { controller: AbortController; cleanup: () => void } {
    const controller = new AbortController()
    const onClose = () => {
      if (!res?.raw.writableEnded && !controller.signal.aborted) {
        this.logger.warn(
          `[OpenAI] Client disconnected before completion: endpoint=${meta.endpoint}, model=${meta.model}, stream=${meta.stream}, elapsedMs=${Date.now() - meta.startedAt}`
        )
        controller.abort(new Error("Client disconnected"))
      }
    }
    res?.raw.once("close", onClose)
    return {
      controller,
      cleanup: () => {
        res?.raw.off("close", onClose)
      },
    }
  }

  private logSlowCompletion(meta: {
    endpoint: string
    model: string
    stream: boolean
    startedAt: number
  }): void {
    const elapsedMs = Date.now() - meta.startedAt
    if (elapsedMs >= ChatCompletionsController.SLOW_REQUEST_WARN_MS) {
      this.logger.warn(
        `[OpenAI] Slow request completed: endpoint=${meta.endpoint}, model=${meta.model}, stream=${meta.stream}, elapsedMs=${elapsedMs}`
      )
    }
  }

  private logRequestFailure(
    meta: {
      endpoint: string
      model: string
      stream: boolean
      startedAt: number
    },
    status: number,
    message: string
  ): void {
    const summary = message.length > 240 ? `${message.slice(0, 240)}…` : message
    this.logger.warn(
      `[OpenAI] Request failed: endpoint=${meta.endpoint}, model=${meta.model}, stream=${meta.stream}, status=${status}, elapsedMs=${Date.now() - meta.startedAt}, message=${summary}`
    )
  }

  private validateProvider(body: Record<string, unknown>): "codex" | undefined {
    try {
      const provider = readGptProvider(body.provider)
      resolveGptHistoryPolicy(body)
      return provider
    } catch (error) {
      const rendered = renderOpenAiError(error)
      throw new HttpException(rendered.body, rendered.status)
    }
  }

  private buildMissingModelError(): HttpException {
    return new HttpException(
      {
        error: {
          message: "you must provide a model parameter",
          type: "invalid_request_error",
          param: "model",
          code: null,
        },
      },
      400
    )
  }

  @Post("chat/completions")
  @HttpCode(200)
  @ApiOperation({ summary: "Create a chat completion (OpenAI API)" })
  async createChatCompletion(
    // Accept the raw plain body: the SEA esbuild bundle does not preserve the
    // reflect-metadata that ValidationPipe needs, so DTO transforms would
    // strip every field. Required fields are validated downstream. This
    // matches the Anthropic MessagesController approach.
    @Body() body: Record<string, unknown>,
    @Res({ passthrough: true }) res?: FastifyReply
  ) {
    const provider = this.validateProvider(body)
    if (provider) res?.header("X-Agent-Vibes-Provider", provider)
    const req = body as unknown as OpenAiChatCompletionRequest
    if (typeof req?.model !== "string" || req.model.trim() === "") {
      throw this.buildMissingModelError()
    }

    const startedAt = Date.now()
    const meta = {
      endpoint: "/v1/chat/completions",
      model: req.model,
      stream: Boolean(req.stream),
      startedAt,
    }
    const { controller, cleanup } = this.attachClientAbort(res, meta)

    if (req.stream && res) {
      try {
        await this.streamResponse(
          res,
          this.chatCompletionsService.createChatCompletionStream(
            req,
            controller.signal
          ),
          controller,
          undefined,
          meta
        )
      } finally {
        cleanup()
      }
      return
    }

    try {
      const response = await this.chatCompletionsService.createChatCompletion(
        req,
        controller.signal
      )
      if (!controller.signal.aborted) {
        this.logSlowCompletion(meta)
      }
      return response
    } catch (error) {
      const rendered = renderOpenAiError(error)
      if (!controller.signal.aborted) {
        this.logRequestFailure(
          meta,
          rendered.status,
          rendered.body.error.message
        )
      }
      if (res && rendered.retryAfterSeconds != null) {
        res.header("Retry-After", String(rendered.retryAfterSeconds))
      }
      throw new HttpException(rendered.body, rendered.status)
    } finally {
      cleanup()
    }
  }

  @Post("responses")
  @HttpCode(200)
  @ApiOperation({ summary: "Create a response (OpenAI Responses API)" })
  async createResponse(
    @Body() body: Record<string, unknown>,
    @Res({ passthrough: true }) res?: FastifyReply,
    @Req() httpRequest?: FastifyRequest
  ) {
    const provider = this.validateProvider(body)
    if (provider) res?.header("X-Agent-Vibes-Provider", provider)
    const req = body as unknown as OpenAiResponsesRequest
    if (typeof req?.model !== "string" || req.model.trim() === "") {
      throw this.buildMissingModelError()
    }
    if (req.input == null) {
      throw new HttpException(
        {
          error: {
            message: "you must provide an input parameter",
            type: "invalid_request_error",
            param: "input",
            code: null,
          },
        },
        400
      )
    }

    const startedAt = Date.now()
    const meta = {
      endpoint: "/v1/responses",
      model: req.model,
      stream: Boolean(req.stream),
      startedAt,
    }
    const { controller, cleanup } = this.attachClientAbort(res, meta)
    const headers = httpRequest?.headers
    const credential =
      headers?.["x-api-key"] ??
      headers?.authorization?.replace(/^Bearer\s+/i, "") ??
      headers?.["x-goog-api-key"] ??
      "local"
    const context = {
      owner: Array.isArray(credential) ? credential[0]! : credential,
      signal: controller.signal,
    }
    if (req.stream && res) {
      try {
        await this.streamResponse(
          res,
          this.chatCompletionsService.createResponseStream(req, context),
          controller,
          "responses",
          meta
        )
      } finally {
        cleanup()
      }
      return
    }

    try {
      const response = await this.chatCompletionsService.createResponse(
        req,
        context
      )
      if (!controller.signal.aborted) {
        this.logSlowCompletion(meta)
      }
      return response
    } catch (error) {
      const rendered = renderOpenAiError(error)
      if (!controller.signal.aborted) {
        this.logRequestFailure(
          meta,
          rendered.status,
          rendered.body.error.message
        )
      }
      if (res && rendered.retryAfterSeconds != null) {
        res.header("Retry-After", String(rendered.retryAfterSeconds))
      }
      throw new HttpException(rendered.body, rendered.status)
    } finally {
      cleanup()
    }
  }

  @Post("completions")
  @HttpCode(200)
  @ApiOperation({ summary: "Create a completion (OpenAI legacy API)" })
  async createCompletion(
    @Body() body: Record<string, unknown>,
    @Res({ passthrough: true }) res?: FastifyReply
  ) {
    const req = body as unknown as OpenAiCompletionRequest
    if (typeof req?.model !== "string" || req.model.trim() === "") {
      throw this.buildMissingModelError()
    }
    if (req.prompt == null) {
      throw new HttpException(
        {
          error: {
            message: "you must provide a prompt parameter",
            type: "invalid_request_error",
            param: "prompt",
            code: null,
          },
        },
        400
      )
    }

    const startedAt = Date.now()
    const meta = {
      endpoint: "/v1/completions",
      model: req.model,
      stream: Boolean(req.stream),
      startedAt,
    }
    const { controller, cleanup } = this.attachClientAbort(res, meta)

    if (req.stream && res) {
      try {
        await this.streamResponse(
          res,
          this.chatCompletionsService.createCompletionStream(
            req,
            controller.signal
          ),
          controller,
          undefined,
          meta
        )
      } finally {
        cleanup()
      }
      return
    }

    try {
      const response = await this.chatCompletionsService.createCompletion(
        req,
        controller.signal
      )
      if (!controller.signal.aborted) {
        this.logSlowCompletion(meta)
      }
      return response
    } catch (error) {
      const rendered = renderOpenAiError(error)
      if (!controller.signal.aborted) {
        this.logRequestFailure(
          meta,
          rendered.status,
          rendered.body.error.message
        )
      }
      if (res && rendered.retryAfterSeconds != null) {
        res.header("Retry-After", String(rendered.retryAfterSeconds))
      }
      throw new HttpException(rendered.body, rendered.status)
    } finally {
      cleanup()
    }
  }

  /**
   * Pump an OpenAI SSE generator to the client. Mirrors the streaming error
   * contract of the Anthropic controller: pre-stream failures set the HTTP
   * status, mid-stream failures emit a terminal SSE error frame.
   */
  private async streamResponse(
    res: FastifyReply,
    stream: AsyncGenerator<string, void, unknown>,
    abortController?: AbortController,
    protocol?: "responses",
    meta?: {
      endpoint: string
      model: string
      stream: boolean
      startedAt: number
    }
  ): Promise<void> {
    let headersWritten = false
    const ensureHeaders = () => {
      if (headersWritten) return
      res.header("Content-Type", "text/event-stream")
      res.header("Cache-Control", "no-cache")
      res.header("Connection", "keep-alive")
      for (const [name, value] of Object.entries(res.getHeaders())) {
        if (value !== undefined) res.raw.setHeader(name, value)
      }
      res.raw.writeHead(res.statusCode)
      res.hijack()
      headersWritten = true
    }

    try {
      for await (const chunk of stream) {
        ensureHeaders()
        if (res.raw.destroyed) break
        if (!res.raw.write(chunk))
          await once(res.raw, "drain", { signal: abortController?.signal })
      }
      if (meta && !abortController?.signal.aborted && !res.raw.destroyed) {
        this.logSlowCompletion(meta)
      }
    } catch (error) {
      if (abortController?.signal.aborted || res.raw.destroyed) return
      const rendered = renderOpenAiError(error)
      if (meta) {
        this.logRequestFailure(
          meta,
          rendered.status,
          rendered.body.error.message
        )
      }
      if (!headersWritten) {
        res.status(rendered.status)
        if (rendered.retryAfterSeconds != null)
          res.header("Retry-After", String(rendered.retryAfterSeconds))
        res.send(rendered.body)
        return
      }
      res.raw.write(
        protocol === "responses"
          ? `event: error\ndata: ${JSON.stringify({ ...rendered.body.error, type: "error" })}\n\n`
          : `data: ${JSON.stringify(rendered.body)}\n\n`
      )
    } finally {
      if (!res.raw.destroyed && (headersWritten || !res.sent)) {
        ensureHeaders()
        res.raw.end()
      }
    }
  }
}
