import { describe, expect, it } from "vitest";
import {
  BatchDispatchSpecSchema,
  BlockEventSchema,
  CompletionReportSchema,
  DurableTaskRecordSchema,
  DurableWaveRecordSchema,
  ExitEventSchema,
  L2RollingRecapSchema,
  LayeredCardSchema,
  MemoryWriteBudgetConfigSchema,
  ProgressEventSchema,
  ProgressKindSchema,
  ReceiptWorktreeSummarySchema,
  RouteOutcomeSchema,
  RouteTypeSchema,
  RoutingRecordSchema,
  SocketEventSchema,
  StateEventSchema,
  WaveSettledEventSchema,
  WaveStatusSchema,
  WaveWakeModeSchema,
  WorkerDoneReceiptSchema,
  WorkerKindSchema,
  WorkerTaskSpecSchema,
  WorktreeMergeResultSchema,
  WorktreeMergeStatusSchema,
  WorktreeMergeStrategySchema,
  WorktreeStateSchema,
  WorktreeSummarySchema,
} from "./index.js";

describe("@pa/protocol", () => {
  it("validates a LayeredCard with memory provenance", () => {
    const card = LayeredCardSchema.parse({
      id: "card-1",
      kind: "memory",
      title: "Preference Recall",
      body: "Using pnpm workspace.",
      provenance: [
        {
          layer: "L1_SLOT",
          refId: "pkg_manager",
          label: "L1 Slot: pkg_manager",
          timestamp: "2026-12-17T10:00:00.000Z",
        },
      ],
      createdAt: "2026-12-17T10:00:00.000Z",
    });

    expect(card.kind).toBe("memory");
    expect(card.provenance).toHaveLength(1);
  });

  it("validates discriminated SocketEvent union", () => {
    const blockEvent = SocketEventSchema.parse({
      type: "block",
      taskId: "task-1",
      workerKind: "sedna",
      blockKind: "sedna_handoff",
      reason: "2FA required on target site",
      spaceId: "space-42",
      resumeHint: "Complete 2FA in Sedna, click Resume Agent, then run /resume task-1",
      timestamp: "2026-12-17T10:00:00.000Z",
    });

    expect(blockEvent.type).toBe("block");
    if (blockEvent.type === "block") {
      expect(blockEvent.blockKind).toBe("sedna_handoff");
    }
  });

  it("validates WorkerTaskSpec, WorkerDoneReceipt, and L2RollingRecap", () => {
    const spec = WorkerTaskSpecSchema.parse({
      taskId: "task-2",
      workerKind: "pi",
      goal: "Add unit test",
      instructions: "Write a test in src/foo.test.ts",
    });
    expect(spec.workerKind).toBe("pi");

    const receipt = WorkerDoneReceiptSchema.parse({
      taskId: "task-2",
      workerKind: "pi",
      status: "completed",
      summary: "Added unit test and verified green",
      verification: { passed: true, evidence: "vitest passed 1/1" },
    });
    expect(receipt.artifacts).toEqual([]);
    expect(receipt.nextActions).toEqual([]);

    const recap = L2RollingRecapSchema.parse({
      goal: "Ship Phase 0",
      decisions: ["Use pnpm workspace"],
      state: "Protocol tested",
      artifacts: ["packages/protocol"],
      risks: [],
      next: ["Build memory"],
      ledgerSessionId: "sess-1",
      createdAt: "2026-12-17T10:00:00.000Z",
    });
    expect(recap.ledgerSessionId).toBe("sess-1");
  });

  it("validates optional structured CompletionReport fields on WorkerDoneReceipt", () => {
    expect(CompletionReportSchema.parse({})).toEqual({});
    expect(
      CompletionReportSchema.parse({ metricName: "本周提交数", baseline: "上周", change: "+12%" }),
    ).toEqual({ metricName: "本周提交数", baseline: "上周", change: "+12%" });

    const receipt = WorkerDoneReceiptSchema.parse({
      taskId: "task-3",
      workerKind: "pi",
      status: "completed",
      summary: "done",
      verification: { passed: true, evidence: "ok" },
      report: { metricName: "提交数", baseline: "上周", change: "+3" },
    });
    expect(receipt.report?.metricName).toBe("提交数");

    const withoutReport = WorkerDoneReceiptSchema.parse({
      taskId: "task-4",
      workerKind: "headless",
      status: "completed",
      summary: "done",
      verification: { passed: true, evidence: "ok" },
    });
    expect(withoutReport.report).toBeUndefined();
  });

  it("rejects malformed WorkerDoneReceipt", () => {
    expect(() =>
      WorkerDoneReceiptSchema.parse({
        taskId: "task-bad",
        workerKind: "sedna",
        status: "completed",
        summary: "",
        verification: { passed: true, evidence: "ok" },
      }),
    ).toThrow();
  });

  it("includes dreaming in WorkerKindSchema", () => {
    expect(WorkerKindSchema.parse("dreaming")).toBe("dreaming");
    const spec = WorkerTaskSpecSchema.parse({
      taskId: "dream-1",
      workerKind: "dreaming",
      goal: "Consolidate nightly memory",
      instructions: "Run DreamConsolidator",
    });
    expect(spec.workerKind).toBe("dreaming");
  });

  it("provides exact defaults for MemoryWriteBudgetConfigSchema", () => {
    expect(MemoryWriteBudgetConfigSchema.parse({})).toEqual({
      slotKeyMaxBytes: 128,
      slotValueMaxBytes: 512,
      maxSlots: 128,
      maxTotalSlotsBytes: 32_768,
      narrativeMaxBytes: 1024,
      maxNarrativeTags: 8,
      narrativeTagMaxBytes: 64,
      maxNarratives: 500,
      maxOnlineWritesPerTurn: 6,
    });
  });

  it("validates RouteTypeSchema, RouteOutcomeSchema, and RoutingRecordSchema with 240B UTF-8 limit", () => {
    expect(RouteTypeSchema.options).toEqual([
      "fast_triage",
      "worker_dispatch",
      "memory_recall",
      "blocked_resume",
    ]);
    expect(RouteOutcomeSchema.options).toEqual([
      "pending",
      "completed",
      "failed",
      "reworked",
      "blocked",
    ]);

    const record = RoutingRecordSchema.parse({
      id: "rt-1",
      sessionId: "sess-1",
      channel: "telegram",
      promptSummary: "你".repeat(80), // exactly 240 UTF-8 bytes
      routeType: "worker_dispatch",
      workerKind: "dreaming",
      taskId: "task-dream",
      reason: "Nightly consolidation trigger",
      outcome: "pending",
      createdAt: "2026-12-19T12:00:00.000Z",
    });
    expect(record.reworkCount).toBe(0);
    expect(record.workerKind).toBe("dreaming");

    expect(() =>
      RoutingRecordSchema.parse({
        id: "rt-over",
        sessionId: "sess-1",
        channel: "telegram",
        promptSummary: "你".repeat(81), // 243 UTF-8 bytes
        routeType: "fast_triage",
        reason: "Too long",
        outcome: "pending",
        createdAt: "2026-12-19T12:00:00.000Z",
      }),
    ).toThrow(/240 UTF-8 bytes/);
  });

  it("validates ProgressKindSchema, ProgressEventSchema, and SocketEventSchema progress events", () => {
    expect(ProgressKindSchema.options).toEqual(["thinking", "tool", "output", "status"]);

    const progress = ProgressEventSchema.parse({
      type: "progress",
      taskId: "task-stream-1",
      workerKind: "pi",
      kind: "thinking",
      text: "Inspecting repository layout",
      timestamp: "2026-12-19T14:00:00.000Z",
    });
    expect(progress.kind).toBe("thinking");

    const socketEvent = SocketEventSchema.parse(progress);
    expect(socketEvent.type).toBe("progress");
    if (socketEvent.type === "progress") {
      expect(socketEvent.taskId).toBe("task-stream-1");
      expect(socketEvent.workerKind).toBe("pi");
      expect(socketEvent.text).toBe("Inspecting repository layout");
    }

    expect(() =>
      ProgressEventSchema.parse({
        ...progress,
        kind: "debug",
      }),
    ).toThrow();
    expect(() =>
      ProgressEventSchema.parse({
        ...progress,
        text: "",
      }),
    ).toThrow();
  });

  it("validates worktree enums, merge result defaults, and summary schemas", () => {
    expect(WorktreeStateSchema.options).toEqual([
      "active",
      "pending_merge",
      "merged",
      "conflict",
      "discarded",
      "cleaned",
    ]);
    expect(WorktreeMergeStrategySchema.options).toEqual(["squash", "ff-only", "merge"]);
    expect(WorktreeMergeStatusSchema.options).toEqual([
      "merged",
      "no_changes",
      "conflict",
      "dirty_main_repo",
      "missing_worktree",
      "error",
    ]);

    expect(() => WorktreeStateSchema.parse("orphan")).toThrow();
    expect(() => WorktreeMergeStrategySchema.parse("rebase")).toThrow();
    expect(() => WorktreeMergeStatusSchema.parse("unknown")).toThrow();

    const minimalResult = WorktreeMergeResultSchema.parse({
      taskId: "task-wt-1",
      ok: true,
      status: "no_changes",
      message: "Nothing to merge",
    });
    expect(minimalResult.conflictedFiles).toEqual([]);
    expect(minimalResult.cleaned).toBe(false);

    const fullResult = WorktreeMergeResultSchema.parse({
      taskId: "task-wt-2",
      ok: false,
      status: "conflict",
      strategy: "squash",
      repoRoot: "/repo",
      worktreePath: "/repo/.worktrees/wt-2",
      branch: "pa/wt-2",
      targetBranch: "main",
      commitSha: "abc123",
      autoCommitted: true,
      conflictedFiles: ["src/a.ts"],
      cleaned: false,
      message: "Merge conflict",
    });
    expect(fullResult.strategy).toBe("squash");
    expect(fullResult.conflictedFiles).toEqual(["src/a.ts"]);

    const orphanSummary = WorktreeSummarySchema.parse({
      repoRoot: "/repo",
      worktreePath: "/repo/.worktrees/orphan",
      state: "orphan",
      dirty: true,
      aheadCount: 0,
      changedFilesCount: 2,
    });
    expect(orphanSummary.state).toBe("orphan");

    const activeSummary = WorktreeSummarySchema.parse({
      taskId: "task-wt-3",
      repoRoot: "/repo",
      worktreePath: "/repo/.worktrees/wt-3",
      branch: "pa/wt-3",
      state: "pending_merge",
      dirty: false,
      aheadCount: 3,
      changedFilesCount: 5,
      updatedAt: "2026-12-21T04:00:00.000Z",
    });
    expect(activeSummary.aheadCount).toBe(3);

    expect(() =>
      WorktreeSummarySchema.parse({
        ...activeSummary,
        aheadCount: -1,
      }),
    ).toThrow();
    expect(() =>
      WorktreeSummarySchema.parse({
        ...activeSummary,
        changedFilesCount: 1.5,
      }),
    ).toThrow();
    expect(() =>
      WorktreeSummarySchema.parse({
        ...activeSummary,
        state: "invalid",
      }),
    ).toThrow();
  });

  it("validates worktree fields on DurableTaskRecord, WorkerTaskSpec, and WorkerDoneReceipt", () => {
    const task = DurableTaskRecordSchema.parse({
      taskId: "task-wt-record",
      workerKind: "pi",
      goal: "Implement feature",
      status: "completed",
      repoRoot: "/repo",
      worktreePath: "/repo/.worktrees/task-wt-record",
      worktreeBranch: "pa/task-wt-record",
      worktreeBackend: "git",
      worktreeWorkspaceId: "ws-1",
      worktreeState: "merged",
      worktreeBaseRef: "main",
      worktreeMergedCommit: "def456",
      createdAt: "2026-12-21T04:00:00.000Z",
      updatedAt: "2026-12-21T04:05:00.000Z",
    });
    expect(task.worktreeBackend).toBe("git");
    expect(task.worktreeState).toBe("merged");

    const taskWithoutWorktree = DurableTaskRecordSchema.parse({
      taskId: "task-no-wt",
      workerKind: "headless",
      goal: "Run check",
      status: "queued",
      createdAt: "2026-12-21T04:00:00.000Z",
      updatedAt: "2026-12-21T04:00:00.000Z",
    });
    expect(taskWithoutWorktree.worktreeState).toBeUndefined();

    expect(() =>
      DurableTaskRecordSchema.parse({
        ...task,
        worktreeBackend: "tmux",
      }),
    ).toThrow();
    expect(() =>
      DurableTaskRecordSchema.parse({
        ...task,
        worktreeState: "orphan",
      }),
    ).toThrow();

    const spec = WorkerTaskSpecSchema.parse({
      taskId: "task-spec-wt",
      workerKind: "herdr",
      goal: "Refactor module",
      instructions: "Use isolated worktree",
      autoMerge: true,
      mergeStrategy: "ff-only",
    });
    expect(spec.autoMerge).toBe(true);
    expect(spec.mergeStrategy).toBe("ff-only");

    expect(() =>
      WorkerTaskSpecSchema.parse({
        ...spec,
        mergeStrategy: "rebase",
      }),
    ).toThrow();

    const receiptWorktree = ReceiptWorktreeSummarySchema.parse({
      path: "/repo/.worktrees/task-spec-wt",
      branch: "pa/task-spec-wt",
      baseRef: "main",
      headSha: "1234567",
      dirty: false,
      aheadCount: 2,
      state: "pending_merge",
    });
    const receipt = WorkerDoneReceiptSchema.parse({
      taskId: "task-spec-wt",
      workerKind: "herdr",
      status: "completed",
      summary: "Done in worktree",
      verification: { passed: true, evidence: "tests green" },
      worktree: receiptWorktree,
    });
    expect(receipt.worktree?.aheadCount).toBe(2);
    expect(receipt.worktree?.state).toBe("pending_merge");

    expect(() =>
      ReceiptWorktreeSummarySchema.parse({
        ...receiptWorktree,
        aheadCount: -1,
      }),
    ).toThrow();
    expect(() =>
      ReceiptWorktreeSummarySchema.parse({
        ...receiptWorktree,
        aheadCount: 0.5,
      }),
    ).toThrow();
    expect(() =>
      ReceiptWorktreeSummarySchema.parse({
        ...receiptWorktree,
        state: "orphan",
      }),
    ).toThrow();
  });

  it("validates WaveWakeModeSchema, WaveStatusSchema, and BatchDispatchSpecSchema boundaries", () => {
    expect(WaveWakeModeSchema.options).toEqual(["each", "all"]);
    expect(WaveStatusSchema.options).toEqual([
      "active",
      "completed",
      "partial_failed",
      "cancelled",
      "interrupted",
    ]);

    expect(() => WaveWakeModeSchema.parse("none")).toThrow();
    expect(() => WaveStatusSchema.parse("failed")).toThrow();

    const makeTask = (index: number) => ({
      taskId: `task-wave-${index}`,
      workerKind: "pi" as const,
      goal: `Goal ${index}`,
      instructions: `Instructions ${index}`,
    });

    const defaultBatch = BatchDispatchSpecSchema.parse({
      tasks: [makeTask(0)],
    });
    expect(defaultBatch.wakeMode).toBe("all");
    expect(defaultBatch.waveId).toBeUndefined();
    expect(defaultBatch.goal).toBeUndefined();

    const fullBatch = BatchDispatchSpecSchema.parse({
      waveId: "wave-1",
      goal: "Ship wave feature",
      wakeMode: "each",
      tasks: Array.from({ length: 20 }, (_, i) => ({
        ...makeTask(i),
        waveId: "wave-1",
        wakeMode: "each" as const,
        waveIndex: i,
        waveTotal: 20,
      })),
    });
    expect(fullBatch.tasks).toHaveLength(20);
    expect(fullBatch.tasks[0]?.waveIndex).toBe(0);
    expect(fullBatch.tasks[19]?.waveTotal).toBe(20);

    expect(() => BatchDispatchSpecSchema.parse({ tasks: [] })).toThrow();
    expect(() =>
      BatchDispatchSpecSchema.parse({
        tasks: Array.from({ length: 21 }, (_, i) => makeTask(i)),
      }),
    ).toThrow();
    expect(() =>
      BatchDispatchSpecSchema.parse({
        waveId: "",
        tasks: [makeTask(0)],
      }),
    ).toThrow();
    expect(() =>
      WorkerTaskSpecSchema.parse({
        ...makeTask(0),
        waveId: "",
      }),
    ).toThrow();
    expect(() =>
      WorkerTaskSpecSchema.parse({
        ...makeTask(0),
        waveIndex: -1,
      }),
    ).toThrow();
    expect(() =>
      WorkerTaskSpecSchema.parse({
        ...makeTask(0),
        waveIndex: 0.5,
      }),
    ).toThrow();
    expect(() =>
      WorkerTaskSpecSchema.parse({
        ...makeTask(0),
        waveTotal: 0,
      }),
    ).toThrow();
    expect(() =>
      WorkerTaskSpecSchema.parse({
        ...makeTask(0),
        waveTotal: 1.5,
      }),
    ).toThrow();
  });

  it("validates wave fields on DurableTaskRecord and DurableWaveRecordSchema", () => {
    const taskWithWave = DurableTaskRecordSchema.parse({
      taskId: "task-wave-record",
      workerKind: "pi",
      goal: "Run wave member",
      status: "queued",
      waveId: "wave-42",
      wakeMode: "all",
      waveIndex: 0,
      waveTotal: 3,
      createdAt: "2026-12-21T04:00:00.000Z",
      updatedAt: "2026-12-21T04:00:00.000Z",
    });
    expect(taskWithWave.waveId).toBe("wave-42");
    expect(taskWithWave.wakeMode).toBe("all");
    expect(taskWithWave.waveIndex).toBe(0);
    expect(taskWithWave.waveTotal).toBe(3);

    expect(() =>
      DurableTaskRecordSchema.parse({
        ...taskWithWave,
        waveId: "",
      }),
    ).toThrow();
    expect(() =>
      DurableTaskRecordSchema.parse({
        ...taskWithWave,
        waveIndex: -1,
      }),
    ).toThrow();
    expect(() =>
      DurableTaskRecordSchema.parse({
        ...taskWithWave,
        waveTotal: 0,
      }),
    ).toThrow();

    const activeWave = DurableWaveRecordSchema.parse({
      waveId: "wave-42",
      goal: "Parallel audit",
      wakeMode: "all",
      totalCount: 3,
      status: "active",
      taskIds: ["t-1", "t-2", "t-3"],
      createdAt: "2026-12-21T04:00:00.000Z",
      updatedAt: "2026-12-21T04:00:00.000Z",
    });
    expect(activeWave.settledAt).toBeUndefined();

    const settledWave = DurableWaveRecordSchema.parse({
      ...activeWave,
      status: "partial_failed",
      settledAt: "2026-12-21T04:05:00.000Z",
    });
    expect(settledWave.status).toBe("partial_failed");

    expect(() =>
      DurableWaveRecordSchema.parse({
        ...activeWave,
        waveId: "",
      }),
    ).toThrow();
    expect(() =>
      DurableWaveRecordSchema.parse({
        ...activeWave,
        totalCount: 0,
      }),
    ).toThrow();
    expect(() =>
      DurableWaveRecordSchema.parse({
        ...activeWave,
        status: "unknown",
      }),
    ).toThrow();
  });

  it("validates optional waveId on socket events and WaveSettledEventSchema in SocketEventSchema", () => {
    const timestamp = "2026-12-21T04:10:00.000Z";

    expect(
      StateEventSchema.parse({
        type: "state",
        taskId: "t-1",
        workerKind: "pi",
        phase: "running",
        summary: "Working",
        waveId: "wave-9",
        timestamp,
      }).waveId,
    ).toBe("wave-9");

    expect(
      BlockEventSchema.parse({
        type: "block",
        taskId: "t-1",
        workerKind: "sedna",
        blockKind: "need_input",
        reason: "Need confirmation",
        resumeHint: "Reply yes",
        waveId: "wave-9",
        timestamp,
      }).waveId,
    ).toBe("wave-9");

    expect(
      ProgressEventSchema.parse({
        type: "progress",
        taskId: "t-1",
        workerKind: "pi",
        kind: "status",
        text: "Halfway done",
        waveId: "wave-9",
        timestamp,
      }).waveId,
    ).toBe("wave-9");

    expect(
      ExitEventSchema.parse({
        type: "exit",
        taskId: "t-1",
        workerKind: "pi",
        exitCode: 0,
        durationMs: 1200,
        waveId: "wave-9",
        timestamp,
      }).waveId,
    ).toBe("wave-9");

    const settled = WaveSettledEventSchema.parse({
      type: "wave_settled",
      waveId: "wave-9",
      wakeMode: "all",
      status: "completed",
      goal: "Ship wave 9",
      taskIds: ["t-1", "t-2"],
      completedCount: 2,
      failedCount: 0,
      cancelledCount: 0,
      interruptedCount: 0,
      durationMs: 4200,
      timestamp,
    });
    expect(settled.type).toBe("wave_settled");

    const parsedUnion = SocketEventSchema.parse(settled);
    expect(parsedUnion.type).toBe("wave_settled");
    if (parsedUnion.type === "wave_settled") {
      expect(parsedUnion.completedCount).toBe(2);
      expect(parsedUnion.status).toBe("completed");
    }

    expect(() =>
      WaveSettledEventSchema.parse({
        ...settled,
        waveId: "",
      }),
    ).toThrow();
    expect(() =>
      WaveSettledEventSchema.parse({
        ...settled,
        completedCount: -1,
      }),
    ).toThrow();
    expect(() =>
      WaveSettledEventSchema.parse({
        ...settled,
        failedCount: 1.5,
      }),
    ).toThrow();
    expect(() =>
      WaveSettledEventSchema.parse({
        ...settled,
        cancelledCount: -1,
      }),
    ).toThrow();
    expect(() =>
      WaveSettledEventSchema.parse({
        ...settled,
        interruptedCount: -1,
      }),
    ).toThrow();
    expect(() =>
      WaveSettledEventSchema.parse({
        ...settled,
        durationMs: -1,
      }),
    ).toThrow();
  });
});
