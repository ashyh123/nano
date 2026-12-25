import { randomUUID } from "node:crypto";
import {
  type EvalCase,
  type EvalCaseCategory,
  EvalCaseCategorySchema,
  EvalCaseSchema,
  type EvalCaseStatus,
  EvalCaseStatusSchema,
  type EvalRun,
  EvalRunSchema,
} from "@pa/protocol";
import type Database from "better-sqlite3";

const IMPLICIT_CORRECTION_REGEX =
  /不对|重来|不是这个|你记错了|记错了|错了|搞错了|不是这样|重新做|再查一遍|再做一遍|\bre-?do\b|\bthat's wrong\b|\bthats wrong\b|\byou remembered wrong\b|\bnot this one\b|\btry again\b|\byou got it wrong\b|\bwrong answer\b/i;

export interface RecordFeedbackSignalInput {
  category: EvalCaseCategory;
  signalType: string;
  sourceSessionId?: string;
  sourceTraceId?: string;
  input: string;
  expected?: string;
  antiPattern?: string;
  now?: string;
}

export interface ImplicitCorrectionDetection {
  matched: boolean;
  pattern?: string;
}

export interface ListEvalCasesOptions {
  status?: EvalCaseStatus;
  category?: EvalCaseCategory;
  limit?: number;
}

export interface EvalCaseCounts {
  candidate: number;
  active: number;
  retired: number;
  total: number;
}

export type OfflineRecallFn = (query: string, evalCase: EvalCase) => string[] | Promise<string[]>;

export interface OfflineRecallCaseResult {
  caseId: string;
  passed: boolean;
  matchedItem?: string;
}

export interface OfflineRecallEvalResult {
  run: EvalRun;
  l1RecallAt5: number;
  total: number;
  passed: number;
  results: OfflineRecallCaseResult[];
}

interface EvalCaseRow {
  id: string;
  category: string;
  status: string;
  signal_type: string;
  source_session_id: string | null;
  source_trace_id: string | null;
  input: string;
  expected: string | null;
  anti_pattern: string | null;
  created_at: string;
  updated_at: string;
}

interface EvalRunRow {
  id: string;
  l1_recall_at_5: number;
  total: number;
  passed: number;
  details_json: string | null;
  created_at: string;
}

