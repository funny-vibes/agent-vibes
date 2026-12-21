import { Injectable } from "@nestjs/common"
import { PersistenceService } from "../../persistence"
import { OpenaiCompatService } from "./openai-compat.service"
import { isAbortLikeError } from "../shared/abort-signal"

const FILES_UPLOAD_TIMEOUT_MS = 180_000
const FILES_META_TIMEOUT_MS = 30_000

export class OpenaiFilesError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly param: string | null = null
  ) {
    super(message)
    this.name = "OpenaiFilesError"
  }
}

export interface OpenaiFileUploadInput {
  ownerHash: string
  body: FormData
  signal?: AbortSignal
}

export interface OpenaiFileResolution {
  accountKey?: string
  matchedCount: number
}

interface StoredOpenaiFileRow {
  owner_hash: string
  file_id: string
  account_key: string
}

async function readUpstreamError(
  response: Response,
  fallbackPrefix: string
): Promise<{ message: string; code: string; param: string | null }> {
  const fallback = {
    message: `${fallbackPrefix} returned HTTP ${response.status}`,
    code: "files_upstream_rejected",
    param: null as string | null,
  }
  const raw = await response.text().catch(() => "")
  if (!raw.trim()) return fallback
  try {
    const parsed = JSON.parse(raw) as {
      error?: { message?: unknown; code?: unknown; param?: unknown }
    }
    const err = parsed?.error
    if (err && typeof err === "object") {
      return {
        message:
          typeof err.message === "string" && err.message.trim()
            ? err.message
            : fallback.message,
        code:
          typeof err.code === "string" && err.code.trim()
            ? err.code
            : fallback.code,
        param: typeof err.param === "string" ? err.param : null,
      }
    }
  } catch {
    // Non-JSON upstream error body
  }
  return {
    ...fallback,
    message: raw.slice(0, 400),
  }
}

/**
 * Proxies OpenAI Files API (`/v1/files`) through an OpenAI-compatible API-key
 * account (preferring official `api.openai.com`) and records file-to-account
 * affinity in SQLite so subsequent `/v1/responses` turns referencing those
 * `file_id`s route natively to the exact owning OpenAI account.
 */
@Injectable()
export class OpenaiFilesService {
  constructor(
    private readonly compatible: OpenaiCompatService,
    private readonly persistence: PersistenceService
  ) {}

