import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openSqliteDb } from "@pa/memory";
import type { CronJob, SednaWebhookEvent } from "@pa/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { CronScheduler, computeNextRunAt } from "./cron-scheduler.js";
import { SednaWebhookServer } from "./webhook-server.js";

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
});
