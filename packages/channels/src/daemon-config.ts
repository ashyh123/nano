import { type DreamPatchGenerator, DreamScheduler, MemoryStore } from "@pa/memory";
import type { DreamRunRecord, LayeredCard } from "@pa/protocol";
import { AttentionRouter, CalmGuard, type RouterModelBackend, ThinRouter } from "@pa/router";
import { SocketBusClient, TaskSupervisor } from "@pa/supervisor";
import type {
  ChannelInboundMessage,
  FeishuAdapterConfig,
  TelegramAdapterConfig,
} from "./adapter.js";
import { type CommandCenterAdapter, CommandCenterManager } from "./command-center.js";
import { CronScheduler } from "./cron-scheduler.js";
import {
  FeishuAdapter,
  type FeishuConnectionMode,
  type FeishuReceiveIdType,
  type FeishuReplyInThreadMode,
  type FeishuWsClientFactory,
} from "./feishu-adapter.js";
import { type PopupRunner, ReminderService } from "./reminder-service.js";
import { RouterSessionPool } from "./router-pool.js";
import { TelegramAdapter } from "./telegram-adapter.js";
import { SednaWebhookServer } from "./webhook-server.js";

export const DEFAULT_WEBHOOK_PORT = 18790;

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

export function parsePort(raw: string | undefined, fallback: number): number {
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

export function resolveTelegramOptions(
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

export function resolveFeishuOptions(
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
