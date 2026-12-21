import {
  Body,
  Controller,
  Delete,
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
  ApiOperation,
  ApiSecurity,
  ApiTags,
} from "@nestjs/swagger"
import type { FastifyReply, FastifyRequest } from "fastify"
import { createHash } from "node:crypto"
import {
  OpenaiFilesError,
  OpenaiFilesService,
} from "../../llm/openai/openai-files.service"
import { GptRequestError } from "../../llm/shared/gpt-api-contract"
import { RequiredApiKeyGuard } from "../../shared/required-api-key.guard"
import { openAiErrorTypeFromStatus } from "./openai-error"

const MAX_FILE_BYTES = 50 * 1024 * 1024

function fail(message: string, param: string): never {
  throw new GptRequestError(message, param)
}

export async function parseFileUpload(
  body: unknown,
  contentType: string
): Promise<FormData> {
  if (!Buffer.isBuffer(body) || !/^multipart\/form-data;/i.test(contentType)) {
    fail("Send a multipart/form-data file upload", "file")
  }
  const form = await new Response(new Uint8Array(body), {
    headers: { "Content-Type": contentType },
  })
    .formData()
    .catch(() => fail("Invalid multipart body", "file"))

  const file = form.get("file")
  if (!(file instanceof Blob) || !file.size || file.size > MAX_FILE_BYTES) {
    fail("Send a nonempty file no larger than 50 MB", "file")
  }

  const purpose = form.get("purpose")
  if (typeof purpose !== "string" || !purpose.trim() || purpose.length > 64) {
    fail("purpose is required", "purpose")
  }

  return form
}

function resolveOwnerHash(req: FastifyRequest): string {
  const headers = req.headers
  const credential =
    headers["x-api-key"] ??
    headers.authorization?.replace(/^Bearer\s+/i, "") ??
    headers["x-goog-api-key"] ??
    "local"
  const raw = Array.isArray(credential) ? credential[0]! : credential
  return createHash("sha256").update(raw).digest("hex")
}

@ApiTags("OpenAI API")
@Controller("v1/files")
@UseGuards(RequiredApiKeyGuard)
@ApiSecurity("api-key")
@ApiSecurity("bearer")
export class FilesController {
  constructor(private readonly files: OpenaiFilesService) {}

  @Post()
  @HttpCode(200)
  @ApiConsumes("multipart/form-data")
  @ApiOperation({
    summary: "Upload a file through the OpenAI Files API (/v1/files)",
  })
  async upload(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res() res: FastifyReply
  ) {
    return this.run(req, res, async (signal) => {
      const form = await parseFileUpload(
        body,
        String(req.headers["content-type"] || "")
      )
      return this.files.upload({
        ownerHash: resolveOwnerHash(req),
        body: form,
        signal,
      })
    })
  }

  @Get(":fileId")
  @ApiOperation({
    summary: "Retrieve metadata for an uploaded OpenAI file",
  })
  async retrieve(
    @Param("fileId") fileId: string,
    @Req() req: FastifyRequest,
    @Res() res: FastifyReply
  ) {
    return this.run(req, res, (signal) =>
      this.files.retrieve(resolveOwnerHash(req), fileId, signal)
    )
  }

  @Delete(":fileId")
  @ApiOperation({
    summary: "Delete an uploaded OpenAI file",
  })
  async remove(
    @Param("fileId") fileId: string,
    @Req() req: FastifyRequest,
    @Res() res: FastifyReply
  ) {
    return this.run(req, res, (signal) =>
      this.files.delete(resolveOwnerHash(req), fileId, signal)
    )
  }

  private async run(
    req: FastifyRequest,
    res: FastifyReply,
    handler: (signal: AbortSignal) => Promise<Record<string, unknown>>
  ) {
    const controller = new AbortController()
    const abort = () => {
      if (!res.raw.writableEnded) controller.abort()
    }
    req.raw.once("aborted", abort)
    res.raw.once("close", abort)
    try {
      const result = await handler(controller.signal)
      res
        .code(200)
        .header("Cache-Control", "no-store")
        .header("X-Agent-Vibes-Provider", "openai-compat")
      return res.send(result)
    } catch (error) {
      if (
        error instanceof GptRequestError ||
        error instanceof OpenaiFilesError
      ) {
        const status = error instanceof GptRequestError ? 400 : error.status
        throw new HttpException(
          {
            error: {
              message: error.message,
              type: openAiErrorTypeFromStatus(status),
              code: error.code,
              param: error.param,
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
