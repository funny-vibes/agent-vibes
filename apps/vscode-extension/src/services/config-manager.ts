import * as fs from "fs"
import * as path from "path"
import * as vscode from "vscode"
import { ensureDir, getDefaultDataDir } from "../utils/platform"

export type CursorTrafficMode = "cursorPatch" | "systemForwarding" | "manual"

type AccountsCacheEntry = {
  mtimeMs: number
  size: number
  accounts: Record<string, unknown>[]
}

/**
 * Normalize a raw Kiro `authMethod` value to one of the three canonical
 * methods the bridge understands. Mirrors the classification in
 * `KiroService.findMatchingEntryIndex` so dashboard-side identity matching
 * stays consistent with how the bridge pins accounts.
 */
function normalizeKiroAuthMethod(value: string | undefined): string {
  const raw = (value || "").trim().toLowerCase()
  if (raw === "api_key" || raw === "apikey") return "api_key"
  if (raw === "social") return "social"
  return "idc"
}

function normalizeCursorTrafficMode(value: unknown): CursorTrafficMode {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""

  if (
    raw === "systemforwarding" ||
    raw === "forwarding" ||
    raw === "legacyforwarding"
  ) {
    return "systemForwarding"
  }

  if (raw === "manual" || raw === "none" || raw === "off") {
    return "manual"
  }

  return "cursorPatch"
}

/**
 * Manages the extension's configuration and data directory (~/.agent-vibes/).
 */
export class ConfigManager {
  private readonly accountsCache = new Map<string, AccountsCacheEntry>()

  constructor() {
    this.ensureDirectories()
  }

  private getConfiguredDataDir(): string {
    const customDir =
      vscode.workspace.getConfiguration("agentVibes").get<string>("dataDir") ??
      ""
    return customDir.trim() || getDefaultDataDir()
  }

  get dataDir(): string {
    return this.getConfiguredDataDir()
  }

  get certsDir(): string {
    return path.join(this.dataDir, "certs")
  }

  get accountsDir(): string {
    return path.join(this.dataDir, "data")
  }

  get runtimeDir(): string {
    return path.join(this.dataDir, "runtime")
  }

  get logsDir(): string {
    return path.join(this.dataDir, "logs")
  }

  get configFilePath(): string {
    return path.join(this.dataDir, "config.json")
  }

  get port(): number {
    return (
      vscode.workspace.getConfiguration("agentVibes").get<number>("port") ??
      2026
    )
  }

