#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  createEmbeddingProviderFromEnv,
  DEFAULT_DREAM_IDLE_MINUTES,
  DEFAULT_DREAM_SCHEDULE_HOUR,
  DEFAULT_DREAM_SCHEDULE_MINUTE,
  type DreamPatchGenerator,
  DreamScheduler,
  evaluateDreamPatchShadow,
  MemoryStore,
} from "@pa/memory";
import {
  AutonomyLevelSchema,
  type CardImage,
  type CronJob,
  type DreamRunRecord,
  type HerdrAgentKind,
  type HerdrOverflowReason,
  type LayeredCard,
  LayeredCardSchema,
  parseAgentRef,
  type ReceiptWorktreeSummary,
  type SednaWebhookEvent,
  type TelemetrySummary,
  type WaveStatus,
  type WaveWakeMode,
  type WorkerDoneReceipt,
  type WorkerTaskSpec,
  WorkerTaskSpecSchema,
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
  type RouterImageAttachment,
  type RouterModelBackend,
  ThinRouter,
  type WorkerCompletionUpdate,
} from "@pa/router";
import { defaultSocketPath, SocketBusClient, TaskSupervisor, TernAdapter } from "@pa/supervisor";
import {
  CuaWorker,
  DreamingWorker,
  EgoBrowserWorker,
  HeadlessWorker,
  PiWorker,
  TernAgentWorker,
} from "@pa/workers";
import { z } from "zod";
import type {
  ChannelInboundMessage,
  FeishuAdapterConfig,
  TelegramAdapterConfig,
} from "./adapter.js";
import { syncAllBrowserProfiles } from "./browser-collector.js";
import {
  buildDoctorCard,
  buildHelpCard,
  buildWorkerCompletionFallbackCard,
  buildWorkerCompletionUpdate,
  computeExitReason,
  createWorkerCompletionCoalescer,
  extractSuggestedCommand,
  findDreamRunFromExit,
  formatCancelWaveCard,
  formatCostSummary,
  formatCronJobsBody,
  formatDigestItems,
  formatDiscardResultCard,
  formatDraftList,
  formatDreamDiffBody,
  formatDreamEvalResult,
  formatDreamProposalsBody,
  formatDreamStatusBody,
  formatEvalSummary,
  formatGraphEntity,
  formatInspectBody,
  formatMergeResultCard,
  formatMissionStatus,
  formatObeliskSearchCard,
  formatPromptBudgetBody,
  formatPruneWorktreesBody,
  formatRecapBody,
  formatRecipeList,
  formatRoutesBody,
  formatSettledInterruptedWavesCard,
  formatSkillList,
  formatSlotsCard,
  formatTasksBody,
  formatTernStatusBody,
  formatTraceSpans,
  formatUndoList,
  formatUndoResult,
  formatWorktreesBody,
  loadDotEnv,
  mapExitEventToRouteOutcome,
  parseCancelWaveCommand,
  parseCostWindow,
  parseCronAddArgs,
  parseDispatchArgs,
  parseMergeCommand,
  parseRoutesLimit,
  parseWorktreesCommand,
  recordEvalFeedbackSafe,
  resolveCostWindowSinceIso,
  resolveSessionDirs,
  runOfflineRecallEvalForMemory,
} from "./cli.js";
import {
  type CommandCenterAdapter,
  CommandCenterManager,
  type CommandCenterSnapshot,
} from "./command-center.js";
import { CronScheduler } from "./cron-scheduler.js";
import {
  FeishuAdapter,
  type FeishuConnectionMode,
  type FeishuReceiveIdType,
  type FeishuReplyInThreadMode,
  type FeishuWsClientFactory,
} from "./feishu-adapter.js";
import { HeartbeatRunner } from "./heartbeat.js";
import { extractMediaFromReceipt, TaskProgressTracker } from "./progress-tracker.js";
import { syncQqViaSsh } from "./qq-ssh-collector.js";
import { normalizeQqWebhookToVaultItem, parseQqAllowlist } from "./qq-webhook.js";
import { type PopupRunner, ReminderService, runRemindCommand } from "./reminder-service.js";
import {
  DEFAULT_SESSION_KEY,
  isEphemeralSessionKey,
  type RouterCreateMeta,
  RouterSessionPool,
  resolveThreadSessionKey,
} from "./router-pool.js";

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

import { TelegramAdapter } from "./telegram-adapter.js";
import {
  DEFAULT_WEBHOOK_HOST,
  type IngestEvent,
  type QuickCapturePayload,
  SednaWebhookServer,
} from "./webhook-server.js";

const DEFAULT_WEBHOOK_PORT = 18790;
const FEISHU_LAST_TARGET_FILENAME = "feishu-last-target.json";
const MAX_MESSAGE_SESSION_ALIASES = 500;

const FeishuLastTargetSchema = z.object({
  receiveId: z.string().trim().min(1),
  updatedAt: z.string().optional(),
});

