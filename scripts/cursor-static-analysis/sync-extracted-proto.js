#!/usr/bin/env node

const fs = require("fs")
const path = require("path")
const { resolveCursorProtoExtractDir } = require("./paths")

const sourceDir = path.join(resolveCursorProtoExtractDir(), "proto")
const destDir = path.resolve(process.cwd(), process.argv[2] || "proto")

if (!fs.existsSync(sourceDir)) {
  console.error(`Error: Extracted proto directory not found: ${sourceDir}`)
  process.exit(1)
}

// A partial extraction previously erased the bridge's core protocol files.
// Check the contracts we consume before replacing the destination tree.
for (const [file, declarations] of [
  [
    "agent/v1.proto",
    [
      "message AgentClientMessage",
      "message AgentServerMessage",
      "message ExecServerMessage",
      "message ToolCall",
    ],
  ],
  [
    "aiserver/v1.proto",
    ["message StreamUnifiedChatRequest", "message AvailableModelsResponse"],
  ],
]) {
  const source = path.join(sourceDir, file)
  const content = fs.existsSync(source) ? fs.readFileSync(source, "utf8") : ""
  if (
    declarations.some((declaration) => !content.includes(`${declaration} {`))
  ) {
    console.error(
      `Error: Incomplete Cursor extraction: ${file}; existing proto files were not changed`
    )
    process.exit(1)
  }
}

fs.rmSync(destDir, { recursive: true, force: true })
fs.cpSync(sourceDir, destDir, { recursive: true })

console.log(
  `Copied extracted proto to ${path.relative(process.cwd(), destDir)}`
)
