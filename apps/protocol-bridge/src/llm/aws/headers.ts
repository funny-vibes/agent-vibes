import * as process from "process"
import { detectCurrentKiroCliVersion } from "../../shared/protocol-bridge-paths"

/** CLI attribution using the locally installed official client version. */
export function buildKiroCliHeaders(
  profileArn?: string
): Record<string, string> {
  const version = detectCurrentKiroCliVersion()
  const platform = process.platform === "darwin" ? "macos" : process.platform
  const userAgent = [
    version ? `KiroCLI/${version}` : "AgentVibes",
    `os/${platform}`,
    ...(version ? [`md/appVersion-${version}`] : []),
    "app/AmazonQ-For-CLI",
  ].join(" ")
  return {
    "User-Agent": userAgent,
    "x-amzn-codewhisperer-optout": "true",
    "x-kiro-attempt": "1;max=1",
    ...(profileArn ? { "x-amzn-kiro-profile": profileArn } : {}),
  }
}
