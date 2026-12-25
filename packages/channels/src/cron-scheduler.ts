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
const ONCE_PREFIX_RE = /^once:/i;
const RELATIVE_DURATION_RE = /^(?:in:)?((?:\d+h)?(?:\d+m)?(?:\d+s)?)$/i;
const TIME_OF_DAY_RE = /^(?:at:)?(\d{2}):(\d{2})$/i;
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;
const ISO_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|([+-])(\d{2}):?(\d{2}))$/i;
const UINT_RE = /^\d+$/;

function isValidTimeParts(hour: number, minute: number, second: number): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function parseOneShotTimestamp(raw: string): Date {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("One-shot timestamp must not be empty");
  }

  const localMatch = LOCAL_DATETIME_RE.exec(trimmed);
  if (localMatch) {
    const year = Number.parseInt(localMatch[1] ?? "", 10);
    const month = Number.parseInt(localMatch[2] ?? "", 10);
    const day = Number.parseInt(localMatch[3] ?? "", 10);
    const hour = Number.parseInt(localMatch[4] ?? "", 10);
    const minute = Number.parseInt(localMatch[5] ?? "", 10);
    const second = Number.parseInt(localMatch[6] ?? "0", 10);

    if (!isValidTimeParts(hour, minute, second)) {
      throw new Error(`Invalid one-shot timestamp "${raw}"`);
    }

    const parsed = new Date(year, month - 1, day, hour, minute, second, 0);
    if (
      !Number.isFinite(parsed.getTime()) ||
      parsed.getFullYear() !== year ||
      parsed.getMonth() !== month - 1 ||
      parsed.getDate() !== day ||
      parsed.getHours() !== hour ||
      parsed.getMinutes() !== minute ||
      parsed.getSeconds() !== second
    ) {
      throw new Error(`Invalid one-shot timestamp "${raw}"`);
    }
    return parsed;
  }

  const isoMatch = ISO_TZ_RE.exec(trimmed);
  if (isoMatch) {
    const year = Number.parseInt(isoMatch[1] ?? "", 10);
    const month = Number.parseInt(isoMatch[2] ?? "", 10);
    const day = Number.parseInt(isoMatch[3] ?? "", 10);
    const hour = Number.parseInt(isoMatch[4] ?? "", 10);
    const minute = Number.parseInt(isoMatch[5] ?? "", 10);
    const second = Number.parseInt(isoMatch[6] ?? "0", 10);
    const tzToken = isoMatch[7] ?? "";

    if (!isValidTimeParts(hour, minute, second)) {
      throw new Error(`Invalid one-shot timestamp "${raw}"`);
    }

    const dateCheck = new Date(Date.UTC(year, month - 1, day));
    if (
      dateCheck.getUTCFullYear() !== year ||
      dateCheck.getUTCMonth() !== month - 1 ||
      dateCheck.getUTCDate() !== day
    ) {
      throw new Error(`Invalid one-shot timestamp "${raw}"`);
    }

    if (tzToken.toUpperCase() !== "Z") {
      const tzHour = Number.parseInt(isoMatch[9] ?? "", 10);
      const tzMinute = Number.parseInt(isoMatch[10] ?? "", 10);
      if (tzHour > 23 || tzMinute > 59) {
        throw new Error(`Invalid timezone offset in one-shot timestamp "${raw}"`);
      }
    }

    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) {
      throw new Error(`Invalid one-shot timestamp "${raw}"`);
    }
    return new Date(ms);
  }

  throw new Error(`Invalid one-shot timestamp "${raw}"`);
}

export function isOneShotSchedule(expr: string): boolean {
  return ONCE_PREFIX_RE.test(expr.trim());
}

export interface ParsedReminderSchedule {
  scheduleExpr: string;
  oneShot: boolean;
  nextRunAt: Date;
}

/**
 * Parses a reminder schedule expression into a normalized scheduler expression:
 * - Relative durations: `30s`, `10m`, `2h`, `1h30m`, `1h30m15s`, `in:10m` -> `once:<ISO>`
 * - Time of day (local): `at:HH:MM` or `HH:MM` (today if > `now`, else tomorrow) -> `once:<ISO>`
 * - Explicit one-shot: `once:<ISO|YYYY-MM-DD HH:MM>`, `YYYY-MM-DD HH:MM`, or ISO-8601 -> `once:<ISO>`
 * - Recurring: `daily:HH:MM`, `every:<N>m`, `every:<N>h`, or 5-field cron
 */
