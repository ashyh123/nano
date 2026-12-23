import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore, ZONE_C_RUNTIME_MAX_BYTES } from "@pa/memory";
import type { WorkerDoneReceipt, WorkerTaskSpec } from "@pa/protocol";
import { DurableTaskStore, TaskSupervisor } from "@pa/supervisor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ROUTER_RUNTIME_SKELETON,
  formatWorkerCompletionPrompt,
  type RouterModelBackend,
  TASK_BODY_MAX_CHARS,
  ThinRouter,
  WORKER_CALLBACK_PROMPT_MAX_BYTES,
  WORKER_COMPLETION_BATCH_MAX_CHARS,
  WORKER_COMPLETION_BATCH_PER_TASK_MAX_CHARS,
  type WorkerCompletionUpdate,
} from "../router.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeOkReceipt(spec: WorkerTaskSpec, summary = "ok"): WorkerDoneReceipt {
  return {
    taskId: spec.taskId,
    workerKind: spec.workerKind,
    status: "completed",
    summary,
    artifacts: [],
    verification: { passed: true, evidence: "passed" },
    fileTrails: [],
    nextActions: [],
  };
}

describe("dispatch_batch, wave callbacks, and Bug 4", () => {
  let tmpDir: string;
  let memory: MemoryStore;
  let supervisor: TaskSupervisor;
  let socketPath: string;

  beforeEach(async () => {
    tmpDir = createTempDir("pa-router-batch-");
    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nRouter", "utf8");
    memory = new MemoryStore({
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir,
    });
    socketPath = path.join(
      process.env.PA_TEST_SOCKET_DIR ?? "/tmp",
      `pa-rtr-b-${process.pid}-${Date.now().toString(36)}.sock`,
    );
    supervisor = new TaskSupervisor({ socketPath });
    await supervisor.start();
  });

  afterEach(async () => {
    await supervisor.stop();
    memory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(socketPath)) {
      fs.rmSync(socketPath, { force: true });
    }
  });

  it("keeps DEFAULT_ROUTER_RUNTIME_SKELETON within 1500B and Zone C budget with dispatch_batch", () => {
    const bytes = Buffer.byteLength(DEFAULT_ROUTER_RUNTIME_SKELETON, "utf8");
    expect(bytes).toBeLessThanOrEqual(ZONE_C_RUNTIME_MAX_BYTES);
    expect(bytes).toBeLessThanOrEqual(1_500);
    expect(DEFAULT_ROUTER_RUNTIME_SKELETON).toContain("dispatch_batch");
  });

  it("dispatches a wave normally, fires onWaveDispatched and onTaskDispatched synchronously, and records routing", async () => {
    const seenSpecs: WorkerTaskSpec[] = [];
    supervisor.registerRunner("pi", {
      async execute(spec) {
        seenSpecs.push(spec);
        return makeOkReceipt(spec, `done ${spec.taskId}`);
      },
    });
    supervisor.registerRunner("headless", {
      async execute(spec) {
        seenSpecs.push(spec);
        return makeOkReceipt(spec, `done ${spec.taskId}`);
      },
    });

    const events: string[] = [];
    let waveInfo:
      | {
          waveId: string;
          goal?: string;
          wakeMode: string;
          taskIds: string[];
          specs: WorkerTaskSpec[];
        }
      | undefined;

    const router = new ThinRouter({
      memory,
      supervisor,
      onWaveDispatched: (info) => {
        events.push(`wave:${info.waveId}`);
        waveInfo = info;
      },
      onTaskDispatched: (record, spec) => {
        events.push(`task:${record.taskId}:${spec.waveIndex}/${spec.waveTotal}`);
      },
      backend: {
        async runTurn(ctx) {
          const tool = ctx.tools.find((t) => t.name === "dispatch_batch");
          expect(tool).toBeDefined();
          const res = await tool?.execute(
            "batch-call-1",
            {
              goal: "Parallel audit",
              tasks: [
                {
                  taskId: "b-1",
                  workerKind: "pi",
                  goal: "Check A",
                  instructions: "Audit module A",
                },
                {
                  taskId: "b-2",
                  workerKind: "headless",
                  goal: "Check B",
                  instructions: "git status",
                },
              ],
            },
            undefined,
            undefined,
            {} as never,
          );
          const text = res?.content[0] && "text" in res.content[0] ? res.content[0].text : "{}";
          const parsed = JSON.parse(text) as {
            waveId: string;
            wakeMode: string;
            taskIds: string[];
          };
          expect(parsed.wakeMode).toBe("all");
          expect(parsed.taskIds).toEqual(["b-1", "b-2"]);
          expect(events).toEqual([`wave:${parsed.waveId}`, "task:b-1:0/2", "task:b-2:1/2"]);
          return { text: "" };
        },
      },
    });

    const turn = await router.handleMessage("run parallel checks");
    expect(turn.dispatchedTaskIds).toEqual(["b-1", "b-2"]);
    expect(turn.reply).toContain("已派发 #b-1：Check A");
    expect(turn.reply).toContain("已派发 #b-2：Check B");

    expect(waveInfo).toBeDefined();
    expect(waveInfo?.goal).toBe("Parallel audit");
    expect(waveInfo?.wakeMode).toBe("all");
    expect(waveInfo?.specs.map((s) => s.waveIndex)).toEqual([0, 1]);
    expect(waveInfo?.specs.map((s) => s.waveTotal)).toEqual([2, 2]);
    expect(waveInfo?.specs.every((s) => s.waveId === waveInfo?.waveId)).toBe(true);

    const wave = waveInfo ? supervisor.getWave(waveInfo.waveId) : undefined;
    expect(wave?.totalCount).toBe(2);

    const routing = memory.routing.listRecent(10);
    expect(routing.filter((r) => r.taskId === "b-1" || r.taskId === "b-2")).toHaveLength(2);

    await supervisor.waitForTask("b-1");
    await supervisor.waitForTask("b-2");
  });

  it("excludes self-termination and circuit-open tasks from waveTotal and returns them in rejected[]", async () => {
    supervisor.registerRunner("pi", {
      async execute(spec) {
        return makeOkReceipt(spec);
      },
    });
    supervisor.registerRunner("headless", {
      async execute(spec) {
        return makeOkReceipt(spec);
      },
    });
    supervisor.registerRunner("sedna", {
      async execute(spec) {
        return makeOkReceipt(spec);
      },
    });

    const router = new ThinRouter({ memory, supervisor });
    // Trip circuit breaker for sedna
    router.calm.recordWorkerOutcome("sedna", "failed", undefined, "s-fail-1");
    router.calm.recordWorkerOutcome("sedna", "failed", undefined, "s-fail-2");
    router.calm.recordWorkerOutcome("sedna", "failed", undefined, "s-fail-3");
    expect(router.calm.checkCircuit("sedna").open).toBe(true);

    const result = await router.dispatchBatch({
      goal: "Mixed safety batch",
      wakeMode: "each",
      tasks: [
        {
          taskId: "ok-1",
          workerKind: "pi",
          goal: "Safe pi task",
          instructions: "Inspect files",
        },
        {
          taskId: "bad-self-term",
          workerKind: "headless",
          goal: "Kill daemon",
          instructions: "pkill -f pa-daemon",
        },
        {
          taskId: "bad-circuit",
          workerKind: "sedna",
          goal: "Browser task",
          instructions: "Open page",
        },
        {
          taskId: "ok-2",
          workerKind: "headless",
          goal: "Check git",
          instructions: "git status",
        },
      ],
    });

    expect(result.waveId).toBeDefined();
    expect(result.wakeMode).toBe("each");
    expect(result.taskIds).toEqual(["ok-1", "ok-2"]);
    expect(result.rejected).toHaveLength(2);
    expect(result.rejected.map((r) => r.error)).toEqual([
      "SELF_TERMINATION_BLOCKED",
      "CIRCUIT_OPEN",
    ]);
    expect(result.confirmation).toContain("已派发 #ok-1");
    expect(result.confirmation).toContain("已派发 #ok-2");
    expect(result.confirmation).toContain("2 项");

    const wave = result.waveId ? supervisor.getWave(result.waveId) : undefined;
    expect(wave?.totalCount).toBe(2);
    expect(result.records.map((r) => r.waveIndex)).toEqual([0, 1]);
    expect(result.records.map((r) => r.waveTotal)).toEqual([2, 2]);

    await supervisor.waitForTask("ok-1");
    await supervisor.waitForTask("ok-2");

    // Verify all-rejected batch does not call supervisor.dispatchBatch or onWaveDispatched
    const dispatchBatchSpy = vi.spyOn(supervisor, "dispatchBatch");
    const onWaveDispatched = vi.fn();
    const strictRouter = new ThinRouter({
      memory,
      supervisor,
      calmGuard: router.calm,
      onWaveDispatched,
    });
    const allRejected = await strictRouter.dispatchBatch({
      tasks: [
        {
          taskId: "rej-1",
          workerKind: "headless",
          goal: "Restart daemon",
          instructions: "pkill -f pa-daemon",
        },
        {
          taskId: "rej-2",
          workerKind: "sedna",
          goal: "Open browser",
          instructions: "Go to example.com",
        },
      ],
    });
    expect(allRejected.waveId).toBeUndefined();
    expect(allRejected.taskIds).toEqual([]);
    expect(allRejected.rejected).toHaveLength(2);
    expect(dispatchBatchSpy).not.toHaveBeenCalled();
    expect(onWaveDispatched).not.toHaveBeenCalled();
  });

  it("inherits waveId/wakeMode/waveIndex/waveTotal and records reworkOfTaskId in verifyReceiptWithRework", async () => {
    const seenSpecs: WorkerTaskSpec[] = [];
    supervisor.registerRunner("pi", {
      async execute(spec) {
        seenSpecs.push(spec);
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "attempt",
          artifacts: [],
          verification: { passed: false, evidence: "unit test failed" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    const router = new ThinRouter({ memory, supervisor });
    const batch = await router.dispatchBatch({
      waveId: "wave-rework-1",
      goal: "Fix feature",
      wakeMode: "all",
      tasks: [
        {
          taskId: "w-task-0",
          workerKind: "pi",
          goal: "Fix A",
          instructions: "Implement A",
        },
      ],
    });
    expect(batch.waveId).toBe("wave-rework-1");
    const done1 = await supervisor.waitForTask("w-task-0");
    if (!done1.receipt) {
      throw new Error("Expected receipt on done1");
    }
    const originalSpec: WorkerTaskSpec = {
      ...(seenSpecs[0] as WorkerTaskSpec),
      metadata: { origin: "test" },
    };

    const reworkRes = await router.verifyReceiptWithRework(done1.receipt, {
      maxAutoReworks: 1,
      originalSpec,
    });
    expect(reworkRes.needsRework).toBe(true);
    expect(reworkRes.reworkMessageSent).toBe(true);
    expect(reworkRes.reworkTaskId).toBe("w-task-0-rework-1");

    await supervisor.waitForTask("w-task-0-rework-1");
    const reworkSpec = seenSpecs[1];
    expect(reworkSpec?.waveId).toBe("wave-rework-1");
    expect(reworkSpec?.wakeMode).toBe("all");
    expect(reworkSpec?.waveIndex).toBe(0);
    expect(reworkSpec?.waveTotal).toBe(1);
    expect(reworkSpec?.metadata).toEqual({
      origin: "test",
      reworkOfTaskId: "w-task-0",
    });
  });

  it("enforces 64KB UTF-8 hard cap safely on CJK text, sorts by waveIndex, and gives failed tasks 1.5x weight", () => {
    const decoder = new TextDecoder("utf-8", { fatal: true });

    // 1. waveMeta header + waveIndex sorting
    const ordered = formatWorkerCompletionPrompt(
      [
        { taskId: "t-2", workerKind: "pi", outcome: "completed", summary: "two", waveIndex: 2 },
        { taskId: "t-0", workerKind: "pi", outcome: "failed", summary: "zero", waveIndex: 0 },
        {
          taskId: "t-1",
          workerKind: "headless",
          outcome: "completed",
          summary: "one",
          waveIndex: 1,
        },
      ],
      { waveId: "wave-xyz", goal: "Release check", status: "partial_failed" },
    );
    expect(ordered).toContain("wave-xyz");
    expect(ordered).toContain("Release check");
    expect(ordered).toContain("partial_failed");
    expect(ordered).toContain("成功 2 / 失败 1");
    const idx0 = ordered.indexOf("zero");
    const idx1 = ordered.indexOf("one");
    const idx2 = ordered.indexOf("two");
    expect(idx0).toBeGreaterThan(-1);
    expect(idx0).toBeLessThan(idx1);
    expect(idx1).toBeLessThan(idx2);

    // 2. 64KB UTF-8 hard cap with multibyte Chinese + emoji
    const hugeUpdates: WorkerCompletionUpdate[] = Array.from({ length: 8 }, (_, idx) => ({
      taskId: `cjk-${idx}`,
      workerKind: "pi",
      goal: `目标任务${idx}：处理大量中文与表情🚀`,
      outcome: idx % 3 === 0 ? "failed" : "completed",
      summary: `总结${idx}：${"中文结果说明🚀".repeat(200)}`,
      evidence: `证据${idx}：${"验证输出中文细节".repeat(300)}`,
      stderr: idx % 3 === 0 ? `错误${idx}：${"异常堆栈中文描述".repeat(150)}` : undefined,
      fileTrails: Array.from({ length: 10 }, (_, f) => ({
        path: `src/模块${idx}/文件${f}.ts`,
        changeType: "modify",
      })),
      artifacts: Array.from({ length: 5 }, (_, a) => `报告${idx}-${a}.md`),
      waveIndex: 7 - idx,
    }));
    const capped = formatWorkerCompletionPrompt(hugeUpdates, {
      waveId: "wave-cjk",
      goal: "批量中文压力测试",
      status: "partial_failed",
    });
    const rawBytes = Buffer.from(capped, "utf8");
    expect(rawBytes.byteLength).toBeLessThanOrEqual(WORKER_CALLBACK_PROMPT_MAX_BYTES);
    expect(decoder.decode(rawBytes)).toBe(capped);
    expect(capped).not.toContain("\uFFFD");
    expect(capped).toContain("inspect_worker");
    // Every task skeleton should survive in waveIndex order
    let prevPos = -1;
    for (let i = 0; i < 8; i += 1) {
      const pos = capped.indexOf(`cjk-${7 - i}`);
      expect(pos).toBeGreaterThan(prevPos);
      prevPos = pos;
    }

    // 3. Degradation order: evidence drops before stderr/fileTrails/artifacts/summary
    const orderTestUpdates: WorkerCompletionUpdate[] = [
      {
        taskId: "ord-0",
        workerKind: "pi",
        outcome: "failed",
        summary: "CRITICAL_SUMMARY_TOKEN",
        evidence: "E".repeat(6000),
        stderr: "STDERR_KEEP_TOKEN",
        fileTrails: [{ path: "src/keep.ts", changeType: "modify" }],
        artifacts: ["artifact-keep.txt"],
      },
      ...Array.from({ length: 24 }, (_, idx) => ({
        taskId: `ord-pad-${idx}`,
        workerKind: "pi" as const,
        outcome: "completed" as const,
        summary: `PAD_SUM_${idx}_${"甲".repeat(500)}`,
        evidence: `PAD_EVI_${idx}_${"乙".repeat(800)}`,
      })),
    ];
    const degraded = formatWorkerCompletionPrompt(orderTestUpdates);
    expect(Buffer.byteLength(degraded, "utf8")).toBeLessThanOrEqual(
      WORKER_CALLBACK_PROMPT_MAX_BYTES,
    );
    expect(degraded).toContain("CRITICAL_SUMMARY_TOKEN");
    expect(degraded).toContain("STDERR_KEEP_TOKEN");
    expect(degraded).toContain("src/keep.ts");
    expect(degraded).toContain("artifact-keep.txt");
    expect(degraded).not.toContain("E".repeat(6000));

    // 4. Failed task gets 1.5x remaining byte budget compared to completed task
    const weightPrompt = formatWorkerCompletionPrompt([
      {
        taskId: "w-ok",
        workerKind: "pi",
        outcome: "completed",
        summary: "成".repeat(16_000),
        waveIndex: 0,
      },
      {
        taskId: "w-fail",
        workerKind: "pi",
        outcome: "failed",
        summary: "败".repeat(16_000),
        waveIndex: 1,
      },
    ]);
    expect(Buffer.byteLength(weightPrompt, "utf8")).toBeLessThanOrEqual(
      WORKER_CALLBACK_PROMPT_MAX_BYTES,
    );
    const okCount = (weightPrompt.match(/成/g) ?? []).length;
    const failCount = (weightPrompt.match(/败/g) ?? []).length;
    expect(failCount).toBeGreaterThan(okCount);
    const ratio = failCount / okCount;
    expect(ratio).toBeGreaterThan(1.4);
    expect(ratio).toBeLessThan(1.65);
  });

  it("clears consumedTaskIds (including reworked old taskIds) in handleWorkerCompletion and stays backward-compatible", async () => {
    const seenMessages: string[] = [];
    let callCount = 0;
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        callCount += 1;
        seenMessages.push(ctx.userMessage);
        if (callCount === 1) {
          // Simulate a late exit update for an old reworked taskId and a current taskId arriving mid-turn
          router.recordSupervisorExit("t-old-reworked", "failed", {
            workerKind: "pi",
            reason: "late old exit",
            skipCircuitBreaker: true,
          });
          router.recordSupervisorExit("t-unrelated-late", "completed", {
            workerKind: "pi",
            reason: "keep me",
            skipCircuitBreaker: true,
          });
        }
        return { text: "汇报完毕" };
      },
    };
    const router = new ThinRouter({ memory, supervisor, backend });

    router.recordSupervisorExit("t-old-reworked", "failed", {
      workerKind: "pi",
      reason: "old attempt",
      skipCircuitBreaker: true,
    });
    router.recordSupervisorExit("t-wave-a", "completed", {
      workerKind: "pi",
      reason: "done a",
      skipCircuitBreaker: true,
    });
    router.recordSupervisorExit("t-unrelated-before", "completed", {
      workerKind: "headless",
      reason: "unrelated before",
      skipCircuitBreaker: true,
    });

    await router.handleWorkerCompletion(
      [
        {
          taskId: "t-wave-a",
          workerKind: "pi",
          outcome: "completed",
          summary: "Wave task A finished",
          waveIndex: 0,
        },
      ],
      {
        consumedTaskIds: ["t-old-reworked", "t-wave-a"],
        waveMeta: { waveId: "wave-clean", goal: "Cleanup test", status: "completed" },
      },
    );

    // Pre-turn consumed IDs must not be echoed as stray background updates
    expect(seenMessages[0]).toContain("t-unrelated-before");
    expect(seenMessages[0]).not.toContain("old attempt");
    expect(seenMessages[0]).not.toContain("done a");

    // Second (backward-compatible 1-arg) callback should see t-unrelated-late, NOT t-old-reworked
    await router.handleWorkerCompletion([
      {
        taskId: "t-single",
        workerKind: "pi",
        outcome: "completed",
        summary: "Single update",
      },
    ]);
    expect(seenMessages[1]).toContain("t-unrelated-late");
    expect(seenMessages[1]).not.toContain("late old exit");
  });

  it("preserves long single-task reports and scales renderWorkerCompletionReport cap for multi-task batches", async () => {
    const normalSingleReply = "长摘要正文内容。".repeat(550); // 4,400 chars
    const oversizedSingleReply = "单".repeat(TASK_BODY_MAX_CHARS + 500);
    const threeReply = "多".repeat(WORKER_COMPLETION_BATCH_PER_TASK_MAX_CHARS * 3 + 500);
    const tenReply = "十".repeat(WORKER_COMPLETION_BATCH_MAX_CHARS + 500);
    let nextReply = normalSingleReply;

    const router = new ThinRouter({
      memory,
      supervisor,
      backend: {
        async runTurn() {
          return { text: nextReply };
        },
      },
    });

    // 1. Normal long single-task summary (4,000+ chars) is preserved intact without truncation
    nextReply = normalSingleReply;
    const normalSingleRes = await router.handleWorkerCompletion([
      { taskId: "s-0", workerKind: "pi", outcome: "completed", summary: "ok" },
    ]);
    const normalSingleBodyLine = normalSingleRes?.reply.split("\n")[2] ?? "";
    expect(normalSingleBodyLine).toBe(normalSingleReply);
    expect(normalSingleBodyLine.endsWith("…")).toBe(false);

    // 2. Oversized single-task report is capped at TASK_BODY_MAX_CHARS (8,000 chars)
    nextReply = oversizedSingleReply;
    const singleRes = await router.handleWorkerCompletion([
      { taskId: "s-1", workerKind: "pi", outcome: "completed", summary: "ok" },
    ]);
    const singleBodyLine = singleRes?.reply.split("\n")[2] ?? "";
    expect(singleBodyLine.length).toBe(TASK_BODY_MAX_CHARS);
    expect(singleBodyLine.endsWith("…")).toBe(true);

    // 3. Three tasks capped at min(16,000, 4,000 * 3) = 12,000 chars
    nextReply = threeReply;
    const threeRes = await router.handleWorkerCompletion([
      { taskId: "m-1", workerKind: "pi", outcome: "completed", summary: "ok 1" },
      { taskId: "m-2", workerKind: "pi", outcome: "completed", summary: "ok 2" },
      { taskId: "m-3", workerKind: "pi", outcome: "completed", summary: "ok 3" },
    ]);
    const threeBodyLine = threeRes?.reply.split("\n")[2] ?? "";
    expect(threeBodyLine.length).toBe(
      Math.min(WORKER_COMPLETION_BATCH_MAX_CHARS, WORKER_COMPLETION_BATCH_PER_TASK_MAX_CHARS * 3),
    );
    expect(threeBodyLine.endsWith("…")).toBe(true);

    // 4. Ten tasks capped at WORKER_COMPLETION_BATCH_MAX_CHARS (16,000 chars)
    nextReply = tenReply;
    const tenRes = await router.handleWorkerCompletion(
      Array.from({ length: 10 }, (_, idx) => ({
        taskId: `t-${idx}`,
        workerKind: "pi" as const,
        outcome: "completed" as const,
        summary: `ok ${idx}`,
      })),
    );
    const tenBodyLine = tenRes?.reply.split("\n")[2] ?? "";
    expect(tenBodyLine.length).toBe(WORKER_COMPLETION_BATCH_MAX_CHARS);
    expect(tenBodyLine.endsWith("…")).toBe(true);
  });

  it("derives unique idempotencyKey on each auto-rework so DurableTaskStore never swallows rework dispatches", async () => {
    const durableSocketPath = path.join(
      "/tmp",
      `pa-rtr-idem-${process.pid}-${Date.now().toString(36)}.sock`,
    );
    const durableStore = new DurableTaskStore(path.join(tmpDir, "supervisor-durable.db"));
    const durableSupervisor = new TaskSupervisor({
      socketPath: durableSocketPath,
      durableStore,
    });
    const seenSpecs: WorkerTaskSpec[] = [];
    durableSupervisor.registerRunner("pi", {
      async execute(spec) {
        seenSpecs.push(spec);
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: `attempt for ${spec.taskId}`,
          artifacts: [],
          verification: { passed: false, evidence: "check failed" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    await durableSupervisor.start();

    try {
      const router = new ThinRouter({ memory, supervisor: durableSupervisor });
      const originalSpec: WorkerTaskSpec = {
        taskId: "idem-task-0",
        workerKind: "pi",
        goal: "Fix idempotent task",
        instructions: "Implement fix",
        metadata: {
          origin: "regression-test",
          idempotencyKey: "orig-idem-key",
        },
      };

      await router.dispatchTask(originalSpec);
      const done0 = await durableSupervisor.waitForTask("idem-task-0");
      if (!done0.receipt) {
        throw new Error("Expected receipt on done0");
      }

      const rework1 = await router.verifyReceiptWithRework(done0.receipt, {
        maxAutoReworks: 2,
        originalSpec,
      });
      expect(rework1.needsRework).toBe(true);
      expect(rework1.reworkMessageSent).toBe(true);
      expect(rework1.reworkAttempt).toBe(1);
      expect(rework1.reworkTaskId).toBe("idem-task-0-rework-1");
      expect(rework1.reworkTaskId).not.toBe("idem-task-0");

      const done1 = await durableSupervisor.waitForTask("idem-task-0-rework-1");
      if (!done1.receipt) {
        throw new Error("Expected receipt on done1");
      }
      expect(seenSpecs[1]?.metadata).toEqual({
        origin: "regression-test",
        idempotencyKey: "orig-idem-key:rework:1",
      });
      expect(durableStore.getTaskByIdempotencyKey("orig-idem-key")?.taskId).toBe("idem-task-0");
      expect(durableStore.getTaskByIdempotencyKey("orig-idem-key:rework:1")?.taskId).toBe(
        "idem-task-0-rework-1",
      );

      const rework2 = await router.verifyReceiptWithRework(done1.receipt, {
        maxAutoReworks: 2,
        originalSpec,
      });
      expect(rework2.needsRework).toBe(true);
      expect(rework2.reworkMessageSent).toBe(true);
      expect(rework2.reworkAttempt).toBe(2);
      expect(rework2.reworkTaskId).toBe("idem-task-0-rework-2");
      expect(rework2.reworkTaskId).not.toBe("idem-task-0-rework-1");

      await durableSupervisor.waitForTask("idem-task-0-rework-2");
      expect(seenSpecs[2]?.metadata).toEqual({
        origin: "regression-test",
        idempotencyKey: "orig-idem-key:rework:2",
      });
      expect(durableStore.getTaskByIdempotencyKey("orig-idem-key:rework:2")?.taskId).toBe(
        "idem-task-0-rework-2",
      );
      expect(seenSpecs).toHaveLength(3);

      // Task without idempotencyKey must not get one fabricated
      const plainSpec: WorkerTaskSpec = {
        taskId: "plain-task-0",
        workerKind: "pi",
        goal: "Plain task",
        instructions: "Do work",
        metadata: { origin: "no-idem" },
      };
      await router.dispatchTask(plainSpec);
      const plainDone = await durableSupervisor.waitForTask("plain-task-0");
      if (!plainDone.receipt) {
        throw new Error("Expected receipt on plainDone");
      }
      const plainRework = await router.verifyReceiptWithRework(plainDone.receipt, {
        maxAutoReworks: 1,
        originalSpec: plainSpec,
      });
      expect(plainRework.reworkTaskId).toBe("plain-task-0-rework-1");
      await durableSupervisor.waitForTask("plain-task-0-rework-1");
      expect(seenSpecs[4]?.metadata).toEqual({ origin: "no-idem" });
      expect(durableStore.getTask("plain-task-0-rework-1")?.idempotencyKey).toBeUndefined();
    } finally {
      await durableSupervisor.stop();
      durableStore.close();
      if (fs.existsSync(durableSocketPath)) {
        fs.rmSync(durableSocketPath, { force: true });
      }
    }
  });
});