function mapEvalCaseRow(row: EvalCaseRow): EvalCase {
  return EvalCaseSchema.parse({
    id: row.id,
    category: row.category,
    status: row.status,
    signalType: row.signal_type,
    sourceSessionId: row.source_session_id ?? undefined,
    sourceTraceId: row.source_trace_id ?? undefined,
    input: row.input,
    expected: row.expected ?? undefined,
    antiPattern: row.anti_pattern ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function mapEvalRunRow(row: EvalRunRow): EvalRun {
  return EvalRunSchema.parse({
    id: row.id,
    l1RecallAt5: row.l1_recall_at_5,
    total: row.total,
    passed: row.passed,
    detailsJson: row.details_json ?? undefined,
    createdAt: row.created_at,
  });
}

/**
 * Feedback capture & offline recall evaluation flywheel backed by `eval_cases` and `eval_runs`.
 */
export class EvalFlywheel {
  constructor(private readonly db: Database.Database) {}

  detectImplicitCorrection(userMessage: string): ImplicitCorrectionDetection {
    const trimmed = userMessage.trim();
    if (!trimmed) {
      return { matched: false };
    }
    const match = IMPLICIT_CORRECTION_REGEX.exec(trimmed);
    if (!match) {
      return { matched: false };
    }
    return { matched: true, pattern: match[0] };
  }

  recordFeedbackSignal(input: RecordFeedbackSignalInput): EvalCase {
    const category = EvalCaseCategorySchema.parse(input.category);
    const now = input.now ?? new Date().toISOString();
    const id = `eval_${randomUUID()}`;

    const record = EvalCaseSchema.parse({
      id,
      category,
      status: "candidate",
      signalType: input.signalType,
      sourceSessionId: input.sourceSessionId,
      sourceTraceId: input.sourceTraceId,
      input: input.input,
      expected: input.expected,
      antiPattern: input.antiPattern,
      createdAt: now,
      updatedAt: now,
    });

    this.db
      .prepare(
        `INSERT INTO eval_cases (
           id, category, status, signal_type, source_session_id, source_trace_id,
           input, expected, anti_pattern, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.category,
        record.status,
        record.signalType,
        record.sourceSessionId ?? null,
        record.sourceTraceId ?? null,
        record.input,
        record.expected ?? null,
        record.antiPattern ?? null,
        record.createdAt,
        record.updatedAt,
      );

    return record;
  }

  listCases(options?: ListEvalCasesOptions): EvalCase[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (options?.status) {
      clauses.push("status = ?");
      params.push(EvalCaseStatusSchema.parse(options.status));
    }
    if (options?.category) {
      clauses.push("category = ?");
      params.push(EvalCaseCategorySchema.parse(options.category));
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, options?.limit ?? 100);
    const rows = this.db
      .prepare(
        `SELECT id, category, status, signal_type, source_session_id, source_trace_id,
                input, expected, anti_pattern, created_at, updated_at
         FROM eval_cases
         ${where}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...params, limit) as EvalCaseRow[];

    return rows.map(mapEvalCaseRow);
  }

  updateCaseStatus(
    id: string,
    status: EvalCaseStatus,
    now: string = new Date().toISOString(),
  ): EvalCase | null {
    const nextStatus = EvalCaseStatusSchema.parse(status);
    const info = this.db
      .prepare("UPDATE eval_cases SET status = ?, updated_at = ? WHERE id = ?")
      .run(nextStatus, now, id);
    if (info.changes === 0) {
      return null;
    }

    const row = this.db
      .prepare(
        `SELECT id, category, status, signal_type, source_session_id, source_trace_id,
                input, expected, anti_pattern, created_at, updated_at
         FROM eval_cases
         WHERE id = ?`,
      )
      .get(id) as EvalCaseRow | undefined;

    return row ? mapEvalCaseRow(row) : null;
  }

  getCounts(): EvalCaseCounts {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS cnt FROM eval_cases GROUP BY status")
      .all() as Array<{ status: string; cnt: number }>;

    const counts: EvalCaseCounts = {
      candidate: 0,
      active: 0,
      retired: 0,
      total: 0,
    };
    for (const row of rows) {
      if (row.status === "candidate") {
        counts.candidate = row.cnt;
      } else if (row.status === "active") {
        counts.active = row.cnt;
      } else if (row.status === "retired") {
        counts.retired = row.cnt;
      }
      counts.total += row.cnt;
    }
    return counts;
  }

  async runOfflineRecallEval(recallFn: OfflineRecallFn): Promise<OfflineRecallEvalResult> {
    const rows = this.db
      .prepare(
        `SELECT id, category, status, signal_type, source_session_id, source_trace_id,
                input, expected, anti_pattern, created_at, updated_at
         FROM eval_cases
         WHERE category = 'l1_recall' AND status IN ('active', 'candidate')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as EvalCaseRow[];

    const cases = rows.map(mapEvalCaseRow);
    const results: OfflineRecallCaseResult[] = [];
    let passed = 0;

    for (const evalCase of cases) {
      const recalled = await recallFn(evalCase.input, evalCase);
      const top5 = recalled.slice(0, 5);
      let casePassed = false;
      let matchedItem: string | undefined;

      if (evalCase.expected) {
        const needle = evalCase.expected.toLowerCase();
        const found = top5.find((item) => item.toLowerCase().includes(needle));
        if (found !== undefined) {
          casePassed = true;
          matchedItem = found;
        }
      } else if (evalCase.antiPattern) {
        const badNeedle = evalCase.antiPattern.toLowerCase();
        casePassed = !top5.some((item) => item.toLowerCase().includes(badNeedle));
      } else {
        casePassed = top5.length > 0;
        matchedItem = top5[0];
      }

      if (casePassed) {
        passed += 1;
      }
      results.push({ caseId: evalCase.id, passed: casePassed, matchedItem });
    }

    const total = cases.length;
    const l1RecallAt5 = total > 0 ? passed / total : 0;
    const now = new Date().toISOString();
    const run = EvalRunSchema.parse({
      id: `evalrun_${randomUUID()}`,
      l1RecallAt5,
      total,
      passed,
      detailsJson: JSON.stringify(results),
      createdAt: now,
    });

    this.db
      .prepare(
        `INSERT INTO eval_runs (id, l1_recall_at_5, total, passed, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(run.id, run.l1RecallAt5, run.total, run.passed, run.detailsJson ?? null, run.createdAt);

    return { run, l1RecallAt5, total, passed, results };
  }

  listRuns(limit = 20): EvalRun[] {
    const rows = this.db
      .prepare(
        `SELECT id, l1_recall_at_5, total, passed, details_json, created_at
         FROM eval_runs
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(Math.max(1, limit)) as EvalRunRow[];
    return rows.map(mapEvalRunRow);
  }
}
