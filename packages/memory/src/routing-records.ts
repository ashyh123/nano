import { randomUUID } from "node:crypto";
import {
  type RouteOutcome,
  RouteOutcomeSchema,
  type RouteType,
  RouteTypeSchema,
  type RoutingRecord,
  RoutingRecordSchema,
  type WorkerKind,
} from "@pa/protocol";
import type Database from "better-sqlite3";
import { truncateUtf8 } from "./system-prompt-budget.js";

export const DEFAULT_ROUTING_MAX_RECORDS = 1000;
export const ROUTING_PROMPT_SUMMARY_MAX_BYTES = 240;
export const ROUTING_REASON_MAX_BYTES = 240;

function normalizeReason(reason: string): string {
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    return "unspecified";
  }
  const truncated = truncateUtf8(trimmed, ROUTING_REASON_MAX_BYTES).trim();
  return truncated.length > 0 ? truncated : "unspecified";
}

export interface RoutingRecordStoreOptions {
  maxRecords?: number;
}

export interface CreateRoutingRecordInput {
  id?: string;
  sessionId: string;
  channel: string;
  promptSummary: string;
  routeType: RouteType;
  workerKind?: WorkerKind;
  taskId?: string;
  reason: string;
  outcome?: RouteOutcome;
  reworkCount?: number;
  latencyMs?: number;
  createdAt?: string;
  completedAt?: string;
}

export interface UpdateRoutingOutcomeInput {
  outcome: RouteOutcome;
  latencyMs?: number;
  completedAt?: string;
  incrementRework?: boolean;
  reworkCount?: number;
  reason?: string;
  workerKind?: WorkerKind;
  taskId?: string;
}

export interface RoutingRecordStats {
  total: number;
  byRouteType: Record<RouteType, number>;
  byOutcome: Record<RouteOutcome, number>;
  byWorkerKind: Record<string, number>;
  totalReworks: number;
  avgLatencyMs: number | null;
}

interface RoutingRecordRow {
  id: string;
  session_id: string;
  channel: string;
  prompt_summary: string;
  route_type: string;
  worker_kind: string | null;
  task_id: string | null;
  reason: string;
  outcome: string;
  rework_count: number;
  latency_ms: number | null;
  created_at: string;
  completed_at: string | null;
  updated_at: string | null;
}

function mapRoutingRow(row: RoutingRecordRow): RoutingRecord {
  return RoutingRecordSchema.parse({
    id: row.id,
    sessionId: row.session_id,
    channel: row.channel,
    promptSummary: row.prompt_summary,
    routeType: row.route_type,
    workerKind: row.worker_kind ?? undefined,
    taskId: row.task_id ?? undefined,
    reason: row.reason,
    outcome: row.outcome,
    reworkCount: row.rework_count,
    latencyMs: row.latency_ms ?? undefined,
    createdAt: row.created_at,
    completedAt: row.completed_at ?? undefined,
  });
}

function isTerminalOutcome(outcome: RouteOutcome): boolean {
  return outcome === "completed" || outcome === "failed" || outcome === "blocked";
}

function createZeroRecord<T extends string>(keys: readonly T[]): Record<T, number> {
  const result: Record<string, number> = {};
  for (const key of keys) {
    result[key] = 0;
  }
  return result as Record<T, number>;
}

export class RoutingRecordStore {
  readonly maxRecords: number;

  constructor(
    private readonly db: Database.Database,
    options?: RoutingRecordStoreOptions,
  ) {
    const maxRecords = options?.maxRecords ?? DEFAULT_ROUTING_MAX_RECORDS;
    if (!Number.isInteger(maxRecords) || maxRecords < 1) {
      throw new RangeError("maxRecords must be a positive integer");
    }
    this.maxRecords = maxRecords;
  }

  record(input: CreateRoutingRecordInput): RoutingRecord {
    const entry = RoutingRecordSchema.parse({
      id: input.id ?? randomUUID(),
      sessionId: input.sessionId,
      channel: input.channel,
      promptSummary: truncateUtf8(input.promptSummary, ROUTING_PROMPT_SUMMARY_MAX_BYTES),
      routeType: input.routeType,
      workerKind: input.workerKind,
      taskId: input.taskId,
      reason: normalizeReason(input.reason),
      outcome: input.outcome ?? "pending",
      reworkCount: input.reworkCount ?? 0,
      latencyMs: input.latencyMs,
      createdAt: input.createdAt ?? new Date().toISOString(),
      completedAt: input.completedAt,
    });
    const updatedAt = entry.completedAt ?? entry.createdAt;

    const run = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO routing_records (
             id, session_id, channel, prompt_summary, route_type,
             worker_kind, task_id, reason, outcome, rework_count,
             latency_ms, created_at, completed_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.id,
          entry.sessionId,
          entry.channel,
          entry.promptSummary,
          entry.routeType,
          entry.workerKind ?? null,
          entry.taskId ?? null,
          entry.reason,
          entry.outcome,
          entry.reworkCount,
          entry.latencyMs ?? null,
          entry.createdAt,
          entry.completedAt ?? null,
          updatedAt,
        );