export function loadFeishuLastTarget(
  dataDir: string,
): { receiveId: string; updatedAt?: string } | null {
  const filePath = path.join(dataDir, FEISHU_LAST_TARGET_FILENAME);
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const parsed = FeishuLastTargetSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function saveFeishuLastTarget(dataDir: string, receiveId: string): void {
  const trimmed = receiveId.trim();
  if (!trimmed) {
    return;
  }
  const filePath = path.join(dataDir, FEISHU_LAST_TARGET_FILENAME);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const payload = JSON.stringify(
      { receiveId: trimmed, updatedAt: new Date().toISOString() },
      null,
      2,
    );
    fs.writeFileSync(tmpPath, `${payload}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }
}

function isDeniedResumePayload(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    "approved" in payload &&
    (payload as { approved?: unknown }).approved === false
  );
}

/**
 * Builds the loopback Mission Control snapshot including execution mode,
 * bounded Project Item summaries, and strictly aggregate-only Personal Vault stats
 * (never raw URLs, titles, excerpts, or message bodies).
 */
export function buildMissionSnapshot(params: {
  memory: MemoryStore;
  supervisor: Pick<TaskSupervisor, "listTasks">;
  attentionRouter: Pick<AttentionRouter, "getMuteUntil">;
  todayStart?: string;
}): Record<string, unknown> {
  const todayStart = params.todayStart ?? resolveCostWindowSinceIso("today");
  const vaultStats = params.memory.vault.getStats();
  const items = params.memory.items.listItems({ limit: 30 }).map((item) => ({
    slug: item.slug,
    title: item.title,
    status: item.status,
    contextBytes: Buffer.byteLength(item.contextMd, "utf8"),
    materialsCount: item.materials.length,
    deliveriesCount: item.deliveries.length,
    materials: item.materials.slice(-5),
    deliveries: item.deliveries.slice(-5),
    updatedAt: item.updatedAt,
  }));
  return {
    ok: true,
    executionMode: params.memory.items.getExecutionMode(),
    tasks: params.supervisor.listTasks(),
    drafts: params.memory.drafts.listDrafts({ limit: 50 }),
    activity: params.memory.activity.listRecent(50),
    autonomy: params.memory.activity.listAutonomySettings(),
    muteUntil: params.attentionRouter.getMuteUntil(),
    telemetry: params.memory.telemetry.summarize({ sinceIso: todayStart }),
    items,
    vault: {
      totalItems: vaultStats.totalItems,
      totalChunks: vaultStats.totalChunks,
      totalBytes: vaultStats.totalBytes,
      byDomain: { ...vaultStats.byDomain },
      byPrivacyTier: { ...vaultStats.byPrivacyTier },
      sources: vaultStats.bySource.map((src) => ({
        sourceId: src.sourceId,
        domain: src.domain,
        privacyTier: src.privacyTier,
        itemCount: src.itemCount,
        bytes: src.bytes,
        ...(src.lastSyncedAt ? { lastSyncedAt: src.lastSyncedAt } : {}),
      })),
    },
  };
}

const RouterPromptPayloadSchema = z.object({
  prompt: z.string().min(1),
});

const HeartbeatPayloadSchema = z
  .object({
    message: z.string().optional(),
  })
  .default({});

const CronWorkerDispatchPayloadSchema = WorkerTaskSpecSchema.extend({
  taskId: z.string().min(1).optional(),
  instructions: z.string().min(1).optional(),
});

export interface DaemonTelegramOptions extends TelegramAdapterConfig {
  defaultChatId?: string;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
}

export interface FeishuTargetContext {
  receiveId: string;
  replyToMessageId?: string;
  rootId?: string;
  threadId?: string;
  chatType?: string;
}

export interface DaemonFeishuOptions extends FeishuAdapterConfig {
  defaultReceiveId?: string;
  receiveIdType?: FeishuReceiveIdType;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  outboundImages?: boolean;
  dialogueCardMode?: boolean;
  replyInThreadMode?: FeishuReplyInThreadMode;
  wsClientFactory?: FeishuWsClientFactory;
}

export interface DaemonOptions {
  dataDir?: string;
  dbPath?: string;
  l0Dir?: string;
  socketPath?: string;
  repoRoot?: string;
  routerSessionDir?: string;
  workerSessionDir?: string;
  webhookHost?: string;
  webhookPort?: number;
  webhookSecret?: string;
  enableDreamScheduler?: boolean;
  alwaysSurfaceDreamCard?: boolean;
  enableCronScheduler?: boolean;
  enableWorkerCompletionCallback?: boolean;
  workerCompletionCoalesceMs?: number;
  routerBackend?: RouterModelBackend;
  startImAdapters?: boolean;
  cronPollIntervalMs?: number;
  popupRunner?: PopupRunner;
  dreamGenerator?: DreamPatchGenerator;
  calmGuard?: CalmGuard;
  attentionRouter?: AttentionRouter;
  commandCenterAdapter?: CommandCenterAdapter | null;
  telegram?: DaemonTelegramOptions;
  feishu?: DaemonFeishuOptions;
  onCard?: (card: LayeredCard) => void;
  logger?: (message: string) => void;
}

export interface DaemonRuntime {
  memory: MemoryStore;
  supervisor: TaskSupervisor;
  router: ThinRouter;
  routerPool: RouterSessionPool;
  attentionRouter: AttentionRouter;
  commandCenter: CommandCenterManager;
  dreamScheduler: DreamScheduler;
  cronScheduler: CronScheduler;
  reminderService: ReminderService;
  webhookServer: SednaWebhookServer | null;
  webhookAddress: { host: string; port: number } | null;
  telegram: TelegramAdapter | null;
  feishu: FeishuAdapter | null;
  socketClient: SocketBusClient;
  startupCatchUpPromise?: Promise<DreamRunRecord | null>;
  recovery: { recoveredBlockedCount: number; markedInterruptedCount: number };
  handleInboundMessage: (
    message: ChannelInboundMessage,
    reply: (card: LayeredCard) => Promise<void>,
    meta?: { feishuReceiveId?: string; feishuTarget?: FeishuTargetContext },
  ) => Promise<void>;
  stop: () => Promise<void>;
}

const SUPPRESSED_IM_MEMORY_TITLES: ReadonlySet<string> = new Set([
  "Memory Provenance",
  "Worker Receipt Provenance",
  "已记录",
]);

function isSuppressedImMemoryCard(card: LayeredCard): boolean {
  return card.kind === "memory" && SUPPRESSED_IM_MEMORY_TITLES.has(card.title);
}

function isNeedInputDecisionCard(card: LayeredCard): boolean {
  return (
    Boolean(card.taskId) &&
    ((card.kind === "memory" && card.title === "Auto-Answered Worker Input") ||
      (card.kind === "task" && card.title === "Task Blocked (need_input)"))
  );
}

function makeSystemCard(title: string, body: string): LayeredCard {
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "system",
    title,
    body,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    return fallback;
  }
  return parsed;
}

function parseCsvList(raw: string | undefined): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  const items = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.length > 0 ? items : undefined;
}

function extractChatId(message: ChannelInboundMessage): string | undefined {
  const chatId = message.metadata?.chatId;
  return typeof chatId === "string" && chatId.length > 0 ? chatId : undefined;
}

function extractInboundImages(message: ChannelInboundMessage): RouterImageAttachment[] {
  const raw = message.metadata?.images;
  if (!Array.isArray(raw)) {
    return [];
  }
  const images: RouterImageAttachment[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.mimeType !== "string" ||
      candidate.mimeType.length === 0 ||
      typeof candidate.data !== "string" ||
      candidate.data.length === 0
    ) {
      continue;
    }
    images.push({
      mimeType: candidate.mimeType,
      data: candidate.data,
      ...(typeof candidate.localPath === "string" ? { localPath: candidate.localPath } : {}),
      ...(typeof candidate.name === "string" ? { name: candidate.name } : {}),
    });
  }
  return images;
}

function extractFeishuChatId(message: ChannelInboundMessage): string | undefined {
  const metadataChatId = extractChatId(message);
  if (metadataChatId) {
    return metadataChatId;
  }
  if (typeof message.sessionId === "string" && message.sessionId.length > 0) {
    const stripped = message.sessionId.startsWith("feishu:")
      ? message.sessionId.slice("feishu:".length)
      : message.sessionId;
    return stripped.length > 0 ? stripped : undefined;
  }
  return undefined;
}

function parseJsonPayload(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  return JSON.parse(trimmed);
}

function resolveTelegramOptions(
  explicit: DaemonTelegramOptions | undefined,
): DaemonTelegramOptions | null {
  if (explicit) {
    return explicit;
  }
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!botToken) {
    return null;
  }
  const allowedChatIds = parseCsvList(process.env.TELEGRAM_ALLOWED_CHAT_IDS);
  const pollingIntervalRaw = process.env.TELEGRAM_POLLING_INTERVAL_MS?.trim();
  const pollingIntervalMs =
    pollingIntervalRaw && /^\d+$/.test(pollingIntervalRaw)
      ? Number.parseInt(pollingIntervalRaw, 10)
      : undefined;
  const defaultChatId =
    process.env.TELEGRAM_CHAT_ID?.trim() ||
    process.env.TELEGRAM_DEFAULT_CHAT_ID?.trim() ||
    allowedChatIds?.[0];

  return {
    botToken,
    ...(allowedChatIds ? { allowedChatIds } : {}),
    ...(pollingIntervalMs && pollingIntervalMs > 0 ? { pollingIntervalMs } : {}),
    ...(defaultChatId ? { defaultChatId } : {}),
  };
}

function resolveFeishuOptions(
  explicit: DaemonFeishuOptions | undefined,
): DaemonFeishuOptions | null {
  if (explicit) {
    return explicit;
  }
  const appId = process.env.FEISHU_APP_ID?.trim();
  const appSecret = process.env.FEISHU_APP_SECRET?.trim();
  if (!appId || !appSecret) {
    return null;
  }
  const verificationToken = process.env.FEISHU_VERIFICATION_TOKEN?.trim();
  const encryptKey = process.env.FEISHU_ENCRYPT_KEY?.trim();
  const webhookPath = process.env.FEISHU_WEBHOOK_PATH?.trim();
  const defaultReceiveId =
    process.env.FEISHU_RECEIVE_ID?.trim() || process.env.FEISHU_DEFAULT_RECEIVE_ID?.trim();
  const receiveIdTypeRaw = process.env.FEISHU_RECEIVE_ID_TYPE?.trim();
  const receiveIdType: FeishuReceiveIdType | undefined =
    receiveIdTypeRaw === "chat_id" || receiveIdTypeRaw === "open_id" ? receiveIdTypeRaw : undefined;
  const connectionModeRaw = process.env.FEISHU_CONNECTION_MODE?.trim();
  const connectionMode: FeishuConnectionMode =
    connectionModeRaw === "webhook" ? "webhook" : "websocket";
  const outboundImages =
    process.env.PA_FEISHU_OUTBOUND_IMAGES !== undefined
      ? process.env.PA_FEISHU_OUTBOUND_IMAGES !== "0"
      : undefined;
  const replyInThreadRaw = process.env.PA_FEISHU_REPLY_IN_THREAD?.trim().toLowerCase();
  const replyInThreadMode: FeishuReplyInThreadMode | undefined =
    replyInThreadRaw === "always" || replyInThreadRaw === "off" || replyInThreadRaw === "auto"
      ? replyInThreadRaw
      : undefined;

  return {
    appId,
    appSecret,
    connectionMode,
    ...(verificationToken ? { verificationToken } : {}),
    ...(encryptKey ? { encryptKey } : {}),
    ...(webhookPath ? { webhookPath } : {}),
    ...(defaultReceiveId ? { defaultReceiveId } : {}),
    ...(receiveIdType ? { receiveIdType } : {}),
    ...(outboundImages !== undefined ? { outboundImages } : {}),
    ...(replyInThreadMode ? { replyInThreadMode } : {}),
  };
}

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

  const memory = new MemoryStore({
    dbPath,
    l0Dir,
    embeddingProvider: createEmbeddingProviderFromEnv(),
  });
  void memory.l1.backfillEmbeddings(200).catch(() => {});
  const dreamGenerator = options.dreamGenerator ?? createDeepSeekDreamPatchGenerator();
  const tern = new TernAdapter();
  const supervisor = new TaskSupervisor({
    socketPath,
    ledger: memory.l3,
    tern,
    storePath: supervisorStorePath,
    artifactDir: path.join(dataDir, "artifacts"),
    onRecoveredResume: (record, payload) => {
      const denied = isDeniedResumePayload(payload);
      const summary = denied
        ? `Approval denied for recovered task ${record.taskId} (${record.workerKind}): pre-restart worker handle has expired; please re-dispatch if still needed.`
        : `Recovered blocked task ${record.taskId} (${record.workerKind}) cannot continue because its pre-restart worker handle expired after daemon restart. Please re-dispatch this task.`;
      const receipt: WorkerDoneReceipt = {
        taskId: record.taskId,
        workerKind: record.workerKind,
        status: "failed",
        summary,
        artifacts: [],
        verification: { passed: false, evidence: summary },
        fileTrails: [],
        nextActions: [`Re-dispatch ${record.taskId} if still needed.`],
      };
      log(`recovered blocked task resume rejected: ${record.taskId} (denied=${denied})`);
      // TaskSupervisor.onRecoveredResume ignores return values and only avoids marking
      // the task "completed" when the callback throws.
      throw new Error(receipt.summary);
    },
  });
  supervisor.registerRunner(
    "pi",
    new PiWorker(workerSessionDir ? { sessionDir: workerSessionDir } : {}),
  );
  supervisor.registerRunner(
    "headless",
    new HeadlessWorker({ artifactDir: path.join(dataDir, "artifacts") }),
  );
  supervisor.registerRunner("ego", new EgoBrowserWorker({ workerKind: "ego" }));
  supervisor.registerRunner("sedna", new EgoBrowserWorker({ workerKind: "sedna" }));
  supervisor.registerRunner(
    "cua",
    new CuaWorker(workerSessionDir ? { sessionDir: workerSessionDir } : {}),
  );
  supervisor.registerRunner("herdr", new TernAgentWorker({ tern }));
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

  type ReplyTarget = (card: LayeredCard) => Promise<void>;
  interface WaveDispatchedInfo {
    waveId: string;
    goal?: string;
    wakeMode: WaveWakeMode;
    taskIds: string[];
    specs: WorkerTaskSpec[];
    epoch?: number;
  }
  interface WaveCompletionMeta {
    waveId: string;
    goal?: string;
    status?: WaveStatus;
  }
  interface WorkerCompletionOptions {
    consumedTaskIds?: string[];
    waveMeta?: WaveCompletionMeta;
    expectedEpoch?: number;
  }
  type HerdrRoleMeta = {
    herdrAgent?: HerdrAgentKind;
    herdrOverflowFrom?: HerdrAgentKind;
    herdrOverflowReason?: HerdrOverflowReason;
  };
  type WorkerCompletionUpdateWithWave = WorkerCompletionUpdate & {
    waveIndex?: number;
    worktree?: ReceiptWorktreeSummary;
    telemetry?: TelemetrySummary;
    images?: CardImage[];
  } & HerdrRoleMeta;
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
  type ThinRouterOptionsWithWave = ConstructorParameters<typeof ThinRouter>[0] & {
    onWaveDispatched?: (info: WaveDispatchedInfo) => void;
    onTaskDispatched?: (
      record: Parameters<
        NonNullable<ConstructorParameters<typeof ThinRouter>[0]["onTaskDispatched"]>
      >[0],
      spec: WorkerTaskSpec,
      epoch?: number | { epoch?: number },
    ) => void;
  };
  type ThinRouterWithWaveCompletion = {
    handleWorkerCompletion: (
      updates: WorkerCompletionUpdate[],
      options?: WorkerCompletionOptions,
    ) => Promise<Awaited<ReturnType<ThinRouter["handleWorkerCompletion"]>> | null>;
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
  const taskReplyTargets = new Map<string, ReplyTarget>();
  const taskFeishuTargets = new Map<string, FeishuTargetContext>();
  const taskEpochs = new Map<string, number>();
  const taskSessionKeys = new Map<string, string>();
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

  interface InboundContext {
    reply: ReplyTarget;
    feishuTarget?: FeishuTargetContext;
    boundTaskIds: Set<string>;
  }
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
    onTrigger: executeCronJob,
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

  const createRouterForSession = (
    sessionKey: string,
    sessionDir?: string,
    meta?: RouterCreateMeta,
  ): ThinRouter => {
    const ephemeral = meta?.ephemeral ?? isEphemeralSessionKey(sessionKey);
    const persistSession = meta?.persistSession ?? !ephemeral;
    const epochRef: { router?: ThinRouter } = {};
    const routerOptions: ThinRouterOptionsWithWave = {
      memory,
      supervisor,
      reminders: reminderService,
      ...(options.routerBackend ? { backend: options.routerBackend } : {}),
      ...(sessionDir !== undefined ? { sessionDir } : {}),
      persistSession,
      calmGuard,
      ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
      maxToolCallsPerTurn,
      alwaysSurfaceDreamCard: options.alwaysSurfaceDreamCard ?? false,
      channel: "daemon",
      ...(!ephemeral
        ? {
            onActivity: () => {
              dreamScheduler?.recordUserActivity();
            },
          }
        : {}),
      onWaveDispatched: (info) => {
        waveSessionKeys.set(info.waveId, sessionKey);
        const epoch = info.epoch ?? getRouterEpoch(epochRef.router);
        if (epoch !== undefined) {
          waveEpochs.set(info.waveId, epoch);
        }
        progressTracker?.registerWave(info.waveId, {
          ...(info.goal ? { goal: info.goal } : {}),
          taskIds: info.taskIds,
          wakeMode: info.wakeMode,
        });
        for (const taskId of info.taskIds) {
          recordWaveTaskHistory(info.waveId, taskId);
          taskSessionKeys.set(taskId, sessionKey);
          if (epoch !== undefined) {
            taskEpochs.set(taskId, epoch);
          }
        }
        const activeCtx = activeInboundContextBySession.get(sessionKey);
        if (activeCtx) {
          if (!settledWaveIds.has(info.waveId)) {
            waveReplyTargets.set(info.waveId, activeCtx.reply);
            if (activeCtx.feishuTarget) {
              waveFeishuTargets.set(info.waveId, activeCtx.feishuTarget);
            }
          }
          for (const taskId of info.taskIds) {
            activeCtx.boundTaskIds.add(taskId);
            taskReplyTargets.set(taskId, activeCtx.reply);
            if (activeCtx.feishuTarget) {
              taskFeishuTargets.set(taskId, activeCtx.feishuTarget);
            }
          }
        }
      },
      onTaskDispatched: (record, spec, epochOrMeta) => {
        dispatchedSpecs.set(record.taskId, spec);
        taskSessionKeys.set(record.taskId, sessionKey);
        const callbackEpoch = typeof epochOrMeta === "number" ? epochOrMeta : epochOrMeta?.epoch;
        const epoch =
          callbackEpoch ?? (record as { epoch?: number }).epoch ?? getRouterEpoch(epochRef.router);
        if (epoch !== undefined) {
          taskEpochs.set(record.taskId, epoch);
        }
        const waveId = spec.waveId ?? record.waveId;
        if (waveId) {
          waveSessionKeys.set(waveId, sessionKey);
          if (epoch !== undefined && !waveEpochs.has(waveId)) {
            waveEpochs.set(waveId, epoch);
          }
          const waveRecord = supervisor.getWave(waveId);
          progressTracker?.registerWave(waveId, {
            ...(waveRecord?.goal ? { goal: waveRecord.goal } : { goal: spec.goal }),
            taskIds: waveRecord?.taskIds ?? [record.taskId],
            ...(spec.wakeMode || waveRecord?.wakeMode
              ? { wakeMode: spec.wakeMode ?? waveRecord?.wakeMode }
              : {}),
          });
          recordWaveTaskHistory(waveId, record.taskId);
        }
        const activeCtx = activeInboundContextBySession.get(sessionKey);
        if (activeCtx) {
          activeCtx.boundTaskIds.add(record.taskId);
          taskReplyTargets.set(record.taskId, activeCtx.reply);
          if (activeCtx.feishuTarget) {
            taskFeishuTargets.set(record.taskId, activeCtx.feishuTarget);
          }
          if (waveId && !settledWaveIds.has(waveId)) {
            waveReplyTargets.set(waveId, activeCtx.reply);
            if (activeCtx.feishuTarget) {
              waveFeishuTargets.set(waveId, activeCtx.feishuTarget);
            }
          }
        }
      },
      onCard: (card) => {
        if (suppressingPooledDreamCards && card.kind === "memory") {
          return;
        }
        options.onCard?.(card);
        if (
          card.taskId &&
          activeNeedInputTaskIds.has(card.taskId) &&
          isNeedInputDecisionCard(card)
        ) {
          const isAutoAnswer =
            card.kind === "memory" && card.title === "Auto-Answered Worker Input";
          const ownerRouter = epochRef.router;
          if (
            !isAutoAnswer ||
            !ownerRouter ||
            ownerRouter.calm.shouldSurfaceBackgroundEvent({ kind: "need_input_auto" }).surface
          ) {
            const waveId = supervisor.getTask(card.taskId)?.waveId;
            const targetReply =
              taskReplyTargets.get(card.taskId) ??
              (waveId ? waveReplyTargets.get(waveId) : undefined) ??
              broadcastToIm;
            void targetReply(withBatchHint(card, waveId)).catch((err) => {
              log(
                `need_input card send error: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
          }
        }
      },
    };
    const instance = new ThinRouter(routerOptions);
    epochRef.router = instance;
    activeRouters.add(instance);
    return instance;
  };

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

  async function executeCronJob(job: CronJob): Promise<void> {
    if (job.actionKind === "popup_reminder") {
      reminderService.triggerReminderJob(job);
      return;
    }

    const rawPayload = parseJsonPayload(job.payloadJson);

    if (job.actionKind === "heartbeat") {
      const payload = HeartbeatPayloadSchema.parse(rawPayload);
      const heartbeatFilePath = path.join(dataDir, "HEARTBEAT.md");
      if (hasConfiguredLlmKey()) {
        const hbRunner = new HeartbeatRunner({
          heartbeatFilePath,
          minIntervalMs: 0,
          evaluate: async (checklist) => {
            const prompt = [
              "Run this proactive HEARTBEAT checklist quietly.",
              "If nothing needs the user's attention right now, respond with exactly: HEARTBEAT_OK",
              "Otherwise summarize only actionable items concisely in Chinese.",
              "",
              checklist,
            ].join("\n");
            const res = await routerPool.runOnSessionQueue("system:heartbeat", (r) =>
              r.handleMessage(prompt),
            );
            return res.reply;
          },
        });
        const hbResult = await hbRunner.run().catch(() => null);
        if (hbResult?.status === "ok_silent") {
          return;
        }
        if (hbResult?.status === "alert") {
          options.onCard?.(hbResult.card);
          await broadcastToIm(hbResult.card);
          return;
        }
      }

      const tasks = supervisor.listTasks();
      const activeCount = tasks.filter(
        (t) => t.status === "running" || t.status === "blocked" || t.status === "queued",
      ).length;
      const hasBlocked = tasks.some((t) => t.status === "blocked");
      const hasFailed = tasks.some((t) => t.status === "failed");
      const heartbeatStatus = hasBlocked ? "blocked" : hasFailed ? "failed" : "ok";
      const lines = [
        `Job: ${job.name}`,
        `Timestamp: ${new Date().toISOString()}`,
        `ActiveTasks: ${activeCount}`,
      ];
      if (payload.message) {
        lines.push(`Message: ${payload.message}`);
      }
      const heartbeatCard = makeSystemCard("Daemon Heartbeat", lines.join("\n"));
      options.onCard?.(heartbeatCard);
      const decision = router.calm.shouldSurfaceBackgroundEvent({
        kind: "heartbeat",
        status: heartbeatStatus,
      });
      if (decision.surface) {
        await broadcastToIm(heartbeatCard);
      }
      return;
    }

    if (job.actionKind === "router_prompt") {
      const payload = RouterPromptPayloadSchema.parse(rawPayload);
      if (!hasConfiguredLlmKey()) {
        const skippedCard = makeSystemCard(
          `Cron Skipped (${job.name})`,
          `No LLM API key configured for router_prompt: "${payload.prompt}"`,
        );
        options.onCard?.(skippedCard);
        const decision = router.calm.shouldSurfaceBackgroundEvent({
          kind: "cron",
          status: "skipped",
        });
        if (decision.surface) {
          await broadcastToIm(skippedCard);
        }
        return;
      }
      const cronSessionKey = `system:cron:${job.id}`;
      const result = await runOnSessionQueue(cronSessionKey, null, (sessionRouter) => {
        sessionRouter.refreshMemorySnapshotIfIdle();
        return sessionRouter.handleMessage(payload.prompt);
      });
      const hasAttentionCard = result.cards.some(
        (card) => card.status === "failed" || card.status === "blocked",
      );
      const decision = router.calm.shouldSurfaceBackgroundEvent({
        kind: "cron",
        status: hasAttentionCard ? "failed" : "completed",
      });
      if (decision.surface) {
        for (const card of result.cards) {
          await broadcastToIm(card);
        }
      }
      return;
    }

    const parsedSpec = CronWorkerDispatchPayloadSchema.parse(rawPayload);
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
      const blockedCard = makeSystemCard(
        `Cron Worker Dispatch Blocked (${job.name})`,
        err instanceof Error ? err.message : String(err),
      );
      options.onCard?.(blockedCard);
      const decision = router.calm.shouldSurfaceBackgroundEvent({
        kind: "cron",
        status: "blocked",
        error: err instanceof Error ? err.message : String(err),
      });
      if (decision.surface) {
        await broadcastToIm(blockedCard);
      }
      return;
    }
    dispatchedSpecs.set(record.taskId, { ...spec, taskId: record.taskId });
    const dispatchedCard = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "task",
      title: `Cron Worker Dispatched (${job.name})`,
      body: `Dispatched ${record.taskId} [${record.workerKind}]: ${record.goal}`,
      taskId: record.taskId,
      status: record.status,
      provenance: [],
      createdAt: new Date().toISOString(),
    });
    options.onCard?.(dispatchedCard);
    const decision = router.calm.shouldSurfaceBackgroundEvent({
      kind: "cron",
      status: record.status,
    });
    if (decision.surface) {
      await broadcastToIm(dispatchedCard);
    }
  }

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

  async function handleInboundMessage(
    message: ChannelInboundMessage,
    reply: (card: LayeredCard) => Promise<void>,
    meta?: { feishuReceiveId?: string; feishuTarget?: FeishuTargetContext },
  ): Promise<void> {
    dreamScheduler.recordUserActivity();
    const line = message.text.trim();
    const images = extractInboundImages(message);
    if (!line && images.length === 0) {
      return;
    }

    const feishuReceiveId =
      meta?.feishuTarget?.receiveId ??
      meta?.feishuReceiveId ??
      (message.channel === "feishu"
        ? feishuOpts?.receiveIdType === "open_id" && message.senderId !== "unknown"
          ? message.senderId
          : (extractFeishuChatId(message) ??
            (message.senderId !== "unknown" ? message.senderId : undefined))
        : undefined);
    const metaMessageId =
      typeof message.metadata?.messageId === "string" && message.metadata.messageId.length > 0
        ? message.metadata.messageId
        : undefined;
    const metaRootId =
      meta?.feishuTarget?.rootId ??
      (typeof message.metadata?.rootId === "string" && message.metadata.rootId.length > 0
        ? message.metadata.rootId
        : undefined);
    const metaThreadId =
      meta?.feishuTarget?.threadId ??
      (typeof message.metadata?.threadId === "string" && message.metadata.threadId.length > 0
        ? message.metadata.threadId
        : undefined);
    const metaChatType =
      typeof message.metadata?.chatType === "string" && message.metadata.chatType.length > 0
        ? message.metadata.chatType
        : undefined;
    const feishuTarget: FeishuTargetContext | undefined =
      meta?.feishuTarget ??
      (feishuReceiveId
        ? {
            receiveId: feishuReceiveId,
            ...(metaMessageId ? { replyToMessageId: metaMessageId } : {}),
            ...(metaRootId ? { rootId: metaRootId } : {}),
            ...(metaThreadId ? { threadId: metaThreadId } : {}),
            ...(metaChatType ? { chatType: metaChatType } : {}),
          }
        : undefined);
    const resolvedFeishuTargetId = feishuTarget?.receiveId ?? feishuReceiveId;
    if (
      message.channel === "feishu" &&
      resolvedFeishuTargetId &&
      resolvedFeishuTargetId !== lastPersistedFeishuReceiveId
    ) {
      lastPersistedFeishuReceiveId = resolvedFeishuTargetId;
      saveFeishuLastTarget(dataDir, resolvedFeishuTargetId);
      feishu?.setLastReceiveId(resolvedFeishuTargetId);
    }

    let sessionKey: string;
    if (message.channel === "feishu" && metaRootId && messageSessionAliases.has(metaRootId)) {
      sessionKey = messageSessionAliases.get(metaRootId) ?? DEFAULT_SESSION_KEY;
      if (metaThreadId) {
        recordMessageSessionAlias(metaThreadId, sessionKey);
      }
    } else if (
      message.channel === "feishu" &&
      metaThreadId &&
      messageSessionAliases.has(metaThreadId)
    ) {
      sessionKey = messageSessionAliases.get(metaThreadId) ?? DEFAULT_SESSION_KEY;
    } else {
      sessionKey = resolveThreadSessionKey({
        channel: message.channel,
        feishuReceiveId: resolvedFeishuTargetId,
        threadId: metaThreadId,
        rootId: metaRootId,
      });
    }
    if (message.channel === "feishu") {
      if (metaMessageId) {
        recordMessageSessionAlias(metaMessageId, sessionKey);
      }
      if (metaThreadId) {
        recordMessageSessionAlias(metaThreadId, sessionKey);
      }
    }

    const sendReply = async (card: LayeredCard): Promise<void> => {
      options.onCard?.(card);
      await reply(card);
    };

    if (line.startsWith("/approve ") || line.startsWith("/deny ")) {
      const isApprove = line.startsWith("/approve ");
      const taskId = parseAgentRef(line.slice(isApprove ? "/approve ".length : "/deny ".length));
      if (!taskId) {
        await sendReply(
          makeSystemCard("Usage", isApprove ? "/approve <taskId>" : "/deny <taskId>"),
        );
        return;
      }
      try {
        supervisor.resumeTask(taskId, { approved: isApprove });
        if (!isApprove) {
          recordEvalFeedbackSafe(
            memory,
            {
              category: "worker_first_pass",
              signalType: "approval_denied",
              sourceSessionId: sessionKey,
              input: `Denied blocked task ${taskId}`,
            },
            log,
          );
        }
        await sendReply(
          LayeredCardSchema.parse({
            id: randomUUID(),
            kind: "task",
            title: isApprove ? "Task Approved" : "Task Denied",
            body: `${isApprove ? "Approved" : "Denied"} blocked task ${taskId}.`,
            taskId,
            status: "running",
            provenance: [],
            createdAt: new Date().toISOString(),
          }),
        );
      } catch (err) {
        await sendReply(
          makeSystemCard(
            isApprove ? "Approve Failed" : "Deny Failed",
            err instanceof Error ? err.message : String(err),
          ),
        );
      }
      return;
    }

    if (line === "/resume" || line.startsWith("/resume ")) {
      const rest = line.slice("/resume".length).trim();
      const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(rest);
      const taskId = parseAgentRef(match?.[1] ?? "");
      const answer = match?.[2]?.trim() ?? "";
      if (!taskId) {
        await sendReply(makeSystemCard("Usage", "/resume <taskId> [answer...]"));
        return;
      }
      try {
        if (answer.length > 0) {
          supervisor.resumeTask(taskId, { answer });
        } else {
          supervisor.resumeTask(taskId);
        }
        await sendReply(
          LayeredCardSchema.parse({
            id: randomUUID(),
            kind: "task",
            title: "Task Resumed",
            body:
              answer.length > 0
                ? `Resumed blocked task ${taskId} with answer: ${answer}`
                : `Resumed blocked task ${taskId}.`,
            taskId,
            status: "running",
            provenance: [],
            createdAt: new Date().toISOString(),
          }),
        );
      } catch (err) {
        await sendReply(
          makeSystemCard("Resume Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return;
    }

    if (line === "/msg" || line.startsWith("/msg ")) {
      const rest = line.slice("/msg".length).trim();
      const match = /^(\S+)\s+([\s\S]+)$/.exec(rest);
      const taskId = parseAgentRef(match?.[1] ?? "");
      const text = match?.[2]?.trim() ?? "";
      if (!taskId || !text) {
        await sendReply(makeSystemCard("Usage", "/msg <taskId> <text>"));
        return;
      }
      try {
        await supervisor.sendMessage(taskId, text, "steer");
        const taskStatus = supervisor.getTask(taskId)?.status;
        await sendReply(
          LayeredCardSchema.parse({
            id: randomUUID(),
            kind: "task",
            title: "Message Sent to Worker",
            body: `Sent steer message to ${taskId}: ${text}`,
            taskId,
            ...(taskStatus ? { status: taskStatus } : {}),
            provenance: [],
            createdAt: new Date().toISOString(),
          }),
        );
      } catch (err) {
        await sendReply(
          makeSystemCard("Message Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return;
    }

    if (line === "/inspect" || line.startsWith("/inspect ")) {
      const taskId = parseAgentRef(line.slice("/inspect".length));
      if (!taskId) {
        await sendReply(makeSystemCard("Usage", "/inspect <taskId>"));
        return;
      }
      try {
        const snapshot = await supervisor.inspectTask(taskId);
        await sendReply(
          LayeredCardSchema.parse({
            id: randomUUID(),
            kind: "task",
            title: `Task Snapshot (${snapshot.taskId})`,
            body: formatInspectBody(snapshot),
            taskId: snapshot.taskId,
            status: snapshot.status,
            provenance: [],
            createdAt: new Date().toISOString(),
          }),
        );
      } catch (err) {
        await sendReply(
          makeSystemCard("Inspect Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return;
    }

    if (line === "/slots") {
      await sendReply(formatSlotsCard(memory));
      return;
    }

    if (line === "/recap") {
      await sendReply(makeSystemCard("L2 Rolling Recap", formatRecapBody(memory)));
      return;
    }

    if (line === "/new") {
      await routerPool.resetSession(sessionKey);
      await sendReply(makeSystemCard("New Session", "Started a fresh persistent Router session."));
      return;
    }

    if (line === "/compact") {
      const compacted = await runOnSessionQueue(sessionKey, null, (sessionRouter) =>
        sessionRouter.triggerAutoCompaction(),
      );
      if (compacted) {
        await reply(makeSystemCard("Session Compacted", "Triggered Router session compaction."));
      } else {
        await sendReply(
          makeSystemCard("Compaction Skipped", "No active Pi session to compact yet."),
        );
      }
      return;
    }

    if (line === "/prompt-budget") {
      const budgetBody = await runOnSessionQueue(sessionKey, null, async (sessionRouter) =>
        formatPromptBudgetBody(sessionRouter),
      );
      await sendReply(makeSystemCard("System Prompt Budget", budgetBody));
      return;
    }

    if (line === "/cost" || line.startsWith("/cost ")) {
      const costWindow = parseCostWindow(line.slice("/cost".length));
      if (!costWindow) {
        await sendReply(makeSystemCard("Usage", "/cost [today|7d|30d]"));
        return;
      }
      const sinceIso = resolveCostWindowSinceIso(costWindow);
      const summary = memory.telemetry.summarize({ sinceIso });
      const configuredBudget = parseDailyBudgetUsd(process.env);
      const todaySpendUsd =
        configuredBudget !== undefined ? memory.telemetry.getTodaySpendUsd() : undefined;
      await sendReply(
        makeSystemCard(
          `LLM Cost (${costWindow})`,
          formatCostSummary(summary, {
            window: costWindow,
            ...(configuredBudget !== undefined ? { dailyBudgetUsd: configuredBudget } : {}),
            ...(todaySpendUsd !== undefined ? { todaySpendUsd } : {}),
          }),
        ),
      );
      return;
    }

    if (line === "/trace" || line.startsWith("/trace ")) {
      const target = line.slice("/trace".length).trim();
      if (!target) {
        await sendReply(makeSystemCard("Usage", "/trace <traceId|sessionId>"));
        return;
      }
      const spans = memory.telemetry.getTrace(target);
      await sendReply(makeSystemCard(`Trace (${target})`, formatTraceSpans(target, spans)));
      return;
    }

    if (line === "/undo" || line.startsWith("/undo ")) {
      const arg = line.slice("/undo".length).trim();
      if (!arg || arg === "list") {
        const records = supervisor.undoLedger.listRecent(20);
        await sendReply(makeSystemCard("Undo Checkpoints", formatUndoList(records)));
        return;
      }
      const taskId = parseAgentRef(arg) ?? arg;
      try {
        const result = await supervisor.undoLedger.undoTask(taskId);
        await sendReply(makeSystemCard(`Undo (${taskId})`, formatUndoResult(result)));
      } catch (err) {
        await sendReply(
          makeSystemCard("Undo Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return;
    }

    if (line === "/digest" || line.startsWith("/digest ")) {
      const arg = line.slice("/digest".length).trim().toLowerCase();
      if (!arg || arg === "list") {
        const items = memory.digestQueue.listPending();
        await sendReply(makeSystemCard("Digest Queue", formatDigestItems(items, false)));
        return;
      }
      if (arg === "flush") {
        const flushed = memory.digestQueue.flushPending();
        scheduleCommandCenterRefresh();
        await sendReply(makeSystemCard("Digest Briefing", formatDigestItems(flushed, true)));
        return;
      }
      await sendReply(makeSystemCard("Usage", "/digest [flush]"));
      return;
    }

    if (line === "/eval" || line.startsWith("/eval ")) {
      const arg = line.slice("/eval".length).trim().toLowerCase();
      if (!arg || arg === "status") {
        const counts = memory.evals.getCounts();
        const runs = memory.evals.listRuns(10);
        await sendReply(makeSystemCard("Eval Status", formatEvalSummary(counts, runs)));
        return;
      }
      if (arg === "run") {
        try {
          const result = await runOfflineRecallEvalForMemory(memory);
          const counts = memory.evals.getCounts();
          await sendReply(makeSystemCard("Eval Run", formatEvalSummary(counts, [result.run])));
        } catch (err) {
          await sendReply(
            makeSystemCard("Eval Run Failed", err instanceof Error ? err.message : String(err)),
          );
        }
        return;
      }
      if (arg === "failures") {
        const counts = memory.evals.getCounts();
        const cases = memory.evals.listCases({ status: "candidate", limit: 20 });
        await sendReply(
          makeSystemCard(
            "Eval Candidate / Failed Cases",
            formatEvalSummary(counts, undefined, cases),
          ),
        );
        return;
      }
      await sendReply(makeSystemCard("Usage", "/eval [status|run|failures]"));
      return;
    }

    if (line === "/center" || line.startsWith("/center ")) {
      const arg = line.slice("/center".length).trim().toLowerCase();
      if (arg === "reset") {
        commandCenter.reset();
        await sendReply(
          makeSystemCard("Command Center Reset", "Cleared saved command-center.json state."),
        );
        return;
      }
      if (!arg || arg === "refresh") {
        try {
          const result = await commandCenter.refreshNow();
          const status = result.updated
            ? `updated (${result.messageId ?? "unknown"})`
            : result.sent
              ? `sent (${result.messageId ?? "unknown"})`
              : "preview-only (no live adapter)";
          await sendReply(
            LayeredCardSchema.parse({
              ...result.card,
              body: `Status: ${status}\n\n${result.card.body}`,
            }),
          );
        } catch (err) {
          await sendReply(
            makeSystemCard(
              "Command Center Error",
              err instanceof Error ? err.message : String(err),
            ),
          );
        }
        return;
      }
      await sendReply(makeSystemCard("Usage", "/center [refresh|reset]"));
      return;
    }

    if (line === "/evo" || line.startsWith("/evo ")) {
      const arg = line.slice("/evo".length).trim();
      const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
      const sub = (tokens[0] ?? "skills").toLowerCase();
      if (sub === "skills" && tokens.length <= 1) {
        const skills = memory.skills.listSkills({ limit: 30 });
        await sendReply(makeSystemCard("Crystallized Skills", formatSkillList(skills)));
        return;
      }
      if ((sub === "approve" || sub === "disable") && tokens.length === 2 && tokens[1]) {
        const slug = tokens[1];
        const updated =
          sub === "approve" ? memory.skills.approveSkill(slug) : memory.skills.disableSkill(slug);
        if (!updated) {
          await sendReply(
            makeSystemCard("Skill Not Found", `No crystallized skill found with slug: ${slug}`),
          );
          return;
        }
        scheduleCommandCenterRefresh();
        await sendReply(
          makeSystemCard(
            sub === "approve" ? "Skill Approved" : "Skill Disabled",
            `Slug: ${updated.slug}\nStatus: ${updated.status}`,
          ),
        );
        return;
      }
      if (sub === "memory-ci" && tokens.length === 1) {
        const result = evaluateDreamPatchShadow(memory.db, memory.l1, {
          upsertSlots: [],
          deleteSlots: [],
          upsertTopics: [],
          archiveTopics: [],
          pruneNarrativeIds: [],
          l0Proposals: [],
        });
        await sendReply(makeSystemCard("Memory CI", formatDreamEvalResult(result)));
        return;
      }
      await sendReply(
        makeSystemCard("Usage", "/evo [skills|approve <slug>|disable <slug>|memory-ci]"),
      );
      return;
    }

    if (line === "/draft" || line.startsWith("/draft ")) {
      const arg = line.slice("/draft".length).trim();
      const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
      const sub = (tokens[0] ?? "list").toLowerCase();
      if (sub === "list" && tokens.length <= 1) {
        const drafts = memory.drafts.listDrafts({ status: "pending", limit: 20 });
        await sendReply(makeSystemCard("Staged Drafts", formatDraftList(drafts)));
        return;
      }
      if ((sub === "approve" || sub === "dismiss") && tokens[1]) {
        const id = tokens[1];
        const draft = memory.drafts.getDraft(id);
        if (!draft) {
          await sendReply(makeSystemCard("Draft Not Found", `No draft found with id: ${id}`));
          return;
        }
        const nextStatus = sub === "approve" ? "approved" : "dismissed";
        const updated = memory.drafts.updateStatus(id, nextStatus) ?? draft;
        const activityEntry = memory.activity.record({
          trigger: `draft:${sub}:${draft.source}`,
          decision: nextStatus,
          rationale: `${sub === "approve" ? "Approved" : "Dismissed"} staged draft ${draft.id} (${draft.title})`,
          autonomyLevel: draft.autonomyLevel,
          artifactsJson: JSON.stringify({ draftId: draft.id, actionKind: draft.actionKind }),
        });
        emitMissionEvent("mission", {
          type: "draft",
          action: nextStatus,
          draft: updated,
          activity: activityEntry,
        });
        scheduleCommandCenterRefresh();
        const suggestedCommand =
          sub === "approve" ? extractSuggestedCommand(draft.actionPayloadJson) : undefined;
        const lines = [
          `Draft: ${updated.id}`,
          `Title: ${updated.title}`,
          `Status: ${updated.status}`,
          `ActionKind: ${updated.actionKind}`,
        ];
        if (suggestedCommand) {
          lines.push(`SuggestedCommand: ${suggestedCommand}`);
        }
        await sendReply(
          makeSystemCard(
            sub === "approve" ? "Draft Approved" : "Draft Dismissed",
            lines.join("\n"),
          ),
        );
        return;
      }
      await sendReply(makeSystemCard("Usage", "/draft [list|approve <id>|dismiss <id>]"));
      return;
    }

    if (line === "/recipes" || line.startsWith("/recipes ")) {
      const arg = line.slice("/recipes".length).trim();
      const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
      const sub = (tokens[0] ?? "list").toLowerCase();
      if (sub === "list" && tokens.length <= 1) {
        const recipes = memory.recipes.listRecipes({ limit: 30 });
        await sendReply(makeSystemCard("Procedural Recipes", formatRecipeList(recipes)));
        return;
      }
      if (sub === "materialize" && tokens[1]) {
        const slug = tokens[1];
        try {
          const skillsRoot = path.join(dataDir, "skills", "learned");
          const materialized = memory.recipes.materializeSkillFile(slug, skillsRoot);
          await sendReply(
            makeSystemCard(
              "Recipe Materialized",
              `Slug: ${materialized.slug}\nFile: ${materialized.filePath}`,
            ),
          );
        } catch (err) {
          await sendReply(
            makeSystemCard("Materialize Failed", err instanceof Error ? err.message : String(err)),
          );
        }
        return;
      }
      await sendReply(makeSystemCard("Usage", "/recipes [list|materialize <slug>]"));
      return;
    }

    if (line === "/mode" || line.startsWith("/mode ")) {
      const arg = line.slice("/mode".length).trim().toLowerCase();
      if (!arg) {
        const current = memory.items.getExecutionMode();
        await sendReply(
          makeSystemCard(
            "执行挡位（Execution Mode）",
            [
              `当前挡位：**\`${current}\`**`,
              "",
              "- `fast`：优先低成本/快速模型（升档阈值 `0.85`）",
              "- `balanced`：默认均衡挡位（升档阈值 `0.68`）",
              "- `ultimate`：复杂推理优先前沿模型（升档阈值 `0.25`）",
              "",
              "切换命令：`/mode fast`、`/mode balanced` 或 `/mode ultimate`",
              "注：命中 `local_only_sensitive` 时仍强制本地 MLX 或 Fail-Closed，不受挡位影响。",
            ].join("\n"),
          ),
        );
        return;
      }
      if (arg === "fast" || arg === "balanced" || arg === "ultimate") {
        const saved = memory.items.setExecutionMode(arg);
        await sendReply(
          makeSystemCard(
            "执行挡位已切换",
            `已持久化为 **\`${saved}\`**（\`local_only_sensitive\` 隐私红线始终优先）。`,
          ),
        );
        return;
      }
      await sendReply(
        makeSystemCard("用法提示", "支持挡位：`/mode fast`、`/mode balanced`、`/mode ultimate`"),
      );
      return;
    }

    if (line === "/item" || line.startsWith("/item ")) {
      const arg = line.slice("/item".length).trim();
      const tokens = arg ? arg.split(/\s+/) : [];
      const sub = (tokens[0] ?? "list").toLowerCase();

      if (sub === "list") {
        const items = memory.items.listItems({ limit: 20 });
        if (items.length === 0) {
          await sendReply(
            makeSystemCard(
              "Project Items（项目空间）",
              "暂无项目空间。示例：\n`/item new nano-v3 重构记忆层 | 保持 16KB 预算并补齐回归测试`",
            ),
          );
          return;
        }
        const rows = items.map(
          (it) =>
            `- **\`${it.slug}\`** [${it.status}] · ${it.title}（资料 ${it.materials.length} / 交付 ${it.deliveries.length}）`,
        );
        await sendReply(
          makeSystemCard(
            "Project Items（项目空间）",
            `${rows.join("\n")}\n\n查看详情：\`/item show <slug>\``,
          ),
        );
        return;
      }

      if (sub === "new" && tokens.length >= 3) {
        const slug = (tokens[1] ?? "").toLowerCase();
        const rest = arg.replace(/^new\s+\S+\s+/i, "").trim();
        const [rawTitle, rawGoal] = rest.includes("|") ? rest.split("|", 2) : [rest, rest];
        const title = (rawTitle ?? "").trim();
        const goal = (rawGoal ?? "").trim() || title;
        try {
          const item = memory.items.upsertItem({ slug, title, goal, status: "in_progress" });
          await sendReply(
            makeSystemCard(
              "已创建项目空间",
              [
                `Slug: \`${item.slug}\``,
                `标题: ${item.title}`,
                `目标: ${item.goal}`,
                `状态: \`${item.status}\``,
              ].join("\n"),
            ),
          );
        } catch (err) {
          await sendReply(
            makeSystemCard("创建项目空间失败", err instanceof Error ? err.message : String(err)),
          );
        }
        return;
      }

      if (sub === "show" && tokens[1]) {
        const item = memory.items.getItem(tokens[1]);
        if (!item) {
          await sendReply(makeSystemCard("未找到项目空间", `不存在 \`${tokens[1]}\`。`));
          return;
        }
        const parts = [
          `**${item.title}** (\`${item.slug}\` · \`${item.status}\`)`,
          `目标：${item.goal}`,
          ...(item.workspacePath ? [`目录：\`${item.workspacePath}\``] : []),
          "",
          "**活简报 `context.md`：**",
          item.contextMd.trim() || "（空）",
          "",
          `**参考资料 (${item.materials.length})**：${
            item.materials
              .slice(-5)
              .map((m) => `\`${m.location}\``)
              .join("、") || "无"
          }`,
          `**交付物 (${item.deliveries.length})**：${
            item.deliveries
              .slice(-5)
              .map((d) => `\`${d.location}\``)
              .join("、") || "无"
          }`,
        ];
        await sendReply(makeSystemCard(`Item · ${item.slug}`, parts.join("\n")));
        return;
      }

      if (sub === "context" && tokens.length >= 3) {
        const slug = tokens[1] ?? "";
        const note = arg.replace(/^context\s+\S+\s+/i, "").trim();
        const updated = memory.items.updateContext(slug, note, { append: true });
        await sendReply(
          makeSystemCard(
            updated ? "已追加项目简报" : "未找到项目空间",
            updated
              ? `\`${updated.slug}\` 的 \`context.md\` 已更新（当前 ${Buffer.byteLength(updated.contextMd, "utf8")} B / 2,048 B）。`
              : `不存在 \`${slug}\`。`,
          ),
        );
        return;
      }

      if (sub === "done" && tokens[1]) {
        const updated = memory.items.setStatus(tokens[1], "completed");
        await sendReply(
          makeSystemCard(
            updated ? "项目空间已完成" : "未找到项目空间",
            updated
              ? `\`${updated.slug}\` 状态已更新为 \`completed\`。`
              : `不存在 \`${tokens[1]}\`。`,
          ),
        );
        return;
      }

      await sendReply(
        makeSystemCard(
          "Item 用法",
          [
            "- `/item list`：列出项目空间",
            "- `/item new <slug> <标题> | <目标>`：创建项目空间",
            "- `/item show <slug>`：查看目标、`context.md`、资料与交付物",
            "- `/item context <slug> <补充说明>`：追加滚动简报",
            "- `/item done <slug>`：标记完成",
          ].join("\n"),
        ),
      );
      return;
    }

    if (line === "/vault" || line.startsWith("/vault ")) {
      const arg = line.slice("/vault".length).trim().toLowerCase();
      if (arg === "sync" || arg === "sync browser" || arg === "sync qq") {
        const lines: string[] = [];
        if (arg === "sync" || arg === "sync browser") {
          const summaries = await syncAllBrowserProfiles(memory.vault, {
            privacyTier: "local_only_sensitive",
          });
          if (summaries.length === 0) {
            lines.push("- **浏览器**: 未发现可同步的 Ego-lite / Sedna Profile");
          } else {
            for (const s of summaries) {
              lines.push(
                [
                  `- **${s.profile}**`,
                  `历史: +${s.historyInserted} / ~${s.historyUpdated} (过滤噪音 ${s.historySkippedNoise}, 拦截 ${s.historySkippedBlocked})`,
                  `书签: +${s.bookmarksInserted} / 跳过 ${s.bookmarksUnchanged + s.bookmarksSkippedNoise}`,
                  ...(s.error ? [`⚠️ ${s.error}`] : []),
                ].join(" | "),
              );
            }
          }
        }
        if (arg === "sync qq" || (arg === "sync" && process.env.PA_QQ_SYNC_ENABLED === "1")) {
          const qqSummary = await syncQqViaSsh(memory.vault, {
            allowGroups: parseQqAllowlist(process.env.PA_QQ_ALLOW_GROUPS),
            privacyTier: "local_only_sensitive",
          });
          lines.push(
            [
              `- **QQ (${qqSummary.host})**`,
              `拉取 ${qqSummary.fetched} | 新增 +${qqSummary.inserted} | 未变 ${qqSummary.unchanged} | 过滤 ${qqSummary.skippedFiltered}`,
              `游标 seq: ${qqSummary.fromSeq} → ${qqSummary.toSeq}`,
              ...(qqSummary.error ? [`⚠️ ${qqSummary.error}`] : []),
            ].join(" | "),
          );
        }
        await sendReply(
          makeSystemCard(
            "Personal Vault 同步完成",
            `${lines.join("\n")}\n\n隐私级别默认锁定为 \`local_only_sensitive\`（仅本地 FTS5 / 本地 MLX，绝不发送云端）。`,
          ),
        );
        return;
      }

      const stats = memory.vault.getStats();
      const sourceLines =
        stats.bySource.length > 0
          ? stats.bySource
              .slice(0, 12)
              .map(
                (s) =>
                  `- \`${s.sourceId}\` (${s.domain} · \`${s.privacyTier}\`): **${s.itemCount}** 条 (${s.bytes} B)`,
              )
          : ["- 暂无入库数据。发送 `/vault sync` 可增量同步 Ego-lite / Sedna 浏览器。"];
      const tierSummary = Object.entries(stats.byPrivacyTier)
        .map(([k, v]) => `\`${k}\`: ${v}`)
        .join(", ");
      await sendReply(
        makeSystemCard(
          "Personal Vault 概览",
          [
            `总计: **${stats.totalItems}** 条 / **${stats.totalChunks}** 切片 / **${stats.totalEmbeddings}** 量化向量 / **${stats.totalBytes}** B`,
            ...(tierSummary ? [`隐私分布: ${tierSummary}`] : []),
            "",
            ...sourceLines,
          ].join("\n"),
        ),
      );
      return;
    }

    if (line === "/forget" || line.startsWith("/forget ")) {
      const arg = line.slice("/forget".length).trim();
      if (!arg) {
        await sendReply(
          makeSystemCard(
            "用法提示",
            "先预览再确认删除：\n- 预览: `/forget <关键词|sourceId|itemId>`\n- 执行: `/forget --confirm <关键词|sourceId|itemId>`",
          ),
        );
        return;
      }
      const isConfirm = arg.startsWith("--confirm ");
      const selector = isConfirm ? arg.slice("--confirm ".length).trim() : arg;
      if (!selector) {
        await sendReply(makeSystemCard("用法提示", "请提供要遗忘的关键词、sourceId 或 itemId。"));
        return;
      }
      const res = memory.forget({
        selector,
        mode: isConfirm ? "execute" : "dry_run",
      });
      const detail = [
        `目标: \`${selector}\``,
        `- Vault: **${res.vaultItems}** 条 (${res.vaultChunks} 切片)`,
        `- L1 叙事/主题/槽位: **${res.l1Narratives}** / **${res.l1Topics}** / **${res.l1Slots}**`,
        `- L1.5 图谱边/实体: **${res.l1GraphEdges}** / **${res.l1GraphEntities}**`,
        `- 向量清理: **${res.l1Embeddings}**`,
        `- L0 提案 / Dream 快照清理: **${res.l0Proposals}** / **${res.dreamSnapshotsScrubbed}**`,
        `- 防复活黑名单新增: **${res.blockedEntriesAdded}**`,
      ].join("\n");
      if (!isConfirm) {
        await sendReply(
          makeSystemCard(
            res.totalAffected > 0 ? "遗忘预览（未删除）" : "未找到匹配记忆",
            res.totalAffected > 0
              ? `${detail}\n\n确认永久删除并加入防复活黑名单，请发送：\n\`/forget --confirm ${selector}\``
              : detail,
          ),
        );
        return;
      }
      await sendReply(makeSystemCard("已完成全链路遗忘", detail));
      return;
    }

    if (line === "/mission" || line.startsWith("/mission ")) {
      const arg = line.slice("/mission".length).trim();
      const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
      if (tokens.length === 0) {
        const telemetrySummary = memory.telemetry.summarize({
          sinceIso: resolveCostWindowSinceIso("today"),
        });
        const pendingDraftCount = memory.drafts.listDrafts({
          status: "pending",
          limit: 100,
        }).length;
        const missionUrl = webhookAddress
          ? `http://${webhookAddress.host}:${webhookAddress.port}/mission`
          : undefined;
        await sendReply(
          makeSystemCard(
            "Mission Control",
            formatMissionStatus({
              ...(missionUrl ? { missionUrl } : {}),
              muteUntil: attentionRouter.getMuteUntil(),
              autonomy: memory.activity.listAutonomySettings(),
              activity: memory.activity.listRecent(10),
              todaySpendUsd: telemetrySummary.totalCostUsd,
              cacheHitRate: telemetrySummary.cacheHitRate,
              pendingDraftCount,
            }),
          ),
        );
        return;
      }
      const sub = (tokens[0] ?? "").toLowerCase();
      if (sub === "mute" && tokens.length === 2) {
        const minutes = Number(tokens[1]);
        if (!Number.isFinite(minutes) || minutes <= 0) {
          await sendReply(makeSystemCard("Usage", "/mission mute <minutes>"));
          return;
        }
        const muteUntil = attentionRouter.muteFor(minutes * 60_000);
        const activityEntry = memory.activity.record({
          trigger: "mission:mute",
          decision: "muted",
          rationale: `Muted proactive notifications for ${minutes}m until ${muteUntil}`,
          autonomyLevel: "assist",
        });
        emitMissionEvent("mission", { type: "mute", muteUntil, activity: activityEntry });
        scheduleCommandCenterRefresh();
        await sendReply(
          makeSystemCard(
            "Mission Muted",
            `Muted proactive notifications for ${minutes}m until ${muteUntil}`,
          ),
        );
        return;
      }
      if (sub === "unmute" && tokens.length === 1) {
        attentionRouter.unmute();
        const activityEntry = memory.activity.record({
          trigger: "mission:unmute",
          decision: "unmuted",
          rationale: "Unmuted proactive notifications",
          autonomyLevel: "assist",
        });
        emitMissionEvent("mission", { type: "mute", muteUntil: null, activity: activityEntry });
        scheduleCommandCenterRefresh();
        await sendReply(
          makeSystemCard("Mission Unmuted", "Proactive notifications are active again."),
        );
        return;
      }
      if (sub === "autonomy" && tokens.length === 3) {
        const capability = tokens[1] ?? "";
        const parsedLevel = AutonomyLevelSchema.safeParse(tokens[2]);
        if (!capability || !parsedLevel.success) {
          await sendReply(
            makeSystemCard("Usage", "/mission autonomy <capability> <watch|assist|autonomous>"),
          );
          return;
        }
        const saved = memory.activity.setAutonomyLevel(capability, parsedLevel.data);
        const activityEntry = memory.activity.record({
          trigger: `mission:autonomy:${capability}`,
          decision: `set:${saved}`,
          rationale: `Set autonomy level for capability "${capability}" to "${saved}"`,
          autonomyLevel: saved,
        });
        emitMissionEvent("mission", {
          type: "autonomy",
          capability,
          level: saved,
          activity: activityEntry,
        });
        await sendReply(
          makeSystemCard("Autonomy Updated", `Capability: ${capability}\nLevel: ${saved}`),
        );
        return;
      }
      await sendReply(
        makeSystemCard(
          "Usage",
          "/mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>]",
        ),
      );
      return;
    }

    if (line === "/graph" || line.startsWith("/graph ")) {
      const entity = line.slice("/graph".length).trim();
      if (!entity) {
        await sendReply(makeSystemCard("Usage", "/graph <entity>"));
        return;
      }
      const active = memory.graph.queryEntity(entity, { hops: 1 });
      const history = memory.graph.listHistoryForEntity(entity);
      await sendReply(makeSystemCard(`Graph (${entity})`, formatGraphEntity(active, history)));
      return;
    }

    if (line === "/obelisk" || line.startsWith("/obelisk ")) {
      const query = line.slice("/obelisk".length).trim();
      if (!query) {
        await sendReply(makeSystemCard("Usage", "/obelisk <query>"));
        return;
      }
      const result = await memory.obelisk.search(query, 10);
      await sendReply(formatObeliskSearchCard(query, result));
      return;
    }

    if (line === "/tasks") {
      await sendReply(
        LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: "Supervisor Tasks",
          body: formatTasksBody(supervisor),
          provenance: [],
          createdAt: new Date().toISOString(),
        }),
      );
      return;
    }

    if (line === "/help") {
      await sendReply(buildHelpCard());
      return;
    }

    if (line === "/doctor") {
      await sendReply(
        await buildDoctorCard({
          memory,
          supervisor,
          reminderService,
          cronScheduler,
          feishuHealth: feishu ? feishu.getHealth() : null,
          repoRoot,
          activeRouterSessions: routerPool.size(),
        }),
      );
      return;
    }

    if (line === "/tern" || line === "/herdr") {
      try {
        const [st, agents] = await Promise.all([
          tern.status(),
          tern.checkInstalledAgents(["gemini", "codex", "devin", "pi", "agy"]),
        ]);
        const sessions = st.available ? await tern.listSessions().catch(() => []) : [];
        const pool = supervisor.getHerdrPoolStatus();
        await sendReply(
          makeSystemCard(
            "Tern Status",
            formatTernStatusBody({ status: st, sessions, agents, pool }),
          ),
        );
      } catch (err) {
        await sendReply(
          makeSystemCard("Tern Unavailable", err instanceof Error ? err.message : String(err)),
        );
      }
      return;
    }

    if (line === "/routes" || line.startsWith("/routes ")) {
      const limit = parseRoutesLimit(line.slice("/routes".length));
      if (limit === null) {
        await sendReply(makeSystemCard("Usage", "/routes [limit] (1-100)"));
        return;
      }
      await sendReply(makeSystemCard("Routing Records", formatRoutesBody(memory, limit)));
      return;
    }

    if (line === "/dream" || line.startsWith("/dream ")) {
      const arg = line.slice("/dream".length).trim();

      if (arg === "" || arg === "status") {
        await sendReply(makeSystemCard("Dream Status", formatDreamStatusBody(memory)));
        return;
      }

      if (arg === "diff") {
        await sendReply(makeSystemCard("Dream Diff", formatDreamDiffBody(memory)));
        return;
      }

      if (arg === "proposals") {
        await sendReply(makeSystemCard("Dream L0 Proposals", formatDreamProposalsBody(memory)));
        return;
      }

      if (arg === "approve" || arg.startsWith("approve ")) {
        const id = arg.slice("approve".length).trim();
        if (!id) {
          await sendReply(makeSystemCard("Usage", "/dream approve <id>"));
          return;
        }
        try {
          const approved = memory.approveL0Proposal(id);
          for (const activeRouter of routerPool.listRouters()) {
            activeRouter.refreshL0Snapshot();
          }
          await sendReply(
            makeSystemCard(
              "Dream L0 Proposal Approved",
              `Approved and applied proposal ${approved.proposal.id} to ${approved.proposal.targetFile} (L0 total ${approved.l0.bytes}/8192 B): ${approved.proposal.proposedAddition}`,
            ),
          );
        } catch (err) {
          await sendReply(
            makeSystemCard(
              "Dream L0 Proposal Approve Failed",
              err instanceof Error ? err.message : String(err),
            ),
          );
        }
        return;
      }

      if (arg === "reject" || arg.startsWith("reject ")) {
        const id = arg.slice("reject".length).trim();
        if (!id) {
          await sendReply(makeSystemCard("Usage", "/dream reject <id>"));
          return;
        }
        const resolved = memory.dream.resolveL0Proposal(id, "rejected");
        if (resolved) {
          recordEvalFeedbackSafe(
            memory,
            {
              category: "dream_conflict",
              signalType: "dream_reject",
              sourceSessionId: sessionKey,
              input: `Rejected dream L0 proposal ${resolved.id} (${resolved.targetFile}): ${resolved.proposedAddition}`,
              antiPattern: resolved.proposedAddition,
            },
            log,
          );
        }
        await sendReply(
          makeSystemCard(
            resolved ? "Dream L0 Proposal Rejected" : "Dream L0 Proposal Not Found",
            resolved
              ? `Rejected proposal ${resolved.id} (${resolved.targetFile}): ${resolved.proposedAddition}`
              : `No pending L0 proposal found with id "${id}".`,
          ),
        );
        return;
      }

      if (arg === "rollback") {
        try {
          const result = memory.dream.rollback();
          recordEvalFeedbackSafe(
            memory,
            {
              category: "dream_conflict",
              signalType: "dream_rollback",
              sourceSessionId: sessionKey,
              input: `Rolled back dream run ${result.rolledBackRunId}`,
            },
            log,
          );
          await sendReply(
            makeSystemCard(
              "Dream Rollback",
              [
                `RolledBackRunId: ${result.rolledBackRunId}`,
                `RestoredSlots: ${result.restoredSlots}`,
                `RestoredTopics: ${result.restoredTopics}`,
                `RestoredNarratives: ${result.restoredNarratives}`,
              ].join("\n"),
            ),
          );
        } catch (err) {
          await sendReply(
            makeSystemCard(
              "Dream Rollback Failed",
              err instanceof Error ? err.message : String(err),
            ),
          );
        }
        return;
      }

      if (arg === "now" || arg === "now --force") {
        if (!options.dreamGenerator && !hasConfiguredLlmKey()) {
          await sendReply(
            makeSystemCard(
              "No LLM API Key Configured",
              "Set DEEPSEEK_API_KEY (or another configured LLM key) to run Dream consolidation.",
            ),
          );
          return;
        }
        const force = arg.includes("--force");
        try {
          await memory.obelisk.rebuildIndex();
        } catch {
          // Best-effort index refresh; ignore failures and continue dreaming.
        }
        const obeliskSessions = await memory.obelisk
          .listSessionsAfter(memory.dream.getObeliskWatermark() ?? undefined)
          .catch(() => []);
        const record = await memory.dream.run({
          triggerMode: "manual",
          force,
          externalSessions: obeliskSessions,
          generator: dreamGenerator,
        });
        notifyAllRoutersDreamCompleted(record);
        await sendReply(
          makeSystemCard(
            `Dream Run (${record.status})`,
            [
              `RunId: ${record.id}`,
              `RunDate: ${record.runDate}`,
              `Status: ${record.status}`,
              `Diff: ${record.diffSummary ?? "none"}`,
              `ZoneBBytes: ${record.zoneBBytes ?? "n/a"}`,
              ...(record.error ? [`Error: ${record.error}`] : []),
            ].join("\n"),
          ),
        );
        return;
      }

      await sendReply(
        makeSystemCard(
          "Usage",
          "Usage: /dream [status | diff | rollback | now [--force] | proposals | approve <id> | reject <id>]",
        ),
      );
      return;
    }

    if (line === "/cron" || line.startsWith("/cron ")) {
      const arg = line.slice("/cron".length).trim();

      if (arg === "" || arg === "list") {
        await sendReply(makeSystemCard("Cron Jobs", formatCronJobsBody(cronScheduler)));
        return;
      }

      if (arg.startsWith("add ")) {
        const parsed = parseCronAddArgs(arg.slice("add ".length));
        if (!parsed) {
          await sendReply(makeSystemCard("Usage", "/cron add <name> <expr> <prompt>"));
          return;
        }
        try {
          const job = cronScheduler.addJob({
            name: parsed.name,
            scheduleExpr: parsed.expr,
            actionKind: "router_prompt",
            payload: { prompt: parsed.prompt },
          });
          await sendReply(
            makeSystemCard(
              "Cron Job Added",
              `Added ${job.name} (${job.scheduleExpr}), nextRunAt=${job.nextRunAt ?? "none"}`,
            ),
          );
        } catch (err) {
          await sendReply(
            makeSystemCard("Cron Add Failed", err instanceof Error ? err.message : String(err)),
          );
        }
        return;
      }

      if (arg.startsWith("del ")) {
        const name = arg.slice("del ".length).trim();
        if (!name) {
          await sendReply(makeSystemCard("Usage", "/cron del <name>"));
          return;
        }
        const removed = cronScheduler.removeJob(name);
        await sendReply(
          makeSystemCard(
            removed ? "Cron Job Deleted" : "Cron Job Not Found",
            removed ? `Deleted cron job "${name}".` : `No cron job named "${name}".`,
          ),
        );
        return;
      }

      await sendReply(
        makeSystemCard("Usage", "Usage: /cron [list | add <name> <expr> <prompt> | del <name>]"),
      );
      return;
    }

    if (
      line === "/remind" ||
      line.startsWith("/remind ") ||
      line === "/reminders" ||
      line.startsWith("/reminders ")
    ) {
      await sendReply(await runRemindCommand(reminderService, line));
      return;
    }

    if (line === "/worktrees" || line.startsWith("/worktrees ")) {
      const parsed = parseWorktreesCommand(line);
      if (!parsed.ok) {
        await sendReply(makeSystemCard(parsed.title, parsed.message));
        return;
      }
      if (parsed.action === "list") {
        try {
          const items = await supervisor.listWorktrees(repoRoot);
          await sendReply(makeSystemCard("Worktrees", formatWorktreesBody(items)));
        } catch (err) {
          await sendReply(
            makeSystemCard(
              "Worktrees List Failed",
              err instanceof Error ? err.message : String(err),
            ),
          );
        }
        return;
      }
      if (!repoRoot) {
        await sendReply(
          makeSystemCard(
            "Worktree Prune Unavailable",
            "No repoRoot configured. Set options.repoRoot before running /worktrees prune.",
          ),
        );
        return;
      }
      try {
        const res = await supervisor.pruneWorktrees(repoRoot, { force: parsed.force });
        await sendReply(makeSystemCard("Worktrees Pruned", formatPruneWorktreesBody(res)));
      } catch (err) {
        await sendReply(
          makeSystemCard("Worktree Prune Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return;
    }

    if (line === "/merge" || line.startsWith("/merge ")) {
      const parsed = parseMergeCommand(line);
      if (!parsed.ok) {
        await sendReply(makeSystemCard(parsed.title, parsed.message));
        return;
      }
      try {
        const result = await supervisor.mergeWorktree(
          parsed.taskId,
          parsed.strategy ? { strategy: parsed.strategy } : {},
        );
        await sendReply(formatMergeResultCard(result));
      } catch (err) {
        await sendReply(
          makeSystemCard("Worktree Merge Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return;
    }

    if (line === "/cancel-wave" || line.startsWith("/cancel-wave ")) {
      const parsed = parseCancelWaveCommand(line);
      if (!parsed.ok) {
        await sendReply(makeSystemCard(parsed.title, parsed.message));
        return;
      }
      try {
        const result = supervisor.cancelWave(parsed.waveId);
        recordEvalFeedbackSafe(
          memory,
          {
            category: "worker_first_pass",
            signalType: "cancel_wave",
            sourceSessionId: sessionKey,
            input: `Cancelled wave ${parsed.waveId}`,
          },
          log,
        );
        await sendReply(formatCancelWaveCard(result));
      } catch (err) {
        await sendReply(
          makeSystemCard("Cancel Wave Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return;
    }

    if (line === "/discard" || line.startsWith("/discard ")) {
      const taskId = parseAgentRef(line.slice("/discard".length));
      if (!taskId) {
        await sendReply(makeSystemCard("Usage", "/discard <taskId>"));
        return;
      }
      try {
        const result = await supervisor.discardWorktree(taskId);
        if (result.ok) {
          recordEvalFeedbackSafe(
            memory,
            {
              category: "worker_first_pass",
              signalType: "worktree_discard",
              sourceSessionId: sessionKey,
              input: `Discarded worktree for task ${taskId}`,
            },
            log,
          );
        }
        await sendReply(formatDiscardResultCard(result));
      } catch (err) {
        await sendReply(
          makeSystemCard(
            "Worktree Discard Failed",
            err instanceof Error ? err.message : String(err),
          ),
        );
      }
      return;
    }

    if (line === "/dispatch" || line.startsWith("/dispatch ")) {
      const parsed = parseDispatchArgs(line.slice("/dispatch".length), process.cwd(), repoRoot);
      if (!parsed.ok) {
        await sendReply(makeSystemCard(parsed.title, parsed.message));
        return;
      }
      if (
        parsed.spec.workerKind === "dreaming" &&
        !options.dreamGenerator &&
        !hasConfiguredLlmKey()
      ) {
        await sendReply(
          makeSystemCard(
            "No LLM API Key Configured",
            "Set DEEPSEEK_API_KEY (or another configured LLM key) to run Dream consolidation.",
          ),
        );
        return;
      }
      let record: Awaited<ReturnType<typeof router.dispatchTask>>;
      let dispatchEpoch: number | undefined;
      try {
        const dispatchCtx: InboundContext = {
          reply,
          ...(feishuTarget ? { feishuTarget } : {}),
          boundTaskIds: new Set<string>(),
        };
        const dispatched = await runOnSessionQueue(
          sessionKey,
          dispatchCtx,
          async (sessionRouter) => {
            const dispatchedRecord = await sessionRouter.dispatchTask(parsed.spec);
            return {
              record: dispatchedRecord,
              epoch: getRouterEpoch(sessionRouter),
            };
          },
        );
        record = dispatched.record;
        dispatchEpoch = dispatched.epoch;
      } catch (err) {
        await sendReply(
          makeSystemCard(
            "Worker Dispatch Blocked",
            err instanceof Error ? err.message : String(err),
          ),
        );
        return;
      }
      dispatchedSpecs.set(record.taskId, { ...parsed.spec, taskId: record.taskId });
      taskSessionKeys.set(record.taskId, sessionKey);
      taskReplyTargets.set(record.taskId, reply);
      if (feishuTarget) {
        taskFeishuTargets.set(record.taskId, feishuTarget);
      }
      const dispatchWaveId = parsed.spec.waveId ?? record.waveId;
      if (dispatchWaveId && !waveSessionKeys.has(dispatchWaveId)) {
        waveSessionKeys.set(dispatchWaveId, sessionKey);
      }
      if (dispatchEpoch !== undefined && !taskEpochs.has(record.taskId)) {
        taskEpochs.set(record.taskId, dispatchEpoch);
      }
      await sendReply(
        LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: "Worker Dispatched",
          body: `Dispatched ${record.taskId} [${parsed.spec.workerKind}]: ${parsed.spec.goal}${parsed.summarySuffix ?? ""}`,
          taskId: record.taskId,
          status: record.status,
          provenance: [],
          createdAt: new Date().toISOString(),
        }),
      );
      return;
    }

    if (!options.routerBackend && !hasConfiguredLlmKey()) {
      await sendReply(
        makeSystemCard(
          "No LLM API Key Configured",
          "Set an LLM API key for natural-language Router triage. Available commands: /doctor, /slots, /recap, /graph <entity>, /cost [today|7d|30d], /trace <id>, /eval [status|run|failures], /digest [flush], /undo [list|<taskId>], /center [refresh|reset], /evo [skills|approve <slug>|disable <slug>|memory-ci], /draft [list|approve <id>|dismiss <id>], /recipes [list|materialize <slug>], /mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>], /new, /compact, /prompt-budget, /obelisk <query>, /approve <id>, /deny <id>, /resume <id> [answer...], /msg <id> <text>, /inspect <id>, /tasks, /cancel-wave <waveId>, /worktrees [prune [--force]], /merge <taskId> [--strategy=squash|ff-only|merge], /discard <taskId>, /routes [limit], /dream [status|diff|rollback|now|proposals|approve|reject], /cron [list|add|del], /remind <when> <msg>, /reminders [--all], /tern (/herdr), /dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <goal>.",
        ),
      );
      return;
    }

    try {
      const boundTaskIds = new Set<string>();
      const ctx: InboundContext = {
        reply,
        ...(feishuTarget ? { feishuTarget } : {}),
        boundTaskIds,
      };
      const result = await runOnSessionQueue(sessionKey, ctx, (sessionRouter) =>
        sessionRouter.handleMessage(line, images.length > 0 ? { images } : undefined),
      );
      for (const taskId of result.dispatchedTaskIds) {
        taskSessionKeys.set(taskId, sessionKey);
        const waveId = supervisor.getTask(taskId)?.waveId;
        if (waveId && !waveReplyTargets.has(waveId) && !settledWaveIds.has(waveId)) {
          waveSessionKeys.set(waveId, sessionKey);
          waveReplyTargets.set(waveId, reply);
          if (feishuTarget) {
            waveFeishuTargets.set(waveId, feishuTarget);
          }
        }
        if (boundTaskIds.has(taskId)) {
          continue;
        }
        taskReplyTargets.set(taskId, reply);
        if (feishuTarget) {
          taskFeishuTargets.set(taskId, feishuTarget);
        }
      }
      for (const card of result.cards) {
        if (isSuppressedImMemoryCard(card)) {
          continue;
        }
        await reply(card);
      }
    } catch (err) {
      await sendReply(
        makeSystemCard("Router Error", err instanceof Error ? err.message : String(err)),
      );
    }
  }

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

  async function handleSednaWebhookEvent(event: SednaWebhookEvent): Promise<void> {
    let resumeNote = "";
    let status: string | undefined;

    if (event.eventType === "handoff_resumed" && event.taskId) {
      try {
        supervisor.resumeTask(event.taskId, event.payload);
        resumeNote = `\nResumed task: ${event.taskId}`;
        status = "running";
      } catch (err) {
        resumeNote = `\nResume skipped: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const details = [
      `EventId: ${event.eventId}`,
      `EventType: ${event.eventType}`,
      ...(event.taskId ? [`TaskId: ${event.taskId}`] : []),
      ...(event.sessionId ? [`SessionId: ${event.sessionId}`] : []),
      ...(event.spaceId ? [`SpaceId: ${event.spaceId}`] : []),
      ...(event.tabId ? [`TabId: ${event.tabId}`] : []),
    ].join("\n");

    const card = event.taskId
      ? LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: `Sedna Webhook (${event.eventType})`,
          body: `${details}${resumeNote}`,
          taskId: event.taskId,
          ...(status ? { status } : {}),
          provenance: [],
          createdAt: event.timestamp,
        })
      : makeSystemCard(`Sedna Webhook (${event.eventType})`, `${details}${resumeNote}`);

    await broadcastCard(card);
  }

  const webhookSecret = options.webhookSecret ?? process.env.PA_WEBHOOK_SECRET?.trim();
  let webhookServer: SednaWebhookServer | null = null;
  let webhookAddress: { host: string; port: number } | null = null;

  if (webhookSecret) {
    const webhookHost =
      options.webhookHost ?? (process.env.PA_WEBHOOK_HOST?.trim() || DEFAULT_WEBHOOK_HOST);
    const webhookPort =
      options.webhookPort ?? parsePort(process.env.PA_WEBHOOK_PORT, DEFAULT_WEBHOOK_PORT);

    webhookServer = new SednaWebhookServer({
      host: webhookHost,
      port: webhookPort,
      secret: webhookSecret,
      onSednaEvent: handleSednaWebhookEvent,
      onIngestEvent: async (event: IngestEvent) => {
        const privacyTier = event.privacyTier ?? "personal_cloud_ok";
        if (privacyTier === "never_ingest") {
          log(`ingest skipped (never_ingest) source=${event.source} title=${event.title}`);
          return;
        }

        // Persist full body in L3 Personal Vault first (persistent dedup across restarts, no 900-char loss)
        const vaultRes = await memory.vault
          .ingestItem({
            sourceId: `ingest:${event.source}`,
            connectorKind: "webhook_ingest",
            externalId:
              event.externalId ??
              event.id ??
              `${event.source}:${event.title}:${event.timestamp ?? ""}`,
            domain: event.domain ?? "other",
            title: event.title,
            rawText: event.body || event.title,
            sourceUri: event.sourceUri,
            author: event.author,
            participants: event.participants ?? [],
            tags: Array.from(new Set(["ingest", event.source, ...event.tags])).slice(0, 16),
            meta: event.metadata ?? {},
            privacyTier,
            occurredAt: event.occurredAt ?? event.timestamp,
          })
          .catch((err) => {
            log(`ingest vault write error: ${err instanceof Error ? err.message : String(err)}`);
            return null;
          });

        if (vaultRes?.status === "unchanged" || vaultRes?.status === "skipped_blocked") {
          log(`ingest vault ${vaultRes.status} source=${event.source}`);
          return;
        }

        // Only mirror non-sensitive items into L1 Narrative Stream (cloud-visible memory).
        if (privacyTier !== "local_only_sensitive") {
          const summary = `[${event.source}] ${event.title}\n${event.body}`.slice(0, 900);
          const importance = event.priority === "high" ? 2.0 : event.priority === "low" ? 0.5 : 1.0;
          const tags = Array.from(new Set(["ingest", event.source, ...event.tags])).slice(0, 8);
          await memory.l1.appendNarrativeSmart(summary, tags, importance).catch((err) => {
            log(`ingest memory write error: ${err instanceof Error ? err.message : String(err)}`);
          });
        }

        const urgentBypass =
          event.metadata?.urgent === true || event.metadata?.urgentBypass === true;
        const decision = attentionRouter.route({
          source: event.source,
          title: event.title,
          body: event.body,
          urgency: event.priority,
          urgentBypass,
        });

        const autonomyLevel = memory.activity.getAutonomyLevel(event.source, "assist");
        const activityEntry = memory.activity.record({
          trigger: `ingest:${event.source}`,
          decision: decision.decision,
          rationale: decision.reason,
          autonomyLevel,
          artifactsJson: JSON.stringify({
            eventId: event.id ?? null,
            title: event.title,
            priority: event.priority,
            score: decision.score,
          }),
        });

        const draftPreviewRaw =
          typeof event.metadata?.draftPreview === "string"
            ? event.metadata.draftPreview.trim()
            : undefined;
        const suggestedCommandRaw =
          typeof event.metadata?.suggestedCommand === "string"
            ? event.metadata.suggestedCommand.trim()
            : undefined;
        const draftFirstTags = new Set(["draft", "ci_failed", "meeting_imminent"]);
        const isDraftFirst = Boolean(
          draftPreviewRaw || suggestedCommandRaw || event.tags.some((t) => draftFirstTags.has(t)),
        );

        let createdDraft: ReturnType<typeof memory.drafts.createDraft> | null = null;
        if (isDraftFirst) {
          const actionKind = suggestedCommandRaw ? "suggested_command" : "review_draft";
          const preview = (
            draftPreviewRaw ||
            suggestedCommandRaw ||
            event.body.trim() ||
            event.title
          ).slice(0, 2_000);
          try {
            createdDraft = memory.drafts.createDraft({
              source: event.source,
              triggerSummary: `[${event.source}] ${event.title}`.slice(0, 300),
              title: event.title,
              preview,
              actionKind,
              actionPayloadJson: JSON.stringify({
                ...(suggestedCommandRaw ? { suggestedCommand: suggestedCommandRaw } : {}),
                ...(draftPreviewRaw ? { draftPreview: draftPreviewRaw } : {}),
                ...(event.metadata ? { metadata: event.metadata } : {}),
                tags: event.tags,
              }),
              autonomyLevel,
            });
          } catch (err) {
            log(`ingest draft create error: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        emitMissionEvent("mission", {
          type: "ingest",
          source: event.source,
          decision: decision.decision,
          activity: activityEntry,
          ...(createdDraft ? { draft: createdDraft } : {}),
        });
        scheduleCommandCenterRefresh();

        if (decision.decision === "immediate") {
          const card = createdDraft
            ? LayeredCardSchema.parse({
                id: randomUUID(),
                kind: "system",
                title: `待确认草稿 · ${event.source}: ${event.title}`,
                body: [
                  createdDraft.preview,
                  ...(suggestedCommandRaw ? ["", `建议命令：\`${suggestedCommandRaw}\``] : []),
                  "",
                  `Draft ID: \`${createdDraft.id}\``,
                ].join("\n"),
                provenance: [],
                actions: [
                  {
                    id: `draft-approve-${createdDraft.id}`,
                    label: "✅ 批准执行",
                    command: `/draft approve ${createdDraft.id}`,
                  },
                  {
                    id: `draft-dismiss-${createdDraft.id}`,
                    label: "🗑 忽略",
                    command: `/draft dismiss ${createdDraft.id}`,
                  },
                ],
                createdAt: new Date().toISOString(),
              })
            : makeSystemCard(
                `外部事件 · ${event.source}: ${event.title}`,
                event.body.slice(0, 2_000),
              );
          options.onCard?.(card);
          await broadcastToIm(card);
        } else if (decision.decision === "digest") {
          try {
            memory.digestQueue.enqueue({
              source: event.source,
              title: event.title,
              body: (event.body.trim() || event.title).slice(0, 2_000),
              urgency: event.priority,
              score: decision.score,
              ...(event.metadata ? { metaJson: JSON.stringify(event.metadata) } : {}),
            });
          } catch (err) {
            log(`ingest digest enqueue error: ${err instanceof Error ? err.message : String(err)}`);
          }
          log(
            `ingest routed to digest source=${event.source} score=${decision.score.toFixed(2)} reason=${decision.reason}`,
          );
        } else {
          log(
            `ingest routed to silent source=${event.source} score=${decision.score.toFixed(2)} reason=${decision.reason}`,
          );
        }
      },
      getMissionSnapshot: () => buildMissionSnapshot({ memory, supervisor, attentionRouter }),
      onSetExecutionMode: (mode) => {
        const saved = memory.items.setExecutionMode(mode);
        const activityEntry = memory.activity.record({
          trigger: "mission:mode",
          decision: `set:${saved}`,
          rationale: `Updated execution mode to "${saved}" via Mission Control`,
          autonomyLevel: "assist",
        });
        emitMissionEvent("mission", {
          type: "execution_mode",
          mode: saved,
          activity: activityEntry,
        });
      },
      onSetAutonomy: (capability, level) => {
        const saved = memory.activity.setAutonomyLevel(capability, level);
        const activityEntry = memory.activity.record({
          trigger: `mission:autonomy:${capability}`,
          decision: `set:${saved}`,
          rationale: `Updated autonomy level for capability "${capability}" to "${saved}" via Mission Control`,
          autonomyLevel: saved,
        });
        emitMissionEvent("mission", {
          type: "autonomy",
          capability,
          level: saved,
          activity: activityEntry,
        });
      },
      onSetMute: (minutes) => {
        let muteUntil: string | null = null;
        if (minutes <= 0) {
          attentionRouter.unmute();
        } else {
          muteUntil = attentionRouter.muteFor(minutes * 60_000);
        }
        const activityEntry = memory.activity.record({
          trigger: minutes <= 0 ? "mission:unmute" : "mission:mute",
          decision: minutes <= 0 ? "unmuted" : "muted",
          rationale:
            minutes <= 0
              ? "Unmuted proactive notifications via Mission Control"
              : `Muted proactive notifications for ${minutes}m until ${muteUntil} via Mission Control`,
          autonomyLevel: "assist",
        });
        emitMissionEvent("mission", { type: "mute", muteUntil, activity: activityEntry });
        scheduleCommandCenterRefresh();
        return { muteUntil };
      },
      onQqEvent: async (payload) => {
        const allowGroups = parseQqAllowlist(process.env.PA_QQ_ALLOW_GROUPS);
        const allowUsers = parseQqAllowlist(process.env.PA_QQ_ALLOW_USERS);
        const item = normalizeQqWebhookToVaultItem(payload, {
          allowGroups,
          allowUsers,
          privacyTier: "local_only_sensitive",
        });
        if (!item) {
          return { status: "ignored" as const };
        }
        const res = await memory.vault.ingestItem(item);
        emitMissionEvent("mission", {
          type: "qq_ingest",
          sourceId: item.sourceId,
          status: res.status,
          privacyTier: item.privacyTier,
        });
        return {
          status: res.status,
          ...(res.itemId ? { itemId: res.itemId } : {}),
          ...(res.reason ? { reason: res.reason } : {}),
          privacyTier: item.privacyTier,
        };
      },
      onQuickCapture: async (payload: QuickCapturePayload) => {
        if (payload.mode === "store") {
          const privacyTier = payload.privacyTier ?? "local_only_sensitive";
          const contextLines: string[] = [];
          if (payload.activeApp) contextLines.push(`App: ${payload.activeApp}`);
          if (payload.activeUrl) contextLines.push(`URL: ${payload.activeUrl}`);
          if (payload.filePath) contextLines.push(`File: ${payload.filePath}`);
          const rawText =
            contextLines.length > 0
              ? `${payload.text}\n\n${contextLines.join("\n")}`
              : payload.text;
          const res = await memory.vault.ingestItem({
            sourceId: "capture:quick",
            connectorKind: "quick_capture",
            externalId: `cap_${randomUUID()}`,
            domain: payload.domain ?? "notes",
            title: payload.text.trim().slice(0, 120),
            rawText,
            sourceUri: payload.activeUrl ?? payload.filePath,
            tags: Array.from(new Set(["capture", ...(payload.tags ?? [])])).slice(0, 16),
            meta: {
              ...(payload.activeApp ? { activeApp: payload.activeApp } : {}),
              ...(payload.activeUrl ? { activeUrl: payload.activeUrl } : {}),
              ...(payload.filePath ? { filePath: payload.filePath } : {}),
            },
            privacyTier,
          });
          emitMissionEvent("mission", {
            type: "capture_store",
            status: res.status,
            itemId: res.itemId,
            privacyTier,
          });
          return {
            ok: true,
            mode: "store" as const,
            status: res.status,
            ...(res.itemId ? { itemId: res.itemId } : {}),
          };
        }

        const sessionKey = payload.sessionKey ?? DEFAULT_SESSION_KEY;
        const contextLines: string[] = [];
        if (payload.activeApp) {
          contextLines.push(`Active App: ${payload.activeApp}`);
        }
        if (payload.activeUrl) {
          contextLines.push(`Active URL: ${payload.activeUrl}`);
        }
        if (payload.filePath) {
          contextLines.push(`File: ${payload.filePath}`);
        }
        const prompt =
          contextLines.length > 0
            ? `[Quick Capture]\n${contextLines.join("\n")}\n\n${payload.text}`
            : payload.text;

        const result = await routerPool.runOnSessionQueue(sessionKey, (sessionRouter) =>
          sessionRouter.handleMessage(prompt),
        );

        let mirroredToFeishu = false;
        if (payload.mirrorToFeishu) {
          const card = makeSystemCard("Quick Capture Reply", result.reply);
          options.onCard?.(card);
          await broadcastToIm(card);
          mirroredToFeishu = Boolean(feishu);
        }

        emitMissionEvent("mission", { type: "capture", sessionKey, mirroredToFeishu });
        return {
          ok: true,
          reply: result.reply,
          sessionKey,
          mirroredToFeishu,
        };
      },
      missionSubscribe: (send) => {
        missionListeners.add(send);
        return () => {
          missionListeners.delete(send);
        };
      },
      ...(feishu && feishu.getConnectionMode() === "webhook"
        ? {
            feishuWebhookPath: feishu.getWebhookPath(),
            onFeishuWebhook: (body) => feishu.handleWebhookEvent(body),
          }
        : {}),
      getHealth: () => ({
        status: "ok",
        tasks: supervisor.listTasks().length,
        cronJobs: cronScheduler.listJobs().length,
        channels: {
          telegram: Boolean(telegram),
          feishu: Boolean(feishu),
        },
      }),
    });
    webhookAddress = await webhookServer.start();
  }

  let browserSyncTimer: NodeJS.Timeout | undefined;
  let browserSyncStartupTimer: NodeJS.Timeout | undefined;
  if (process.env.PA_BROWSER_SYNC_ENABLED === "1") {
    const rawIntervalMin = Number.parseInt(process.env.PA_BROWSER_SYNC_INTERVAL_MIN ?? "1440", 10);
    const intervalMs =
      Math.max(5, Number.isFinite(rawIntervalMin) ? rawIntervalMin : 1440) * 60_000;
    const runBrowserSync = (): void => {
      void syncAllBrowserProfiles(memory.vault, { privacyTier: "local_only_sensitive" })
        .then((summaries) => {
          const added = summaries.reduce(
            (acc, s) => acc + s.historyInserted + s.bookmarksInserted,
            0,
          );
          const updated = summaries.reduce((acc, s) => acc + s.historyUpdated, 0);
          log(
            `browser sync completed profiles=${summaries.length} inserted=${added} updated=${updated}`,
          );
        })
        .catch((err) => {
          log(`browser sync error: ${err instanceof Error ? err.message : String(err)}`);
        });
    };

    const browserSources = memory.vault
      .listSources()
      .filter((s) => s.connectorKind.startsWith("chromium_"));
    const nowMs = Date.now();
    const needsCatchUp =
      browserSources.length === 0 ||
      browserSources.some((s) => {
        if (!s.lastSyncedAt) return true;
        const ms = Date.parse(s.lastSyncedAt);
        return !Number.isFinite(ms) || nowMs - ms >= intervalMs;
      });
    if (needsCatchUp) {
      browserSyncStartupTimer = setTimeout(() => {
        browserSyncStartupTimer = undefined;
        runBrowserSync();
      }, 3_000);
      browserSyncStartupTimer.unref?.();
    }

    browserSyncTimer = setInterval(runBrowserSync, intervalMs);
    browserSyncTimer.unref?.();
  }

  let qqSyncTimer: NodeJS.Timeout | undefined;
  let qqSyncStartupTimer: NodeJS.Timeout | undefined;
  if (process.env.PA_QQ_SYNC_ENABLED === "1") {
    const qqHost = process.env.PA_QQ_SSH_HOST?.trim() || "qqbot-vps";
    const rawQqIntervalMin = Number.parseInt(process.env.PA_QQ_SYNC_INTERVAL_MIN ?? "1440", 10);
    const qqIntervalMs =
      Math.max(5, Number.isFinite(rawQqIntervalMin) ? rawQqIntervalMin : 1440) * 60_000;
    const runQqSync = (): void => {
      void syncQqViaSsh(memory.vault, {
        sshHost: qqHost,
        allowGroups: parseQqAllowlist(process.env.PA_QQ_ALLOW_GROUPS),
        privacyTier: "local_only_sensitive",
      })
        .then((summary) => {
          if (summary.error) {
            log(`qq sync error host=${summary.host}: ${summary.error}`);
            return;
          }
          log(
            `qq sync completed host=${summary.host} fetched=${summary.fetched} inserted=${summary.inserted} seq=${summary.fromSeq}->${summary.toSeq}`,
          );
        })
        .catch((err) => {
          log(`qq sync error: ${err instanceof Error ? err.message : String(err)}`);
        });
    };

    const qqSource = memory.vault.getSource(`qq:ssh:${qqHost}`);
    const lastQqSyncMs = qqSource?.lastSyncedAt ? Date.parse(qqSource.lastSyncedAt) : 0;
    if (
      !Number.isFinite(lastQqSyncMs) ||
      lastQqSyncMs === 0 ||
      Date.now() - lastQqSyncMs >= qqIntervalMs
    ) {
      qqSyncStartupTimer = setTimeout(() => {
        qqSyncStartupTimer = undefined;
        runQqSync();
      }, 5_000);
      qqSyncStartupTimer.unref?.();
    }

    qqSyncTimer = setInterval(runQqSync, qqIntervalMs);
    qqSyncTimer.unref?.();
  }

  const socketClient = new SocketBusClient(supervisor.socketPath);
  socketClient.onEvent((event) => {
    if (event.type === "wave_settled") {
      if (settledWaveIds.has(event.waveId)) {
        return;
      }
      markWaveSettled(event.waveId);
      progressTracker?.onWaveSettled(event);

      const replyTarget = waveReplyTargets.get(event.waveId) ?? broadcastToIm;
      const waveEpoch = waveEpochs.get(event.waveId);
      const waveSessionKey = waveSessionKeys.get(event.waveId) ?? DEFAULT_SESSION_KEY;
      const updatesMap = waveUpdates.get(event.waveId);
      const historyIds = waveTaskIdHistory.get(event.waveId);

      waveReplyTargets.delete(event.waveId);
      waveFeishuTargets.delete(event.waveId);
      waveEpochs.delete(event.waveId);
      waveSessionKeys.delete(event.waveId);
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
        const fallbackHerdrAgent = task?.receipt?.herdrAgent ?? task?.herdrAgent;
        const fallbackHerdrOverflowFrom =
          task?.receipt?.herdrOverflowFrom ?? task?.herdrOverflowFrom;
        const fallbackHerdrOverflowReason =
          task?.receipt?.herdrOverflowReason ?? task?.herdrOverflowReason;
        const fallbackMedia = extractMediaFromReceipt(task?.receipt);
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
          ...(fallbackMedia.telemetry ? { telemetry: fallbackMedia.telemetry } : {}),
          ...(fallbackMedia.images && fallbackMedia.images.length > 0
            ? { images: fallbackMedia.images }
            : {}),
          ...(fallbackHerdrAgent ? { herdrAgent: fallbackHerdrAgent } : {}),
          ...(fallbackHerdrOverflowFrom ? { herdrOverflowFrom: fallbackHerdrOverflowFrom } : {}),
          ...(fallbackHerdrOverflowReason
            ? { herdrOverflowReason: fallbackHerdrOverflowReason }
            : {}),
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
        for (const id of consumedTaskIds) {
          taskSessionKeys.delete(id);
        }
        void deliverWorkerCompletionBatch(waveSessionKey, replyTarget, batch, {
          consumedTaskIds,
          waveMeta,
          ...(waveEpoch !== undefined ? { expectedEpoch: waveEpoch } : {}),
        });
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
        options.onCard?.(summaryCard);
        void replyTarget(summaryCard).catch((err) => {
          log(`wave summary send error: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      return;
    }
    if (event.type === "progress") {
      if (event.workerKind !== "dreaming") {
        const taskRecord =
          event.workerKind === "herdr" ? supervisor.getTask(event.taskId) : undefined;
        progressTracker?.onProgress(enrichHerdrEvent(event, taskRecord));
      }
      return;
    }
    if (event.type === "state" && event.workerKind !== "dreaming") {
      const taskRecord = supervisor.getTask(event.taskId);
      progressTracker?.onState(enrichHerdrEvent(event, taskRecord), taskRecord?.goal);
    }
    if (event.type === "block") {
      if (event.workerKind !== "dreaming") {
        progressTracker?.onBlock(event);
      }
    }
    if (event.type === "block" && event.blockKind === "need_input") {
      const prev = activeNeedInputTaskIds.get(event.taskId) ?? 0;
      activeNeedInputTaskIds.set(event.taskId, prev + 1);
      const taskRouter = getRouterForTask(event.taskId);
      void taskRouter
        .tryAutoAnswerNeedInput(event)
        .catch((err) => {
          log(`tryAutoAnswerNeedInput error: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          const current = activeNeedInputTaskIds.get(event.taskId) ?? 1;
          if (current <= 1) {
            activeNeedInputTaskIds.delete(event.taskId);
          } else {
            activeNeedInputTaskIds.set(event.taskId, current - 1);
          }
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
      const hadLiveCard =
        event.workerKind !== "dreaming" && Boolean(progressTracker?.hasMessage(event.taskId));
      const isFastHeadlessSuccess =
        Boolean(progressTracker) &&
        event.workerKind === "headless" &&
        outcome === "completed" &&
        event.durationMs < 1500 &&
        !hadLiveCard;
      const enrichedExitEvent = enrichHerdrEvent(event, taskRecord);
      const taskHerdrMeta: HerdrRoleMeta | undefined =
        event.workerKind === "herdr" && taskRecord
          ? {
              ...(taskRecord.herdrAgent ? { herdrAgent: taskRecord.herdrAgent } : {}),
              ...(taskRecord.herdrOverflowFrom
                ? { herdrOverflowFrom: taskRecord.herdrOverflowFrom }
                : {}),
              ...(taskRecord.herdrOverflowReason
                ? { herdrOverflowReason: taskRecord.herdrOverflowReason }
                : {}),
            }
          : undefined;
      const buildExitCompletionUpdate = (): WorkerCompletionUpdate =>
        buildWorkerCompletionUpdate(
          enrichedExitEvent,
          outcome,
          exitReason,
          taskGoal,
          taskHerdrMeta,
        );
      const buildWaveUpdate = (): WorkerCompletionUpdateWithWave => {
        const base = buildExitCompletionUpdate() as WorkerCompletionUpdateWithWave;
        if (waveIndex !== undefined) {
          base.waveIndex = waveIndex;
        }
        return base;
      };
      const exitMedia = extractMediaFromReceipt(event.receipt);
      if (event.workerKind !== "dreaming") {
        progressTracker?.onExit(enrichedExitEvent, exitReason, event.receipt?.worktree, exitMedia);
      }
      const exitRouter = getRouterForTask(event.taskId);
      exitRouter.recordSupervisorExit(event.taskId, outcome, {
        workerKind: event.workerKind,
        latencyMs: event.durationMs,
        reason: exitReason,
      });
      if (event.workerKind === "dreaming") {
        taskReplyTargets.delete(event.taskId);
        taskFeishuTargets.delete(event.taskId);
        taskEpochs.delete(event.taskId);
        taskSessionKeys.delete(event.taskId);
        const dreamRecord = findDreamRunFromExit(memory, event);
        if (dreamRecord) {
          const res = notifyAllRoutersDreamCompleted(dreamRecord);
          if (res.shouldSurface && res.card) {
            void broadcastToIm(res.card);
          }
          return;
        }
        const decision = router.calm.shouldSurfaceBackgroundEvent({
          kind: "dreaming",
          status: outcome,
          error: outcome === "failed" ? exitReason : undefined,
        });
        if (decision.surface || outcome === "failed") {
          void broadcastCard(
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
      if (isCancelledOrInterrupted) {
        if (isWaveAll && waveId) {
          storeWaveUpdate(waveId, buildWaveUpdate());
        }
        taskReplyTargets.delete(event.taskId);
        taskFeishuTargets.delete(event.taskId);
        taskEpochs.delete(event.taskId);
        taskSessionKeys.delete(event.taskId);
      }
      if (isWaveAll && waveId && !isCancelledOrInterrupted) {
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
        void exitRouter
          .verifyReceiptWithRework(receipt, originalSpec ? { originalSpec } : undefined)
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
              const originTarget = taskReplyTargets.get(event.taskId);
              const originFeishuTarget = taskFeishuTargets.get(event.taskId);
              const originEpoch = taskEpochs.get(event.taskId);
              const originSessionKey = taskSessionKeys.get(event.taskId);
              if (res.reworkTaskId) {
                if (originTarget) {
                  taskReplyTargets.set(res.reworkTaskId, originTarget);
                  taskReplyTargets.delete(event.taskId);
                }
                if (originFeishuTarget) {
                  taskFeishuTargets.set(res.reworkTaskId, originFeishuTarget);
                  taskFeishuTargets.delete(event.taskId);
                }
                if (originEpoch !== undefined) {
                  taskEpochs.set(res.reworkTaskId, originEpoch);
                  taskEpochs.delete(event.taskId);
                }
                if (originSessionKey !== undefined) {
                  taskSessionKeys.set(res.reworkTaskId, originSessionKey);
                  taskSessionKeys.delete(event.taskId);
                }
              }
              if (isWaveAll && waveId) {
                recordWaveTaskHistory(waveId, event.taskId);
                if (res.reworkTaskId) {
                  waveUpdates.get(waveId)?.delete(event.taskId);
                  recordWaveTaskHistory(waveId, res.reworkTaskId);
                  progressTracker?.replaceWaveTask(waveId, event.taskId, res.reworkTaskId);
                  supervisor.ackTaskSettled(event.taskId, {
                    replacedByTaskId: res.reworkTaskId,
                  });
                } else {
                  supervisor.ackTaskSettled(event.taskId);
                }
                return;
              }
              if (!callbackEnabled) {
                for (const card of res.cards) {
                  if (
                    shouldSuppressExitCardOnIm(card, {
                      hadLiveCard,
                      isFastHeadlessSuccess,
                      callbackEnabled,
                    })
                  ) {
                    continue;
                  }
                  void broadcastToIm(card);
                }
              }
              return;
            }
            taskFeishuTargets.delete(event.taskId);
            if (isWaveAll && waveId) {
              taskReplyTargets.delete(event.taskId);
              supervisor.ackTaskSettled(event.taskId);
              return;
            }
            if (callbackEnabled) {
              enqueueExitCompletion(buildExitCompletionUpdate());
              return;
            }
            for (const card of res.cards) {
              if (
                shouldSuppressExitCardOnIm(card, {
                  hadLiveCard,
                  isFastHeadlessSuccess,
                  callbackEnabled,
                })
              ) {
                continue;
              }
              void broadcastToIm(card);
            }
          })
          .catch((err) => {
            taskFeishuTargets.delete(event.taskId);
            log(
              `verifyReceiptWithRework error: ${err instanceof Error ? err.message : String(err)}`,
            );
            if (isWaveAll && waveId) {
              taskReplyTargets.delete(event.taskId);
              supervisor.ackTaskSettled(event.taskId);
              return;
            }
            if (callbackEnabled) {
              enqueueExitCompletion(buildExitCompletionUpdate());
            }
          });
        return;
      }
      taskFeishuTargets.delete(event.taskId);
      if (isWaveAll && waveId) {
        taskReplyTargets.delete(event.taskId);
        supervisor.ackTaskSettled(event.taskId);
        return;
      }
      if (callbackEnabled) {
        enqueueExitCompletion(buildExitCompletionUpdate());
        return;
      }
      const exitCards = router.socketEventToCards(event);
      for (const card of exitCards) {
        if (
          shouldSuppressExitCardOnIm(card, {
            hadLiveCard,
            isFastHeadlessSuccess,
            callbackEnabled,
          })
        ) {
          continue;
        }
        void broadcastToIm(card);
      }
      return;
    }
    // Note: router.socketEventToCards already applies router.calm.shouldNotifyState on "state" events.
    const cards = router.socketEventToCards(event);
    if (progressTracker && event.type === "state" && event.workerKind !== "dreaming") {
      return;
    }
    const blockWaveId =
      event.type === "block"
        ? (event.waveId ?? supervisor.getTask(event.taskId)?.waveId)
        : undefined;
    const blockReplyTarget =
      event.type === "block"
        ? (taskReplyTargets.get(event.taskId) ??
          (blockWaveId ? waveReplyTargets.get(blockWaveId) : undefined) ??
          broadcastToIm)
        : broadcastToIm;
    for (const card of cards) {
      void blockReplyTarget(blockWaveId ? withBatchHint(card, blockWaveId) : card).catch((err) => {
        log(`socket card send error: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  });
  await socketClient.connect();

  if (recovered.recoveredBlocked.length > 0) {
    const lines = recovered.recoveredBlocked.map(
      (t) =>
        `- ${t.taskId} [${t.workerKind}] ${t.blockReason ?? "blocked"} — /approve ${t.taskId} | /deny ${t.taskId} | /resume ${t.taskId}`,
    );
    await broadcastCard(
      makeSystemCard(
        `Recovered ${recovered.recoveredBlocked.length} Blocked Task(s)`,
        lines.join("\n"),
      ),
    );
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
      if (browserSyncStartupTimer) {
        clearTimeout(browserSyncStartupTimer);
        browserSyncStartupTimer = undefined;
      }
      if (browserSyncTimer) {
        clearInterval(browserSyncTimer);
        browserSyncTimer = undefined;
      }
      if (qqSyncStartupTimer) {
        clearTimeout(qqSyncStartupTimer);
        qqSyncStartupTimer = undefined;
      }
      if (qqSyncTimer) {
        clearInterval(qqSyncTimer);
        qqSyncTimer = undefined;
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
