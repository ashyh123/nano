import { randomUUID } from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  createEmbeddingProviderFromEnv,
  DEFAULT_DREAM_IDLE_MINUTES,
  DEFAULT_DREAM_SCHEDULE_HOUR,
  DEFAULT_DREAM_SCHEDULE_MINUTE,
  DreamScheduler,
  ensurePrivateDir,
  MemoryStore,
} from "@pa/memory";
import {
  type CronJob,
  type DreamRunRecord,
  LayeredCardSchema,
  type ReceiptWorktreeSummary,
  type WaveStatus,
  type WaveWakeMode,
  type WorkerTaskSpec,
} from "@pa/protocol";
import {
  AttentionRouter,
  CalmGuard,
  createDeepSeekDreamPatchGenerator,
  hasConfiguredLlmKey,
  parseDailyBudgetUsd,
  parseMaxToolCallsPerTurn,
  ThinRouter,
  type WorkerCompletionUpdate,
} from "@pa/router";
import { defaultSocketPath, SocketBusClient, TaskSupervisor, TernAdapter } from "@pa/supervisor";
import {
  createWorkerDataBoundary,
  CuaWorker,
  DreamingWorker,
  EgoBrowserWorker,
  HeadlessWorker,
  PiWorker,
  SednaRunner,
  TernAgentWorker,
} from "@pa/workers";
import { handleAskCommand } from "./ask-command.js";
import { handleCliAdminCommand } from "./cli-admin-commands.js";
import {
  CliChannel,
  type CliChannelOptions,
  isRawExitOrReceiptCard,
  PROGRESS_ICONS,
  SUPPRESSED_PROVENANCE_TITLES,
} from "./cli-channel.js";
import type { CliContext } from "./cli-context.js";
import {
  CliCronHeartbeatPayloadSchema,
  CliCronRouterPromptPayloadSchema,
  CliCronWorkerDispatchPayloadSchema,
} from "./cli-cron.js";
import { handleCliDreamCommand } from "./cli-dream-commands.js";
import { handleCliLookupCommand, handleCliTaskCommand } from "./cli-task-commands.js";
import { parseCronAddArgs, parseDispatchArgs } from "./command-args.js";
import { CronScheduler } from "./cron-scheduler.js";
import { buildDoctorCard, buildHelpCard } from "./doctor-card.js";
import { recordEvalFeedbackSafe } from "./eval-feedback.js";
import { makeSystemCard } from "./formatter.js";
import {
  formatDreamDiffBody,
  formatDreamProposalsBody,
  formatDreamStatusBody,
  formatPromptBudgetBody,
} from "./memory-format.js";
import { ReminderService } from "./reminder-service.js";
import { formatCronJobsBody, resolveCostWindowSinceIso } from "./report-format.js";
import { loadDotEnv, resolveSessionDirs } from "./runtime-env.js";
import { handleSharedSlashCommand } from "./slash-commands.js";
import {
  formatInspectBody,
  formatSettledInterruptedWavesCard,
  formatTasksBody,
  formatTernStatusBody,
} from "./task-format.js";
import {
  buildWorkerCompletionFallbackCard,
  buildWorkerCompletionUpdate,
  computeExitReason,
  createWorkerCompletionCoalescer,
  findDreamRunFromExit,
  mapExitEventToRouteOutcome,
} from "./worker-completion.js";

export {
  type CostWindow,
  parseCancelWaveCommand,
  parseCostWindow,
  parseCronAddArgs,
  type ParsedCancelWaveCommand,
  type ParsedDispatchCommand,
  parseDispatchArgs,
  type ParsedMergeCommand,
  type ParsedWorktreesCommand,
  parseMergeCommand,
  parseRoutesLimit,
  parseWorktreesCommand,
} from "./command-args.js";
export {
  buildWorkerCompletionFallbackCard,
  buildWorkerCompletionUpdate,
  computeExitReason,
  createWorkerCompletionCoalescer,
  DEFAULT_WORKER_COMPLETION_COALESCE_MS,
  findDreamRunFromExit,
  mapExitEventToRouteOutcome,
  type WorkerCompletionCoalescer,
} from "./worker-completion.js";
export {
  formatDreamDiffBody,
  formatDreamEvalResult,
  formatDreamProposalsBody,
  formatDreamStatusBody,
  formatEvalSummary,
  formatGraphEntity,
  formatObeliskSearchCard,
  formatPromptBudgetBody,
  formatRecapBody,
  formatRoutesBody,
  formatSlotsCard,
} from "./memory-format.js";
export {
  extractSuggestedCommand,
  formatCostSummary,
  type FormatCostSummaryOptions,
  formatCronJobsBody,
  formatDigestItems,
  formatDraftList,
  formatMissionStatus,
  formatRecipeList,
  formatSkillList,
  formatTraceSpans,
  formatUndoList,
  formatUndoResult,
  type MissionStatusInput,
  resolveCostWindowSinceIso,
} from "./report-format.js";
export {
  formatCancelWaveCard,
  formatDiscardResultCard,
  formatInspectBody,
  formatMergeResultCard,
  formatPruneWorktreesBody,
  formatSettledInterruptedWavesCard,
  formatTasksBody,
  formatTernStatusBody,
  formatWorktreesBody,
} from "./task-format.js";
export {
  buildDoctorCard,
  type BuildDoctorCardOptions,
  buildHelpCard,
} from "./doctor-card.js";
export {
  type EvalFeedbackSignalInput,
  recordEvalFeedbackSafe,
  runOfflineRecallEvalForMemory,
} from "./eval-feedback.js";
export {
  loadDotEnv,
  type ResolvedSessionDirs,
  resolveSessionDirs,
} from "./runtime-env.js";
export {
  CliChannel,
  type CliChannelOptions,
} from "./cli-channel.js";