  async upload(input: OpenaiFileUploadInput): Promise<Record<string, unknown>> {
    input.signal?.throwIfAborted()
    const lease = this.compatible.acquireNativeApiAccount({
      endpoint: "files",
      preferOfficial: true,
      defaultLabel: "OpenAI Files API",
    })
    if (!lease) {
      throw new OpenaiFilesError(
        503,
        "files_account_unavailable",
        "No OpenAI API-key account is configured for /v1/files; Codex OAuth accounts do not provide the Files API"
      )
    }

    const headers = lease.headers(lease.accessToken, false)
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "content-type") delete headers[key]
    }

    try {
      const response = await fetch(lease.endpoint, {
        method: "POST",
        headers,
        body: input.body,
        signal: input.signal
          ? AbortSignal.any([
              input.signal,
              AbortSignal.timeout(FILES_UPLOAD_TIMEOUT_MS),
            ])
          : AbortSignal.timeout(FILES_UPLOAD_TIMEOUT_MS),
        ...(lease.dispatcher ? { dispatcher: lease.dispatcher } : {}),
      } as RequestInit)

      if (!response.ok) {
        const detail = await readUpstreamError(response, "Files API upstream")
        if (
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 429
        ) {
          lease.abandon()
        } else {
          lease.reject(response.status, detail.message)
        }
        throw new OpenaiFilesError(
          response.status,
          detail.code,
          detail.message,
          detail.param
        )
      }

      const data = (await response.json()) as Record<string, unknown>
      if (typeof data.id !== "string" || !data.id.trim()) {
        lease.abandon()
        throw new OpenaiFilesError(
          502,
          "files_invalid_response",
          "Files API upstream returned no file id"
        )
      }

      lease.accept()
      const rawPurpose = input.body.get("purpose")
      this.recordOwnership({
        ownerHash: input.ownerHash,
        fileId: data.id,
        accountKey: lease.accountKey,
        purpose:
          typeof data.purpose === "string"
            ? data.purpose
            : typeof rawPurpose === "string" && rawPurpose.trim()
              ? rawPurpose
              : "user_data",
        filename: typeof data.filename === "string" ? data.filename : null,
        bytes:
          typeof data.bytes === "number" && Number.isFinite(data.bytes)
            ? data.bytes
            : null,
      })
      return data
    } catch (error) {
      lease.abandon()
      if (error instanceof OpenaiFilesError) throw error
      if (input.signal?.aborted || isAbortLikeError(error)) throw error
      throw new OpenaiFilesError(
        502,
        "files_upstream_failed",
        error instanceof Error ? error.message : "Failed to upload file"
      )
    }
  }

  async retrieve(
    ownerHash: string,
    fileId: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    return this.requestFileMetadata("GET", ownerHash, fileId, signal)
  }

  async delete(
    ownerHash: string,
    fileId: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const data = await this.requestFileMetadata(
      "DELETE",
      ownerHash,
      fileId,
      signal
    )
    this.deleteOwnership(ownerHash, fileId)
    return data
  }

  resolveOwningAccountKey(
    ownerHash: string,
    fileIds: readonly string[]
  ): OpenaiFileResolution {
    const uniqueIds = Array.from(
      new Set(fileIds.filter((id) => typeof id === "string" && id.trim()))
    )
    if (uniqueIds.length === 0) {
      return { matchedCount: 0 }
    }

    let resolvedAccountKey: string | undefined
    let matchedCount = 0
    for (const fileId of uniqueIds) {
      const rows = this.lookupRowsByFileId(fileId)
      if (rows.length === 0) continue

      const owned = rows.find((row) => row.owner_hash === ownerHash)
      if (!owned) {
        throw new OpenaiFilesError(
          404,
          "file_not_found",
          `No such file: ${fileId}`,
          "input"
        )
      }
      matchedCount += 1
      if (!resolvedAccountKey) {
        resolvedAccountKey = owned.account_key
      } else if (resolvedAccountKey !== owned.account_key) {
        throw new OpenaiFilesError(
          400,
          "invalid_request_error",
          "Cannot combine files uploaded to different OpenAI accounts in one request",
          "input"
        )
      }
    }

    return {
      accountKey: resolvedAccountKey,
      matchedCount,
    }
  }

  private async requestFileMetadata(
    method: "GET" | "DELETE",
    ownerHash: string,
    fileId: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    signal?.throwIfAborted()
    const resolution = this.resolveOwningAccountKey(ownerHash, [fileId])
    const lease = this.compatible.acquireNativeApiAccount({
      endpoint: `files/${encodeURIComponent(fileId)}`,
      accountKey: resolution.accountKey,
      preferOfficial: true,
      defaultLabel: "OpenAI Files API",
    })
    if (!lease) {
      throw new OpenaiFilesError(
        503,
        "files_account_unavailable",
        resolution.accountKey
          ? "The OpenAI account that owns this file is currently unavailable"
          : "No OpenAI API-key account is configured for /v1/files"
      )
    }

    const headers = lease.headers(lease.accessToken, false)
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "content-type") delete headers[key]
    }

    try {
      const response = await fetch(lease.endpoint, {
        method,
        headers,
        signal: signal
          ? AbortSignal.any([
              signal,
              AbortSignal.timeout(FILES_META_TIMEOUT_MS),
            ])
          : AbortSignal.timeout(FILES_META_TIMEOUT_MS),
        ...(lease.dispatcher ? { dispatcher: lease.dispatcher } : {}),
      } as RequestInit)

      if (!response.ok) {
        const detail = await readUpstreamError(response, "Files API upstream")
        if (
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 429
        ) {
          lease.abandon()
        } else {
          lease.reject(response.status, detail.message)
        }
        throw new OpenaiFilesError(
          response.status,
          detail.code,
          detail.message,
          detail.param
        )
      }

      const data = (await response.json()) as Record<string, unknown>
      lease.accept()
      return data
    } catch (error) {
      lease.abandon()
      if (error instanceof OpenaiFilesError) throw error
      if (signal?.aborted || isAbortLikeError(error)) throw error
      throw new OpenaiFilesError(
        502,
        "files_upstream_failed",
        error instanceof Error ? error.message : "Files API request failed"
      )
    }
  }

  private recordOwnership(record: {
    ownerHash: string
    fileId: string
    accountKey: string
    purpose: string
    filename: string | null
    bytes: number | null
  }): void {
    this.persistence
      .prepare(
        `INSERT OR REPLACE INTO openai_files
          (owner_hash, file_id, account_key, purpose, filename, bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.ownerHash,
        record.fileId,
        record.accountKey,
        record.purpose,
        record.filename,
        record.bytes,
        Date.now()
      )
  }

  private deleteOwnership(ownerHash: string, fileId: string): void {
    this.persistence
      .prepare("DELETE FROM openai_files WHERE owner_hash = ? AND file_id = ?")
      .run(ownerHash, fileId)
  }

  private lookupRowsByFileId(fileId: string): StoredOpenaiFileRow[] {
    return this.persistence
      .prepare(
        "SELECT owner_hash, file_id, account_key FROM openai_files WHERE file_id = ?"
      )
      .all(fileId) as unknown as StoredOpenaiFileRow[]
  }
}
