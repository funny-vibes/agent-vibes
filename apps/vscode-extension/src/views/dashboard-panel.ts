import { randomBytes, X509Certificate } from "crypto"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"
import { CMD } from "../constants"
import {
  type DashboardLocale,
  formatUi,
  getDashboardPanelTitle,
  getOverviewMessages,
  getSettingsCopy,
  getUiPack,
  readDashboardLocale,
  translateChecksumStatusDesc,
  translateCursorBuildUnknown,
  translateNotFound,
  translatePatchResetHint,
} from "../i18n/dashboard-i18n"
import { t, tFmt } from "../i18n/messages-i18n"
import { BridgeManager } from "../services/bridge-manager"
import { startCodexOAuthFlow } from "../services/codex-oauth-service"
import { ConfigManager } from "../services/config-manager"
import { CursorChecksumsService } from "../services/cursor-checksums"
import { CursorPatchService } from "../services/cursor-patch"
import { CursorPatchManagerService } from "../services/cursor-patch-manager"
import { NetworkManager } from "../services/network-manager"
import { startOAuthFlow } from "../services/oauth-service"
import { detectCurrentAntigravityVersion } from "../utils/antigravity-version"
import { detectCurrentCursorVersion } from "../utils/cursor-version"
import { detectCurrentKiroVersion } from "../utils/kiro-version"
import { logger } from "../utils/logger"
import { getCursorProductMetadata } from "../utils/platform"

type AccountChannel =
  | "antigravity"
  | "claude-api"
  | "codex"
  | "openai-compat"
  | "kiro"

type DashboardAccountChannelData = {
  accounts: Record<string, unknown>[]
  filePath: string
  exists: boolean
  source: "custom" | "default"
}

type DashboardOverviewStep = {
  id: string
  label: string
  description: string
  status: "done" | "action" | "pending"
  actionLabel?: string
  command?: string
  hint?: string
}

type DashboardOverviewPayload = {
  overallState: "ready" | "attention" | "setup"
  headline: string
  summary: string
  completedSteps: number
  totalSteps: number
  nextActionLabel: string
  nextActionCommand?: string
  steps: DashboardOverviewStep[]
}

type DashboardVersionPayload = {
  extensionVersion: string
  currentAntigravityVersion: string
  currentKiroVersion: string
  currentCursorVersion: string
  compatibleCursorVersion: string
}

/**
 * Webview Panel for the Agent Vibes Dashboard.
 * Singleton — opening an existing panel brings it to focus.
 */
export class DashboardPanel {
  public static currentPanel: DashboardPanel | undefined
  private static readonly viewType = "agentVibes.dashboardPanel"

  private readonly panel: vscode.WebviewPanel
  private readonly extensionUri: vscode.Uri
  private readonly versionInfo: DashboardVersionPayload
  private disposables: vscode.Disposable[] = []
  private readonly handleBridgeStateChanged = () => {
    if (this.panel.visible) {
      this.sendAllData()
    }
  }

