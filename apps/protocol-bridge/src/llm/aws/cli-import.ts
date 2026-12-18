import * as childProcess from "child_process"
import * as fs from "fs"
import { DatabaseSync } from "node:sqlite"
import { resolveKiroCliDataDbPath } from "../../shared/protocol-bridge-paths"
import { parseExpiresMs, type DiscoveredKiroToken } from "./local-import"

const SOCIAL_KEY = "kirocli:social:token"
// `odic` is the spelling used by Kiro CLI's persisted keys.
const IDC_KEY = "kirocli:odic:token"
const REGISTRATION_KEY = "kirocli:odic:device-registration"

function readDatabaseSecrets(dbPath: string): Map<string, string> {
  if (!fs.existsSync(dbPath)) return new Map()
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const hasAuth = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?"
      )
      .get("auth_kv")
    if (!hasAuth) return new Map()
    const rows = db
      .prepare("SELECT key, value FROM auth_kv WHERE key IN (?, ?, ?)")
      .all(SOCIAL_KEY, IDC_KEY, REGISTRATION_KEY) as Array<{
      key: string
      value: string
    }>
    return new Map(rows.map((row) => [row.key, row.value]))
  } finally {
    db.close()
  }
}

function parseSecret(raw: string, key: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Never include credential contents or JSON parser excerpts in errors.
  }
  throw new Error(`Kiro CLI credential format is invalid (${key})`)
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/**
 * Read the CLI's native secret store, not its denormalized SSO mirror file.
 * Kiro CLI 2.32 uses Keychain on macOS and keeps SQLite migration data;
 * other platforms use auth_kv. Only a missing Keychain item permits the
 * SQLite fallback: denied access and malformed secrets stay visible.
 */
export function discoverKiroCliTokens(
  dbPath = resolveKiroCliDataDbPath()
): DiscoveredKiroToken[] {
  let databaseSecrets: Map<string, string> | undefined
  const readSecret = (
    key: string
  ): { value: Record<string, unknown>; sourcePath: string } | undefined => {
    if (process.platform === "darwin") {
      let raw: string | undefined
      try {
        raw = childProcess.execFileSync(
          "/usr/bin/security",
          ["find-generic-password", "-s", key, "-a", "", "-w"],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 5_000,
          }
        )
      } catch (error) {
        if ((error as { status?: number }).status !== 44) {
          throw new Error(`Kiro CLI Keychain access failed (${key})`)
        }
      }
      if (raw !== undefined) {
        return {
          value: parseSecret(raw, key),
          sourcePath: `macOS Keychain:${key}`,
        }
      }
    }
    databaseSecrets ??= readDatabaseSecrets(dbPath)
    const raw = databaseSecrets.get(key)
    return raw
      ? { value: parseSecret(raw, key), sourcePath: `${dbPath}#${key}` }
      : undefined
  }

  const tokens: DiscoveredKiroToken[] = []
  for (const key of [SOCIAL_KEY, IDC_KEY]) {
    const secret = readSecret(key)
    if (!secret) continue
    const value = secret.value
    const accessToken = stringField(value.access_token)
    const refreshToken = stringField(value.refresh_token)
    if (!accessToken && !refreshToken) continue

    const token: DiscoveredKiroToken = {
      sourcePath: secret.sourcePath,
      authMethod: key === SOCIAL_KEY ? "social" : "idc",
      region: stringField(value.region) || "us-east-1",
      accessToken,
      refreshToken,
      expiresAt: Math.floor(parseExpiresMs(value.expires_at) / 1000),
      profileArn: stringField(value.profile_arn) || undefined,
    }
    if (key === SOCIAL_KEY) {
      const provider = stringField(value.provider).toLowerCase()
      if (provider !== "google" && provider !== "github") {
        throw new Error("Kiro CLI social provider must be Google or GitHub")
      }
      token.provider = provider === "google" ? "Google" : "GitHub"
    } else {
      const registration = readSecret(REGISTRATION_KEY)?.value
      const clientId = stringField(registration?.client_id)
      const clientSecret = stringField(registration?.client_secret)
      if (!clientId || !clientSecret) {
        throw new Error("Kiro CLI Builder ID client registration is missing")
      }
      const registrationRegion = stringField(registration?.region)
      const registrationFlow = stringField(registration?.oauth_flow)
      const tokenFlow = stringField(value.oauth_flow)
      if (
        (registrationRegion && registrationRegion !== token.region) ||
        (registrationFlow && tokenFlow && registrationFlow !== tokenFlow)
      ) {
        throw new Error(
          "Kiro CLI Builder ID token and registration do not match"
        )
      }
      token.clientId = clientId
      token.clientSecret = clientSecret
      token.registrationExpiresAt =
        Math.floor(
          parseExpiresMs(registration?.client_secret_expires_at) / 1000
        ) || undefined
      token.startUrl = stringField(value.start_url) || undefined
      token.provider = "BuilderId"
    }
    tokens.push(token)
  }
  return tokens
}