export interface CliRuntime {
  memory: MemoryStore;
  supervisor: TaskSupervisor;
  router: ThinRouter;
  dreamScheduler: DreamScheduler;
  cronScheduler: CronScheduler;
  reminderService: ReminderService;
  startupCatchUpPromise?: Promise<DreamRunRecord | null>;
  socketClient: SocketBusClient;
  channel: CliChannel;
  handleLine: (line: string) => Promise<boolean>;
  close: () => Promise<void>;
}

export async function createCliRuntime(options: CliChannelOptions = {}): Promise<CliRuntime> {
  loadDotEnv(process.cwd());
  const dataDir = options.dataDir ?? path.resolve(process.cwd(), "data");
  const dbPath = options.dbPath ?? path.join(dataDir, "memory.db");
  const l0Dir = options.l0Dir ?? path.join(dataDir, "l0");
  const socketPath = options.socketPath ?? defaultSocketPath("pa-cli");
  const repoRoot = options.repoRoot?.trim() || undefined;

  const { routerSessionDir, workerSessionDir } = resolveSessionDirs({
    dataDir: options.dataDir,
    routerSessionDir: options.routerSessionDir,
    workerSessionDir: options.workerSessionDir,
  });

  ensurePrivateDir(dataDir);
  const memory = new MemoryStore({
    dbPath,
    l0Dir,
    embeddingProvider: createEmbeddingProviderFromEnv(),
  });
  const dreamGenerator = options.dreamGenerator ?? createDeepSeekDreamPatchGenerator();
  const tern = new TernAdapter();
  const artifactDir = path.join(dataDir, "artifacts");
  const supervisor = new TaskSupervisor({
    socketPath,
    ledger: memory.l3,
    tern,
    storePath: path.join(dataDir, "supervisor.db"),
    artifactDir,
  });
  const dataBoundary = createWorkerDataBoundary({
    dataDir,
    dbPath,
    resolveLedgerDb: () =>
      memory.l3.exportWorkerCopy(path.join(dataDir, "worker-ledger", "ledger.db")),
  });
  supervisor.registerRunner(
    "pi",
    new PiWorker({
      dataBoundary,
      ...(workerSessionDir ? { sessionDir: workerSessionDir } : {}),
    }),
  );
  supervisor.registerRunner("headless", new HeadlessWorker({ artifactDir, dataBoundary }));
  supervisor.registerRunner("ego", new EgoBrowserWorker({ workerKind: "ego" }));
  supervisor.registerRunner("sedna", new EgoBrowserWorker({ workerKind: "sedna" }));
  supervisor.registerRunner(
    "cua",
    new CuaWorker({
      dataBoundary,
      ...(workerSessionDir ? { sessionDir: workerSessionDir } : {}),
    }),
  );
  supervisor.registerRunner("herdr", new TernAgentWorker({ tern, dataBoundary }));
  supervisor.registerRunner("dreaming", new DreamingWorker({ memory, generator: dreamGenerator }));
  const recovery = supervisor.recover();
  await supervisor.start();

  const channel = new CliChannel({
    color: options.color,
    output: options.output,
  });

  if (recovery.recoveredBlocked.length > 0) {
    const lines = recovery.recoveredBlocked.map(
      (t) =>
        `- ${t.taskId} [${t.workerKind}] ${t.blockReason ?? "blocked"} — /approve ${t.taskId} | /deny ${t.taskId} | /resume ${t.taskId}`,
    );
    await channel.sendCard(
      makeSystemCard(
        `Recovered ${recovery.recoveredBlocked.length} Blocked Task(s)`,
        lines.join("\n"),
      ),
    );
  }
  if (recovery.settledInterruptedWaves.length > 0) {
    await channel.sendCard(
      formatSettledInterruptedWavesCard(
        recovery.settledInterruptedWaves,
        (taskId) => supervisor.getTask(taskId)?.status,
      ),
    );
  }

  const dailyBudgetUsd = parseDailyBudgetUsd(process.env);
  const maxToolCallsPerTurn = parseMaxToolCallsPerTurn(process.env);
  const calmGuard =
    options.calmGuard ??
    new CalmGuard({
      ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
      maxToolCallsPerTurn,
    });
  const attentionRouter = new AttentionRouter({
    calmGuard,
    getSourceWeight: (src) => memory.digestQueue.getSourceWeight(src),
  });
  let dreamScheduler!: DreamScheduler;
  let suppressRawExitDepth = 0;
  const forwardedRouterCardIds = new Set<string>();

  interface WaveDispatchedInfo {
    waveId: string;
    goal?: string;
    wakeMode: WaveWakeMode;
    taskIds: string[];
    specs: WorkerTaskSpec[];
  }
  interface WaveCompletionMeta {
    waveId: string;
    goal?: string;
    status?: WaveStatus;
  }
  interface WorkerCompletionOptions {
    consumedTaskIds?: string[];
    waveMeta?: WaveCompletionMeta;
  }
  type WorkerCompletionUpdateWithWave = WorkerCompletionUpdate & {
    waveIndex?: number;
    worktree?: ReceiptWorktreeSummary;
  };
  type ThinRouterOptionsWithWave = ConstructorParameters<typeof ThinRouter>[0] & {
    onWaveDispatched?: (info: WaveDispatchedInfo) => void;
  };
  type ThinRouterWithWaveCompletion = {
    handleWorkerCompletion: (
      updates: WorkerCompletionUpdate[],
      options?: WorkerCompletionOptions,
    ) => ReturnType<ThinRouter["handleWorkerCompletion"]>;
  };

  const MAX_SETTLED_WAVES = 200;
  const waveUpdates = new Map<string, Map<string, WorkerCompletionUpdateWithWave>>();
  const waveTaskIdHistory = new Map<string, Set<string>>();
  const settledWaveIds = new Set<string>();
  const dispatchedSpecs = new Map<string, WorkerTaskSpec>();

  const markWaveSettled = (waveId: string): void => {
    if (settledWaveIds.has(waveId)) {
      settledWaveIds.delete(waveId);
    }
    settledWaveIds.add(waveId);
    while (settledWaveIds.size > MAX_SETTLED_WAVES) {
      const oldest = settledWaveIds.values().next().value;
      if (oldest === undefined) {
        break;
      }
      settledWaveIds.delete(oldest);
    }
  };

  const recordWaveTaskHistory = (waveId: string, taskId: string): void => {
    let set = waveTaskIdHistory.get(waveId);
    if (!set) {
      set = new Set();
      waveTaskIdHistory.set(waveId, set);
    }
    set.add(taskId);
  };

  const storeWaveUpdate = (waveId: string, update: WorkerCompletionUpdateWithWave): void => {
    let map = waveUpdates.get(waveId);
    if (!map) {
      map = new Map();
      waveUpdates.set(waveId, map);
    }
    map.set(update.taskId, update);
    recordWaveTaskHistory(waveId, update.taskId);
  };

  const canRunWorkerCompletionCallback = (): boolean =>
    Boolean(options.enableWorkerCompletionCallback ?? true) &&
    (Boolean(options.routerBackend) || hasConfiguredLlmKey());

  const cronScheduler = new CronScheduler({
    dbPath: path.join(dataDir, "cron.db"),
    onTrigger: executeCronJob,
  });

  const reminderService = new ReminderService({
    cronScheduler,
    popupRunner: options.popupRunner,
    onCard: (card) => channel.sendCard(card),
  });

  const routerOptions: ThinRouterOptionsWithWave = {
    memory,
    supervisor,
    reminders: reminderService,
    ...(options.routerBackend ? { backend: options.routerBackend } : {}),
    sessionDir: routerSessionDir,
    persistSession: true,
    calmGuard,
    ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
    maxToolCallsPerTurn,
    channel: "cli",
    onActivity: () => {
      dreamScheduler?.recordUserActivity();
    },
    onWaveDispatched: (info) => {
      for (const taskId of info.taskIds) {
        recordWaveTaskHistory(info.waveId, taskId);
      }
    },
    onTaskDispatched: (record, spec) => {
      dispatchedSpecs.set(record.taskId, spec);
      const waveId = spec.waveId ?? record.waveId;
      if (waveId) {
        recordWaveTaskHistory(waveId, record.taskId);
      }
    },
    onCard: (card) => {
      if (suppressRawExitDepth > 0 && isRawExitOrReceiptCard(card)) {
        return;
      }
      if (card.kind === "dialogue" && !card.body.trim()) {
        return;
      }
      forwardedRouterCardIds.add(card.id);
      if (forwardedRouterCardIds.size > 200) {
        const oldest = forwardedRouterCardIds.values().next().value;
        if (oldest !== undefined) {
          forwardedRouterCardIds.delete(oldest);
        }
      }
      void channel.sendCard(card);
    },
  };
  const router = new ThinRouter(routerOptions);

  async function deliverWorkerCompletionBatch(
    batch: WorkerCompletionUpdate[],
    completionOptions?: WorkerCompletionOptions,
  ): Promise<void> {
    const sendFallback = async (): Promise<void> => {
      for (const update of batch) {
        try {
          await channel.sendCard(buildWorkerCompletionFallbackCard(update));
        } catch {
          // Best-effort fallback delivery.
        }
      }
    };

    try {
      const result = await (router as ThinRouterWithWaveCompletion).handleWorkerCompletion(
        batch,
        completionOptions,
      );
      if (!result?.reply.trim()) {
        await sendFallback();
        return;
      }
      for (const card of result.cards) {
        if (card.kind === "memory" && SUPPRESSED_PROVENANCE_TITLES.has(card.title)) {
          continue;
        }
        if (forwardedRouterCardIds.has(card.id)) {
          forwardedRouterCardIds.delete(card.id);
          continue;
        }
        try {
          await channel.sendCard(card);
        } catch {
          // Best-effort card delivery.
        }
      }
    } catch {
      await sendFallback();
    }
  }

  const completionCoalescer = createWorkerCompletionCoalescer<"cli">({
    coalesceMs: options.workerCompletionCoalesceMs,
    onFlush: async (_target, batch) => {
      await deliverWorkerCompletionBatch(batch);
    },
  });

  dreamScheduler = new DreamScheduler({
    consolidator: memory.dream,
    generator: dreamGenerator,
    prepareExternalSessions: async () => {
      try {
        await memory.obelisk.rebuildIndex();
      } catch {
        // Best-effort index refresh; ignore failures and continue dreaming.
      }
      return memory.obelisk
        .listSessionsAfter(memory.dream.getObeliskWatermark() ?? undefined)
        .catch(() => []);
    },
    canRun: () => Boolean(options.dreamGenerator || hasConfiguredLlmKey()),
    hasActiveTasks: () =>
      supervisor
        .listTasks()
        .some((t) => t.status === "running" || t.status === "blocked" || t.status === "queued"),
    config: {
      scheduleHour: DEFAULT_DREAM_SCHEDULE_HOUR,
      scheduleMinute: DEFAULT_DREAM_SCHEDULE_MINUTE,
      idleMinutes: DEFAULT_DREAM_IDLE_MINUTES,
    },
    onRunComplete: (record, ctx) => {
      const res = router.notifyDreamCompleted(record);
      if (ctx.isCatchUp && record.status === "completed" && !res.shouldSurface) {
        // Keep local interactive CLI notice for startup catch-up when clean.
        void channel.sendCard(
          makeSystemCard(
            "Dream Catch-Up Completed",
            [
              `RunDate: ${record.runDate}`,
              `Diff: ${record.diffSummary ?? "none"}`,
              `ZoneBBytes: ${record.zoneBBytes ?? "n/a"}`,
            ].join("\n"),
          ),
        );
      }
    },
  });

  let startupCatchUpPromise: Promise<DreamRunRecord | null> | undefined;
  if (options.enableDreamScheduler) {
    dreamScheduler.start();
    if (options.dreamGenerator || hasConfiguredLlmKey()) {
      startupCatchUpPromise = dreamScheduler.runStartupCatchUp().catch((err) => {
        void channel.sendCard(
          makeSystemCard("Dream Catch-Up Error", err instanceof Error ? err.message : String(err)),
        );
        return null;
      });
    }
  }

  async function executeCronJob(job: CronJob): Promise<void> {
    if (job.actionKind === "popup_reminder") {
      reminderService.triggerReminderJob(job);
      return;
    }

    const rawPayload = job.payloadJson.trim() ? JSON.parse(job.payloadJson) : {};
    if (job.actionKind === "heartbeat") {
      const payload = CliCronHeartbeatPayloadSchema.parse(rawPayload);
      const activeCount = supervisor
        .listTasks()
        .filter(
          (t) => t.status === "running" || t.status === "blocked" || t.status === "queued",
        ).length;
      const lines = [
        `Job: ${job.name}`,
        `Timestamp: ${new Date().toISOString()}`,
        `ActiveTasks: ${activeCount}`,
        ...(payload.message ? [`Message: ${payload.message}`] : []),
      ];
      await channel.sendCard(makeSystemCard("Cron Heartbeat", lines.join("\n")));
      return;
    }

    if (job.actionKind === "router_prompt") {
      const payload = CliCronRouterPromptPayloadSchema.parse(rawPayload);
      if (!options.routerBackend && !hasConfiguredLlmKey()) {
        await channel.sendCard(
          makeSystemCard(
            `Cron Skipped (${job.name})`,
            `No LLM API key configured for prompt: "${payload.prompt}"`,
          ),
        );
        return;
      }
      router.refreshMemorySnapshotIfIdle();
      await router.handleMessage(payload.prompt);
      return;
    }

    const parsedSpec = CliCronWorkerDispatchPayloadSchema.parse(rawPayload);
    const taskId = parsedSpec.taskId ?? `${parsedSpec.workerKind}-${randomUUID().slice(0, 8)}`;
    const spec: WorkerTaskSpec = {
      ...parsedSpec,
      taskId,
      instructions: parsedSpec.instructions ?? parsedSpec.goal,
      cwd: parsedSpec.cwd ?? process.cwd(),
    };
    let record: Awaited<ReturnType<typeof router.dispatchTask>>;
    try {
      record = await router.dispatchTask(spec);
    } catch (err) {
      await channel.sendCard(
        makeSystemCard(
          `Cron Worker Dispatch Blocked (${job.name})`,
          err instanceof Error ? err.message : String(err),
        ),
      );
      return;
    }
    dispatchedSpecs.set(record.taskId, { ...spec, taskId: record.taskId });
    await channel.sendCard(
      LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: `Cron Worker Dispatched (${job.name})`,
        body: `Dispatched ${record.taskId} [${record.workerKind}]: ${record.goal}`,
        taskId: record.taskId,
        status: record.status,
        provenance: [],
        createdAt: new Date().toISOString(),
      }),
    );
  }

  if (options.enableCronScheduler) {
    cronScheduler.start();
  }

  const socketClient = new SocketBusClient(supervisor.socketPath);
  socketClient.onEvent((event) => {
    if (event.type === "wave_settled") {
      if (settledWaveIds.has(event.waveId)) {
        return;
      }
      markWaveSettled(event.waveId);

      const updatesMap = waveUpdates.get(event.waveId);
      const historyIds = waveTaskIdHistory.get(event.waveId);

      waveUpdates.delete(event.waveId);
      waveTaskIdHistory.delete(event.waveId);

      if (event.wakeMode !== "all") {
        return;
      }

      const taskOrderIndex = new Map<string, number>();
      event.taskIds.forEach((taskId, idx) => {
        taskOrderIndex.set(taskId, idx);
      });

      const batch: WorkerCompletionUpdateWithWave[] = event.taskIds.map((taskId, idx) => {
        const recorded = updatesMap?.get(taskId);
        if (recorded) {
          return recorded.waveIndex !== undefined ? recorded : { ...recorded, waveIndex: idx };
        }
        const task = supervisor.getTask(taskId);
        const outcome =
          task?.status === "completed"
            ? "completed"
            : task?.status === "blocked"
              ? "blocked"
              : task?.status === "cancelled"
                ? "cancelled"
                : task?.status === "interrupted"
                  ? "interrupted"
                  : "failed";
        const fallbackUpdate: WorkerCompletionUpdateWithWave = {
          taskId,
          workerKind: task?.workerKind ?? "headless",
          ...(task?.goal ? { goal: task.goal } : {}),
          outcome,
          durationMs: 0,
          summary:
            task?.receipt?.summary ??
            task?.error ??
            (task ? `Task status: ${task.status}` : `Task ${taskId} settled`),
          waveIndex: task?.waveIndex ?? idx,
          ...(task?.receipt?.verification.evidence
            ? { evidence: task.receipt.verification.evidence }
            : {}),
          ...(task?.receipt?.fileTrails ? { fileTrails: task.receipt.fileTrails } : {}),
          ...(task?.receipt?.worktree ? { worktree: task.receipt.worktree } : {}),
        };
        return fallbackUpdate;
      });

      batch.sort((a, b) => {
        const idxA = a.waveIndex ?? taskOrderIndex.get(a.taskId) ?? Number.MAX_SAFE_INTEGER;
        const idxB = b.waveIndex ?? taskOrderIndex.get(b.taskId) ?? Number.MAX_SAFE_INTEGER;
        return idxA - idxB;
      });

      const consumedSet = new Set<string>(event.taskIds);
      if (historyIds) {
        for (const id of historyIds) {
          consumedSet.add(id);
        }
      }
      const consumedTaskIds = Array.from(consumedSet);
      const waveMeta: WaveCompletionMeta = {
        waveId: event.waveId,
        ...(event.goal ? { goal: event.goal } : {}),
        status: event.status,
      };

      if (canRunWorkerCompletionCallback()) {
        void deliverWorkerCompletionBatch(batch, { consumedTaskIds, waveMeta });
      } else {
        const lines = [
          event.goal ? `目标：${event.goal}` : undefined,
          `状态：${event.status}（完成 ${event.completedCount} · 失败 ${event.failedCount} · 取消 ${event.cancelledCount} · 中断 ${event.interruptedCount}）`,
          ...batch.map((u) => `- ${u.taskId} [${u.outcome}]: ${u.summary}`),
        ].filter((line): line is string => Boolean(line));
        const summaryCard = LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: `批次任务${event.status === "completed" ? "完成" : "结束"} (${event.completedCount}/${event.taskIds.length})`,
          body: lines.join("\n"),
          taskId: event.waveId,
          status: event.status,
          provenance: [],
          createdAt: new Date().toISOString(),
        });
        void channel.sendCard(summaryCard).catch(() => {
          // Best-effort wave summary delivery.
        });
      }
      return;
    }
    if (event.type === "progress") {
      if (options.onProgress) {
        options.onProgress(event);
      } else if (!options.output) {
        const icon = PROGRESS_ICONS[event.kind];
        process.stdout.write(`[progress:${event.taskId}] ${icon} ${event.text}\n`);
      }
      return;
    }
    if (event.type === "block" && event.blockKind === "need_input") {
      void router.tryAutoAnswerNeedInput(event).catch((err) => {
        void channel.sendCard(
          makeSystemCard("Auto-Answer Error", err instanceof Error ? err.message : String(err)),
        );
      });
      return;
    }
    if (event.type === "exit") {
      const taskRecord = supervisor.getTask(event.taskId);
      const taskStatus = taskRecord?.status;
      const taskGoal = taskRecord?.goal;
      const outcome = mapExitEventToRouteOutcome(event, taskStatus);
      const originalSpec =
        dispatchedSpecs.get(event.taskId) ?? supervisor.getTaskSpec(event.taskId);
      dispatchedSpecs.delete(event.taskId);
      const waveId = event.waveId ?? taskRecord?.waveId ?? originalSpec?.waveId;
      const waveRecord = waveId ? supervisor.getWave(waveId) : undefined;
      const wakeMode = taskRecord?.wakeMode ?? originalSpec?.wakeMode ?? waveRecord?.wakeMode;
      const isWaveAll = Boolean(waveId && wakeMode === "all");
      const waveIndex = taskRecord?.waveIndex ?? originalSpec?.waveIndex;
      const exitReason = computeExitReason(event);
      const isCancelledOrInterrupted = outcome === "cancelled" || outcome === "interrupted";
      const callbackEnabled = canRunWorkerCompletionCallback() && !isCancelledOrInterrupted;
      const buildWaveUpdate = (): WorkerCompletionUpdateWithWave => {
        const base = buildWorkerCompletionUpdate(
          event,
          outcome,
          exitReason,
          taskGoal,
        ) as WorkerCompletionUpdateWithWave;
        if (waveIndex !== undefined) {
          base.waveIndex = waveIndex;
        }
        return base;
      };
      router.recordSupervisorExit(event.taskId, outcome, {
        workerKind: event.workerKind,
        latencyMs: event.durationMs,
        reason: exitReason,
      });
      if (event.workerKind === "dreaming") {
        const dreamRecord = findDreamRunFromExit(memory, event);
        if (dreamRecord) {
          router.notifyDreamCompleted(dreamRecord);
          return;
        }
        const decision = router.calm.shouldSurfaceBackgroundEvent({
          kind: "dreaming",
          status: outcome,
          error: outcome === "failed" ? exitReason : undefined,
        });
        if (decision.surface || outcome === "failed") {
          void channel.sendCard(
            LayeredCardSchema.parse({
              id: randomUUID(),
              kind: "memory",
              title: "Dreaming Failed",
              body: `Task ${event.taskId} exited without a dream run artifact (${outcome}): ${exitReason}`,
              taskId: event.taskId,
              status: outcome === "failed" ? "failed" : outcome,
              provenance: [],
              createdAt: new Date().toISOString(),
            }),
          );
        }
        return;
      }
      if (isWaveAll && waveId) {
        // Record update immediately so a concurrent wave_settled never misses this task's receipt.
        storeWaveUpdate(waveId, buildWaveUpdate());
      }
      if (
        event.receipt &&
        !isCancelledOrInterrupted &&
        (event.receipt.verification.passed ||
          (originalSpec !== undefined && event.receipt.status === "completed"))
      ) {
        const receipt = event.receipt;
        const suppressRaw = callbackEnabled || isWaveAll;
        if (suppressRaw) {
          suppressRawExitDepth += 1;
        }
        let verifyPromise: ReturnType<typeof router.verifyReceiptWithRework>;
        try {
          verifyPromise = router.verifyReceiptWithRework(
            receipt,
            originalSpec && !receipt.verification.passed ? { originalSpec } : undefined,
          );
        } finally {
          if (suppressRaw) {
            suppressRawExitDepth -= 1;
          }
        }
        void verifyPromise
          .then((res) => {
            if (res.reworkTaskId && originalSpec) {
              dispatchedSpecs.set(res.reworkTaskId, {
                ...originalSpec,
                taskId: res.reworkTaskId,
                ...(waveId ? { waveId } : {}),
                ...(wakeMode ? { wakeMode } : {}),
                ...(waveIndex !== undefined ? { waveIndex } : {}),
              });
            }
            const isReworking =
              res.needsRework && Boolean(res.reworkTaskId || res.reworkMessageSent);
            if (isReworking) {
              if (isWaveAll && waveId) {
                recordWaveTaskHistory(waveId, event.taskId);
                if (res.reworkTaskId) {
                  waveUpdates.get(waveId)?.delete(event.taskId);
                  recordWaveTaskHistory(waveId, res.reworkTaskId);
                  supervisor.ackTaskSettled(event.taskId, {
                    replacedByTaskId: res.reworkTaskId,
                  });
                } else {
                  supervisor.ackTaskSettled(event.taskId);
                }
              }
              return;
            }
            if (isWaveAll && waveId) {
              supervisor.ackTaskSettled(event.taskId);
              return;
            }
            if (callbackEnabled) {
              completionCoalescer.enqueue(
                "cli",
                buildWorkerCompletionUpdate(event, outcome, exitReason, taskGoal),
              );
            }
          })
          .catch((err) => {
            if (isWaveAll && waveId) {
              supervisor.ackTaskSettled(event.taskId);
              return;
            }
            if (callbackEnabled) {
              completionCoalescer.enqueue(
                "cli",
                buildWorkerCompletionUpdate(event, outcome, exitReason, taskGoal),
              );
              return;
            }
            void channel.sendCard(
              makeSystemCard(
                "Receipt Verification Error",
                err instanceof Error ? err.message : String(err),
              ),
            );
          });
        return;
      }
      if (isWaveAll && waveId) {
        supervisor.ackTaskSettled(event.taskId);
        return;
      }
      if (callbackEnabled) {
        completionCoalescer.enqueue(
          "cli",
          buildWorkerCompletionUpdate(event, outcome, exitReason, taskGoal),
        );
        return;
      }
    }
    // Note: router.socketEventToCards already applies router.calm.shouldNotifyState on "state" events.
    router.socketEventToCards(event);
  });
  await socketClient.connect();

  const sednaRunner = new SednaRunner();

  const ctx: CliContext = {
    options,
    channel,
    memory,
    supervisor,
    router,
    attentionRouter,
    dreamGenerator,
    cronScheduler,
    reminderService,
    tern,
    sednaRunner,
    dataDir,
    repoRoot,
    dispatchedSpecs,
    get dreamScheduler() {
      return dreamScheduler;
    },
  };

  async function handleLine(rawLine: string): Promise<boolean> {
    dreamScheduler.recordUserActivity();
    const line = rawLine.trim();
    if (!line) return true;

    if (line === "/quit" || line === "/exit") {
      await channel.sendCard(makeSystemCard("Goodbye", "Shutting down CLI session."));
      return false;
    }

    if (
      await handleAskCommand(line, {
        memory,
        sendCard: (card) => channel.sendCard(card),
        access: { allowed: true },
      })
    ) {
      return true;
    }

    if (
      await handleSharedSlashCommand(line, {
        memory,
        supervisor,
        attentionRouter,
        dataDir,
        repoRoot,
        sendCard: (card) => channel.sendCard(card),
        getPromptBudgetBody: () => formatPromptBudgetBody(router),
      })
    ) {
      return true;
    }

    if (await handleCliTaskCommand(ctx, line)) {
      return true;
    }

    if (await handleCliLookupCommand(ctx, line)) {
      return true;
    }

    if (await handleCliDreamCommand(ctx, line)) {
      return true;
    }

    if (await handleCliAdminCommand(ctx, line)) {
      return true;
    }

    if (!options.routerBackend && !hasConfiguredLlmKey()) {
      await channel.sendCard(
        makeSystemCard(
          "No LLM API Key Configured",
          "Set DEEPSEEK_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY for natural-language Router triage.\nYou can still use /doctor, /slots, /recap, /cost [today|7d|30d], /trace <id>, /center [refresh|reset], /evo [skills|approve <slug>|disable <slug>|memory-ci], /draft [list|approve <id>|dismiss <id>], /recipes [list|materialize <slug>], /mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>], /tasks, /cancel-wave <waveId>, /worktrees [prune [--force]], /merge <taskId> [--strategy=squash|ff-only|merge], /discard <taskId>, /routes [limit], /dream, /cron, /remind <when> <msg>, /reminders [--all], /prompt-budget, /obelisk <query>, /resume <taskId> [answer...], /msg <id> <text>, /inspect <id>, /tern (/herdr), /sedna, /ledger <query>, /dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <goal>, and /quit.",
        ),
      );
      return true;
    }

    try {
      await router.handleMessage(line);
    } catch (err) {
      await channel.sendCard(
        makeSystemCard("Router Error", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  async function close(): Promise<void> {
    completionCoalescer.close();
    waveUpdates.clear();
    waveTaskIdHistory.clear();
    cronScheduler.stop();
    dreamScheduler.stop();
    await router.dispose();
    await socketClient.close();
    await supervisor.stop();
    reminderService.close();
    cronScheduler.close();
    memory.close();
  }

  return {
    memory,
    supervisor,
    router,
    dreamScheduler,
    cronScheduler,
    reminderService,
    startupCatchUpPromise,
    socketClient,
    channel,
    handleLine,
    close,
  };
}

export async function runCli(options: CliChannelOptions = {}): Promise<void> {
  const runtime = await createCliRuntime({
    enableDreamScheduler: true,
    enableCronScheduler: true,
    ...options,
  });

  if (!hasConfiguredLlmKey()) {
    await runtime.channel.sendCard(
      makeSystemCard(
        "Personal Agent CLI (Offline Triage Mode)",
        "No LLM API key detected (DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY).\nCommands available: /doctor, /slots, /recap, /graph <entity>, /cost [today|7d|30d], /trace <id>, /eval [status|run|failures], /digest [flush], /undo [list|<taskId>], /center [refresh|reset], /evo [skills|approve <slug>|disable <slug>|memory-ci], /draft [list|approve <id>|dismiss <id>], /recipes [list|materialize <slug>], /mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>], /tasks, /cancel-wave <waveId>, /worktrees [prune [--force]], /merge <taskId> [--strategy=squash|ff-only|merge], /discard <taskId>, /routes [limit], /new, /compact, /dream [status|diff|rollback|now|proposals|approve|reject], /cron [list|add|del], /remind <when> <msg>, /reminders [--all], /prompt-budget, /obelisk <query>, /approve <id>, /deny <id>, /resume <id> [answer...], /msg <id> <text>, /inspect <id>, /tern (/herdr), /sedna, /ledger <query>, /dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <goal>, /quit.",
      ),
    );
  } else {
    await runtime.channel.sendCard(
      makeSystemCard(
        "Personal Agent CLI Ready",
        "Commands: /doctor, /slots, /recap, /graph <entity>, /cost [today|7d|30d], /trace <id>, /eval [status|run|failures], /digest [flush], /undo [list|<taskId>], /center [refresh|reset], /evo [skills|approve <slug>|disable <slug>|memory-ci], /draft [list|approve <id>|dismiss <id>], /recipes [list|materialize <slug>], /mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>], /tasks, /cancel-wave <waveId>, /worktrees [prune [--force]], /merge <taskId> [--strategy=squash|ff-only|merge], /discard <taskId>, /routes [limit], /new, /compact, /dream [status|diff|rollback|now|proposals|approve|reject], /cron [list|add|del], /remind <when> <msg>, /reminders [--all], /prompt-budget, /obelisk <query>, /approve <id>, /deny <id>, /resume <id> [answer...], /msg <id> <text>, /inspect <id>, /tern (/herdr), /sedna, /ledger <query>, /dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <goal>, /quit.",
      ),
    );
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "pa> ",
  });

  rl.prompt();

  for await (const line of rl) {
    const shouldContinue = await runtime.handleLine(line);
    if (!shouldContinue) {
      break;
    }
    rl.prompt();
  }

  rl.close();
  await runtime.close();
}

const isMain =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  runCli().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
