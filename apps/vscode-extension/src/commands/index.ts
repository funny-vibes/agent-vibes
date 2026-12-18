import * as path from "path"
import * as vscode from "vscode"
import { CMD, STATE } from "../constants"
import { t, tFmt } from "../i18n/messages-i18n"
import { AccountSyncService } from "../services/account-sync"
import {
  importCodexCpaJsonDirectory,
  syncClaudeAccount,
  syncCodexAccount,
} from "../services/backend-account-sync"
import { BridgeManager } from "../services/bridge-manager"
import { CertManager } from "../services/cert-manager"
import { CertTrustService } from "../services/cert-trust"
import { ConfigManager } from "../services/config-manager"
import { CursorChecksumsService } from "../services/cursor-checksums"
import { CursorPatchService } from "../services/cursor-patch"
import { CursorPatchManagerService } from "../services/cursor-patch-manager"
import { ExtensionUpdateService } from "../services/extension-update"
import { NetworkManager } from "../services/network-manager"
import { logger } from "../utils/logger"
import { executePrivileged } from "../utils/terminal"
import { DashboardPanel } from "../views/dashboard-panel"

function pickFirstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== "string") continue
    const trimmed = value.trim()
    if (trimmed.length > 0) {
      return trimmed
    }
  }
  return undefined
}

function findMatchingAntigravityAccount(
  existing: Record<string, unknown>[],
  incoming: Record<string, unknown>
): Record<string, unknown> | undefined {
  const email = pickFirstNonEmptyString(incoming.email)?.toLowerCase()
  const refreshToken = pickFirstNonEmptyString(incoming.refreshToken)
  const accessToken = pickFirstNonEmptyString(incoming.accessToken)

  return existing.find((candidate) => {
    const candidateEmail = pickFirstNonEmptyString(
      candidate.email
    )?.toLowerCase()
    const candidateRefreshToken = pickFirstNonEmptyString(
      candidate.refreshToken
    )
    const candidateAccessToken = pickFirstNonEmptyString(candidate.accessToken)
    return (
      (email && candidateEmail === email) ||
      (refreshToken && candidateRefreshToken === refreshToken) ||
      (accessToken && candidateAccessToken === accessToken)
    )
  })
}

function mergeAntigravityAccountWithExisting(
  incoming: Record<string, unknown>,
  existing: Record<string, unknown> | undefined
): Record<string, unknown> {
  return {
    ...existing,
    ...incoming,
    ...(pickFirstNonEmptyString(incoming.projectId, existing?.projectId)
      ? {
          projectId: pickFirstNonEmptyString(
            incoming.projectId,
            existing?.projectId
          ),
        }
      : {}),
    ...(pickFirstNonEmptyString(
      incoming.cloudCodeUrlOverride,
      existing?.cloudCodeUrlOverride
    )
      ? {
          cloudCodeUrlOverride: pickFirstNonEmptyString(
            incoming.cloudCodeUrlOverride,
            existing?.cloudCodeUrlOverride
          ),
        }
      : {}),
    ...(pickFirstNonEmptyString(incoming.proxyUrl, existing?.proxyUrl)
      ? {
          proxyUrl: pickFirstNonEmptyString(
            incoming.proxyUrl,
            existing?.proxyUrl
          ),
        }
      : {}),
  }
}

async function openJsonFile(filePath: string): Promise<void> {
  const fs = await import("fs")
  const dirPath = path.dirname(filePath)

  fs.mkdirSync(dirPath, { recursive: true })
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify({ accounts: [] }, null, 2) + "\n")
  }

  const document = await vscode.workspace.openTextDocument(filePath)
  await vscode.window.showTextDocument(document)
}

/**
 * Lightweight HTTPS caller for the local bridge.  Mirrors the helper
 * used by `DashboardPanel` so command handlers can hit
 * `/api/context/...` without taking a dependency on the panel.
 */
