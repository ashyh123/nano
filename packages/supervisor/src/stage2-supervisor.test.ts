import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openSqliteDb } from "@pa/memory";
import type { ExitEvent, SocketEvent, WaveSettledEvent, WorkerDoneReceipt } from "@pa/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateActionRisk } from "./approval.js";
import { DurableTaskStore } from "./durable-store.js";
import { SocketBusClient } from "./socket-bus.js";
import { TaskSupervisor } from "./supervisor.js";
import { UndoLedger } from "./undo-ledger.js";

let sockCounter = 0;
function nextTempSocketPath(): string {
  sockCounter += 1;
  return `${process.env.PA_TEST_SOCKET_DIR ?? "/tmp"}/pa-s2-${process.pid}-${sockCounter}.sock`;
}

const cleanupPaths: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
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

function failReceipt(
  taskId: string,
  workerKind: WorkerDoneReceipt["workerKind"],
  evidence = "boom",
): WorkerDoneReceipt {
  return {
    taskId,
    workerKind,
    status: "failed",
    summary: `failed ${taskId}`,
    artifacts: [],
    verification: { passed: false, evidence },
    fileTrails: [],
    nextActions: [],
  };
}

async function viWaitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("DurableTaskStore Stage 2 migrations, DAG edges & undo ledger CRUD", () => {
  it("migrates legacy supervisor_tasks without attempt column and supports edges + undo CRUD", () => {
    const dir = makeTempDir("pa-s2-store-");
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
    const now = new Date().toISOString();
    legacyDb
      .prepare(
        `INSERT INTO supervisor_tasks (task_id, worker_kind, goal, status, created_at, updated_at)
         VALUES ('t-legacy', 'headless', 'legacy goal', 'completed', ?, ?)`,
      )
      .run(now, now);
    legacyDb.close();

    const store = new DurableTaskStore(dbPath);
    try {
      expect(store.getTaskAttempt("t-legacy")).toBe(1);
      store.updateTaskAttempt("t-legacy", 3);
      expect(store.getTaskAttempt("t-legacy")).toBe(3);

      store.upsertTaskEdges("child-1", ["parent-a", "parent-b", "parent-a"], {
        waveId: "wave-dag",
        joinPolicy: "all_ok",
      });
      expect(store.getParentTaskIds("child-1")).toEqual(["parent-a", "parent-b"]);

      const pastIso = new Date(Date.now() - 60_000).toISOString();
      const futureIso = new Date(Date.now() + 60_000).toISOString();
      store.insertUndoTransaction({
        txId: "tx-expired",
        taskId: "t-legacy",
        kind: "apfs_clone",
        targetPath: "/tmp/a",
        snapshotPath: "/tmp/snap-a",
        createdAt: pastIso,
        expiresAt: pastIso,
      });
      store.insertUndoTransaction({
        txId: "tx-active",
        taskId: "t-legacy",
        kind: "apfs_clone",
        targetPath: "/tmp/b",
        snapshotPath: "/tmp/snap-b",
        createdAt: now,
        expiresAt: futureIso,
      });

      expect(store.listUndoByTask("t-legacy").map((r) => r.txId)).toEqual([
        "tx-active",
        "tx-expired",
      ]);
      expect(store.listRecentUndo(1).map((r) => r.txId)).toEqual(["tx-active"]);

      const reverted = store.markUndoReverted("tx-active", now);
      expect(reverted?.revertedAt).toBe(now);

      const pruned = store.pruneExpiredUndo(now);
      expect(pruned.map((r) => r.txId)).toEqual(["tx-expired"]);
      expect(store.listUndoByTask("t-legacy").map((r) => r.txId)).toEqual(["tx-active"]);
    } finally {
      store.close();
    }
  });
});

