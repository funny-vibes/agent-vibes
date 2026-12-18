import {
  BadRequestException,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  Inject,
  Injectable,
  Query,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common"
import { ConfigService } from "@nestjs/config"
import { ApiOperation, ApiQuery, ApiSecurity, ApiTags } from "@nestjs/swagger"
import { timingSafeEqual } from "node:crypto"
import { CodexService } from "./codex.service"

@Injectable()
export class CodexRoutingKeyGuard implements CanActivate {
  constructor(@Inject(ConfigService) private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = this.config.get<string>("PROXY_API_KEY")
    if (!expected?.trim())
      throw new ServiceUnavailableException(
        "Routing availability requires PROXY_API_KEY"
      )
    const { headers } = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, unknown> }>()
    const authorization = headers.authorization
    const bearer =
      typeof authorization === "string"
        ? /^Bearer\s+(\S+)$/i.exec(authorization)?.[1]
        : undefined
    const keys = [headers["x-api-key"], bearer]
    if (
      keys.some(
        (key) =>
          typeof key === "string" &&
          Buffer.byteLength(key) === Buffer.byteLength(expected) &&
          timingSafeEqual(Buffer.from(key), Buffer.from(expected))
      )
    )
      return true
    throw new UnauthorizedException("Invalid API key")
  }
}

export function parseRoutingModels(value: unknown): string[] {
  if (typeof value !== "string" || value.length > 2000)
    throw new BadRequestException("models must be a comma-separated list")
  const models = value.split(",")
  if (
    models.length < 1 ||
    models.length > 20 ||
    new Set(models).size !== models.length ||
    models.some((model) => !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(model))
  ) {
    throw new BadRequestException("Provide 1–20 unique lowercase model IDs")
  }
  return models
}

@ApiTags("Routing")
@Controller("v1/routing/codex")
@UseGuards(CodexRoutingKeyGuard)
@ApiSecurity("api-key")
@ApiSecurity("bearer")
export class CodexRoutingController {
  constructor(@Inject(CodexService) private readonly codex: CodexService) {}

  @Get("availability")
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary:
      "Read cache-only Codex routing availability for 1-20 model IDs (zero generation)",
  })
  @ApiQuery({
    name: "models",
    required: true,
    description: "Comma-separated list of 1-20 unique lowercase model IDs",
  })
  availability(@Query("models") models: unknown) {
    return this.codex.getRoutingAvailability(parseRoutingModels(models))
  }
}
