import { randomUUID } from "node:crypto";
import { type L2RollingRecap, L2RollingRecapSchema } from "@pa/protocol";
import type Database from "better-sqlite3";

export interface CompactionRecapInput {
  goal: string;
  decisions?: string[];
  state: string;
  artifacts?: string[];
  risks?: string[];
  next?: string[];
  createdAt?: string;
}

export interface RecordCompactionInput {
  sessionId: string;
  channel?: string;
  transcriptJsonl: string;
  recap: CompactionRecapInput;
}

export interface RecordCompactionResult {
  recapId: string;
  ledgerSessionId: string;
  recap: L2RollingRecap;
}

export class L2Compaction {
  constructor(private readonly db: Database.Database) {}

  /**
   * Atomically archive the pre-compaction transcript into l3_sessions and
   * validate + store the L2RollingRecap linked by ledgerSessionId.
   */
  recordCompaction(input: RecordCompactionInput): RecordCompactionResult {
    const now = input.recap.createdAt ?? new Date().toISOString();
    const ledgerSessionId = input.sessionId;
    const validatedRecap = L2RollingRecapSchema.parse({
      ...input.recap,
      ledgerSessionId,
      createdAt: now,
    });
    const recapId = randomUUID();
    const recapJson = JSON.stringify(validatedRecap);
    const summary = `${validatedRecap.goal} — ${validatedRecap.state}`;

    const runAtomic = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO l3_sessions (id, channel, transcript_jsonl, summary, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             channel = COALESCE(excluded.channel, l3_sessions.channel),
             transcript_jsonl = excluded.transcript_jsonl,
             summary = excluded.summary`,
        )
        .run(ledgerSessionId, input.channel ?? null, input.transcriptJsonl, summary, now);

      this.db
        .prepare(
          `INSERT INTO l2_rolling_recaps (id, session_id, recap_json, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(recapId, ledgerSessionId, recapJson, now);
    });

    runAtomic();

    return {
      recapId,
      ledgerSessionId,
      recap: validatedRecap,
    };
  }

  getLatestRecap(): L2RollingRecap | null {
    const row = this.db
      .prepare(
        `SELECT recap_json
         FROM l2_rolling_recaps
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get() as { recap_json: string } | undefined;

    if (!row) {
      return null;
    }

    return L2RollingRecapSchema.parse(JSON.parse(row.recap_json));
  }
}