export function parseReminderSchedule(
  input: string,
  now: Date = new Date(),
): ParsedReminderSchedule {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error("parseReminderSchedule requires a valid Date");
  }

  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Reminder schedule must not be empty");
  }

  const durationMatch = RELATIVE_DURATION_RE.exec(trimmed);
  if (durationMatch?.[1]) {
    const body = durationMatch[1];
    const hours = Number.parseInt(/(\d+)h/i.exec(body)?.[1] ?? "0", 10);
    const minutes = Number.parseInt(/(\d+)m/i.exec(body)?.[1] ?? "0", 10);
    const seconds = Number.parseInt(/(\d+)s/i.exec(body)?.[1] ?? "0", 10);
    const totalSeconds = hours * 3600 + minutes * 60 + seconds;

    if (!Number.isSafeInteger(totalSeconds) || totalSeconds <= 0) {
      throw new Error(`Invalid duration "${input}": must be positive`);
    }

    const next = new Date(now.getTime() + totalSeconds * 1000);
    return {
      scheduleExpr: `once:${next.toISOString()}`,
      oneShot: true,
      nextRunAt: next,
    };
  }

  const timeMatch = TIME_OF_DAY_RE.exec(trimmed);
  if (timeMatch) {
    const hour = Number.parseInt(timeMatch[1] ?? "", 10);
    const minute = Number.parseInt(timeMatch[2] ?? "", 10);
    if (hour > 23 || minute > 59) {
      throw new Error(`Invalid time of day "${input}": expected HH in 00-23 and MM in 00-59`);
    }

    const next = new Date(now.getTime());
    next.setHours(hour, minute, 0, 0);
    if (next.getTime() <= now.getTime()) {
      next.setDate(next.getDate() + 1);
    }

    return {
      scheduleExpr: `once:${next.toISOString()}`,
      oneShot: true,
      nextRunAt: next,
    };
  }

  if (isOneShotSchedule(trimmed)) {
    const target = trimmed.slice(5).trim();
    const next = parseOneShotTimestamp(target);
    if (next.getTime() <= now.getTime()) {
      throw new Error(`One-shot schedule "${input}" must be in the future`);
    }

    return {
      scheduleExpr: `once:${next.toISOString()}`,
      oneShot: true,
      nextRunAt: next,
    };
  }

  if (LOCAL_DATETIME_RE.test(trimmed) || ISO_TZ_RE.test(trimmed)) {
    const next = parseOneShotTimestamp(trimmed);
    if (next.getTime() <= now.getTime()) {
      throw new Error(`One-shot schedule "${input}" must be in the future`);
    }

    return {
      scheduleExpr: `once:${next.toISOString()}`,
      oneShot: true,
      nextRunAt: next,
    };
  }

  const nextRunAt = computeNextRunAt(trimmed, now);
  return {
    scheduleExpr: trimmed,
    oneShot: false,
    nextRunAt,
  };
}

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
 * Computes the next run time for:
 * - `once:<ISO>` (or `once:YYYY-MM-DD HH:MM`, parsed directly into a Date)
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

  if (isOneShotSchedule(trimmed)) {
    return parseOneShotTimestamp(trimmed.slice(5));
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
      `Invalid schedule expression "${expr}": expected once:<ISO>, every:<N>m, every:<N>h, daily:HH:MM, or 5-field cron`,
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
  allowPast?: boolean;
}

export const DEFAULT_CRON_TRIGGER_TIMEOUT_MS = 120_000;
export const DEFAULT_CRON_MAX_STALE_MS = 4 * 60 * 60 * 1000;

export interface CronRunSummary {
  jobId: string;
  jobName: string;
  status: "completed" | "failed" | "skipped_stale";
  startedAt: string;
  finishedAt: string;
  nextRunAt: string;
  error?: string;
}

export interface CronSchedulerOptions {
  dbPath: string;
  onTrigger: (job: CronJob) => Promise<void> | void;
  pollIntervalMs?: number;
  triggerTimeoutMs?: number;
  maxStaleMs?: number;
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
  private readonly triggerTimeoutMs: number;
  private readonly maxStaleMs: number;
  private timer: NodeJS.Timeout | null = null;
  private tickInFlight = false;
  private closed = false;

  constructor(options: CronSchedulerOptions) {
    const pollIntervalMs = options.pollIntervalMs ?? 30_000;
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new Error("CronScheduler pollIntervalMs must be a positive number");
    }

    const triggerTimeoutMs = options.triggerTimeoutMs ?? DEFAULT_CRON_TRIGGER_TIMEOUT_MS;
    if (!Number.isFinite(triggerTimeoutMs) || triggerTimeoutMs <= 0) {
      throw new Error("CronScheduler triggerTimeoutMs must be a positive number");
    }

    const maxStaleMs = options.maxStaleMs ?? DEFAULT_CRON_MAX_STALE_MS;
    if (!Number.isFinite(maxStaleMs) || maxStaleMs <= 0) {
      throw new Error("CronScheduler maxStaleMs must be a positive number");
    }

