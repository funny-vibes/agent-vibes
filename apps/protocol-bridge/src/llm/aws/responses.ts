import { randomUUID } from "crypto"
import { requireOptionalExactDurableIdentifier } from "../../context/durable-identifier"
import type { CreateMessageDto } from "../../protocol/anthropic/dto/create-message.dto"
import {
  buildCodexInstructions,
  projectCodexInputItems,
  projectCodexTools,
} from "../openai/codex-native-projector"
import type {
  CodexConversationMessage,
  CodexConversationTool,
} from "../openai/codex-native-types"
import { buildReverseMapFromClaudeTools } from "../openai/tool-name-shortener"
import {
  appendLanguageDirectiveToText,
  buildTerseLanguageAnchor,
} from "../shared/language-directive"
import { createAbortPromise } from "../shared/abort-signal"
import type {
  KiroAdditionalModelRequestFields,
  KiroStreamCallback,
} from "./protocol-types"
import { mapKiroModel } from "./translator"

/** CLI 2.32.0 V3 wire contract, captured locally on 2026-10-18. */
export function buildKiroResponsesRequest(
  dto: CreateMessageDto,
  profileArn?: string,
  fields?: KiroAdditionalModelRequestFields
) {
  const tools = dto.tools as CodexConversationTool[] | undefined
  const input = projectCodexInputItems(
    {
      messages: dto.messages as CodexConversationMessage[],
      tools,
    },
    { supportsImages: true, supportsOriginalImageDetail: true }
  )
  const system = appendLanguageDirectiveToText(
    buildCodexInstructions({ system: dto.system }),
    dto.messages,
    { skip: dto._clientIsClaudeCode === true }
  )
  if (system) {
    input.unshift(
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: system }],
      },
      {
        type: "message",
        role: "assistant",
        content: [
          { type: "output_text", text: "I will follow these instructions." },
        ],
      }
    )
  }
  const context = [
    dto._lastThinkingSummary,
    buildTerseLanguageAnchor(dto.messages, {
      skip: dto._clientIsClaudeCode === true,
    }),
  ]
    .filter(Boolean)
    .join("\n")
  if (context)
    input.push({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: context }],
    })
  const conversationId =
    requireOptionalExactDurableIdentifier(
      dto._conversationId,
      "Kiro Responses conversation key"
    ) ?? randomUUID()
  const payload: Record<string, unknown> = {
    model: mapKiroModel(dto.model),
    input,
    tools: (projectCodexTools(tools) || []).map((tool) => {
      // The native CLI omits strict; Kiro rejects even strict:false.
      if (tool.type === "function") {
        const { strict: _strict, ...nativeTool } = tool
        return nativeTool
      }
      return tool
    }),
    stream: true,
    origin: "AI_EDITOR",
    ...(profileArn ? { profileArn } : {}),
    metadata: {
      "kiro:agent_mode": "custom",
      "kiro:conversation_id": conversationId,
      "kiro:root_conversation_id": conversationId,
      "kiro:agent_continuation_id": conversationId,
    },
  }
  if (fields?.output_config?.effort) {
    payload.reasoning = { effort: fields.output_config.effort }
  }
  // Live V3 replay rejects max_output_tokens with unsupported_parameter.
  // Emit the captured CLI fields, not inferred OpenAI generation controls.
  const reverseToolMap = buildReverseMapFromClaudeTools(dto.tools)
  return { payload, reverseToolMap }
}

