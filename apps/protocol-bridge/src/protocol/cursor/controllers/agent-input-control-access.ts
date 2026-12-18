import { ForbiddenException, UnauthorizedException } from "@nestjs/common"
import type { FastifyRequest } from "fastify"
import {
  constantTimeSecretMatch,
  isDirectLoopbackRequest,
  isLoopbackAddress,
} from "../../../shared/loopback-access.guard"

export function isLoopbackControlAddress(address: string | undefined): boolean {
  return isLoopbackAddress(address)
}

export function parseControlBearerToken(
  authorization: string | undefined
): string | null {
  const match = /^Bearer\s+([^\s]+)$/iu.exec(authorization?.trim() ?? "")
  return match?.[1] ?? null
}

/**
 * Enforce the shared contract for every /api/agent-input control endpoint:
 * the request must originate from direct loopback and carry the bearer token
 * the bridge was installed with. Returns the validated control token on
 * success.
 */
export function requireAgentInputControlAccess(
  request: FastifyRequest,
  authorization: string | undefined
): string {
  if (!isDirectLoopbackRequest(request)) {
    throw new ForbiddenException("agent input control is loopback-only")
  }
  const controlToken = parseControlBearerToken(authorization)
  const expectedControlToken =
    process.env.AGENT_VIBES_AGENT_INPUT_CONTROL_TOKEN?.trim()
  if (
    !controlToken ||
    !expectedControlToken ||
    !constantTimeSecretMatch(controlToken, expectedControlToken)
  ) {
    throw new UnauthorizedException("invalid agent input control token")
  }
  return controlToken
}
