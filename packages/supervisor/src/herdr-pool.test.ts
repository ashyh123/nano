import fs from "node:fs";
import type {
  ExitEvent,
  HerdrAgentKind,
  ProgressEvent,
  SocketEvent,
  StateEvent,
  WorkerDoneReceipt,
} from "@pa/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { SocketBusClient } from "./socket-bus.js";
import { TaskSupervisor, type WorkerContext } from "./supervisor.js";

let sockCounter = 0;
function nextTempSocketPath(): string {
  sockCounter += 1;
  return `${process.env.PA_TEST_SOCKET_DIR ?? "/tmp"}/pa-hp-${process.pid}-${sockCounter}.sock`;
}

const cleanupPaths: string[] = [];

afterEach(() => {
  delete process.env.PA_HERDR_POOL_AGY;
  delete process.env.PA_HERDR_POOL_CODEX;
  delete process.env.PA_HERDR_POOL_DEVIN;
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

function okReceipt(taskId: string, overrides?: Partial<WorkerDoneReceipt>): WorkerDoneReceipt {
  return {
    taskId,
    workerKind: "herdr",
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

describe("TaskSupervisor herdr cross-subscription overflow pool", () => {
  it("routes 3 parallel auto tasks as 2 agy + 1 overflow to codex and propagates metadata", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const gates = new Map<string, ReturnType<typeof makeDeferred>>();
    const contexts = new Map<string, WorkerContext>();
    const events: SocketEvent[] = [];

    const supervisor = new TaskSupervisor({
      socketPath,
      concurrency: { maxGlobal: 5 },
    });
    supervisor.registerRunner("herdr", {
      async execute(spec, ctx) {
        contexts.set(spec.taskId, ctx);
        ctx.emitProgress("status", `running on ${ctx.resolvedHerdrAgent}`);
        const gate = makeDeferred();
        gates.set(spec.taskId, gate);
        await gate.promise;
        // Intentionally omit herdrAgent/overflow fields so supervisor auto-backfills.
        return okReceipt(spec.taskId);
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      await supervisor.dispatch({
        taskId: "h-1",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "task 1",
        instructions: "run",
      });
      await supervisor.dispatch({
        taskId: "h-2",
        workerKind: "herdr",
        goal: "task 2",
        instructions: "run",
      });
      await supervisor.dispatch({
        taskId: "h-3",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "task 3",
        instructions: "run",
      });

      await viWaitFor(() => gates.has("h-1") && gates.has("h-2") && gates.has("h-3"));

      expect(contexts.get("h-1")?.resolvedHerdrAgent).toBe("agy");
      expect(contexts.get("h-1")?.herdrOverflowFrom).toBeUndefined();
      expect(contexts.get("h-1")?.herdrOverflowReason).toBeUndefined();

      expect(contexts.get("h-2")?.resolvedHerdrAgent).toBe("agy");
      expect(contexts.get("h-2")?.herdrOverflowFrom).toBeUndefined();

      expect(contexts.get("h-3")?.resolvedHerdrAgent).toBe("codex");
      expect(contexts.get("h-3")?.herdrOverflowFrom).toBe("agy");
      expect(contexts.get("h-3")?.herdrOverflowReason).toBe("busy");

      expect(supervisor.getHerdrPoolStatus()).toEqual([
        { agent: "agy", active: 2, limit: 2, coolingDown: false, cooldownRemainingMs: 0 },
        { agent: "codex", active: 1, limit: 2, coolingDown: false, cooldownRemainingMs: 0 },
        { agent: "devin", active: 0, limit: 1, coolingDown: false, cooldownRemainingMs: 0 },
      ]);

      gates.get("h-1")?.resolve();
      gates.get("h-2")?.resolve();
      gates.get("h-3")?.resolve();

      const [r1, r2, r3] = await Promise.all([
        supervisor.waitForTask("h-1"),
        supervisor.waitForTask("h-2"),
        supervisor.waitForTask("h-3"),
      ]);

      expect(r1.receipt?.herdrAgent).toBe("agy");
      expect(r1.receipt?.herdrOverflowFrom).toBeUndefined();
      expect(r2.receipt?.herdrAgent).toBe("agy");
      expect(r3.receipt?.herdrAgent).toBe("codex");
      expect(r3.receipt?.herdrOverflowFrom).toBe("agy");
      expect(r3.receipt?.herdrOverflowReason).toBe("busy");

      await viWaitFor(() => events.some((ev) => ev.type === "exit" && ev.taskId === "h-3"));

      const h3Starting = events.find(
        (ev): ev is StateEvent =>
          ev.type === "state" && ev.taskId === "h-3" && ev.phase === "starting",
      );
      expect(h3Starting?.herdrAgent).toBe("codex");
      expect(h3Starting?.herdrOverflowFrom).toBe("agy");
      expect(h3Starting?.herdrOverflowReason).toBe("busy");

      const h3Progress = events.find(
        (ev): ev is ProgressEvent => ev.type === "progress" && ev.taskId === "h-3",
      );
      expect(h3Progress?.herdrAgent).toBe("codex");
      expect(h3Progress?.herdrOverflowFrom).toBe("agy");
      expect(h3Progress?.herdrOverflowReason).toBe("busy");

      const h3Exit = events.find(
        (ev): ev is ExitEvent => ev.type === "exit" && ev.taskId === "h-3",
      );
      expect(h3Exit?.herdrAgent).toBe("codex");
      expect(h3Exit?.herdrOverflowFrom).toBe("agy");
      expect(h3Exit?.herdrOverflowReason).toBe("busy");
      expect(h3Exit?.receipt?.herdrAgent).toBe("codex");

      expect(supervisor.getHerdrPoolStatus().every((s) => s.active === 0)).toBe(true);
    } finally {
      client.close();
      await supervisor.stop();
    }
  });

  it("fills 2 agy + 2 codex + 1 devin in parallel and queues the 6th task", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const gates = new Map<string, ReturnType<typeof makeDeferred>>();
    const assigned = new Map<string, HerdrAgentKind | undefined>();

    // Deliberately omit concurrency.perWorkerKind.herdr to verify it auto-expands to sum(pool)=5.
    const supervisor = new TaskSupervisor({
      socketPath,
      concurrency: { maxGlobal: 5 },
    });
    supervisor.registerRunner("herdr", {
      async execute(spec, ctx) {
        assigned.set(spec.taskId, ctx.resolvedHerdrAgent);
        const gate = makeDeferred();
        gates.set(spec.taskId, gate);
        await gate.promise;
        return okReceipt(spec.taskId);
      },
    });

    await supervisor.start();
    try {
      for (let i = 1; i <= 6; i += 1) {
        await supervisor.dispatch({
          taskId: `p-${i}`,
          workerKind: "herdr",
          herdrAgent: "auto",
          goal: `parallel ${i}`,
          instructions: "run",
        });
      }

      await viWaitFor(() => gates.size === 5);

      expect(assigned.get("p-1")).toBe("agy");
      expect(assigned.get("p-2")).toBe("agy");
      expect(assigned.get("p-3")).toBe("codex");
      expect(assigned.get("p-4")).toBe("codex");
      expect(assigned.get("p-5")).toBe("devin");
      expect(supervisor.getTask("p-6")?.status).toBe("queued");

      expect(supervisor.getHerdrPoolStatus()).toEqual([
        { agent: "agy", active: 2, limit: 2, coolingDown: false, cooldownRemainingMs: 0 },
        { agent: "codex", active: 2, limit: 2, coolingDown: false, cooldownRemainingMs: 0 },
        { agent: "devin", active: 1, limit: 1, coolingDown: false, cooldownRemainingMs: 0 },
      ]);

      // Release devin slot; p-6 should backfill into devin.
      gates.get("p-5")?.resolve();
      await viWaitFor(() => gates.has("p-6"));
      expect(assigned.get("p-6")).toBe("devin");

      for (const id of ["p-1", "p-2", "p-3", "p-4", "p-6"]) {
        gates.get(id)?.resolve();
      }
      await Promise.all([1, 2, 3, 4, 5, 6].map((i) => supervisor.waitForTask(`p-${i}`)));
    } finally {
      await supervisor.stop();
    }
  });

  it("locks explicit herdrAgent without overflowing and skips queued head for other agents", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const gates = new Map<string, ReturnType<typeof makeDeferred>>();
    const assigned = new Map<string, HerdrAgentKind | undefined>();

    const supervisor = new TaskSupervisor({
      socketPath,
      concurrency: { maxGlobal: 5 },
    });
    supervisor.registerRunner("herdr", {
      async execute(spec, ctx) {
        assigned.set(spec.taskId, ctx.resolvedHerdrAgent);
        const gate = makeDeferred();
        gates.set(spec.taskId, gate);
        await gate.promise;
        return okReceipt(spec.taskId);
      },
    });

    await supervisor.start();
    try {
      await supervisor.dispatch({
        taskId: "lock-1",
        workerKind: "herdr",
        herdrAgent: "agy",
        goal: "locked 1",
        instructions: "run",
      });
      await supervisor.dispatch({
        taskId: "lock-2",
        workerKind: "herdr",
        herdrAgent: "agy",
        goal: "locked 2",
        instructions: "run",
      });
      await supervisor.dispatch({
        taskId: "lock-3",
        workerKind: "herdr",
        herdrAgent: "agy",
        goal: "locked 3",
        instructions: "run",
      });
      await supervisor.dispatch({
        taskId: "codex-1",
        workerKind: "herdr",
        herdrAgent: "codex",
        goal: "non-HOL codex",
        instructions: "run",
      });

      await viWaitFor(() => gates.has("lock-1") && gates.has("lock-2") && gates.has("codex-1"));
      expect(supervisor.getTask("lock-3")?.status).toBe("queued");
      expect(assigned.get("lock-1")).toBe("agy");
      expect(assigned.get("lock-2")).toBe("agy");
      expect(assigned.get("codex-1")).toBe("codex");

      gates.get("lock-1")?.resolve();
      await viWaitFor(() => gates.has("lock-3"));
      expect(assigned.get("lock-3")).toBe("agy");

      gates.get("lock-2")?.resolve();
      gates.get("lock-3")?.resolve();
      gates.get("codex-1")?.resolve();

      const r3 = await supervisor.waitForTask("lock-3");
      expect(r3.receipt?.herdrAgent).toBe("agy");
      expect(r3.receipt?.herdrOverflowFrom).toBeUndefined();
      expect(r3.receipt?.herdrOverflowReason).toBeUndefined();
    } finally {
      await supervisor.stop();
    }
  });

  it("triggers immediate cooldown on 429, overflows with reason cooldown, and recovers after expiry", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const contexts = new Map<string, WorkerContext>();
    const supervisor = new TaskSupervisor({
      socketPath,
      concurrency: { maxGlobal: 5 },
      herdrPool: {
        cooldownMs: 120,
        failureThreshold: 2,
      },
    });
    supervisor.registerRunner("herdr", {
      async execute(spec, ctx) {
        contexts.set(spec.taskId, ctx);
        if (spec.taskId === "rl-1") {
          throw new Error("HTTP 429 Too Many Requests: quota exhausted");
        }
        return okReceipt(spec.taskId);
      },
    });

    await supervisor.start();
    try {
      await supervisor.dispatch({
        taskId: "rl-1",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "hit 429",
        instructions: "run",
      });
      const r1 = await supervisor.waitForTask("rl-1");
      expect(r1.status).toBe("failed");

      const agyStatus = supervisor.getHerdrPoolStatus().find((s) => s.agent === "agy");
      expect(agyStatus?.coolingDown).toBe(true);
      expect((agyStatus?.cooldownRemainingMs ?? 0) > 0).toBe(true);

      await supervisor.dispatch({
        taskId: "rl-2",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "overflow on cooldown",
        instructions: "run",
      });
      const r2 = await supervisor.waitForTask("rl-2");
      expect(r2.status).toBe("completed");
      expect(contexts.get("rl-2")?.resolvedHerdrAgent).toBe("codex");
      expect(contexts.get("rl-2")?.herdrOverflowFrom).toBe("agy");
      expect(contexts.get("rl-2")?.herdrOverflowReason).toBe("cooldown");
      expect(r2.receipt?.herdrAgent).toBe("codex");
      expect(r2.receipt?.herdrOverflowFrom).toBe("agy");
      expect(r2.receipt?.herdrOverflowReason).toBe("cooldown");

      await new Promise((r) => setTimeout(r, 150));

      await supervisor.dispatch({
        taskId: "rl-3",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "recovered agy",
        instructions: "run",
      });
      const r3 = await supervisor.waitForTask("rl-3");
      expect(r3.status).toBe("completed");
      expect(contexts.get("rl-3")?.resolvedHerdrAgent).toBe("agy");
      expect(contexts.get("rl-3")?.herdrOverflowFrom).toBeUndefined();
      expect(contexts.get("rl-3")?.herdrOverflowReason).toBeUndefined();
    } finally {
      await supervisor.stop();
    }
  });

  it("cools down after failureThreshold generic errors, wakes queued task when earliest cooldown expires", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const contexts = new Map<string, WorkerContext>();
    const supervisor = new TaskSupervisor({
      socketPath,
      concurrency: { maxGlobal: 5 },
      herdrPool: {
        order: ["agy", "codex"],
        perAgentConcurrency: { agy: 1, codex: 1 },
        failureThreshold: 2,
        cooldownMs: 120,
      },
    });
    supervisor.registerRunner("herdr", {
      async execute(spec, ctx) {
        contexts.set(spec.taskId, ctx);
        if (spec.taskId.startsWith("fail-")) {
          return okReceipt(spec.taskId, {
            status: "failed",
            verification: { passed: false, evidence: "generic crash" },
          });
        }
        return okReceipt(spec.taskId);
      },
    });

    await supervisor.start();
    try {
      // First generic failure on agy does NOT trigger cooldown (threshold=2).
      await supervisor.dispatch({
        taskId: "fail-1",
        workerKind: "herdr",
        herdrAgent: "agy",
        goal: "f1",
        instructions: "run",
      });
      await supervisor.waitForTask("fail-1");
      expect(supervisor.getHerdrPoolStatus().find((s) => s.agent === "agy")?.coolingDown).toBe(
        false,
      );

      // A success resets failure count.
      await supervisor.dispatch({
        taskId: "ok-reset",
        workerKind: "herdr",
        herdrAgent: "agy",
        goal: "reset",
        instructions: "run",
      });
      await supervisor.waitForTask("ok-reset");

      // Next single failure still shouldn't cool down.
      await supervisor.dispatch({
        taskId: "fail-2",
        workerKind: "herdr",
        herdrAgent: "agy",
        goal: "f2",
        instructions: "run",
      });
      await supervisor.waitForTask("fail-2");
      expect(supervisor.getHerdrPoolStatus().find((s) => s.agent === "agy")?.coolingDown).toBe(
        false,
      );

      // Second consecutive failure triggers cooldown on agy.
      await supervisor.dispatch({
        taskId: "fail-3",
        workerKind: "herdr",
        herdrAgent: "agy",
        goal: "f3",
        instructions: "run",
      });
      await supervisor.waitForTask("fail-3");
      expect(supervisor.getHerdrPoolStatus().find((s) => s.agent === "agy")?.coolingDown).toBe(
        true,
      );

      // Cool down codex too so the entire pool is cooling down.
      await supervisor.dispatch({
        taskId: "fail-c1",
        workerKind: "herdr",
        herdrAgent: "codex",
        goal: "fc1",
        instructions: "run",
      });
      await supervisor.waitForTask("fail-c1");
      await supervisor.dispatch({
        taskId: "fail-c2",
        workerKind: "herdr",
        herdrAgent: "codex",
        goal: "fc2",
        instructions: "run",
      });
      await supervisor.waitForTask("fail-c2");
      expect(supervisor.getHerdrPoolStatus().every((s) => s.coolingDown)).toBe(true);

      // Auto task queues and is automatically drained when earliest cooldown expires.
      await supervisor.dispatch({
        taskId: "wake-1",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "wake after cooldown",
        instructions: "run",
      });
      expect(supervisor.getTask("wake-1")?.status).toBe("queued");

      const woke = await supervisor.waitForTask("wake-1");
      expect(woke.status).toBe("completed");
      expect(contexts.get("wake-1")?.resolvedHerdrAgent).toBe("agy");
    } finally {
      await supervisor.stop();
    }
  });

  it("respects single-subscription cap when resuming a blocked herdr task", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const h1Blocked = makeDeferred();
    const h1Resumed = makeDeferred();
    const h2Started = makeDeferred();
    const h2Gate = makeDeferred();
    const assigned = new Map<string, HerdrAgentKind | undefined>();
    let h1ActiveAfterResume = false;
    let maxAgyActive = 0;

    const supervisor = new TaskSupervisor({
      socketPath,
      concurrency: { maxGlobal: 5 },
      herdrPool: {
        order: ["agy", "codex", "devin"],
        perAgentConcurrency: { agy: 1, codex: 1, devin: 1 },
      },
    });
    supervisor.registerRunner("herdr", {
      async execute(spec, ctx) {
        assigned.set(spec.taskId, ctx.resolvedHerdrAgent);
        const agyStatus = supervisor.getHerdrPoolStatus().find((s) => s.agent === "agy");
        if (agyStatus) {
          maxAgyActive = Math.max(maxAgyActive, agyStatus.active);
        }
        if (spec.taskId === "b-1") {
          ctx.emitBlock({
            blockKind: "need_input",
            reason: "waiting for input",
            resumeHint: "resume",
          });
          h1Blocked.resolve();
          await ctx.waitForResume();
          h1ActiveAfterResume = true;
          const afterResumeStatus = supervisor.getHerdrPoolStatus().find((s) => s.agent === "agy");
          if (afterResumeStatus) {
            maxAgyActive = Math.max(maxAgyActive, afterResumeStatus.active);
          }
          h1Resumed.resolve();
          return okReceipt(spec.taskId);
        }
        h2Started.resolve();
        await h2Gate.promise;
        return okReceipt(spec.taskId);
      },
    });

    await supervisor.start();
    try {
      await supervisor.dispatch({
        taskId: "b-1",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "blocks on agy",
        instructions: "run",
      });
      await h1Blocked.promise;
      expect(assigned.get("b-1")).toBe("agy");
      expect(supervisor.getHerdrPoolStatus().find((s) => s.agent === "agy")?.active).toBe(0);

      // b-2 takes the freed agy slot while b-1 is blocked.
      await supervisor.dispatch({
        taskId: "b-2",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "takes agy",
        instructions: "run",
      });
      await h2Started.promise;
      expect(assigned.get("b-2")).toBe("agy");

      // Resuming b-1 while agy is full must queue b-1 rather than exceeding agy limit=1.
      supervisor.resumeTask("b-1", { answer: "go" });
      expect(supervisor.getTask("b-1")?.status).toBe("queued");
      expect(h1ActiveAfterResume).toBe(false);

      // Releasing b-2 frees agy and resumes b-1 on agy.
      h2Gate.resolve();
      await h1Resumed.promise;
      const [r1, r2] = await Promise.all([
        supervisor.waitForTask("b-1"),
        supervisor.waitForTask("b-2"),
      ]);
      expect(r1.status).toBe("completed");
      expect(r2.status).toBe("completed");
      expect(r1.receipt?.herdrAgent).toBe("agy");
      expect(maxAgyActive).toBe(1);
    } finally {
      await supervisor.stop();
    }
  });

  it("reads PA_HERDR_POOL_* env vars and respects explicit perWorkerKind.herdr override", async () => {
    process.env.PA_HERDR_POOL_AGY = "1";
    process.env.PA_HERDR_POOL_CODEX = "invalid";
    process.env.PA_HERDR_POOL_DEVIN = "2";

    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const supervisor = new TaskSupervisor({
      socketPath,
      concurrency: { maxGlobal: 6, perWorkerKind: { herdr: 2 } },
    });
    const gates = new Map<string, ReturnType<typeof makeDeferred>>();
    supervisor.registerRunner("herdr", {
      async execute(spec) {
        const gate = makeDeferred();
        gates.set(spec.taskId, gate);
        await gate.promise;
        return okReceipt(spec.taskId);
      },
    });

    await supervisor.start();
    try {
      expect(supervisor.getHerdrPoolStatus()).toEqual([
        { agent: "agy", active: 0, limit: 1, coolingDown: false, cooldownRemainingMs: 0 },
        { agent: "codex", active: 0, limit: 2, coolingDown: false, cooldownRemainingMs: 0 },
        { agent: "devin", active: 0, limit: 2, coolingDown: false, cooldownRemainingMs: 0 },
      ]);

      for (const id of ["e-1", "e-2", "e-3"]) {
        await supervisor.dispatch({
          taskId: id,
          workerKind: "herdr",
          herdrAgent: "auto",
          goal: id,
          instructions: "run",
        });
      }
      await viWaitFor(() => gates.has("e-1") && gates.has("e-2"));
      // Explicit perWorkerKind.herdr=2 caps total active herdr tasks at 2.
      expect(supervisor.getTask("e-3")?.status).toBe("queued");

      gates.get("e-1")?.resolve();
      await viWaitFor(() => gates.has("e-3"));
      gates.get("e-2")?.resolve();
      gates.get("e-3")?.resolve();
      await Promise.all(["e-1", "e-2", "e-3"].map((id) => supervisor.waitForTask(id)));
    } finally {
      await supervisor.stop();
    }
  });
});
