import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  BlockEvent,
  DurableWaveRecord,
  ExitEvent,
  LayeredCard,
  ProgressEvent,
  StateEvent,
  WaveSettledEvent,
  WorkerDoneReceipt,
  WorkerTaskSpec,
} from "@pa/protocol";
import type { RouterModelBackend, RouterTurnContext, WorkerCompletionUpdate } from "@pa/router";
import { TaskSupervisor, type WorkerRunner } from "@pa/supervisor";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCliRuntime,
  formatCancelWaveCard,
  formatSettledInterruptedWavesCard,
  parseCancelWaveCommand,
} from "../cli.js";
import { createDaemonRuntime, runDaemon } from "../daemon.js";
import { TaskProgressTracker } from "../progress-tracker.js";

function createTempFixture(prefix: string): {
  tmpDir: string;
  dataDir: string;
  sockPath: string;
} {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(tmpDir, "data");
  const l0Dir = path.join(dataDir, "l0");
  fs.mkdirSync(l0Dir, { recursive: true });
  fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nWave Test", "utf8");
  fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
  fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep waves reliable.", "utf8");
  const sockPath = path.join(
    "/tmp",
    `pa-wv-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.sock`,
  );
  return { tmpDir, dataDir, sockPath };
}

async function waitForCondition(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeReceipt(
  taskId: string,
  workerKind: WorkerDoneReceipt["workerKind"],
  overrides: Partial<WorkerDoneReceipt> = {},
): WorkerDoneReceipt {
  return {
    taskId,
    workerKind,
    status: "completed",
    summary: `done ${taskId}`,
    verification: { passed: true, evidence: `ok ${taskId}` },
    artifacts: [],
    nextActions: [],
    fileTrails: [],
    ...overrides,
  };
}

function makeStateEvent(
  taskId: string,
  waveId: string | undefined,
  phase: StateEvent["phase"] = "running",
  workerKind: StateEvent["workerKind"] = "headless",
): StateEvent {
  return {
    type: "state",
    taskId,
    workerKind,
    phase,
    summary: `state ${phase}`,
    ...(waveId ? { waveId } : {}),
    timestamp: new Date().toISOString(),
  };
}

function makeProgressEvent(
  taskId: string,
  waveId: string | undefined,
  text: string,
  workerKind: ProgressEvent["workerKind"] = "headless",
): ProgressEvent {
  return {
    type: "progress",
    taskId,
    workerKind,
    kind: "status",
    text,
    ...(waveId ? { waveId } : {}),
    timestamp: new Date().toISOString(),
  };
}

function makeBlockEvent(
  taskId: string,
  waveId: string | undefined,
  reason: string,
  blockKind: BlockEvent["blockKind"] = "approval_required",
  workerKind: BlockEvent["workerKind"] = "headless",
): BlockEvent {
  return {
    type: "block",
    taskId,
    workerKind,
    blockKind,
    reason,
    resumeHint: `/approve ${taskId}`,
    ...(waveId ? { waveId } : {}),
    timestamp: new Date().toISOString(),
  };
}

function makeExitEvent(
  taskId: string,
  waveId: string | undefined,
  overrides: Partial<ExitEvent> = {},
): ExitEvent {
  return {
    type: "exit",
    taskId,
    workerKind: "headless",
    exitCode: 0,
    durationMs: 500,
    ...(waveId ? { waveId } : {}),
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

function createMockFeishuFetch() {
  const posts: Array<{ msgType: string; content: string; receiveId?: string }> = [];
  const patches: Array<{ url: string; content: string }> = [];
  let seq = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "wv-tok", expire: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      receive_id?: string;
      msg_type?: string;
      content?: string;
    };
    if (init?.method === "PATCH") {
      patches.push({ url, content: body.content ?? "" });
      return new Response(JSON.stringify({ code: 0, data: { message_id: "om_wv_patch" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    seq += 1;
    posts.push({
      msgType: body.msg_type ?? "interactive",
      content: body.content ?? "",
      ...(body.receive_id ? { receiveId: body.receive_id } : {}),
    });
    return new Response(JSON.stringify({ code: 0, data: { message_id: `om_wv_${seq}` } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  return { fetchImpl, posts, patches };
}

function createStubBackend(text = "wave summary done"): RouterModelBackend {
  return {
    async runTurn(_ctx: RouterTurnContext) {
      return { text };
    },
  };
}

function makeTurnResult(reply: string, cards: LayeredCard[] = []) {
  return {
    reply,
    cards,
    systemPromptPrefix: "",
    systemPrompt: "",
    l0Sha256: "test",
    dispatchedTaskIds: [],
  };
}

describe("TaskProgressTracker wave single-card aggregation", () => {
  it("aggregates multiple tasks in a wave into 1 POST + N PATCHes and tracks hasMessage", async () => {
    const sent: Array<{ card: LayeredCard; key?: string }> = [];
    const updated: Array<{ messageId: string; card: LayeredCard }> = [];
    const tracker = new TaskProgressTracker({
      throttleMs: 0,
      sendCard: async (card, taskId) => {
        sent.push({ card, key: taskId });
        return "om_wave_1";
      },
      updateCard: async (messageId, card) => {
        updated.push({ messageId, card });
      },
    });

    tracker.registerWave("wave-abc", {
      goal: "并行检查多个模块",
      taskIds: ["t1", "t2", "t3"],
      wakeMode: "all",
    });

    expect(tracker.hasMessage("t1")).toBe(false);

    tracker.onState(makeStateEvent("t1", "wave-abc", "running"));
    tracker.onState(makeStateEvent("t2", "wave-abc", "running"));
    tracker.onProgress(makeProgressEvent("t1", "wave-abc", "正在检查 A"));
    await flushMicrotasks();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.key).toBe("wave-abc");
    expect(sent[0]?.card.title).toBe("进行中 · 批次任务 (0/3)");
    expect(tracker.hasMessage("t1")).toBe(true);
    expect(tracker.hasMessage("t2")).toBe(true);
    expect(tracker.hasMessage("t3")).toBe(true);

    tracker.onExit(makeExitEvent("t1", "wave-abc", { receipt: makeReceipt("t1", "headless") }));
    await new Promise((r) => setTimeout(r, 10));
    tracker.onExit(makeExitEvent("t2", "wave-abc", { receipt: makeReceipt("t2", "headless") }));
    await new Promise((r) => setTimeout(r, 10));

    // Replace t3 with t3-rw before closing
    tracker.replaceWaveTask("wave-abc", "t3", "t3-rw");
    expect(tracker.hasMessage("t3")).toBe(true);
    expect(tracker.hasMessage("t3-rw")).toBe(true);

    tracker.onExit(
      makeExitEvent("t3-rw", "wave-abc", { receipt: makeReceipt("t3-rw", "headless") }),
    );

    const settled: WaveSettledEvent = {
      type: "wave_settled",
      waveId: "wave-abc",
      wakeMode: "all",
      status: "completed",
      goal: "并行检查多个模块",
      taskIds: ["t1", "t2", "t3-rw"],
      completedCount: 3,
      failedCount: 0,
      cancelledCount: 0,
      interruptedCount: 0,
      durationMs: 1200,
      timestamp: new Date().toISOString(),
    };
    tracker.onWaveSettled(settled);
    await flushMicrotasks(10);

    expect(sent).toHaveLength(1);
    expect(updated.length).toBeGreaterThanOrEqual(1);
    const last = updated.at(-1)?.card;
    expect(last?.title).toBe("已完成 · 批次任务 (3/3)");
    expect(last?.status).toBe("completed");
    expect(Buffer.byteLength(last?.body ?? "", "utf8")).toBeLessThanOrEqual(2400);

    // Closed wave keeps hasMessage === true
    expect(tracker.hasMessage("t1")).toBe(true);
    expect(tracker.hasMessage("t3")).toBe(true);
    expect(tracker.hasMessage("t3-rw")).toBe(true);

    tracker.close();
  });

  it("folds >8 tasks by priority (blocked > running > failed > queued > completed) and enforces <=2400B UTF-8", async () => {
    const sent: LayeredCard[] = [];
    const updated: LayeredCard[] = [];
    const tracker = new TaskProgressTracker({
      throttleMs: 0,
      sendCard: async (card) => {
        sent.push(card);
        return "om_fold_1";
      },
      updateCard: async (_messageId, card) => {
        updated.push(card);
      },
    });

    const ids = Array.from({ length: 12 }, (_, i) => `t${i + 1}`);
    const longCjk = "中文长目标".repeat(200);
    tracker.registerWave("wave-big", {
      goal: longCjk,
      taskIds: ids,
      wakeMode: "all",
    });

    // t1..t4 completed, t5..t6 queued, t7..t8 failed, t9..t10 running, t11..t12 blocked
    for (const id of ["t1", "t2", "t3", "t4"]) {
      tracker.onExit(
        makeExitEvent(id, "wave-big", {
          receipt: makeReceipt(id, "headless", { summary: "长结果".repeat(80) }),
        }),
      );
    }
    for (const id of ["t7", "t8"]) {
      tracker.onExit(
        makeExitEvent(id, "wave-big", {
          exitCode: 1,
          stderr: "错误详情".repeat(80),
        }),
      );
    }
    for (const id of ["t9", "t10"]) {
      tracker.onProgress(makeProgressEvent(id, "wave-big", "运行中细节".repeat(80)));
    }
    for (const id of ["t11", "t12"]) {
      tracker.onBlock(makeBlockEvent(id, "wave-big", "等待审批".repeat(80)));
    }
    await flushMicrotasks(12);

    const card = updated.at(-1) ?? sent[0];
    expect(card).toBeDefined();
    const body = card?.body ?? "";
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(2400);
    expect(body).toContain("+4 项已折叠");
    expect(body).toContain("t11");
    expect(body).toContain("t12");
    expect(body).toContain("t9");
    expect(body).toContain("t10");
    expect(body).toContain("t7");
    expect(body).toContain("t8");
    expect(body).toContain("t5");
    expect(body).toContain("t6");
    // Completed tasks (lowest priority) are folded out
    expect(body).not.toContain("`t1`");
    expect(body).not.toContain("`t4`");

    // Verify priority ordering in rendered body
    expect(body.indexOf("t11")).toBeLessThan(body.indexOf("t9"));
    expect(body.indexOf("t9")).toBeLessThan(body.indexOf("t7"));
    expect(body.indexOf("t7")).toBeLessThan(body.indexOf("t5"));

    tracker.close();
  });

  it("renders partial completion and total failure terminal titles", async () => {
    const updated: LayeredCard[] = [];
    const tracker = new TaskProgressTracker({
      throttleMs: 0,
      sendCard: async () => "om_term_1",
      updateCard: async (_id, card) => {
        updated.push(card);
      },
    });

    tracker.registerWave("wave-partial", { taskIds: ["p1", "p2"], wakeMode: "all" });
    tracker.onProgress(makeProgressEvent("p1", "wave-partial", "working"));
    await flushMicrotasks();
    tracker.onWaveSettled({
      type: "wave_settled",
      waveId: "wave-partial",
      wakeMode: "all",
      status: "partial_failed",
      taskIds: ["p1", "p2"],
      completedCount: 1,
      failedCount: 1,
      cancelledCount: 0,
      interruptedCount: 0,
      durationMs: 200,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(updated.at(-1)?.title).toBe("部分完成 · 批次任务 (1/2)");

    tracker.registerWave("wave-fail", { taskIds: ["f1", "f2"], wakeMode: "all" });
    tracker.onProgress(makeProgressEvent("f1", "wave-fail", "working"));
    await flushMicrotasks();
    tracker.onWaveSettled({
      type: "wave_settled",
      waveId: "wave-fail",
      wakeMode: "all",
      status: "partial_failed",
      taskIds: ["f1", "f2"],
      completedCount: 0,
      failedCount: 2,
      cancelledCount: 0,
      interruptedCount: 0,
      durationMs: 200,
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();
    expect(updated.at(-1)?.title).toBe("遇到问题 · 批次任务 (0/2)");

    tracker.close();
  });
});

describe("Wave CLI helpers, daemon wake=all/each/block/rework, and Bug 1/2", () => {
  const tempDirs: string[] = [];
  const sockPaths: string[] = [];
  const savedEnv = new Map<string, string | undefined>();

  const setTempEnv = (key: string, value: string | undefined) => {
    if (!savedEnv.has(key)) {
      savedEnv.set(key, process.env[key]);
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  };

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [key, val] of savedEnv) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
    savedEnv.clear();
    while (sockPaths.length > 0) {
      const sock = sockPaths.pop();
      if (sock) {
        try {
          fs.unlinkSync(sock);
        } catch {
          // ignore
        }
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("parses and formats /cancel-wave and settled interrupted wave summary cards", () => {
    expect(parseCancelWaveCommand("/cancel-wave wave-123")).toEqual({
      ok: true,
      waveId: "wave-123",
    });
    expect(parseCancelWaveCommand("/cancel-wave")).toMatchObject({ ok: false, title: "Usage" });
    expect(parseCancelWaveCommand("/cancel-wave a b")).toMatchObject({ ok: false, title: "Usage" });

    const cancelCard = formatCancelWaveCard({
      waveId: "wave-123",
      cancelledTaskIds: ["t1", "t2"],
      status: "cancelled",
    });
    expect(cancelCard.title).toContain("wave-123");
    expect(cancelCard.body).toContain("t1, t2");

    const waves: DurableWaveRecord[] = [
      {
        waveId: "wave-int",
        goal: "批处理任务",
        wakeMode: "all",
        totalCount: 3,
        status: "interrupted",
        taskIds: ["a", "b", "c"],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        settledAt: new Date().toISOString(),
      },
    ];
    const recoveredCard = formatSettledInterruptedWavesCard(waves, (id) =>
      id === "a" ? "completed" : "interrupted",
    );
    expect(recoveredCard.title).toBe("Recovered 1 Interrupted Wave(s)");
    expect(recoveredCard.body).toContain("已完成 1/3");
    expect(recoveredCard.body).toContain("中断 2");
  });

  it("wakes handleWorkerCompletion exactly ONCE for wake:all concurrent tasks (no 350ms coalescer duplicate)", async () => {
    const fx = createTempFixture("pa-wave-all-");
    tempDirs.push(fx.tmpDir);
    sockPaths.push(fx.sockPath);
    const mockFeishu = createMockFeishuFetch();

    const runtime = await createDaemonRuntime({
      dataDir: fx.dataDir,
      socketPath: fx.sockPath,
      routerBackend: createStubBackend("batch ok"),
      enableDreamScheduler: false,
      enableCronScheduler: false,
      startImAdapters: false,
      workerCompletionCoalesceMs: 30,
      feishu: {
        appId: "cli_wv",
        appSecret: "sec_wv",
        defaultReceiveId: "oc_wave_chat",
        fetchImpl: mockFeishu.fetchImpl,
      },
    });

    const completionCalls: Array<{
      updates: WorkerCompletionUpdate[];
      options?: unknown;
    }> = [];
    vi.spyOn(runtime.router, "handleWorkerCompletion").mockImplementation(
      async (updates: WorkerCompletionUpdate[], options?: unknown) => {
        completionCalls.push({ updates, options });
        return makeTurnResult("批次结论", [
          {
            id: crypto.randomUUID(),
            kind: "dialogue",
            title: "批次结论",
            body: `共 ${updates.length} 项完成`,
            provenance: [],
            createdAt: new Date().toISOString(),
          },
        ]);
      },
    );

    const runner: WorkerRunner = {
      async execute(spec, ctx) {
        ctx.emitProgress("status", `running ${spec.taskId}`);
        await new Promise((r) => setTimeout(r, spec.taskId === "w-t1" ? 40 : 60));
        return makeReceipt(spec.taskId, spec.workerKind, { summary: `result ${spec.taskId}` });
      },
    };
    runtime.supervisor.registerRunner("headless", runner);

    const specs: WorkerTaskSpec[] = [
      {
        taskId: "w-t1",
        workerKind: "headless",
        goal: "Task 1",
        instructions: "echo 1",
      },
      {
        taskId: "w-t2",
        workerKind: "headless",
        goal: "Task 2",
        instructions: "echo 2",
      },
      {
        taskId: "w-t3",
        workerKind: "headless",
        goal: "Task 3",
        instructions: "echo 3",
      },
    ];
    const batch = await runtime.supervisor.dispatchBatch({
      waveId: "wave-all-1",
      goal: "三任务并发",
      wakeMode: "all",
      tasks: specs,
    });
    expect(batch.taskIds).toEqual(["w-t1", "w-t2", "w-t3"]);

    await waitForCondition(
      () => completionCalls.length >= 1,
      "handleWorkerCompletion called on wave_settled",
    );
    // Wait longer than coalescer window (30ms) + default 350ms safety margin
    await new Promise((r) => setTimeout(r, 420));

    expect(completionCalls).toHaveLength(1);
    const call = completionCalls[0];
    expect(call?.updates.map((u) => u.taskId)).toEqual(["w-t1", "w-t2", "w-t3"]);
    expect(call?.options).toMatchObject({
      waveMeta: { waveId: "wave-all-1", goal: "三任务并发", status: "completed" },
      consumedTaskIds: expect.arrayContaining(["w-t1", "w-t2", "w-t3"]),
    });

    // Single Feishu progress card + final Router conclusion card = 2 POSTs (NOT 3 progress cards!)
    const progressPosts = mockFeishu.posts.filter((p) => p.content.includes("批次任务"));
    expect(progressPosts).toHaveLength(1);
    expect(mockFeishu.patches.length).toBeGreaterThanOrEqual(1);

    await runtime.stop();
  });

  it("pushes block cards immediately with batch hint without waiting for wave_settled", async () => {
    const fx = createTempFixture("pa-wave-blk-");
    tempDirs.push(fx.tmpDir);
    sockPaths.push(fx.sockPath);
    const mockFeishu = createMockFeishuFetch();

    const runtime = await createDaemonRuntime({
      dataDir: fx.dataDir,
      socketPath: fx.sockPath,
      routerBackend: createStubBackend(),
      enableDreamScheduler: false,
      enableCronScheduler: false,
      startImAdapters: false,
      feishu: {
        appId: "cli_blk",
        appSecret: "sec_blk",
        defaultReceiveId: "oc_blk",
        fetchImpl: mockFeishu.fetchImpl,
      },
    });

    const runner: WorkerRunner = {
      async execute(spec, ctx) {
        if (spec.taskId === "blk-1") {
          ctx.emitBlock({
            blockKind: "approval_required",
            reason: "需要人工确认执行",
            resumeHint: "/approve blk-1",
          });
          await ctx.waitForResume();
        } else {
          await ctx.waitForResume();
        }
        return makeReceipt(spec.taskId, spec.workerKind);
      },
    };
    runtime.supervisor.registerRunner("headless", runner);

    await runtime.supervisor.dispatchBatch({
      waveId: "wave-blk-1",
      goal: "审批测试波次",
      wakeMode: "all",
      tasks: [
        { taskId: "blk-1", workerKind: "headless", goal: "g1", instructions: "i1" },
        { taskId: "blk-2", workerKind: "headless", goal: "g2", instructions: "i2" },
      ],
    });

    await waitForCondition(
      () => mockFeishu.posts.some((p) => p.content.includes("需要人工确认执行")),
      "block card pushed immediately before wave settles",
      2000,
    );
    const blockPost = mockFeishu.posts.find((p) => p.content.includes("需要人工确认执行"));
    expect(blockPost?.content).toContain("wave-blk-1");
    expect(runtime.supervisor.getWave("wave-blk-1")?.status).toBe("active");

    runtime.supervisor.cancelWave("wave-blk-1");
    await runtime.stop();
  });

  it("handles auto-rework inside wake:all via ackTaskSettled + replaceWaveTask + consumedTaskIds", async () => {
    const fx = createTempFixture("pa-wave-rw-");
    tempDirs.push(fx.tmpDir);
    sockPaths.push(fx.sockPath);

    const runtime = await createDaemonRuntime({
      dataDir: fx.dataDir,
      socketPath: fx.sockPath,
      routerBackend: createStubBackend("rw done"),
      enableDreamScheduler: false,
      enableCronScheduler: false,
      startImAdapters: false,
    });

    const completionCalls: Array<{
      updates: WorkerCompletionUpdate[];
      options?: { consumedTaskIds?: string[]; waveMeta?: { waveId: string; status?: string } };
    }> = [];
    vi.spyOn(runtime.router, "handleWorkerCompletion").mockImplementation(
      async (updates: WorkerCompletionUpdate[], options?: unknown) => {
        completionCalls.push({
          updates,
          options: options as {
            consumedTaskIds?: string[];
            waveMeta?: { waveId: string; status?: string };
          },
        });
        return makeTurnResult("rework batch complete");
      },
    );

    const ackSpy = vi.spyOn(runtime.supervisor, "ackTaskSettled");
    vi.spyOn(runtime.router, "verifyReceiptWithRework").mockImplementation(async (receipt) => {
      if (receipt.taskId === "rw-orig") {
        await runtime.supervisor.dispatch({
          taskId: "rw-retry",
          workerKind: "headless",
          goal: "Retry task",
          instructions: "retry",
          waveId: "wave-rw-1",
          wakeMode: "all",
          waveIndex: 0,
          waveTotal: 2,
        });
        return {
          needsRework: true,
          reworkAttempt: 1,
          reworkMessageSent: false,
          reworkTaskId: "rw-retry",
          cards: [],
        };
      }
      return {
        needsRework: false,
        reworkAttempt: 0,
        reworkMessageSent: false,
        cards: [],
      };
    });

    runtime.supervisor.registerRunner("headless", {
      async execute(spec) {
        if (spec.taskId === "rw-orig") {
          return makeReceipt("rw-orig", "headless", {
            status: "completed",
            verification: { passed: false, evidence: "missing file" },
          });
        }
        await new Promise((r) => setTimeout(r, 40));
        return makeReceipt(spec.taskId, "headless");
      },
    });

    await runtime.supervisor.dispatchBatch({
      waveId: "wave-rw-1",
      goal: "返工波次测试",
      wakeMode: "all",
      tasks: [
        { taskId: "rw-orig", workerKind: "headless", goal: "Task 0", instructions: "run 0" },
        { taskId: "rw-peer", workerKind: "headless", goal: "Task 1", instructions: "run 1" },
      ],
    });

    await waitForCondition(
      () => completionCalls.length >= 1,
      "wave settled after rework task finished",
    );
    await new Promise((r) => setTimeout(r, 100));

    expect(ackSpy).toHaveBeenCalledWith("rw-orig", { replacedByTaskId: "rw-retry" });
    expect(completionCalls).toHaveLength(1);
    const call = completionCalls[0];
    expect(call?.updates.map((u) => u.taskId)).toEqual(["rw-retry", "rw-peer"]);
    expect(call?.options?.consumedTaskIds).toEqual(
      expect.arrayContaining(["rw-orig", "rw-retry", "rw-peer"]),
    );

    await runtime.stop();
  });

  it("preserves wake:each per-task completion callback without extra wave_settled wake", async () => {
    const fx = createTempFixture("pa-wave-each-");
    tempDirs.push(fx.tmpDir);
    sockPaths.push(fx.sockPath);

    const runtime = await createDaemonRuntime({
      dataDir: fx.dataDir,
      socketPath: fx.sockPath,
      routerBackend: createStubBackend("each done"),
      enableDreamScheduler: false,
      enableCronScheduler: false,
      startImAdapters: false,
      workerCompletionCoalesceMs: 10,
    });

    const seenTaskIds: string[] = [];
    vi.spyOn(runtime.router, "handleWorkerCompletion").mockImplementation(async (updates) => {
      for (const u of updates) {
        seenTaskIds.push(u.taskId);
      }
      return makeTurnResult("each ok");
    });

    runtime.supervisor.registerRunner("headless", {
      async execute(spec) {
        if (spec.taskId === "e-2") {
          await new Promise((r) => setTimeout(r, 120));
        }
        return makeReceipt(spec.taskId, "headless");
      },
    });

    await runtime.supervisor.dispatchBatch({
      waveId: "wave-each-1",
      goal: "逐项通知",
      wakeMode: "each",
      tasks: [
        { taskId: "e-1", workerKind: "headless", goal: "Task 1", instructions: "echo 1" },
        { taskId: "e-2", workerKind: "headless", goal: "Task 2", instructions: "echo 2" },
      ],
    });

    await waitForCondition(
      () => seenTaskIds.includes("e-1") && seenTaskIds.includes("e-2"),
      "both wake:each tasks notified",
    );
    await new Promise((r) => setTimeout(r, 150));

    expect(seenTaskIds.filter((id) => id === "e-1")).toHaveLength(1);
    expect(seenTaskIds.filter((id) => id === "e-2")).toHaveLength(1);

    await runtime.stop();
  });

  it("routes /cancel-wave in both daemon and CLI", async () => {
    const fxDaemon = createTempFixture("pa-cw-daemon-");
    const fxCli = createTempFixture("pa-cw-cli-");
    tempDirs.push(fxDaemon.tmpDir, fxCli.tmpDir);
    sockPaths.push(fxDaemon.sockPath, fxCli.sockPath);

    const daemon = await createDaemonRuntime({
      dataDir: fxDaemon.dataDir,
      socketPath: fxDaemon.sockPath,
      routerBackend: createStubBackend(),
      enableDreamScheduler: false,
      enableCronScheduler: false,
      startImAdapters: false,
    });
    daemon.supervisor.registerRunner("headless", {
      async execute(spec, ctx) {
        await ctx.waitForResume();
        return makeReceipt(spec.taskId, "headless");
      },
    });
    await daemon.supervisor.dispatchBatch({
      waveId: "wave-cancel-d",
      wakeMode: "all",
      tasks: [{ taskId: "cd-1", workerKind: "headless", goal: "g", instructions: "i" }],
    });
    const daemonReplies: LayeredCard[] = [];
    await daemon.handleInboundMessage(
      {
        id: "m1",
        channel: "feishu",
        senderId: "u1",
        text: "/cancel-wave wave-cancel-d",
        receivedAt: new Date().toISOString(),
      },
      async (card) => {
        daemonReplies.push(card);
      },
    );
    expect(daemonReplies[0]?.title).toContain("wave-cancel-d");
    expect(daemon.supervisor.getWave("wave-cancel-d")?.status).toBe("cancelled");
    await daemon.stop();

    const cliOutputs: string[] = [];
    const cli = await createCliRuntime({
      dataDir: fxCli.dataDir,
      socketPath: fxCli.sockPath,
      routerBackend: createStubBackend(),
      enableDreamScheduler: false,
      enableCronScheduler: false,
      color: false,
      output: (text) => cliOutputs.push(text),
    });
    cli.supervisor.registerRunner("headless", {
      async execute(spec, ctx) {
        await ctx.waitForResume();
        return makeReceipt(spec.taskId, "headless");
      },
    });
    await cli.supervisor.dispatchBatch({
      waveId: "wave-cancel-c",
      wakeMode: "all",
      tasks: [{ taskId: "cc-1", workerKind: "headless", goal: "g", instructions: "i" }],
    });
    await cli.handleLine("/cancel-wave wave-cancel-c");
    expect(cliOutputs.some((t) => t.includes("wave-cancel-c") && t.includes("cancelled"))).toBe(
      true,
    );
    expect(cli.supervisor.getWave("wave-cancel-c")?.status).toBe("cancelled");
    await cli.close();
  });

  it("defaults repoRoot in runDaemon (Bug 1), keeps createDaemonRuntime isolated, and avoids duplicate [pa-daemon] log prefix (Bug 2)", async () => {
    const fxRun = createTempFixture("pa-bug1-run-");
    const fxEnv = createTempFixture("pa-bug1-env-");
    const fxCreate = createTempFixture("pa-bug1-create-");
    tempDirs.push(fxRun.tmpDir, fxEnv.tmpDir, fxCreate.tmpDir);
    sockPaths.push(fxRun.sockPath, fxEnv.sockPath, fxCreate.sockPath);

    const listSpy = vi.spyOn(TaskSupervisor.prototype, "listWorktrees").mockResolvedValue([]);

    // 1. runDaemon without PA_REPO_ROOT defaults to process.cwd()
    setTempEnv("PA_REPO_ROOT", undefined);
    const run1 = await runDaemon({
      dataDir: fxRun.dataDir,
      socketPath: fxRun.sockPath,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      startImAdapters: false,
      logger: () => {},
    });
    expect(listSpy).toHaveBeenCalledWith(process.cwd());
    await run1.stop();

    // 2. runDaemon with PA_REPO_ROOT uses PA_REPO_ROOT
    listSpy.mockClear();
    setTempEnv("PA_REPO_ROOT", "/custom/env/repo");
    const run2 = await runDaemon({
      dataDir: fxEnv.dataDir,
      socketPath: fxEnv.sockPath,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      startImAdapters: false,
      logger: () => {},
    });
    expect(listSpy).toHaveBeenCalledWith("/custom/env/repo");
    await run2.stop();

    // 3. createDaemonRuntime does NOT default repoRoot
    listSpy.mockClear();
    const logs: string[] = [];
    const mockFeishu = createMockFeishuFetch();
    const runtime = await createDaemonRuntime({
      dataDir: fxCreate.dataDir,
      socketPath: fxCreate.sockPath,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      startImAdapters: false,
      logger: (msg) => logs.push(msg),
      feishu: {
        appId: "cli_log",
        appSecret: "sec_log",
        connectionMode: "webhook",
        verificationToken: "vtok",
        defaultReceiveId: "oc_log",
        fetchImpl: mockFeishu.fetchImpl,
      },
    });
    expect(listSpy).not.toHaveBeenCalled();

    // Bug 2: inbound Feishu log must NOT contain duplicate [pa-daemon] prefix
    await runtime.feishu?.handleWebhookEvent({
      schema: "2.0",
      header: {
        event_id: "ev_bug2_1",
        event_type: "im.message.receive_v1",
        token: "vtok",
      },
      event: {
        sender: { sender_id: { open_id: "ou_test" } },
        message: {
          message_id: "om_bug2_1",
          chat_id: "oc_log",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "/tasks" }),
        },
      },
    });
    const inboundLog = logs.find((l) => l.includes("inbound channel=feishu"));
    expect(inboundLog).toBe("inbound channel=feishu len=6");
    expect(inboundLog).not.toContain("[pa-daemon]");

    await runtime.stop();
  });

  it("Bug 7: hasMessage returns false for closed waves that never posted a live progress card", () => {
    const tracker = new TaskProgressTracker({
      throttleMs: 0,
      sendCard: async () => "om_never_called",
      updateCard: async () => {},
    });

    tracker.registerWave("wave-no-card", {
      goal: "无进度卡的波次",
      taskIds: ["nc-1", "nc-2"],
      wakeMode: "each",
    });

    tracker.onExit(
      makeExitEvent("nc-1", "wave-no-card", { receipt: makeReceipt("nc-1", "headless") }),
    );
    tracker.onWaveSettled({
      type: "wave_settled",
      waveId: "wave-no-card",
      wakeMode: "each",
      status: "completed",
      taskIds: ["nc-1", "nc-2"],
      completedCount: 2,
      failedCount: 0,
      cancelledCount: 0,
      interruptedCount: 0,
      durationMs: 100,
      timestamp: new Date().toISOString(),
    });

    expect(tracker.hasMessage("nc-1")).toBe(false);
    expect(tracker.hasMessage("nc-2")).toBe(false);
    tracker.close();
  });

  it("Bug 5: createCliRuntime handles wave_settled + ackTaskSettled + rework once (bypassing coalescer)", async () => {
    const fx = createTempFixture("pa-bug5-cli-");
    tempDirs.push(fx.tmpDir);
    sockPaths.push(fx.sockPath);

    const cliOutputs: string[] = [];
    const cli = await createCliRuntime({
      dataDir: fx.dataDir,
      socketPath: fx.sockPath,
      routerBackend: createStubBackend("cli batch ok"),
      enableDreamScheduler: false,
      enableCronScheduler: false,
      workerCompletionCoalesceMs: 20,
      color: false,
      output: (text) => cliOutputs.push(text),
    });

    const completionCalls: Array<{
      updates: WorkerCompletionUpdate[];
      options?: {
        consumedTaskIds?: string[];
        waveMeta?: { waveId: string; goal?: string; status?: string };
      };
    }> = [];
    vi.spyOn(cli.router, "handleWorkerCompletion").mockImplementation(
      async (updates: WorkerCompletionUpdate[], options?: unknown) => {
        completionCalls.push({
          updates,
          options: options as {
            consumedTaskIds?: string[];
            waveMeta?: { waveId: string; goal?: string; status?: string };
          },
        });
        return makeTurnResult("CLI 批次完成", [
          {
            id: crypto.randomUUID(),
            kind: "dialogue",
            title: "CLI 批次完成",
            body: `共 ${updates.length} 项完成`,
            provenance: [],
            createdAt: new Date().toISOString(),
          },
        ]);
      },
    );

    const ackSpy = vi.spyOn(cli.supervisor, "ackTaskSettled");
    vi.spyOn(cli.router, "verifyReceiptWithRework").mockImplementation(async (receipt) => {
      if (receipt.taskId === "cw-orig") {
        await cli.supervisor.dispatch({
          taskId: "cw-retry",
          workerKind: "headless",
          goal: "Retry task",
          instructions: "retry",
          waveId: "wave-cli-all-1",
          wakeMode: "all",
          waveIndex: 0,
          waveTotal: 2,
        });
        return {
          needsRework: true,
          reworkAttempt: 1,
          reworkMessageSent: false,
          reworkTaskId: "cw-retry",
          cards: [],
        };
      }
      return {
        needsRework: false,
        reworkAttempt: 0,
        reworkMessageSent: false,
        cards: [],
      };
    });

    cli.supervisor.registerRunner("headless", {
      async execute(spec) {
        if (spec.taskId === "cw-orig") {
          return makeReceipt("cw-orig", "headless", {
            status: "completed",
            verification: { passed: false, evidence: "missing artifact" },
          });
        }
        await new Promise((r) => setTimeout(r, spec.taskId === "cw-retry" ? 45 : 30));
        return makeReceipt(spec.taskId, "headless", { summary: `cli done ${spec.taskId}` });
      },
    });

    await cli.supervisor.dispatchBatch({
      waveId: "wave-cli-all-1",
      goal: "CLI 波次聚合测试",
      wakeMode: "all",
      tasks: [
        { taskId: "cw-orig", workerKind: "headless", goal: "Task 0", instructions: "run 0" },
        { taskId: "cw-peer", workerKind: "headless", goal: "Task 1", instructions: "run 1" },
      ],
    });

    await waitForCondition(
      () => completionCalls.length >= 1,
      "CLI handleWorkerCompletion called on wave_settled",
    );
    // Wait longer than coalescer window (20ms) + default 350ms safety margin
    await new Promise((r) => setTimeout(r, 420));

    expect(ackSpy).toHaveBeenCalledWith("cw-orig", { replacedByTaskId: "cw-retry" });
    expect(ackSpy).toHaveBeenCalledWith("cw-retry");
    expect(ackSpy).toHaveBeenCalledWith("cw-peer");
    expect(completionCalls).toHaveLength(1);
    const call = completionCalls[0];
    expect(call?.updates.map((u) => u.taskId)).toEqual(["cw-retry", "cw-peer"]);
    expect(call?.options).toMatchObject({
      waveMeta: { waveId: "wave-cli-all-1", goal: "CLI 波次聚合测试", status: "completed" },
      consumedTaskIds: expect.arrayContaining(["cw-orig", "cw-retry", "cw-peer"]),
    });
    expect(cliOutputs.some((text) => text.includes("CLI 批次完成"))).toBe(true);

    await cli.close();
  });

  it("Bug 6 & Bug 9: guards settled wave target backfill and strips duplicate [pa-daemon] log prefixes", async () => {
    const fx = createTempFixture("pa-bug6-9-");
    tempDirs.push(fx.tmpDir);
    sockPaths.push(fx.sockPath);

    const logs: string[] = [];
    vi.spyOn(TaskSupervisor.prototype, "listWorktrees").mockRejectedValueOnce(
      new Error("inspect boom"),
    );

    const runtime = await createDaemonRuntime({
      dataDir: fx.dataDir,
      socketPath: fx.sockPath,
      repoRoot: fx.tmpDir,
      routerBackend: createStubBackend("ok"),
      enableDreamScheduler: false,
      enableCronScheduler: false,
      startImAdapters: false,
      logger: (msg) => logs.push(msg),
    });

    // Bug 9: worktree inspection warning must not duplicate [pa-daemon] prefix
    expect(logs.some((l) => l.includes("warning: failed to inspect worktrees"))).toBe(true);

    // Bug 9: handleWorkerCompletion & verifyReceiptWithRework errors must not duplicate [pa-daemon]
    runtime.supervisor.registerRunner("headless", {
      async execute(spec) {
        return makeReceipt(spec.taskId, "headless", { summary: `fast ${spec.taskId}` });
      },
    });
    // supervisor.dispatchBatch bypasses onTaskDispatched/onWaveDispatched, so exit & wave_settled resolve to "default".
    const bug6Router = runtime.routerPool.getOrCreate("feishu:oc_bug6:main").router;
    vi.spyOn(runtime.router, "verifyReceiptWithRework").mockRejectedValueOnce(
      new Error("verify boom"),
    );
    vi.spyOn(runtime.router, "handleWorkerCompletion").mockRejectedValueOnce(
      new Error("completion boom"),
    );

    const staleReplyCalls: LayeredCard[] = [];
    const staleReply = async (card: LayeredCard) => {
      staleReplyCalls.push(card);
    };

    vi.spyOn(bug6Router, "handleMessage").mockImplementationOnce(async () => {
      await runtime.supervisor.dispatchBatch({
        waveId: "wave-fast-bug6",
        goal: "快完成波次",
        wakeMode: "all",
        tasks: [{ taskId: "bf-1", workerKind: "headless", goal: "g", instructions: "i" }],
      });
      await waitForCondition(
        () => runtime.supervisor.getWave("wave-fast-bug6")?.status === "completed",
        "fast wave settled before handleMessage returns",
      );
      await new Promise((r) => setTimeout(r, 40));
      return {
        ...makeTurnResult("dispatched"),
        dispatchedTaskIds: ["bf-1"],
      };
    });

    await runtime.handleInboundMessage(
      {
        id: "m-bug6",
        channel: "feishu",
        senderId: "u-bug6",
        text: "run fast wave",
        receivedAt: new Date().toISOString(),
      },
      staleReply,
      { feishuReceiveId: "oc_bug6" },
    );

    await waitForCondition(
      () => logs.some((l) => l.includes("verifyReceiptWithRework error: verify boom")),
      "verifyReceiptWithRework error logged",
    );
    await waitForCondition(
      () => logs.some((l) => l.includes("handleWorkerCompletion error: completion boom")),
      "handleWorkerCompletion error logged",
    );

    // Every emitted log line through logger must NOT contain [pa-daemon]
    for (const line of logs) {
      expect(line).not.toContain("[pa-daemon]");
    }

    // Bug 6: verify the daemon modules guard waveReplyTargets/waveFeishuTargets writes with !settledWaveIds.has
    const srcDir = path.resolve(__dirname, "..");
    const daemonSource = fs
      .readdirSync(srcDir)
      .filter((name) => /^daemon.*(?<!\.test)\.ts$/.test(name))
      .map((name) => fs.readFileSync(path.join(srcDir, name), "utf8"))
      .join("\n");
    const backfillGuards = daemonSource.match(/!settledWaveIds\.has\(/g) ?? [];
    expect(backfillGuards).toHaveLength(3); // onWaveDispatched + onTaskDispatched + handleInboundMessage backfill

    // Bug 9: ensure no log(...) call embeds [pa-daemon] prefix (console.log keeps it)
    expect(daemonSource).not.toMatch(/(?<![\w.])log\(\s*`\[pa-daemon\]/);

    await runtime.stop();
  });
});