    this.db = openSqliteDb(options.dbPath, CRON_SCHEMA_SQL);
    this.onTrigger = options.onTrigger;
    this.defaultPollIntervalMs = pollIntervalMs;
    this.triggerTimeoutMs = triggerTimeoutMs;
    this.maxStaleMs = maxStaleMs;
  }

  addJob(input: AddCronJobInput): CronJob {
    const name = input.name.trim();
    if (!name) {
      throw new Error("Cron job name must not be empty");
    }

    const actionKind = CronActionKindSchema.parse(input.actionKind);
    const now = input.now ?? new Date();
    const scheduleExpr = input.scheduleExpr.trim();
    const nextRunDate = computeNextRunAt(scheduleExpr, now);
    if (
      isOneShotSchedule(scheduleExpr) &&
      input.allowPast !== true &&
      nextRunDate.getTime() <= now.getTime()
    ) {
      throw new Error(`One-shot schedule "${scheduleExpr}" must be in the future`);
    }
    const nextRunAt = nextRunDate.toISOString();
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
        scheduleExpr,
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
      scheduleExpr,
      actionKind,
      payloadJson,
      enabled,
      nextRunAt,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  getJobByIdOrName(idOrName: string): CronJob | null {
    const key = idOrName.trim();
    if (!key) {
      return null;
    }

    const byId = this.db.prepare("SELECT * FROM pa_cron_jobs WHERE id = ?").get(key);
    if (byId) {
      return rowToCronJob(byId);
    }

    const byName = this.db.prepare("SELECT * FROM pa_cron_jobs WHERE name = ?").get(key);
    return byName ? rowToCronJob(byName) : null;
  }

  removeJobByIdOrName(idOrName: string): CronJob | null {
    const job = this.getJobByIdOrName(idOrName);
    if (!job) {
      return null;
    }

    const result = this.db.prepare("DELETE FROM pa_cron_jobs WHERE id = ?").run(job.id);
    return result.changes > 0 ? job : null;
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
      const completeOneShotStmt = this.db.prepare(
        `UPDATE pa_cron_jobs
         SET enabled = 0, next_run_at = NULL, last_run_at = ?, last_status = ?, last_error = ?, updated_at = ?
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
        const oneShot = isOneShotSchedule(job.scheduleExpr);

        // Skip stale recurring jobs (e.g. missed morning briefing after sleep)
        // while still allowing overdue one-shot reminders to fire.
        if (!oneShot && job.nextRunAt) {
          const scheduledMs = Date.parse(job.nextRunAt);
          if (Number.isFinite(scheduledMs) && now.getTime() - scheduledMs > this.maxStaleMs) {
            const nextRunAt = computeNextRunAt(job.scheduleExpr, now).toISOString();
            const finishedAt = new Date().toISOString();
            if (!this.closed) {
              updateJobStmt.run(startedAt, nextRunAt, "skipped_stale", null, finishedAt, job.id);
              insertRunStmt.run(job.id, job.name, "skipped_stale", null, startedAt, finishedAt);
            }
            summaries.push({
              jobId: job.id,
              jobName: job.name,
              status: "skipped_stale",
              startedAt,
              finishedAt,
              nextRunAt,
            });
            continue;
          }
        }

        let nextRunAt = oneShot ? "" : (job.nextRunAt ?? nowIso);
        let status: "completed" | "failed" = "completed";
        let errorMessage: string | undefined;

        try {
          if (!oneShot) {
            nextRunAt = computeNextRunAt(job.scheduleExpr, now).toISOString();
          }

          // Advance next_run_at (or disable once: job) BEFORE invoking onTrigger
          // so a crash mid-trigger never causes duplicate execution.
          if (!this.closed) {
            if (oneShot) {
              completeOneShotStmt.run(startedAt, "running", null, startedAt, job.id);
            } else {
              updateJobStmt.run(startedAt, nextRunAt, "running", null, startedAt, job.id);
            }
          }

          await this.runTriggerWithTimeout(job);
        } catch (err) {
          status = "failed";
          errorMessage = err instanceof Error ? err.message : String(err);
        }

        const finishedAt = new Date().toISOString();
        if (!this.closed) {
          if (oneShot) {
            completeOneShotStmt.run(startedAt, status, errorMessage ?? null, finishedAt, job.id);
          } else {
            updateJobStmt.run(
              startedAt,
              nextRunAt,
              status,
              errorMessage ?? null,
              finishedAt,
              job.id,
            );
          }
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

  private async runTriggerWithTimeout(job: CronJob): Promise<void> {
    let triggerPromise: Promise<void>;
    try {
      triggerPromise = Promise.resolve(this.onTrigger(job));
    } catch (err) {
      triggerPromise = Promise.reject(err);
    }
    triggerPromise.catch(() => {});

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        triggerPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Cron job "${job.name}" timed out after ${this.triggerTimeoutMs}ms`));
          }, this.triggerTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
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
