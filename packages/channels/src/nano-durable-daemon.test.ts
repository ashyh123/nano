import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type BlockEvent,
  DEFAULT_RESTART_LIMIT,
  type LayeredCard,
  type WorkerTaskSpec,
} from "@pa/protocol";
import { DurableTaskStore, type TaskRecord } from "@pa/supervisor";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeishuTargetContext } from "./daemon-config.js";
import type { DaemonContext, ReplyTarget } from "./daemon-context.js";
import { handleDaemonSupervisorEvent } from "./daemon-events.js";
import {
  buildRestartLimitCard,
  feishuTargetToReplyBinding,
  handleRecoveredResume,
  hydrateReplyBindings,
  persistTaskReplyBinding,
  replyBindingToFeishuTarget,
} from "./durable-recovery.js";

const tempDirs: string[] = [];

function makeTempStore(): { store: DurableTaskStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-nano-durable-daemon-"));
  tempDirs.push(dir);
  const store = new DurableTaskStore(path.join(dir, "supervisor.db"));
  return { store, dir };
}

function makeSpec(taskId: string, overrides: Partial<WorkerTaskSpec> = {}): WorkerTaskSpec {
  return {
    taskId,
    workerKind: "pi",
    goal: "Fix durable recovery bug",
    instructions: "Resume carefully from checkpoint",
    metadata: { idempotencyKey: `idem-${taskId}` },
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("durable-recovery helpers", () => {
  it("builds restart_limit circuit-breaker card with exact title, interrupted notice, and 3 actions", () => {
    const task: TaskRecord = {
      taskId: "pi-crash-1",
      workerKind: "pi",
      goal: "Deploy database migration",
      status: "blocked",
      blockKind: "restart_limit",
      blockReason: `连续崩溃达到上限 (${DEFAULT_RESTART_LIMIT}/${DEFAULT_RESTART_LIMIT})，已自动熔断等待处理`,
      consecutiveCrashes: DEFAULT_RESTART_LIMIT,
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:05:00.000Z",
    };

    const card = buildRestartLimitCard(task, [
      {
        taskId: "pi-crash-1",
        stepKey: "tool:bash:migrate",
        status: "interrupted",
        replayPolicy: "handoff_to_llm",
        errorJson: JSON.stringify("process killed"),
        updatedAt: "2026-12-28T00:05:00.000Z",
      },
      {
        taskId: "pi-crash-1",
        stepKey: "tool:read:schema",
        status: "completed",
        replayPolicy: "safe",
        updatedAt: "2026-12-28T00:04:00.000Z",
      },
    ]);

    expect(card.kind).toBe("task");
    expect(card.taskId).toBe("pi-crash-1");
    expect(card.status).toBe("blocked");
    expect(card.title).toBe(
      `⚠️ 任务连续崩溃已熔断 (${DEFAULT_RESTART_LIMIT}/${DEFAULT_RESTART_LIMIT})`,
    );
    expect(card.body).toContain("pi-crash-1");
    expect(card.body).toContain("Deploy database migration");
    expect(card.body).toContain("连续崩溃达到上限");
    expect(card.body).toContain("tool:bash:migrate");
    expect(card.body).toContain("handoff_to_llm");
    expect(card.body).not.toContain("tool:read:schema");

    expect(card.actions).toHaveLength(3);
    expect(card.actions).toEqual([
      { id: "inspect", label: "查看日志", command: "/inspect pi-crash-1" },
      { id: "reset", label: "重置重试", command: "/resume pi-crash-1 reset" },
      { id: "deny", label: "放弃", command: "/deny pi-crash-1" },
    ]);
  });

  it("round-trips Feishu target bindings and hydrates Maps from durableStore and replyBindingJson", () => {
    const { store } = makeTempStore();
    try {
      const now = "2026-12-28T00:00:00.000Z";
      const target: FeishuTargetContext = {
        receiveId: "oc_chat_123",
        threadId: "omt_thread_9",
        replyToMessageId: "om_msg_77",
      };

      const binding = feishuTargetToReplyBinding(target, "feishu:oc_chat_123:thread:omt_thread_9");
      expect(binding).toEqual({
        channel: "feishu",
        chatId: "oc_chat_123",
        threadId: "omt_thread_9",
        replyToMessageId: "om_msg_77",
        sessionKey: "feishu:oc_chat_123:thread:omt_thread_9",
      });
      expect(replyBindingToFeishuTarget(binding)).toEqual(target);

      store.upsertTask({
        taskId: "t-store",
        workerKind: "pi",
        goal: "Task persisted via store",
        status: "blocked",
        createdAt: now,
        updatedAt: now,
      });
      persistTaskReplyBinding(
        { durableStore: store },
        "t-store",
        target,
        "feishu:oc_chat_123:thread:omt_thread_9",
      );

      const jsonOnlyBinding = feishuTargetToReplyBinding(
        { receiveId: "oc_chat_456", replyToMessageId: "om_msg_88" },
        "feishu:oc_chat_456",
      );

      const taskFeishuTargets = new Map<string, FeishuTargetContext>();
      const taskSessionKeys = new Map<string, string>();
      const taskReplyTargets = new Map<string, ReplyTarget>();
      const makeFeishuReplyTarget = vi.fn(
        (t: FeishuTargetContext): ReplyTarget =>
          async () => {
            void t;
          },
      );

      const count = hydrateReplyBindings({
        tasks: [
          { taskId: "t-store" },
          { taskId: "t-json", replyBindingJson: JSON.stringify(jsonOnlyBinding) },
          { taskId: "t-none" },
        ],
        durableStore: store,
        taskFeishuTargets,
        taskSessionKeys,
        taskReplyTargets,
        makeFeishuReplyTarget,
      });

      expect(count).toBe(2);
      expect(taskFeishuTargets.get("t-store")).toEqual(target);
      expect(taskSessionKeys.get("t-store")).toBe("feishu:oc_chat_123:thread:omt_thread_9");
      expect(taskReplyTargets.has("t-store")).toBe(true);

      expect(taskFeishuTargets.get("t-json")).toEqual({
        receiveId: "oc_chat_456",
        replyToMessageId: "om_msg_88",
      });
      expect(taskSessionKeys.get("t-json")).toBe("feishu:oc_chat_456");
      expect(taskReplyTargets.has("t-json")).toBe(true);
      expect(taskFeishuTargets.has("t-none")).toBe(false);
    } finally {
      store.close();
    }
  });

  it("handles Case A (restart_limit reset -> resetRestartLimit + redispatch with fresh idempotencyKey)", async () => {
    const { store } = makeTempStore();
    try {
      const now = "2026-12-28T00:00:00.000Z";
      const spec = makeSpec("t-rl-1");
      store.upsertTask({
        taskId: "t-rl-1",
        idempotencyKey: "idem-t-rl-1",
        workerKind: "pi",
        goal: spec.goal,
        status: "running",
        specJson: JSON.stringify(spec),
        sessionFile: "/tmp/pi-session-1.jsonl",
        createdAt: now,
        updatedAt: now,
      });
      for (let i = 0; i < DEFAULT_RESTART_LIMIT; i += 1) {
        store.recordTaskCrash("t-rl-1");
      }
      let releaseStep!: () => void;
      const pendingStep = store.memoStep(
        "t-rl-1",
        "tool:edit:db",
        "handoff_to_llm",
        () =>
          new Promise<string>((resolve) => {
            releaseStep = () => resolve("late");
          }),
      );
      store.markRunningUnsafeStepsInterrupted("t-rl-1");

      const feishuTarget: FeishuTargetContext = { receiveId: "oc_rl", threadId: "omt_rl" };
      persistTaskReplyBinding({ durableStore: store }, "t-rl-1", feishuTarget, "feishu:oc_rl");

      const taskFeishuTargets = new Map<string, FeishuTargetContext>([["t-rl-1", feishuTarget]]);
      const taskSessionKeys = new Map<string, string>([["t-rl-1", "feishu:oc_rl"]]);
      const dispatched: Array<{ spec: WorkerTaskSpec; idempotencyKey?: string }> = [];
      const resetSpy = vi.spyOn(store, "resetRestartLimit");

      const record: TaskRecord = {
        taskId: "t-rl-1",
        idempotencyKey: "idem-t-rl-1",
        workerKind: "pi",
        goal: spec.goal,
        status: "blocked",
        blockKind: "restart_limit",
        sessionFile: "/tmp/pi-session-1.jsonl",
        consecutiveCrashes: DEFAULT_RESTART_LIMIT,
        createdAt: now,
        updatedAt: now,
      };

      const res = await handleRecoveredResume(
        {
          durableStore: store,
          dispatch: async (nextSpec, opts) => {
            dispatched.push({ spec: nextSpec, idempotencyKey: opts?.idempotencyKey });
            store.upsertTask({
              taskId: nextSpec.taskId,
              idempotencyKey: opts?.idempotencyKey,
              workerKind: nextSpec.workerKind,
              goal: nextSpec.goal,
              status: "queued",
              createdAt: now,
              updatedAt: now,
            });
            return {
              taskId: nextSpec.taskId,
              idempotencyKey: opts?.idempotencyKey,
              workerKind: nextSpec.workerKind,
              goal: nextSpec.goal,
              status: "queued",
              createdAt: now,
              updatedAt: now,
            };
          },
          taskFeishuTargets,
          taskSessionKeys,
          now: () => 1700000000000,
        },
        record,
        { answer: "reset" },
      );

      releaseStep();
      await pendingStep.catch(() => {});

      expect(resetSpy).toHaveBeenCalledWith("t-rl-1");
      expect(store.getTask("t-rl-1")?.consecutiveCrashes).toBe(0);
      expect(store.listPendingSignals("t-rl-1")).toHaveLength(1);
      expect(store.listPendingSignals("t-rl-1")[0]?.signalName).toBe("restart_limit");

      expect(res.action).toBe("redispatched_reset");
      expect(dispatched).toHaveLength(1);
      const sent = dispatched[0];
      expect(sent?.spec.taskId).toBe("t-rl-1-reset-1700000000000");
      expect(sent?.idempotencyKey).toBe("idem-t-rl-1:reset:1700000000000");
      expect(sent?.spec.metadata?.resumeSessionFile).toBe("/tmp/pi-session-1.jsonl");
      expect(sent?.spec.metadata?.interruptedToolNotice).toContain("tool:edit:db");
      expect(sent?.spec.metadata?.interruptedToolNotice).toContain("handoff_to_llm");
      expect(sent?.spec.metadata?.idempotencyKey).toBe("idem-t-rl-1:reset:1700000000000");
      expect(taskFeishuTargets.get("t-rl-1-reset-1700000000000")).toEqual(feishuTarget);
      expect(store.getTaskReplyBinding("t-rl-1-reset-1700000000000")).toEqual({
        channel: "feishu",
        chatId: "oc_rl",
        threadId: "omt_rl",
        sessionKey: "feishu:oc_rl",
      });
    } finally {
      store.close();
    }
  });

  it("handles Case A (restart_limit deny -> records signal and cancels without resetting)", async () => {
    const { store } = makeTempStore();
    try {
      const now = "2026-12-28T00:00:00.000Z";
      store.upsertTask({
        taskId: "t-rl-deny",
        workerKind: "pi",
        goal: "Abort me",
        status: "blocked",
        blockKind: "restart_limit",
        consecutiveCrashes: DEFAULT_RESTART_LIMIT,
        createdAt: now,
        updatedAt: now,
      });
      const resetSpy = vi.spyOn(store, "resetRestartLimit");
      const dispatchSpy = vi.fn();

      await expect(
        handleRecoveredResume(
          {
            durableStore: store,
            dispatch: dispatchSpy,
            taskFeishuTargets: new Map(),
            taskSessionKeys: new Map(),
          },
          {
            taskId: "t-rl-deny",
            workerKind: "pi",
            goal: "Abort me",
            status: "blocked",
            blockKind: "restart_limit",
            createdAt: now,
            updatedAt: now,
          },
          { approved: false },
        ),
      ).rejects.toThrow(/cancelled/i);

      expect(resetSpy).not.toHaveBeenCalled();
      expect(dispatchSpy).not.toHaveBeenCalled();
      expect(store.listPendingSignals("t-rl-deny")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("handles Case B (specJson + sessionFile -> redispatch with resumeSessionFile and signal summary)", async () => {
    const { store } = makeTempStore();
    try {
      const now = "2026-12-28T00:00:00.000Z";
      const spec = makeSpec("t-dur-1");
      store.upsertTask({
        taskId: "t-dur-1",
        idempotencyKey: "idem-dur-1",
        workerKind: "pi",
        goal: spec.goal,
        status: "blocked",
        blockKind: "need_input",
        specJson: JSON.stringify(spec),
        sessionFile: "/tmp/pi-dur-1.jsonl",
        createdAt: now,
        updatedAt: now,
      });

      const dispatched: Array<{ spec: WorkerTaskSpec; idempotencyKey?: string }> = [];
      const res = await handleRecoveredResume(
        {
          durableStore: store,
          dispatch: async (nextSpec, opts) => {
            dispatched.push({ spec: nextSpec, idempotencyKey: opts?.idempotencyKey });
            return {
              taskId: nextSpec.taskId,
              idempotencyKey: opts?.idempotencyKey,
              workerKind: nextSpec.workerKind,
              goal: nextSpec.goal,
              status: "queued",
              createdAt: now,
              updatedAt: now,
            };
          },
          taskFeishuTargets: new Map(),
          taskSessionKeys: new Map(),
          now: () => 1700000000123,
        },
        {
          taskId: "t-dur-1",
          idempotencyKey: "idem-dur-1",
          workerKind: "pi",
          goal: spec.goal,
          status: "blocked",
          blockKind: "need_input",
          sessionFile: "/tmp/pi-dur-1.jsonl",
          createdAt: now,
          updatedAt: now,
        },
        { answer: "Use PostgreSQL 16" },
      );

      expect(res.action).toBe("redispatched_resume");
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.idempotencyKey).toBe("idem-dur-1:resume:1700000000123");
      expect(dispatched[0]?.spec.metadata?.resumeSessionFile).toBe("/tmp/pi-dur-1.jsonl");
      expect(dispatched[0]?.spec.instructions).toContain("Use PostgreSQL 16");
      expect(store.listPendingSignals("t-dur-1")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("handles Case C (legacy task missing sessionFile -> throws pre-restart worker handle expired)", async () => {
    const { store } = makeTempStore();
    try {
      const now = "2026-12-28T00:00:00.000Z";
      store.upsertTask({
        taskId: "t-legacy-1",
        workerKind: "sedna",
        goal: "Legacy task",
        status: "blocked",
        blockKind: "approval_required",
        createdAt: now,
        updatedAt: now,
      });

      await expect(
        handleRecoveredResume(
          {
            durableStore: store,
            dispatch: vi.fn(),
            taskFeishuTargets: new Map(),
            taskSessionKeys: new Map(),
          },
          {
            taskId: "t-legacy-1",
            workerKind: "sedna",
            goal: "Legacy task",
            status: "blocked",
            blockKind: "approval_required",
            createdAt: now,
            updatedAt: now,
          },
          { approved: true },
        ),
      ).rejects.toThrow(/pre-restart worker handle expired/);

      expect(store.listPendingSignals("t-legacy-1")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("routes live restart_limit block event card to hydrated Feishu target", async () => {
    const { store } = makeTempStore();
    try {
      const now = "2026-12-28T00:00:00.000Z";
      const sentCards: LayeredCard[] = [];
      const feishuSent: Array<{ card: LayeredCard; receiveId: string; opts: unknown }> = [];
      const target: FeishuTargetContext = { receiveId: "oc_live_1", threadId: "omt_live_1" };

      const event: BlockEvent = {
        type: "block",
        taskId: "pi-live-rl",
        workerKind: "pi",
        blockKind: "restart_limit",
        reason: "连续崩溃达到上限 (5/5)，已自动熔断等待处理",
        resumeHint: "Inspect logs and reset",
        timestamp: now,
      };

      const ctx = {
        activeNeedInputTaskIds: new Map(),
        broadcastCard: vi.fn(async () => {}),
        broadcastToIm: vi.fn(async () => {}),
        canRunWorkerCompletionCallback: () => false,
        deliverWorkerCompletionBatch: vi.fn(async () => {}),
        dispatchedSpecs: new Map(),
        enqueueExitCompletion: vi.fn(),
        enrichHerdrEvent: (e: unknown) => e,
        feishu: {
          sendCardWithId: vi.fn(async (card: LayeredCard, receiveId: string, opts: unknown) => {
            feishuSent.push({ card, receiveId, opts });
            return "om_sent_1";
          }),
        },
        getRouterForTask: vi.fn(),
        log: vi.fn(),
        markWaveSettled: vi.fn(),
        memory: {} as DaemonContext["memory"],
        notifyAllRoutersDreamCompleted: vi.fn(),
        options: {
          onCard: (card: LayeredCard) => {
            sentCards.push(card);
          },
        },
        progressTracker: null,
        recordWaveTaskHistory: vi.fn(),
        router: { socketEventToCards: vi.fn(() => []) } as unknown as DaemonContext["router"],
        settledWaveIds: new Set(),
        shouldSuppressExitCardOnIm: () => false,
        storeWaveUpdate: vi.fn(),
        supervisor: {
          durableStore: store,
          getTask: () => ({
            taskId: "pi-live-rl",
            workerKind: "pi",
            goal: "Run nightly build",
            status: "blocked",
            blockKind: "restart_limit",
            blockReason: event.reason,
            consecutiveCrashes: 5,
            createdAt: now,
            updatedAt: now,
          }),
        } as unknown as DaemonContext["supervisor"],
        taskEpochs: new Map(),
        taskFeishuTargets: new Map([["pi-live-rl", target]]),
        taskReplyTargets: new Map(),
        taskSessionKeys: new Map(),
        waveEpochs: new Map(),
        waveFeishuTargets: new Map(),
        waveReplyTargets: new Map(),
        waveSessionKeys: new Map(),
        waveTaskIdHistory: new Map(),
        waveUpdates: new Map(),
        withBatchHint: (c: LayeredCard) => c,
      } as unknown as DaemonContext;

      handleDaemonSupervisorEvent(ctx, event);
      await Promise.resolve();

      expect(sentCards).toHaveLength(1);
      expect(sentCards[0]?.title).toBe("⚠️ 任务连续崩溃已熔断 (5/5)");
      expect(sentCards[0]?.actions).toHaveLength(3);
      expect(feishuSent).toHaveLength(1);
      expect(feishuSent[0]?.receiveId).toBe("oc_live_1");
      expect(feishuSent[0]?.opts).toEqual(target);
      expect(ctx.broadcastToIm).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });
});
