import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { L3Ledger, openMemoryDb } from "@pa/memory";
import type { SocketEvent } from "@pa/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableTaskStore } from "./durable-store.js";
import { SocketBusClient } from "./socket-bus.js";
import { type TaskRecord, TaskSupervisor } from "./supervisor.js";

let sockCounter = 0;
function nextTempSocketPath(): string {
  sockCounter += 1;
  return `/tmp/pa-dur-${process.pid}-${sockCounter}.sock`;
}

const cleanupPaths: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-durable-sup-"));
  cleanupPaths.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop()!;
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe("DurableTaskStore", () => {
  it("supports CRUD, idempotency lookup, active listing, and event log in memory", () => {
    const store = new DurableTaskStore(":memory:");
    try {
      const now = new Date().toISOString();
      store.upsertTask(
        {
          taskId: "t-1",
          workerKind: "herdr",
          goal: "Implement feature",
          status: "queued",
          createdAt: now,
          updatedAt: now,
        },
        {
          idempotencyKey: "idem-1",
          herdrAgent: "codex",
          specJson: JSON.stringify({ taskId: "t-1" }),
        },
      );

      expect(store.getTask("t-1")?.status).toBe("queued");
      expect(store.getTaskByIdempotencyKey("idem-1")?.taskId).toBe("t-1");
      expect(store.listActiveTasks().map((t) => t.taskId)).toEqual(["t-1"]);

      // Transition to blocked, then back to running — block fields should clear while spec/key persist.
      store.upsertTask({
        taskId: "t-1",
        workerKind: "herdr",
        goal: "Implement feature",
        status: "blocked",
        blockKind: "herdr_blocked",
        blockReason: "Needs approval",
        createdAt: now,
        updatedAt: now,
      });
      const blocked = store.getTask("t-1");
      expect(blocked?.blockKind).toBe("herdr_blocked");
      expect(blocked?.blockReason).toBe("Needs approval");
      expect(blocked?.idempotencyKey).toBe("idem-1");
      expect(blocked?.herdrAgent).toBe("codex");

      store.upsertTask({
        taskId: "t-1",
        workerKind: "herdr",
        goal: "Implement feature",
        status: "completed",
        createdAt: now,
        updatedAt: now,
      });
      const completed = store.getTask("t-1");
      expect(completed?.status).toBe("completed");
      expect(completed?.blockKind).toBeUndefined();
      expect(completed?.blockReason).toBeUndefined();
      expect(completed?.specJson).toBe(JSON.stringify({ taskId: "t-1" }));
      expect(store.listActiveTasks()).toEqual([]);

      store.appendEvent("t-1", "state", { phase: "queued" });
      store.appendEvent("t-1", "block", { reason: "Needs approval" });
      const events = store.listEvents("t-1");
      expect(events).toHaveLength(2);
      expect(events[0]?.eventType).toBe("state");
      expect(events[0]?.payload).toEqual({ phase: "queued" });
      expect(events[1]?.eventType).toBe("block");
      expect(store.listTasks(10)).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

describe("TaskSupervisor durability & recovery", () => {
  it("deduplicates dispatch by options.idempotencyKey and spec.metadata.idempotencyKey", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "supervisor.db");
    const socketPath1 = nextTempSocketPath();
    const socketPath2 = nextTempSocketPath();
    cleanupPaths.push(socketPath1, socketPath2);

    const execute = vi.fn(async (spec) => ({
      taskId: spec.taskId,
      workerKind: spec.workerKind,
      status: "completed" as const,
      summary: "Done once",
      artifacts: [],
      verification: { passed: true, evidence: "ok" },
      fileTrails: [],
      nextActions: [],
    }));

    const sup1 = new TaskSupervisor({ socketPath: socketPath1, storePath });
    sup1.registerRunner("headless", { execute });
    await sup1.start();

    const first = await sup1.dispatch(
      {
        taskId: "task-opt-1",
        workerKind: "headless",
        goal: "Run once",
        instructions: "Do the work",
      },
      { idempotencyKey: "key-via-opt" },
    );
    await sup1.waitForTask(first.taskId);

    // Same supervisor, duplicate via options.idempotencyKey
    const dup1 = await sup1.dispatch(
      {
        taskId: "task-opt-2",
        workerKind: "headless",
        goal: "Run once",
        instructions: "Do the work",
      },
      { idempotencyKey: "key-via-opt" },
    );
    expect(dup1.taskId).toBe("task-opt-1");
    expect(dup1.status).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(1);

    // Dispatch with metadata.idempotencyKey
    const metaFirst = await sup1.dispatch({
      taskId: "task-meta-1",
      workerKind: "headless",
      goal: "Run via metadata key",
      instructions: "Do the work",
      metadata: { idempotencyKey: "key-via-meta" },
    });
    await sup1.waitForTask(metaFirst.taskId);
    expect(execute).toHaveBeenCalledTimes(2);

    await sup1.stop();

    // Fresh supervisor instance sharing the same DB still deduplicates without invoking runner.
    const sup2 = new TaskSupervisor({ socketPath: socketPath2, storePath });
    const execute2 = vi.fn();
    sup2.registerRunner("headless", { execute: execute2 });
    await sup2.start();

    const dup2 = await sup2.dispatch({
      taskId: "task-meta-2",
      workerKind: "headless",
      goal: "Run via metadata key",
      instructions: "Do the work",
      metadata: { idempotencyKey: "key-via-meta" },
    });
    expect(dup2.taskId).toBe("task-meta-1");
    expect(dup2.status).toBe("completed");
    expect(dup2.idempotencyKey).toBe("key-via-meta");
    expect(execute2).not.toHaveBeenCalled();

    await sup2.stop();
  });

  it("recovers blocked tasks for resume and marks running/queued orphans interrupted", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "supervisor.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    // Seed durable DB directly to simulate crash state.
    const seedStore = new DurableTaskStore(storePath);
    const now = new Date().toISOString();
    seedStore.upsertTask({
      taskId: "orphan-running",
      workerKind: "pi",
      goal: "Refactor parser",
      status: "running",
      createdAt: now,
      updatedAt: now,
    });
    seedStore.upsertTask({
      taskId: "orphan-queued",
      workerKind: "headless",
      goal: "Build index",
      status: "queued",
      createdAt: now,
      updatedAt: now,
    });
    seedStore.upsertTask({
      taskId: "blocked-sedna",
      workerKind: "sedna",
      goal: "Submit form after 2FA",
      status: "blocked",
      blockKind: "sedna_handoff",
      blockReason: "Waiting for 2FA",
      sednaSessionId: "sess-42",
      createdAt: now,
      updatedAt: now,
    });
    seedStore.upsertTask({
      taskId: "already-done",
      workerKind: "headless",
      goal: "Old task",
      status: "completed",
      createdAt: now,
      updatedAt: now,
    });
    seedStore.close();

    const memDb = openMemoryDb(":memory:");
    const ledger = new L3Ledger(memDb);
    const resumedCalls: Array<{ record: TaskRecord; payload: unknown }> = [];

    const sup = new TaskSupervisor({
      socketPath,
      storePath,
      ledger,
      onRecoveredResume: async (record, payload) => {
        resumedCalls.push({ record, payload });
      },
    });
    await sup.start();

    const client = new SocketBusClient(socketPath);
    const receivedEvents: SocketEvent[] = [];
    client.onEvent((ev) => receivedEvents.push(ev));
    await client.connect();

    const recovery = sup.recover();
    expect(recovery.recoveredBlocked.map((t) => t.taskId)).toEqual(["blocked-sedna"]);
    expect(recovery.markedInterrupted.map((t) => t.taskId).sort()).toEqual([
      "orphan-queued",
      "orphan-running",
    ]);

    // Verify interrupted tasks logged to failure ledger.
    const failures = ledger.searchFailures("Process interrupted");
    expect(failures).toHaveLength(2);
    expect(failures.map((f) => f.taskId).sort()).toEqual(["orphan-queued", "orphan-running"]);
    expect(sup.getTask("orphan-running")?.status).toBe("interrupted");
    expect(sup.getTask("orphan-running")?.error).toBe("Process interrupted before completion");

    // Verify blocked task is restored and resumable across restart.
    const restored = sup.getTask("blocked-sedna");
    expect(restored?.status).toBe("blocked");
    expect(restored?.blockKind).toBe("sedna_handoff");
    expect(restored?.sednaSessionId).toBe("sess-42");

    const waitPromise = sup.waitForTask("blocked-sedna");
    sup.resumeTask("blocked-sedna", { otpVerified: true });
    const finalRecord = await waitPromise;

    expect(finalRecord.status).toBe("completed");
    expect(finalRecord.blockKind).toBeUndefined();
    expect(finalRecord.blockReason).toBeUndefined();
    expect(resumedCalls).toHaveLength(1);
    expect(resumedCalls[0]?.payload).toEqual({ otpVerified: true });
    expect(resumedCalls[0]?.record.taskId).toBe("blocked-sedna");

    // Allow UDS event delivery to flush.
    await new Promise((r) => setTimeout(r, 30));
    expect(receivedEvents.some((e) => e.type === "state" && e.phase === "resumed")).toBe(true);
    expect(
      receivedEvents.some(
        (e) => e.type === "exit" && e.taskId === "blocked-sedna" && e.exitCode === 0,
      ),
    ).toBe(true);

    client.close();
    await sup.stop();

    // Confirm final persisted state in SQLite.
    const checkStore = new DurableTaskStore(storePath);
    try {
      expect(checkStore.getTask("orphan-running")?.status).toBe("interrupted");
      expect(checkStore.getTask("orphan-queued")?.status).toBe("interrupted");
      expect(checkStore.getTask("blocked-sedna")?.status).toBe("completed");
      expect(checkStore.getTask("already-done")?.status).toBe("completed");
      const persistedEvents = checkStore.listEvents("blocked-sedna");
      expect(persistedEvents.map((e) => e.eventType)).toEqual(["state", "exit"]);
    } finally {
      checkStore.close();
      memDb.close();
    }
  });

  it("persists state, block, and exit events during normal execution", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "events.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const store = new DurableTaskStore(storePath);
    const sup = new TaskSupervisor({ socketPath, durableStore: store });
    sup.registerRunner("sedna", {
      async execute(spec, ctx) {
        ctx.emitState("running", "Working");
        ctx.emitBlock({
          blockKind: "approval_required",
          reason: "Confirm submit",
          resumeHint: "Approve",
        });
        await ctx.waitForResume();
        return {
          taskId: spec.taskId,
          workerKind: "sedna",
          status: "completed",
          summary: "Submitted",
          artifacts: [],
          verification: { passed: true, evidence: "receipt-123" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    await sup.start();

    await sup.dispatch({
      taskId: "live-1",
      workerKind: "sedna",
      goal: "Submit order",
      instructions: "Click submit",
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(store.getTask("live-1")?.status).toBe("blocked");
    expect(store.getTask("live-1")?.blockKind).toBe("approval_required");

    sup.resumeTask("live-1", { approved: true });
    const done = await sup.waitForTask("live-1");
    expect(done.status).toBe("completed");

    await sup.stop();

    // Caller-owned store must stay open after supervisor.stop().
    const persisted = store.getTask("live-1");
    expect(persisted?.status).toBe("completed");
    expect(persisted?.receiptJson).toContain("receipt-123");
    const eventTypes = store.listEvents("live-1").map((e) => e.eventType);
    expect(eventTypes).toContain("state");
    expect(eventTypes).toContain("block");
    expect(eventTypes).toContain("exit");
    store.close();
  });

  it("preserves recovered blocked status in SQLite on graceful stop()", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "preserve.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const seedStore = new DurableTaskStore(storePath);
    const now = new Date().toISOString();
    seedStore.upsertTask({
      taskId: "stay-blocked",
      workerKind: "sedna",
      goal: "Wait for user",
      status: "blocked",
      blockKind: "sedna_handoff",
      blockReason: "Captcha",
      createdAt: now,
      updatedAt: now,
    });
    seedStore.close();

    const sup = new TaskSupervisor({ socketPath, storePath });
    await sup.start();
    expect(sup.recover().recoveredBlocked).toHaveLength(1);
    await sup.stop();

    const checkStore = new DurableTaskStore(storePath);
    try {
      expect(checkStore.getTask("stay-blocked")?.status).toBe("blocked");
    } finally {
      checkStore.close();
    }
  });
});
