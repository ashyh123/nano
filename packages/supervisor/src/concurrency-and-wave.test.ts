import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openSqliteDb } from "@pa/memory";
import type { SocketEvent, WaveSettledEvent, WorkerDoneReceipt } from "@pa/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { DurableTaskStore } from "./durable-store.js";
import { HerdrAdapter, type HerdrWorktreeResult } from "./herdr-adapter.js";
import { SocketBusClient } from "./socket-bus.js";
import { TaskSupervisor } from "./supervisor.js";

let sockCounter = 0;
function nextTempSocketPath(): string {
  sockCounter += 1;
  return `${process.env.PA_TEST_SOCKET_DIR ?? "/tmp"}/pa-cw-${process.pid}-${sockCounter}.sock`;
}

const cleanupPaths: string[] = [];

afterEach(() => {
  delete process.env.PA_MAX_CONCURRENT_TASKS;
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

function makeDeferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function okReceipt(
  taskId: string,
  workerKind: WorkerDoneReceipt["workerKind"],
  overrides?: Partial<WorkerDoneReceipt>,
): WorkerDoneReceipt {
  return {
    taskId,
    workerKind,
    status: "completed",
    summary: `done ${taskId}`,
    artifacts: [],
    verification: { passed: true, evidence: "ok" },
    fileTrails: [],
    nextActions: [],
    ...overrides,
  };
}

async function viWaitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("TaskSupervisor concurrency & non-HOL scheduling", () => {
  it("enforces global concurrency limit from PA_MAX_CONCURRENT_TASKS and per-kind caps", async () => {
    process.env.PA_MAX_CONCURRENT_TASKS = "2";
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const gates = new Map<string, ReturnType<typeof makeDeferred>>();
    let currentRunning = 0;
    let peakRunning = 0;

    const supervisor = new TaskSupervisor({ socketPath });
    supervisor.registerRunner("headless", {
      async execute(spec) {
        currentRunning += 1;
        peakRunning = Math.max(peakRunning, currentRunning);
        const gate = makeDeferred();
        gates.set(spec.taskId, gate);
        try {
          await gate.promise;
          return okReceipt(spec.taskId, "headless");
        } finally {
          currentRunning -= 1;
        }
      },
    });

    await supervisor.start();
    try {
      await supervisor.dispatch({
        taskId: "g-1",
        workerKind: "headless",
        goal: "g1",
        instructions: "run",
      });
      await supervisor.dispatch({
        taskId: "g-2",
        workerKind: "headless",
        goal: "g2",
        instructions: "run",
      });
      await supervisor.dispatch({
        taskId: "g-3",
        workerKind: "headless",
        goal: "g3",
        instructions: "run",
      });

      await viWaitFor(() => gates.has("g-1") && gates.has("g-2"));
      expect(supervisor.getTask("g-3")?.status).toBe("queued");
      expect(peakRunning).toBe(2);

      gates.get("g-1")?.resolve();
      await viWaitFor(() => gates.has("g-3"));
      expect(peakRunning).toBe(2);

      gates.get("g-2")?.resolve();
      gates.get("g-3")?.resolve();
      await Promise.all([
        supervisor.waitForTask("g-1"),
        supervisor.waitForTask("g-2"),
        supervisor.waitForTask("g-3"),
      ]);
      expect(peakRunning).toBe(2);
    } finally {
      await supervisor.stop();
    }

    // Explicit per-kind cap override
    delete process.env.PA_MAX_CONCURRENT_TASKS;
    const sock2 = nextTempSocketPath();
    cleanupPaths.push(sock2);
    const kindGates = new Map<string, ReturnType<typeof makeDeferred>>();
    let kindActive = 0;
    let kindPeak = 0;
    const sup2 = new TaskSupervisor({
      socketPath: sock2,
      concurrency: { maxGlobal: 4, perWorkerKind: { pi: 2 } },
    });
    sup2.registerRunner("pi", {
      async execute(spec) {
        kindActive += 1;
        kindPeak = Math.max(kindPeak, kindActive);
        const gate = makeDeferred();
        kindGates.set(spec.taskId, gate);
        try {
          await gate.promise;
          return okReceipt(spec.taskId, "pi");
        } finally {
          kindActive -= 1;
        }
      },
    });
    await sup2.start();
    try {
      await sup2.dispatch({ taskId: "p-1", workerKind: "pi", goal: "p1", instructions: "run" });
      await sup2.dispatch({ taskId: "p-2", workerKind: "pi", goal: "p2", instructions: "run" });
      await sup2.dispatch({ taskId: "p-3", workerKind: "pi", goal: "p3", instructions: "run" });
      await viWaitFor(() => kindGates.has("p-1") && kindGates.has("p-2"));
      expect(sup2.getTask("p-3")?.status).toBe("queued");
      expect(kindPeak).toBe(2);
      kindGates.get("p-1")?.resolve();
      await viWaitFor(() => kindGates.has("p-3"));
      kindGates.get("p-2")?.resolve();
      kindGates.get("p-3")?.resolve();
      await Promise.all([
        sup2.waitForTask("p-1"),
        sup2.waitForTask("p-2"),
        sup2.waitForTask("p-3"),
      ]);
      expect(kindPeak).toBe(2);
    } finally {
      await sup2.stop();
    }
  });

  it("uses non-HOL scheduling so queued cua tasks do not block subsequent pi tasks", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const gates = new Map<string, ReturnType<typeof makeDeferred>>();
    const started: string[] = [];

    const supervisor = new TaskSupervisor({
      socketPath,
      concurrency: { maxGlobal: 3, perWorkerKind: { cua: 1, pi: 2 } },
    });
    supervisor.registerRunner("cua", {
      async execute(spec) {
        started.push(spec.taskId);
        const gate = makeDeferred();
        gates.set(spec.taskId, gate);
        await gate.promise;
        return okReceipt(spec.taskId, "cua");
      },
    });
    supervisor.registerRunner("pi", {
      async execute(spec) {
        started.push(spec.taskId);
        const gate = makeDeferred();
        gates.set(spec.taskId, gate);
        await gate.promise;
        return okReceipt(spec.taskId, "pi");
      },
    });

    await supervisor.start();
    try {
      await supervisor.dispatch({
        taskId: "cua-1",
        workerKind: "cua",
        goal: "c1",
        instructions: "r",
      });
      await supervisor.dispatch({
        taskId: "cua-2",
        workerKind: "cua",
        goal: "c2",
        instructions: "r",
      });
      await supervisor.dispatch({
        taskId: "pi-1",
        workerKind: "pi",
        goal: "p1",
        instructions: "r",
      });

      await viWaitFor(() => gates.has("cua-1") && gates.has("pi-1"));
      expect(supervisor.getTask("cua-2")?.status).toBe("queued");
      expect(started).toEqual(["cua-1", "pi-1"]);

      gates.get("cua-1")?.resolve();
      await viWaitFor(() => gates.has("cua-2"));
      gates.get("pi-1")?.resolve();
      gates.get("cua-2")?.resolve();

      await Promise.all([
        supervisor.waitForTask("cua-1"),
        supervisor.waitForTask("cua-2"),
        supervisor.waitForTask("pi-1"),
      ]);
    } finally {
      await supervisor.stop();
    }
  });

  it("holds slots when cua blocks and releases slots when non-cua blocks", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const started: string[] = [];
    const supervisor = new TaskSupervisor({
      socketPath,
      concurrency: { maxGlobal: 1, perWorkerKind: { cua: 1, sedna: 1 } },
    });

    supervisor.registerRunner("cua", {
      async execute(spec, ctx) {
        started.push(spec.taskId);
        ctx.emitBlock({
          blockKind: "approval_required",
          reason: "Need desktop focus approval",
          resumeHint: "approve",
        });
        await ctx.waitForResume();
        return okReceipt(spec.taskId, "cua");
      },
    });
    supervisor.registerRunner("sedna", {
      async execute(spec, ctx) {
        started.push(spec.taskId);
        if (spec.taskId === "sedna-1") {
          ctx.emitBlock({
            blockKind: "sedna_handoff",
            reason: "2FA needed",
            resumeHint: "complete 2FA",
          });
          await ctx.waitForResume();
        }
        return okReceipt(spec.taskId, "sedna");
      },
    });

    await supervisor.start();
    try {
      // 1. cua blocks -> keeps global/per-kind slot occupied
      await supervisor.dispatch({
        taskId: "cua-b",
        workerKind: "cua",
        goal: "c",
        instructions: "r",
      });
      await viWaitFor(() => supervisor.getTask("cua-b")?.status === "blocked");
      await supervisor.dispatch({
        taskId: "sedna-wait",
        workerKind: "sedna",
        goal: "s",
        instructions: "r",
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(supervisor.getTask("sedna-wait")?.status).toBe("queued");

      supervisor.resumeTask("cua-b", { approved: true });
      await supervisor.waitForTask("cua-b");
      await supervisor.waitForTask("sedna-wait");
      expect(started).toEqual(["cua-b", "sedna-wait"]);

      // 2. non-cua blocks -> releases slot immediately so queued task runs
      await supervisor.dispatch({
        taskId: "sedna-1",
        workerKind: "sedna",
        goal: "s1",
        instructions: "r",
      });
      await viWaitFor(() => supervisor.getTask("sedna-1")?.status === "blocked");
      await supervisor.dispatch({
        taskId: "sedna-2",
        workerKind: "sedna",
        goal: "s2",
        instructions: "r",
      });
      const rec2 = await supervisor.waitForTask("sedna-2");
      expect(rec2.status).toBe("completed");
      expect(supervisor.getTask("sedna-1")?.status).toBe("blocked");

      // Resuming sedna-1 proceeds directly without re-queueing
      supervisor.resumeTask("sedna-1", { approved: true });
      const rec1 = await supervisor.waitForTask("sedna-1");
      expect(rec1.status).toBe("completed");
    } finally {
      await supervisor.stop();
    }
  });

  it("re-acquires slots on non-cua resume, prioritizes pendingResumeQueue over pendingQueue, and cleans up cancelled queued resumes", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const gates = new Map<string, ReturnType<typeof makeDeferred>>();
    const resumeOrder: string[] = [];
    let activeSedna = 0;
    let peakSedna = 0;

    const supervisor = new TaskSupervisor({
      socketPath,
      concurrency: { maxGlobal: 2, perWorkerKind: { sedna: 1, headless: 1 } },
    });

    supervisor.registerRunner("sedna", {
      async execute(spec, ctx) {
        activeSedna += 1;
        peakSedna = Math.max(peakSedna, activeSedna);
        try {
          if (spec.taskId === "rs-1" || spec.taskId === "rc-1") {
            ctx.emitBlock({
              blockKind: "sedna_handoff",
              reason: "2FA needed",
              resumeHint: "resume",
            });
            activeSedna -= 1;
            try {
              await ctx.waitForResume();
            } finally {
              activeSedna += 1;
            }
            peakSedna = Math.max(peakSedna, activeSedna);
            resumeOrder.push(spec.taskId);
            const gate = makeDeferred();
            gates.set(`${spec.taskId}-post`, gate);
            await gate.promise;
            return okReceipt(spec.taskId, "sedna");
          }
          resumeOrder.push(spec.taskId);
          const gate = makeDeferred();
          gates.set(spec.taskId, gate);
          await gate.promise;
          return okReceipt(spec.taskId, "sedna");
        } finally {
          activeSedna -= 1;
        }
      },
    });

    supervisor.registerRunner("headless", {
      async execute(spec) {
        return okReceipt(spec.taskId, "headless");
      },
    });

    await supervisor.start();
    try {
      // rs-1 blocks and releases its sedna slot
      await supervisor.dispatch({
        taskId: "rs-1",
        workerKind: "sedna",
        goal: "blocked task",
        instructions: "r",
      });
      await viWaitFor(() => supervisor.getTask("rs-1")?.status === "blocked");

      // rs-2 takes the sole sedna slot; rs-3 waits in pendingQueue
      await supervisor.dispatch({
        taskId: "rs-2",
        workerKind: "sedna",
        goal: "holder",
        instructions: "r",
      });
      await viWaitFor(() => gates.has("rs-2"));
      await supervisor.dispatch({
        taskId: "rs-3",
        workerKind: "sedna",
        goal: "queued new",
        instructions: "r",
      });
      expect(supervisor.getTask("rs-3")?.status).toBe("queued");

      // Resuming rs-1 while sedna slot is full queues it instead of breaching perWorkerKind=1
      supervisor.resumeTask("rs-1", { approved: true });
      expect(supervisor.getTask("rs-1")?.status).toBe("queued");
      await new Promise((r) => setTimeout(r, 20));
      expect(resumeOrder).toEqual(["rs-2"]);
      expect(peakSedna).toBe(1);

      // Headless task still runs immediately because maxGlobal=2 has spare capacity
      await supervisor.dispatch({
        taskId: "h-free",
        workerKind: "headless",
        goal: "free slot",
        instructions: "r",
      });
      expect((await supervisor.waitForTask("h-free")).status).toBe("completed");
      expect(resumeOrder).toEqual(["rs-2"]);

      // Releasing rs-2 drains rs-1 (pendingResumeQueue) BEFORE rs-3 (pendingQueue)
      gates.get("rs-2")?.resolve();
      await viWaitFor(() => gates.has("rs-1-post"));
      expect(resumeOrder).toEqual(["rs-2", "rs-1"]);
      expect(supervisor.getTask("rs-3")?.status).toBe("queued");
      expect(peakSedna).toBe(1);

      gates.get("rs-1-post")?.resolve();
      await viWaitFor(() => gates.has("rs-3"));
      expect(resumeOrder).toEqual(["rs-2", "rs-1", "rs-3"]);
      expect(peakSedna).toBe(1);
      gates.get("rs-3")?.resolve();
      await Promise.all([
        supervisor.waitForTask("rs-1"),
        supervisor.waitForTask("rs-2"),
        supervisor.waitForTask("rs-3"),
      ]);

      // cancelTask cleans up a task waiting in pendingResumeQueue
      await supervisor.dispatch({
        taskId: "rc-1",
        workerKind: "sedna",
        goal: "cancel queued resume",
        instructions: "r",
      });
      await viWaitFor(() => supervisor.getTask("rc-1")?.status === "blocked");
      await supervisor.dispatch({
        taskId: "rc-2",
        workerKind: "sedna",
        goal: "hold slot for cancel test",
        instructions: "r",
      });
      await viWaitFor(() => gates.has("rc-2"));

      supervisor.resumeTask("rc-1", { approved: true });
      expect(supervisor.getTask("rc-1")?.status).toBe("queued");
      supervisor.cancelTask("rc-1", "no longer needed");

      const cancelledRec = await supervisor.waitForTask("rc-1");
      expect(cancelledRec.status).toBe("cancelled");
      expect(gates.has("rc-1-post")).toBe(false);

      gates.get("rc-2")?.resolve();
      expect((await supervisor.waitForTask("rc-2")).status).toBe("completed");
      expect(gates.has("rc-1-post")).toBe(false);
    } finally {
      await supervisor.stop();
    }
  });

  it("defers worktree creation until slot acquisition so cancelling queued task creates zero worktrees", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    let createWorktreeCalls = 0;
    const fakeAdapter = new HerdrAdapter({ env: {} });
    fakeAdapter.createWorktree = async (repoRoot, taskId): Promise<HerdrWorktreeResult> => {
      createWorktreeCalls += 1;
      return {
        repoRoot,
        worktreePath: path.join(repoRoot, ".pa-worktrees", taskId),
        branch: `pa/${taskId}`,
        backend: "git-worktree",
      };
    };

    const gate = makeDeferred();
    const supervisor = new TaskSupervisor({
      socketPath,
      herdr: fakeAdapter,
      concurrency: { maxGlobal: 1, perWorkerKind: { pi: 1 } },
    });
    supervisor.registerRunner("pi", {
      async execute(spec) {
        if (spec.taskId === "wt-holder") {
          await gate.promise;
        }
        return okReceipt(spec.taskId, "pi");
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    const events: SocketEvent[] = [];
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      await supervisor.dispatch({
        taskId: "wt-holder",
        workerKind: "pi",
        goal: "hold slot",
        instructions: "wait",
        repoRoot: "/tmp/fake-repo",
      });
      await viWaitFor(() => supervisor.getTask("wt-holder")?.status === "running");

      const queuedRec = await supervisor.dispatch({
        taskId: "wt-queued-cancel",
        workerKind: "pi",
        goal: "queued task",
        instructions: "never runs",
        repoRoot: "/tmp/fake-repo",
      });
      expect(queuedRec.status).toBe("queued");
      expect(queuedRec.repoRoot).toBe("/tmp/fake-repo");
      expect(createWorktreeCalls).toBe(1);

      supervisor.cancelTask("wt-queued-cancel", "no longer needed");
      const cancelledRec = await supervisor.waitForTask("wt-queued-cancel");
      expect(cancelledRec.status).toBe("cancelled");
      expect(createWorktreeCalls).toBe(1);

      await viWaitFor(() =>
        events.some((e) => e.type === "exit" && e.taskId === "wt-queued-cancel"),
      );
      const exitEv = events.find((e) => e.type === "exit" && e.taskId === "wt-queued-cancel");
      expect(exitEv?.type === "exit" && exitEv.exitCode).toBe(1);
      expect(exitEv?.type === "exit" && exitEv.durationMs).toBe(0);

      gate.resolve();
      await supervisor.waitForTask("wt-holder");
      expect(createWorktreeCalls).toBe(1);
    } finally {
      await client.close();
      await supervisor.stop();
    }
  });
});

describe("TaskSupervisor wave batching & settlement", () => {
  it("settles wake=all waves on completed and partial_failed, forwards waveId, and passes block events immediately", async () => {
    const socketPath = nextTempSocketPath();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-wave-"));
    const storePath = path.join(tmpDir, "supervisor.db");
    cleanupPaths.push(socketPath, tmpDir);

    const supervisor = new TaskSupervisor({ socketPath, storePath });
    supervisor.registerRunner("headless", {
      async execute(spec, ctx) {
        ctx.emitProgress("status", `working on ${spec.taskId}`);
        if (spec.taskId === "w1-block") {
          ctx.emitBlock({
            blockKind: "need_input",
            reason: "Which env?",
            resumeHint: "answer",
          });
          await ctx.waitForResume();
        }
        if (spec.taskId === "w2-fail") {
          return okReceipt(spec.taskId, "headless", {
            status: "failed",
            verification: { passed: false, evidence: "boom" },
          });
        }
        return okReceipt(spec.taskId, "headless");
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    const events: SocketEvent[] = [];
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      // Wave 1: all completed with a mid-wave block event
      const batch1 = await supervisor.dispatchBatch({
        waveId: "wave-ok",
        goal: "Parallel read",
        wakeMode: "all",
        tasks: [
          {
            taskId: "w1-a",
            workerKind: "headless",
            goal: "task a",
            instructions: "run",
            metadata: { idempotencyKey: "wave-ok-key-a" },
          },
          { taskId: "w1-block", workerKind: "headless", goal: "task b", instructions: "run" },
        ],
      });
      expect(batch1.waveId).toBe("wave-ok");
      expect(batch1.taskIds).toEqual(["w1-a", "w1-block"]);
      expect(supervisor.getWave("wave-ok")?.status).toBe("active");

      await viWaitFor(() =>
        events.some((e) => e.type === "block" && e.taskId === "w1-block" && e.waveId === "wave-ok"),
      );
      expect(events.some((e) => e.type === "wave_settled" && e.waveId === "wave-ok")).toBe(false);

      supervisor.resumeTask("w1-block", { answer: "prod" });
      await viWaitFor(() =>
        events.some((e) => e.type === "wave_settled" && e.waveId === "wave-ok"),
      );

      const settled1 = events.find(
        (e): e is WaveSettledEvent => e.type === "wave_settled" && e.waveId === "wave-ok",
      );
      expect(settled1?.status).toBe("completed");
      expect(settled1?.completedCount).toBe(2);
      expect(settled1?.failedCount).toBe(0);
      expect(settled1?.goal).toBe("Parallel read");
      expect(supervisor.getWave("wave-ok")?.status).toBe("completed");
      expect(supervisor.getWave("wave-ok")?.settledAt).toBeTruthy();

      const w1Events = events.filter((e) => e.type !== "wave_settled" && e.taskId === "w1-a");
      expect(w1Events.length).toBeGreaterThanOrEqual(3);
      expect(w1Events.every((e) => e.waveId === "wave-ok")).toBe(true);

      // Reject cross-wave idempotencyKey reuse
      await expect(
        supervisor.dispatchBatch({
          waveId: "wave-dup-key",
          wakeMode: "all",
          tasks: [
            {
              taskId: "w-dup-1",
              workerKind: "headless",
              goal: "dup",
              instructions: "run",
              metadata: { idempotencyKey: "wave-ok-key-a" },
            },
          ],
        }),
      ).rejects.toThrow(/Cannot reuse idempotencyKey/);
      expect(supervisor.getWave("wave-dup-key")).toBeUndefined();

      // Wave 2: partial_failed
      await supervisor.dispatchBatch({
        waveId: "wave-partial",
        wakeMode: "all",
        tasks: [
          { taskId: "w2-ok", workerKind: "headless", goal: "ok", instructions: "r" },
          { taskId: "w2-fail", workerKind: "headless", goal: "fail", instructions: "r" },
        ],
      });
      await viWaitFor(() =>
        events.some((e) => e.type === "wave_settled" && e.waveId === "wave-partial"),
      );
      const settled2 = events.find(
        (e): e is WaveSettledEvent => e.type === "wave_settled" && e.waveId === "wave-partial",
      );
      expect(settled2?.status).toBe("partial_failed");
      expect(settled2?.completedCount).toBe(1);
      expect(settled2?.failedCount).toBe(1);
      expect(supervisor.listWaves(["completed"]).map((w) => w.waveId)).toEqual(["wave-ok"]);
      expect(supervisor.listWaves(["partial_failed"]).map((w) => w.waveId)).toEqual([
        "wave-partial",
      ]);
    } finally {
      await client.close();
      await supervisor.stop();
    }
  });

  it("defers wave_settled for auto-rework via ackTaskSettled replacement and supports timeout fallback", async () => {
    const socketPath = nextTempSocketPath();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-rework-"));
    const storePath = path.join(tmpDir, "supervisor.db");
    cleanupPaths.push(socketPath, tmpDir);

    const supervisor = new TaskSupervisor({
      socketPath,
      storePath,
      pendingVerifyTimeoutMs: 120,
    });
    supervisor.registerRunner("headless", {
      async execute(spec) {
        if (spec.taskId === "rw-old" || spec.taskId === "rw-timeout-task") {
          return okReceipt(spec.taskId, "headless", {
            status: "completed",
            verification: { passed: false, evidence: "needs rework" },
          });
        }
        return okReceipt(spec.taskId, "headless", {
          status: "completed",
          verification: { passed: true, evidence: "rework passed" },
        });
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    const events: SocketEvent[] = [];
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      // Case A: replaced by rework task before timeout
      await supervisor.dispatchBatch({
        waveId: "wave-rw",
        wakeMode: "all",
        tasks: [{ taskId: "rw-old", workerKind: "headless", goal: "attempt 1", instructions: "r" }],
      });
      await viWaitFor(() => events.some((e) => e.type === "exit" && e.taskId === "rw-old"));
      expect(events.some((e) => e.type === "wave_settled" && e.waveId === "wave-rw")).toBe(false);

      supervisor.ackTaskSettled("rw-old", { replacedByTaskId: "rw-new" });
      expect(supervisor.getWave("wave-rw")?.taskIds).toEqual(["rw-new"]);
      expect(supervisor.getWave("wave-rw")?.status).toBe("active");

      await supervisor.dispatch({
        taskId: "rw-new",
        workerKind: "headless",
        goal: "attempt 2",
        instructions: "r",
        waveId: "wave-rw",
        wakeMode: "all",
        waveIndex: 0,
        waveTotal: 1,
      });
      await viWaitFor(() =>
        events.some((e) => e.type === "wave_settled" && e.waveId === "wave-rw"),
      );
      const settled = events.find(
        (e): e is WaveSettledEvent => e.type === "wave_settled" && e.waveId === "wave-rw",
      );
      expect(settled?.status).toBe("completed");
      expect(settled?.taskIds).toEqual(["rw-new"]);

      // Case B: timeout fallback releases pendingVerify and settles wave automatically
      await supervisor.dispatchBatch({
        waveId: "wave-rw-timeout",
        wakeMode: "all",
        tasks: [
          {
            taskId: "rw-timeout-task",
            workerKind: "headless",
            goal: "no ack",
            instructions: "r",
          },
        ],
      });
      await viWaitFor(() =>
        events.some((e) => e.type === "exit" && e.taskId === "rw-timeout-task"),
      );
      expect(events.some((e) => e.type === "wave_settled" && e.waveId === "wave-rw-timeout")).toBe(
        false,
      );

      await viWaitFor(
        () => events.some((e) => e.type === "wave_settled" && e.waveId === "wave-rw-timeout"),
        1000,
      );
      expect(supervisor.getWave("wave-rw-timeout")?.status).toBe("partial_failed");
      const timeoutSettled = events.find(
        (e): e is WaveSettledEvent => e.type === "wave_settled" && e.waveId === "wave-rw-timeout",
      );
      expect(timeoutSettled?.completedCount).toBe(0);
      expect(timeoutSettled?.failedCount).toBe(1);
    } finally {
      await client.close();
      await supervisor.stop();
    }
  });

  it("settles wave immediately when ackTaskSettled replaces with an already-finished rework task and counts verification failures as failedCount", async () => {
    const socketPath = nextTempSocketPath();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-rw-fast-"));
    const storePath = path.join(tmpDir, "supervisor.db");
    cleanupPaths.push(socketPath, tmpDir);

    const supervisor = new TaskSupervisor({
      socketPath,
      storePath,
      pendingVerifyTimeoutMs: 5000,
    });
    supervisor.registerRunner("headless", {
      async execute(spec) {
        if (spec.taskId === "fast-old" || spec.taskId === "vf-fail") {
          return okReceipt(spec.taskId, "headless", {
            status: "completed",
            verification: { passed: false, evidence: "verify failed" },
          });
        }
        return okReceipt(spec.taskId, "headless", {
          status: "completed",
          verification: { passed: true, evidence: "ok" },
        });
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    const events: SocketEvent[] = [];
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      // Bug 1: rework task finishes BEFORE ackTaskSettled replaces oldTaskId
      await supervisor.dispatchBatch({
        waveId: "wave-fast-rw",
        wakeMode: "all",
        tasks: [
          { taskId: "fast-old", workerKind: "headless", goal: "attempt 1", instructions: "r" },
        ],
      });
      await viWaitFor(() => events.some((e) => e.type === "exit" && e.taskId === "fast-old"));

      await supervisor.dispatch({
        taskId: "fast-new",
        workerKind: "headless",
        goal: "attempt 2",
        instructions: "r",
        waveId: "wave-fast-rw",
        wakeMode: "all",
        waveIndex: 0,
        waveTotal: 1,
      });
      await supervisor.waitForTask("fast-new");
      expect(supervisor.getWave("wave-fast-rw")?.status).toBe("active");

      const acked = supervisor.ackTaskSettled("fast-old", { replacedByTaskId: "fast-new" });
      expect(acked?.status).toBe("completed");
      expect(acked?.taskIds).toEqual(["fast-new"]);
      await viWaitFor(() =>
        events.some((e) => e.type === "wave_settled" && e.waveId === "wave-fast-rw"),
      );
      const fastSettled = events.find(
        (e): e is WaveSettledEvent => e.type === "wave_settled" && e.waveId === "wave-fast-rw",
      );
      expect(fastSettled?.status).toBe("completed");
      expect(fastSettled?.completedCount).toBe(1);
      expect(fastSettled?.failedCount).toBe(0);

      // Bug 2: verification.passed === false counts as failedCount on settlement
      await supervisor.dispatchBatch({
        waveId: "wave-verify-fail",
        wakeMode: "all",
        tasks: [
          { taskId: "vf-ok", workerKind: "headless", goal: "ok", instructions: "r" },
          { taskId: "vf-fail", workerKind: "headless", goal: "verify fail", instructions: "r" },
        ],
      });
      await viWaitFor(
        () =>
          events.some((e) => e.type === "exit" && e.taskId === "vf-ok") &&
          events.some((e) => e.type === "exit" && e.taskId === "vf-fail"),
      );
      expect(supervisor.getWave("wave-verify-fail")?.status).toBe("active");

      const vfAcked = supervisor.ackTaskSettled("vf-fail");
      expect(vfAcked?.status).toBe("partial_failed");
      await viWaitFor(() =>
        events.some((e) => e.type === "wave_settled" && e.waveId === "wave-verify-fail"),
      );
      const vfSettled = events.find(
        (e): e is WaveSettledEvent => e.type === "wave_settled" && e.waveId === "wave-verify-fail",
      );
      expect(vfSettled?.status).toBe("partial_failed");
      expect(vfSettled?.completedCount).toBe(1);
      expect(vfSettled?.failedCount).toBe(1);
    } finally {
      await client.close();
      await supervisor.stop();
    }
  });

  it("cancels all queued/running/blocked tasks in cancelWave and settles once as cancelled", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const supervisor = new TaskSupervisor({
      socketPath,
      concurrency: { maxGlobal: 2, perWorkerKind: { headless: 2, cua: 1 } },
    });
    supervisor.registerRunner("cua", {
      async execute(spec, ctx) {
        ctx.emitBlock({
          blockKind: "approval_required",
          reason: "wait approval",
          resumeHint: "approve",
        });
        await ctx.waitForResume();
        return okReceipt(spec.taskId, "cua");
      },
    });
    supervisor.registerRunner("headless", {
      async execute(spec, ctx) {
        if (spec.taskId === "cw-run") {
          await new Promise((_resolve, reject) => {
            ctx.signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        return okReceipt(spec.taskId, "headless");
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    const events: SocketEvent[] = [];
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      await supervisor.dispatchBatch({
        waveId: "wave-cancel",
        wakeMode: "all",
        tasks: [
          { taskId: "cw-run", workerKind: "headless", goal: "run", instructions: "r" },
          { taskId: "cw-block", workerKind: "cua", goal: "block", instructions: "r" },
          { taskId: "cw-queued", workerKind: "headless", goal: "queued", instructions: "r" },
        ],
      });
      await viWaitFor(
        () =>
          supervisor.getTask("cw-run")?.status === "running" &&
          supervisor.getTask("cw-block")?.status === "blocked",
      );
      expect(supervisor.getTask("cw-queued")?.status).toBe("queued");

      const cancelRes = supervisor.cancelWave("wave-cancel", "user aborted");
      expect(cancelRes.status).toBe("cancelled");
      expect(cancelRes.cancelledTaskIds.sort()).toEqual(["cw-block", "cw-queued", "cw-run"]);
      expect(supervisor.getWave("wave-cancel")?.status).toBe("cancelled");

      await Promise.all([
        supervisor.waitForTask("cw-run"),
        supervisor.waitForTask("cw-block"),
        supervisor.waitForTask("cw-queued"),
      ]);
      await viWaitFor(() =>
        events.some((e) => e.type === "wave_settled" && e.waveId === "wave-cancel"),
      );
      const waveSettledEvents = events.filter(
        (e) => e.type === "wave_settled" && e.waveId === "wave-cancel",
      );
      expect(waveSettledEvents).toHaveLength(1);
      const ev = waveSettledEvents[0];
      expect(ev?.type === "wave_settled" && ev.status).toBe("cancelled");
      expect(ev?.type === "wave_settled" && ev.cancelledCount).toBe(3);
    } finally {
      await client.close();
      await supervisor.stop();
    }
  });

  it("idempotently migrates legacy supervisor_tasks for wave columns and settles active waves in recover()", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-wave-mig-"));
    const dbPath = path.join(tmpDir, "supervisor.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(tmpDir, socketPath);

    // Seed legacy DB without wave columns or supervisor_waves table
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

    const store1 = new DurableTaskStore(dbPath);
    const now = new Date().toISOString();
    store1.upsertTask({
      taskId: "rec-done",
      workerKind: "headless",
      goal: "done",
      status: "completed",
      waveId: "wave-int",
      wakeMode: "all",
      waveIndex: 0,
      waveTotal: 2,
      createdAt: now,
      updatedAt: now,
    });
    store1.upsertTask({
      taskId: "rec-run",
      workerKind: "headless",
      goal: "running",
      status: "running",
      waveId: "wave-int",
      wakeMode: "all",
      waveIndex: 1,
      waveTotal: 2,
      createdAt: now,
      updatedAt: now,
    });
    store1.upsertWave({
      waveId: "wave-int",
      goal: "interrupted wave",
      wakeMode: "all",
      totalCount: 2,
      status: "active",
      taskIds: ["rec-done", "rec-run"],
      createdAt: now,
      updatedAt: now,
    });

    store1.upsertTask({
      taskId: "rec-blk",
      workerKind: "sedna",
      goal: "blocked",
      status: "blocked",
      blockKind: "sedna_handoff",
      blockReason: "2FA",
      waveId: "wave-blk",
      wakeMode: "all",
      waveIndex: 0,
      waveTotal: 1,
      createdAt: now,
      updatedAt: now,
    });
    store1.upsertWave({
      waveId: "wave-blk",
      goal: "blocked wave",
      wakeMode: "all",
      totalCount: 1,
      status: "active",
      taskIds: ["rec-blk"],
      createdAt: now,
      updatedAt: now,
    });
    store1.close();

    // Re-open to verify idempotent migration and wave recovery
    const supervisor = new TaskSupervisor({ socketPath, storePath: dbPath });
    await supervisor.start();
    try {
      const recovered = supervisor.recover();
      expect(recovered.recoveredBlocked.map((t) => t.taskId)).toEqual(["rec-blk"]);
      expect(recovered.markedInterrupted.map((t) => t.taskId)).toEqual(["rec-run"]);
      expect(recovered.settledInterruptedWaves.map((w) => w.waveId)).toEqual(["wave-int"]);
      expect(recovered.settledInterruptedWaves[0]?.status).toBe("interrupted");

      expect(supervisor.getWave("wave-int")?.status).toBe("interrupted");
      expect(supervisor.getWave("wave-blk")?.status).toBe("active");

      const doneLoaded = supervisor.getTask("rec-done");
      expect(doneLoaded?.waveId).toBe("wave-int");
      expect(doneLoaded?.wakeMode).toBe("all");
      expect(doneLoaded?.waveIndex).toBe(0);
      expect(doneLoaded?.waveTotal).toBe(2);

      // Completing recovered blocked task settles wave-blk
      supervisor.resumeTask("rec-blk", { approved: true });
      await supervisor.waitForTask("rec-blk");
      expect(supervisor.getWave("wave-blk")?.status).toBe("completed");
    } finally {
      await supervisor.stop();
    }
  });
});
