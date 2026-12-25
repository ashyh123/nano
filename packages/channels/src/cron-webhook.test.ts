import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openSqliteDb } from "@pa/memory";
import type { CronJob, SednaWebhookEvent } from "@pa/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  CronScheduler,
  computeNextRunAt,
  isOneShotSchedule,
  parseReminderSchedule,
} from "./cron-scheduler.js";
import { DEFAULT_INGEST_PATH, type IngestEvent, SednaWebhookServer } from "./webhook-server.js";

function signSednaBody(body: string | Buffer, secret: string): string {
  const hex = crypto.createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${hex}`;
}

describe("computeNextRunAt", () => {
  it("computes every:15m and every:2h intervals", () => {
    const base = new Date("2026-12-19T10:00:00.000Z");

    expect(computeNextRunAt("every:15m", base).toISOString()).toBe("2026-12-19T10:15:00.000Z");
    expect(computeNextRunAt("every:2h", base).toISOString()).toBe("2026-12-19T12:00:00.000Z");
  });

  it("computes daily:09:30 in local time before and after target time", () => {
    const before = new Date(2026, 11, 19, 8, 15, 0, 0);
    const nextBefore = computeNextRunAt("daily:09:30", before);
    expect(nextBefore.getFullYear()).toBe(2026);
    expect(nextBefore.getMonth()).toBe(11);
    expect(nextBefore.getDate()).toBe(19);
    expect(nextBefore.getHours()).toBe(9);
    expect(nextBefore.getMinutes()).toBe(30);

    const exact = new Date(2026, 11, 19, 9, 30, 0, 0);
    const nextAfter = computeNextRunAt("daily:09:30", exact);
    expect(nextAfter.getDate()).toBe(20);
    expect(nextAfter.getHours()).toBe(9);
    expect(nextAfter.getMinutes()).toBe(30);
  });

  it("computes 5-field cron expressions including 0 23 * * * and */10 * * * *", () => {
    const morning = new Date(2026, 11, 19, 10, 5, 30, 0);

    const nightly = computeNextRunAt("0 23 * * *", morning);
    expect(nightly.getDate()).toBe(19);
    expect(nightly.getHours()).toBe(23);
    expect(nightly.getMinutes()).toBe(0);

    const atNightly = new Date(2026, 11, 19, 23, 0, 0, 0);
    const nextNightly = computeNextRunAt("0 23 * * *", atNightly);
    expect(nextNightly.getDate()).toBe(20);
    expect(nextNightly.getHours()).toBe(23);
    expect(nextNightly.getMinutes()).toBe(0);

    const everyTen = computeNextRunAt("*/10 * * * *", morning);
    expect(everyTen.getHours()).toBe(10);
    expect(everyTen.getMinutes()).toBe(10);

    const atTen = new Date(2026, 11, 19, 10, 10, 0, 0);
    const nextTen = computeNextRunAt("*/10 * * * *", atTen);
    expect(nextTen.getHours()).toBe(10);
    expect(nextTen.getMinutes()).toBe(20);

    // Comma list + range: 2026-12-19 is Saturday (6), next weekday is Monday 2026-12-21
    const rangeList = computeNextRunAt("0,30 9-17 * * 1-5", morning);
    expect(rangeList.getDate()).toBe(21);
    expect(rangeList.getHours()).toBe(9);
    expect(rangeList.getMinutes()).toBe(0);
  });

  it("throws clear errors on invalid expressions", () => {
    const base = new Date(2026, 11, 19, 10, 0, 0, 0);
    const invalid = [
      "",
      "every:0m",
      "every:0h",
      "every:10s",
      "daily:25:00",
      "daily:09:60",
      "daily:9:30",
      "* * *",
      "60 * * * *",
      "0 24 * * *",
      "0 0 32 * *",
      "0 0 * 13 *",
      "0 0 * * 8",
      "0 0 30 2 *",
      "5-2 * * * *",
      "*/0 * * * *",
      "not-a-cron",
    ];

    for (const expr of invalid) {
      expect(() => computeNextRunAt(expr, base), `expected "${expr}" to throw`).toThrow();
    }
  });

  it("supports once:<ISO> and rejects invalid once timestamps", () => {
    const base = new Date("2026-12-21T08:00:00.000Z");

    expect(isOneShotSchedule("once:2026-12-22T09:00:00.000Z")).toBe(true);
    expect(isOneShotSchedule("ONCE:2026-12-22T09:00:00Z")).toBe(true);
    expect(isOneShotSchedule("  once:2026-12-22T09:00:00+08:00  ")).toBe(true);
    expect(isOneShotSchedule("every:15m")).toBe(false);
    expect(isOneShotSchedule("daily:09:00")).toBe(false);

    expect(computeNextRunAt("once:2026-12-22T09:00:00.000Z", base).toISOString()).toBe(
      "2026-12-22T09:00:00.000Z",
    );
    expect(computeNextRunAt("once:2026-12-22T09:00:00+08:00", base).toISOString()).toBe(
      "2026-12-22T01:00:00.000Z",
    );

    const localOnce = computeNextRunAt("once:2026-12-22 09:30", base);
    expect(localOnce.getFullYear()).toBe(2026);
    expect(localOnce.getMonth()).toBe(11);
    expect(localOnce.getDate()).toBe(22);
    expect(localOnce.getHours()).toBe(9);
    expect(localOnce.getMinutes()).toBe(30);

    for (const bad of [
      "once:",
      "once:not-a-date",
      "once:2026-02-30T09:00:00Z",
      "once:2026-12-22 25:00",
      "once:2026-12-22T09:00:00+24:00",
    ]) {
      expect(() => computeNextRunAt(bad, base), `expected "${bad}" to throw`).toThrow();
    }
  });
});

describe("parseReminderSchedule", () => {
  it("parses relative durations with and without in: prefix", () => {
    const now = new Date("2026-12-21T10:00:00.000Z");

    const thirtySec = parseReminderSchedule("30s", now);
    expect(thirtySec.oneShot).toBe(true);
    expect(thirtySec.nextRunAt.toISOString()).toBe("2026-12-21T10:00:30.000Z");
    expect(thirtySec.scheduleExpr).toBe("once:2026-12-21T10:00:30.000Z");

    const tenMin = parseReminderSchedule("10m", now);
    expect(tenMin.scheduleExpr).toBe("once:2026-12-21T10:10:00.000Z");

    const twoHours = parseReminderSchedule("2h", now);
    expect(twoHours.scheduleExpr).toBe("once:2026-12-21T12:00:00.000Z");

    const combined = parseReminderSchedule("1h30m", now);
    expect(combined.scheduleExpr).toBe("once:2026-12-21T11:30:00.000Z");

    const combinedWithSec = parseReminderSchedule("1h30m15s", now);
    expect(combinedWithSec.scheduleExpr).toBe("once:2026-12-21T11:30:15.000Z");

    const prefixed = parseReminderSchedule("in:10m", now);
    expect(prefixed.oneShot).toBe(true);
    expect(prefixed.scheduleExpr).toBe("once:2026-12-21T10:10:00.000Z");

    expect(parseReminderSchedule("in:30s", now).scheduleExpr).toBe("once:2026-12-21T10:00:30.000Z");
    expect(parseReminderSchedule("in:1h30m", now).scheduleExpr).toBe(
      "once:2026-12-21T11:30:00.000Z",
    );
  });

  it("parses at:HH:MM and HH:MM in local time with rollover to tomorrow", () => {
    const before = new Date(2026, 11, 21, 17, 0, 0, 0);
    const sameDay = parseReminderSchedule("at:18:30", before);
    expect(sameDay.oneShot).toBe(true);
    expect(sameDay.nextRunAt.getFullYear()).toBe(2026);
    expect(sameDay.nextRunAt.getMonth()).toBe(11);
    expect(sameDay.nextRunAt.getDate()).toBe(21);
    expect(sameDay.nextRunAt.getHours()).toBe(18);
    expect(sameDay.nextRunAt.getMinutes()).toBe(30);
    expect(sameDay.scheduleExpr).toBe(`once:${sameDay.nextRunAt.toISOString()}`);

    const bareSameDay = parseReminderSchedule("18:30", before);
    expect(bareSameDay.scheduleExpr).toBe(sameDay.scheduleExpr);

    const exact = new Date(2026, 11, 21, 18, 30, 0, 0);
    const tomorrow = parseReminderSchedule("18:30", exact);
    expect(tomorrow.oneShot).toBe(true);
    expect(tomorrow.nextRunAt.getDate()).toBe(22);
    expect(tomorrow.nextRunAt.getHours()).toBe(18);
    expect(tomorrow.nextRunAt.getMinutes()).toBe(30);

    const after = new Date(2026, 11, 21, 19, 0, 0, 0);
    const atTomorrow = parseReminderSchedule("at:18:30", after);
    expect(atTomorrow.nextRunAt.getDate()).toBe(22);
  });

  it("parses explicit local datetime, ISO-8601, and once:<ISO> timestamps", () => {
    const now = new Date(2026, 11, 21, 8, 0, 0, 0);

    const localDt = parseReminderSchedule("2026-12-22 09:45", now);
    expect(localDt.oneShot).toBe(true);
    expect(localDt.nextRunAt.getDate()).toBe(22);
    expect(localDt.nextRunAt.getHours()).toBe(9);
    expect(localDt.nextRunAt.getMinutes()).toBe(45);
    expect(localDt.scheduleExpr).toBe(`once:${localDt.nextRunAt.toISOString()}`);

    const isoUtc = parseReminderSchedule("2026-12-22T09:00:00Z", new Date("2026-12-21T08:00:00Z"));
    expect(isoUtc.oneShot).toBe(true);
    expect(isoUtc.scheduleExpr).toBe("once:2026-12-22T09:00:00.000Z");

    const isoOffset = parseReminderSchedule(
      "2026-12-22T09:00:00+08:00",
      new Date("2026-12-21T08:00:00Z"),
    );
    expect(isoOffset.oneShot).toBe(true);
    expect(isoOffset.scheduleExpr).toBe("once:2026-12-22T01:00:00.000Z");

    const onceIso = parseReminderSchedule(
      "once:2026-12-22T10:00:00Z",
      new Date("2026-12-21T08:00:00Z"),
    );
    expect(onceIso.oneShot).toBe(true);
    expect(onceIso.scheduleExpr).toBe("once:2026-12-22T10:00:00.000Z");

    const onceLocal = parseReminderSchedule("once:2026-12-22 14:15", now);
    expect(onceLocal.oneShot).toBe(true);
    expect(onceLocal.nextRunAt.getDate()).toBe(22);
    expect(onceLocal.nextRunAt.getHours()).toBe(14);
    expect(onceLocal.nextRunAt.getMinutes()).toBe(15);
  });

  it("delegates recurring schedules to computeNextRunAt", () => {
    const now = new Date(2026, 11, 21, 8, 0, 0, 0);

    const daily = parseReminderSchedule("daily:09:30", now);
    expect(daily.oneShot).toBe(false);
    expect(daily.scheduleExpr).toBe("daily:09:30");
    expect(daily.nextRunAt.getHours()).toBe(9);
    expect(daily.nextRunAt.getMinutes()).toBe(30);

    const everyMin = parseReminderSchedule("every:15m", now);
    expect(everyMin.oneShot).toBe(false);
    expect(everyMin.scheduleExpr).toBe("every:15m");
    expect(everyMin.nextRunAt.getTime()).toBe(now.getTime() + 15 * 60_000);

    const everyHour = parseReminderSchedule("every:2h", now);
    expect(everyHour.oneShot).toBe(false);
    expect(everyHour.scheduleExpr).toBe("every:2h");
    expect(everyHour.nextRunAt.getTime()).toBe(now.getTime() + 2 * 3_600_000);

    const cron = parseReminderSchedule("0 9 * * *", now);
    expect(cron.oneShot).toBe(false);
    expect(cron.scheduleExpr).toBe("0 9 * * *");
    expect(cron.nextRunAt.getHours()).toBe(9);
    expect(cron.nextRunAt.getMinutes()).toBe(0);
  });

  it("rejects past timestamps, zero/negative durations, and invalid inputs", () => {
    const now = new Date("2026-12-21T10:00:00.000Z");

    const invalid = [
      "",
      "   ",
      "0s",
      "0m",
      "in:0m",
      "in:0h0m0s",
      "-10m",
      "in:-5m",
      "at:24:00",
      "25:10",
      "18:60",
      "2026-12-21T09:59:59.000Z",
      "2026-12-21T10:00:00.000Z",
      "once:2026-12-21T09:00:00.000Z",
      "once:2026-12-21T10:00:00.000Z",
      "once:invalid",
      "2026-02-30 10:00",
      "tomorrowish",
      "10d",
    ];

    for (const input of invalid) {
      expect(() => parseReminderSchedule(input, now), `expected "${input}" to throw`).toThrow();
    }
  });
});

describe("CronScheduler", () => {
  const tempDirs: string[] = [];
  const schedulers: CronScheduler[] = [];

  function makeTempDb(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cron-test-"));
    tempDirs.push(dir);
    return path.join(dir, "cron.db");
  }

  afterEach(() => {
    while (schedulers.length > 0) {
      schedulers.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("persists jobs and run history across SQLite reopen", async () => {
    const dbPath = makeTempDb();
    const base = new Date("2026-12-19T10:00:00.000Z");
    const triggered: CronJob[] = [];

    const first = new CronScheduler({
      dbPath,
      onTrigger: (job) => {
        triggered.push(job);
      },
    });
    const added = first.addJob({
      name: "heartbeat-15m",
      scheduleExpr: "every:15m",
      actionKind: "heartbeat",
      payload: { source: "test" },
      now: base,
    });
    expect(added.nextRunAt).toBe("2026-12-19T10:15:00.000Z");
    first.close();

    const reopened = new CronScheduler({
      dbPath,
      onTrigger: (job) => {
        triggered.push(job);
      },
    });
    schedulers.push(reopened);

    const jobs = reopened.listJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.name).toBe("heartbeat-15m");
    expect(jobs[0]?.payloadJson).toBe(JSON.stringify({ source: "test" }));

    // Before due time: should not execute
    const earlyRuns = await reopened.tick(new Date("2026-12-19T10:14:59.000Z"));
    expect(earlyRuns).toEqual([]);
    expect(triggered).toHaveLength(0);

    // At due time: executes once and advances nextRunAt
    const dueRuns = await reopened.tick(new Date("2026-12-19T10:15:00.000Z"));
    expect(dueRuns).toHaveLength(1);
    expect(dueRuns[0]?.status).toBe("completed");
    expect(dueRuns[0]?.nextRunAt).toBe("2026-12-19T10:30:00.000Z");
    expect(triggered).toHaveLength(1);

    const updated = reopened.listJobs()[0];
    expect(updated?.lastRunAt).toBe("2026-12-19T10:15:00.000Z");
    expect(updated?.nextRunAt).toBe("2026-12-19T10:30:00.000Z");
    expect(updated?.lastStatus).toBe("completed");
    expect(updated?.lastError).toBeUndefined();

    // Verify pa_cron_runs row persisted
    const verifyDb = openSqliteDb(dbPath, undefined, { readonly: true });
    try {
      const runCount = verifyDb.prepare("SELECT COUNT(*) as c FROM pa_cron_runs").get() as {
        c: number;
      };
      expect(runCount.c).toBe(1);
    } finally {
      verifyDb.close();
    }
  });

  it("supports disable, re-enable, remove, failure logging, single-flight tick, and clean stop", async () => {
    const dbPath = makeTempDb();
    const base = new Date("2026-12-19T10:00:00.000Z");
    let releaseFirstRun: (() => void) | undefined;
    let callCount = 0;

    const scheduler = new CronScheduler({
      dbPath,
      pollIntervalMs: 50,
      onTrigger: async (job) => {
        callCount += 1;
        if (job.name === "slow-fail" && callCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstRun = resolve;
          });
          throw new Error("simulated boom");
        }
      },
    });
    schedulers.push(scheduler);

    scheduler.addJob({
      name: "slow-fail",
      scheduleExpr: "every:15m",
      actionKind: "router_prompt",
      payload: { prompt: "check" },
      now: base,
    });

    // Disabled job does not execute
    expect(scheduler.setEnabled("slow-fail", false)).toBe(true);
    expect(await scheduler.tick(new Date("2026-12-19T10:15:00.000Z"))).toEqual([]);
    expect(callCount).toBe(0);

    // Re-enable and run two concurrent ticks (single-flight guard)
    expect(scheduler.setEnabled("slow-fail", true)).toBe(true);
    const p1 = scheduler.tick(new Date("2026-12-19T10:15:00.000Z"));
    const p2 = scheduler.tick(new Date("2026-12-19T10:15:00.000Z"));
    releaseFirstRun?.();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(callCount).toBe(1);
    expect(r1).toHaveLength(1);
    expect(r1[0]?.status).toBe("failed");
    expect(r1[0]?.error).toBe("simulated boom");
    expect(r2).toEqual([]);

    const jobAfterFail = scheduler.listJobs()[0];
    expect(jobAfterFail?.lastStatus).toBe("failed");
    expect(jobAfterFail?.lastError).toBe("simulated boom");
    expect(jobAfterFail?.nextRunAt).toBe("2026-12-19T10:30:00.000Z");

    // Start and stop cleanly
    scheduler.start();
    scheduler.stop();

    // Remove job
    expect(scheduler.removeJob("slow-fail")).toBe(true);
    expect(scheduler.removeJob("slow-fail")).toBe(false);
    expect(scheduler.listJobs()).toEqual([]);
  });

  it("fires one-shot jobs exactly once on success or failure and disables them", async () => {
    const dbPath = makeTempDb();
    const base = new Date("2026-12-21T10:00:00.000Z");
    const triggered: string[] = [];

    const scheduler = new CronScheduler({
      dbPath,
      onTrigger: (job) => {
        triggered.push(job.name);
        if (job.name === "once-fail") {
          throw new Error("popup failed");
        }
      },
    });
    schedulers.push(scheduler);

    const okJob = scheduler.addJob({
      name: "once-ok",
      scheduleExpr: "once:2026-12-21T10:05:00.000Z",
      actionKind: "popup_reminder",
      payload: { title: "Water", message: "Drink" },
      now: base,
    });
    const failJob = scheduler.addJob({
      name: "once-fail",
      scheduleExpr: "once:2026-12-21T10:06:00.000Z",
      actionKind: "popup_reminder",
      payload: { title: "Standup", message: "Join" },
      now: base,
    });

    // Reject past one-shot by default, allow when allowPast=true
    expect(() =>
      scheduler.addJob({
        name: "once-past-reject",
        scheduleExpr: "once:2026-12-21T09:59:00.000Z",
        actionKind: "popup_reminder",
        payload: { title: "Past", message: "Nope" },
        now: base,
      }),
    ).toThrow(/future/);

    const pastAllowed = scheduler.addJob({
      name: "once-past-ok",
      scheduleExpr: "once:2026-12-21T09:59:00.000Z",
      actionKind: "popup_reminder",
      payload: { title: "Past", message: "Allowed" },
      now: base,
      allowPast: true,
    });
    expect(pastAllowed.enabled).toBe(true);
    expect(pastAllowed.nextRunAt).toBe("2026-12-21T09:59:00.000Z");

    const firstTick = await scheduler.tick(new Date("2026-12-21T10:10:00.000Z"));
    expect(firstTick).toHaveLength(3);
    expect(triggered).toEqual(["once-past-ok", "once-ok", "once-fail"]);

    for (const summary of firstTick) {
      expect(summary.nextRunAt).toBe("");
    }
    expect(firstTick.find((s) => s.jobId === okJob.id)?.status).toBe("completed");
    expect(firstTick.find((s) => s.jobId === failJob.id)?.status).toBe("failed");
    expect(firstTick.find((s) => s.jobId === failJob.id)?.error).toBe("popup failed");

    const okAfter = scheduler.getJobByIdOrName(okJob.id);
    expect(okAfter?.enabled).toBe(false);
    expect(okAfter?.nextRunAt).toBeUndefined();
    expect(okAfter?.lastStatus).toBe("completed");
    expect(okAfter?.lastRunAt).toBe("2026-12-21T10:10:00.000Z");

    const failAfter = scheduler.getJobByIdOrName(failJob.name);
    expect(failAfter?.enabled).toBe(false);
    expect(failAfter?.nextRunAt).toBeUndefined();
    expect(failAfter?.lastStatus).toBe("failed");
    expect(failAfter?.lastError).toBe("popup failed");

    // Subsequent ticks must never re-fire one-shot jobs
    const secondTick = await scheduler.tick(new Date("2026-12-21T11:00:00.000Z"));
    expect(secondTick).toEqual([]);
    expect(triggered).toHaveLength(3);
  });

  it("supports getJobByIdOrName and removeJobByIdOrName matching id before name", () => {
    const dbPath = makeTempDb();
    const base = new Date("2026-12-21T10:00:00.000Z");

    const scheduler = new CronScheduler({
      dbPath,
      onTrigger: () => {},
    });
    schedulers.push(scheduler);

    const first = scheduler.addJob({
      name: "reminder-alpha",
      scheduleExpr: "every:30m",
      actionKind: "popup_reminder",
      payload: { title: "Alpha", message: "First" },
      now: base,
    });
    const second = scheduler.addJob({
      name: first.id,
      scheduleExpr: "every:1h",
      actionKind: "popup_reminder",
      payload: { title: "Shadow", message: "Named like first id" },
      now: base,
    });

    // Exact id takes precedence over name
    expect(scheduler.getJobByIdOrName(first.id)?.id).toBe(first.id);
    expect(scheduler.getJobByIdOrName("reminder-alpha")?.id).toBe(first.id);
    expect(scheduler.getJobByIdOrName(second.id)?.id).toBe(second.id);
    expect(scheduler.getJobByIdOrName("missing")).toBeNull();
    expect(scheduler.getJobByIdOrName("   ")).toBeNull();

    // Remove by id removes exact id match
    const removedById = scheduler.removeJobByIdOrName(first.id);
    expect(removedById?.id).toBe(first.id);
    // Now matching first.id resolves to `second` by name
    const removedByName = scheduler.removeJobByIdOrName(first.id);
    expect(removedByName?.id).toBe(second.id);
    expect(scheduler.removeJobByIdOrName("nonexistent")).toBeNull();
    expect(scheduler.listJobs()).toEqual([]);
  });

  it("skips stale recurring jobs while still firing overdue one-shot reminders", async () => {
    const dbPath = makeTempDb();
    const base = new Date("2026-12-21T08:00:00.000Z");
    const wakeUp = new Date("2026-12-21T22:00:00.000Z");
    const triggered: string[] = [];

    const scheduler = new CronScheduler({
      dbPath,
      maxStaleMs: 4 * 60 * 60 * 1000,
      onTrigger: (job) => {
        triggered.push(job.name);
      },
    });
    schedulers.push(scheduler);

    const recurring = scheduler.addJob({
      name: "morning-briefing",
      scheduleExpr: "daily:08:30",
      actionKind: "router_prompt",
      payload: { prompt: "briefing" },
      now: base,
    });
    // Ensure recurring next_run_at is definitely older than 4h relative to wakeUp
    const verifyDb = openSqliteDb(dbPath);
    try {
      verifyDb
        .prepare("UPDATE pa_cron_jobs SET next_run_at = ? WHERE id = ?")
        .run("2026-12-21T08:30:00.000Z", recurring.id);
    } finally {
      verifyDb.close();
    }

    scheduler.addJob({
      name: "overdue-once",
      scheduleExpr: "once:2026-12-21T09:00:00.000Z",
      actionKind: "popup_reminder",
      payload: { title: "Tax", message: "Submit" },
      now: base,
    });

    const summaries = await scheduler.tick(wakeUp);
    expect(triggered).toEqual(["overdue-once"]);
    expect(summaries).toHaveLength(2);

    const staleSummary = summaries.find((s) => s.jobName === "morning-briefing");
    expect(staleSummary?.status).toBe("skipped_stale");
    expect(Date.parse(staleSummary?.nextRunAt ?? "")).toBeGreaterThan(wakeUp.getTime());

    const onceSummary = summaries.find((s) => s.jobName === "overdue-once");
    expect(onceSummary?.status).toBe("completed");

    const jobAfter = scheduler.getJobByIdOrName(recurring.id);
    expect(jobAfter?.lastStatus).toBe("skipped_stale");
    expect(Date.parse(jobAfter?.nextRunAt ?? "")).toBeGreaterThan(wakeUp.getTime());
  });

  it("advances next_run_at in SQLite before onTrigger finishes", async () => {
    const dbPath = makeTempDb();
    const base = new Date("2026-12-21T10:00:00.000Z");
    const due = new Date("2026-12-21T10:15:00.000Z");
    let observedNextRunAt: string | null = null;
    let observedStatus: string | null = null;

    const scheduler = new CronScheduler({
      dbPath,
      onTrigger: (job) => {
        const reader = openSqliteDb(dbPath, undefined, { readonly: true });
        try {
          const row = reader
            .prepare("SELECT next_run_at, last_status FROM pa_cron_jobs WHERE id = ?")
            .get(job.id) as { next_run_at: string | null; last_status: string | null };
          observedNextRunAt = row.next_run_at;
          observedStatus = row.last_status;
        } finally {
          reader.close();
        }
      },
    });
    schedulers.push(scheduler);

    scheduler.addJob({
      name: "advance-before-run",
      scheduleExpr: "every:15m",
      actionKind: "heartbeat",
      payload: {},
      now: base,
    });

    const summaries = await scheduler.tick(due);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.status).toBe("completed");
    expect(observedNextRunAt).toBe("2026-12-21T10:30:00.000Z");
    expect(observedStatus).toBe("running");
  });

  it("times out a hung trigger without blocking the next job", async () => {
    const dbPath = makeTempDb();
    const base = new Date("2026-12-21T10:00:00.000Z");
    const due = new Date("2026-12-21T10:16:00.000Z");
    const triggered: string[] = [];

    const scheduler = new CronScheduler({
      dbPath,
      triggerTimeoutMs: 50,
      onTrigger: async (job) => {
        triggered.push(job.name);
        if (job.name === "hung-job") {
          await new Promise<void>(() => {
            // intentionally never resolves
          });
        }
      },
    });
    schedulers.push(scheduler);

    scheduler.addJob({
      name: "hung-job",
      scheduleExpr: "every:15m",
      actionKind: "router_prompt",
      payload: {},
      now: base,
    });
    scheduler.addJob({
      name: "next-job",
      scheduleExpr: "every:16m",
      actionKind: "router_prompt",
      payload: {},
      now: base,
    });

    const summaries = await scheduler.tick(due);
    expect(triggered).toEqual(["hung-job", "next-job"]);
    expect(summaries).toHaveLength(2);

    const hungSummary = summaries.find((s) => s.jobName === "hung-job");
    expect(hungSummary?.status).toBe("failed");
    expect(hungSummary?.error).toMatch(/timed out/i);

    const nextSummary = summaries.find((s) => s.jobName === "next-job");
    expect(nextSummary?.status).toBe("completed");
  });
});

describe("SednaWebhookServer", () => {
  const secret = "test-sedna-webhook-secret";
  const servers: SednaWebhookServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
  });

  it("serves /health, verifies HMAC signatures, validates JSON/size, and routes /webhooks/feishu", async () => {
    const receivedEvents: SednaWebhookEvent[] = [];
    const server = new SednaWebhookServer({
      port: 0,
      secret,
      getHealth: () => ({ mode: "test" }),
      onSednaEvent: (event) => {
        receivedEvents.push(event);
      },
      onFeishuWebhook: (payload) => ({
        status: 200,
        body: { ok: true, echoed: payload },
      }),
    });
    servers.push(server);

    const addr = await server.start();
    expect(addr.port).toBeGreaterThan(0);
    expect(server.address()).toEqual(addr);

    const baseUrl = `http://${addr.host}:${addr.port}`;

    // 1. GET /health -> 200
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    expect(healthJson.ok).toBe(true);
    expect(typeof healthJson.uptimeSec).toBe("number");
    expect(healthJson.mode).toBe("test");

    // 2. Valid HMAC signature -> 200
    const validEvent: SednaWebhookEvent = {
      eventId: "evt-123",
      eventType: "page.updated",
      sessionId: "pa-task-1",
      spaceId: "space-1",
      tabId: "tab-1",
      taskId: "task-1",
      payload: { url: "https://example.com" },
      timestamp: "2026-12-19T10:00:00.000Z",
    };
    const validBody = JSON.stringify(validEvent);
    const validRes = await fetch(`${baseUrl}/webhooks/sedna`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sedna-signature-256": signSednaBody(validBody, secret),
      },
      body: validBody,
    });
    expect(validRes.status).toBe(200);
    expect(await validRes.json()).toEqual({ ok: true, eventId: "evt-123" });
    expect(receivedEvents).toEqual([validEvent]);

    // 3. Invalid signature -> 401
    const badSigRes = await fetch(`${baseUrl}/webhooks/sedna`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sedna-signature-256": signSednaBody(validBody, "wrong-secret"),
      },
      body: validBody,
    });
    expect(badSigRes.status).toBe(401);

    // 4. Missing signature -> 401
    const missingSigRes = await fetch(`${baseUrl}/webhooks/sedna`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: validBody,
    });
    expect(missingSigRes.status).toBe(401);

    // 5. Malformed JSON with valid signature -> 400
    const malformedBody = "{not-valid-json";
    const malformedRes = await fetch(`${baseUrl}/webhooks/sedna`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sedna-signature-256": signSednaBody(malformedBody, secret),
      },
      body: malformedBody,
    });
    expect(malformedRes.status).toBe(400);

    // 6. Schema-invalid JSON with valid signature -> 400
    const badSchemaBody = JSON.stringify({ eventId: "evt-bad" });
    const badSchemaRes = await fetch(`${baseUrl}/webhooks/sedna`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sedna-signature-256": signSednaBody(badSchemaBody, secret),
      },
      body: badSchemaBody,
    });
    expect(badSchemaRes.status).toBe(400);

    // 7. >1MB body -> 413
    const oversizedBody = "a".repeat(1_048_577);
    const oversizedRes = await fetch(`${baseUrl}/webhooks/sedna`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sedna-signature-256": signSednaBody(oversizedBody, secret),
      },
      body: oversizedBody,
    });
    expect(oversizedRes.status).toBe(413);

    // 8. POST /webhooks/feishu when configured -> 200
    const feishuRes = await fetch(`${baseUrl}/webhooks/feishu`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge: "abc" }),
    });
    expect(feishuRes.status).toBe(200);
    expect(await feishuRes.json()).toEqual({ ok: true, echoed: { challenge: "abc" } });

    // 9. Unknown route -> 404
    const notFoundRes = await fetch(`${baseUrl}/unknown`);
    expect(notFoundRes.status).toBe(404);
  });

  it("returns 404 for /webhooks/feishu when handler is not configured", async () => {
    const server = new SednaWebhookServer({ port: 0, secret });
    servers.push(server);
    const addr = await server.start();

    const res = await fetch(`http://${addr.host}:${addr.port}/webhooks/feishu`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(res.status).toBe(404);
  });

  it("normalizes and routes a custom feishuWebhookPath", async () => {
    const server = new SednaWebhookServer({
      port: 0,
      secret,
      feishuWebhookPath: "custom/feishu/",
      onFeishuWebhook: (payload) => ({
        status: 200,
        body: { ok: true, custom: true, echoed: payload },
      }),
    });
    servers.push(server);
    const addr = await server.start();
    const baseUrl = `http://${addr.host}:${addr.port}`;

    const defaultRes = await fetch(`${baseUrl}/webhooks/feishu`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ping: 1 }),
    });
    expect(defaultRes.status).toBe(404);

    const customRes = await fetch(`${baseUrl}/custom/feishu`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ping: 2 }),
    });
    expect(customRes.status).toBe(200);
    expect(await customRes.json()).toEqual({ ok: true, custom: true, echoed: { ping: 2 } });
  });

  it("handles POST /ingest with dual signature headers, validation, and bounded FIFO deduplication", async () => {
    const received: IngestEvent[] = [];
    const server = new SednaWebhookServer({
      port: 0,
      secret,
      onIngestEvent: (event) => {
        received.push(event);
      },
    });
    servers.push(server);
    const addr = await server.start();
    const baseUrl = `http://${addr.host}:${addr.port}`;

    expect(DEFAULT_INGEST_PATH).toBe("/ingest");

    // 1. Valid X-Nano-Signature-256 -> 202
    const nanoPayload = {
      id: "ing-nano-1",
      source: "github",
      title: "PR opened",
      body: "New PR #42",
      priority: "high",
      tags: ["pr", "ci"],
      metadata: { repo: "personal-agent" },
    };
    const nanoBody = JSON.stringify(nanoPayload);
    const nanoRes = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-nano-signature-256": signSednaBody(nanoBody, secret),
      },
      body: nanoBody,
    });
    expect(nanoRes.status).toBe(202);
    expect(await nanoRes.json()).toEqual({ ok: true, id: "ing-nano-1" });

    // 2. Duplicate event.id -> 200 { ok: true, deduplicated: true }
    const dupRes = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-nano-signature-256": signSednaBody(nanoBody, secret),
      },
      body: nanoBody,
    });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toEqual({ ok: true, deduplicated: true });

    // 3. Valid X-Sedna-Signature-256 -> 202 with default priority & tags
    const sednaBody = JSON.stringify({
      source: "calendar",
      title: "Standup",
      body: "Starts in 10 minutes",
    });
    const sednaRes = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sedna-signature-256": signSednaBody(sednaBody, secret),
      },
      body: sednaBody,
    });
    expect(sednaRes.status).toBe(202);
    const sednaJson = (await sednaRes.json()) as { ok: boolean; id: string };
    expect(sednaJson.ok).toBe(true);
    expect(typeof sednaJson.id).toBe("string");
    expect(sednaJson.id.length).toBeGreaterThan(0);

    expect(received).toHaveLength(2);
    expect(received[0]).toEqual(nanoPayload);
    expect(received[1]).toEqual({
      source: "calendar",
      title: "Standup",
      body: "Starts in 10 minutes",
      priority: "normal",
      tags: [],
    });

    // 4. Missing signature -> 401
    const missingSigRes = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: sednaBody,
    });
    expect(missingSigRes.status).toBe(401);

    // 5. Bad signature -> 401
    const badSigRes = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-nano-signature-256": signSednaBody(sednaBody, "wrong-secret"),
      },
      body: sednaBody,
    });
    expect(badSigRes.status).toBe(401);

    // 6. Malformed JSON with valid signature -> 400
    const badJson = "{invalid";
    const badJsonRes = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-nano-signature-256": signSednaBody(badJson, secret),
      },
      body: badJson,
    });
    expect(badJsonRes.status).toBe(400);

    // 7. Schema-invalid payload with valid signature -> 400
    const badSchemaBody = JSON.stringify({ source: "github" });
    const badSchemaRes = await fetch(`${baseUrl}/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sedna-signature-256": signSednaBody(badSchemaBody, secret),
      },
      body: badSchemaBody,
    });
    expect(badSchemaRes.status).toBe(400);
  });
});