describe("UndoLedger APFS CoW checkpoints & restore", () => {
  it("checkpoints and restores both file and directory targets in reverse order and prunes expired", async () => {
    const dir = makeTempDir("pa-s2-undo-");
    const dbPath = path.join(dir, "supervisor.db");
    const checkpointRoot = path.join(dir, "checkpoints");
    const store = new DurableTaskStore(dbPath);
    const ledger = new UndoLedger({ store, checkpointRoot });

    try {
      // File checkpoint + mutate + restore (two checkpoints in reverse chronological order)
      const filePath = path.join(dir, "note.txt");
      fs.writeFileSync(filePath, "v1", "utf8");
      const tx1 = await ledger.createApfsCheckpoint("task-u1", filePath);
      await new Promise((r) => setTimeout(r, 15));
      fs.writeFileSync(filePath, "v2", "utf8");
      const tx2 = await ledger.createApfsCheckpoint("task-u1", filePath);
      fs.writeFileSync(filePath, "v3-corrupt", "utf8");

      const fileUndo = await ledger.undoTask("task-u1");
      expect(fileUndo.errors).toEqual([]);
      expect(fileUndo.revertedCount).toBe(2);
      // Reverse chronological order applies tx2 (v2) then tx1 (v1), ending at v1
      expect(fs.readFileSync(filePath, "utf8")).toBe("v1");
      expect(ledger.listByTask("task-u1").every((r) => Boolean(r.revertedAt))).toBe(true);
      expect(tx1.txId).not.toBe(tx2.txId);

      // Re-running undoTask is a no-op since both are already reverted
      const noopUndo = await ledger.undoTask("task-u1");
      expect(noopUndo.revertedCount).toBe(0);

      // Directory checkpoint + mutate + delete + extra file + restore
      const targetDir = path.join(dir, "workspace");
      fs.mkdirSync(path.join(targetDir, "nested"), { recursive: true });
      fs.writeFileSync(path.join(targetDir, "keep.txt"), "original-keep", "utf8");
      fs.writeFileSync(path.join(targetDir, "nested", "sub.txt"), "original-sub", "utf8");
      await ledger.createApfsCheckpoint("task-dir", targetDir);

      fs.writeFileSync(path.join(targetDir, "keep.txt"), "mutated", "utf8");
      fs.rmSync(path.join(targetDir, "nested", "sub.txt"));
      fs.writeFileSync(path.join(targetDir, "extra.txt"), "should-be-removed", "utf8");

      const dirUndo = await ledger.undoTask("task-dir");
      expect(dirUndo.errors).toEqual([]);
      expect(dirUndo.revertedCount).toBe(1);
      expect(fs.readFileSync(path.join(targetDir, "keep.txt"), "utf8")).toBe("original-keep");
      expect(fs.readFileSync(path.join(targetDir, "nested", "sub.txt"), "utf8")).toBe(
        "original-sub",
      );
      expect(fs.existsSync(path.join(targetDir, "extra.txt"))).toBe(false);

      // Expired checkpoint pruning removes DB record and snapshot on disk
      const expiringFile = path.join(dir, "exp.txt");
      fs.writeFileSync(expiringFile, "temp", "utf8");
      const expiringTx = await ledger.createApfsCheckpoint("task-exp", expiringFile, 20);
      expect(fs.existsSync(expiringTx.snapshotPath)).toBe(true);

      await new Promise((r) => setTimeout(r, 35));
      const pruned = ledger.pruneExpired();
      expect(pruned.prunedCount).toBe(1);
      expect(pruned.removedTxIds).toEqual([expiringTx.txId]);
      expect(fs.existsSync(expiringTx.snapshotPath)).toBe(false);
      expect(ledger.listByTask("task-exp")).toEqual([]);
      // Unexpired records stay intact
      expect(ledger.listByTask("task-dir")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("works in-memory without a DurableTaskStore", async () => {
    const dir = makeTempDir("pa-s2-undo-mem-");
    const ledger = new UndoLedger({ checkpointRoot: path.join(dir, "cp") });
    const target = path.join(dir, "data.txt");
    fs.writeFileSync(target, "before", "utf8");

    await ledger.createApfsCheckpoint("mem-1", target);
    fs.writeFileSync(target, "after", "utf8");

    const res = await ledger.undoTask("mem-1");
    expect(res.revertedCount).toBe(1);
    expect(fs.readFileSync(target, "utf8")).toBe("before");
    expect(ledger.listRecent(10)).toHaveLength(1);
  });
});

describe("Approval CapabilityTier & autoAllowReversibleLocal", () => {
  it("maps risk levels to capability tiers and supports autoAllowReversibleLocal", () => {
    const readOnly = evaluateActionRisk(
      { kind: "bash", summary: "check status", detail: "git status" },
      { mode: "strict", autoAllowReversibleLocal: true },
    );
    expect(readOnly.risk).toBe("read_only");
    expect(readOnly.capabilityTier).toBe("read_only");
    expect(readOnly.requiresApproval).toBe(false);

    const mutatingDefault = evaluateActionRisk(
      { kind: "bash", summary: "write config", detail: "echo hi > a.txt" },
      { mode: "strict" },
    );
    expect(mutatingDefault.risk).toBe("mutating");
    expect(mutatingDefault.capabilityTier).toBe("reversible_local");
    expect(mutatingDefault.requiresApproval).toBe(true);
    expect(mutatingDefault.requiresUndoCheckpoint).toBeUndefined();

    const mutatingAuto = evaluateActionRisk(
      { kind: "bash", summary: "write config", detail: "echo hi > a.txt" },
      { mode: "strict", autoAllowReversibleLocal: true },
    );
    expect(mutatingAuto.risk).toBe("mutating");
    expect(mutatingAuto.capabilityTier).toBe("reversible_local");
    expect(mutatingAuto.requiresApproval).toBe(false);
    expect(mutatingAuto.requiresUndoCheckpoint).toBe(true);

    const highRiskAuto = evaluateActionRisk(
      { kind: "external_send", summary: "send email", detail: "email boss" },
      { mode: "strict", autoAllowReversibleLocal: true },
    );
    expect(highRiskAuto.risk).toBe("high_risk");
    expect(highRiskAuto.capabilityTier).toBe("irreversible_external");
    expect(highRiskAuto.requiresApproval).toBe(true);
  });
});

describe("TaskSupervisor DAG dependencies, verifierGate & retryPolicy", () => {
  it("injects upstreamReceipts on all_ok and skips waiting child non-HOL", async () => {
    const dir = makeTempDir("pa-s2-dag-ok-");
    const storePath = path.join(dir, "supervisor.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const parentGate = makeDeferred();
    const order: string[] = [];
    let receivedUpstream: Record<string, WorkerDoneReceipt> | undefined;

    const supervisor = new TaskSupervisor({
      socketPath,
      storePath,
      undoCheckpointRoot: path.join(dir, "checkpoints"),
      concurrency: { maxGlobal: 3, perWorkerKind: { headless: 3 } },
    });
    expect(supervisor.undoLedger).toBeInstanceOf(UndoLedger);

    supervisor.registerRunner("headless", {
      async execute(spec, ctx) {
        order.push(`start:${spec.taskId}`);
        if (spec.taskId === "parent") {
          await parentGate.promise;
        }
        if (spec.taskId === "child") {
          receivedUpstream = ctx.upstreamReceipts;
        }
        return okReceipt(spec.taskId, "headless", { summary: `result-${spec.taskId}` });
      },
    });

    await supervisor.start();
    try {
      await supervisor.dispatch({
        taskId: "parent",
        workerKind: "headless",
        goal: "parent",
        instructions: "do parent",
      });
      await supervisor.dispatch({
        taskId: "child",
        workerKind: "headless",
        goal: "child",
        instructions: "do child",
        dependsOn: ["parent"],
        joinPolicy: "all_ok",
      });
      await supervisor.dispatch({
        taskId: "independent",
        workerKind: "headless",
        goal: "independent",
        instructions: "do independent",
      });

      const indepRes = await supervisor.waitForTask("independent");
      expect(indepRes.status).toBe("completed");
      // Independent finished while parent was still blocked (non-HOL)
      expect(order).not.toContain("start:child");

      parentGate.resolve();
      const [parentRes, childRes] = await Promise.all([
        supervisor.waitForTask("parent"),
        supervisor.waitForTask("child"),
      ]);
      expect(parentRes.status).toBe("completed");
      expect(childRes.status).toBe("completed");
      expect(receivedUpstream?.parent?.summary).toBe("result-parent");

      const store = new DurableTaskStore(storePath);
      try {
        expect(store.getParentTaskIds("child")).toEqual(["parent"]);
      } finally {
        store.close();
      }
    } finally {
      await supervisor.stop();
    }
  });

  it("cascades upstream_dependency_failed across a wave without deadlocking and emits wave_settled", async () => {
    const dir = makeTempDir("pa-s2-dag-fail-");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const events: SocketEvent[] = [];
    const supervisor = new TaskSupervisor({
      socketPath,
      undoCheckpointRoot: path.join(dir, "checkpoints"),
      concurrency: { maxGlobal: 3, perWorkerKind: { headless: 3 } },
    });

    const executed: string[] = [];
    supervisor.registerRunner("headless", {
      async execute(spec) {
        executed.push(spec.taskId);
        if (spec.taskId === "root-fail") {
          return failReceipt(spec.taskId, "headless", "parent exploded");
        }
        return okReceipt(spec.taskId, "headless");
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      const batch = await supervisor.dispatchBatch({
        waveId: "wave-dag-fail",
        goal: "dag cascade test",
        wakeMode: "all",
        tasks: [
          {
            taskId: "grandchild",
            workerKind: "headless",
            goal: "grandchild",
            instructions: "grandchild",
            dependsOn: ["child-mid"],
            joinPolicy: "all_ok",
          },
          {
            taskId: "child-mid",
            workerKind: "headless",
            goal: "child",
            instructions: "child",
            dependsOn: ["root-fail"],
            joinPolicy: "all_ok",
          },
          {
            taskId: "root-fail",
            workerKind: "headless",
            goal: "root",
            instructions: "root",
          },
        ],
      });
      expect(batch.taskIds).toHaveLength(3);

      const [rootRes, midRes, grandRes] = await Promise.all([
        supervisor.waitForTask("root-fail"),
        supervisor.waitForTask("child-mid"),
        supervisor.waitForTask("grandchild"),
      ]);
      expect(rootRes.status).toBe("failed");
      expect(midRes.status).toBe("failed");
      expect(midRes.error).toContain("upstream_dependency_failed");
      expect(grandRes.status).toBe("failed");
      expect(grandRes.error).toContain("upstream_dependency_failed");
      expect(executed).toEqual(["root-fail"]);

      await viWaitFor(() => events.some((ev) => ev.type === "wave_settled"));
      const settled = events.find((ev): ev is WaveSettledEvent => ev.type === "wave_settled");
      expect(settled?.waveId).toBe("wave-dag-fail");
      expect(settled?.status).toBe("partial_failed");
      expect(settled?.failedCount).toBe(3);
    } finally {
      await client.close();
      await supervisor.stop();
    }
  });

  it("unblocks any_ok child as soon as one parent succeeds while another is still running", async () => {
    const dir = makeTempDir("pa-s2-dag-any-");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const slowGate = makeDeferred();
    let childStartedBeforeSlowFinished = false;
    let slowFinished = false;

    const supervisor = new TaskSupervisor({
      socketPath,
      undoCheckpointRoot: path.join(dir, "checkpoints"),
      concurrency: { maxGlobal: 4, perWorkerKind: { headless: 4 } },
    });

    supervisor.registerRunner("headless", {
      async execute(spec) {
        if (spec.taskId === "slow-parent") {
          await slowGate.promise;
          slowFinished = true;
          return okReceipt(spec.taskId, "headless");
        }
        if (spec.taskId === "fast-parent") {
          return okReceipt(spec.taskId, "headless");
        }
        if (spec.taskId === "any-child") {
          childStartedBeforeSlowFinished = !slowFinished;
          return okReceipt(spec.taskId, "headless");
        }
        return okReceipt(spec.taskId, "headless");
      },
    });

    await supervisor.start();
    try {
      await supervisor.dispatch({
        taskId: "slow-parent",
        workerKind: "headless",
        goal: "slow",
        instructions: "slow",
      });
      await supervisor.dispatch({
        taskId: "fast-parent",
        workerKind: "headless",
        goal: "fast",
        instructions: "fast",
      });
      await supervisor.dispatch({
        taskId: "any-child",
        workerKind: "headless",
        goal: "any",
        instructions: "any",
        dependsOn: ["slow-parent", "fast-parent"],
        joinPolicy: "any_ok",
      });

      const childRes = await supervisor.waitForTask("any-child");
      expect(childRes.status).toBe("completed");
      expect(childStartedBeforeSlowFinished).toBe(true);

      slowGate.resolve();
      await supervisor.waitForTask("slow-parent");
    } finally {
      await supervisor.stop();
    }
  });

  it("runs verifierGate fail -> auto-fix -> pass and emits a single terminal completed exit", async () => {
    const dir = makeTempDir("pa-s2-verify-");
    const storePath = path.join(dir, "supervisor.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const events: SocketEvent[] = [];
    const seenInstructions: string[] = [];
    const verifierCwds: Array<string | undefined> = [];
    let workerRuns = 0;
    let verifierRuns = 0;

    const supervisor = new TaskSupervisor({
      socketPath,
      storePath,
      undoCheckpointRoot: path.join(dir, "checkpoints"),
    });

    supervisor.registerRunner("pi", {
      async execute(spec) {
        workerRuns += 1;
        seenInstructions.push(spec.instructions);
        return okReceipt(spec.taskId, "pi", { summary: `worker-run-${workerRuns}` });
      },
    });
    supervisor.registerRunner("headless", {
      async execute(spec) {
        verifierRuns += 1;
        verifierCwds.push(spec.cwd);
        if (verifierRuns === 1) {
          return failReceipt(spec.taskId, "headless", "Type error in src/foo.ts:42");
        }
        return okReceipt(spec.taskId, "headless", {
          verification: { passed: true, evidence: "all tests green" },
        });
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      await supervisor.dispatch({
        taskId: "verified-task",
        workerKind: "pi",
        goal: "implement feature",
        instructions: "initial instructions",
        cwd: dir,
        verifierGate: {
          kind: "headless",
          commandOrPrompt: "pnpm test",
          maxFixCycles: 1,
        },
      });

      const result = await supervisor.waitForTask("verified-task");
      expect(result.status).toBe("completed");
      expect(result.attempt).toBe(2);
      expect(workerRuns).toBe(2);
      expect(verifierRuns).toBe(2);
      expect(verifierCwds).toEqual([dir, dir]);
      expect(seenInstructions[1]).toContain("Type error in src/foo.ts:42");

      await viWaitFor(
        () =>
          events.filter((ev) => ev.type === "exit" && ev.taskId === "verified-task").length === 1,
      );
      const exits = events.filter(
        (ev): ev is ExitEvent => ev.type === "exit" && ev.taskId === "verified-task",
      );
      expect(exits).toHaveLength(1);
      expect(exits[0]?.exitCode).toBe(0);
      expect(exits[0]?.receipt?.status).toBe("completed");

      const store = new DurableTaskStore(storePath);
      try {
        expect(store.getTaskAttempt("verified-task")).toBe(2);
      } finally {
        store.close();
      }
    } finally {
      await client.close();
      await supervisor.stop();
    }
  });

  it("retries failed tasks according to retryPolicy and escalates herdrAgent", async () => {
    const dir = makeTempDir("pa-s2-retry-");
    const storePath = path.join(dir, "supervisor.db");
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const agentsUsed: Array<string | undefined> = [];
    let attempts = 0;

    const supervisor = new TaskSupervisor({
      socketPath,
      storePath,
      undoCheckpointRoot: path.join(dir, "checkpoints"),
    });

    supervisor.registerRunner("herdr", {
      async execute(spec, ctx) {
        attempts += 1;
        agentsUsed.push(ctx.resolvedHerdrAgent);
        if (attempts < 2) {
          throw new Error("transient failure");
        }
        return okReceipt(spec.taskId, "herdr");
      },
    });

    await supervisor.start();
    try {
      await supervisor.dispatch({
        taskId: "retry-task",
        workerKind: "herdr",
        herdrAgent: "agy",
        goal: "flaky task",
        instructions: "run flaky",
        retryPolicy: {
          maxAttempts: 3,
          backoffMs: 15,
          escalateAgent: "codex",
        },
      });

      const result = await supervisor.waitForTask("retry-task");
      expect(result.status).toBe("completed");
      expect(result.attempt).toBe(2);
      expect(attempts).toBe(2);
      expect(agentsUsed).toEqual(["agy", "codex"]);

      const store = new DurableTaskStore(storePath);
      try {
        expect(store.getTaskAttempt("retry-task")).toBe(2);
      } finally {
        store.close();
      }
    } finally {
      await supervisor.stop();
    }
  });
});
