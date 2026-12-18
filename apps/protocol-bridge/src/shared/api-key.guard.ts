import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from "@nestjs/common"
import { ConfigService } from "@nestjs/config"
import { constantTimeSecretMatch } from "./loopback-access.guard"

interface RequestWithHeaders {
  headers: {
    "x-api-key"?: string
    "x-goog-api-key"?: string
    authorization?: string
  }
  query?: Record<string, unknown>
}

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private configService: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RequestWithHeaders>()
    const expectedKey = this.configService.get<string>("PROXY_API_KEY")?.trim()

    // If no API key configured, allow all requests (for local development)
    if (!expectedKey) {
      return true
    }

    const candidates: string[] = []

    // Check x-api-key header (Anthropic style)
    const xApiKey = request.headers["x-api-key"]
    if (typeof xApiKey === "string" && xApiKey) {
      candidates.push(xApiKey)
    }

    // Check x-goog-api-key header / key query param (Google SDK style)
    const googleApiKey = request.headers["x-goog-api-key"]
    if (typeof googleApiKey === "string" && googleApiKey) {
      candidates.push(googleApiKey)
    }
    const queryKey = request.query?.key
    if (typeof queryKey === "string" && queryKey) {
      candidates.push(queryKey)
    }

    // Check Authorization header (Bearer token scheme)
    const authHeader = request.headers["authorization"]
    if (typeof authHeader === "string" && authHeader) {
      candidates.push(authHeader.replace(/^Bearer\s+/i, ""))
    }

    let matched = false
    for (const candidate of candidates) {
      if (constantTimeSecretMatch(candidate, expectedKey)) {
        matched = true
      }
    }
    if (matched) {
      return true
    }

    throw new UnauthorizedException("Invalid API key")
  }
}
