import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { L3Ledger, openMemoryDb } from "@pa/memory";
import { type SocketEvent, WorkerInspectResultSchema, type WorkerMessage } from "@pa/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableTaskStore } from "./durable-store.js";
import { SocketBusClient } from "./socket-bus.js";
import { type TaskRecord, TaskSupervisor } from "./supervisor.js";

let sockCounter = 0;
function nextTempSocketPath(): string {
  sockCounter += 1;
  return `${process.env.PA_TEST_SOCKET_DIR ?? "/tmp"}/pa-dur-${process.pid}-${sockCounter}.sock`;
}

const cleanupPaths: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-durable-sup-"));
  cleanupPaths.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop();
    if (!p) {
      continue;
    }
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

  it("listEvents returns the latest events in ascending order when more than 200 exist", () => {
    const store = new DurableTaskStore(":memory:");
    try {
      for (let i = 1; i <= 215; i += 1) {
        store.appendEvent("t-many", "state", { summary: `ev-${i}` });
      }
      const last200 = store.listEvents("t-many", 200);
      expect(last200).toHaveLength(200);
      expect((last200[0]?.payload as { summary?: string } | undefined)?.summary).toBe("ev-16");
      expect((last200[199]?.payload as { summary?: string } | undefined)?.summary).toBe("ev-215");

      const last10 = store.listEvents("t-many", 10);
      expect(last10.map((ev) => (ev.payload as { summary: string }).summary)).toEqual(
        Array.from({ length: 10 }, (_, idx) => `ev-${206 + idx}`),
      );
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

describe("TaskSupervisor comms & inspection", () => {
  it("askRouter blocks with need_input, auto-resumes via sendMessage, and persists question & answer messages", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "ask-router.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const store = new DurableTaskStore(storePath);
    const sup = new TaskSupervisor({ socketPath, durableStore: store });
    let receivedAnswer = "";

    sup.registerRunner("headless", {
      async execute(spec, ctx) {
        receivedAnswer = await ctx.askRouter("Which target environment?", ["staging", "prod"]);
        return {
          taskId: spec.taskId,
          workerKind: "headless",
          status: "completed",
          summary: `Deployed to ${receivedAnswer}`,
          artifacts: [],
          verification: { passed: true, evidence: receivedAnswer },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    await sup.start();

    const client = new SocketBusClient(socketPath);
    const events: SocketEvent[] = [];
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    await sup.dispatch({
      taskId: "ask-1",
      workerKind: "headless",
      goal: "Deploy release",
      instructions: "Ask target env then deploy",
    });

    await new Promise((r) => setTimeout(r, 25));
    const blocked = sup.getTask("ask-1");
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.blockKind).toBe("need_input");
    expect(blocked?.blockReason).toBe("Which target environment?");

    const blockEvent = events.find((e) => e.type === "block" && e.taskId === "ask-1");
    expect(blockEvent && blockEvent.type === "block" ? blockEvent.choices : undefined).toEqual([
      "staging",
      "prod",
    ]);

    const sent = await sup.sendMessage("ask-1", "staging", "steer");
    expect(sent.direction).toBe("router_to_worker");
    expect(sent.mode).toBe("steer");
    expect(sent.text).toBe("staging");

    const done = await sup.waitForTask("ask-1");
    expect(done.status).toBe("completed");
    expect(receivedAnswer).toBe("staging");

    const persisted = store.listMessages("ask-1");
    expect(persisted.map((m) => ({ direction: m.direction, mode: m.mode, text: m.text }))).toEqual([
      {
        direction: "worker_to_router",
        mode: "question",
        text: "Which target environment?",
      },
      { direction: "router_to_worker", mode: "steer", text: "staging" },
      { direction: "router_to_worker", mode: "answer", text: "staging" },
    ]);

    client.close();
    await sup.stop();
    store.close();
  });

  it("delivers mid-flight steering messages (pre-registered and queued-before-subscribe) and persists them", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "steering.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const store = new DurableTaskStore(storePath);
    const sup = new TaskSupervisor({ socketPath, durableStore: store });

    const preReceived: WorkerMessage[] = [];
    const lateReceived: WorkerMessage[] = [];
    let releasePre!: () => void;
    let releaseLate!: () => void;
    let subscribeLate!: () => void;

    sup.registerRunner("pi", {
      async execute(spec, ctx) {
        if (spec.taskId === "steer-pre") {
          ctx.onSteeringMessage(async (msg) => {
            preReceived.push(msg);
          });
          await new Promise<void>((resolve) => {
            releasePre = resolve;
          });
        } else {
          await new Promise<void>((resolve) => {
            subscribeLate = resolve;
          });
          ctx.onSteeringMessage(async (msg) => {
            lateReceived.push(msg);
          });
          await new Promise<void>((resolve) => {
            releaseLate = resolve;
          });
        }
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "Done",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    await sup.start();

    // Unknown task throws clear error.
    await expect(sup.sendMessage("missing-task", "hello")).rejects.toThrow(/Unknown taskId/);

    // Pre-registered subscriber receives steer & followup messages in order.
    await sup.dispatch({
      taskId: "steer-pre",
      workerKind: "pi",
      goal: "Handle live steering",
      instructions: "Wait for steering",
    });
    await new Promise((r) => setTimeout(r, 20));
    await sup.sendMessage("steer-pre", "focus on tests", "steer");
    await sup.sendMessage("steer-pre", "summarize diff after", "followup");
    expect(preReceived.map((m) => [m.mode, m.text])).toEqual([
      ["steer", "focus on tests"],
      ["followup", "summarize diff after"],
    ]);
    releasePre();
    await sup.waitForTask("steer-pre");

    // Completed task rejects sendMessage without persisting message or emitting running state.
    const eventCountBefore = store.listEvents("steer-pre").length;
    await expect(sup.sendMessage("steer-pre", "post-completion note", "followup")).rejects.toThrow(
      /Cannot send message to terminal task steer-pre \(status: completed\)/,
    );
    expect(store.listMessages("steer-pre")).toHaveLength(2);
    expect(store.listEvents("steer-pre")).toHaveLength(eventCountBefore);

    // Queued before subscribe: messages are delivered in order immediately on subscribe.
    await sup.dispatch({
      taskId: "steer-late",
      workerKind: "pi",
      goal: "Handle queued steering",
      instructions: "Subscribe late",
    });
    await new Promise((r) => setTimeout(r, 20));
    await sup.sendMessage("steer-late", "early-1", "steer");
    await sup.sendMessage("steer-late", "early-2", "followup");
    expect(lateReceived).toHaveLength(0);

    subscribeLate();
    await new Promise((r) => setTimeout(r, 25));
    expect(lateReceived.map((m) => [m.mode, m.text])).toEqual([
      ["steer", "early-1"],
      ["followup", "early-2"],
    ]);
    releaseLate();
    await sup.waitForTask("steer-late");

    expect(store.listMessages("steer-late").map((m) => m.text)).toEqual(["early-1", "early-2"]);

    await sup.stop();
    store.close();
  });

  it("inspectTask caps outputTail and total serialized JSON to <= 2048 UTF-8 bytes with valid UTF-8", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "inspect.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const store = new DurableTaskStore(storePath);
    const sup = new TaskSupervisor({ socketPath, durableStore: store });
    let releaseTask!: () => void;

    sup.registerRunner("headless", {
      async execute(spec, ctx) {
        ctx.registerInspector((tailLines) => {
          const chunk = `行日志输出-${"中文🚀".repeat(10)} (tail=${tailLines})\n`;
          return chunk.repeat(60);
        });
        for (let i = 0; i < 12; i += 1) {
          ctx.emitState("running", `Step ${i} ${"x".repeat(40)}`);
        }
        await new Promise<void>((resolve) => {
          releaseTask = resolve;
        });
        return {
          taskId: spec.taskId,
          workerKind: "headless",
          status: "completed",
          summary: "Done",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    await sup.start();

    await sup.dispatch({
      taskId: "inspect-1",
      workerKind: "headless",
      goal: "Produce lots of output",
      instructions: "Emit logs and register inspector",
    });
    await new Promise((r) => setTimeout(r, 25));

    for (let i = 0; i < 12; i += 1) {
      await sup.sendMessage("inspect-1", `Message ${i} ${"m".repeat(50)}`, "followup");
    }

    const inspected = await sup.inspectTask("inspect-1", 30);
    const parsed = WorkerInspectResultSchema.parse(inspected);
    expect(parsed.taskId).toBe("inspect-1");
    expect(parsed.truncated).toBe(true);
    expect(Buffer.byteLength(parsed.outputTail ?? "", "utf8")).toBeLessThanOrEqual(1536);
    expect(Buffer.byteLength(JSON.stringify(parsed), "utf8")).toBeLessThanOrEqual(2048);
    expect(parsed.outputTail ?? "").not.toContain("\uFFFD");

    await expect(sup.inspectTask("unknown-id")).rejects.toThrow(/Unknown taskId/);

    releaseTask();
    await sup.waitForTask("inspect-1");
    await sup.stop();
    store.close();
  });

  it("inspectTask returns the latest 10 events when a task has more than 200 persisted events", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "inspect-many-events.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const store = new DurableTaskStore(storePath);
    const now = new Date().toISOString();
    store.upsertTask({
      taskId: "many-ev",
      workerKind: "headless",
      goal: "Emit many events",
      status: "blocked",
      blockKind: "approval_required",
      blockReason: "Waiting",
      createdAt: now,
      updatedAt: now,
    });
    for (let i = 1; i <= 215; i += 1) {
      store.appendEvent("many-ev", "state", { summary: `ev-${i}` });
    }

    const sup = new TaskSupervisor({ socketPath, durableStore: store });
    await sup.start();
    sup.recover();

    const inspected = await sup.inspectTask("many-ev", 30);
    expect(inspected.recentEvents.map((ev) => ev.summary)).toEqual(
      Array.from({ length: 10 }, (_, idx) => `ev-${206 + idx}`),
    );

    await sup.stop();
    store.close();
  });

  it("marks recovered blocked task cancelled with exitCode 1 on /deny without onRecoveredResume", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "recovered-deny.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const seedStore = new DurableTaskStore(storePath);
    const now = new Date().toISOString();
    seedStore.upsertTask({
      taskId: "blocked-deny",
      workerKind: "sedna",
      goal: "Approve risky action",
      status: "blocked",
      blockKind: "approval_required",
      blockReason: "Needs approval",
      createdAt: now,
      updatedAt: now,
    });
    seedStore.close();

    const sup = new TaskSupervisor({ socketPath, storePath });
    await sup.start();
    const client = new SocketBusClient(socketPath);
    const receivedEvents: SocketEvent[] = [];
    client.onEvent((ev) => receivedEvents.push(ev));
    await client.connect();

    expect(sup.recover().recoveredBlocked.map((t) => t.taskId)).toEqual(["blocked-deny"]);

    const waitPromise = sup.waitForTask("blocked-deny");
    sup.resumeTask("blocked-deny", { approved: false });
    const finalRecord = await waitPromise;

    expect(finalRecord.status).toBe("cancelled");
    expect(finalRecord.blockKind).toBeUndefined();
    expect(finalRecord.blockReason).toBeUndefined();

    await new Promise((r) => setTimeout(r, 30));
    expect(receivedEvents.some((e) => e.type === "state" && e.phase === "resumed")).toBe(false);
    const exitEvent = receivedEvents.find((e) => e.type === "exit" && e.taskId === "blocked-deny");
    expect(exitEvent?.type === "exit" ? exitEvent.exitCode : undefined).toBe(1);

    await client.close();
    await sup.stop();

    const checkStore = new DurableTaskStore(storePath);
    try {
      expect(checkStore.getTask("blocked-deny")?.status).toBe("cancelled");
      const persistedExit = checkStore
        .listEvents("blocked-deny")
        .find((e) => e.eventType === "exit");
      expect((persistedExit?.payload as { exitCode?: number } | undefined)?.exitCode).toBe(1);
    } finally {
      checkStore.close();
    }
  });

  it("falls back to durableStore in getTask, listTasks, and inspectTask across restarts", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "supervisor.db");
    const socketPath = nextTempSocketPath();

    const seed = new DurableTaskStore(storePath);
    const now = new Date().toISOString();
    seed.upsertTask({
      taskId: "task-done-old",
      workerKind: "headless",
      goal: "Run git status",
      status: "completed",
      receipt: {
        taskId: "task-done-old",
        workerKind: "headless",
        status: "completed",
        summary: "Clean working tree",
        artifacts: [],
        verification: { passed: true, evidence: "exit 0: nothing to commit" },
        fileTrails: [],
        nextActions: [],
      },
      createdAt: now,
      updatedAt: now,
    });
    seed.appendEvent("task-done-old", "exit", {
      type: "exit",
      taskId: "task-done-old",
      workerKind: "headless",
      exitCode: 0,
      durationMs: 12,
      timestamp: now,
    });
    seed.upsertTask({
      taskId: "task-fail-old",
      workerKind: "herdr",
      goal: "Research markdown",
      status: "failed",
      receipt: {
        taskId: "task-fail-old",
        workerKind: "herdr",
        status: "failed",
        summary: "Herdr runtime is not active",
        artifacts: [],
        verification: { passed: false, evidence: "HERDR_ENV=1 missing" },
        fileTrails: [],
        nextActions: [],
      },
      createdAt: now,
      updatedAt: now,
    });
    seed.close();

    // Fresh supervisor simulates post-restart empty in-memory map
    const sup = new TaskSupervisor({ socketPath, storePath });
    await sup.start();
    try {
      const doneTask = sup.getTask("task-done-old");
      expect(doneTask?.status).toBe("completed");
      expect(doneTask?.receipt?.summary).toBe("Clean working tree");

      const listIds = sup.listTasks().map((t) => t.taskId);
      expect(listIds).toContain("task-done-old");
      expect(listIds).toContain("task-fail-old");

      const inspectedDone = await sup.inspectTask("task-done-old");
      expect(inspectedDone.status).toBe("completed");
      expect(inspectedDone.outputTail).toContain("Clean working tree");
      expect(inspectedDone.outputTail).toContain("exit 0: nothing to commit");
      expect(inspectedDone.recentEvents.some((e) => e.eventType === "exit")).toBe(true);

      const inspectedFail = await sup.inspectTask("task-fail-old");
      expect(inspectedFail.status).toBe("failed");
      expect(inspectedFail.outputTail).toContain("Herdr runtime is not active");
      expect(inspectedFail.outputTail).toContain("HERDR_ENV=1 missing");

      await expect(sup.inspectTask("task-nonexistent")).rejects.toThrow(
        "Unknown taskId: task-nonexistent",
      );
    } finally {
      await sup.stop();
    }
  });
});