async function callBridgeApiHttp<T>(
  config: ConfigManager,
  apiPath: string,
  method: "GET" | "POST",
  body?: Record<string, unknown>
): Promise<T | null> {
  const fs = await import("fs")
  const https = await import("https")
  const caCert = config.caCertPath
  const caData = fs.existsSync(caCert) ? fs.readFileSync(caCert) : undefined
  const payload = body ? JSON.stringify(body) : ""

  return new Promise<T | null>((resolve, reject) => {
    const options: import("https").RequestOptions = {
      hostname: "localhost",
      port: config.port,
      path: apiPath,
      method,
      ca: caData,
      rejectUnauthorized: !!caData,
      timeout: 30_000,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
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

/**
 * Register all extension commands.
 */
export function registerCommands(
  context: vscode.ExtensionContext,
  bridge: BridgeManager,
  config: ConfigManager,
  cert: CertManager,
  network: NetworkManager,
  updater: ExtensionUpdateService
): void {
  const cursorChecksums = new CursorChecksumsService()
  const cursorPatch = new CursorPatchService(logger)
  const cursorPatchManager = new CursorPatchManagerService()

  const promptReloadAfterForwardingEnabled = async (): Promise<void> => {
    if (context.globalState.get<boolean>(STATE.FORWARDING_RELOAD_PROMPTED)) {
      return
    }

    const becameActive = await network.waitForForwardingActive()
    if (!becameActive) return

    await context.globalState.update(STATE.FORWARDING_RELOAD_PROMPTED, true)

    const action = await vscode.window.showInformationMessage(
      t("forwarding.enabledRestart"),
      t("forwarding.action.quit"),
      t("setup.action.later")
    )

    if (action === t("forwarding.action.quit")) {
      await vscode.commands.executeCommand("workbench.action.quit")
    }
  }

  // ── Server lifecycle ──────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.START_SERVER, async () => {
      // Start only manages the bridge process. Cursor IDE connection is
      // controlled from the API tab, so the service can run purely as a relay.
      await bridge.start()
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.STOP_SERVER, async () => {
      // Stop only manages the bridge process. Forwarding stays under the
      // user's control via the API tab toggle and is not auto-disabled here.
      await bridge.stop()
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.RESTART_SERVER, async () => {
      await bridge.restart()
    })
  )

  // ── Cursor patch helpers ─────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.APPLY_CURSOR_CHECKSUMS, async () => {
      const result = cursorChecksums.apply()
      if (!result.success) {
        const detail = result.errors.join("; ") || t("checksums.unknownError")
        void vscode.window.showErrorMessage(
          tFmt("checksums.failed", { detail })
        )
        return
      }

      const message =
        result.updated > 0
          ? tFmt("checksums.updated", { count: result.updated })
          : t("checksums.alreadyMatched")
      const action = await vscode.window.showInformationMessage(
        message,
        t("forwarding.action.quit"),
        t("setup.action.later")
      )
      if (action === t("forwarding.action.quit")) {
        await vscode.commands.executeCommand("workbench.action.quit")
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.APPLY_CURSOR_BRIDGE_ENDPOINT_PATCH,
      async () => {
        const result = cursorPatch.applyBridgeEndpointPatch(config.port)
        if (!result.success) {
          const detail = result.errors.join("; ") || t("checksums.unknownError")
          void vscode.window.showErrorMessage(
            tFmt("patches.bridgeEndpointFailed", { detail })
          )
          return
        }

        await vscode.workspace
          .getConfiguration("agentVibes")
          .update(
            "trafficMode",
            "cursorPatch",
            vscode.ConfigurationTarget.Global
          )

        const status = cursorPatch.getBridgeEndpointPatchStatus(config.port, {
          force: true,
        })
        cursorPatchManager.recordBridgeEndpointPatchSuccess(status)

        let message =
          result.restartRequired === true
            ? t("patches.bridgeEndpointApplied")
            : result.applied > 0
              ? t("patches.bridgeEndpointRepaired")
              : t("patches.bridgeEndpointAlreadyApplied")
        if (result.checksumUpdated > 0) {
          message +=
            " " +
            tFmt("patches.checksumsAutoUpdated", {
              count: result.checksumUpdated,
            })
        }

        if (result.restartRequired === true) {
          const action = await vscode.window.showInformationMessage(
            message,
            t("forwarding.action.quit"),
            t("setup.action.later")
          )
          if (action === t("forwarding.action.quit")) {
            await vscode.commands.executeCommand("workbench.action.quit")
          }
        } else {
          void vscode.window.showInformationMessage(message)
        }
      }
    )
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.DISABLE_CURSOR_BRIDGE_ENDPOINT_PATCH,
      async () => {
        const result = cursorPatch.disableBridgeEndpointPatch()
        if (!result.success) {
          const detail = result.errors.join("; ") || t("checksums.unknownError")
          void vscode.window.showErrorMessage(
            tFmt("patches.bridgeEndpointFailed", { detail })
          )
          return
        }

        await vscode.workspace
          .getConfiguration("agentVibes")
          .update("trafficMode", "manual", vscode.ConfigurationTarget.Global)

        cursorPatchManager.clearBridgeEndpointPatchRecord()

        let message = t("patches.bridgeEndpointDisabled")
        if (result.checksumUpdated > 0) {
          message +=
            " " +
            tFmt("patches.checksumsAutoUpdated", {
              count: result.checksumUpdated,
            })
        }

        if (result.restartRequired === true || result.applied > 0) {
          const action = await vscode.window.showInformationMessage(
            message,
            t("forwarding.action.quit"),
            t("setup.action.later")
          )
          if (action === t("forwarding.action.quit")) {
            await vscode.commands.executeCommand("workbench.action.quit")
          }
        } else {
          void vscode.window.showInformationMessage(message)
        }
      }
    )
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.APPLY_CURSOR_IDLE_KILLER_PATCH,
      async () => {
        const result = cursorPatch.applyIdleExtensionHostKillerPatch()
        if (!result.success) {
          const detail = result.errors.join("; ") || t("checksums.unknownError")
          void vscode.window.showErrorMessage(
            tFmt("patches.idleKillerFailed", { detail })
          )
          return
        }

        await vscode.workspace
          .getConfiguration("agentVibes")
          .update(
            "idleExtensionHostKillerEnabled",
            true,
            vscode.ConfigurationTarget.Global
          )

        let message =
          result.applied > 0
            ? t("patches.idleKillerApplied")
            : t("patches.idleKillerAlreadyApplied")
        if (result.checksumUpdated > 0) {
          message +=
            " " +
            tFmt("patches.checksumsAutoUpdated", {
              count: result.checksumUpdated,
            })
        }

        const action = await vscode.window.showInformationMessage(
          message,
          t("forwarding.action.quit"),
          t("setup.action.later")
        )
        if (action === t("forwarding.action.quit")) {
          await vscode.commands.executeCommand("workbench.action.quit")
        }
      }
    )
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.DISABLE_CURSOR_IDLE_KILLER_PATCH,
      async () => {
        const result = cursorPatch.disableIdleExtensionHostKillerPatch()
        if (!result.success) {
          const detail = result.errors.join("; ") || t("checksums.unknownError")
          void vscode.window.showErrorMessage(
            tFmt("patches.idleKillerFailed", { detail })
          )
          return
        }

        await vscode.workspace
          .getConfiguration("agentVibes")
          .update(
            "idleExtensionHostKillerEnabled",
            false,
            vscode.ConfigurationTarget.Global
          )

        let message = t("patches.idleKillerDisabled")
        if (result.checksumUpdated > 0) {
          message +=
            " " +
            tFmt("patches.checksumsAutoUpdated", {
              count: result.checksumUpdated,
            })
        }

        if (result.restartRequired === true || result.applied > 0) {
          const action = await vscode.window.showInformationMessage(
            message,
            t("forwarding.action.quit"),
            t("setup.action.later")
          )
          if (action === t("forwarding.action.quit")) {
            await vscode.commands.executeCommand("workbench.action.quit")
          }
        } else {
          void vscode.window.showInformationMessage(message)
        }
      }
    )
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.ENABLE_AGENT_INPUT_DOCK_PATCH,
      async () => {
        const result = cursorPatch.applyAgentInputDockPatch()
        if (!result.success) {
          const detail = result.errors.join("; ") || t("checksums.unknownError")
          void vscode.window.showErrorMessage(
            tFmt("patches.agentInputDockFailed", { detail })
          )
          return
        }

        await vscode.workspace
          .getConfiguration("agentVibes")
          .update(
            "agentInputDockEnabled",
            true,
            vscode.ConfigurationTarget.Global
          )

        let message =
          result.applied > 0
            ? t("patches.agentInputDockApplied")
            : t("patches.agentInputDockAlreadyApplied")
        if (result.checksumUpdated > 0) {
          message +=
            " " +
            tFmt("patches.checksumsAutoUpdated", {
              count: result.checksumUpdated,
            })
        }

        if (result.restartRequired === true) {
          const action = await vscode.window.showInformationMessage(
            message,
            t("forwarding.action.quit"),
            t("setup.action.later")
          )
          if (action === t("forwarding.action.quit")) {
            await vscode.commands.executeCommand("workbench.action.quit")
          }
        } else {
          void vscode.window.showInformationMessage(message)
        }
      }
    )
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.DISABLE_AGENT_INPUT_DOCK_PATCH,
      async () => {
        const result = cursorPatch.disableAgentInputDockPatch()
        if (!result.success) {
          const detail = result.errors.join("; ") || t("checksums.unknownError")
          void vscode.window.showErrorMessage(
            tFmt("patches.agentInputDockFailed", { detail })
          )
          return
        }

        await vscode.workspace
          .getConfiguration("agentVibes")
          .update(
            "agentInputDockEnabled",
            false,
            vscode.ConfigurationTarget.Global
          )

        let message = t("patches.agentInputDockDisabled")
        if (result.checksumUpdated > 0) {
          message +=
            " " +
            tFmt("patches.checksumsAutoUpdated", {
              count: result.checksumUpdated,
            })
        }

        if (result.restartRequired === true) {
          const action = await vscode.window.showInformationMessage(
            message,
            t("forwarding.action.quit"),
            t("setup.action.later")
          )
          if (action === t("forwarding.action.quit")) {
            await vscode.commands.executeCommand("workbench.action.quit")
          }
        } else {
          void vscode.window.showInformationMessage(message)
        }
      }
    )
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.ENABLE_WORKSPACE_CONTROL_PATCH,
      async () => {
        const result = cursorPatch.applyWorkspaceControlPatch()
        if (!result.success) {
          const detail = result.errors.join("; ") || t("checksums.unknownError")
          void vscode.window.showErrorMessage(
            tFmt("patches.workspaceControlFailed", { detail })
          )
          return
        }

        await vscode.workspace
          .getConfiguration("agentVibes")
          .update(
            "workspaceControlEnabled",
            true,
            vscode.ConfigurationTarget.Global
          )

        let message =
          result.applied > 0
            ? t("patches.workspaceControlApplied")
            : t("patches.workspaceControlAlreadyApplied")
        if (result.checksumUpdated > 0) {
          message +=
            " " +
            tFmt("patches.checksumsAutoUpdated", {
              count: result.checksumUpdated,
            })
        }

        if (result.restartRequired === true) {
          const action = await vscode.window.showInformationMessage(
            message,
            t("forwarding.action.quit"),
            t("setup.action.later")
          )
          if (action === t("forwarding.action.quit")) {
            await vscode.commands.executeCommand("workbench.action.quit")
          }
        } else {
          void vscode.window.showInformationMessage(message)
        }
      }
    )
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.DISABLE_WORKSPACE_CONTROL_PATCH,
      async () => {
        const result = cursorPatch.disableWorkspaceControlPatch()
        if (!result.success) {
          const detail = result.errors.join("; ") || t("checksums.unknownError")
          void vscode.window.showErrorMessage(
            tFmt("patches.workspaceControlFailed", { detail })
          )
          return
        }

        await vscode.workspace
          .getConfiguration("agentVibes")
          .update(
            "workspaceControlEnabled",
            false,
            vscode.ConfigurationTarget.Global
          )

        let message = t("patches.workspaceControlDisabled")
        if (result.checksumUpdated > 0) {
          message +=
            " " +
            tFmt("patches.checksumsAutoUpdated", {
              count: result.checksumUpdated,
            })
        }

        if (result.restartRequired === true) {
          const action = await vscode.window.showInformationMessage(
            message,
            t("forwarding.action.quit"),
            t("setup.action.later")
          )
          if (action === t("forwarding.action.quit")) {
            await vscode.commands.executeCommand("workbench.action.quit")
          }
        } else {
          void vscode.window.showInformationMessage(message)
        }
      }
    )
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.APPLY_CURSOR_TRAFFIC_CAPTURE_PATCH,
      async () => {
        const result = cursorPatch.applyTrafficCapturePatch()
        if (!result.success) {
          const detail = result.errors.join("; ") || t("checksums.unknownError")
          void vscode.window.showErrorMessage(
            tFmt("patches.trafficCaptureFailed", { detail })
          )
          return
        }

        let message =
          result.applied > 0
            ? t("patches.trafficCaptureApplied")
            : t("patches.trafficCaptureAlreadyApplied")
        if (result.checksumUpdated > 0) {
          message +=
            " " +
            tFmt("patches.checksumsAutoUpdated", {
              count: result.checksumUpdated,
            })
        }

        if (result.restartRequired === true) {
          const action = await vscode.window.showInformationMessage(
            message,
            t("forwarding.action.quit"),
            t("setup.action.later")
          )
          if (action === t("forwarding.action.quit")) {
            await vscode.commands.executeCommand("workbench.action.quit")
          }
        } else {
          void vscode.window.showInformationMessage(message)
        }
      }
    )
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.DISABLE_CURSOR_TRAFFIC_CAPTURE_PATCH,
      async () => {
        const result = cursorPatch.disableTrafficCapturePatch()
        if (!result.success) {
          const detail = result.errors.join("; ") || t("checksums.unknownError")
          void vscode.window.showErrorMessage(
            tFmt("patches.trafficCaptureFailed", { detail })
          )
          return
        }

        let message = t("patches.trafficCaptureDisabled")
        if (result.checksumUpdated > 0) {
          message +=
            " " +
            tFmt("patches.checksumsAutoUpdated", {
              count: result.checksumUpdated,
            })
        }
        const action = await vscode.window.showInformationMessage(
          message,
          t("forwarding.action.quit"),
          t("setup.action.later")
        )
        if (action === t("forwarding.action.quit")) {
          await vscode.commands.executeCommand("workbench.action.quit")
        }
      }
    )
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.RESET_CURSOR_PATCHES, async () => {
      const result = cursorPatchManager.resetAllPatches()
      if (!result.success) {
        const detail = result.errors.join("; ") || t("checksums.unknownError")
        void vscode.window.showErrorMessage(
          tFmt("patches.resetFailed", { detail })
        )
        return
      }

      // Persist desired-off after files are restored. Reconcile may run from
      // these updates, but the baseline is already clean so it stays a no-op
      // and will not spam a separate "patch disabled" restart prompt.
      const agentVibesConfig = vscode.workspace.getConfiguration("agentVibes")
      await Promise.all([
        agentVibesConfig.update(
          "trafficMode",
          "manual",
          vscode.ConfigurationTarget.Global
        ),
        agentVibesConfig.update(
          "idleExtensionHostKillerEnabled",
          false,
          vscode.ConfigurationTarget.Global
        ),
        agentVibesConfig.update(
          "agentInputDockEnabled",
          false,
          vscode.ConfigurationTarget.Global
        ),
        agentVibesConfig.update(
          "workspaceControlEnabled",
          false,
          vscode.ConfigurationTarget.Global
        ),
      ])

      CursorPatchService.invalidateStatusCache()

      const action = await vscode.window.showInformationMessage(
        tFmt("patches.resetSummary", { count: result.restored }),
        t("forwarding.action.quit"),
        t("setup.action.later")
      )
      if (action === t("forwarding.action.quit")) {
        await vscode.commands.executeCommand("workbench.action.quit")
      }
    })
  )

  // ── Credential sync ───────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.SYNC_ANTIGRAVITY_IDE, async () => {
      const sync = new AccountSyncService(logger)
      try {
        if (!bridge.isRunning) {
          await bridge.start()
        }

        const result = await sync.syncToBridge(config)
        void vscode.window.showInformationMessage(
          tFmt("sync.antigravityIde.success", { email: result.email })
        )
      } catch (err) {
        logger.error("Failed to sync Antigravity IDE credentials", err)
        vscode.window.showErrorMessage(
          tFmt("sync.antigravityIde.failed", {
            message: err instanceof Error ? err.message : String(err),
          })
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.SYNC_ANTIGRAVITY_TOOLS, async () => {
      try {
        const fs = await import("fs")
        const path = await import("path")
        const os = await import("os")

        const toolsDir = path.join(os.homedir(), ".antigravity_tools")
        const indexPath = path.join(toolsDir, "accounts.json")
        const accountsDir = path.join(toolsDir, "accounts")

        if (!fs.existsSync(indexPath)) {
          vscode.window.showErrorMessage(t("sync.antigravityTools.notFound"))
          return
        }

        const index = JSON.parse(fs.readFileSync(indexPath, "utf-8")) as {
          accounts?: Array<{ id?: string }>
        }
        if (!Array.isArray(index.accounts) || index.accounts.length === 0) {
          vscode.window.showWarningMessage(t("sync.antigravityTools.empty"))
          return
        }

        const loaded: Record<string, unknown>[] = []

        for (const entry of index.accounts) {
          const accountPath = path.join(accountsDir, `${entry.id}.json`)
          if (!fs.existsSync(accountPath)) continue

          try {
            const file = JSON.parse(fs.readFileSync(accountPath, "utf-8")) as {
              email?: string
              token?: {
                access_token?: string
                refresh_token?: string
                expiry_timestamp?: number
                project_id?: string
              }
            }
            const token = file.token
            if (!token?.access_token || !token?.refresh_token) continue

            loaded.push({
              email: file.email,
              accessToken: token.access_token,
              refreshToken: token.refresh_token,
              expiresAt: token.expiry_timestamp
                ? new Date(token.expiry_timestamp * 1000).toISOString()
                : undefined,
              quotaProjectId: token.project_id,
            })
          } catch {
            // skip malformed account file
          }
        }

        if (loaded.length === 0) {
          vscode.window.showWarningMessage(t("sync.antigravityTools.invalid"))
          return
        }

        // Write to ~/.agent-vibes/data/antigravity-accounts.json
        // Upsert imported accounts while preserving unmatched existing ones
        const destPath = config.antigravityAccountsPath
        const existing = config.readAccounts(destPath)
        const matchedIndices = new Set<number>()
        const merged = loaded.map((account) => {
          const matchIdx = existing.findIndex(
            (e) => e === findMatchingAntigravityAccount(existing, account)
          )
          if (matchIdx >= 0) matchedIndices.add(matchIdx)
          return mergeAntigravityAccountWithExisting(
            account,
            matchIdx >= 0 ? existing[matchIdx] : undefined
          )
        })
        // Append existing accounts that were not matched by any import
        for (let i = 0; i < existing.length; i++) {
          if (!matchedIndices.has(i)) {
            const unmatched = existing[i]
            if (unmatched) {
              merged.push(unmatched)
            }
          }
        }
        fs.mkdirSync(path.dirname(destPath), { recursive: true })
        fs.writeFileSync(
          destPath,
          JSON.stringify({ accounts: merged }, null, 2)
        )

        logger.info(`Synced ${loaded.length} account(s) from Antigravity Tools`)
        vscode.window.showInformationMessage(
          tFmt("sync.antigravityTools.success", { count: loaded.length })
        )
      } catch (err) {
        logger.error("Failed to sync Antigravity Tools", err)
        vscode.window.showErrorMessage(
          tFmt("sync.antigravityTools.failed", {
            message: err instanceof Error ? err.message : String(err),
          })
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.SYNC_CLAUDE, () => {
      try {
        const result = syncClaudeAccount(config)
        logger.info(result.summary)
        vscode.window.showInformationMessage(
          tFmt("sync.summaryWithDest", {
            summary: result.summary,
            dest: path.basename(result.destinationPath),
          })
        )
      } catch (err) {
        logger.error("Failed to sync Claude credentials", err)
        vscode.window.showErrorMessage(
          tFmt("sync.claude.failed", {
            message: err instanceof Error ? err.message : String(err),
          })
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.SYNC_CODEX, () => {
      try {
        const result = syncCodexAccount(config)
        logger.info(result.summary)
        vscode.window.showInformationMessage(
          tFmt("sync.summaryWithDest", {
            summary: result.summary,
            dest: path.basename(result.destinationPath),
          })
        )
      } catch (err) {
        logger.error("Failed to sync Codex credentials", err)
        vscode.window.showErrorMessage(
          tFmt("sync.codex.failed", {
            message: err instanceof Error ? err.message : String(err),
          })
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.IMPORT_CODEX_CPA_JSONS, async () => {
      try {
        const fs = await import("fs")

        const selected = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: t("sync.cpa.openLabel"),
          filters: {
            JSON: ["json"],
          },
        })

        const selectedPath = selected?.[0]?.fsPath?.trim()
        if (!selectedPath) {
          return
        }

        const sourceStat = fs.statSync(selectedPath)
        const sourceDir = sourceStat.isDirectory()
          ? selectedPath
          : path.dirname(selectedPath)

        const result = importCodexCpaJsonDirectory(config, sourceDir)
        logger.info(result.summary)
        vscode.window.showInformationMessage(
          tFmt("sync.summaryWithDest", {
            summary: result.summary,
            dest: path.basename(result.destinationPath),
          })
        )
      } catch (err) {
        logger.error("Failed to import Codex CPA JSON directory", err)
        vscode.window.showErrorMessage(
          tFmt("sync.cpa.failed", {
            message: err instanceof Error ? err.message : String(err),
          })
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(
      CMD.OPEN_OPENAI_COMPAT_ACCOUNTS,
      async () => {
        try {
          await openJsonFile(config.openaiCompatAccountsPath)
        } catch (err) {
          logger.error("Failed to open OpenAI-compatible accounts file", err)
          vscode.window.showErrorMessage(
            tFmt("file.openOpenAICompatFailed", {
              message: err instanceof Error ? err.message : String(err),
            })
          )
        }
      }
    )
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.OPEN_CLAUDE_API_ACCOUNTS, async () => {
      try {
        await openJsonFile(config.claudeApiAccountsPath)
      } catch (err) {
        logger.error("Failed to open Claude API accounts file", err)
        vscode.window.showErrorMessage(
          tFmt("file.openClaudeApiFailed", {
            message: err instanceof Error ? err.message : String(err),
          })
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.OPEN_KIRO_ACCOUNTS, async () => {
      try {
        await openJsonFile(config.kiroAccountsPath)
      } catch (err) {
        logger.error("Failed to open Kiro accounts file", err)
        vscode.window.showErrorMessage(
          tFmt("file.openKiroFailed", {
            message: err instanceof Error ? err.message : String(err),
          })
        )
      }
    })
  )

  for (const source of ["ide", "cli"] as const) {
    const command = source === "cli" ? CMD.SYNC_KIRO_CLI : CMD.SYNC_KIRO_IDE
    const sourceLabel = source === "cli" ? "Kiro CLI" : "Kiro IDE"
    context.subscriptions.push(
      vscode.commands.registerCommand(command, async () => {
        try {
          if (!bridge.isRunning) {
            await bridge.start()
          }
          const https = await import("https")
          const fs = await import("fs")
          const caPath = config.caCertPath
          const caData = fs.existsSync(caPath)
            ? fs.readFileSync(caPath)
            : undefined

          const body = await new Promise<string>((resolve, reject) => {
            const options: import("https").RequestOptions = {
              hostname: "localhost",
              port: config.port,
              path:
                source === "cli"
                  ? "/api/kiro/sync-cli"
                  : "/api/kiro/sync-local",
              method: "POST",
              ca: caData,
              rejectUnauthorized: !!caData,
              timeout: 15000,
              headers: {
                "Content-Type": "application/json",
                "Content-Length": "2",
              },
            }
            const req = https.request(options, (res) => {
              let responseBody = ""
              res.on("data", (chunk: Buffer) => {
                responseBody += chunk.toString()
              })
              res.on("end", () => {
                if ((res.statusCode ?? 500) >= 400) {
                  reject(
                    new Error(
                      `Kiro sync failed (${res.statusCode}): ${responseBody.slice(0, 200)}`
                    )
                  )
                  return
                }
                resolve(responseBody)
              })
            })
            req.on("error", reject)
            req.setTimeout(15000, () => {
              req.destroy(new Error("Kiro sync request timed out"))
            })
            req.write("{}")
            req.end()
          })

          const result = JSON.parse(body) as {
            synced: boolean
            imported: number
            accountCount: number
            error?: string
          }
          if (result.error) {
            vscode.window.showErrorMessage(
              tFmt("sync.kiro.failed", {
                source: sourceLabel,
                message: result.error,
              })
            )
          } else if (result.synced && result.imported) {
            vscode.window.showInformationMessage(
              tFmt("sync.kiro.success", {
                source: sourceLabel,
                count: result.imported,
                total: result.accountCount,
              })
            )
          } else {
            vscode.window.showWarningMessage(
              t(source === "cli" ? "sync.kiro.cliEmpty" : "sync.kiro.ideEmpty")
            )
          }
        } catch (err) {
          logger.error(`Failed to sync ${sourceLabel} credentials`, err)
          vscode.window.showErrorMessage(
            tFmt("sync.kiro.failed", {
              source: sourceLabel,
              message: err instanceof Error ? err.message : String(err),
            })
          )
        }
      })
    )
  }

  // ── SSL certificates ──────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.GENERATE_CERT, async () => {
      try {
        // Step 1: Generate certificates (pure JS, no sudo)
        cert.generateCertificates()
        logger.info("SSL certificates generated")

        // Step 2: Check if trust is FULLY configured (both system + Node.js)
        const nodeCaOk = CertTrustService.isNodeCaConfigured(config.caCertPath)
        const systemTrustOk = CertTrustService.isCaTrustedMacOS(
          config.caCertPath
        )

        if (nodeCaOk && systemTrustOk) {
          vscode.window.showInformationMessage(t("cert.alreadyTrusted"))
          return
        }

        // Step 3: Offer one-click trust setup
        const action = await vscode.window.showInformationMessage(
          t("cert.generated.prompt"),
          t("cert.action.trust"),
          t("cert.action.skip")
        )

        if (action === t("cert.action.trust")) {
          const scriptPath = CertTrustService.generateTrustScript(
            config.caCertPath
          )
          if (process.platform === "win32") {
            // Windows: Run PowerShell script elevated
            executePrivileged(
              `powershell -ExecutionPolicy Bypass -File "${scriptPath}"`,
              t("terminal.trustCa")
            )
          } else {
            executePrivileged(scriptPath, t("terminal.trustCa"))
          }
        }
      } catch (err) {
        logger.error("Failed to generate certificates", err)
        vscode.window.showErrorMessage(
          tFmt("cert.failed", {
            message: err instanceof Error ? err.message : String(err),
          })
        )
      }
    })
  )

  // ── TCP relay forwarding ─────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.ENABLE_FORWARDING, () => {
      if (network.isForwardingActive()) {
        vscode.window.showInformationMessage(t("forwarding.alreadyActive"))
        return
      }

      void vscode.workspace
        .getConfiguration("agentVibes")
        .update(
          "trafficMode",
          "systemForwarding",
          vscode.ConfigurationTarget.Global
        )
      executePrivileged(
        network.getEnableCommand(),
        t("terminal.enableForwarding")
      )
      void promptReloadAfterForwardingEnabled()
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.DISABLE_FORWARDING, () => {
      executePrivileged(
        network.getDisableCommand(),
        t("terminal.disableForwarding")
      )
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.FORWARDING_STATUS, () => {
      const forwarding = network.getForwardingStatus()
      const loopbackSummary =
        forwarding.hasLoopbackAlias === null
          ? ""
          : tFmt("forwarding.loopbackSuffix", {
              flag: forwarding.hasLoopbackAlias ? "✓" : "✗",
            })
      vscode.window.showInformationMessage(
        tFmt("forwarding.statusLine", {
          state: forwarding.active
            ? t("forwarding.state.active")
            : t("forwarding.state.inactive"),
          hosts: forwarding.hasHosts ? "✓" : "✗",
          loopback: loopbackSummary,
          backendLabel: forwarding.backendLabel,
          backend: forwarding.backendConfigured ? "✓" : "✗",
        })
      )
    })
  )

  // ── Utility commands ──────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.OPEN_DASHBOARD, () => {
      DashboardPanel.createOrShow(context.extensionUri, config, bridge, network)
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.COMPACT_CURRENT_SESSION, async () => {
      if (!bridge.isRunning) {
        vscode.window.showWarningMessage(
          t("compact.bridgeNotRunning") || "Agent Vibes bridge is not running."
        )
        return
      }
      try {
        const sessions = await callBridgeApiHttp<{
          sessions?: Array<{
            conversationId: string
            model?: string
            messageCount?: number
            transcriptRecordCount?: number
            compactionEpoch?: number
            activeCompactionId?: string
            lastActivityAt?: string
          }>
        }>(config, "/api/context/sessions", "GET")
        const list = sessions?.sessions ?? []
        if (list.length === 0) {
          vscode.window.showInformationMessage(
            t("compact.noSessions") || "No active Cursor sessions to compact."
          )
          return
        }
        const picked = await vscode.window.showQuickPick(
          list.map((session) => ({
            label: session.conversationId,
            description: session.model || "",
            detail: `messages=${session.messageCount ?? 0} · records=${
              session.transcriptRecordCount ?? 0
            } · epoch=${session.compactionEpoch ?? 0}`,
            conversationId: session.conversationId,
          })),
          {
            placeHolder:
              t("compact.pickSession") || "Select a session to compact now",
          }
        )
        if (!picked) return
        const result = await callBridgeApiHttp<{
          applied?: boolean
          archivedMessageCount?: number
          summaryTokenCount?: number
          estimatedTokens?: number
          reason?: string
        }>(config, "/api/context/compact", "POST", {
          conversationId: picked.conversationId,
        })
        if (result?.applied) {
          vscode.window.showInformationMessage(
            tFmt("compact.applied", {
              archived: String(result.archivedMessageCount ?? 0),
              summary: String(result.summaryTokenCount ?? 0),
            }) || `Compacted ${result.archivedMessageCount ?? 0} messages.`
          )
        } else {
          vscode.window.showInformationMessage(
            t("compact.noProgress") ||
              "No compaction was needed for this session."
          )
        }
      } catch (err) {
        logger.error("Manual compaction failed", err)
        vscode.window.showErrorMessage(
          tFmt("compact.failed", {
            error: err instanceof Error ? err.message : String(err),
          }) ||
            `Compaction failed: ${
              err instanceof Error ? err.message : String(err)
            }`
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.CLEAR_CACHE, async () => {
      if (!bridge.isRunning) {
        const startLabel = t("cacheClear.action.startBridge") || "Start Bridge"
        const choice = await vscode.window.showInformationMessage(
          t("cacheClear.bridgeNotRunning") ||
            "Agent Vibes bridge is not running. Start it before resetting sessions.",
          startLabel
        )
        if (choice === startLabel) {
          await vscode.commands.executeCommand(CMD.START_SERVER)
        }
        return
      }

      const confirmLabel = t("cacheClear.action.confirm") || "Reset Sessions"
      const confirmed = await vscode.window.showInformationMessage(
        t("cacheClear.confirm") ||
          "Reset all bridge-managed Cursor sessions and reload the Cursor window? Existing Cursor chats will no longer resume through Agent Vibes. Running conversations must finish first; start a new Cursor chat after reset.",
        confirmLabel
      )
      if (confirmed !== confirmLabel) {
        return
      }

      // Release the dashboard's pending-command lock now: the bridge
      // request below can take a few seconds for repos with many
      // conversations, but we already have the user's confirmation so
      // the buttons should re-enable immediately.
      DashboardPanel.currentPanel?.sendCommandFinished(CMD.CLEAR_CACHE)

      try {
        const result = await callBridgeApiHttp<{
          ok?: boolean
          clearedLoadedSessions?: number
          clearedPersistedSessions?: number
          clearedToolResultDirs?: number
          warnings?: string[]
        }>(config, "/maintenance/clear-cache", "POST")
        const warnings = result?.warnings ?? []
        if (warnings.length > 0) {
          vscode.window.showWarningMessage(
            tFmt("cacheClear.warning", {
              warning: warnings.join(" "),
            }) || warnings.join(" ")
          )
          return
        }
        const loaded = result?.clearedLoadedSessions ?? 0
        const persisted = result?.clearedPersistedSessions ?? 0
        const dirs = result?.clearedToolResultDirs ?? 0
        let message: string
        if (loaded === 0 && persisted === 0 && dirs === 0) {
          message =
            t("cacheClear.successZero") ||
            "No bridge-managed sessions were present. Reloading Cursor window to clear the current chat surface."
        } else {
          message = tFmt("cacheClear.success", {
            loaded: String(loaded),
            persisted: String(persisted),
            dirs: String(dirs),
          })
        }
        vscode.window.showInformationMessage(message)
        await vscode.commands.executeCommand("workbench.action.reloadWindow")
      } catch (err) {
        logger.error("Session reset failed", err)
        vscode.window.showErrorMessage(
          tFmt("cacheClear.failed", {
            error: err instanceof Error ? err.message : String(err),
          })
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.CHECK_UPDATES, async () => {
      try {
        await updater.checkForUpdates({ userInitiated: true })
      } catch (err) {
        logger.error("Failed to check for extension updates", err)
        vscode.window.showErrorMessage(
          tFmt("update.checkFailed", {
            message: err instanceof Error ? err.message : String(err),
          })
        )
      }
    })
  )

  context.subscriptions.push(
    vscode.commands.registerCommand(CMD.OPEN_CONFIG, () => {
      vscode.commands.executeCommand(
        "workbench.action.openSettings",
        "agentVibes"
      )
    })
  )
}
