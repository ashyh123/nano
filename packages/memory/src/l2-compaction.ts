import { randomUUID } from "node:crypto";
import { type L2RollingRecap, L2RollingRecapSchema } from "@pa/protocol";
import type { Database } from "./db.js";
import { MemoryWriteBoundError } from "./l1-right-brain.js";
import { containsForbiddenPromptMarker } from "./system-prompt-budget.js";

function assertNoForbiddenPromptMarker(label: string, value: string): void {
  if (containsForbiddenPromptMarker(value)) {
    throw new MemoryWriteBoundError(
      "FORBIDDEN_PROMPT_MARKER",
      `Forbidden prompt marker detected in L2 recap ${label}`,
    );
  }
}

export interface CompactionRecapInput {
  goal: string;
  decisions?: string[];
  state: string;
  artifacts?: string[];
  risks?: string[];
  deadEnds?: string[];
  next?: string[];
  createdAt?: string;
}

export interface RecordCompactionInput {
  sessionId: string;
  sessionKey?: string;
  channel?: string;
  transcriptJsonl: string;
  recap: CompactionRecapInput;
}

export interface SaveRecapInput {
  sessionId: string;
  sessionKey?: string;
  recap: CompactionRecapInput;
}

export interface SaveRecapResult {
  recapId: string;
  ledgerSessionId: string;
  sessionKey: string;
  recap: L2RollingRecap;
}

export interface RecordCompactionResult {
  recapId: string;
  ledgerSessionId: string;
  sessionKey: string;
  recap: L2RollingRecap;
}

export interface GetLatestRecapOptions {
  fallbackToGlobal?: boolean;
}

export class L2Compaction {
  constructor(private readonly db: Database.Database) {}

  private validateAndBuildRecap(
    sessionId: string,
    recap: CompactionRecapInput,
  ): { createdAt: string; validatedRecap: L2RollingRecap; recapJson: string } {
    const now = recap.createdAt ?? new Date().toISOString();
    const validatedRecap = L2RollingRecapSchema.parse({
      ...recap,
      ledgerSessionId: sessionId,
      createdAt: now,
    });

    assertNoForbiddenPromptMarker("goal", validatedRecap.goal);
    assertNoForbiddenPromptMarker("state", validatedRecap.state);
    for (const item of validatedRecap.decisions) {
      assertNoForbiddenPromptMarker("decisions", item);
    }
    for (const item of validatedRecap.artifacts) {
      assertNoForbiddenPromptMarker("artifacts", item);
    }
    for (const item of validatedRecap.risks) {
      assertNoForbiddenPromptMarker("risks", item);
    }
    for (const item of validatedRecap.deadEnds) {
      assertNoForbiddenPromptMarker("deadEnds", item);
    }
    for (const item of validatedRecap.next) {
      assertNoForbiddenPromptMarker("next", item);
    }

    return {
      createdAt: now,
      validatedRecap,
      recapJson: JSON.stringify(validatedRecap),
    };
  }

  /**
   * Validate and store an L2RollingRecap linked by sessionId and optional sessionKey
   * (defaults to sessionId).
   */
  saveRecap(input: SaveRecapInput): SaveRecapResult {
    const ledgerSessionId = input.sessionId;
    const sessionKey = input.sessionKey?.trim() || ledgerSessionId;
    const { createdAt, validatedRecap, recapJson } = this.validateAndBuildRecap(
      ledgerSessionId,
      input.recap,
    );
    const recapId = randomUUID();

    this.db
      .prepare(
        `INSERT INTO l2_rolling_recaps (id, session_id, session_key, recap_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(recapId, ledgerSessionId, sessionKey, recapJson, createdAt);

    return {
      recapId,
      ledgerSessionId,
      sessionKey,
      recap: validatedRecap,
    };
  }

  /**
   * Atomically archive the pre-compaction transcript into l3_sessions and
   * validate + store the L2RollingRecap linked by ledgerSessionId and sessionKey.
   */
  recordCompaction(input: RecordCompactionInput): RecordCompactionResult {
    const ledgerSessionId = input.sessionId;
    const sessionKey = input.sessionKey?.trim() || ledgerSessionId;
    const { createdAt, validatedRecap, recapJson } = this.validateAndBuildRecap(
      ledgerSessionId,
      input.recap,
    );
    const recapId = randomUUID();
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
        .run(ledgerSessionId, input.channel ?? null, input.transcriptJsonl, summary, createdAt);

      this.db
        .prepare(
          `INSERT INTO l2_rolling_recaps (id, session_id, session_key, recap_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(recapId, ledgerSessionId, sessionKey, recapJson, createdAt);
    });

    runAtomic();

    return {
      recapId,
      ledgerSessionId,
      sessionKey,
      recap: validatedRecap,
    };
  }

  getLatestRecap(sessionIdOrKey?: string, options?: GetLatestRecapOptions): L2RollingRecap | null {
    const normalizedKey = sessionIdOrKey?.trim();
    if (!normalizedKey) {
      const globalRow = this.db
        .prepare(
          `SELECT recap_json
           FROM l2_rolling_recaps
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get() as { recap_json: string } | undefined;
      return globalRow ? L2RollingRecapSchema.parse(JSON.parse(globalRow.recap_json)) : null;
    }

    const scopedRow = this.db
      .prepare(
        `SELECT recap_json
         FROM l2_rolling_recaps
         WHERE session_key = ? OR session_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(normalizedKey, normalizedKey) as { recap_json: string } | undefined;

    if (scopedRow) {
      return L2RollingRecapSchema.parse(JSON.parse(scopedRow.recap_json));
    }

    if (options?.fallbackToGlobal) {
      const globalRow = this.db
        .prepare(
          `SELECT recap_json
           FROM l2_rolling_recaps
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get() as { recap_json: string } | undefined;
      return globalRow ? L2RollingRecapSchema.parse(JSON.parse(globalRow.recap_json)) : null;
    }

    return null;
  }
}
