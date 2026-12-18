import type { CreateMessageDto } from "../../protocol/anthropic/dto/create-message.dto"

type Message = CreateMessageDto["messages"][number]

function textContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter(
      (block: unknown): block is { type: "text"; text: string } =>
        block !== null &&
        typeof block === "object" &&
        "type" in block &&
        block.type === "text" &&
        "text" in block &&
        typeof block.text === "string"
    )
    .map((block) => block.text)
    .join("\n\n")
}

function addContext(message: Message, text: string, before = false): Message {
  if (!text) return message
  const context = `<system-reminder>\n${text}\n</system-reminder>`
  if (typeof message.content === "string") {
    return {
      ...message,
      content: before
        ? `${context}\n\n${message.content}`
        : `${message.content}\n\n${context}`,
    }
  }
  const content = Array.isArray(message.content) ? message.content : []
  const block = { type: "text" as const, text: context }
  return {
    ...message,
    content: (before
      ? [block, ...content]
      : [...content, block]) as Message["content"],
  }
}

/** Project the Anthropic entrypoint onto Kiro's user/assistant conversation.
 * System context is retained, but must not become a separate user turn between
 * an assistant tool call and the user message that answers that call.
 */
export function projectAnthropicRequestForKiro(
  dto: CreateMessageDto,
  sessionId?: string
): CreateMessageDto {
  const projected = { ...dto }
  const messages: Message[] = []
  let pendingContext: string[] = []
  for (const message of dto.messages) {
    if (message.role !== "system") {
      const pending = pendingContext.join("\n\n")
      if (pending && message.role === "user") {
        messages.push(addContext(message, pending, true))
      } else {
        if (pending) messages.push({ role: "user", content: pending })
        messages.push(message)
      }
      pendingContext = []
      continue
    }

    const control = message as unknown as Record<string, unknown>
    // System controls are deltas to the root defaults. Tool lists are snapshots;
    // an explicitly empty list clears tools instead of restoring an older list.
    if (control.tools !== undefined)
      projected.tools = control.tools as CreateMessageDto["tools"]
    if (control.tool_choice !== undefined)
      projected.tool_choice =
        control.tool_choice as CreateMessageDto["tool_choice"]
    if (control.thinking !== undefined) {
      projected.thinking = control.thinking as CreateMessageDto["thinking"]
      projected._thinkingIntent = undefined
    }
    if (control.output_config !== undefined) {
      projected.output_config = {
        ...projected.output_config,
        ...message.output_config,
      }
      projected._thinkingIntent = undefined
    }
    if (control.max_tokens !== undefined)
      projected.max_tokens = control.max_tokens as number

    const text = textContent(message.content)
    if (!text) continue
    const last = messages[messages.length - 1]
    if (last?.role === "user")
      messages[messages.length - 1] = addContext(last, text)
    else pendingContext.push(text)
  }
  if (pendingContext.length)
    messages.push({ role: "user", content: pendingContext.join("\n\n") })

  // This is the same user + acknowledgement preface observed in official Kiro
  // CLI traffic. It retains the global prompt on tool-result continuations too.
  const system = textContent(dto.system)
  if (system) {
    messages.unshift(
      { role: "user", content: system },
      { role: "assistant", content: "I will follow these instructions." }
    )
  }
  projected.system = undefined
  projected.messages = messages
  if (sessionId !== undefined && projected._conversationId === undefined)
    projected._conversationId = sessionId
  return projected
}
