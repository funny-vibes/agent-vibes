export class UpstreamRequestAbortedError extends Error {
  constructor(message: string = "Upstream request aborted") {
    super(message)
    this.name = "UpstreamRequestAbortedError"
  }
}

function resolveAbortMessage(
  abortSignal: AbortSignal | undefined,
  defaultMessage: string
): string {
  const reason: unknown = abortSignal?.reason
  if (typeof reason === "string" && reason.trim()) {
    return reason.trim()
  }
  if (reason instanceof Error && reason.message.trim()) {
    return reason.message.trim()
  }
  return defaultMessage
}

export function isAbortLikeError(error: unknown): boolean {
  if (error instanceof UpstreamRequestAbortedError) {
    return true
  }
  const name =
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    typeof error.name === "string"
      ? error.name
      : undefined
  return (
    name === "AbortError" ||
    name === "TimeoutError" ||
    (error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError"))
  )
}

export function toUpstreamRequestAbortedError(
  error: unknown,
  abortSignal: AbortSignal | undefined,
  defaultMessage: string = "Upstream request aborted"
): UpstreamRequestAbortedError | null {
  if (error instanceof UpstreamRequestAbortedError) {
    return error
  }
  if (!abortSignal?.aborted) {
    return null
  }
  // In Node 24 / undici, aborting a fetch or body stream with a custom reason
  // (e.g. `controller.abort(new Error("turn cancelled: subagent-killed(...)"))`
  // or a string reason) rejects with that reason directly (or a TypeError
  // "terminated" wrapping it) rather than a DOMException named "AbortError".
  // Treat any non-HTTP error raised while the caller's AbortSignal is already
  // aborted as a client abort so cancelling/killing a turn or subagent never
  // poisons the upstream account pool with a fake 504 cooldown.
  const hasNumericStatusCode =
    typeof error === "object" &&
    error !== null &&
    "statusCode" in error &&
    typeof (error as { statusCode?: unknown }).statusCode === "number"
  const cause =
    typeof error === "object" && error !== null && "cause" in error
      ? (error as { cause?: unknown }).cause
      : undefined
  const matchesAbortReason =
    abortSignal.reason !== undefined &&
    (error === abortSignal.reason || cause === abortSignal.reason)

  if (
    isAbortLikeError(error) ||
    isAbortLikeError(cause) ||
    matchesAbortReason ||
    typeof error === "string" ||
    (error instanceof Error && !hasNumericStatusCode)
  ) {
    return new UpstreamRequestAbortedError(
      resolveAbortMessage(abortSignal, defaultMessage)
    )
  }
  return null
}

export function combineAbortSignals(
  signals: readonly AbortSignal[]
): AbortSignal {
  if (signals.length === 1) return signals[0]!

  const nativeAny = (
    AbortSignal as typeof AbortSignal & {
      any?: (signals: AbortSignal[]) => AbortSignal
    }
  ).any
  if (nativeAny) return nativeAny([...signals])

  const controller = new AbortController()
  const onAbort = (event: Event) => {
    const signal = event.target as AbortSignal | null
    controller.abort(signal?.reason)
    for (const current of signals) {
      current.removeEventListener("abort", onAbort)
    }
  }

  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      return controller.signal
    }
    signal.addEventListener("abort", onAbort, { once: true })
  }

  return controller.signal
}

export function createAbortSignalWithTimeout(
  timeoutMs: number,
  abortSignal?: AbortSignal
): {
  signal: AbortSignal
  cleanup: () => void
  didTimeout: () => boolean
} {
  const timeoutController = new AbortController()
  const timeout = setTimeout(
    () =>
      timeoutController.abort(
        new Error(`Timed out waiting for upstream after ${timeoutMs}ms`)
      ),
    timeoutMs
  )

  return {
    signal: abortSignal
      ? combineAbortSignals([timeoutController.signal, abortSignal])
      : timeoutController.signal,
    cleanup: () => clearTimeout(timeout),
    didTimeout: () => timeoutController.signal.aborted,
  }
}

export function createAbortPromise(
  abortSignal: AbortSignal | undefined,
  defaultMessage: string = "Upstream request aborted"
): {
  promise: Promise<never> | null
  cleanup: () => void
} {
  if (!abortSignal) {
    return {
      promise: null,
      cleanup: () => undefined,
    }
  }

  if (abortSignal.aborted) {
    return {
      promise: Promise.reject(
        new UpstreamRequestAbortedError(
          resolveAbortMessage(abortSignal, defaultMessage)
        )
      ),
      cleanup: () => undefined,
    }
  }

  let settled = false
  let abortHandler: (() => void) | undefined
  const promise = new Promise<never>((_, reject) => {
    abortHandler = () => {
      settled = true
      reject(
        new UpstreamRequestAbortedError(
          resolveAbortMessage(abortSignal, defaultMessage)
        )
      )
    }
    abortSignal.addEventListener("abort", abortHandler, { once: true })
  })

  return {
    promise,
    cleanup: () => {
      if (!settled && abortHandler) {
        abortSignal.removeEventListener("abort", abortHandler)
      }
    },
  }
}
