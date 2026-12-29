#!/usr/bin/env node
import path from "node:path";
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
import type {
  CronJob,
  DreamRunRecord,
  DurableTaskRecord,
  LayeredCard,
  WorkerTaskSpec,
} from "@pa/protocol";
import {
  AttentionRouter,
  CalmGuard,
  createDeepSeekDreamPatchGenerator,
  hasConfiguredLlmKey,
  parseDailyBudgetUsd,
  parseDailyNudgeCap,
  parseMaxToolCallsPerTurn,
  parseQuietHours,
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
  TernAgentWorker,
} from "@pa/workers";
import type { ChannelInboundMessage } from "./adapter.js";
import {
  type CommandCenterAdapter,
  CommandCenterManager,
  type CommandCenterSnapshot,
} from "./command-center.js";
import { CronScheduler } from "./cron-scheduler.js";
import {
  type DaemonOptions,
  type DaemonRuntime,
  DEFAULT_WEBHOOK_PORT,
  type FeishuTargetContext,
  parsePort,
  resolveFeishuOptions,
  resolveTelegramOptions,
} from "./daemon-config.js";
import type {
  DaemonContext,
  HerdrRoleMeta,
  InboundContext,
  ReplyTarget,
  RouterFactoryContext,
  ThinRouterWithWaveCompletion,
  WorkerCompletionOptions,
  WorkerCompletionUpdateWithWave,
} from "./daemon-context.js";
import { executeDaemonCronJob } from "./daemon-cron.js";
import { handleDaemonSupervisorEvent } from "./daemon-events.js";
import { handleDaemonInboundMessage } from "./daemon-inbound.js";
import { createDaemonRouter } from "./daemon-router-factory.js";
import { buildDaemonWebhookOptions } from "./daemon-webhook.js";
import {
  buildRestartLimitCard,
  handleRecoveredResume,
  hydrateReplyBindings,
} from "./durable-recovery.js";
import { FeishuAdapter } from "./feishu-adapter.js";
import {
  FEISHU_LAST_TARGET_FILENAME,
  loadFeishuLastTarget,
  saveFeishuLastTarget,
} from "./feishu-last-target.js";
import { makeSystemCard } from "./formatter.js";
import { isSuppressedImMemoryCard } from "./im-card-policy.js";
import { extractChatId, extractFeishuChatId } from "./inbound-message.js";
import { buildMissionSnapshot } from "./mission-snapshot.js";
import { TaskProgressTracker } from "./progress-tracker.js";
import { ReminderService } from "./reminder-service.js";
import { resolveCostWindowSinceIso } from "./report-format.js";
import { DEFAULT_SESSION_KEY, type RouterCreateMeta, RouterSessionPool } from "./router-pool.js";
import { loadDotEnv, resolveSessionDirs } from "./runtime-env.js";
import { formatSettledInterruptedWavesCard } from "./task-format.js";
import { TelegramAdapter } from "./telegram-adapter.js";
import {
  startBrowserSyncJob,
  startQqSyncJob,
  startVaultEmbeddingBackfillJob,
} from "./vault-sync-jobs.js";
import { DEFAULT_WEBHOOK_HOST, SednaWebhookServer } from "./webhook-server.js";
import {
  buildWorkerCompletionFallbackCard,
  createWorkerCompletionCoalescer,
} from "./worker-completion.js";

export {
  type DaemonFeishuOptions,
  type DaemonOptions,
  type DaemonRuntime,
  type DaemonTelegramOptions,
  type FeishuTargetContext,
} from "./daemon-config.js";
export {
  loadFeishuLastTarget,
  saveFeishuLastTarget,
} from "./feishu-last-target.js";
export {
  buildMissionSnapshot,
} from "./mission-snapshot.js";

export {
  formatCostSummary,
  formatDigestItems,
  formatDraftList,
  formatDreamEvalResult,
  formatEvalSummary,
  formatGraphEntity,
  formatMissionStatus,
  formatRecipeList,
  formatSkillList,
  formatTraceSpans,
  formatUndoList,
  formatUndoResult,
  type MissionStatusInput,
  parseCostWindow,
  resolveCostWindowSinceIso,
} from "./cli.js";

const MAX_MESSAGE_SESSION_ALIASES = 500;

