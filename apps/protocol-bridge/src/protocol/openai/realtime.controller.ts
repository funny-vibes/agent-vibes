import { RealtimeCallStore } from "./realtime-call-store"
import { renderOpenAiError, openAiErrorTypeFromStatus } from "./openai-error"
import { GptRequestError } from "../../llm/shared/gpt-api-contract"
import {
  Body,
  Delete,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common"
import {
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiProduces,
  ApiSecurity,
  ApiTags,
} from "@nestjs/swagger"
import type { FastifyReply, FastifyRequest } from "fastify"
import {
  CodexRealtimeRequestError,
  CodexRealtimeServiceError,
  parseCodexRealtimeCallRequest,
} from "../../llm/openai/codex-voice-call"
import { CodexVoiceCallService } from "../../llm/openai/codex-voice-call.service"
import { RequiredApiKeyGuard } from "../../shared/required-api-key.guard"

function openAiError(
  status: number,
  message: string,
  code: string | null,
  param: string | null = null
): HttpException {
  return new HttpException(
    {
      error: {
        message,
        type: openAiErrorTypeFromStatus(status),
        param,
        code,
      },
    },
    status
  )
}

@ApiTags("OpenAI API")
@Controller("v1/realtime")
@UseGuards(RequiredApiKeyGuard)
@ApiSecurity("api-key")
@ApiSecurity("bearer")
export class RealtimeController {
  constructor(
    private readonly codexVoice: CodexVoiceCallService,
    private readonly calls: RealtimeCallStore
  ) {}

  @Post("calls")
  @HttpCode(201)
  @ApiConsumes(
    "multipart/form-data",
    "application/sdp",
    "text/plain",
    "application/json"
  )
  @ApiHeader({
    name: "X-Agent-Vibes-Provider",
    required: false,
    description: "Provider for SDP-only requests; defaults to codex",
    enum: ["codex"],
  })
  @ApiHeader({
    name: "X-Agent-Vibes-History-Policy",
    required: false,
    description: "SDP-only requests: defaults to disabled",
    enum: ["disabled"],
  })
  @ApiProduces("application/sdp")
  @ApiOperation({
    summary: "Create a Codex Realtime WebRTC voice call (gpt-live*)",
  })
  async createCall(
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res() response: FastifyReply
  ): Promise<void> {
    try {
      const contentType = String(request.headers["content-type"] || "")
      const normalized = parseCodexRealtimeCallRequest(body, contentType, {
        provider: request.headers["x-agent-vibes-provider"],
        historyPolicy: request.headers["x-agent-vibes-history-policy"],
      })
      const result = await this.codexVoice.createCall(normalized)

      this.calls.register(result, normalized.provider, normalized.historyPolicy)
      response.header("X-Agent-Vibes-Provider", normalized.provider)
      response.header("X-Agent-Vibes-Realtime-Protocol", "codex-realtime-v3")
      response.header("X-Agent-Vibes-History-Policy", normalized.historyPolicy)
      response.code(201)
      response.header("Content-Type", "application/sdp")
      response.header("Cache-Control", "no-store")
      response.header("Location", `/v1/realtime/calls/${result.callId}`)
      response.send(result.sdp)
    } catch (error) {
      if (error instanceof GptRequestError) {
        const rendered = renderOpenAiError(error)
        throw new HttpException(rendered.body, rendered.status)
      }
      if (error instanceof CodexRealtimeRequestError) {
        throw openAiError(400, error.message, null, error.param)
      }
      if (error instanceof CodexRealtimeServiceError) {
        throw openAiError(error.statusCode, error.message, error.code)
      }
      throw error
    }
  }

  @Get("calls/:callId")
  @ApiOperation({ summary: "Get status of an active Realtime voice call" })
  getCall(@Param("callId") id: string) {
    return this.callOperation(() => this.calls.get(id))
  }

  @Delete("calls/:callId")
  @ApiOperation({ summary: "Close an active Realtime voice call" })
  closeCall(@Param("callId") id: string) {
    return this.callOperation(() => this.calls.close(id))
  }

  private async callOperation<T>(run: () => T | Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      const rendered = renderOpenAiError(error)
      throw new HttpException(rendered.body, rendered.status)
    }
  }
}
