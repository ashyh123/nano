import crypto from "node:crypto";
import { type Database, openSqliteDb } from "@pa/memory";
import {
  type CronActionKind,
  CronActionKindSchema,
  type CronJob,
  CronJobSchema,
} from "@pa/protocol";
import { z } from "zod";

const CRON_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pa_cron_jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  schedule_expr TEXT NOT NULL,
  action_kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  last_status TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pa_cron_jobs_due
  ON pa_cron_jobs(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS pa_cron_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  job_name TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  FOREIGN KEY (job_id) REFERENCES pa_cron_jobs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pa_cron_runs_job
  ON pa_cron_runs(job_id, started_at);
`;

const CronJobRowSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  schedule_expr: z.string().min(1),
  action_kind: CronActionKindSchema,
  payload_json: z.string(),
  enabled: z.number().int(),
  last_run_at: z.string().nullable(),
  next_run_at: z.string().nullable(),
  last_status: z.string().nullable(),
  last_error: z.string().nullable(),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
});

interface ParsedCronField {
  values: Set<number>;
  isWildcard: boolean;
}

const EVERY_MINUTES_RE = /^every:(\d+)m$/;
const EVERY_HOURS_RE = /^every:(\d+)h$/;
const DAILY_RE = /^daily:(\d{2}):(\d{2})$/;
const UINT_RE = /^\d+$/;

function parseCronField(
  raw: string,
  min: number,
  max: number,
  fieldName: string,
  options?: { wrapSevenToZero?: boolean },
): ParsedCronField {
  if (!raw) {
    throw new Error(`Invalid cron field "${fieldName}": empty value`);
  }

  const values = new Set<number>();
  const isWildcard = raw === "*";
  const parts = raw.split(",");

  for (const part of parts) {
    if (!part) {
      throw new Error(`Invalid cron field "${fieldName}": empty list entry in "${raw}"`);
    }

    const slashSegments = part.split("/");
    if (slashSegments.length > 2) {
      throw new Error(`Invalid cron field "${fieldName}": "${part}"`);
    }

    const rangeToken = slashSegments[0] ?? "";
    const stepToken = slashSegments[1];

    let step = 1;
    if (stepToken !== undefined) {
      if (!UINT_RE.test(stepToken)) {
        throw new Error(`Invalid cron step in "${fieldName}": "${part}"`);
      }
      step = Number.parseInt(stepToken, 10);
      if (step <= 0) {
        throw new Error(`Cron step must be positive in "${fieldName}": "${part}"`);
      }
    }

    let start: number;
    let end: number;

    if (rangeToken === "*") {
      start = min;
      end = max;
    } else if (rangeToken.includes("-")) {
      const bounds = rangeToken.split("-");
      if (bounds.length !== 2) {
        throw new Error(`Invalid cron range in "${fieldName}": "${part}"`);
      }
      const startStr = bounds[0] ?? "";
      const endStr = bounds[1] ?? "";
      if (!UINT_RE.test(startStr) || !UINT_RE.test(endStr)) {
        throw new Error(`Invalid cron range in "${fieldName}": "${part}"`);
      }
      start = Number.parseInt(startStr, 10);
      end = Number.parseInt(endStr, 10);
      if (start > end) {
        throw new Error(`Cron range start exceeds end in "${fieldName}": "${part}"`);
      }
    } else {
      if (!UINT_RE.test(rangeToken)) {
        throw new Error(`Invalid cron value in "${fieldName}": "${part}"`);
      }
      start = Number.parseInt(rangeToken, 10);
      end = stepToken !== undefined ? max : start;
    }

    if (start < min || end > max) {
      throw new Error(`Cron value out of range [${min}, ${max}] in "${fieldName}": "${part}"`);
    }

    for (let v = start; v <= end; v += step) {
      values.add(options?.wrapSevenToZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron field "${fieldName}" matched no values: "${raw}"`);
  }

  return { values, isWildcard };
}

/**
 * Computes the next run time strictly after `from` for:
 * - `every:<N>m` (e.g. `every:15m`)
 * - `every:<N>h` (e.g. `every:2h`)
 * - `daily:HH:MM` (local time)
 * - standard 5-field cron (`min hour dom month dow`)
 */
