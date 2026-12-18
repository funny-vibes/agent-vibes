import type { ShellOomKill, ReadSuccess } from "../../../gen/agent/v1_pb"
import {
  create,
  fromJson,
  toJson,
  type JsonObject,
  type MessageInitShape,
} from "@bufbuild/protobuf"
import {
  ComputerUseArgsSchema,
  ComputerUseActionSchema,
  ComputerUseResultSchema,
  type ComputerUseResult,
} from "../../../gen/agent/v1_pb"

export function buildCursorComputerUseArgs(
  input: Record<string, unknown>,
  toolCallId: string
) {
  const options: JsonObject = { toolCallId }
  for (const [camel, snake] of [
    ["description", "description"],
    ["bindUnmappedCharacters", "bind_unmapped_characters"],
    ["desktopLeaseActorId", "desktop_lease_actor_id"],
    ["screenshotSettleMs", "screenshot_settle_ms"],
    ["settleUntilStable", "settle_until_stable"],
  ] as const) {
    const value = input[camel] ?? input[snake]
    if (value !== undefined) options[camel] = value as never
  }
  const args = fromJson(ComputerUseArgsSchema, options)
  args.actions = (Array.isArray(input.actions) ? input.actions : []).map(
    (action: unknown) =>
      action && typeof action === "object" && "action" in action
        ? create(
            ComputerUseActionSchema,
            action as MessageInitShape<typeof ComputerUseActionSchema>
          )
        : fromJson(ComputerUseActionSchema, action as JsonObject)
  )
  return args
}

export function formatCursorComputerUseResult(
  result: ComputerUseResult
): string {
  const json = toJson(ComputerUseResultSchema, result) as JsonObject
  const arm = result.result.case
  if (!arm) throw new Error("Computer-use result has no result arm")
  const value = (json[arm] ?? {}) as JsonObject
  if (value.screenshot) value.screenshot = "[screenshot returned]"
  return `[computer_use ${arm}] ${JSON.stringify(value)}`
}

export function formatCursorShellOomKill(
  oom: ShellOomKill | undefined
): string {
  return oom
    ? `[oom_kill] kind=${oom.kind} memory_limit_bytes=${oom.memoryLimitBytes}`
    : ""
}

export function formatCursorReadDigest(read: ReadSuccess): string | undefined {
  if (read.output.case !== undefined || read.sha256 === undefined)
    return undefined
  return `[Read ${read.path}: sha256=${read.sha256}, size_bytes=${read.sizeBytes ?? read.fileSize}]`
}
