import { Injectable } from "@nestjs/common"
import { PersistenceService } from "../../persistence"
import {
  type CodexRealtimeCallResult,
  CodexRealtimeServiceError,
} from "../../llm/openai/codex-voice-call"
import type {
  GptHistoryPolicy,
  GptProvider,
} from "../../llm/shared/gpt-api-contract"

interface CallRecord {
  call_id: string
  provider: GptProvider
  history_policy: GptHistoryPolicy
  account_key: string | null
  conversation_id: string | null
  status: "signaled" | "linked" | "closed" | "cleanup_failed"
  last_error: string | null
  created_at: number
  updated_at: number
}

/** Stores only identifiers for active Codex Realtime voice calls. */
@Injectable()
export class RealtimeCallStore {
  private readonly closing = new Map<string, Promise<Record<string, unknown>>>()

  constructor(private readonly persistence: PersistenceService) {}

  register(
    result: CodexRealtimeCallResult,
    provider: GptProvider,
    policy: GptHistoryPolicy
  ): void {
    const now = Date.now()
    this.persistence
      .prepare(
        "DELETE FROM realtime_calls WHERE status = 'closed' AND updated_at < ?"
      )
      .run(now - 30 * 60_000)
    this.persistence
      .prepare(
        `INSERT INTO realtime_calls (call_id, provider, history_policy, account_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(result.callId, provider, policy, result.accountKey ?? null, now, now)
  }

  private read(id: string): CallRecord {
    const record = this.persistence
      .prepare("SELECT * FROM realtime_calls WHERE call_id = ?")
      .get(id) as unknown as CallRecord | undefined
    if (!record) {
      throw new CodexRealtimeServiceError(
        404,
        "realtime_call_not_found",
        "Unknown realtime call"
      )
    }
    return record
  }

  get(id: string): Record<string, unknown> {
    const call = this.read(id)
    return {
      id: call.call_id,
      object: "realtime.call",
      provider: call.provider,
      history_policy: call.history_policy,
      status: call.status,
      protocol: "codex-realtime-v3",
      data_channel: { label: "oai-events", negotiated: false },
      conversation_id: call.conversation_id,
      created_at: Math.floor(call.created_at / 1000),
      ...(call.last_error
        ? {
            error: {
              code: "realtime_cleanup_failed",
              message: call.last_error,
            },
          }
        : {}),
    }
  }

  async close(id: string): Promise<Record<string, unknown>> {
    const pending = this.closing.get(id)
    if (pending) return pending
    const task = this.closeOnce(id)
    this.closing.set(id, task)
    try {
      return await task
    } finally {
      this.closing.delete(id)
    }
  }

  private closeOnce(id: string): Promise<Record<string, unknown>> {
    const call = this.read(id)
    if (call.status === "closed") return Promise.resolve(this.get(id))
    this.persistence
      .prepare(
        "UPDATE realtime_calls SET status = 'closed', last_error = NULL, updated_at = ? WHERE call_id = ?"
      )
      .run(Date.now(), id)
    return Promise.resolve(this.get(id))
  }
}