async function* readKiroResponsesEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  onActivity?: () => void
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let buffer = ""
  try {
    for (;;) {
      signal?.throwIfAborted()
      const abort = createAbortPromise(signal, "Kiro Responses stream aborted")
      let result: ReadableStreamReadResult<Uint8Array>
      try {
        result = await Promise.race([
          reader.read(),
          ...(abort.promise ? [abort.promise] : []),
        ])
      } finally {
        abort.cleanup()
      }
      if (!result.done) onActivity?.()
      buffer += result.done
        ? decoder.decode()
        : decoder.decode(result.value, { stream: true })
      buffer = buffer.replace(/\r\n/g, "\n")
      for (;;) {
        const end = buffer.indexOf("\n\n")
        if (end < 0) break
        const raw = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        const data = raw
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")
        if (!data || data === "[DONE]") continue
        let event: Record<string, unknown>
        try {
          event = JSON.parse(data) as Record<string, unknown>
        } catch {
          throw new Error("Kiro Responses stream contains invalid JSON")
        }
        if (!event || typeof event.type !== "string")
          throw new Error("Kiro Responses stream contains an invalid event")
        yield event
      }
      if (result.done) {
        if (buffer.trim())
          throw new Error("Kiro Responses stream ended inside an event")
        break
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function parseKiroResponsesStream(
  body: ReadableStream<Uint8Array>,
  callback: KiroStreamCallback,
  reverseToolMap: Map<string, string>,
  signal?: AbortSignal,
  onActivity?: () => void
): Promise<void> {
  const deliveredTools = new Set<string>()
  let terminal = false
  let producedContent = false
  for await (const event of readKiroResponsesEvents(body, signal, onActivity)) {
    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta":
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        if (typeof event.delta === "string") {
          producedContent ||= event.delta.length > 0
          callback.onText?.(
            event.delta,
            event.type !== "response.output_text.delta" &&
              event.type !== "response.refusal.delta"
          )
        }
        break
      case "response.output_item.done": {
        const item = event.item as Record<string, unknown> | undefined
        if (item?.type !== "function_call") break
        if (item.status === "incomplete" || item.status === "failed") {
          throw new Error(
            "Kiro Responses stream contains an incomplete tool call"
          )
        }
        if (
          typeof item.call_id !== "string" ||
          typeof item.name !== "string" ||
          typeof item.arguments !== "string"
        ) {
          throw new Error("Kiro Responses stream contains an invalid tool call")
        }
        let args: unknown
        try {
          args = JSON.parse(item.arguments)
        } catch {
          throw new Error(
            "Kiro Responses stream contains invalid tool arguments"
          )
        }
        if (!args || typeof args !== "object" || Array.isArray(args))
          throw new Error("Kiro Responses tool arguments must be an object")
        if (!deliveredTools.has(item.call_id)) {
          callback.onToolUse?.({
            toolUseId: item.call_id,
            name: reverseToolMap.get(item.name) || item.name,
            input: args as Record<string, unknown>,
          })
          deliveredTools.add(item.call_id)
        }
        break
      }
      case "response.completed":
      case "response.incomplete": {
        const response = event.response as Record<string, unknown> | undefined
        if (!response || typeof response.id !== "string") {
          throw new Error(
            "Kiro Responses stream is missing its terminal response id"
          )
        }
        const limited =
          event.type === "response.incomplete" &&
          (response?.incomplete_details as { reason?: string } | undefined)
            ?.reason === "max_output_tokens"
        if (
          !limited &&
          response?.status !== "completed" &&
          response?.status !== "requires_action"
        ) {
          throw new Error("Kiro Responses stream did not complete successfully")
        }
        if (response.status === "requires_action" && deliveredTools.size === 0)
          throw new Error("Kiro Responses stream is missing its tool calls")
        if (!limited && !producedContent && !deliveredTools.size) {
          throw new Error(
            "Kiro Responses stream closed without assistant content"
          )
        }
        const usage = response.usage as Record<string, unknown> | undefined
        const credits = usage?.["kiro:credits"] as
          | { value?: number }
          | undefined
        if (typeof credits?.value === "number")
          callback.onCredits?.(credits.value)
        const context = usage?.["kiro:context_usage_percentage"]
        if (typeof context === "number") callback.onContextUsage?.(context)
        callback.onStopReason?.(
          limited ? "max_tokens" : deliveredTools.size ? "tool_use" : "end_turn"
        )
        callback.onComplete?.(
          typeof usage?.input_tokens === "number" ? usage.input_tokens : 0,
          typeof usage?.output_tokens === "number" ? usage.output_tokens : 0
        )
        terminal = true
        break
      }
      case "response.failed":
      case "error":
        throw new Error(`Kiro Responses stream emitted ${event.type}`)
    }
  }
  if (!terminal)
    throw new Error("Kiro Responses stream closed without a terminal response")
}