export function computeNextRunAt(expr: string, from: Date): Date {
  if (!(from instanceof Date) || !Number.isFinite(from.getTime())) {
    throw new Error("computeNextRunAt requires a valid Date");
  }

  const trimmed = expr.trim();
  if (!trimmed) {
    throw new Error("Schedule expression must not be empty");
  }

  const everyMinutesMatch = EVERY_MINUTES_RE.exec(trimmed);
  if (everyMinutesMatch) {
    const minutes = Number.parseInt(everyMinutesMatch[1] ?? "", 10);
    if (!Number.isSafeInteger(minutes) || minutes <= 0) {
      throw new Error(`Invalid interval expression "${expr}": minutes must be >= 1`);
    }
    return new Date(from.getTime() + minutes * 60_000);
  }

  const everyHoursMatch = EVERY_HOURS_RE.exec(trimmed);
  if (everyHoursMatch) {
    const hours = Number.parseInt(everyHoursMatch[1] ?? "", 10);
    if (!Number.isSafeInteger(hours) || hours <= 0) {
      throw new Error(`Invalid interval expression "${expr}": hours must be >= 1`);
    }
    return new Date(from.getTime() + hours * 3_600_000);
  }

  const dailyMatch = DAILY_RE.exec(trimmed);
  if (dailyMatch) {
    const hour = Number.parseInt(dailyMatch[1] ?? "", 10);
    const minute = Number.parseInt(dailyMatch[2] ?? "", 10);
    if (hour > 23 || minute > 59) {
      throw new Error(`Invalid daily schedule "${expr}": expected HH in 00-23 and MM in 00-59`);
    }
    const next = new Date(from.getTime());
    next.setHours(hour, minute, 0, 0);
    if (next.getTime() <= from.getTime()) {
      next.setDate(next.getDate() + 1);
    }
    return next;
  }

  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid schedule expression "${expr}": expected every:<N>m, every:<N>h, daily:HH:MM, or 5-field cron`,
    );
  }

  const minuteField = parseCronField(fields[0] ?? "", 0, 59, "minute");
  const hourField = parseCronField(fields[1] ?? "", 0, 23, "hour");
  const domField = parseCronField(fields[2] ?? "", 1, 31, "dom");
  const monthField = parseCronField(fields[3] ?? "", 1, 12, "month");
  const dowField = parseCronField(fields[4] ?? "", 0, 7, "dow", { wrapSevenToZero: true });

  const candidate = new Date(from.getTime());
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  const maxYear = from.getFullYear() + 5;
  let iterations = 0;

  while (candidate.getFullYear() <= maxYear && iterations < 100_000) {
    iterations += 1;

    const month = candidate.getMonth() + 1;
    if (!monthField.values.has(month)) {
      candidate.setMonth(candidate.getMonth() + 1, 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }

    const domMatches = domField.values.has(candidate.getDate());
    const dowMatches = dowField.values.has(candidate.getDay());
    const dayMatches =
      !domField.isWildcard && !dowField.isWildcard
        ? domMatches || dowMatches
        : domMatches && dowMatches;

    if (!dayMatches) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }

    if (!hourField.values.has(candidate.getHours())) {
      candidate.setHours(candidate.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!minuteField.values.has(candidate.getMinutes())) {
      candidate.setMinutes(candidate.getMinutes() + 1, 0, 0);
      continue;
    }

    if (candidate.getTime() <= from.getTime()) {
      candidate.setMinutes(candidate.getMinutes() + 1, 0, 0);
      continue;
    }

    return candidate;
  }

  throw new Error(`No matching run time found for cron expression "${expr}"`);
}

export interface AddCronJobInput {
  name: string;
  scheduleExpr: string;
  actionKind: CronActionKind;
  payload: unknown;
  enabled?: boolean;
  now?: Date;
}

export interface CronRunSummary {
  jobId: string;
  jobName: string;
  status: "completed" | "failed";
  startedAt: string;
  finishedAt: string;
  nextRunAt: string;
  error?: string;
}

export interface CronSchedulerOptions {
  dbPath: string;
  onTrigger: (job: CronJob) => Promise<void> | void;
  pollIntervalMs?: number;
}

function rowToCronJob(raw: unknown): CronJob {
  const row = CronJobRowSchema.parse(raw);
  return CronJobSchema.parse({
    id: row.id,
    name: row.name,
    scheduleExpr: row.schedule_expr,
    actionKind: row.action_kind,
    payloadJson: row.payload_json,
    enabled: row.enabled !== 0,
    lastRunAt: row.last_run_at ?? undefined,
    nextRunAt: row.next_run_at ?? undefined,
    lastStatus: row.last_status ?? undefined,
    lastError: row.last_error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export class CronScheduler {
  private readonly db: Database.Database;
  private readonly onTrigger: (job: CronJob) => Promise<void> | void;
  private readonly defaultPollIntervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private tickInFlight = false;
  private closed = false;

  constructor(options: CronSchedulerOptions) {
    const pollIntervalMs = options.pollIntervalMs ?? 30_000;
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new Error("CronScheduler pollIntervalMs must be a positive number");
    }

    this.db = openSqliteDb(options.dbPath, CRON_SCHEMA_SQL);
    this.onTrigger = options.onTrigger;
    this.defaultPollIntervalMs = pollIntervalMs;
  }

  addJob(input: AddCronJobInput): CronJob {
    const name = input.name.trim();
    if (!name) {
      throw new Error("Cron job name must not be empty");
    }

    const actionKind = CronActionKindSchema.parse(input.actionKind);
    const now = input.now ?? new Date();
    const nextRunAt = computeNextRunAt(input.scheduleExpr, now).toISOString();
    const payloadJson = input.payload === undefined ? "{}" : JSON.stringify(input.payload);
    const enabled = input.enabled ?? true;
    const nowIso = now.toISOString();
    const id = crypto.randomUUID();

    this.db
      .prepare(
        `INSERT INTO pa_cron_jobs (
          id, name, schedule_expr, action_kind, payload_json, enabled,
          last_run_at, next_run_at, last_status, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        name,
        input.scheduleExpr.trim(),
        actionKind,
        payloadJson,
        enabled ? 1 : 0,
        nextRunAt,
        nowIso,
        nowIso,
      );

    return CronJobSchema.parse({
      id,
      name,
      scheduleExpr: input.scheduleExpr.trim(),
      actionKind,
      payloadJson,
      enabled,
      nextRunAt,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  removeJob(name: string): boolean {
    const result = this.db.prepare("DELETE FROM pa_cron_jobs WHERE name = ?").run(name);
    return result.changes > 0;
  }

  setEnabled(name: string, enabled: boolean, now: Date = new Date()): boolean {
    const result = this.db
      .prepare("UPDATE pa_cron_jobs SET enabled = ?, updated_at = ? WHERE name = ?")
      .run(enabled ? 1 : 0, now.toISOString(), name);
    return result.changes > 0;
  }

  listJobs(): CronJob[] {
    const rows = this.db
      .prepare("SELECT * FROM pa_cron_jobs ORDER BY created_at ASC, name ASC")
      .all();
    return rows.map((row) => rowToCronJob(row));
  }

  async tick(now: Date = new Date()): Promise<CronRunSummary[]> {
    if (this.closed || this.tickInFlight) {
      return [];
    }

    this.tickInFlight = true;
    const summaries: CronRunSummary[] = [];

    try {
      const nowIso = now.toISOString();
      const dueRows = this.db
        .prepare(
          `SELECT * FROM pa_cron_jobs
           WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
           ORDER BY next_run_at ASC, name ASC`,
        )
        .all(nowIso);

      const updateJobStmt = this.db.prepare(
        `UPDATE pa_cron_jobs
         SET last_run_at = ?, next_run_at = ?, last_status = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      );
      const insertRunStmt = this.db.prepare(
        `INSERT INTO pa_cron_runs (job_id, job_name, status, error, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );

      for (const rawRow of dueRows) {
        if (this.closed) {
          break;
        }

        const job = rowToCronJob(rawRow);
        const startedAt = nowIso;
        let nextRunAt = job.nextRunAt ?? nowIso;
        let status: "completed" | "failed" = "completed";
        let errorMessage: string | undefined;

        try {
          nextRunAt = computeNextRunAt(job.scheduleExpr, now).toISOString();
          await this.onTrigger(job);
        } catch (err) {
          status = "failed";
          errorMessage = err instanceof Error ? err.message : String(err);
        }

        const finishedAt = new Date().toISOString();
        if (!this.closed) {
          updateJobStmt.run(startedAt, nextRunAt, status, errorMessage ?? null, finishedAt, job.id);
          insertRunStmt.run(job.id, job.name, status, errorMessage ?? null, startedAt, finishedAt);
        }

        summaries.push({
          jobId: job.id,
          jobName: job.name,
          status,
          startedAt,
          finishedAt,
          nextRunAt,
          ...(errorMessage !== undefined ? { error: errorMessage } : {}),
        });
      }

      return summaries;
    } finally {
      this.tickInFlight = false;
    }
  }

  start(pollIntervalMs?: number): void {
    if (this.closed) {
      throw new Error("Cannot start a closed CronScheduler");
    }

    const interval = pollIntervalMs ?? this.defaultPollIntervalMs;
    if (!Number.isFinite(interval) || interval <= 0) {
      throw new Error("CronScheduler pollIntervalMs must be a positive number");
    }

    if (this.timer) {
      if (pollIntervalMs === undefined) {
        return;
      }
      this.stop();
    }

    this.timer = setInterval(() => {
      void this.tick();
    }, interval);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  close(): void {
    this.stop();
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