  private accountFileWatchers: vscode.FileSystemWatcher[] = []
  private accountFileDebounceTimer: ReturnType<typeof setTimeout> | null = null
  private allDataRefreshTimer: ReturnType<typeof setTimeout> | null = null
  private readonly cursorPatchManager = new CursorPatchManagerService()
  private readonly cursorPatchService = new CursorPatchService(logger)
  private readonly cursorChecksums = new CursorChecksumsService()

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    private readonly config: ConfigManager,
    private readonly bridge: BridgeManager,
    private readonly network: NetworkManager
  ) {
    this.panel = panel
    this.extensionUri = extensionUri
    this.versionInfo = this.getVersionInfo()

    // Set initial HTML
    this.panel.webview.html = this.getHtml()

    // Handle messages from webview
    this.panel.webview.onDidReceiveMessage(
      (msg: {
        type: string
        command?: string
        channel?: string
        index?: number
        accountId?: string
        identity?: {
          authMethod?: string
          region?: string
          refreshToken?: string
          accessToken?: string
          clientId?: string
          kiroApiKey?: string
          label?: string
        }
        raw?: string
        data?: Record<string, unknown>
        key?: string
        value?: unknown
        testId?: string
        apiKey?: string
        label?: string
        // copy-to-clipboard text and endpoint test url (used by the
        // API tab's Copy / Test buttons).
        text?: string
        url?: string
      }) => this.handleMessage(msg),
      null,
      this.disposables
    )

    // Cleanup on close
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables)

    // Refresh when panel becomes visible
    this.panel.onDidChangeViewState(
      () => {
        if (this.panel.visible) {
          this.sendAllData()
        }
      },
      null,
      this.disposables
    )

    this.bridge.on("stateChanged", this.handleBridgeStateChanged)

    // Watch account config files for external changes
    this.watchAccountFiles()

    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("agentVibes.language")) {
          this.panel.title = getDashboardPanelTitle(readDashboardLocale())
          this.panel.webview.html = this.getHtml()
          this.sendAllData()
        }
      })
    )
  }

  /**
   * Create or show the Dashboard panel (singleton).
   */
  static createOrShow(
    extensionUri: vscode.Uri,
    config: ConfigManager,
    bridge: BridgeManager,
    network: NetworkManager
  ): void {
    if (DashboardPanel.currentPanel) {
      DashboardPanel.currentPanel.panel.title = getDashboardPanelTitle(
        readDashboardLocale()
      )
      DashboardPanel.currentPanel.panel.reveal(vscode.ViewColumn.One)
      DashboardPanel.currentPanel.sendAllData()
      return
    }

    const panel = vscode.window.createWebviewPanel(
      DashboardPanel.viewType,
      getDashboardPanelTitle(readDashboardLocale()),
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "resources")],
      }
    )

    panel.iconPath = vscode.Uri.joinPath(extensionUri, "resources", "icon.png")

    DashboardPanel.currentPanel = new DashboardPanel(
      panel,
      extensionUri,
      config,
      bridge,
      network
    )
  }

  /**
   * Handle messages from the Webview.
   */
  private async handleMessage(msg: {
    type: string
    command?: string
    channel?: string
    index?: number
    accountId?: string
    identity?: {
      authMethod?: string
      region?: string
      refreshToken?: string
      accessToken?: string
      clientId?: string
      kiroApiKey?: string
    }
    raw?: string
    data?: Record<string, unknown>
    key?: string
    value?: unknown
    testId?: string
    apiKey?: string
    label?: string
    // copy-to-clipboard text and endpoint test url (used by the
    // API tab's Copy / Test buttons).
    text?: string
    url?: string
  }): Promise<void> {
    switch (msg.type) {
      case "getAll":
        this.sendAllDataNow()
        break

      case "addAccount":
        if (msg.channel && msg.data) {
          const filePath = this.getChannelPath(msg.channel)
          if (filePath) {
            this.config.addAccount(filePath, msg.data)
            this.sendAllData()
          }
        }
        break

      case "updateAccount":
        if (msg.channel !== undefined && msg.index !== undefined && msg.data) {
          const filePath = this.getChannelPath(msg.channel)
          if (filePath) {
            this.config.updateAccount(filePath, msg.index, msg.data)
            this.sendAllData()
          }
        }
        break

      case "addByToken":
        if (msg.channel && msg.raw) {
          this.handleAddByToken(msg.channel, msg.raw)
        }
        break

      case "runCommand":
        if (msg.command) {
          const fwdBefore = this.network.isForwardingActive()
          const command = msg.command
          const commandPromise = vscode.commands.executeCommand(command)
          // Push the changed state quickly so toggles/buttons can reflect
          // the command result before any follow-up notification is dismissed.
          setTimeout(() => this.sendAllData(), 50)
          try {
            await commandPromise
          } catch (err) {
            // Command threw — log and let finally below release the
            // pending lock. Without an explicit catch, an unhandled
            // rejection can bubble out of this onDidReceiveMessage
            // handler and skip the finally branch on some hosts.
            logger.warn(
              `Command ${command} rejected: ${err instanceof Error ? err.message : String(err)}`
            )
          } finally {
            // Always release the webview pending lock, even when the
            // panel is hidden / disposed (postMessage is a no-op on a
            // disposed webview, so this is safe).
            this.sendCommandFinished(command)
            setTimeout(() => this.sendAllData(), 1000)
            // For forwarding commands that run async in terminal (sudo),
            // poll until the state actually changes or timeout after 30s.
            if (
              command.includes("Forwarding") ||
              command.includes("forwarding")
            ) {
              let polls = 0
              const maxPolls = 15
              const pollInterval = setInterval(() => {
                polls++
                const fwdNow = this.network.isForwardingActive()
                this.sendAllData()
                if (fwdNow !== fwdBefore || polls >= maxPolls) {
                  clearInterval(pollInterval)
                }
              }, 2000)
            }
          }
        }
        break

      case "removeAccount":
        if (msg.channel !== undefined) {
          const filePath = this.getChannelPath(msg.channel)
          if (filePath) {
            if (msg.channel === "codex" && msg.accountId) {
              this.config.removeCodexAccount(filePath, msg.accountId)
            } else if (msg.channel === "kiro" && msg.identity) {
              // Kiro entries have no single id field and the bridge rewrites
              // kiro-accounts.json out of band, so remove by stable identity
              // instead of array position to avoid deleting the wrong row.
              this.config.removeKiroAccount(filePath, msg.identity)
            } else if (msg.index !== undefined) {
              this.config.removeAccount(filePath, msg.index)
            }
            this.sendAllData()
          }
        }
        break

      case "activateCodexCli":
        if (msg.index !== undefined) {
          this.activateCodexCliAccount(msg.index)
        }
        break

      case "forceKiroIdeLogin":
        if (msg.identity) {
          void this.handleForceKiroIdeLogin(msg.identity)
        }
        break

      case "forceKiroCliLogin":
        if (msg.identity) {
          void this.handleForceKiroCliLogin(msg.identity)
        }
        break

      case "openAccountFile":
        if (msg.channel) {
          await this.openAccountFile(msg.channel)
        }
        break

      case "getLogs":
        this.sendLogs()
        break

      case "copyLogPath":
        if (msg.raw) {
          await vscode.env.clipboard.writeText(msg.raw)
          void vscode.window.showInformationMessage(t("dash.logCopied"))
        }
        break

      case "getPoolStatus":
        void this.sendPoolStatus()
        break

      case "getGoogleQuota":
        void this.sendGoogleQuotaStatus(Boolean(msg.data?.force))
        break

      case "getCodexQuota":
        void this.sendCodexQuotaStatus(Boolean(msg.data?.force))
        break

      case "getKiroQuota":
        void this.sendKiroQuotaStatus()
        break

      case "getUsageSummary":
        void this.sendUsageSummary()
        break

      case "getDailyUsage":
        void this.sendDailyUsage()
        break

      case "updateSetting":
        if (msg.key !== undefined && msg.value !== undefined) {
          await this.handleUpdateSetting(msg.key, msg.value)
        }
        break

      case "runTest":
        if (msg.testId) {
          this.runDiagnosticTest(msg.testId)
        }
        break

      case "startOAuth":
        void this.handleStartOAuth()
        break

      case "startCodexOAuth":
        void this.handleStartCodexOAuth()
        break

      case "startKiroOAuth":
        void this.handleStartKiroOAuth()
        break

      case "startClaudeOAuth":
        void this.handleStartClaudeOAuth()
        break

      case "claudeIntegrationStatus":
        void this.handleClaudeIntegrationStatus()
        break

      case "claudeIntegrationConnect":
        void this.handleClaudeIntegrationConnect()
        break

      case "claudeIntegrationDisconnect":
        void this.handleClaudeIntegrationDisconnect()
        break

      case "generateProxyApiKey":
        void this.handleGenerateProxyApiKey()
        break

      case "importKiroToken":
        if (typeof msg.raw === "string") {
          void this.handleImportKiroToken(msg.raw)
        }
        break

      case "importKiroApiKey":
        if (msg.apiKey) {
          this.handleImportKiroApiKey(msg.apiKey, msg.label)
        }
        break

      case "copyToClipboard": {
        const text: unknown = msg.text
        if (typeof text === "string" && text.length > 0) {
          void vscode.env.clipboard.writeText(text)
        }
        break
      }

      case "testEndpoint": {
        const url: unknown = msg.url
        if (typeof url === "string" && url.length > 0) {
          void this.handleTestEndpoint(url)
        }
        break
      }
    }
  }

  private async handleGenerateProxyApiKey(): Promise<void> {
    const value = `av_${randomBytes(32).toString("base64url")}`
    const config = vscode.workspace.getConfiguration("agentVibes")
    await config.update("proxyApiKey", value, vscode.ConfigurationTarget.Global)
    await vscode.env.clipboard.writeText(value)

    const action = await vscode.window.showInformationMessage(
      t("dash.proxyApiKey.generated"),
      t("dash.action.restart"),
      t("dash.action.later")
    )
    if (action === t("dash.action.restart")) {
      await this.bridge.restart()
    }
    this.sendAllData()
  }

  /**
   * Probe an exposed bridge endpoint with a `/health` GET and surface
   * the result as a toast. Called from the API tab's Test buttons.
   *
   * Lives in the extension host (not the webview) for two reasons:
   *   1. The webview's strict CSP forbids fetch() against `localhost`
   *      under HTTPS with a self-signed cert.
   *   2. We hold the mkcert CA chain already.
   */
  private async handleTestEndpoint(url: string): Promise<void> {
    try {
      const https = await import("https")
      const http = await import("http")
      const { URL } = await import("url")
      const head = url.trim().split(/\s+/)[0] || url.trim()
      const target = new URL(head)
      const isHttps = target.protocol === "https:"
      const port = target.port ? Number(target.port) : isHttps ? 443 : 80
      const apiPath = "/health"

      const headers: Record<string, string> = {
        accept: "application/json,text/plain;q=0.8,*/*;q=0.5",
        "user-agent": "agent-vibes-extension-probe/1",
      }
      const apiKey = this.resolveBridgeApiKey()
      if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`
      }

      // Trust the mkcert CA the bridge uses for HTTPS, but don't fail
      // hard if the cert file went missing — fall back to skipping
      // verification (the bridge only listens on localhost).
      const fs = require("fs") as typeof import("fs")
      const caData =
        isHttps &&
        this.config.caCertPath &&
        fs.existsSync(this.config.caCertPath)
          ? fs.readFileSync(this.config.caCertPath)
          : undefined

      const result = await new Promise<{
        ok: boolean
        status: number
      }>((resolve, reject) => {
        const client = isHttps ? https : http
        const req = client.request(
          {
            hostname: target.hostname,
            port,
            path: apiPath,
            method: "GET",
            headers,
            ...(isHttps
              ? caData
                ? { ca: caData, rejectUnauthorized: true }
                : { rejectUnauthorized: false }
              : {}),
          },
          (res) => {
            res.on("data", () => {})
            res.on("end", () => {
              const code = res.statusCode ?? 0
              resolve({
                ok: code >= 200 && code < 300,
                status: code,
              })
            })
          }
        )
        req.on("error", (err) => reject(err))
        req.setTimeout(8000, () => req.destroy(new Error("Request timed out")))
        req.end()
      })

      if (result.ok) {
        void vscode.window.showInformationMessage(
          `Endpoint reachable (HTTP ${result.status})`
        )
      } else {
        void vscode.window.showWarningMessage(
          `Endpoint responded with HTTP ${result.status}`
        )
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      void vscode.window.showErrorMessage(`Endpoint test failed: ${message}`)
    }
  }

  /**
   * Read bridge log file and send last N lines to webview.
   */
  private sendLogs(): void {
    const os = require("os") as typeof import("os")
    const path = require("path") as typeof import("path")
    const fs = require("fs") as typeof import("fs")
    const logFile = path.join(os.tmpdir(), "agent-vibes-bridge.log")
    const maxLines = 300
    const maxReadBytes = 256 * 1024

    // Strip ANSI escape sequences (colors, bold, cursor, etc.)
    const stripAnsi = (s: string): string =>
      s.replace(
        // eslint-disable-next-line no-control-regex
        /\x1B(?:[@-Z\-_]|\[[0-?]*[ -/]*[@-~])/g,
        ""
      )

    let lines: string[] = []
    let exists = false
    try {
      exists = fs.existsSync(logFile)
      if (exists) {
        const stat = fs.statSync(logFile)
        const bytesToRead = Math.min(stat.size, maxReadBytes)
        const buffer = Buffer.alloc(bytesToRead)
        const fd = fs.openSync(logFile, "r")
        try {
          fs.readSync(fd, buffer, 0, bytesToRead, stat.size - bytesToRead)
        } finally {
          fs.closeSync(fd)
        }
        const all = buffer.toString("utf-8").split("\n")
        if (stat.size > bytesToRead) {
          all.shift()
        }
        lines = all.slice(-maxLines).map(stripAnsi)
      }
    } catch {
      lines = ["(Could not read log file)"]
    }

    this.panel.webview.postMessage({
      type: "logsUpdate",
      data: lines,
      debugMode: this.config.debugMode,
      logFilePath: logFile,
      logFileExists: exists,
    })
  }

  /**
   * Fetch pool status from the bridge API and send to webview.
   * Provides per-account runtime state (ready/cooldown/disabled), request counts, etc.
   */
  private async sendPoolStatus(): Promise<void> {
    if (this.bridge.state !== "running") {
      this.panel.webview.postMessage({
        type: "poolStatusUpdate",
        data: null,
      })
      return
    }

    try {
      const https = require("https") as typeof import("https")
      const caCert = this.config.caCertPath
      const caData = fs.existsSync(caCert) ? fs.readFileSync(caCert) : undefined

      const data = await new Promise<string>((resolve, reject) => {
        const options: import("https").RequestOptions = {
          hostname: "localhost",
          port: this.config.port,
          path: "/pool/status",
          method: "GET",
          ca: caData,
          rejectUnauthorized: !!caData,
          timeout: 120_000,
        }
        const req = https.get(options, (res) => {
          let body = ""
          res.on("data", (chunk: Buffer) => {
            body += chunk.toString()
          })
          res.on("end", () => resolve(body))
        })
        req.on("error", reject)
        req.setTimeout(120_000, () => {
          req.destroy()
          reject(new Error("timeout"))
        })
      })

      const parsed = JSON.parse(data) as Record<string, unknown>
      this.panel.webview.postMessage({
        type: "poolStatusUpdate",
        data: parsed,
      })
    } catch (err) {
      logger.debug(
        `Pool status fetch failed: ${err instanceof Error ? err.message : String(err)}`
      )
      this.panel.webview.postMessage({
        type: "poolStatusUpdate",
        data: null,
      })
    }
  }

  private async sendGoogleQuotaStatus(force = false): Promise<void> {
    if (this.bridge.state !== "running") {
      this.panel.webview.postMessage({
        type: "googleQuotaUpdate",
        data: null,
      })
      return
    }

    try {
      const https = require("https") as typeof import("https")
      const caCert = this.config.caCertPath
      const caData = fs.existsSync(caCert) ? fs.readFileSync(caCert) : undefined
      const quotaPath = force ? "/quota/google?force=1" : "/quota/google"

      const data = await new Promise<string>((resolve, reject) => {
        const options: import("https").RequestOptions = {
          hostname: "localhost",
          port: this.config.port,
          path: quotaPath,
          method: "GET",
          ca: caData,
          rejectUnauthorized: !!caData,
          timeout: 15000,
        }
        const req = https.get(options, (res) => {
          let body = ""
          res.on("data", (chunk: Buffer) => {
            body += chunk.toString()
          })
          res.on("end", () => resolve(body))
        })
        req.on("error", reject)
        req.setTimeout(15000, () => {
          req.destroy()
          reject(new Error("timeout"))
        })
      })

      const parsed = JSON.parse(data) as Record<string, unknown>
      this.panel.webview.postMessage({
        type: "googleQuotaUpdate",
        data: parsed,
      })
    } catch (err) {
      logger.debug(
        `Google quota fetch failed: ${err instanceof Error ? err.message : String(err)}`
      )
      this.panel.webview.postMessage({
        type: "googleQuotaUpdate",
        data: null,
      })
    }
  }

  private async sendCodexQuotaStatus(force = false): Promise<void> {
    if (this.bridge.state !== "running") {
      this.panel.webview.postMessage({
        type: "codexQuotaUpdate",
        data: null,
      })
      return
    }

    try {
      const https = require("https") as typeof import("https")
      const caCert = this.config.caCertPath
      const caData = fs.existsSync(caCert) ? fs.readFileSync(caCert) : undefined

      const data = await new Promise<string>((resolve, reject) => {
        const quotaPath = force ? "/quota/codex?force=1" : "/quota/codex"
        const options: import("https").RequestOptions = {
          hostname: "localhost",
          port: this.config.port,
          path: quotaPath,
          method: "GET",
          ca: caData,
          rejectUnauthorized: !!caData,
          timeout: 120_000,
        }
        const req = https.get(options, (res) => {
          let body = ""
          res.on("data", (chunk: Buffer) => {
            body += chunk.toString()
          })
          res.on("end", () => resolve(body))
        })
        req.on("error", reject)
        req.setTimeout(120_000, () => {
          req.destroy()
          reject(new Error("timeout"))
        })
      })

      const parsed = JSON.parse(data) as Record<string, unknown>
      this.panel.webview.postMessage({
        type: "codexQuotaUpdate",
        data: parsed,
      })
    } catch (err) {
      logger.debug(
        `Codex quota fetch failed: ${err instanceof Error ? err.message : String(err)}`
      )
      this.panel.webview.postMessage({
        type: "codexQuotaUpdate",
        data: null,
      })
    }
  }

  private async sendKiroQuotaStatus(): Promise<void> {
    if (this.bridge.state !== "running") {
      this.panel.webview.postMessage({ type: "kiroQuotaUpdate", data: null })
      return
    }
    try {
      const data = await this.callBridgeApi<Record<string, unknown>>(
        "/quota/kiro",
        "GET"
      )
      this.panel.webview.postMessage({ type: "kiroQuotaUpdate", data })
    } catch (err) {
      logger.debug(
        `Kiro quota fetch failed: ${err instanceof Error ? err.message : String(err)}`
      )
      this.panel.webview.postMessage({ type: "kiroQuotaUpdate", data: null })
    }
  }

  private async sendUsageSummary(): Promise<void> {
    if (this.bridge.state !== "running") {
      this.panel.webview.postMessage({
        type: "usageSummaryUpdate",
        data: null,
      })
      return
    }

    try {
      const https = require("https") as typeof import("https")
      const caCert = this.config.caCertPath
      const caData = fs.existsSync(caCert) ? fs.readFileSync(caCert) : undefined

      const data = await new Promise<string>((resolve, reject) => {
        const options: import("https").RequestOptions = {
          hostname: "localhost",
          port: this.config.port,
          path: "/usage/summary",
          method: "GET",
          ca: caData,
          rejectUnauthorized: !!caData,
          timeout: 5000,
        }
        const req = https.get(options, (res) => {
          let body = ""
          res.on("data", (chunk: Buffer) => {
            body += chunk.toString()
          })
          res.on("end", () => resolve(body))
        })
        req.on("error", reject)
        req.setTimeout(5000, () => {
          req.destroy()
          reject(new Error("timeout"))
        })
      })

      const parsed = JSON.parse(data) as Record<string, unknown>
      this.panel.webview.postMessage({
        type: "usageSummaryUpdate",
        data: parsed,
      })
    } catch (err) {
      logger.debug(
        `Usage summary fetch failed: ${err instanceof Error ? err.message : String(err)}`
      )
      this.panel.webview.postMessage({
        type: "usageSummaryUpdate",
        data: null,
      })
    }
  }

  private async sendDailyUsage(): Promise<void> {
    if (this.bridge.state !== "running") {
      this.panel.webview.postMessage({
        type: "dailyUsageUpdate",
        data: null,
      })
      return
    }

    try {
      const https = require("https") as typeof import("https")
      const caCert = this.config.caCertPath
      const caData = fs.existsSync(caCert) ? fs.readFileSync(caCert) : undefined

      const data = await new Promise<string>((resolve, reject) => {
        const options: import("https").RequestOptions = {
          hostname: "localhost",
          port: this.config.port,
          path: "/usage/daily",
          method: "GET",
          ca: caData,
          rejectUnauthorized: !!caData,
          timeout: 5000,
        }
        const req = https.get(options, (res) => {
          let body = ""
          res.on("data", (chunk: Buffer) => {
            body += chunk.toString()
          })
          res.on("end", () => resolve(body))
        })
        req.on("error", reject)
        req.setTimeout(5000, () => {
          req.destroy()
          reject(new Error("timeout"))
        })
      })

      const parsed = JSON.parse(data) as Record<string, unknown>
      this.panel.webview.postMessage({
        type: "dailyUsageUpdate",
        data: parsed,
      })
    } catch (err) {
      logger.debug(
        `Daily usage fetch failed: ${err instanceof Error ? err.message : String(err)}`
      )
      this.panel.webview.postMessage({
        type: "dailyUsageUpdate",
        data: null,
      })
    }
  }

  /**
   * Persist a setting change from the webview to VS Code configuration.
   * Only whitelisted keys are accepted to prevent arbitrary config writes.
   */
  private async handleUpdateSetting(
    key: string,
    value: unknown
  ): Promise<void> {
    const allowedBooleans = new Set([
      "debugMode",
      "autoStart",
      "thinkingBudgetAuto",
      "antigravitySystemPrompt",
      "antigravityOfficialTools",
      "autoCheckUpdates",
    ])
    const allowedNumbers = new Set([
      "port",
      "healthCheckInterval",
      "updateCheckIntervalHours",
    ])
    const allowedStrings = new Set([
      "language",
      "responseLanguage",
      "trafficMode",
      "proxyApiKey",
      "dataDir",
      "antigravityAccountsPath",
      "codexAccountsPath",
      "openaiCompatAccountsPath",
      "claudeApiAccountsPath",
      "kiroAccountsPath",
    ])
    const config = vscode.workspace.getConfiguration("agentVibes")

    if (allowedBooleans.has(key)) {
      await config.update(
        key,
        Boolean(value),
        vscode.ConfigurationTarget.Global
      )

      if (key === "debugMode") {
        const action = await vscode.window.showInformationMessage(
          tFmt("dash.debugModeChanged", {
            state: value
              ? t("dash.debugMode.enabled")
              : t("dash.debugMode.disabled"),
          }),
          t("dash.action.restart"),
          t("dash.action.later")
        )
        if (action === t("dash.action.restart")) {
          await this.bridge.restart()
        }
      }

      this.sendAllData()
    } else if (allowedNumbers.has(key)) {
      const num = Number(value)
      if (!isNaN(num)) {
        await config.update(key, num, vscode.ConfigurationTarget.Global)
        this.sendAllData()
      }
    } else if (allowedStrings.has(key)) {
      const str = String(value ?? "").trim()
      await config.update(
        key,
        str || undefined,
        vscode.ConfigurationTarget.Global
      )

      if (
        key === "dataDir" ||
        key === "antigravityAccountsPath" ||
        key === "codexAccountsPath" ||
        key === "openaiCompatAccountsPath" ||
        key === "claudeApiAccountsPath" ||
        key === "kiroAccountsPath"
      ) {
        this.config.ensureDirectories()
        this.watchAccountFiles()
      }

      if (key === "proxyApiKey") {
        const action = await vscode.window.showInformationMessage(
          str
            ? tFmt("dash.settingUpdated", { key: "PROXY_API_KEY" })
            : tFmt("dash.settingReset", { key: "PROXY_API_KEY" }),
          t("dash.action.restart"),
          t("dash.action.later")
        )
        if (action === t("dash.action.restart")) {
          await this.bridge.restart()
        }
      } else if (key === "trafficMode") {
        vscode.window.showInformationMessage(t("dash.trafficModeChanged"))
      } else if (key !== "language") {
        vscode.window.showInformationMessage(
          str
            ? tFmt("dash.settingUpdated", { key })
            : tFmt("dash.settingReset", { key })
        )
      }
      this.sendAllData()
    }
  }

  /**
   * Handle batch token paste (Antigravity / Codex).
   * Supports: single token, JSON array, or multiple lines.
   */
  private handleAddByToken(channel: string, raw: string): void {
    const filePath = this.getChannelPath(channel)
    if (!filePath) return

    let tokenEntries: Array<{
      refreshToken: string
    }> = []
    const input = raw.trim()

    // Try JSON array: [{"refresh_token": "..."}, ...]
    try {
      if (input.startsWith("[") && input.endsWith("]")) {
        const parsed = JSON.parse(input) as Record<string, unknown>
        if (Array.isArray(parsed)) {
          tokenEntries = parsed
            .map((item: Record<string, unknown>) => ({
              refreshToken: String(
                item.refresh_token || item.refreshToken || ""
              ).trim(),
            }))
            .filter((item) => item.refreshToken.length > 5)
        }
      }
    } catch {
      // not JSON
    }

    // If no JSON matches, extract tokens by regex
    if (tokenEntries.length === 0) {
      // Google refresh tokens: 1//...
      // OpenAI refresh tokens: rt_...
      const regex = /(?:1\/\/[a-zA-Z0-9_-]+|rt_[a-zA-Z0-9_.+-]+)/g
      const matches = input.match(regex)
      if (matches) {
        tokenEntries = matches.map((refreshToken) => ({
          refreshToken,
        }))
      }
    }

    // Deduplicate
    tokenEntries = Array.from(
      new Map(
        tokenEntries.map((item) => [
          item.refreshToken,
          {
            refreshToken: item.refreshToken,
          },
        ])
      ).values()
    )

    if (tokenEntries.length === 0) {
      vscode.window.showWarningMessage(t("dash.token.invalid"))
      return
    }

    // Add each token as an account
    let added = 0
    for (const entry of tokenEntries) {
      const account: Record<string, string> = {
        refreshToken: entry.refreshToken,
      }
      this.config.addAccount(filePath, account)
      added++
    }

    vscode.window.showInformationMessage(
      tFmt("dash.token.added", { count: added, channel })
    )
    this.sendAllData()
  }

  /**
   * Send all dashboard data to the webview.
   */
  private sendAllData(): void {
    if (!this.panel.visible) {
      return
    }

    if (this.allDataRefreshTimer) {
      return
    }

    this.allDataRefreshTimer = setTimeout(() => {
      this.allDataRefreshTimer = null
      if (!this.panel.visible) {
        return
      }
      this.sendAllDataNow()
    }, 75)
  }

  private sendAllDataNow(): void {
    const locale = readDashboardLocale()
    const uiPack = getUiPack(locale)
    const st = getSettingsCopy(locale)

    const resetPatchState = this.cursorPatchManager.getResetState()
    const resetHintLocalized = translatePatchResetHint(
      locale,
      resetPatchState.hint
    )
    const cursorBuildInfo = getCursorProductMetadata()
    const forwardingActive = this.network.isForwardingActive()
    const cursorBuildRaw = cursorBuildInfo
      ? [
          cursorBuildInfo.version,
          cursorBuildInfo.commit ? cursorBuildInfo.commit.slice(0, 12) : null,
          cursorBuildInfo.date
            ? new Date(cursorBuildInfo.date).toISOString().slice(0, 10)
            : null,
        ]
          .filter((part): part is string => Boolean(part))
          .join(" • ")
      : "Unknown"
    const cursorBuildValue = translateCursorBuildUnknown(locale, cursorBuildRaw)
    const cursorChecksumsStatus = this.cursorChecksums.getStatus()
    const checksumStatusValueRaw = !cursorChecksumsStatus.productExists
      ? "Not found"
      : cursorChecksumsStatus.differsFromBaseline === true
        ? "Updated"
        : cursorChecksumsStatus.allMatched
          ? "Matched"
          : `Mismatch ${cursorChecksumsStatus.mismatchCount}`
    const checksumStatusValue =
      locale === "zh"
        ? checksumStatusValueRaw === "Not found"
          ? "未找到"
          : checksumStatusValueRaw === "Updated"
            ? "已更新"
            : checksumStatusValueRaw === "Matched"
              ? "已匹配"
              : checksumStatusValueRaw.startsWith("Mismatch ")
                ? `不匹配 ${checksumStatusValueRaw.slice("Mismatch ".length)}`
                : checksumStatusValueRaw
        : checksumStatusValueRaw
    const checksumStatusDescRaw = !cursorChecksumsStatus.productExists
      ? "Cursor product.json was not found in a supported install location."
      : cursorChecksumsStatus.differsFromBaseline === true
        ? "Core file checksums were updated from the original product.json backup."
        : cursorChecksumsStatus.allMatched
          ? "Core file checksums already match product.json."
          : `${cursorChecksumsStatus.mismatchCount} core file checksum(s) differ from product.json. This usually only needs manual repair after out-of-band core file changes.`
    const checksumStatusDesc = translateChecksumStatusDesc(
      locale,
      checksumStatusDescRaw
    )
    const canApplyChecksums =
      cursorChecksumsStatus.productExists &&
      cursorChecksumsStatus.hasChecksums &&
      !cursorChecksumsStatus.allMatched
    const idlePatchStatus =
      this.cursorPatchService.getIdleExtensionHostKillerStatus()
    const agentInputDockStatus =
      this.cursorPatchService.getAgentInputDockPatchStatus()
    const workspaceControlStatus =
      this.cursorPatchService.getWorkspaceControlPatchStatus()
    const trafficCaptureStatus =
      this.cursorPatchService.getTrafficCapturePatchStatus()
    const bridgeEndpointPatchStatus =
      this.cursorPatchService.getBridgeEndpointPatchStatus(this.config.port)
    const bridgeEndpointLifecycle =
      this.cursorPatchManager.getBridgeEndpointLifecycleState(
        bridgeEndpointPatchStatus
      )
    const bridgeEndpointUpdateStale =
      bridgeEndpointLifecycle.state === "stale_after_cursor_update"
    const bridgeEndpointUpdateUnsupported =
      bridgeEndpointLifecycle.state === "unsupported_cursor_update"
    const bridgeEndpointCoverage = bridgeEndpointPatchStatus.coverage
    const bridgeEndpointCoverageHint =
      locale === "zh"
        ? `覆盖详情：本地端点 ${bridgeEndpointCoverage.matchingLocalEndpoints}/${bridgeEndpointCoverage.localEndpoints}，运行凭据 ${bridgeEndpointCoverage.credentialsGuard ? "已覆盖" : "未覆盖"}，持久凭据 ${bridgeEndpointCoverage.persistentGuard ? "已覆盖" : "未覆盖"}，待接入账户/模型端点 ${bridgeEndpointCoverage.apiTargets}，待接入 Agent 聊天端点 ${bridgeEndpointCoverage.agentTargets}。`
        : `Coverage: local endpoints ${bridgeEndpointCoverage.matchingLocalEndpoints}/${bridgeEndpointCoverage.localEndpoints}; runtime credentials ${bridgeEndpointCoverage.credentialsGuard ? "covered" : "not covered"}; saved credentials ${bridgeEndpointCoverage.persistentGuard ? "covered" : "not covered"}; pending account/model endpoints ${bridgeEndpointCoverage.apiTargets}; pending agent chat endpoints ${bridgeEndpointCoverage.agentTargets}.`
    const bridgeEndpointPatchBaseHint = !bridgeEndpointPatchStatus.fileExists
      ? locale === "zh"
        ? "未找到 Cursor workbench 文件。"
        : "Cursor workbench file was not found."
      : bridgeEndpointPatchStatus.applied
        ? locale === "zh"
          ? `已应用：Cursor 已直连 ${bridgeEndpointPatchStatus.endpointUrl}。关闭可还原该补丁；全部还原请用 Reset All。`
          : `Applied: Cursor connects directly to ${bridgeEndpointPatchStatus.endpointUrl}. Turn off to restore this patch; use Reset All to restore everything.`
        : bridgeEndpointUpdateStale
          ? locale === "zh"
            ? `检测到 Cursor 已从 ${bridgeEndpointLifecycle.lastInstallVersion || "旧版本"} 更新到 ${bridgeEndpointLifecycle.currentInstallVersion || "当前版本"}，直连补丁需要重新应用。`
            : `Cursor changed from ${bridgeEndpointLifecycle.lastInstallVersion || "an earlier build"} to ${bridgeEndpointLifecycle.currentInstallVersion || "the current build"}; re-apply the direct connection patch.`
          : bridgeEndpointUpdateUnsupported
            ? locale === "zh"
              ? `检测到 Cursor 已更新，但当前构建未匹配到安全的直连补丁位置。请等待兼容更新，或临时使用其它接入方式。`
              : `Cursor was updated, but this build does not expose a safe direct patch target. Wait for compatibility support or temporarily use another connection mode.`
            : bridgeEndpointPatchStatus.requiresPortUpdate
              ? locale === "zh"
                ? `当前补丁使用 ${bridgeEndpointPatchStatus.currentUrl || "旧地址"}，点击应用更新到 ${bridgeEndpointPatchStatus.endpointUrl}。`
                : `Current patch uses ${bridgeEndpointPatchStatus.currentUrl || "an older endpoint"}; apply to update it to ${bridgeEndpointPatchStatus.endpointUrl}.`
              : bridgeEndpointPatchStatus.canApply
                ? locale === "zh"
                  ? `将 Cursor 请求写入 ${bridgeEndpointPatchStatus.endpointUrl}，不再需要 hosts 或本机端口转发。`
                  : `Routes Cursor requests to ${bridgeEndpointPatchStatus.endpointUrl} without hosts or local port forwarding.`
                : locale === "zh"
                  ? "当前 Cursor 构建未匹配到可应用的接入地址。"
                  : "No matching endpoint location was found in this Cursor build."
    const bridgeEndpointPatchHint =
      bridgeEndpointPatchStatus.fileExists &&
      bridgeEndpointPatchStatus.coverage.workbenchFiles > 0
        ? `${bridgeEndpointPatchBaseHint} ${bridgeEndpointCoverageHint}`
        : bridgeEndpointPatchBaseHint
    const canApplyBridgeEndpointPatch =
      bridgeEndpointPatchStatus.fileExists &&
      (bridgeEndpointLifecycle.canReapply ||
        (bridgeEndpointPatchStatus.canApply &&
          !bridgeEndpointPatchStatus.applied))
    const idleDesired = this.config.idleExtensionHostKillerEnabled
    const idlePatchHint = !idlePatchStatus.fileExists
      ? locale === "zh"
        ? "未找到 Cursor workbench 文件。"
        : "Cursor workbench file was not found."
      : idlePatchStatus.applied
        ? idleDesired
          ? locale === "zh"
            ? "已应用。关闭可还原该补丁；全部还原请用 Reset All。"
            : "Applied. Turn off to restore this patch; use Reset All to restore everything."
          : locale === "zh"
            ? "文件仍带补丁，但设置已关闭；将在同步后卸载。"
            : "Files still have the patch while the setting is off; it will be removed on sync."
        : idlePatchStatus.canApply
          ? idleDesired
            ? locale === "zh"
              ? "设置已开启但尚未应用；将自动应用或可手动开启。"
              : "Setting is on but not applied yet; it will apply automatically or you can enable it."
            : locale === "zh"
              ? "当前已关闭。开启后可阻止 Cursor 在空闲时停止扩展宿主。"
              : "Currently disabled. Enable to prevent Cursor from stopping extension hosts while idle."
          : locale === "zh"
            ? "当前 Cursor 构建未匹配到可应用的补丁位置。"
            : "No matching patch location was found in this Cursor build."
    const idleKillerToggleDisabled =
      !idlePatchStatus.fileExists ||
      (idlePatchStatus.applied
        ? !idlePatchStatus.managedBaseline
        : !idlePatchStatus.canApply)
    const agentInputDockHint = !agentInputDockStatus.fileExists
      ? locale === "zh"
        ? "未找到 Cursor workbench 文件。"
        : "Cursor workbench file was not found."
      : agentInputDockStatus.applied
        ? locale === "zh"
          ? `已覆盖 ${agentInputDockStatus.workbenchFiles} 个 Cursor 工作台入口；仅在选中底部 Agent 视图时临时停靠当前输入，切换到终端等其他视图或隐藏面板后原位恢复；不会改动右侧 Chat 或编辑模式。`
          : `Active in ${agentInputDockStatus.workbenchFiles} Cursor workbench file(s); the active input docks only while the bottom Agent view is selected, then returns to its original Chat or editor surface when another panel view is selected or the panel hides.`
        : agentInputDockStatus.partial
          ? locale === "zh"
            ? `检测到旧版或不完整的 Agent 输入停靠（${agentInputDockStatus.legacyFiles} 个旧入口）；重新开启可安全迁移到当前版本。`
            : `An older or incomplete Agent input dock is present (${agentInputDockStatus.legacyFiles} legacy file(s)); enable it again to migrate safely.`
          : agentInputDockStatus.canApply
            ? this.config.agentInputDockEnabled
              ? locale === "zh"
                ? "默认开启；仅在选中底部 Agent 视图时临时停靠当前输入，切换到终端等其他视图或隐藏面板后原位恢复，不改动右侧 Chat 或编辑模式。"
                : "Enabled by default. The active input docks only while the bottom Agent view is selected and returns to its original Chat or editor surface when another panel view is selected or the panel hides."
              : locale === "zh"
                ? "当前已关闭；开启后需完整重启 Cursor。"
                : "Currently disabled. Fully restart Cursor after enabling."
            : locale === "zh"
              ? "当前 Cursor 工作台无法安全应用此功能。"
              : "This Cursor workbench cannot apply the feature safely."
    const agentInputDockToggleDisabled =
      !agentInputDockStatus.fileExists || !agentInputDockStatus.canApply
    const workspaceControlHint = !workspaceControlStatus.fileExists
      ? locale === "zh"
        ? "未找到 Cursor workbench 文件。"
        : "Cursor workbench file was not found."
      : workspaceControlStatus.applied
        ? locale === "zh"
          ? `已覆盖 ${workspaceControlStatus.workbenchFiles} 个 Cursor 工作台入口；每个 Agent 对话都可从输入区选择工作区目录，并切换当前项目的 Git 分支。`
          : `Active in ${workspaceControlStatus.workbenchFiles} Cursor workbench file(s); each Agent chat can choose its workspace folder and switch the project's Git branch from the input.`
        : workspaceControlStatus.partial
          ? locale === "zh"
            ? "检测到旧版或不完整的工作区与 Git 分支控制；重新开启可安全修复。"
            : "An older or incomplete workspace and Git branch control is present; enable it again to repair."
          : workspaceControlStatus.canApply
            ? this.config.workspaceControlEnabled
              ? locale === "zh"
                ? "默认开启；每个 Agent 对话都可从输入区选择工作区目录，并切换当前项目的 Git 分支。"
                : "Enabled by default. Each Agent chat can choose its workspace folder and switch the project's Git branch from the input."
              : locale === "zh"
                ? "当前已关闭；开启后需完整重启 Cursor。"
                : "Currently disabled. Fully restart Cursor after enabling."
            : locale === "zh"
              ? "当前 Cursor 工作台无法安全应用此功能。"
              : "This Cursor workbench cannot apply the feature safely."
    const workspaceControlToggleDisabled =
      !workspaceControlStatus.fileExists || !workspaceControlStatus.canApply
    const trafficCaptureMatchedRules =
      trafficCaptureStatus.appliedRules + trafficCaptureStatus.availableRules
    const trafficCaptureHint = !trafficCaptureStatus.fileExists
      ? locale === "zh"
        ? "未找到 Cursor workbench 文件。"
        : "Cursor workbench file was not found."
      : trafficCaptureStatus.applied
        ? locale === "zh"
          ? `已启用 ${trafficCaptureStatus.appliedRules}/${trafficCaptureStatus.totalRules} 个抓包点。请求和响应正文会写入 Cursor 日志，可能包含敏感数据，仅建议在调试期间使用。`
          : `${trafficCaptureStatus.appliedRules}/${trafficCaptureStatus.totalRules} capture hooks are active. Request and response bodies are written to Cursor logs and may contain sensitive data; use only while debugging.`
        : trafficCaptureStatus.partial
          ? locale === "zh"
            ? `检测到 ${trafficCaptureStatus.appliedRules}/${trafficCaptureStatus.totalRules} 个抓包点已启用。再次应用可补齐当前构建支持的抓包点。`
            : `${trafficCaptureStatus.appliedRules}/${trafficCaptureStatus.totalRules} capture hooks are active. Apply again to repair the supported hooks for this build.`
          : trafficCaptureStatus.canApply
            ? locale === "zh"
              ? `默认关闭。当前构建支持 ${trafficCaptureMatchedRules}/${trafficCaptureStatus.totalRules} 个抓包点；启用后需完整重启 Cursor。`
              : `Disabled by default. This build supports ${trafficCaptureMatchedRules}/${trafficCaptureStatus.totalRules} capture hooks; fully restart Cursor after enabling.`
            : locale === "zh"
              ? `当前 Cursor 构建仅识别 ${trafficCaptureMatchedRules}/${trafficCaptureStatus.totalRules} 个安全抓包点，因此不会应用。`
              : `This Cursor build exposes only ${trafficCaptureMatchedRules}/${trafficCaptureStatus.totalRules} safe capture hooks, so no changes will be applied.`
    const trafficCaptureToggleDisabled = trafficCaptureStatus.applied
      ? !trafficCaptureStatus.managedBaseline
      : !trafficCaptureStatus.fileExists || !trafficCaptureStatus.canApply
    const channelAccountsData = {
      codex: this.getChannelData("codex"),
      "openai-compat": this.getChannelData("openai-compat"),
      "claude-api": this.getChannelData("claude-api"),
      antigravity: this.getChannelData("antigravity"),
      kiro: this.getChannelData("kiro"),
    }
    const accountsData = {
      ...channelAccountsData,
    }

    const totalAccounts = Object.values(channelAccountsData).reduce(
      (sum, channel) => sum + channel.accounts.length,
      0
    )

    const envProxyApiKey = process.env.PROXY_API_KEY?.trim() || ""
    const envFileProxyApiKey = this.resolveProxyApiKeyFromEnvFiles()
    const effectiveProxyApiKey =
      this.config.proxyApiKey || envProxyApiKey || envFileProxyApiKey

    const statusData = {
      locale,
      uiPack,
      bridge: this.bridge.state === "running" ? "Running" : this.bridge.state,
      port: this.config.port,
      forwarding: forwardingActive,
      hasCertificates: this.config.hasCertificates(),
      totalAccounts,
      defaultProxyUrl: this.getDefaultProxyUrl(),
      proxyApiKey: {
        source: this.config.proxyApiKey
          ? "settings"
          : envProxyApiKey || envFileProxyApiKey
            ? "env"
            : "none",
        value: effectiveProxyApiKey,
        configured: Boolean(this.config.proxyApiKey),
        envConfigured: Boolean(envProxyApiKey || envFileProxyApiKey),
      },
      cursorBridgePatch: {
        applied: bridgeEndpointPatchStatus.applied,
        canApply: bridgeEndpointPatchStatus.canApply,
        requiresPortUpdate: bridgeEndpointPatchStatus.requiresPortUpdate,
        endpointUrl: bridgeEndpointPatchStatus.endpointUrl,
        coverage: bridgeEndpointPatchStatus.coverage,
        lifecycle: bridgeEndpointLifecycle,
      },
      setup: this.getOverviewPayload(channelAccountsData, locale),
      versions: this.versionInfo,
    }

    // Status
    this.panel.webview.postMessage({
      type: "statusUpdate",
      data: statusData,
    })

    // Accounts
    this.panel.webview.postMessage({
      type: "accountsUpdate",
      data: accountsData,
    })

    const agentCfg = vscode.workspace.getConfiguration("agentVibes")
    const languageValue =
      agentCfg.get<string>("language") === "zh" ? "zh" : "en"

    // Settings — only configurable items, grouped by module
    this.panel.webview.postMessage({
      type: "settingsUpdate",
      data: {
        groups: [
          {
            id: "general",
            label: st.groups.general.label,
            desc: st.groups.general.desc,
            items: [
              {
                label: st.groups.general.items.language.label,
                desc: st.groups.general.items.language.desc,
                type: "select",
                key: "language",
                value: languageValue,
                options: [
                  { value: "en", label: st.general.langEn },
                  { value: "zh", label: st.general.langZh },
                ],
              },
              {
                label: st.groups.general.items.responseLanguage.label,
                desc: st.groups.general.items.responseLanguage.desc,
                type: "path",
                key: "responseLanguage",
                value: agentCfg.get<string>("responseLanguage") || "",
                placeholder: "中文 / English / 日本語",
              },
              {
                label: st.groups.general.items.autoCheckUpdates.label,
                desc: st.groups.general.items.autoCheckUpdates.desc,
                type: "toggle",
                key: "autoCheckUpdates",
                value: agentCfg.get<boolean>("autoCheckUpdates") ?? true,
              },
              {
                label: st.groups.general.items.updateCheckIntervalHours.label,
                desc: st.groups.general.items.updateCheckIntervalHours.desc,
                type: "number",
                key: "updateCheckIntervalHours",
                value: agentCfg.get<number>("updateCheckIntervalHours") ?? 12,
              },
            ],
          },
          {
            id: "bridge",
            label: st.groups.bridge.label,
            desc: st.groups.bridge.desc,
            items: [
              {
                label: st.groups.bridge.items.autoStart.label,
                desc: st.groups.bridge.items.autoStart.desc,
                type: "toggle",
                key: "autoStart",
                value: this.config.autoStart,
              },
              {
                label: st.groups.bridge.items.port.label,
                desc: st.groups.bridge.items.port.desc,
                type: "number",
                key: "port",
                value: this.config.port,
              },
              {
                label: st.groups.bridge.items.trafficMode.label,
                desc: st.groups.bridge.items.trafficMode.desc,
                type: "select",
                key: "trafficMode",
                value: this.config.trafficMode,
                options:
                  locale === "zh"
                    ? [
                        { value: "cursorPatch", label: "Cursor 直连补丁" },
                        { value: "systemForwarding", label: "Legacy 转发" },
                        { value: "manual", label: "手动管理" },
                      ]
                    : [
                        { value: "cursorPatch", label: "Cursor Direct Patch" },
                        {
                          value: "systemForwarding",
                          label: "Legacy Forwarding",
                        },
                        { value: "manual", label: "Manual" },
                      ],
              },
              {
                label: st.groups.bridge.items.healthCheckInterval.label,
                desc: st.groups.bridge.items.healthCheckInterval.desc,
                type: "number",
                key: "healthCheckInterval",
                value: this.config.healthCheckInterval,
              },
            ],
          },
          {
            id: "antigravity",
            label: st.groups.antigravity.label,
            desc: st.groups.antigravity.desc,
            items: [
              {
                label:
                  st.groups.antigravity.items.antigravitySystemPrompt.label,
                desc: st.groups.antigravity.items.antigravitySystemPrompt.desc,
                type: "toggle",
                key: "antigravitySystemPrompt",
                value: this.config.antigravitySystemPrompt,
              },
              {
                label: st.groups.antigravity.items.thinkingBudgetAuto.label,
                desc: st.groups.antigravity.items.thinkingBudgetAuto.desc,
                type: "toggle",
                key: "thinkingBudgetAuto",
                value: this.config.thinkingBudgetAuto,
              },
              {
                label:
                  st.groups.antigravity.items.antigravityOfficialTools.label,
                desc: st.groups.antigravity.items.antigravityOfficialTools.desc,
                type: "toggle",
                key: "antigravityOfficialTools",
                value: this.config.antigravityOfficialTools,
              },
            ],
          },
          {
            id: "storage",
            label: st.groups.storage.label,
            desc: st.groups.storage.desc,
            items: [
              {
                label: st.groups.storage.items.dataDir.label,
                desc: st.groups.storage.items.dataDir.desc,
                type: "path",
                key: "dataDir",
                value: agentCfg.get<string>("dataDir") || "",
                placeholder: this.config.dataDir,
              },
              {
                label: st.groups.storage.items.antigravityAccountsPath.label,
                desc: st.groups.storage.items.antigravityAccountsPath.desc,
                type: "path",
                key: "antigravityAccountsPath",
                value: agentCfg.get<string>("antigravityAccountsPath") || "",
                placeholder: this.config.antigravityAccountsPath,
              },
              {
                label: st.groups.storage.items.codexAccountsPath.label,
                desc: st.groups.storage.items.codexAccountsPath.desc,
                type: "path",
                key: "codexAccountsPath",
                value: agentCfg.get<string>("codexAccountsPath") || "",
                placeholder: this.config.codexAccountsPath,
              },
              {
                label: st.groups.storage.items.openaiCompatAccountsPath.label,
                desc: st.groups.storage.items.openaiCompatAccountsPath.desc,
                type: "path",
                key: "openaiCompatAccountsPath",
                value: agentCfg.get<string>("openaiCompatAccountsPath") || "",
                placeholder: this.config.openaiCompatAccountsPath,
              },
              {
                label: st.groups.storage.items.claudeApiAccountsPath.label,
                desc: st.groups.storage.items.claudeApiAccountsPath.desc,
                type: "path",
                key: "claudeApiAccountsPath",
                value: agentCfg.get<string>("claudeApiAccountsPath") || "",
                placeholder: this.config.claudeApiAccountsPath,
              },
              {
                label: st.groups.storage.items.kiroAccountsPath.label,
                desc: st.groups.storage.items.kiroAccountsPath.desc,
                type: "path",
                key: "kiroAccountsPath",
                value: agentCfg.get<string>("kiroAccountsPath") || "",
                placeholder: this.config.kiroAccountsPath,
              },
              {
                label: st.groups.storage.items.sessionData.label,
                desc: st.groups.storage.items.sessionData.desc,
                type: "actions",
                actions: [
                  {
                    label: st.groups.storage.items.sessionData.label,
                    command: CMD.CLEAR_CACHE,
                    tone: "secondary",
                  },
                ],
              },
            ],
          },
          {
            id: "patch",
            label: st.groups.patch.label,
            desc: st.groups.patch.desc,
            items: [
              {
                label: st.groups.patch.items.cursorAppRoot.label,
                desc: st.groups.patch.items.cursorAppRoot.desc,
                value: translateNotFound(
                  locale,
                  cursorChecksumsStatus.appRootPath || "Not found"
                ),
              },
              {
                label: st.groups.patch.items.cursorBuild.label,
                desc: st.groups.patch.items.cursorBuild.desc,
                value: cursorBuildValue,
              },
              {
                label: st.groups.patch.items.bridgeEndpoint.label,
                desc: st.groups.patch.items.bridgeEndpoint.desc,
                type: "commandToggle",
                value: bridgeEndpointPatchStatus.applied,
                hint: bridgeEndpointPatchHint,
                onCommand: CMD.APPLY_CURSOR_BRIDGE_ENDPOINT_PATCH,
                offCommand: CMD.DISABLE_CURSOR_BRIDGE_ENDPOINT_PATCH,
                disabled:
                  !bridgeEndpointPatchStatus.fileExists ||
                  (bridgeEndpointPatchStatus.applied
                    ? !bridgeEndpointPatchStatus.managedBaseline &&
                      !bridgeEndpointPatchStatus.requiresPortUpdate
                    : !canApplyBridgeEndpointPatch),
              },
              {
                label: st.groups.patch.items.idleKiller.label,
                desc: st.groups.patch.items.idleKiller.desc,
                type: "commandToggle",
                value: idlePatchStatus.applied,
                hint: idlePatchHint,
                onCommand: CMD.APPLY_CURSOR_IDLE_KILLER_PATCH,
                offCommand: CMD.DISABLE_CURSOR_IDLE_KILLER_PATCH,
                disabled: idleKillerToggleDisabled,
              },
              {
                label: st.groups.patch.items.agentInputDock.label,
                desc: st.groups.patch.items.agentInputDock.desc,
                type: "commandToggle",
                value: agentInputDockStatus.applied,
                hint: agentInputDockHint,
                onCommand: CMD.ENABLE_AGENT_INPUT_DOCK_PATCH,
                offCommand: CMD.DISABLE_AGENT_INPUT_DOCK_PATCH,
                disabled: agentInputDockToggleDisabled,
              },
              {
                label: st.groups.patch.items.workspaceControl.label,
                desc: st.groups.patch.items.workspaceControl.desc,
                type: "commandToggle",
                value: workspaceControlStatus.applied,
                hint: workspaceControlHint,
                onCommand: CMD.ENABLE_WORKSPACE_CONTROL_PATCH,
                offCommand: CMD.DISABLE_WORKSPACE_CONTROL_PATCH,
                disabled: workspaceControlToggleDisabled,
              },
              {
                label: st.groups.patch.items.trafficCapture.label,
                desc: st.groups.patch.items.trafficCapture.desc,
                type: "commandToggle",
                value: trafficCaptureStatus.applied,
                hint: trafficCaptureHint,
                onCommand: CMD.APPLY_CURSOR_TRAFFIC_CAPTURE_PATCH,
                offCommand: CMD.DISABLE_CURSOR_TRAFFIC_CAPTURE_PATCH,
                disabled: trafficCaptureToggleDisabled,
              },

              {
                label: st.groups.patch.items.fixChecksums.label,
                desc: st.groups.patch.items.fixChecksums.desc,
                type: "actions",
                value: checksumStatusValue,
                hint: checksumStatusDesc,
                actions: [
                  {
                    label: st.patch.fixChecksumsLabel,
                    command: CMD.APPLY_CURSOR_CHECKSUMS,
                    tone: "secondary",
                    disabled: !canApplyChecksums,
                  },
                ],
              },
              {
                label: st.groups.patch.items.resetPatches.label,
                desc: st.groups.patch.items.resetPatches.desc,
                type: "actions",
                hint: resetHintLocalized,
                actions: [
                  {
                    label: st.patch.resetAll,
                    command: CMD.RESET_CURSOR_PATCHES,
                    tone: "secondary",
                    disabled: !resetPatchState.canReset,
                  },
                ],
              },
            ],
          },
        ],
      },
    })

    void this.sendUsageSummary()
  }

  private getOverviewPayload(
    accountsData: Record<AccountChannel, DashboardAccountChannelData>,
    locale: DashboardLocale
  ): DashboardOverviewPayload {
    const o = getOverviewMessages(locale)
    const hasCertificates = this.config.hasCertificates()
    const bridgeRunning = this.bridge.state === "running"
    const totalAccounts = Object.values(accountsData).reduce(
      (sum, channel) => sum + channel.accounts.length,
      0
    )

    // Cursor IDE connection is intentionally excluded from the setup steps:
    // the bridge can run purely as a relay for Claude Code CLI / API clients.
    // Cursor's direct-connection patch is controlled from the API tab.
    const steps: DashboardOverviewStep[] = [
      {
        id: "certs",
        label: o.certsLabel,
        description: hasCertificates ? o.certsDone : o.certsTodo,
        status: hasCertificates ? "done" : "action",
        actionLabel: hasCertificates ? undefined : o.certsAction,
        command: hasCertificates ? undefined : CMD.GENERATE_CERT,
      },
      {
        id: "accounts",
        label: o.accountsLabel,
        description:
          totalAccounts > 0
            ? formatUi(o.accountsCount, { n: totalAccounts })
            : o.accountsTodo,
        status: totalAccounts > 0 ? "done" : "action",
        actionLabel: undefined,
      },
      {
        id: "bridge",
        label: o.bridgeLabel,
        description: bridgeRunning
          ? formatUi(o.bridgeRunning, { port: this.config.port })
          : o.bridgeTodo,
        status: bridgeRunning
          ? "done"
          : totalAccounts > 0 && hasCertificates
            ? "action"
            : "pending",
        actionLabel:
          bridgeRunning || !hasCertificates || totalAccounts === 0
            ? undefined
            : o.bridgeAction,
        command:
          bridgeRunning || !hasCertificates || totalAccounts === 0
            ? undefined
            : CMD.START_SERVER,
      },
    ]

    const completedSteps = steps.filter((step) => step.status === "done").length
    const nextAction = steps.find((step) => step.status === "action")

    let overallState: DashboardOverviewPayload["overallState"] = "setup"
    let headline = o.setupHeadline
    let summary = o.setupSummary

    if (
      completedSteps === steps.length ||
      (bridgeRunning && totalAccounts > 0 && hasCertificates)
    ) {
      overallState = "ready"
      headline = o.readyHeadline
      summary = o.readySummary
    } else if (completedSteps >= 2 || bridgeRunning || totalAccounts > 0) {
      overallState = "attention"
      headline = o.attentionHeadline
      summary = o.attentionSummary
    }

    return {
      overallState,
      headline,
      summary,
      completedSteps,
      totalSteps: steps.length,
      nextActionLabel:
        nextAction?.actionLabel ||
        (overallState === "ready" ? o.restartAction : o.reviewAction),
      nextActionCommand:
        nextAction?.command ||
        (overallState === "ready" ? CMD.RESTART_SERVER : undefined),
      steps,
    }
  }

  public sendCommandFinished(command: string): void {
    this.panel.webview.postMessage({
      type: "commandFinished",
      command,
    })
  }

  /**
   * Run a single diagnostic test and stream results to the webview.
   */
  private runDiagnosticTest(testId: string): void {
    const emit = (line: string) => {
      this.panel.webview.postMessage({
        type: "testResult",
        data: { testId, line },
      })
    }
    const done = (status: "pass" | "fail" | "warn") => {
      this.panel.webview.postMessage({
        type: "testResult",
        data: { testId, status },
      })
    }

    try {
      switch (testId) {
        // ── Cursor Direct Connection Patch ──
        case "patchEndpoint": {
          const status = this.cursorPatchService.getBridgeEndpointPatchStatus(
            this.config.port,
            { force: true }
          )
          emit(`Target endpoint: ${status.endpointUrl}`)
          if (status.filePath) {
            emit(`Workbench: ${status.filePath}`)
          }
          emit(
            `Local endpoints: ${status.coverage.matchingLocalEndpoints}/${status.coverage.localEndpoints}`
          )
          emit(
            status.coverage.credentialsGuard
              ? "✓ Runtime credentials covered"
              : "✗ Runtime credentials not covered"
          )
          emit(
            status.coverage.persistentGuard
              ? "✓ Saved credentials covered"
              : "✗ Saved credentials not covered"
          )
          emit(`Pending account/model endpoints: ${status.coverage.apiTargets}`)
          emit(`Pending agent chat endpoints: ${status.coverage.agentTargets}`)

          if (!status.fileExists) {
            emit("✗ Cursor workbench file was not found")
            done("fail")
            break
          }
          if (status.applied) {
            emit("✓ Cursor direct connection patch is active")
            done("pass")
            break
          }
          if (status.requiresPortUpdate) {
            emit(
              `Patch uses ${status.currentUrl || "an older endpoint"}; update to ${status.endpointUrl}`
            )
            done("warn")
            break
          }
          if (status.canApply) {
            emit("Patch is available but not applied")
            done("warn")
            break
          }
          emit("✗ Cursor direct connection patch cannot be applied")
          done("fail")
          break
        }

        // ── SSL Certificates ──
        case "ssl": {
          const serverCert = this.config.serverCertPath
          const serverKey = this.config.serverKeyPath
          const caCert = this.config.caCertPath
          emit(`Checking ${serverCert}`)
          const hasCert = fs.existsSync(serverCert)
          emit(hasCert ? "✓ server.pem found" : "✗ server.pem missing")
          emit(`Checking ${serverKey}`)
          const hasKey = fs.existsSync(serverKey)
          emit(hasKey ? "✓ server-key.pem found" : "✗ server-key.pem missing")
          emit(`Checking ${caCert}`)
          const hasCa = fs.existsSync(caCert)
          emit(hasCa ? "✓ ca.pem found" : "✗ ca.pem missing")

          if (!hasCert || !hasKey || !hasCa) {
            done("fail")
            break
          }

          try {
            const stat = fs.statSync(serverCert)
            emit(
              `  server.pem size: ${stat.size} bytes, modified: ${stat.mtime.toISOString()}`
            )
          } catch {
            /* ignore */
          }

          try {
            const pem = fs.readFileSync(serverCert, "utf-8")
            const x509 = new X509Certificate(pem)
            emit(`Subject: ${x509.subject}`)
            emit(`Issuer: ${x509.issuer}`)
            emit(`Valid from: ${x509.validFrom}`)
            emit(`Valid to: ${x509.validTo}`)
            emit(`SAN: ${x509.subjectAltName || "(none)"}`)

            const san = x509.subjectAltName || ""
            const requiredSans = [
              { name: "localhost", patterns: ["DNS:localhost"] },
              { name: "127.0.0.1", patterns: ["IP Address:127.0.0.1"] },
              {
                name: "::1",
                patterns: ["IP Address:::1", "IP Address:0:0:0:0:0:0:0:1"],
              },
            ]
            const missingNames = requiredSans
              .filter(
                (entry) =>
                  !entry.patterns.some((pattern) => san.includes(pattern))
              )
              .map((entry) => entry.name)

            if (missingNames.length === 0) {
              emit("✓ Certificate SAN covers local bridge endpoints")
              done("pass")
            } else {
              emit("✗ Certificate SAN is missing required local endpoints:")
              for (const name of missingNames) {
                emit(`  ${name}`)
              }
              done("fail")
            }
          } catch (err) {
            emit(
              `✗ Failed to parse certificate: ${err instanceof Error ? err.message : String(err)}`
            )
            done("fail")
          }
          break
        }

        // ── Bridge Health (HTTPS) ──
        case "bridge": {
          const port = this.config.port
          const caPath = this.config.caCertPath
          emit(`HTTPS health check → localhost:${port}/health`)
          try {
            const ca = fs.readFileSync(caPath)
            const https = require("https") as typeof import("https")
            const req = https.get(
              {
                hostname: "localhost",
                port,
                path: "/health",
                method: "GET",
                ca,
              },
              (res) => {
                emit(`Status: ${res.statusCode}`)
                if (res.statusCode === 200) {
                  emit("✓ Bridge is healthy")
                  done("pass")
                } else {
                  emit(`✗ Unexpected status ${res.statusCode}`)
                  done("fail")
                }
                res.resume()
              }
            )
            req.on("error", (err: Error) => {
              emit(`✗ ${err.message}`)
              done("fail")
            })
            req.setTimeout(3000, () => {
              emit("✗ Request timed out")
              req.destroy()
              done("fail")
            })
          } catch (err) {
            emit(`✗ ${err instanceof Error ? err.message : String(err)}`)
            emit("(Is the CA cert available?)")
            done("fail")
          }
          return // async
        }

        // ── Idle Extension Host Killer Patch ──
        case "idleKiller": {
          const status =
            this.cursorPatchService.getIdleExtensionHostKillerStatus({
              force: true,
            })
          if (status.filePath) {
            emit(`Workbench: ${status.filePath}`)
          }
          if (!status.fileExists) {
            emit("✗ Cursor workbench file was not found")
            done("fail")
            break
          }
          if (status.applied) {
            emit("✓ Idle extension-host killer patch is active")
            done("pass")
            break
          }
          if (status.canApply) {
            emit("Patch is available but not applied")
            done("warn")
            break
          }
          emit("✗ Idle extension-host killer patch cannot be applied")
          done("fail")
          break
        }

        // ── Backend Accounts ──
        case "accounts": {
          const channels: AccountChannel[] = [
            "antigravity",
            "codex",
            "openai-compat",
            "claude-api",
            "kiro",
          ]
          let total = 0
          for (const ch of channels) {
            const fp = this.getChannelPath(ch)
            const count = fp ? this.config.getAccountCount(fp) : 0
            emit(`${ch}: ${count} account(s)`)
            total += count
          }
          emit(
            total > 0
              ? `✓ Total: ${total} account(s)`
              : "✗ No accounts configured"
          )
          done(total > 0 ? "pass" : "fail")
          break
        }

        default:
          emit(`Unknown test: ${testId}`)
          done("fail")
      }
    } catch (err) {
      emit(`Error: ${err instanceof Error ? err.message : String(err)}`)
      done("fail")
    }
  }

  /**
   * Handle OAuth authorization flow for Antigravity accounts.
   */
  private async handleStartOAuth(): Promise<void> {
    try {
      // Notify frontend: loading
      this.panel.webview.postMessage({
        type: "oauthStatus",
        data: { status: "loading", message: "Starting OAuth flow..." },
      })

      const flow = await startOAuthFlow()

      // Open browser
      await vscode.env.openExternal(vscode.Uri.parse(flow.authUrl))

      // Notify frontend: waiting for authorization
      this.panel.webview.postMessage({
        type: "oauthStatus",
        data: { status: "loading", message: "Waiting for authorization..." },
      })

      // Wait for callback
      const result = await flow.waitForResult()

      // Save to antigravity-accounts.json
      const account: Record<string, string> = {
        email: result.email,
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
        expiresAt: result.expiresAt,
      }
      this.upsertAntigravityAccount(account)

      // Notify frontend: success
      this.panel.webview.postMessage({
        type: "oauthStatus",
        data: {
          status: "success",
          message: `Account saved: ${result.email}`,
        },
      })

      // Refresh all data
      this.sendAllData()
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      logger.error("OAuth flow failed", err)

      this.panel.webview.postMessage({
        type: "oauthStatus",
        data: { status: "error", message: errorMsg },
      })
    }
  }

  /**
   * Codex OAuth2 PKCE flow — opens browser for OpenAI authorization.
   */
  private async handleStartCodexOAuth(): Promise<void> {
    try {
      this.panel.webview.postMessage({
        type: "codexOAuthStatus",
        data: { status: "loading", message: "Starting Codex OAuth flow..." },
      })

      const flow = await startCodexOAuthFlow()

      // Open browser
      await vscode.env.openExternal(vscode.Uri.parse(flow.authUrl))

      this.panel.webview.postMessage({
        type: "codexOAuthStatus",
        data: {
          status: "loading",
          message: "Waiting for OpenAI authorization...",
        },
      })

      // Wait for callback
      const result = await flow.waitForResult()

      // Save to codex-accounts.json
      const account: Record<string, string> = {
        email: result.email,
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
        idToken: result.idToken,
        accountId: result.accountId,
        workspaceId: result.workspaceId,
        planType: result.planType,
        expire: result.expire,
      }

      // Remove empty values
      for (const key of Object.keys(account)) {
        if (!account[key]) delete account[key]
      }

      this.upsertCodexAccount(account)

      this.panel.webview.postMessage({
        type: "codexOAuthStatus",
        data: {
          status: "success",
          message: `Codex account added: ${result.email || result.accountId || "unknown"}${result.planType ? ` (${result.planType})` : ""}`,
        },
      })

      this.sendAllData()

      // Refresh pool status and force a Codex quota fetch after a short delay
      // so the new account's rate-limit / plan info is displayed immediately.
      setTimeout(() => {
        void this.sendPoolStatus()
        void this.sendCodexQuotaStatus(true)
      }, 2000)
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      logger.error("Codex OAuth flow failed", err)

      this.panel.webview.postMessage({
        type: "codexOAuthStatus",
        data: { status: "error", message: errorMsg },
      })
    }
  }

  /**
   * Kiro Builder ID device-flow OAuth — calls bridge endpoints.
   */
  private async handleStartKiroOAuth(): Promise<void> {
    try {
      this.panel.webview.postMessage({
        type: "kiroOAuthStatus",
        data: { status: "loading", message: "Starting Builder ID flow..." },
      })

      const startResult = await this.callBridgeApi<{
        sessionId: string
        verificationUriComplete: string
        userCode: string
        intervalMs: number
        expiresAt: number
      }>("/api/kiro/login/start", "POST", {})

      if (!startResult?.sessionId) {
        throw new Error("Bridge returned invalid Kiro login session")
      }

      // Open browser
      await vscode.env.openExternal(
        vscode.Uri.parse(startResult.verificationUriComplete)
      )

      this.panel.webview.postMessage({
        type: "kiroOAuthStatus",
        data: {
          status: "loading",
          message: `Waiting for approval... (code: ${startResult.userCode})`,
        },
      })

      // Poll until completed or expired
      let intervalMs = startResult.intervalMs || 5000
      const deadline = startResult.expiresAt || Date.now() + 600_000
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs))

        const poll = await this.callBridgeApi<{
          status: string
          intervalMs?: number
          accountCount?: number
          path?: string
        }>("/api/kiro/login/poll", "POST", {
          sessionId: startResult.sessionId,
        })

        if (!poll) {
          throw new Error("Bridge poll returned empty response")
        }

        if (poll.status === "completed") {
          this.panel.webview.postMessage({
            type: "kiroOAuthStatus",
            data: {
              status: "success",
              message: `Kiro account added (${poll.accountCount} total)`,
            },
          })
          this.sendAllData()
          return
        }

        if (poll.status === "expired") {
          throw new Error("Builder ID device code expired")
        }

        if (poll.status === "slow_down" && poll.intervalMs) {
          intervalMs = poll.intervalMs
        }
      }

      throw new Error("Builder ID authorization timed out")
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      logger.error("Kiro OAuth flow failed", err)

      this.panel.webview.postMessage({
        type: "kiroOAuthStatus",
        data: { status: "error", message: errorMsg },
      })
    }
  }

  /**
   * Anthropic OAuth + PKCE flow for the Claude Code CLI channel.
   *
   * Mirrors the Kiro Builder ID flow: ask the bridge to start a session
   * (which spins up a one-shot listener on an OS-allocated ephemeral
   * port), open the auth URL in the user's browser, then poll until the
   * listener captures the callback. The bridge handles token exchange +
   * persistence + reload.
   */
  private async handleStartClaudeOAuth(): Promise<void> {
    try {
      this.panel.webview.postMessage({
        type: "claudeOAuthStatus",
        data: { status: "loading", message: "Starting Anthropic OAuth..." },
      })

      const startResult = await this.callBridgeApi<{
        sessionId: string
        authUrl: string
        expiresAt: number
      }>("/api/claude/login/start", "POST", {})

      if (!startResult?.sessionId || !startResult.authUrl) {
        throw new Error("Bridge returned invalid Claude OAuth session")
      }

      await vscode.env.openExternal(vscode.Uri.parse(startResult.authUrl))

      this.panel.webview.postMessage({
        type: "claudeOAuthStatus",
        data: {
          status: "loading",
          message: "Waiting for Anthropic authorization...",
        },
      })

      // Poll the bridge until the session reports completed/expired/error.
      const intervalMs = 2000
      const deadline = startResult.expiresAt || Date.now() + 600_000
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs))

        const poll = await this.callBridgeApi<{
          status: string
          accountCount?: number
          email?: string
          replaced?: boolean
          path?: string
          message?: string
        }>("/api/claude/login/poll", "POST", {
          sessionId: startResult.sessionId,
        })

        if (!poll) {
          throw new Error("Bridge poll returned empty response")
        }

        if (poll.status === "completed") {
          const who = poll.email || "anthropic-oauth"
          const verb = poll.replaced ? "updated" : "added"
          this.panel.webview.postMessage({
            type: "claudeOAuthStatus",
            data: {
              status: "success",
              message: `Claude Code CLI account ${verb}: ${who} (${
                poll.accountCount ?? 0
              } total)`,
            },
          })
          this.sendAllData()
          return
        }

        if (poll.status === "expired") {
          throw new Error(poll.message || "Anthropic OAuth session expired")
        }

        if (poll.status === "error") {
          throw new Error(poll.message || "Anthropic OAuth failed")
        }
      }

      // Timed out without completing — best-effort cancel.
      try {
        await this.callBridgeApi("/api/claude/login/cancel", "POST", {
          sessionId: startResult.sessionId,
        })
      } catch {
        // Ignore — the bridge may have already evicted the session.
      }
      throw new Error("Anthropic OAuth authorization timed out")
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      logger.error("Claude OAuth flow failed", err)

      this.panel.webview.postMessage({
        type: "claudeOAuthStatus",
        data: { status: "error", message: errorMsg },
      })
    }
  }

  /**
   * Read the current `~/.claude/settings.json` integration state and
   * push it to the webview so the Claude Code CLI Integration panel can
   * render Connect / Disconnect.
   */
  private async handleClaudeIntegrationStatus(): Promise<void> {
    try {
      const status = await this.callBridgeApi<{
        connected: boolean
        settingsPath: string
        backupPath: string
        managedBridgeUrl?: string
        managedAt?: string
        backupExists: boolean
        settingsExists: boolean
      }>("/api/claude/integration/status", "GET")

      this.panel.webview.postMessage({
        type: "claudeIntegrationUpdate",
        data: { kind: "status", payload: status },
      })
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      this.panel.webview.postMessage({
        type: "claudeIntegrationUpdate",
        data: { kind: "error", message: errorMsg },
      })
    }
  }

  /**
   * Connect CC CLI to this Bridge. The Bridge endpoint atomically
   * rewrites `~/.claude/settings.json` and snapshots the original.
   */
  private async handleClaudeIntegrationConnect(): Promise<void> {
    try {
      this.panel.webview.postMessage({
        type: "claudeIntegrationUpdate",
        data: { kind: "loading", message: "Connecting CC CLI to bridge..." },
      })

      const bridgeBaseUrl = this.resolveBridgeBaseUrl()
      const apiKey = this.resolveBridgeApiKey()
      const caCertPath = this.resolveBridgeCaCertPath()

      const result = await this.callBridgeApi<{
        status?: string
        settingsPath?: string
        managedBridgeUrl?: string
        backupCreated?: boolean
        error?: string
      }>("/api/claude/integration/connect", "POST", {
        bridgeUrl: bridgeBaseUrl,
        apiKey,
        caCertPath,
      })

      if (!result || result.error || result.status !== "connected") {
        throw new Error(
          result?.error || "Bridge returned an unexpected connect response"
        )
      }

      this.panel.webview.postMessage({
        type: "claudeIntegrationUpdate",
        data: {
          kind: "success",
          message: result.backupCreated
            ? `Connected — original settings backed up`
            : `Connected to ${result.managedBridgeUrl}`,
        },
      })

      // Refresh status panel to show the new connected state.
      await this.handleClaudeIntegrationStatus()
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      logger.error("Claude integration connect failed", err)
      this.panel.webview.postMessage({
        type: "claudeIntegrationUpdate",
        data: { kind: "error", message: errorMsg },
      })
    }
  }

  /**
   * Disconnect CC CLI — restore the backup if available, otherwise
   * surgically remove our managed env keys.
   */
  private async handleClaudeIntegrationDisconnect(): Promise<void> {
    try {
      this.panel.webview.postMessage({
        type: "claudeIntegrationUpdate",
        data: { kind: "loading", message: "Disconnecting CC CLI..." },
      })

      const result = await this.callBridgeApi<{
        status?: string
        settingsPath?: string
        restoredFromBackup?: boolean
      }>("/api/claude/integration/disconnect", "POST", {})

      if (!result) {
        throw new Error("Bridge returned empty disconnect response")
      }

      const status = result.status || "disconnected"
      this.panel.webview.postMessage({
        type: "claudeIntegrationUpdate",
        data: {
          kind: "success",
          message:
            status === "settings-missing"
              ? "No settings file to disconnect"
              : status === "not-managed"
                ? "Settings were not managed by Agent Vibes"
                : result.restoredFromBackup
                  ? "Disconnected — original settings restored"
                  : "Disconnected — managed entries removed",
        },
      })

      await this.handleClaudeIntegrationStatus()
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      logger.error("Claude integration disconnect failed", err)
      this.panel.webview.postMessage({
        type: "claudeIntegrationUpdate",
        data: { kind: "error", message: errorMsg },
      })
    }
  }

  /**
   * Compute the Bridge URL that CC CLI should target. Defaults to the
   * locally-running bridge's HTTPS endpoint; honours `agentVibes.port`
   * if the user has overridden it.
   */
  private resolveBridgeBaseUrl(): string {
    const port = this.config.port
    // The bridge auto-selects HTTPS when mkcert certs are present,
    // otherwise plain HTTP. Mirror that detection here so CC CLI ends
    // up with the correct scheme — fs.existsSync on the cert path is
    // the cheapest check.
    const useHttps = this.bridgeIsHttps()
    const protocol = useHttps ? "https" : "http"
    return `${protocol}://localhost:${port}`
  }

  private resolveBridgeApiKey(): string | undefined {
    return (
      this.config.proxyApiKey ||
      process.env.PROXY_API_KEY?.trim() ||
      this.resolveProxyApiKeyFromEnvFiles() ||
      undefined
    )
  }

  private resolveProxyApiKeyFromEnvFiles(): string {
    for (const envPath of this.getBridgeEnvFileCandidates()) {
      if (!fs.existsSync(envPath)) continue
      const value = this.readProxyApiKeyFromEnvFile(envPath)
      if (value) return value
    }
    return ""
  }

  private getBridgeEnvFileCandidates(): string[] {
    const codexHome =
      process.env.CODEX_HOME || path.join(os.homedir(), ".codex")
    const workspaceCandidates = (
      vscode.workspace.workspaceFolders ?? []
    ).flatMap((folder) =>
      this.getBridgeEnvFileCandidatesForRoot(folder.uri.fsPath)
    )
    const candidates = [
      ...workspaceCandidates,
      ...this.getBridgeEnvFileCandidatesForRoot(process.cwd()),
      path.resolve(
        this.extensionUri.fsPath,
        "..",
        "protocol-bridge",
        ".env.local"
      ),
      path.resolve(this.extensionUri.fsPath, "..", "protocol-bridge", ".env"),
      path.resolve(this.extensionUri.fsPath, "bridge", ".env.local"),
      path.resolve(this.extensionUri.fsPath, "bridge", ".env"),
      path.join(codexHome, ".env.local"),
      path.join(codexHome, ".env"),
    ]
    return Array.from(new Set(candidates))
  }

  private getBridgeEnvFileCandidatesForRoot(root: string): string[] {
    return [
      path.resolve(root, "apps/protocol-bridge/.env.local"),
      path.resolve(root, "apps/protocol-bridge/.env"),
      path.resolve(root, ".env.local"),
      path.resolve(root, ".env"),
    ]
  }

  private readProxyApiKeyFromEnvFile(envPath: string): string {
    const raw = fs.readFileSync(envPath, "utf-8")
    for (const line of raw.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?PROXY_API_KEY\s*=\s*(.*)$/.exec(line)
      if (!match) continue
      return this.parseEnvValue(match[1] ?? "").trim()
    }
    return ""
  }

  private parseEnvValue(rawValue: string): string {
    const value = rawValue.trim()
    const quote = value[0]
    if ((quote === '"' || quote === "'") && value.length >= 2) {
      const endIndex = value.indexOf(quote, 1)
      const inner = value.slice(1, endIndex === -1 ? undefined : endIndex)
      if (quote === '"') {
        return inner
          .replace(/\\n/g, "\n")
          .replace(/\\r/g, "\r")
          .replace(/\\t/g, "\t")
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, "\\")
      }
      return inner
    }
    return value.replace(/\s+#.*$/, "").trim()
  }

  private resolveBridgeCaCertPath(): string | undefined {
    if (!this.bridgeIsHttps()) return undefined
    const fs = require("fs") as typeof import("fs")
    if (!fs.existsSync(this.config.caCertPath)) return undefined
    return this.config.caCertPath
  }

  private bridgeIsHttps(): boolean {
    const fs = require("fs") as typeof import("fs")
    return (
      fs.existsSync(this.config.serverCertPath) &&
      fs.existsSync(this.config.serverKeyPath)
    )
  }

  /**
   * Kiro manual token paste — calls bridge /api/kiro/import.
   */
  private async handleImportKiroToken(raw: string): Promise<void> {
    try {
      if (this.bridge.state !== "running") {
        throw new Error(t("dash.kiro.importBridgeNotRunning"))
      }
      const result = await this.callBridgeApi<{
        imported: number
        skipped: number
        accountCount: number
        error?: string
      }>("/api/kiro/import", "POST", { raw })
      if (!result) {
        throw new Error(t("dash.kiro.importNoResponse"))
      }
      if (result.error) throw new Error(result.error)
      if (!(result.imported > 0)) {
        throw new Error(t("dash.kiro.importNoTokens"))
      }
      this.panel.webview.postMessage({
        type: "kiroImportStatus",
        data: { status: "success" },
      })
      vscode.window.showInformationMessage(
        tFmt("dash.kiro.imported", {
          imported: result.imported,
          skipped: result.skipped,
        })
      )
      this.sendAllData()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.panel.webview.postMessage({
        type: "kiroImportStatus",
        data: {
          status: "error",
          message: tFmt("dash.kiro.importFailed", { message }),
        },
      })
    }
  }

  /**
   * Kiro API-key paste — wraps the user's key in the
   * `kiro-accounts.json` schema (authMethod=api_key) and pipes it
   * through the same /api/kiro/import endpoint as the JSON paste flow.
   */
  private handleImportKiroApiKey(apiKey: string, label?: string): void {
    const trimmedKey = apiKey.trim()
    if (!trimmedKey) {
      vscode.window.showWarningMessage("Kiro: API key is empty")
      return
    }
    const trimmedLabel = (label || "").trim()
    const payload = {
      accounts: [
        {
          label: trimmedLabel || "Kiro API Key",
          authMethod: "api_key" as const,
          kiroApiKey: trimmedKey,
        },
      ],
    }
    this.callBridgeApi<{
      imported: number
      accountCount: number
      error?: string
    }>("/api/kiro/import", "POST", { raw: JSON.stringify(payload) })
      .then((result) => {
        if (result?.error) {
          vscode.window.showErrorMessage(`Kiro import: ${result.error}`)
        } else if (result && result.imported > 0) {
          vscode.window.showInformationMessage(
            `Kiro: imported ${result.imported} API key account(s)`
          )
        } else {
          vscode.window.showWarningMessage(
            "Kiro: API key was not saved (already exists?)"
          )
        }
        this.sendAllData()
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        vscode.window.showErrorMessage(`Kiro API key import failed: ${msg}`)
      })
  }

  /**
   * Generic bridge API caller for Kiro endpoints.
   */
  private async callBridgeApi<T>(
    apiPath: string,
    method: "GET" | "POST",
    body?: Record<string, unknown>
  ): Promise<T | null> {
    const https = require("https") as typeof import("https")
    const caCert = this.config.caCertPath
    const caData = fs.existsSync(caCert) ? fs.readFileSync(caCert) : undefined
    const payload = body ? JSON.stringify(body) : ""
    const headers: Record<string, string | number> = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
    }
    const apiKey = this.resolveBridgeApiKey()
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`
    }

    return new Promise<T | null>((resolve, reject) => {
      const options: import("https").RequestOptions = {
        hostname: "localhost",
        port: this.config.port,
        path: apiPath,
        method,
        ca: caData,
        rejectUnauthorized: !!caData,
        timeout: 30_000,
        headers,
      }
      const req = https.request(options, (res) => {
        let responseBody = ""
        res.on("data", (chunk: Buffer) => {
          responseBody += chunk.toString()
        })
        res.on("end", () => {
          try {
            resolve(responseBody ? (JSON.parse(responseBody) as T) : null)
          } catch {
            resolve(null)
          }
        })
      })
      req.on("error", reject)
      req.setTimeout(30_000, () => {
        req.destroy(new Error("Bridge API request timed out"))
      })
      if (payload) req.write(payload)
      req.end()
    })
  }

  private upsertAntigravityAccount(account: Record<string, unknown>): void {
    const filePath = this.config.antigravityAccountsPath
    const accounts = this.config.readAccounts(filePath)
    const email = String(account.email || "")
      .trim()
      .toLowerCase()

    const findIndex = accounts.findIndex((candidate) => {
      const rowEmail = String(candidate.email || "")
        .trim()
        .toLowerCase()
      return email.length > 0 && rowEmail === email
    })

    const nextAccounts = [...accounts]
    if (findIndex >= 0) {
      nextAccounts[findIndex] = {
        ...nextAccounts[findIndex],
        ...account,
      }
    } else {
      nextAccounts.push(account)
    }

    this.config.writeAccounts(filePath, nextAccounts)
  }

  private upsertCodexAccount(account: Record<string, unknown>): void {
    const filePath = this.config.codexAccountsPath
    const accounts = this.config.readAccounts(filePath)
    const email = String(account.email || "")
      .trim()
      .toLowerCase()
    const accountId = String(account.accountId || "").trim()
    const refreshToken = String(account.refreshToken || "").trim()
    const accessToken = String(account.accessToken || "").trim()

    const findIndex = accounts.findIndex((candidate) => {
      const row = candidate
      const rowRefreshToken = String(row.refreshToken || "").trim()
      const rowAccessToken = String(row.accessToken || "").trim()
      const rowEmail = String(row.email || "")
        .trim()
        .toLowerCase()
      const rowAccountId = String(row.accountId || "").trim()

      if (refreshToken && rowRefreshToken === refreshToken) return true
      if (accessToken && rowAccessToken === accessToken) return true
      if (email && accountId) {
        return rowEmail === email && rowAccountId === accountId
      }
      if (email) return rowEmail === email
      return false
    })

    const nextAccounts = [...accounts]
    if (findIndex >= 0) {
      nextAccounts[findIndex] = {
        ...nextAccounts[findIndex],
        ...account,
      }
    } else {
      nextAccounts.push(account)
    }

    this.config.writeAccounts(filePath, nextAccounts)
  }

  /**
   * Write the selected Codex account's tokens into ~/.codex/auth.json
   * so that the official Codex CLI picks up this identity.
   */
  private activateCodexCliAccount(accountIndex: number): void {
    const accounts = this.config.readAccounts(this.config.codexAccountsPath)
    const account = accounts[accountIndex]
    if (!account) {
      void vscode.window.showWarningMessage(
        tFmt("dash.codex.invalidIndex", { index: accountIndex })
      )
      return
    }

    const idToken = String(account.idToken || account.id_token || "")
    const accessToken = String(
      account.accessToken || account.access_token || ""
    )
    const refreshToken = String(
      account.refreshToken || account.refresh_token || ""
    )
    const accountId = String(account.accountId || account.account_id || "")
    const email = String(account.email || "")

    if (!refreshToken) {
      void vscode.window.showWarningMessage(t("dash.codex.noRefreshToken"))
      return
    }

    const codexDir = path.join(
      process.env.HOME || process.env.USERPROFILE || "~",
      ".codex"
    )
    const authFilePath = path.join(codexDir, "auth.json")

    const authPayload = {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: idToken || null,
        access_token: accessToken || null,
        refresh_token: refreshToken,
        account_id: accountId || null,
      },
      last_refresh: new Date().toISOString(),
    }

    try {
      if (!fs.existsSync(codexDir)) {
        fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 })
      }

      // Back up existing auth.json
      if (fs.existsSync(authFilePath)) {
        const backupPath = authFilePath + ".bak"
        fs.copyFileSync(authFilePath, backupPath)
      }

      fs.writeFileSync(
        authFilePath,
        JSON.stringify(authPayload, null, 2) + "\n",
        { mode: 0o600 }
      )

      const label = email || accountId || "unknown"
      logger.info(`Codex CLI activated for ${label}`)
      void vscode.window.showInformationMessage(
        tFmt("dash.codex.switched", { label })
      )
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      logger.error("Failed to write Codex CLI auth file", err)
      void vscode.window.showErrorMessage(
        tFmt("dash.codex.activateFailed", { message: errMsg })
      )
    }
  }

  /** Force the local Kiro IDE to sign in as an existing pool account. */
  private async handleForceKiroIdeLogin(identity: {
    authMethod?: string
    region?: string
    refreshToken?: string
    accessToken?: string
    clientId?: string
    kiroApiKey?: string
    label?: string
  }): Promise<void> {
    if (this.bridge.state !== "running") {
      void vscode.window.showWarningMessage(t("dash.kiro.bridgeNotRunning"))
      return
    }
    try {
      const result = await this.callBridgeApi<{
        success: boolean
        label: string
        tokenPath?: string
        registrationPath?: string
        profilePath?: string
        error?: string
      }>("/api/kiro/force-ide-login", "POST", identity)

      if (result?.success) {
        const label = result.label || identity.label || "Kiro account"
        void vscode.window.showInformationMessage(
          tFmt("dash.kiro.forceLoginOk", { label })
        )
        logger.info(
          `Kiro IDE force-login succeeded for ${label} (${result.tokenPath})`
        )
      } else {
        const message = result?.error || t("dash.kiro.forceLoginFailedGeneric")
        void vscode.window.showErrorMessage(
          tFmt("dash.kiro.forceLoginFailed", { message })
        )
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error("Kiro IDE force-login failed", err)
      void vscode.window.showErrorMessage(
        tFmt("dash.kiro.forceLoginFailed", { message })
      )
    }
  }

  /** Force the local Kiro CLI to sign in as an existing pool account. */
  private async handleForceKiroCliLogin(identity: {
    authMethod?: string
    region?: string
    refreshToken?: string
    accessToken?: string
    clientId?: string
    kiroApiKey?: string
    label?: string
  }): Promise<void> {
    if (this.bridge.state !== "running") {
      void vscode.window.showWarningMessage(t("dash.kiro.bridgeNotRunning"))
      return
    }
    try {
      const result = await this.callBridgeApi<{
        success: boolean
        label: string
        dbPath?: string
        tokenPath?: string
        error?: string
      }>("/api/kiro/force-cli-login", "POST", identity)

      if (result?.success) {
        const label = result.label || identity.label || "Kiro account"
        void vscode.window.showInformationMessage(
          tFmt("dash.kiro.forceCliLoginOk", { label })
        )
        logger.info(
          `Kiro CLI force-login succeeded for ${label} (${result.dbPath})`
        )
      } else {
        const message =
          result?.error || t("dash.kiro.forceCliLoginFailedGeneric")
        void vscode.window.showErrorMessage(
          tFmt("dash.kiro.forceCliLoginFailed", { message })
        )
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error("Kiro CLI force-login failed", err)
      void vscode.window.showErrorMessage(
        tFmt("dash.kiro.forceCliLoginFailed", { message })
      )
    }
  }

  private getChannelData(channel: AccountChannel): DashboardAccountChannelData {
    const filePath = this.getChannelPath(channel)
    if (!filePath) {
      return {
        accounts: [],
        filePath: "",
        exists: false,
        source: "default",
      }
    }

    return {
      accounts: this.config.readAccounts(filePath),
      filePath,
      exists: fs.existsSync(filePath),
      source: this.getChannelPathSource(channel),
    }
  }

  private getChannelPathSource(channel: AccountChannel): "custom" | "default" {
    switch (channel) {
      case "antigravity":
        return this.config.hasCustomAccountPath("antigravityAccountsPath")
          ? "custom"
          : "default"
      case "claude-api":
        return this.config.hasCustomAccountPath("claudeApiAccountsPath")
          ? "custom"
          : "default"
      case "codex":
        return this.config.hasCustomAccountPath("codexAccountsPath")
          ? "custom"
          : "default"
      case "openai-compat":
        return this.config.hasCustomAccountPath("openaiCompatAccountsPath")
          ? "custom"
          : "default"
      case "kiro":
        return this.config.hasCustomAccountPath("kiroAccountsPath")
          ? "custom"
          : "default"
    }
  }

  private getDefaultProxyUrl(): string {
    const httpProxy = vscode.workspace
      .getConfiguration("http")
      .get<string>("proxy", "")
      .trim()

    if (httpProxy) {
      return httpProxy
    }

    const envCandidates = [
      process.env.HTTPS_PROXY,
      process.env.HTTP_PROXY,
      process.env.https_proxy,
      process.env.http_proxy,
    ]

    for (const candidate of envCandidates) {
      const value = String(candidate || "").trim()
      if (value) {
        return value
      }
    }

    return ""
  }

  private async openAccountFile(channel: string): Promise<void> {
    const filePath = this.getChannelPath(channel)
    if (!filePath) return

    try {
      if (!fs.existsSync(filePath)) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        fs.writeFileSync(
          filePath,
          JSON.stringify({ accounts: [] }, null, 2),
          "utf-8"
        )
      }

      const document = await vscode.workspace.openTextDocument(
        vscode.Uri.file(filePath)
      )
      await vscode.window.showTextDocument(document, { preview: false })
      this.sendAllData()
    } catch (error) {
      const message =
        error instanceof Error ? error.message : t("file.openAccountFailed")
      vscode.window.showErrorMessage(message)
    }
  }

  /**
   * Map channel key to file path.
   */
  private getChannelPath(channel: string): string | null {
    switch (channel) {
      case "codex":
        return this.config.codexAccountsPath
      case "openai-compat":
        return this.config.openaiCompatAccountsPath
      case "claude-api":
        return this.config.claudeApiAccountsPath
      case "antigravity":
        return this.config.antigravityAccountsPath
      case "kiro":
        return this.config.kiroAccountsPath
      default:
        return null
    }
  }

  /**
   * Load the dashboard HTML from resources/.
   */
  private getHtml(): string {
    const htmlPath = path.join(
      this.extensionUri.fsPath,
      "resources",
      "dashboard.html"
    )
    let html = fs.readFileSync(htmlPath, "utf-8")

    const locale = readDashboardLocale()
    const uiPack = getUiPack(locale)
    const localeScript = `<script>window.__AV_UI__=${JSON.stringify(uiPack)};window.__AV_LOCALE__=${JSON.stringify(locale)};</script>`
    html = html.replace("</head>", `${localeScript}</head>`)

    // Inject icon URI for branding
    const iconUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "resources", "icon.png")
    )
    html = html.replace(
      /id="overview-logo"\s+src=""/,
      `id="overview-logo" src="${iconUri}"`
    )

    // Update CSP to allow webview images
    html = html.replace(
      "default-src 'none';",
      `default-src 'none'; img-src ${this.panel.webview.cspSource};`
    )

    return html
  }

  private getVersionInfo(): DashboardVersionPayload {
    const packageJsonPath = path.join(this.extensionUri.fsPath, "package.json")

    try {
      const raw = fs.readFileSync(packageJsonPath, "utf-8")
      const parsed = JSON.parse(raw) as {
        version?: unknown
        agentVibes?: {
          cursorVersion?: unknown
        }
      }

      const extensionVersion =
        typeof parsed.version === "string" && parsed.version.trim().length > 0
          ? parsed.version.trim()
          : "unknown"
      const compatibleCursorVersion =
        typeof parsed.agentVibes?.cursorVersion === "string" &&
        parsed.agentVibes.cursorVersion.trim().length > 0
          ? parsed.agentVibes.cursorVersion.trim()
          : "unknown"
      const currentAntigravityVersion =
        detectCurrentAntigravityVersion() || "unknown"
      const currentKiroVersion = detectCurrentKiroVersion() || "unknown"
      const currentCursorVersion =
        detectCurrentCursorVersion() || compatibleCursorVersion

      return {
        extensionVersion,
        currentAntigravityVersion,
        currentKiroVersion,
        currentCursorVersion,
        compatibleCursorVersion,
      }
    } catch (error) {
      logger.warn(
        `Failed to read extension version metadata: ${error instanceof Error ? error.message : String(error)}`
      )
      return {
        extensionVersion: "unknown",
        currentAntigravityVersion: "unknown",
        currentKiroVersion: "unknown",
        currentCursorVersion: "unknown",
        compatibleCursorVersion: "unknown",
      }
    }
  }

  /**
   * Watch all account config files for external changes and auto-refresh the panel.
   */
  private watchAccountFiles(): void {
    for (const watcher of this.accountFileWatchers) {
      watcher.dispose()
    }
    this.accountFileWatchers = []

    const channels: AccountChannel[] = [
      "antigravity",
      "codex",
      "openai-compat",
      "claude-api",
      "kiro",
    ]
    const watchedFiles = new Set<string>()

    const queueRefresh = () => {
      if (this.accountFileDebounceTimer) {
        clearTimeout(this.accountFileDebounceTimer)
      }
      this.accountFileDebounceTimer = setTimeout(() => {
        this.accountFileDebounceTimer = null
        if (this.panel.visible) {
          this.sendAllData()
        }
      }, 300)
    }

    for (const channel of channels) {
      const filePath = this.getChannelPath(channel)
      if (!filePath) continue

      const normalizedFilePath = path.resolve(filePath)
      if (watchedFiles.has(normalizedFilePath)) continue
      watchedFiles.add(normalizedFilePath)

      try {
        const watcher = vscode.workspace.createFileSystemWatcher(
          new vscode.RelativePattern(
            path.dirname(normalizedFilePath),
            path.basename(normalizedFilePath)
          )
        )

        watcher.onDidChange(queueRefresh, null, this.disposables)
        watcher.onDidCreate(queueRefresh, null, this.disposables)
        watcher.onDidDelete(queueRefresh, null, this.disposables)

        this.accountFileWatchers.push(watcher)
      } catch (err) {
        logger.debug(
          `Failed to watch ${normalizedFilePath}: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
  }

  dispose(): void {
    this.bridge.off("stateChanged", this.handleBridgeStateChanged)
    for (const watcher of this.accountFileWatchers) {
      watcher.dispose()
    }
    this.accountFileWatchers = []
    if (this.allDataRefreshTimer) {
      clearTimeout(this.allDataRefreshTimer)
      this.allDataRefreshTimer = null
    }
    if (this.accountFileDebounceTimer) {
      clearTimeout(this.accountFileDebounceTimer)
      this.accountFileDebounceTimer = null
    }
    DashboardPanel.currentPanel = undefined
    this.panel.dispose()
    while (this.disposables.length) {
      const d = this.disposables.pop()
      if (d) d.dispose()
    }
  }
}
