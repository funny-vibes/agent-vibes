import { create, toJson } from "@bufbuild/protobuf"
import {
  McpCallRefusalSchema,
  McpRecoverySchema,
  McpRecovery_Outcome,
  McpToolResultSchema,
  McpToolErrorSchema,
  type McpCallRefusal,
  type McpResult,
  type McpToolResult,
  type McpRecovery,
} from "../../../gen/agent/v1_pb"
import { renderCursorHookAdditionalContext } from "../hooks/cursor-hook-contract"
import type { McpToolDef } from "./cursor-request-parser"

export function mcpRecoveryText(recovery: McpRecovery | undefined): string {
  return recovery
    ? `[mcp recovery] ${JSON.stringify(toJson(McpRecoverySchema, recovery))}`
    : ""
}

export function mcpCallRefusalText(
  refusal: McpCallRefusal | undefined
): string {
  return refusal
    ? `[mcp refusal] ${JSON.stringify(toJson(McpCallRefusalSchema, refusal))}`
    : ""
}

export function formatCursorMcpResult(result: McpResult): string {
  const r = result.result
  if (!r.case) throw new Error("MCP result has no result arm")
  if (r.case === "success") {
    const parts = r.value.content.map((item) => {
      if (item.content.case === "text") return item.content.value.text
      if (item.content.case === "image")
        return `[mcp image] ${item.content.value.mimeType} ${item.content.value.data.length} bytes`
      throw new Error("MCP result contains an empty content arm")
    })
    if (r.value.structuredContent)
      parts.push(JSON.stringify(r.value.structuredContent))
    for (const reminder of r.value.systemReminders)
      parts.push(renderCursorHookAdditionalContext(reminder.body) || "")
    return parts.filter(Boolean).join("\n") || "[mcp success] (no content)"
  }
  if (r.case === "error") {
    return [
      `[mcp error] ${r.value.error}`,
      r.value.needsAuth === undefined
        ? ""
        : `[needs_auth] ${r.value.needsAuth}`,
      r.value.httpStatus === undefined
        ? ""
        : `[http_status] ${r.value.httpStatus}`,
      mcpRecoveryText(r.value.recovery),
    ]
      .filter(Boolean)
      .join("\n")
  }
  if (r.case === "toolNotFound")
    return [
      `[mcp tool not found] ${r.value.name}`,
      `Available tools: ${r.value.availableTools.join(", ")}`,
      mcpRecoveryText(r.value.recovery),
    ]
      .filter(Boolean)
      .join("\n")
  if (r.case === "serverNotFound")
    return `[mcp server not found] ${r.value.name}; available: ${r.value.availableServers.join(", ")}`
  if (r.case === "rejected")
    return [
      `[mcp rejected] ${r.value.reason}`,
      mcpCallRefusalText(r.value.callRefusal),
    ]
      .filter(Boolean)
      .join("\n")
  if (r.case === "permissionDenied")
    return `[mcp permission denied] ${r.value.error}`
  return "[mcp approved]"
}

/** ToolCall has a narrower error union than native Exec; keep recovery in its reminder. */
export function projectCursorMcpToolResult(result: McpResult): McpToolResult {
  const r = result.result
  if (
    r.case === "success" ||
    r.case === "rejected" ||
    r.case === "permissionDenied"
  )
    return create(McpToolResultSchema, { result: r })
  return create(McpToolResultSchema, {
    result: {
      case: "error",
      value: create(McpToolErrorSchema, {
        error: formatCursorMcpResult(result),
        readToolDefReminder:
          r.case === "error" || r.case === "toolNotFound"
            ? mcpRecoveryText(r.value.recovery)
            : "",
      }),
    },
  })
}

/** Only the registered tool that owned the request may refresh its schema. */
export function applyCursorMcpRecovery(
  definitions: McpToolDef[],
  owner: McpToolDef,
  recovery: McpRecovery | undefined
): McpToolDef[] {
  if (
    !recovery ||
    ![McpRecovery_Outcome.CHANGED, McpRecovery_Outcome.REMOVED].includes(
      recovery.outcome
    )
  )
    return definitions
  if (recovery.outcome === McpRecovery_Outcome.REMOVED)
    return definitions.filter((def) => def.name !== owner.name)
  let inputSchema: Record<string, unknown> | undefined
  if (recovery.freshInputSchemaJson !== undefined) {
    const parsed: unknown = JSON.parse(recovery.freshInputSchemaJson)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("MCP recovery input schema must be an object")
    inputSchema = parsed as Record<string, unknown>
  }
  if (!inputSchema) return definitions
  return definitions.map((def) =>
    def.name === owner.name && inputSchema ? { ...def, inputSchema } : def
  )
}