  get autoStart(): boolean {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<boolean>("autoStart") ?? true
    )
  }

  get healthCheckInterval(): number {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<number>("healthCheckInterval") ?? 30
    )
  }

  get debugMode(): boolean {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<boolean>("debugMode") ?? false
    )
  }

  get trafficMode(): CursorTrafficMode {
    return normalizeCursorTrafficMode(
      vscode.workspace.getConfiguration("agentVibes").get("trafficMode")
    )
  }

  get idleExtensionHostKillerEnabled(): boolean {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<boolean>("idleExtensionHostKillerEnabled") ?? true
    )
  }

  get agentInputDockEnabled(): boolean {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<boolean>("agentInputDockEnabled") ?? true
    )
  }

  get workspaceControlEnabled(): boolean {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<boolean>("workspaceControlEnabled") ?? true
    )
  }

  get thinkingBudgetAuto(): boolean {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<boolean>("thinkingBudgetAuto") ?? true
    )
  }

  get responseLanguage(): string {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<string>("responseLanguage") ?? ""
    ).trim()
  }

  get proxyApiKey(): string {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<string>("proxyApiKey") ?? ""
    ).trim()
  }

  // ── MCP relay ─────────────────────────────────────────────────────────
  //
  // When a relay URL is set the bridge dials out to it and carries Cursor's
  // own tools to whatever MCP client is registered against that relay (in
  // practice, a ChatGPT connector). Nothing runs on the relay host: a call
  // travels back to this editor, or it is refused.

  get mcpRelayUrl(): string {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<string>("mcp.relayUrl") ?? ""
    ).trim()
  }

  get mcpApiKey(): string {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<string>("mcp.apiKey") ?? ""
    ).trim()
  }

  get antigravitySystemPrompt(): boolean {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<boolean>("antigravitySystemPrompt") ?? true
    )
  }

  get antigravityOfficialTools(): boolean {
    return (
      vscode.workspace
        .getConfiguration("agentVibes")
        .get<boolean>("antigravityOfficialTools") ?? true
    )
  }

  private getConfiguredAccountPath(settingKey: string): string {
    return (
      vscode.workspace.getConfiguration("agentVibes").get<string>(settingKey) ??
      ""
    ).trim()
  }

  hasCustomAccountPath(settingKey: string): boolean {
    return this.getConfiguredAccountPath(settingKey).length > 0
  }

  private resolveAccountPath(settingKey: string, filename: string): string {
    const configuredPath = this.getConfiguredAccountPath(settingKey)
    return configuredPath
      ? path.resolve(configuredPath)
      : path.join(this.accountsDir, filename)
  }

  // --- Account file paths ---

  get antigravityAccountsPath(): string {
    return this.resolveAccountPath(
      "antigravityAccountsPath",
      "antigravity-accounts.json"
    )
  }

  get claudeApiAccountsPath(): string {
    return this.resolveAccountPath(
      "claudeApiAccountsPath",
      "claude-api-accounts.json"
    )
  }

  get codexAccountsPath(): string {
    return this.resolveAccountPath("codexAccountsPath", "codex-accounts.json")
  }

  get openaiCompatAccountsPath(): string {
    return this.resolveAccountPath(
      "openaiCompatAccountsPath",
      "openai-compat-accounts.json"
    )
  }

  get kiroAccountsPath(): string {
    return this.resolveAccountPath("kiroAccountsPath", "kiro-accounts.json")
  }

  get accountPathEnvOverrides(): Record<string, string> {
    const overrides: Record<string, string> = {}

    const antigravityPath = this.getConfiguredAccountPath(
      "antigravityAccountsPath"
    )
    if (antigravityPath) {
      overrides.AGENT_VIBES_ANTIGRAVITY_ACCOUNTS_PATH =
        path.resolve(antigravityPath)
    }

    const claudeApiPath = this.getConfiguredAccountPath("claudeApiAccountsPath")
    if (claudeApiPath) {
      overrides.AGENT_VIBES_CLAUDE_API_ACCOUNTS_PATH =
        path.resolve(claudeApiPath)
    }

    const codexPath = this.getConfiguredAccountPath("codexAccountsPath")
    if (codexPath) {
      overrides.AGENT_VIBES_CODEX_ACCOUNTS_PATH = path.resolve(codexPath)
    }

    const openaiCompatPath = this.getConfiguredAccountPath(
      "openaiCompatAccountsPath"
    )
    if (openaiCompatPath) {
      overrides.AGENT_VIBES_OPENAI_COMPAT_ACCOUNTS_PATH =
        path.resolve(openaiCompatPath)
    }

    const kiroPath = this.getConfiguredAccountPath("kiroAccountsPath")
    if (kiroPath) {
      overrides.AGENT_VIBES_KIRO_ACCOUNTS_PATH = path.resolve(kiroPath)
    }

    return overrides
  }

  // --- Certificate paths ---

  get caCertPath(): string {
    return path.join(this.certsDir, "ca.pem")
  }

  get caKeyPath(): string {
    return path.join(this.certsDir, "ca-key.pem")
  }

  get serverCertPath(): string {
    return path.join(this.certsDir, "server.pem")
  }

  get serverKeyPath(): string {
    return path.join(this.certsDir, "server-key.pem")
  }

  /** Check if SSL certificates exist */
  hasCertificates(): boolean {
    return (
      fs.existsSync(this.serverCertPath) && fs.existsSync(this.serverKeyPath)
    )
  }

  /** Count accounts for a given backend */
  getAccountCount(filePath: string): number {
    return this.readAccounts(filePath).length
  }

  /** Read all accounts from a backend JSON file */
  readAccounts(filePath: string): Record<string, unknown>[] {
    const cacheKey = path.resolve(filePath)
    try {
      const stat = fs.statSync(cacheKey)
      if (!stat.isFile()) {
        this.accountsCache.delete(cacheKey)
        return []
      }

      const cached = this.accountsCache.get(cacheKey)
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size
      ) {
        return this.cloneAccounts(cached.accounts)
      }

      const data = JSON.parse(fs.readFileSync(cacheKey, "utf-8")) as {
        accounts?: Record<string, unknown>[]
      }
      const accounts = Array.isArray(data.accounts) ? data.accounts : []
      this.accountsCache.set(cacheKey, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        accounts: this.cloneAccounts(accounts),
      })
      return this.cloneAccounts(accounts)
    } catch {
      this.accountsCache.delete(cacheKey)
      return []
    }
  }

  /** Add an account to a backend JSON file */
  addAccount(filePath: string, account: Record<string, unknown>): void {
    const accounts = this.readAccounts(filePath)
    accounts.push(account)
    this.writeAccounts(filePath, accounts)
  }

  /** Remove an account by index */
  removeAccount(filePath: string, index: number): void {
    const accounts = this.readAccounts(filePath)
    if (index >= 0 && index < accounts.length) {
      accounts.splice(index, 1)
      this.writeAccounts(filePath, accounts)
    }
  }

  /** Remove a Codex account by accountId */
  removeCodexAccount(filePath: string, accountId: string): void {
    const normalizedAccountId = accountId.trim()
    if (!normalizedAccountId) {
      return
    }

    const accounts = this.readAccounts(filePath)
    const nextAccounts = accounts.filter((account) => {
      const rowAccountId = String(
        account.accountId || account.account_id || ""
      ).trim()
      return rowAccountId !== normalizedAccountId
    })

    if (nextAccounts.length !== accounts.length) {
      this.writeAccounts(filePath, nextAccounts)
    }
  }

  /**
   * Remove a Kiro account by stable identity rather than array position.
   *
   * Kiro entries have no single id field, so we match on the same composite
   * identity the bridge uses to pin an account
   * (`KiroService.findMatchingEntryIndex`): authMethod + region, then the
   * refresh/access token (api_key accounts match on the key itself, IdC
   * accounts may fall back to clientId). This makes removal immune to the
   * bridge reordering/refreshing `kiro-accounts.json` between render and
   * click, which previously caused the wrong account to be deleted.
   */
  removeKiroAccount(
    filePath: string,
    identity: {
      authMethod?: string
      region?: string
      refreshToken?: string
      accessToken?: string
      clientId?: string
      kiroApiKey?: string
    }
  ): void {
    const norm = (value: unknown): string =>
      typeof value === "string" ? value.trim() : ""
    const normRegion = (value: unknown): string => norm(value) || "us-east-1"

    const wantAuth = normalizeKiroAuthMethod(identity.authMethod)
    const wantRegion = normRegion(identity.region)
    const wantRefresh = norm(identity.refreshToken)
    const wantAccess = norm(identity.accessToken)
    const wantClient = norm(identity.clientId)
    const wantApiKey = norm(identity.kiroApiKey)

    const accounts = this.readAccounts(filePath)
    const idx = accounts.findIndex((entry) => {
      const entryAuth = normalizeKiroAuthMethod(
        entry.authMethod as string | undefined
      )
      if (entryAuth !== wantAuth) return false
      if (normRegion(entry.region) !== wantRegion) return false

      if (wantAuth === "api_key") {
        const entryApiKey = norm(entry.kiroApiKey)
        return wantApiKey !== "" && wantApiKey === entryApiKey
      }

      // Refresh token is the most stable anchor (survives access-token
      // refresh); fall back to access token, then clientId for IdC.
      const entryRefresh = norm(entry.refreshToken)
      if (wantRefresh && entryRefresh && wantRefresh === entryRefresh) {
        return true
      }
      const entryAccess = norm(entry.accessToken)
      if (wantAccess && entryAccess && wantAccess === entryAccess) {
        return true
      }
      if (wantAuth !== "idc") return false
      const entryClient = norm(entry.clientId)
      return wantClient !== "" && wantClient === entryClient
    })

    if (idx >= 0) {
      accounts.splice(idx, 1)
      this.writeAccounts(filePath, accounts)
    }
  }

  /** Update an account at a specific index */
  updateAccount(
    filePath: string,
    index: number,
    account: Record<string, unknown>
  ): void {
    const accounts = this.readAccounts(filePath)
    if (index >= 0 && index < accounts.length) {
      accounts[index] = account
      this.writeAccounts(filePath, accounts)
    }
  }

  /** Write accounts array to a backend JSON file */
  writeAccounts(filePath: string, accounts: Record<string, unknown>[]): void {
    ensureDir(path.dirname(filePath))
    fs.writeFileSync(filePath, JSON.stringify({ accounts }, null, 2))
    const cacheKey = path.resolve(filePath)
    try {
      const stat = fs.statSync(cacheKey)
      this.accountsCache.set(cacheKey, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        accounts: this.cloneAccounts(accounts),
      })
    } catch {
      this.accountsCache.delete(cacheKey)
    }
  }

  private cloneAccounts(
    accounts: Record<string, unknown>[]
  ): Record<string, unknown>[] {
    return accounts.map((account) => ({ ...account }))
  }

  readLocalConfig<T>(key: string, fallback: T): T {
    try {
      if (!fs.existsSync(this.configFilePath)) {
        return fallback
      }
      const parsed: Record<string, unknown> = JSON.parse(
        fs.readFileSync(this.configFilePath, "utf-8")
      ) as Record<string, unknown>
      if (parsed && typeof parsed === "object" && key in parsed) {
        return (parsed as Record<string, T>)[key] ?? fallback
      }
      return fallback
    } catch {
      return fallback
    }
  }

  writeLocalConfig(key: string, value: unknown): void {
    let parsed: Record<string, unknown> = {}
    try {
      if (fs.existsSync(this.configFilePath)) {
        const raw = JSON.parse(
          fs.readFileSync(this.configFilePath, "utf-8")
        ) as Record<string, unknown>
        if (raw && typeof raw === "object") {
          parsed = raw
        }
      }
    } catch {
      parsed = {}
    }

    parsed[key] = value
    ensureDir(path.dirname(this.configFilePath))
    fs.writeFileSync(this.configFilePath, JSON.stringify(parsed, null, 2))
  }

  ensureDirectories(): void {
    ensureDir(this.dataDir)
    ensureDir(this.certsDir)
    ensureDir(this.accountsDir)
    ensureDir(this.runtimeDir)
    ensureDir(this.logsDir)
    ensureDir(path.dirname(this.antigravityAccountsPath))
    ensureDir(path.dirname(this.claudeApiAccountsPath))
    ensureDir(path.dirname(this.codexAccountsPath))
    ensureDir(path.dirname(this.openaiCompatAccountsPath))
    ensureDir(path.dirname(this.kiroAccountsPath))
  }
}
