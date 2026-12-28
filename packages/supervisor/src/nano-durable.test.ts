import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openSqliteDb } from "@pa/memory";
import { DEFAULT_RESTART_LIMIT, type SocketEvent } from "@pa/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableTaskStore } from "./durable-store.js";
import { SocketBusClient } from "./socket-bus.js";
import { TaskSupervisor } from "./supervisor.js";

let sockCounter = 0;
function nextTempSocketPath(): string {
  sockCounter += 1;
  return `${process.env.PA_TEST_SOCKET_DIR ?? "/tmp"}/pa-nd-${process.pid}-${sockCounter}.sock`;
}

const cleanupPaths: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-nano-durable-"));
  cleanupPaths.push(dir);
  return dir;
}

function seedTask(
  store: DurableTaskStore,
  taskId: string,
  overrides: Partial<Parameters<DurableTaskStore["upsertTask"]>[0]> = {},
) {
  const now = new Date().toISOString();
  return store.upsertTask({
    taskId,
    workerKind: "pi",
    goal: `Goal for ${taskId}`,
    status: "running",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop();
    if (!p) continue;
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe("NanoDurable store", () => {
  it("migrates legacy supervisor_tasks table safely and preserves fields on partial upsertTask", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "legacy.db");

    const legacyDb = openSqliteDb(
      dbPath,
      `CREATE TABLE supervisor_tasks (
        task_id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        worker_kind TEXT NOT NULL,
        herdr_agent TEXT,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        block_kind TEXT,
        block_reason TEXT,
        worktree_path TEXT,
        worktree_branch TEXT,
        sedna_session_id TEXT,
        spec_json TEXT,
        receipt_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
    );
    legacyDb.close();

    const store = new DurableTaskStore(dbPath);
    try {
      const now = new Date().toISOString();
      const binding = {
        channel: "telegram",
        chatId: "chat-1",
        threadId: "thread-2",
        replyToMessageId: "msg-3",
        sessionKey: "sess-key-4",
      };

      seedTask(store, "t-legacy", {
        sessionFile: "/tmp/sessions/t-legacy.jsonl",
        consecutiveCrashes: 3,
        reworkAttempts: 2,
        replyBindingJson: JSON.stringify(binding),
        lastCheckpointAt: now,
      });

      // Partial update omitting all 5 NanoDurable fields must NOT overwrite them with NULL or 0.
      store.upsertTask({
        taskId: "t-legacy",
        workerKind: "pi",
        goal: "Updated goal",
        status: "running",
        createdAt: now,
        updatedAt: new Date().toISOString(),
      });

      const reloaded = store.getTask("t-legacy");
      expect(reloaded?.goal).toBe("Updated goal");
      expect(reloaded?.sessionFile).toBe("/tmp/sessions/t-legacy.jsonl");
      expect(reloaded?.consecutiveCrashes).toBe(3);
      expect(reloaded?.reworkAttempts).toBe(2);
      expect(reloaded?.replyBindingJson).toBe(JSON.stringify(binding));
      expect(reloaded?.lastCheckpointAt).toBe(now);

      // Helper getters/setters work cleanly.
      store.updateTaskSessionFile("t-legacy", "/tmp/sessions/t-legacy-v2.jsonl");
      expect(store.getTask("t-legacy")?.sessionFile).toBe("/tmp/sessions/t-legacy-v2.jsonl");

      const updatedBinding = { channel: "discord", chatId: "chan-9" };
      store.updateTaskReplyBinding("t-legacy", updatedBinding);
      expect(store.getTaskReplyBinding("t-legacy")).toEqual(updatedBinding);

      expect(store.getReworkAttempts("t-legacy")).toBe(2);
      expect(store.incrementReworkAttempts("t-legacy")).toBe(3);
      expect(store.getReworkAttempts("t-legacy")).toBe(3);
    } finally {
      store.close();
    }
  });

  it("memoStep replays safe steps, resets consecutive_crashes on commit, and hands back interrupted unsafe steps", async () => {
    const store = new DurableTaskStore(":memory:");
    try {
      seedTask(store, "t-memo", { consecutiveCrashes: 4 });

      let safeRuns = 0;
      const first = await store.memoStep("t-memo", "read-config", "safe", async () => {
        safeRuns += 1;
        return { ok: true, count: 42 };
      });
      expect(first).toEqual({ status: "executed", value: { ok: true, count: 42 } });
      expect(safeRuns).toBe(1);

      // Checkpoint commit must update lastCheckpointAt and reset consecutiveCrashes.
      const afterCommit = store.getTask("t-memo");
      expect(afterCommit?.consecutiveCrashes).toBe(0);
      expect(afterCommit?.lastCheckpointAt).toBeDefined();

      // Replaying completed step skips fn.
      const replay = await store.memoStep("t-memo", "read-config", "safe", async () => {
        safeRuns += 1;
        return { ok: false, count: 0 };
      });
      expect(replay).toEqual({ status: "replayed", value: { ok: true, count: 42 } });
      expect(safeRuns).toBe(1);

      // Failed step records error_json and rethrows.
      await expect(
        store.memoStep("t-memo", "flaky-step", "safe", async () => {
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");

      // Simulate crash while an unsafe step and a safe step are both "running".
      const unsafePromise = store.memoStep("t-memo", "send-email", "handoff_to_llm", () => {
        return new Promise<string>(() => {
          // Intentionally never resolves to simulate process crash mid-step.
        });
      });
      const safeRunningPromise = store.memoStep("t-memo", "fetch-status", "safe", () => {
        return new Promise<string>(() => {
          // Intentionally never resolves.
        });
      });
      void unsafePromise;
      void safeRunningPromise;

      const interrupted = store.markRunningUnsafeStepsInterrupted("t-memo");
      expect(interrupted.map((s) => s.stepKey)).toEqual(["send-email"]);
      expect(store.listInterruptedSteps("t-memo").map((s) => s.stepKey)).toEqual(["send-email"]);

      // Re-invoking the interrupted unsafe step hands back to LLM instead of re-executing.
      let unsafeReRan = false;
      const handoff = await store.memoStep("t-memo", "send-email", "handoff_to_llm", async () => {
        unsafeReRan = true;
        return "sent";
      });
      expect(handoff).toEqual({ status: "handoff_to_llm", stepKey: "send-email" });
      expect(unsafeReRan).toBe(false);

      // Re-invoking a still-running "never" step marks it interrupted and hands back.
      void store.memoStep("t-memo", "charge-card", "never", () => new Promise<string>(() => {}));
      const neverHandoff = await store.memoStep("t-memo", "charge-card", "never", () => "charged");
      expect(neverHandoff).toEqual({ status: "handoff_to_llm", stepKey: "charge-card" });
      expect(store.listInterruptedSteps("t-memo").map((s) => s.stepKey)).toContain("charge-card");
    } finally {
      store.close();
    }
  });

  it("effect_ledger blocks duplicate effectFingerprint and reused approvalNonce monotonically", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "effects.db");

    const store1 = new DurableTaskStore(dbPath);
    try {
      seedTask(store1, "t-eff");

      const first = store1.recordEffect("t-eff", "fp-email-1", "send_email", "nonce-1");
      expect(first.committed).toBe(true);
      expect(first.duplicate).toBe(false);
      expect(first.record?.status).toBe("committed");
      expect(store1.hasCommittedEffect("fp-email-1")).toBe(true);
      expect(store1.isApprovalNonceUsed("nonce-1")).toBe(true);

      const dupFp = store1.recordEffect("t-eff", "fp-email-1", "send_email", "nonce-2");
      expect(dupFp.committed).toBe(false);
      expect(dupFp.duplicate).toBe(true);
      expect(dupFp.reason).toBe("duplicate_effect");
      expect(store1.isApprovalNonceUsed("nonce-2")).toBe(false);

      const dupNonce = store1.recordEffect("t-eff", "fp-email-2", "send_email", "nonce-1");
      expect(dupNonce.committed).toBe(false);
      expect(dupNonce.duplicate).toBe(true);
      expect(dupNonce.reason).toBe("reused_nonce");
      expect(store1.hasCommittedEffect("fp-email-2")).toBe(false);

      // Multiple effects without approvalNonce must not collide.
      expect(store1.recordEffect("t-eff", "fp-no-nonce-1", "log").committed).toBe(true);
      expect(store1.recordEffect("t-eff", "fp-no-nonce-2", "log").committed).toBe(true);
    } finally {
      store1.close();
    }

    // Reopen to confirm persistence.
    const store2 = new DurableTaskStore(dbPath);
    try {
      expect(store2.hasCommittedEffect("fp-email-1")).toBe(true);
      expect(store2.isApprovalNonceUsed("nonce-1")).toBe(true);
      const dupAfterReopen = store2.recordEffect("t-eff", "fp-email-1", "send_email", "nonce-3");
      expect(dupAfterReopen.committed).toBe(false);
      expect(dupAfterReopen.reason).toBe("duplicate_effect");
    } finally {
      store2.close();
    }
  });

  it("persists durable_signals and durable_timers across store reopen", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "signals-timers.db");

    const nowMs = Date.parse("2026-12-28T06:00:00.000Z");
    const pastIso = new Date(nowMs - 60_000).toISOString();
    const futureIso = new Date(nowMs + 60_000).toISOString();

    const store1 = new DurableTaskStore(dbPath);
    let dueTimerId = "";
    try {
      seedTask(store1, "t-sig");
      store1.enqueueSignal("t-sig", "approval", { ok: true, seq: 1 });
      store1.enqueueSignal("t-sig", "approval", { ok: false, seq: 2 });
      store1.enqueueSignal("t-sig", "other", { seq: 3 });

      const due = store1.scheduleTimer("t-sig", pastIso, "retry check");
      dueTimerId = due.id;
      store1.scheduleTimer("t-sig", futureIso, "future check");
    } finally {
      store1.close();
    }

    const store2 = new DurableTaskStore(dbPath);
    try {
      const pending = store2.listPendingSignals("t-sig");
      expect(pending).toHaveLength(3);

      const consumed1 = store2.consumeSignal("t-sig", "approval");
      expect(consumed1?.payloadJson).toBe(JSON.stringify({ ok: true, seq: 1 }));
      expect(consumed1?.consumedAt).toBeDefined();

      const consumed2 = store2.consumeSignal("t-sig", "approval");
      expect(consumed2?.payloadJson).toBe(JSON.stringify({ ok: false, seq: 2 }));
      expect(store2.consumeSignal("t-sig", "approval")).toBeUndefined();

      expect(store2.listPendingSignals("t-sig").map((s) => s.signalName)).toEqual(["other"]);

      const dueTimers = store2.listDueTimers(new Date(nowMs).toISOString());
      expect(dueTimers).toHaveLength(1);
      expect(dueTimers[0]?.id).toBe(dueTimerId);
      expect(dueTimers[0]?.reason).toBe("retry check");

      expect(store2.markTimerFired(dueTimerId)).toBe(true);
      expect(store2.markTimerFired(dueTimerId)).toBe(false);
      expect(store2.listDueTimers(new Date(nowMs).toISOString())).toEqual([]);
    } finally {
      store2.close();
    }
  });
});

describe("NanoDurable recovery", () => {
  it("preserves reviewing tasks without marking interrupted", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "sup.db");
    const store = new DurableTaskStore(storePath);
    seedTask(store, "t-rev", { status: "reviewing" });
    expect(store.listActiveTasks().map((t) => t.taskId)).toEqual(["t-rev"]);
    store.close();

    const ledger = {
      appendFailure: vi.fn(),
      appendFileTrail: vi.fn(),
    };
    const supervisor = new TaskSupervisor({
      socketPath: nextTempSocketPath(),
      storePath,
      ledger,
    });
    await supervisor.start();
    try {
      const result = supervisor.recover();
      expect(result.recoveredReviewing?.map((t) => t.taskId)).toEqual(["t-rev"]);
      expect(result.markedInterrupted).toEqual([]);
      expect(supervisor.getTask("t-rev")?.status).toBe("reviewing");
      expect(ledger.appendFailure).not.toHaveBeenCalled();
    } finally {
      await supervisor.stop();
    }
  });

  it("trips restart_limit circuit breaker at consecutiveCrashes >= 5, emits block event, and supports resetRestartLimit", async () => {
    const dir = makeTempDir();
    const storePath = path.join(dir, "crash.db");
    const socketPath = nextTempSocketPath();

    const store = new DurableTaskStore(storePath);
    seedTask(store, "t-crash", {
      status: "running",
      consecutiveCrashes: DEFAULT_RESTART_LIMIT - 1,
    });
    // Also plant an unsafe running step to verify recovery interrupts it.
    void store.memoStep("t-crash", "write-external", "handoff_to_llm", () => new Promise(() => {}));
    store.close();

    const receivedEvents: SocketEvent[] = [];
    const supervisor = new TaskSupervisor({ socketPath, storePath });
    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    client.onEvent((event) => {
      receivedEvents.push(event);
    });
    await client.connect();

    try {
      const result = supervisor.recover();
      expect(result.markedInterrupted).toEqual([]);
      expect(result.parkedRestartLimit).toHaveLength(1);
      expect(result.parkedRestartLimit?.[0]?.taskId).toBe("t-crash");
      expect(result.parkedRestartLimit?.[0]?.status).toBe("blocked");
      expect(result.parkedRestartLimit?.[0]?.blockKind).toBe("restart_limit");
      expect(result.parkedRestartLimit?.[0]?.consecutiveCrashes).toBe(DEFAULT_RESTART_LIMIT);
      expect(result.recoveredBlocked.map((t) => t.taskId)).toContain("t-crash");

      // Wait briefly for socket event delivery.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const blockEvent = receivedEvents.find(
        (ev) => ev.type === "block" && ev.taskId === "t-crash",
      );
      expect(blockEvent).toBeDefined();
      if (blockEvent?.type === "block") {
        expect(blockEvent.reason).toContain(`(${DEFAULT_RESTART_LIMIT}/${DEFAULT_RESTART_LIMIT})`);
      }

      // Verify unsafe step was marked interrupted and resetRestartLimit clears circuit breaker.
      const checkStore = new DurableTaskStore(storePath);
      try {
        expect(checkStore.listInterruptedSteps("t-crash").map((s) => s.stepKey)).toEqual([
          "write-external",
        ]);
        const reset = checkStore.resetRestartLimit("t-crash");
        expect(reset?.status).toBe("interrupted");
        expect(reset?.consecutiveCrashes).toBe(0);
        expect(reset?.blockKind).toBeUndefined();
        expect(reset?.blockReason).toBeUndefined();
      } finally {
        checkStore.close();
      }
    } finally {
      await client.close();
      await supervisor.stop();
    }
  });
});
