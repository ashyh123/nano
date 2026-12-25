import { describe, expect, it } from "vitest";
import {
  ActivityLedgerEntrySchema,
  ArtifactSchema,
  AutonomyLevelSchema,
  BatchDispatchSpecSchema,
  BlockEventSchema,
  CapabilityTierSchema,
  CardImageSchema,
  CompletionReportSchema,
  CronActionKindSchema,
  DigestItemSchema,
  DigestItemStatusSchema,
  DigestUrgencySchema,
  DurableTaskRecordSchema,
  DurableWaveRecordSchema,
  EvalCaseCategorySchema,
  EvalCaseSchema,
  EvalCaseStatusSchema,
  EvalRunSchema,
  ExitEventSchema,
  formatAgentRef,
  GraphEdgeSchema,
  GraphEntitySchema,
  HerdrAgentKindSchema,
  HerdrAgentSelectionSchema,
  HerdrOverflowReasonSchema,
  L2RollingRecapSchema,
  LayeredCardSchema,
  MemoryLayerSchema,
  MemoryWriteBudgetConfigSchema,
  PopupDisplayActionSchema,
  PopupDisplayResultSchema,
  PopupReminderDeliverySchema,
  PopupReminderPayloadSchema,
  ProceduralRecipeSchema,
  ProceduralRecipeStatusSchema,
  ProgressEventSchema,
  ProgressKindSchema,
  parseAgentRef,
  ReceiptWorktreeSummarySchema,
  ReminderRecordSchema,
  RouteOutcomeSchema,
  RouteTypeSchema,
  RoutingRecordSchema,
  SocketEventSchema,
  StagedDraftSchema,
  StagedDraftStatusSchema,
  StateEventSchema,
  TaskJoinPolicySchema,
  TaskRetryPolicySchema,
  TaskVerifierGateSchema,
  TelemetryOperationSchema,
  TelemetrySpanSchema,
  TelemetrySpanStatusSchema,
  TelemetrySummarySchema,
  UndoTransactionKindSchema,
  UndoTransactionRecordSchema,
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

  it("validates herdr agent selection and overflow fields on specs, receipts, and socket events", () => {
    const timestamp = "2026-12-21T05:00:00.000Z";

    expect(HerdrAgentKindSchema.options).toEqual(["gemini", "codex", "devin", "pi", "agy"]);
    expect(HerdrOverflowReasonSchema.options).toEqual(["busy", "cooldown"]);

    for (const kind of [...HerdrAgentKindSchema.options, "auto" as const]) {
      expect(HerdrAgentSelectionSchema.parse(kind)).toBe(kind);
    }
    expect(() => HerdrAgentSelectionSchema.parse("claude")).toThrow();
    expect(() => HerdrAgentSelectionSchema.parse("")).toThrow();
    expect(() => HerdrOverflowReasonSchema.parse("offline")).toThrow();

    const autoSpec = WorkerTaskSpecSchema.parse({
      taskId: "task-herdr-auto",
      workerKind: "herdr",
      herdrAgent: "auto",
      goal: "Run via auto overflow",
      instructions: "Pick available agent",
    });
    expect(autoSpec.herdrAgent).toBe("auto");

    const explicitSpec = WorkerTaskSpecSchema.parse({
      ...autoSpec,
      herdrAgent: "codex",
    });
    expect(explicitSpec.herdrAgent).toBe("codex");

    expect(() =>
      WorkerTaskSpecSchema.parse({
        ...autoSpec,
        herdrAgent: "unknown",
      }),
    ).toThrow();

    const receipt = WorkerDoneReceiptSchema.parse({
      taskId: "task-herdr-auto",
      workerKind: "herdr",
      status: "completed",
      summary: "Overflowed from gemini to codex",
      verification: { passed: true, evidence: "ok" },
      herdrAgent: "codex",
      herdrOverflowFrom: "gemini",
      herdrOverflowReason: "busy",
    });
    expect(receipt.herdrAgent).toBe("codex");
    expect(receipt.herdrOverflowFrom).toBe("gemini");
    expect(receipt.herdrOverflowReason).toBe("busy");

    const receiptWithoutOverflow = WorkerDoneReceiptSchema.parse({
      taskId: "task-herdr-plain",
      workerKind: "herdr",
      status: "completed",
      summary: "Ran directly",
      verification: { passed: true, evidence: "ok" },
    });
    expect(receiptWithoutOverflow.herdrAgent).toBeUndefined();
    expect(receiptWithoutOverflow.herdrOverflowFrom).toBeUndefined();
    expect(receiptWithoutOverflow.herdrOverflowReason).toBeUndefined();

    expect(() =>
      WorkerDoneReceiptSchema.parse({
        ...receipt,
        herdrAgent: "auto",
      }),
    ).toThrow();
    expect(() =>
      WorkerDoneReceiptSchema.parse({
        ...receipt,
        herdrOverflowFrom: "auto",
      }),
    ).toThrow();
    expect(() =>
      WorkerDoneReceiptSchema.parse({
        ...receipt,
        herdrOverflowReason: "rate_limited",
      }),
    ).toThrow();

    const overflowFields = {
      herdrAgent: "agy" as const,
      herdrOverflowFrom: "gemini" as const,
      herdrOverflowReason: "cooldown" as const,
    };

    const stateEvent = SocketEventSchema.parse({
      type: "state",
      taskId: "task-herdr-auto",
      workerKind: "herdr",
      phase: "starting",
      summary: "Starting overflowed worker",
      ...overflowFields,
      timestamp,
    });
    expect(stateEvent.type).toBe("state");
    if (stateEvent.type === "state") {
      expect(stateEvent.herdrAgent).toBe("agy");
      expect(stateEvent.herdrOverflowFrom).toBe("gemini");
      expect(stateEvent.herdrOverflowReason).toBe("cooldown");
    }

    const progressEvent = SocketEventSchema.parse({
      type: "progress",
      taskId: "task-herdr-auto",
      workerKind: "herdr",
      kind: "status",
      text: "Running on overflow agent",
      ...overflowFields,
      timestamp,
    });
    expect(progressEvent.type).toBe("progress");
    if (progressEvent.type === "progress") {
      expect(progressEvent.herdrAgent).toBe("agy");
      expect(progressEvent.herdrOverflowFrom).toBe("gemini");
      expect(progressEvent.herdrOverflowReason).toBe("cooldown");
    }

    const exitEvent = SocketEventSchema.parse({
      type: "exit",
      taskId: "task-herdr-auto",
      workerKind: "herdr",
      exitCode: 0,
      receipt,
      durationMs: 1500,
      ...overflowFields,
      timestamp,
    });
    expect(exitEvent.type).toBe("exit");
    if (exitEvent.type === "exit") {
      expect(exitEvent.herdrAgent).toBe("agy");
      expect(exitEvent.herdrOverflowFrom).toBe("gemini");
      expect(exitEvent.herdrOverflowReason).toBe("cooldown");
      expect(exitEvent.receipt?.herdrOverflowReason).toBe("busy");
    }

    expect(() =>
      StateEventSchema.parse({
        type: "state",
        taskId: "task-herdr-auto",
        workerKind: "herdr",
        phase: "starting",
        summary: "Invalid agent",
        herdrAgent: "auto",
        timestamp,
      }),
    ).toThrow();
    expect(() =>
      ProgressEventSchema.parse({
        type: "progress",
        taskId: "task-herdr-auto",
        workerKind: "herdr",
        kind: "status",
        text: "Invalid origin",
        herdrOverflowFrom: "auto",
        timestamp,
      }),
    ).toThrow();
    expect(() =>
      ExitEventSchema.parse({
        type: "exit",
        taskId: "task-herdr-auto",
        workerKind: "herdr",
        exitCode: 1,
        durationMs: 500,
        herdrOverflowReason: "timeout",
        timestamp,
      }),
    ).toThrow();
  });

  it("validates TelemetrySummarySchema and telemetry on WorkerDoneReceipt", () => {
    const minimal = TelemetrySummarySchema.parse({ durationMs: 0 });
    expect(minimal.durationMs).toBe(0);
    expect(minimal.model).toBeUndefined();

    const full = TelemetrySummarySchema.parse({
      durationMs: 1234.5,
      model: "claude-sonnet-4",
      thinkingLevel: "medium",
      inputTokens: 1000,
      outputTokens: 250,
      cacheReadTokens: 400,
      contextTokens: 1650,
      contextWindow: 200_000,
      toolCalls: 3,
      costUsd: 0.0123,
    });
    expect(full.contextWindow).toBe(200_000);
    expect(full.costUsd).toBe(0.0123);

    expect(() => TelemetrySummarySchema.parse({ durationMs: -1 })).toThrow();
    expect(() => TelemetrySummarySchema.parse({ durationMs: 10, inputTokens: -1 })).toThrow();
    expect(() => TelemetrySummarySchema.parse({ durationMs: 10, outputTokens: 1.5 })).toThrow();
    expect(() => TelemetrySummarySchema.parse({ durationMs: 10, cacheReadTokens: -5 })).toThrow();
    expect(() => TelemetrySummarySchema.parse({ durationMs: 10, contextTokens: 0.1 })).toThrow();
    expect(() => TelemetrySummarySchema.parse({ durationMs: 10, contextWindow: 0 })).toThrow();
    expect(() => TelemetrySummarySchema.parse({ durationMs: 10, toolCalls: -1 })).toThrow();
    expect(() => TelemetrySummarySchema.parse({ durationMs: 10, costUsd: -0.01 })).toThrow();

    const receiptWithTelemetry = WorkerDoneReceiptSchema.parse({
      taskId: "task-tel-1",
      workerKind: "pi",
      status: "completed",
      summary: "Done with telemetry",
      verification: { passed: true, evidence: "ok" },
      artifacts: [
        {
          kind: "screenshot",
          location: "/tmp/shot.png",
          description: "Final page screenshot",
        },
      ],
      telemetry: full,
    });
    expect(receiptWithTelemetry.telemetry?.toolCalls).toBe(3);
    expect(receiptWithTelemetry.artifacts[0]?.kind).toBe("screenshot");

    const legacyReceipt = WorkerDoneReceiptSchema.parse({
      taskId: "task-legacy",
      workerKind: "headless",
      status: "completed",
      summary: "Legacy receipt without telemetry",
      verification: { passed: true, evidence: "ok" },
    });
    expect(legacyReceipt.telemetry).toBeUndefined();
  });

  it("validates ArtifactSchema screenshot kind and agent:// ref helpers", () => {
    const shot = ArtifactSchema.parse({
      kind: "screenshot",
      location: "/var/artifacts/ui.png",
      description: "UI snapshot",
    });
    expect(shot.kind).toBe("screenshot");

    expect(formatAgentRef("task-42")).toBe("agent://task-42");
    expect(formatAgentRef("  task-42  ")).toBe("agent://task-42");
    expect(formatAgentRef("agent://task-42")).toBe("agent://task-42");

    expect(parseAgentRef("agent://task-42")).toBe("task-42");
    expect(parseAgentRef("  agent:// task-42  ")).toBe("task-42");
    expect(parseAgentRef("task-42")).toBe("task-42");
    expect(parseAgentRef("  task-42  ")).toBe("task-42");
  });

  it("validates CardImageSchema and LayeredCardSchema images/telemetry with backward compatibility", () => {
    const localOnly = CardImageSchema.parse({
      localPath: "/tmp/a.png",
      alt: "Screenshot A",
      mimeType: "image/png",
    });
    expect(localOnly.localPath).toBe("/tmp/a.png");

    const keyOnly = CardImageSchema.parse({ imageKey: "img_v3_abc123" });
    expect(keyOnly.imageKey).toBe("img_v3_abc123");

    const both = CardImageSchema.parse({
      localPath: "/tmp/b.png",
      imageKey: "img_v3_def456",
    });
    expect(both.localPath).toBe("/tmp/b.png");
    expect(both.imageKey).toBe("img_v3_def456");

    expect(() => CardImageSchema.parse({})).toThrow(/localPath or imageKey/);
    expect(() => CardImageSchema.parse({ alt: "missing src" })).toThrow(/localPath or imageKey/);
    expect(() => CardImageSchema.parse({ localPath: "" })).toThrow();
    expect(() => CardImageSchema.parse({ imageKey: "" })).toThrow();

    const baseCard = {
      id: "card-tel",
      kind: "task" as const,
      title: "Task done",
      body: "All checks green.",
      createdAt: "2026-12-21T05:30:00.000Z",
    };

    const legacyCard = LayeredCardSchema.parse(baseCard);
    expect(legacyCard.images).toBeUndefined();
    expect(legacyCard.telemetry).toBeUndefined();

    const fourImages = Array.from({ length: 4 }, (_, i) => ({
      localPath: `/tmp/shot-${i}.png`,
    }));
    const enrichedCard = LayeredCardSchema.parse({
      ...baseCard,
      images: fourImages,
      telemetry: { durationMs: 800, model: "gpt-5" },
    });
    expect(enrichedCard.images).toHaveLength(4);
    expect(enrichedCard.telemetry?.durationMs).toBe(800);

    expect(() =>
      LayeredCardSchema.parse({
        ...baseCard,
        images: [...fourImages, { imageKey: "img_v3_fifth" }],
      }),
    ).toThrow();
  });

  it("validates popup_reminder action kind, payload defaults, ReminderRecord, and PopupDisplayResult", () => {
    expect(CronActionKindSchema.options).toEqual([
      "router_prompt",
      "worker_dispatch",
      "heartbeat",
      "popup_reminder",
    ]);
    expect(CronActionKindSchema.parse("popup_reminder")).toBe("popup_reminder");
    expect(PopupReminderDeliverySchema.options).toEqual(["popup", "notification", "both"]);
    expect(PopupDisplayActionSchema.options).toEqual([
      "dismissed",
      "snoozed",
      "timed_out",
      "notified",
      "failed",
    ]);

    const defaultPayload = PopupReminderPayloadSchema.parse({
      title: "Drink water",
      message: "Take a quick break",
    });
    expect(defaultPayload).toEqual({
      title: "Drink water",
      message: "Take a quick break",
      delivery: "popup",
      snoozeMinutes: 5,
      timeoutSeconds: 120,
      syncFeishu: true,
      oneShot: false,
    });

    const fullPayload = PopupReminderPayloadSchema.parse({
      title: "Standup",
      message: "Daily sync in 5 minutes",
      sound: "Glass",
      delivery: "both",
      snoozeMinutes: 10,
      timeoutSeconds: 60,
      syncFeishu: false,
      oneShot: true,
    });
    expect(fullPayload.sound).toBe("Glass");
    expect(fullPayload.delivery).toBe("both");
    expect(fullPayload.oneShot).toBe(true);

    expect(() =>
      PopupReminderPayloadSchema.parse({
        title: "",
        message: "body",
      }),
    ).toThrow();
    expect(() =>
      PopupReminderPayloadSchema.parse({
        title: "title",
        message: "body",
        sound: "",
      }),
    ).toThrow();
    expect(() =>
      PopupReminderPayloadSchema.parse({
        title: "title",
        message: "body",
        delivery: "sms",
      }),
    ).toThrow();
    expect(() =>
      PopupReminderPayloadSchema.parse({
        title: "title",
        message: "body",
        snoozeMinutes: 0,
      }),
    ).toThrow();
    expect(() =>
      PopupReminderPayloadSchema.parse({
        title: "title",
        message: "body",
        timeoutSeconds: -1,
      }),
    ).toThrow();
    expect(() =>
      PopupReminderPayloadSchema.parse({
        title: "title",
        message: "body",
        snoozeMinutes: 1.5,
      }),
    ).toThrow();

    const record = ReminderRecordSchema.parse({
      id: "rem-1",
      name: "reminder-standup",
      title: "Standup",
      message: "Join call",
      scheduleExpr: "once:2026-12-22T09:00:00.000Z",
      oneShot: true,
      enabled: true,
      nextRunAt: "2026-12-22T09:00:00.000Z",
      lastRunAt: "2026-12-21T09:00:00.000Z",
      lastStatus: "completed",
      delivery: "both",
      snoozeMinutes: 5,
      syncFeishu: true,
      createdAt: "2026-12-21T08:00:00.000Z",
      updatedAt: "2026-12-21T08:00:00.000Z",
    });
    expect(record.oneShot).toBe(true);
    expect(record.delivery).toBe("both");

    const minimalRecord = ReminderRecordSchema.parse({
      id: "rem-2",
      name: "reminder-break",
      title: "Break",
      message: "Stretch",
      scheduleExpr: "every:1h",
      oneShot: false,
      enabled: false,
      delivery: "notification",
      snoozeMinutes: 10,
      syncFeishu: false,
      createdAt: "2026-12-21T08:00:00.000Z",
      updatedAt: "2026-12-21T08:00:00.000Z",
    });
    expect(minimalRecord.nextRunAt).toBeUndefined();
    expect(minimalRecord.lastRunAt).toBeUndefined();
    expect(minimalRecord.lastStatus).toBeUndefined();

    expect(() =>
      ReminderRecordSchema.parse({
        ...minimalRecord,
        snoozeMinutes: 0,
      }),
    ).toThrow();
    expect(() =>
      ReminderRecordSchema.parse({
        ...minimalRecord,
        delivery: "email",
      }),
    ).toThrow();

    const dismissed = PopupDisplayResultSchema.parse({
      shown: true,
      action: "dismissed",
      buttonClicked: "OK",
    });
    expect(dismissed.shown).toBe(true);
    expect(dismissed.action).toBe("dismissed");

    const snoozed = PopupDisplayResultSchema.parse({
      shown: true,
      action: "snoozed",
      buttonClicked: "Snooze",
      snoozeMinutes: 5,
    });
    expect(snoozed.snoozeMinutes).toBe(5);

    const failed = PopupDisplayResultSchema.parse({
      shown: false,
      action: "failed",
      error: "osascript exited 1",
    });
    expect(failed.error).toBe("osascript exited 1");

    expect(() =>
      PopupDisplayResultSchema.parse({
        shown: true,
        action: "ignored",
      }),
    ).toThrow();
    expect(() =>
      PopupDisplayResultSchema.parse({
        shown: true,
        action: "snoozed",
        snoozeMinutes: 0,
      }),
    ).toThrow();
  });

  it("validates TelemetrySummarySchema extended fields, TelemetrySpanSchema, and LayeredCardSchema collapsibleSections", () => {
    const extendedSummary = TelemetrySummarySchema.parse({
      durationMs: 420,
      model: "gemini-2.5-pro",
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 800,
      cacheWriteTokens: 150,
      thinkingTokens: 220,
      promptPrefixSha256: "abc123def456",
      costUsd: 0.005,
    });
    expect(extendedSummary.cacheWriteTokens).toBe(150);
    expect(extendedSummary.thinkingTokens).toBe(220);
    expect(extendedSummary.promptPrefixSha256).toBe("abc123def456");

    expect(() => TelemetrySummarySchema.parse({ durationMs: 10, cacheWriteTokens: -1 })).toThrow();
    expect(() => TelemetrySummarySchema.parse({ durationMs: 10, thinkingTokens: 1.5 })).toThrow();
    expect(() =>
      TelemetrySummarySchema.parse({ durationMs: 10, promptPrefixSha256: "" }),
    ).toThrow();

    expect(TelemetryOperationSchema.options).toEqual([
      "router_turn",
      "worker_run",
      "dreaming",
      "heartbeat",
      "embedding",
      "tool_call",
    ]);
    expect(TelemetrySpanStatusSchema.options).toEqual([
      "ok",
      "error",
      "fallback",
      "budget_blocked",
    ]);

    const span = TelemetrySpanSchema.parse({
      spanId: "span-1",
      traceId: "trace-1",
      operation: "router_turn",
      status: "ok",
      createdAt: "2026-12-25T02:00:00.000Z",
    });
    expect(span.inputTokens).toBe(0);
    expect(span.outputTokens).toBe(0);
    expect(span.cacheReadTokens).toBe(0);
    expect(span.cacheWriteTokens).toBe(0);
    expect(span.thinkingTokens).toBe(0);
    expect(span.costUsd).toBe(0);
    expect(span.latencyMs).toBe(0);

    const fullSpan = TelemetrySpanSchema.parse({
      spanId: "span-2",
      traceId: "trace-1",
      parentSpanId: "span-1",
      operation: "worker_run",
      provider: "google",
      model: "gemini-2.5-flash",
      thinkingLevel: "low",
      inputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 400,
      cacheWriteTokens: 50,
      thinkingTokens: 30,
      costUsd: 0.0012,
      latencyMs: 250,
      promptPrefixSha256: "deadbeef",
      status: "fallback",
      metaJson: '{"attempt":2}',
      createdAt: "2026-12-25T02:00:01.000Z",
    });
    expect(fullSpan.parentSpanId).toBe("span-1");
    expect(fullSpan.status).toBe("fallback");

    expect(() =>
      TelemetrySpanSchema.parse({
        ...span,
        operation: "invalid_op",
      }),
    ).toThrow();

    const cardWithSections = LayeredCardSchema.parse({
      id: "card-sections",
      kind: "task",
      title: "Report",
      body: "Summary text",
      collapsibleSections: [
        { title: "Details", body: "Full output" },
        { title: "Trace", body: "Span log", expanded: false },
      ],
      createdAt: "2026-12-25T02:00:00.000Z",
    });
    expect(cardWithSections.collapsibleSections).toHaveLength(2);
    expect(cardWithSections.collapsibleSections?.[1]?.expanded).toBe(false);

    expect(() =>
      LayeredCardSchema.parse({
        id: "card-bad-section",
        kind: "task",
        title: "Report",
        body: "Summary",
        collapsibleSections: [{ title: "", body: "Empty title" }],
        createdAt: "2026-12-25T02:00:00.000Z",
      }),
    ).toThrow();
  });

  it("validates Stage 2 memory graph, eval, digest, undo, and DAG WorkerTaskSpec schemas", () => {
    expect(MemoryLayerSchema.options).toContain("L1_GRAPH");
    expect(MemoryLayerSchema.parse("L1_GRAPH")).toBe("L1_GRAPH");

    const entity = GraphEntitySchema.parse({
      id: "ent-1",
      name: "Alice",
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    });
    expect(entity.entityType).toBe("concept");
    expect(entity.aliases).toEqual([]);

    const edge = GraphEdgeSchema.parse({
      id: "edge-1",
      srcId: "ent-1",
      predicate: "lives_in",
      dstId: "ent-2",
      factText: "Alice lives in Shanghai",
      validFrom: "2026-12-25T00:00:00.000Z",
      ingestedAt: "2026-12-25T00:00:00.000Z",
    });
    expect(edge.confidence).toBe(1);
    expect(() =>
      GraphEdgeSchema.parse({
        ...edge,
        confidence: 1.5,
      }),
    ).toThrow();

    expect(EvalCaseCategorySchema.options).toEqual([
      "triage",
      "l1_recall",
      "worker_first_pass",
      "dream_conflict",
    ]);
    expect(EvalCaseStatusSchema.options).toEqual(["candidate", "active", "retired"]);

    const evalCase = EvalCaseSchema.parse({
      id: "eval-1",
      category: "l1_recall",
      signalType: "implicit_correction",
      input: "Where does Alice live?",
      expected: "Shanghai",
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    });
    expect(evalCase.status).toBe("candidate");

    const evalRun = EvalRunSchema.parse({
      id: "run-1",
      l1RecallAt5: 0.8,
      total: 5,
      passed: 4,
      createdAt: "2026-12-25T00:00:00.000Z",
    });
    expect(evalRun.l1RecallAt5).toBe(0.8);
    expect(() => EvalRunSchema.parse({ ...evalRun, l1RecallAt5: 1.2 })).toThrow();

    expect(DigestUrgencySchema.options).toEqual(["low", "normal", "high", "critical"]);
    expect(DigestItemStatusSchema.options).toEqual(["pending", "delivered", "dismissed"]);
    const digest = DigestItemSchema.parse({
      id: "dig-1",
      source: "github",
      title: "PR merged",
      body: "Stage 1 merged cleanly.",
      createdAt: "2026-12-25T00:00:00.000Z",
    });
    expect(digest.urgency).toBe("normal");
    expect(digest.score).toBe(0);
    expect(digest.status).toBe("pending");

    expect(CapabilityTierSchema.options).toEqual([
      "read_only",
      "reversible_local",
      "irreversible_external",
    ]);
    expect(UndoTransactionKindSchema.options).toEqual(["apfs_clone", "git_commit", "macos_trash"]);

    const undoTx = UndoTransactionRecordSchema.parse({
      txId: "tx-1",
      taskId: "task-1",
      kind: "apfs_clone",
      targetPath: "/tmp/file.txt",
      snapshotPath: "/tmp/snap/file.txt",
      createdAt: "2026-12-25T00:00:00.000Z",
      expiresAt: "2026-12-26T00:00:00.000Z",
    });
    expect(undoTx.revertedAt).toBeUndefined();

    expect(TaskJoinPolicySchema.options).toEqual(["all_ok", "any_ok", "all_settled"]);
    expect(
      TaskRetryPolicySchema.parse({ maxAttempts: 3, escalateAgent: "codex" }).backoffMs,
    ).toBeUndefined();
    expect(() => TaskRetryPolicySchema.parse({ maxAttempts: 0 })).toThrow();
    expect(() => TaskRetryPolicySchema.parse({ maxAttempts: 6 })).toThrow();

    const gate = TaskVerifierGateSchema.parse({
      kind: "headless",
      commandOrPrompt: "pnpm test",
      maxFixCycles: 2,
    });
    expect(gate.kind).toBe("headless");
    expect(() =>
      TaskVerifierGateSchema.parse({ kind: "pi", commandOrPrompt: "check", maxFixCycles: 4 }),
    ).toThrow();

    const dagSpec = WorkerTaskSpecSchema.parse({
      taskId: "task-dag-2",
      workerKind: "herdr",
      goal: "Verify build",
      instructions: "Run tests",
      dependsOn: ["task-dag-1"],
      joinPolicy: "all_ok",
      retryPolicy: { maxAttempts: 2, backoffMs: 1000, escalateAgent: "codex" },
      verifierGate: gate,
    });
    expect(dagSpec.dependsOn).toEqual(["task-dag-1"]);
    expect(dagSpec.joinPolicy).toBe("all_ok");
    expect(dagSpec.retryPolicy?.maxAttempts).toBe(2);
    expect(dagSpec.verifierGate?.maxFixCycles).toBe(2);
  });

  it("validates Stage 3 L2_RECIPE, procedural recipes, autonomy, staged drafts, and activity ledger schemas", () => {
    expect(MemoryLayerSchema.parse("L2_RECIPE")).toBe("L2_RECIPE");

    expect(ProceduralRecipeStatusSchema.options).toEqual(["candidate", "verified", "deprecated"]);
    const recipe = ProceduralRecipeSchema.parse({
      id: "rec-1",
      slug: "deploy-web-app",
      triggerSignature: "deploy web application to production",
      workerKinds: ["pi", "headless"],
      preconditions: ["build passes"],
      steps: ["run pnpm build", "upload bundle"],
      pitfalls: ["do not skip migrations"],
      createdAt: "2026-12-25T02:00:00.000Z",
      updatedAt: "2026-12-25T02:00:00.000Z",
    });
    expect(recipe.version).toBe(1);
    expect(recipe.successCount).toBe(0);
    expect(recipe.failureCount).toBe(0);
    expect(recipe.status).toBe("candidate");
    expect(recipe.sourceRefs).toEqual([]);
    expect(() => ProceduralRecipeSchema.parse({ ...recipe, slug: "Bad_Slug!" })).toThrow();
    expect(() => ProceduralRecipeSchema.parse({ ...recipe, slug: "-leading-dash" })).toThrow();

    expect(AutonomyLevelSchema.options).toEqual(["watch", "assist", "autonomous"]);
    expect(StagedDraftStatusSchema.options).toEqual([
      "pending",
      "approved",
      "dismissed",
      "executed",
    ]);

    const draft = StagedDraftSchema.parse({
      id: "draft-1",
      source: "github",
      triggerSummary: "New issue #42",
      title: "Draft reply to issue #42",
      preview: "Thanks for reporting! We will investigate.",
      actionKind: "reply_issue",
      createdAt: "2026-12-25T02:00:00.000Z",
    });
    expect(draft.actionPayloadJson).toBe("{}");
    expect(draft.autonomyLevel).toBe("assist");
    expect(draft.status).toBe("pending");
    expect(draft.resolvedAt).toBeUndefined();

    const activity = ActivityLedgerEntrySchema.parse({
      id: "act-1",
      trigger: "cron:morning-digest",
      decision: "stage_draft",
      rationale: "Capability is set to assist",
      autonomyLevel: "assist",
      artifactsJson: '{"draftId":"draft-1"}',
      undoTaskId: "task-undo-1",
      createdAt: "2026-12-25T02:00:00.000Z",
    });
    expect(activity.autonomyLevel).toBe("assist");
    expect(activity.undoTaskId).toBe("task-undo-1");
    expect(() => ActivityLedgerEntrySchema.parse({ ...activity, autonomyLevel: "yolo" })).toThrow();
  });
});