      this.db
        .prepare(
          `DELETE FROM routing_records
           WHERE rowid IN (
             SELECT rowid FROM routing_records
             ORDER BY created_at DESC, rowid DESC
             LIMIT -1 OFFSET ?
           )`,
        )
        .run(this.maxRecords);
    });

    run();
    return entry;
  }

  updateOutcome(id: string, update: UpdateRoutingOutcomeInput): RoutingRecord | null {
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }

    const validatedOutcome = RouteOutcomeSchema.parse(update.outcome);
    const nextReworkCount =
      update.reworkCount !== undefined
        ? update.reworkCount
        : update.incrementRework || validatedOutcome === "reworked"
          ? existing.reworkCount + 1
          : existing.reworkCount;

    const shouldUpdateCompletedAt =
      isTerminalOutcome(validatedOutcome) &&
      (!existing.completedAt ||
        (existing.outcome === "blocked" &&
          (validatedOutcome === "completed" || validatedOutcome === "failed")));

    const nextCompletedAt =
      update.completedAt ??
      (shouldUpdateCompletedAt ? new Date().toISOString() : existing.completedAt);

    const updatedAt = update.completedAt ?? new Date().toISOString();

    const updated = RoutingRecordSchema.parse({
      ...existing,
      outcome: validatedOutcome,
      reworkCount: nextReworkCount,
      latencyMs: update.latencyMs ?? existing.latencyMs,
      completedAt: nextCompletedAt,
      reason: update.reason !== undefined ? normalizeReason(update.reason) : existing.reason,
      workerKind: update.workerKind ?? existing.workerKind,
      taskId: update.taskId ?? existing.taskId,
    });

    this.db
      .prepare(
        `UPDATE routing_records
         SET outcome = ?, rework_count = ?, latency_ms = ?, completed_at = ?,
             reason = ?, worker_kind = ?, task_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        updated.outcome,
        updated.reworkCount,
        updated.latencyMs ?? null,
        updated.completedAt ?? null,
        updated.reason,
        updated.workerKind ?? null,
        updated.taskId ?? null,
        updatedAt,
        id,
      );

    return updated;
  }

  updateByTaskId(taskId: string, update: UpdateRoutingOutcomeInput): RoutingRecord | null {
    const row = this.db
      .prepare(
        `SELECT id FROM routing_records
         WHERE task_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(taskId) as { id: string } | undefined;

    if (!row) {
      return null;
    }
    return this.updateOutcome(row.id, update);
  }

  getById(id: string): RoutingRecord | null {
    const row = this.db.prepare("SELECT * FROM routing_records WHERE id = ?").get(id) as
      | RoutingRecordRow
      | undefined;
    return row ? mapRoutingRow(row) : null;
  }

  listRecent(limit: number = 50): RoutingRecord[] {
    const safeLimit = Math.max(1, limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM routing_records
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(safeLimit) as RoutingRecordRow[];
    return rows.map(mapRoutingRow);
  }

  listSince(afterIso: string, limit: number = 50): RoutingRecord[] {
    const safeLimit = Math.max(1, limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM routing_records
         WHERE COALESCE(updated_at, completed_at, created_at) > ?
         ORDER BY COALESCE(updated_at, completed_at, created_at) DESC, rowid DESC
         LIMIT ?`,
      )
      .all(afterIso, safeLimit) as RoutingRecordRow[];
    return rows.map(mapRoutingRow);
  }

  getStats(sinceIso?: string): RoutingRecordStats {
    const rows = sinceIso
      ? (this.db
          .prepare("SELECT * FROM routing_records WHERE created_at > ?")
          .all(sinceIso) as RoutingRecordRow[])
      : (this.db.prepare("SELECT * FROM routing_records").all() as RoutingRecordRow[]);

    const byRouteType = createZeroRecord(RouteTypeSchema.options);
    const byOutcome = createZeroRecord(RouteOutcomeSchema.options);
    const byWorkerKind: Record<string, number> = {};
    let totalReworks = 0;
    let latencySum = 0;
    let latencyCount = 0;

    for (const row of rows) {
      const routeType = row.route_type as RouteType;
      if (routeType in byRouteType) {
        byRouteType[routeType]++;
      }
      const outcome = row.outcome as RouteOutcome;
      if (outcome in byOutcome) {
        byOutcome[outcome]++;
      }
      if (row.worker_kind) {
        byWorkerKind[row.worker_kind] = (byWorkerKind[row.worker_kind] ?? 0) + 1;
      }
      totalReworks += row.rework_count;
      if (row.latency_ms !== null) {
        latencySum += row.latency_ms;
        latencyCount++;
      }
    }

    return {
      total: rows.length,
      byRouteType,
      byOutcome,
      byWorkerKind,
      totalReworks,
      avgLatencyMs: latencyCount > 0 ? latencySum / latencyCount : null,
    };
  }
}