export async function createDaemonRuntime(options: DaemonOptions = {}): Promise<DaemonRuntime> {
  loadDotEnv(process.cwd());

  const log = options.logger ?? (() => {});
  const dataDir = options.dataDir ?? path.resolve(process.cwd(), "data");
  const dbPath = options.dbPath ?? path.join(dataDir, "memory.db");
  const l0Dir = options.l0Dir ?? path.join(dataDir, "l0");
  const socketPath = options.socketPath ?? defaultSocketPath("pa-daemon");
  const supervisorStorePath = path.join(dataDir, "supervisor.db");
  const cronDbPath = path.join(dataDir, "cron.db");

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
  void memory.l1.backfillEmbeddings(200).catch((err) => {
    log(`embedding backfill error: ${err instanceof Error ? err.message : String(err)}`);
  });
  const dreamGenerator = options.dreamGenerator ?? createDeepSeekDreamPatchGenerator();
  const tern = new TernAdapter();
  const taskReplyTargets = new Map<string, ReplyTarget>();
  const taskFeishuTargets = new Map<string, FeishuTargetContext>();
  const taskEpochs = new Map<string, number>();
  const taskSessionKeys = new Map<string, string>();

  const supervisor: TaskSupervisor = new TaskSupervisor({
    socketPath,
    ledger: memory.l3,
    tern,
    storePath: supervisorStorePath,
    artifactDir: path.join(dataDir, "artifacts"),
    onRecoveredResume: async (record, payload): Promise<void> => {
      await handleRecoveredResume(
        {
          durableStore: supervisor.durableStore,
          dispatch: (spec, opts) => supervisor.dispatch(spec, opts),
          taskFeishuTargets,
          taskSessionKeys,
          taskReplyTargets,
          log,
        },
        record,
        payload,
      );
    },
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
      onSessionFileReady: (taskId, sessionFile) => {
        supervisor.durableStore?.updateTaskSessionFile(taskId, sessionFile);
      },
    }),
  );
  supervisor.registerRunner(
    "headless",
    new HeadlessWorker({ artifactDir: path.join(dataDir, "artifacts"), dataBoundary }),
  );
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

  const recovered = supervisor.recover();
  await supervisor.start();

  const repoRoot = options.repoRoot?.trim() || undefined;
  if (repoRoot) {
    try {
      const worktrees = await supervisor.listWorktrees(repoRoot);
      const orphans = worktrees.filter((wt) => wt.state === "orphan");
      if (orphans.length > 0) {
        log(
          `warning: found ${orphans.length} orphan worktree(s) in ${repoRoot}: ${orphans.map((o) => o.worktreePath).join(", ")} (run /worktrees prune to clean up)`,
        );
      }
    } catch (err) {
      log(
        `warning: failed to inspect worktrees in ${repoRoot}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const telegramOpts = resolveTelegramOptions(options.telegram);
  const feishuOpts = resolveFeishuOptions(options.feishu);
  const resolvedDialogueCardMode =
    feishuOpts?.dialogueCardMode ??
    (process.env.PA_DAEMON_DIALOGUE_CARD_DEFAULT === "1"
      ? process.env.PA_FEISHU_DIALOGUE_CARD !== "0"
      : undefined);

  const telegram = telegramOpts
    ? new TelegramAdapter({
        config: {
          botToken: telegramOpts.botToken,
          allowedChatIds: telegramOpts.allowedChatIds,
          webhookUrl: telegramOpts.webhookUrl,
          webhookSecret: telegramOpts.webhookSecret,
          pollingIntervalMs: telegramOpts.pollingIntervalMs,
        },
        fetchImpl: telegramOpts.fetchImpl,
        defaultChatId: telegramOpts.defaultChatId,
        apiBaseUrl: telegramOpts.apiBaseUrl,
      })
    : null;

  const feishu = feishuOpts
    ? new FeishuAdapter({
        config: {
          appId: feishuOpts.appId,
          appSecret: feishuOpts.appSecret,
          verificationToken: feishuOpts.verificationToken,
          encryptKey: feishuOpts.encryptKey,
          webhookPath: feishuOpts.webhookPath,
          connectionMode: feishuOpts.connectionMode,
        },
        fetchImpl: feishuOpts.fetchImpl,
        defaultReceiveId: feishuOpts.defaultReceiveId,
        receiveIdType: feishuOpts.receiveIdType,
        apiBaseUrl: feishuOpts.apiBaseUrl,
        mediaDir: path.join(dataDir, "feishu-media"),
        ...(feishuOpts.outboundImages !== undefined
          ? { outboundImages: feishuOpts.outboundImages }
          : {}),
        ...(resolvedDialogueCardMode !== undefined
          ? { dialogueCardMode: resolvedDialogueCardMode }
          : {}),
        ...(feishuOpts.replyInThreadMode !== undefined
          ? { replyInThreadMode: feishuOpts.replyInThreadMode }
          : {}),
        wsClientFactory: feishuOpts.wsClientFactory,
        onError: (ctx, err) => {
          log(`feishu error (${ctx}): ${err instanceof Error ? err.message : String(err)}`);
        },
        logger: log,
      })
    : null;

  let lastPersistedFeishuReceiveId: string | undefined;
  if (feishu && !feishuOpts?.defaultReceiveId) {
    const saved = loadFeishuLastTarget(dataDir);
    if (saved) {
      feishu.setLastReceiveId(saved.receiveId);
      lastPersistedFeishuReceiveId = saved.receiveId;
      log(`feishu hydrated lastReceiveId from ${FEISHU_LAST_TARGET_FILENAME}`);
    }
  }
  const enrichHerdrEvent = <T extends { taskId: string; workerKind: string } & HerdrRoleMeta>(
    event: T,
    taskRecord?: HerdrRoleMeta,
  ): T => {
    if (event.workerKind !== "herdr" || !taskRecord) {
      return event;
    }
    if (
      (event.herdrAgent !== undefined || taskRecord.herdrAgent === undefined) &&
      (event.herdrOverflowFrom !== undefined || taskRecord.herdrOverflowFrom === undefined) &&
      (event.herdrOverflowReason !== undefined || taskRecord.herdrOverflowReason === undefined)
    ) {
      return event;
    }
    return {
      ...event,
      ...(event.herdrAgent === undefined && taskRecord.herdrAgent !== undefined
        ? { herdrAgent: taskRecord.herdrAgent }
        : {}),
      ...(event.herdrOverflowFrom === undefined && taskRecord.herdrOverflowFrom !== undefined
        ? { herdrOverflowFrom: taskRecord.herdrOverflowFrom }
        : {}),
      ...(event.herdrOverflowReason === undefined && taskRecord.herdrOverflowReason !== undefined
        ? { herdrOverflowReason: taskRecord.herdrOverflowReason }
        : {}),
    };
  };

  const getRouterEpoch = (routerInstance: unknown): number | undefined => {
    if (!routerInstance || typeof routerInstance !== "object") {
      return undefined;
    }
    if (
      "getAsyncDeliveryEpoch" in routerInstance &&
      typeof (routerInstance as { getAsyncDeliveryEpoch?: unknown }).getAsyncDeliveryEpoch ===
        "function"
    ) {
      const value = (
        routerInstance as { getAsyncDeliveryEpoch: () => unknown }
      ).getAsyncDeliveryEpoch();
      return typeof value === "number" ? value : undefined;
    }
    return undefined;
  };

  const MAX_SETTLED_WAVES = 200;
  const waveReplyTargets = new Map<string, ReplyTarget>();
  const waveFeishuTargets = new Map<string, FeishuTargetContext>();
  const waveEpochs = new Map<string, number>();
  const waveSessionKeys = new Map<string, string>();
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

  const withBatchHint = (card: LayeredCard, waveId?: string): LayeredCard => {
    if (!waveId || card.body.includes(waveId)) {
      return card;
    }
    return {
      ...card,
      body: `${card.body}\n\n所属批次：${waveId}`,
    };
  };
  const activeInboundContextBySession = new Map<string, InboundContext>();

  const telegramHasDefaultTarget = Boolean(telegramOpts?.defaultChatId);
  const progressTracker =
    feishu && process.env.PA_STREAM_PROGRESS !== "0"
      ? new TaskProgressTracker({
          headlessInitialDelayMs: 1200,
          sendCard: async (card, taskId) => {
            const boundTarget = taskId
              ? (waveFeishuTargets.get(taskId) ?? taskFeishuTargets.get(taskId))
              : undefined;
            if (boundTarget) {
              return feishu.sendCardWithId(card, boundTarget.receiveId, boundTarget);
            }
            const fallbackReceiveId = feishu.getLastReceiveId() ?? feishuOpts?.defaultReceiveId;
            if (!fallbackReceiveId) {
              return undefined;
            }
            return feishu.sendCardWithId(card, fallbackReceiveId);
          },
          updateCard: async (messageId, card) => {
            await feishu.updateCard(messageId, card);
          },
          onError: (err) => {
            log(`progress tracker error: ${err instanceof Error ? err.message : String(err)}`);
          },
        })
      : null;

  async function broadcastToIm(card: LayeredCard): Promise<void> {
    if (isSuppressedImMemoryCard(card)) {
      return;
    }
    const sends: Promise<void>[] = [];
    if (telegram && telegramHasDefaultTarget) {
      sends.push(
        telegram.sendCard(card).catch((err) => {
          log(`Telegram broadcast error: ${err instanceof Error ? err.message : String(err)}`);
        }),
      );
    }
    const feishuTarget = feishuOpts?.defaultReceiveId ?? feishu?.getLastReceiveId();
    if (feishu && feishuTarget) {
      sends.push(
        feishu.sendCard(card, feishuTarget).catch((err) => {
          log(`Feishu broadcast error: ${err instanceof Error ? err.message : String(err)}`);
        }),
      );
    }
    if (sends.length > 0) {
      await Promise.all(sends);
    }
  }

  function shouldSuppressExitCardOnIm(
    card: LayeredCard,
    opts: { hadLiveCard: boolean; isFastHeadlessSuccess: boolean; callbackEnabled: boolean },
  ): boolean {
    if (isSuppressedImMemoryCard(card)) {
      return true;
    }
    if (!progressTracker || card.kind !== "task") {
      return false;
    }
    const hasTrackedLiveCard =
      opts.hadLiveCard || (card.taskId ? progressTracker.hasMessage(card.taskId) : false);
    if (hasTrackedLiveCard) {
      return true;
    }
    if (
      opts.callbackEnabled &&
      opts.isFastHeadlessSuccess &&
      card.status !== "failed" &&
      card.status !== "blocked"
    ) {
      return true;
    }
    return false;
  }

  async function broadcastCard(card: LayeredCard): Promise<void> {
    options.onCard?.(card);
    await broadcastToIm(card);
  }

  const canRunWorkerCompletionCallback = (): boolean =>
    Boolean(options.enableWorkerCompletionCallback ?? true) &&
    (Boolean(options.routerBackend) || hasConfiguredLlmKey());

  const dailyBudgetUsd = parseDailyBudgetUsd(process.env);
  const maxToolCallsPerTurn = parseMaxToolCallsPerTurn(process.env);
  const calmGuard =
    options.calmGuard ??
    new CalmGuard({
      ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
      maxToolCallsPerTurn,
    });
  const attentionRouter =
    options.attentionRouter ??
    new AttentionRouter({
      calmGuard,
      quietHours: parseQuietHours(process.env.PA_QUIET_HOURS),
      dailyNudgeCap: parseDailyNudgeCap(process.env.PA_DAILY_NUDGE_CAP),
      getSourceWeight: (src) => memory.digestQueue.getSourceWeight(src),
    });
  const missionListeners = new Set<(event: string, data: unknown) => void>();
  const emitMissionEvent = (event: string, data: unknown): void => {
    for (const listener of missionListeners) {
      try {
        listener(event, data);
      } catch {
        // Non-fatal: SSE listener errors must not disrupt daemon operations.
      }
    }
  };
  const buildCommandCenterSnapshot = (): CommandCenterSnapshot => {
    const active = supervisor
      .listTasks()
      .filter((t) => t.status === "running" || t.status === "blocked" || t.status === "queued");
    const telemetrySummary = memory.telemetry.summarize({
      sinceIso: resolveCostWindowSinceIso("today"),
    });
    return {
      activeTasks: active.length,
      activeTaskTitles: active.slice(0, 5).map((t) => t.goal),
      pendingDrafts: memory.drafts
        .listDrafts({ status: "pending", limit: 10 })
        .map((d) => ({ id: d.id, title: d.title })),
      pendingDigestCount: memory.digestQueue.listPending(100).length,
      todaySpendUsd: telemetrySummary.totalCostUsd,
      cacheHitRate: telemetrySummary.cacheHitRate,
      muteUntil: attentionRouter.getMuteUntil(),
      activeSkillCount: memory.skills.listSkills({ status: "active", limit: 200 }).length,
      updatedAt: new Date().toISOString(),
    };
  };
  const commandCenterAdapter: CommandCenterAdapter | null =
    options.commandCenterAdapter !== undefined
      ? options.commandCenterAdapter
      : feishu
        ? {
            sendCardWithId: async (card, receiveId) => {
              const id = await feishu.sendCardWithId(card, receiveId);
              return id ?? null;
            },
            updateCard: async (messageId, card) => {
              await feishu.updateCard(messageId, card);
            },
          }
        : null;
  const commandCenter = new CommandCenterManager({
    dataDir,
    getSnapshot: buildCommandCenterSnapshot,
    adapter: commandCenterAdapter,
    defaultReceiveId: () => feishuOpts?.defaultReceiveId ?? feishu?.getLastReceiveId(),
  });
  const scheduleCommandCenterRefresh = (): void => {
    try {
      commandCenter.scheduleRefresh();
    } catch {
      // Non-fatal: dashboard refresh scheduling must never interrupt daemon flows.
    }
  };
  let dreamScheduler!: DreamScheduler;

  const cronScheduler = new CronScheduler({
    dbPath: cronDbPath,
    onTrigger: (job) => executeCronJob(job),
    pollIntervalMs: options.cronPollIntervalMs,
  });

  const reminderService = new ReminderService({
    cronScheduler,
    popupRunner: options.popupRunner,
    onCard: (card, cardOpts) => {
      options.onCard?.(card);
      if (cardOpts?.syncFeishu !== false) {
        return broadcastToIm(card);
      }
      return undefined;
    },
  });

  const activeNeedInputTaskIds = new Map<string, number>();
  const activeRouters = new Set<ThinRouter>();
  const disposedRouters = new WeakSet<ThinRouter>();
  const pendingRouterDisposals = new Set<Promise<void>>();
  const messageSessionAliases = new Map<string, string>();
  let suppressingPooledDreamCards = false;

  const recordMessageSessionAlias = (id: string | undefined, sessionKey: string): void => {
    const trimmed = id?.trim();
    if (!trimmed) {
      return;
    }
    if (messageSessionAliases.get(trimmed) === sessionKey) {
      return;
    }
    messageSessionAliases.delete(trimmed);
    messageSessionAliases.set(trimmed, sessionKey);
    while (messageSessionAliases.size > MAX_MESSAGE_SESSION_ALIASES) {
      const oldest = messageSessionAliases.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      messageSessionAliases.delete(oldest);
    }
  };

  const hasActiveTaskForSession = (sessionKey: string): boolean => {
    for (const key of taskSessionKeys.values()) {
      if (key === sessionKey) {
        return true;
      }
    }
    for (const key of waveSessionKeys.values()) {
      if (key === sessionKey) {
        return true;
      }
    }
    return false;
  };

  const disposeRouter = (targetRouter: ThinRouter): Promise<void> => {
    if (disposedRouters.has(targetRouter)) {
      return Promise.resolve();
    }
    disposedRouters.add(targetRouter);
    activeRouters.delete(targetRouter);
    const p = targetRouter.dispose().catch((err) => {
      log(`router dispose error: ${err instanceof Error ? err.message : String(err)}`);
    });
    pendingRouterDisposals.add(p);
    void p.finally(() => {
      pendingRouterDisposals.delete(p);
    });
    return p;
  };

  const routerFactoryContext: RouterFactoryContext = {
    taskReplyTargets,
    taskFeishuTargets,
    taskEpochs,
    taskSessionKeys,
    waveReplyTargets,
    waveFeishuTargets,
    waveEpochs,
    waveSessionKeys,
    waveUpdates,
    waveTaskIdHistory,
    settledWaveIds,
    dispatchedSpecs,
    activeNeedInputTaskIds,
    recordWaveTaskHistory,
    options,
    log,
    memory,
    supervisor,
    reminderService,
    calmGuard,
    dailyBudgetUsd,
    maxToolCallsPerTurn,
    progressTracker,
    activeInboundContextBySession,
    activeRouters,
    broadcastToIm,
    withBatchHint,
    getRouterEpoch,
    get dreamScheduler() {
      return dreamScheduler;
    },
    get suppressingPooledDreamCards() {
      return suppressingPooledDreamCards;
    },
  };
  const createRouterForSession = (
    sessionKey: string,
    sessionDir?: string,
    meta?: RouterCreateMeta,
  ): ThinRouter => createDaemonRouter(routerFactoryContext, sessionKey, sessionDir, meta);

  const routerPool = new RouterSessionPool({
    createRouter: createRouterForSession,
    baseSessionDir: routerSessionDir,
    canEvict: (sessionKey) => !hasActiveTaskForSession(sessionKey),
    onEvict: (_sessionKey, evictedRouter) => {
      void disposeRouter(evictedRouter);
    },
  });
  const router = routerPool.getDefault();

  const notifyAllRoutersDreamCompleted = (
    record: DreamRunRecord,
  ): ReturnType<ThinRouter["notifyDreamCompleted"]> => {
    const defaultResult = router.notifyDreamCompleted(record);
    suppressingPooledDreamCards = true;
    try {
      for (const pooledRouter of routerPool.listRouters()) {
        if (pooledRouter === router) {
          continue;
        }
        pooledRouter.notifyDreamCompleted(record);
      }
    } finally {
      suppressingPooledDreamCards = false;
    }
    return defaultResult;
  };

  const getRouterForTask = (taskId: string): ThinRouter => {
    const sessionKey = taskSessionKeys.get(taskId) ?? DEFAULT_SESSION_KEY;
    return routerPool.get(sessionKey) ?? router;
  };

  const runOnSessionQueue = <T>(
    sessionKey: string,
    ctx: InboundContext | null,
    fn: (sessionRouter: ThinRouter) => Promise<T>,
  ): Promise<T> =>
    routerPool.runOnSessionQueue(sessionKey, async (sessionRouter) => {
      if (ctx) {
        activeInboundContextBySession.set(sessionKey, ctx);
      } else {
        activeInboundContextBySession.delete(sessionKey);
      }
      try {
        return await fn(sessionRouter);
      } finally {
        activeInboundContextBySession.delete(sessionKey);
      }
    });

  async function deliverWorkerCompletionBatch(
    sessionKey: string,
    sendFn: ReplyTarget,
    batch: WorkerCompletionUpdate[],
    completionOptions?: WorkerCompletionOptions,
  ): Promise<void> {
    const sendFallback = async (): Promise<void> => {
      for (const update of batch) {
        const fallbackCard = buildWorkerCompletionFallbackCard(update);
        options.onCard?.(fallbackCard);
        try {
          await sendFn(fallbackCard);
        } catch (sendErr) {
          log(
            `worker completion fallback send error: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
          );
        }
      }
    };

    try {
      const result = await routerPool.runOnSessionQueue(sessionKey, (sessionRouter) =>
        (sessionRouter as ThinRouterWithWaveCompletion).handleWorkerCompletion(
          batch,
          completionOptions,
        ),
      );
      if (result === null) {
        // Stale session epoch (e.g. after /new) — silently skip fallback cards.
        return;
      }
      if (!result?.reply.trim()) {
        await sendFallback();
        return;
      }
      for (const card of result.cards) {
        if (isSuppressedImMemoryCard(card)) {
          continue;
        }
        try {
          await sendFn(card);
        } catch (sendErr) {
          log(
            `worker completion send error: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
          );
        }
      }
    } catch (err) {
      log(`handleWorkerCompletion error: ${err instanceof Error ? err.message : String(err)}`);
      await sendFallback();
    }
  }

  const flushBatchByEpoch = async (
    target: ReplyTarget,
    updates: WorkerCompletionUpdate[],
  ): Promise<void> => {
    const groups = new Map<
      string,
      { sessionKey: string; epoch: number | undefined; updates: WorkerCompletionUpdate[] }
    >();
    for (const update of updates) {
      const sessionKey = taskSessionKeys.get(update.taskId) ?? DEFAULT_SESSION_KEY;
      taskSessionKeys.delete(update.taskId);
      const epoch = taskEpochs.get(update.taskId);
      taskEpochs.delete(update.taskId);
      const groupKey = `${sessionKey}\0${epoch ?? ""}`;
      const existing = groups.get(groupKey);
      if (existing) {
        existing.updates.push(update);
      } else {
        groups.set(groupKey, { sessionKey, epoch, updates: [update] });
      }
    }
    for (const group of groups.values()) {
      await deliverWorkerCompletionBatch(
        group.sessionKey,
        target,
        group.updates,
        group.epoch !== undefined ? { expectedEpoch: group.epoch } : undefined,
      );
    }
  };

  const completionCoalescer = createWorkerCompletionCoalescer<ReplyTarget>({
    coalesceMs: options.workerCompletionCoalesceMs,
    onFlush: async (target, batch) => {
      if (target !== broadcastToIm) {
        await flushBatchByEpoch(target, batch);
        return;
      }
      // Late-bind targets in case a fast worker exited before handleMessage/rework recorded its reply fn.
      const grouped = new Map<ReplyTarget, WorkerCompletionUpdate[]>();
      for (const update of batch) {
        const lateTarget = taskReplyTargets.get(update.taskId);
        if (lateTarget) {
          taskReplyTargets.delete(update.taskId);
        }
        const resolved = lateTarget ?? broadcastToIm;
        const list = grouped.get(resolved);
        if (list) {
          list.push(update);
        } else {
          grouped.set(resolved, [update]);
        }
      }
      for (const [resolvedTarget, updates] of grouped) {
        await flushBatchByEpoch(resolvedTarget, updates);
      }
    },
  });

  function enqueueExitCompletion(update: WorkerCompletionUpdate): void {
    const bound = taskReplyTargets.get(update.taskId);
    if (bound) {
      taskReplyTargets.delete(update.taskId);
      completionCoalescer.enqueue(bound, update);
      return;
    }
    completionCoalescer.enqueue(broadcastToIm, update);
  }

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
    onRunComplete: (record) => {
      const res = notifyAllRoutersDreamCompleted(record);
      // router.emitCard already invoked options.onCard; only forward surfaced cards to IM.
      if (res.shouldSurface && res.card) {
        void broadcastToIm(res.card);
      }
    },
  });

  const ctx: DaemonContext = {
    taskReplyTargets,
    taskFeishuTargets,
    taskEpochs,
    taskSessionKeys,
    waveReplyTargets,
    waveFeishuTargets,
    waveEpochs,
    waveSessionKeys,
    waveUpdates,
    waveTaskIdHistory,
    settledWaveIds,
    dispatchedSpecs,
    activeNeedInputTaskIds,
    recordWaveTaskHistory,
    options,
    log,
    memory,
    supervisor,
    reminderService,
    calmGuard,
    dailyBudgetUsd,
    maxToolCallsPerTurn,
    progressTracker,
    activeInboundContextBySession,
    activeRouters,
    broadcastToIm,
    withBatchHint,
    getRouterEpoch,
    dataDir,
    repoRoot,
    tern,
    dreamGenerator,
    recovered,
    telegram,
    feishu,
    feishuOpts,
    attentionRouter,
    commandCenter,
    cronScheduler,
    router,
    routerPool,
    messageSessionAliases,
    missionListeners,
    emitMissionEvent,
    scheduleCommandCenterRefresh,
    recordMessageSessionAlias,
    notifyAllRoutersDreamCompleted,
    getRouterForTask,
    runOnSessionQueue,
    broadcastCard,
    shouldSuppressExitCardOnIm,
    canRunWorkerCompletionCallback,
    deliverWorkerCompletionBatch,
    enqueueExitCompletion,
    enrichHerdrEvent,
    markWaveSettled,
    storeWaveUpdate,
    get dreamScheduler() {
      return dreamScheduler;
    },
    get suppressingPooledDreamCards() {
      return suppressingPooledDreamCards;
    },
    get lastPersistedFeishuReceiveId() {
      return lastPersistedFeishuReceiveId;
    },
    set lastPersistedFeishuReceiveId(value) {
      lastPersistedFeishuReceiveId = value;
    },
    get webhookAddress() {
      return webhookAddress;
    },
  };

  const executeCronJob = (
    job: CronJob,
  ): Promise<void> => executeDaemonCronJob(ctx, job);

  if (options.enableCronScheduler) {
    cronScheduler.start(options.cronPollIntervalMs);
  }

  let startupCatchUpPromise: Promise<DreamRunRecord | null> | undefined;
  if (options.enableDreamScheduler) {
    dreamScheduler.start();
    if (options.dreamGenerator || hasConfiguredLlmKey()) {
      startupCatchUpPromise = dreamScheduler.runStartupCatchUp().catch((err) => {
        log(`startup dream catch-up error: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
    }
  }

  const handleInboundMessage = (
    message: ChannelInboundMessage,
    reply: (card: LayeredCard) => Promise<void>,
    meta?: { feishuReceiveId?: string; feishuTarget?: FeishuTargetContext },
  ): Promise<void> => handleDaemonInboundMessage(ctx, message, reply, meta);

  if (telegram) {
    telegram.onMessage((msg) => {
      const chatId = extractChatId(msg);
      return handleInboundMessage(msg, (card) => telegram.sendCard(card, chatId));
    });
  }

  if (feishu) {
    feishu.onMessage(async (msg) => {
      const replyTarget =
        feishuOpts?.receiveIdType === "open_id" && msg.senderId !== "unknown"
          ? msg.senderId
          : extractFeishuChatId(msg);
      const messageId =
        typeof msg.metadata?.messageId === "string" && msg.metadata.messageId.length > 0
          ? msg.metadata.messageId
          : undefined;
      const rootId =
        typeof msg.metadata?.rootId === "string" && msg.metadata.rootId.length > 0
          ? msg.metadata.rootId
          : undefined;
      const threadId =
        typeof msg.metadata?.threadId === "string" && msg.metadata.threadId.length > 0
          ? msg.metadata.threadId
          : undefined;
      const chatType =
        typeof msg.metadata?.chatType === "string" && msg.metadata.chatType.length > 0
          ? msg.metadata.chatType
          : undefined;
      const feishuTarget: FeishuTargetContext | undefined = replyTarget
        ? {
            receiveId: replyTarget,
            ...(messageId ? { replyToMessageId: messageId } : {}),
            ...(rootId ? { rootId } : {}),
            ...(threadId ? { threadId } : {}),
            ...(chatType ? { chatType } : {}),
          }
        : undefined;
      log(`inbound channel=${msg.channel} len=${msg.text.length}`);
      await handleInboundMessage(
        msg,
        async (card) => {
          try {
            const outboundMessageId = await feishu.sendCardWithId(
              card,
              feishuTarget?.receiveId,
              feishuTarget,
            );
            if (outboundMessageId) {
              const aliasedKey =
                (messageId ? messageSessionAliases.get(messageId) : undefined) ??
                (rootId ? messageSessionAliases.get(rootId) : undefined) ??
                (threadId ? messageSessionAliases.get(threadId) : undefined);
              if (aliasedKey) {
                recordMessageSessionAlias(outboundMessageId, aliasedKey);
              }
            }
          } catch (err) {
            log(`feishu sendCard error: ${err instanceof Error ? err.message : String(err)}`);
          }
        },
        feishuTarget ? { feishuReceiveId: feishuTarget.receiveId, feishuTarget } : undefined,
      );
    });
  }


  const webhookSecret = options.webhookSecret ?? process.env.PA_WEBHOOK_SECRET?.trim();
  let webhookServer: SednaWebhookServer | null = null;
  let webhookAddress: { host: string; port: number } | null = null;

  if (webhookSecret) {
    const webhookHost =
      options.webhookHost ?? (process.env.PA_WEBHOOK_HOST?.trim() || DEFAULT_WEBHOOK_HOST);
    const webhookPort =
      options.webhookPort ?? parsePort(process.env.PA_WEBHOOK_PORT, DEFAULT_WEBHOOK_PORT);

    webhookServer = new SednaWebhookServer(buildDaemonWebhookOptions(ctx, {
      host: webhookHost,
      port: webhookPort,
      secret: webhookSecret,
    }));
    webhookAddress = await webhookServer.start();
  }

  const vaultSyncJobs = [
    startBrowserSyncJob({ memory, log }),
    startVaultEmbeddingBackfillJob({ memory, log }),
    startQqSyncJob({ memory, attentionRouter, broadcast: broadcastToIm, emitMissionEvent, log }),
  ];

  const socketClient = new SocketBusClient(supervisor.socketPath);
  socketClient.onEvent((event) => handleDaemonSupervisorEvent(ctx, event));
  await socketClient.connect();

  const hydratedBindingCount = hydrateReplyBindings({
    tasks: [
      ...recovered.recoveredBlocked,
      ...(recovered.parkedRestartLimit ?? []),
      ...(recovered.recoveredReviewing ?? []),
    ],
    durableStore: supervisor.durableStore,
    taskFeishuTargets,
    taskSessionKeys,
    taskReplyTargets,
    ...(feishu
      ? {
          makeFeishuReplyTarget: (target: FeishuTargetContext) => async (card: LayeredCard) => {
            await feishu.sendCardWithId(card, target.receiveId, target);
          },
        }
      : {}),
  });
  if (hydratedBindingCount > 0) {
    log(`hydrated ${hydratedBindingCount} durable reply binding(s)`);
  }

  const parkedRestartLimitTasks = recovered.parkedRestartLimit ?? [];
  const parkedRestartLimitIds = new Set(parkedRestartLimitTasks.map((t) => t.taskId));
  const nonParkedBlocked = recovered.recoveredBlocked.filter(
    (t) => !parkedRestartLimitIds.has(t.taskId),
  );
  if (nonParkedBlocked.length > 0) {
    const lines = nonParkedBlocked.map(
      (t) =>
        `- ${t.taskId} [${t.workerKind}] ${t.blockReason ?? "blocked"} — /approve ${t.taskId} | /deny ${t.taskId} | /resume ${t.taskId}`,
    );
    await broadcastCard(
      makeSystemCard(`Recovered ${nonParkedBlocked.length} Blocked Task(s)`, lines.join("\n")),
    );
  }
  for (const parkedTask of parkedRestartLimitTasks) {
    const interruptedSteps = supervisor.durableStore?.listInterruptedSteps(parkedTask.taskId);
    const circuitCard = buildRestartLimitCard(parkedTask, interruptedSteps);
    options.onCard?.(circuitCard);
    const targetReply = taskReplyTargets.get(parkedTask.taskId);
    const targetFeishu = taskFeishuTargets.get(parkedTask.taskId);
    if (targetReply) {
      await targetReply(circuitCard).catch((err) => {
        log(`restart_limit card send error: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (feishu && targetFeishu) {
      await feishu
        .sendCardWithId(circuitCard, targetFeishu.receiveId, targetFeishu)
        .catch((err) => {
          log(
            `restart_limit card feishu send error: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    } else {
      await broadcastToIm(circuitCard);
    }
  }
  for (const reviewingTask of recovered.recoveredReviewing ?? []) {
    const durableRecord = supervisor.durableStore?.getTask(reviewingTask.taskId);
    if (!durableRecord) {
      continue;
    }
    const taskRouter = getRouterForTask(reviewingTask.taskId) as ThinRouter & {
      recoverReviewingTask?: (record: DurableTaskRecord) => Promise<unknown>;
    };
    if (typeof taskRouter.recoverReviewingTask === "function") {
      try {
        void Promise.resolve(taskRouter.recoverReviewingTask(durableRecord)).catch((err) => {
          log(
            `recoverReviewingTask error (${reviewingTask.taskId}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      } catch (err) {
        log(
          `recoverReviewingTask sync error (${reviewingTask.taskId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  if (recovered.settledInterruptedWaves.length > 0) {
    await broadcastCard(
      formatSettledInterruptedWavesCard(
        recovered.settledInterruptedWaves,
        (taskId) => supervisor.getTask(taskId)?.status,
      ),
    );
  }

  const startImAdapters = options.startImAdapters ?? true;
  if (startImAdapters && telegram) {
    await telegram.start();
  }
  if (startImAdapters && feishu) {
    await feishu.start();
  }

  let stopPromise: Promise<void> | null = null;
  function stop(): Promise<void> {
    if (stopPromise) {
      return stopPromise;
    }
    stopPromise = (async () => {
      completionCoalescer.close();
      taskReplyTargets.clear();
      taskFeishuTargets.clear();
      taskEpochs.clear();
      taskSessionKeys.clear();
      waveReplyTargets.clear();
      waveFeishuTargets.clear();
      waveEpochs.clear();
      waveSessionKeys.clear();
      activeInboundContextBySession.clear();
      messageSessionAliases.clear();
      waveUpdates.clear();
      waveTaskIdHistory.clear();
      progressTracker?.close();
      commandCenter.stop();
      cronScheduler.stop();
      dreamScheduler.stop();
      for (const job of vaultSyncJobs) {
        job?.stop();
      }
      if (webhookServer) {
        await webhookServer.stop();
      }
      if (telegram) {
        await telegram.stop();
      }
      if (feishu) {
        await feishu.stop();
      }
      await socketClient.close();
      const routersToDispose = Array.from(activeRouters);
      routerPool.closeAll();
      await Promise.allSettled([
        ...routersToDispose.map((r) => disposeRouter(r)),
        ...Array.from(pendingRouterDisposals),
      ]);
      await supervisor.stop();
      reminderService.close();
      cronScheduler.close();
      memory.close();
    })();
    return stopPromise;
  }

  return {
    memory,
    supervisor,
    router,
    routerPool,
    attentionRouter,
    commandCenter,
    dreamScheduler,
    cronScheduler,
    reminderService,
    webhookServer,
    webhookAddress,
    telegram,
    feishu,
    socketClient,
    startupCatchUpPromise,
    recovery: {
      recoveredBlockedCount: recovered.recoveredBlocked.length,
      markedInterruptedCount: recovered.markedInterrupted.length,
    },
    handleInboundMessage,
    stop,
  };
}

export async function runDaemon(options: DaemonOptions = {}): Promise<DaemonRuntime> {
  loadDotEnv(process.cwd());
  const logger = options.logger ?? ((msg: string) => console.log(`[pa-daemon] ${msg}`));
  const prevDialogueCardDefault = process.env.PA_DAEMON_DIALOGUE_CARD_DEFAULT;
  process.env.PA_DAEMON_DIALOGUE_CARD_DEFAULT = "1";
  let runtime: DaemonRuntime;
  try {
    runtime = await createDaemonRuntime({
      enableDreamScheduler: true,
      alwaysSurfaceDreamCard: true,
      enableCronScheduler: true,
      startImAdapters: true,
      ...options,
      cronPollIntervalMs: options.cronPollIntervalMs ?? 5_000,
      repoRoot: options.repoRoot ?? (process.env.PA_REPO_ROOT?.trim() || process.cwd()),
      logger,
    });
  } finally {
    if (prevDialogueCardDefault === undefined) {
      delete process.env.PA_DAEMON_DIALOGUE_CARD_DEFAULT;
    } else {
      process.env.PA_DAEMON_DIALOGUE_CARD_DEFAULT = prevDialogueCardDefault;
    }
  }

  const webhookSummary = runtime.webhookAddress
    ? `listening on ${runtime.webhookAddress.host}:${runtime.webhookAddress.port}`
    : "disabled (PA_WEBHOOK_SECRET not set)";

  logger(
    [
      "started",
      `webhook=${webhookSummary}`,
      `telegram=${runtime.telegram ? "enabled" : "disabled"}`,
      `feishu=${runtime.feishu ? `enabled(${runtime.feishu.getConnectionMode()})` : "disabled"}`,
      `recoveredBlocked=${runtime.recovery.recoveredBlockedCount}`,
      `markedInterrupted=${runtime.recovery.markedInterruptedCount}`,
    ].join(" "),
  );

  return runtime;
}

const isMain =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  runDaemon()
    .then((runtime) => {
      let shuttingDown = false;
      const shutdown = (signal: NodeJS.Signals) => {
        if (shuttingDown) {
          return;
        }
        shuttingDown = true;
        console.log(`[pa-daemon] received ${signal}, shutting down...`);
        runtime
          .stop()
          .then(() => {
            process.exit(0);
          })
          .catch((err) => {
            console.error(err);
            process.exit(1);
          });
      };

      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
