import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common"
import { ConfigService } from "@nestjs/config"
import * as crypto from "node:crypto"

export interface LoopbackInspectableRequest {
  ip?: string
  socket?: { remoteAddress?: string }
  raw?: { socket?: { remoteAddress?: string } }
  headers?: Record<string, string | string[] | undefined>
}

const FORWARDED_CLIENT_HEADERS = [
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "cf-connecting-ip",
] as const

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false
  const normalized = address.split("%")[0]!.trim().toLowerCase()
  if (normalized === "::1") return true
  if (normalized.startsWith("::ffff:")) {
    return isLoopbackAddress(normalized.slice("::ffff:".length))
  }
  return normalized.startsWith("127.")
}

function readHeaderString(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string {
  if (!headers) return ""
  const value = headers[name]
  if (Array.isArray(value)) return value[0]?.trim() ?? ""
  return typeof value === "string" ? value.trim() : ""
}

/**
 * Returns true only when the TCP peer is a loopback address AND the request
 * does not carry reverse-proxy forwarding headers indicating an upstream
 * remote client (e.g. Nginx / Caddy / cloudflared sitting on 127.0.0.1).
 */
export function isDirectLoopbackRequest(
  request: LoopbackInspectableRequest | undefined
): boolean {
  if (!request) return false
  const peerAddress =
    request.raw?.socket?.remoteAddress ??
    request.socket?.remoteAddress ??
    request.ip
  if (!isLoopbackAddress(peerAddress)) return false

  for (const header of FORWARDED_CLIENT_HEADERS) {
    if (readHeaderString(request.headers, header)) {
      return false
    }
  }
  return true
}

export function constantTimeSecretMatch(
  candidate: string,
  expected: string
): boolean {
  const left = crypto.createHash("sha256").update(candidate, "utf8").digest()
  const right = crypto.createHash("sha256").update(expected, "utf8").digest()
  return crypto.timingSafeEqual(left, right)
}

function extractHeaderApiKeys(
  headers: Record<string, string | string[] | undefined> | undefined
): string[] {
  const candidates: string[] = []
  const xApiKey = readHeaderString(headers, "x-api-key")
  if (xApiKey) candidates.push(xApiKey)

  const authorization = readHeaderString(headers, "authorization")
  const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authorization)
  if (bearerMatch?.[1]) candidates.push(bearerMatch[1])

  return candidates
}

/**
 * Restricts local-machine integration endpoints (OAuth device flows, local
 * credential sync, `~/.claude/settings.json` wiring, key reveal, local probe)
 * to direct loopback callers only. Never trusts reverse-proxied requests.
 */
@Injectable()
export class LoopbackOnlyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<LoopbackInspectableRequest>()
    if (isDirectLoopbackRequest(request)) {
      return true
    }
    throw new ForbiddenException(
      "This local integration endpoint is restricted to direct loopback connections"
    )
  }
}

/**
 * Protects operational / observability / context-management endpoints:
 * - Direct loopback callers (local IDE extension & Dashboard) are allowed
 *   without extra credentials.
 * - Remote or reverse-proxied callers MUST authenticate with `PROXY_API_KEY`
 *   via `Authorization: Bearer <key>` or `x-api-key` (never query strings).
 *   When `PROXY_API_KEY` is unset, remote callers are rejected (fail-closed).
 */
@Injectable()
export class LoopbackOrApiKeyGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<LoopbackInspectableRequest>()

    if (isDirectLoopbackRequest(request)) {
      return true
    }

    const expectedKey = this.configService.get<string>("PROXY_API_KEY")?.trim()
    if (!expectedKey) {
      throw new ForbiddenException(
        "Remote access to this operational endpoint requires PROXY_API_KEY to be configured"
      )
    }

    const candidates = extractHeaderApiKeys(request.headers)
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
