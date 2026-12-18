export type GptProvider = "codex"
export type GptHistoryPolicy = "disabled"

export class GptRequestError extends Error {
  readonly statusCode = 400
  readonly code = "invalid_request"
  constructor(
    message: string,
    readonly param: string
  ) {
    super(message)
    this.name = "GptRequestError"
  }
}

export function readGptProvider(value: unknown): GptProvider | undefined {
  if (value === undefined) return undefined
  if (value === "codex") return value
  throw new GptRequestError("provider must be codex", "provider")
}

/** This policy concerns upstream history, not the Responses API's local store. */
export function resolveGptHistoryPolicy(body: {
  history_policy?: unknown
  allow_temporary_history?: unknown
}): GptHistoryPolicy {
  const value = body.history_policy
  if (value !== undefined && value !== "disabled") {
    throw new GptRequestError(
      "history_policy must be disabled",
      "history_policy"
    )
  }
  const legacy = body.allow_temporary_history
  if (legacy !== undefined && typeof legacy !== "boolean") {
    throw new GptRequestError(
      "allow_temporary_history must be a boolean",
      "allow_temporary_history"
    )
  }
  if (legacy === true) {
    throw new GptRequestError(
      "This operation requires history_policy: disabled",
      "history_policy"
    )
  }
  return "disabled"
}
