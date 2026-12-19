import type { CardKind, LayeredCard } from "@pa/protocol";
import { z } from "zod";
import {
  type ChannelAdapter,
  type ChannelInboundMessage,
  type ChannelMessageHandler,
  type TelegramAdapterConfig,
  TelegramAdapterConfigSchema,
} from "./adapter.js";

const DEFAULT_TELEGRAM_API_BASE_URL = "https://api.telegram.org";
const DEFAULT_POLLING_INTERVAL_MS = 2000;

const TELEGRAM_CARD_LABELS: Record<CardKind, string> = {
  dialogue: "[Dialogue]",
  task: "[Task]",
  system: "[System]",
  memory: "[Memory]",
};

const APPROVAL_PATTERN = /\bapprov(?:e|al|ed|ing)\b|\bdeny\b|审批|批准/i;

const TelegramUserSchema = z.object({
  id: z.number(),
  username: z.string().optional(),
});

const TelegramChatSchema = z.object({
  id: z.number(),
});

const TelegramMessageSchema = z.object({
  message_id: z.number(),
  chat: TelegramChatSchema,
  from: TelegramUserSchema.optional(),
  text: z.string().optional(),
  date: z.number().optional(),
});

const TelegramCallbackQuerySchema = z.object({
  id: z.string().min(1),
  from: TelegramUserSchema,
  message: z
    .object({
      message_id: z.number(),
      chat: TelegramChatSchema,
    })
    .optional(),
  data: z.string().optional(),
});

const TelegramUpdateSchema = z.object({
  update_id: z.number(),
  message: TelegramMessageSchema.optional(),
  callback_query: TelegramCallbackQuerySchema.optional(),
});

const TelegramGetUpdatesResponseSchema = z.object({
  ok: z.boolean(),
  result: z.array(TelegramUpdateSchema).optional(),
  description: z.string().optional(),
});

const TelegramApiOkResponseSchema = z.object({
  ok: z.boolean(),
  description: z.string().optional(),
});

export interface FormattedTelegramCard {
  text: string;
  replyMarkup?: Record<string, unknown>;
}

export interface TelegramAdapterOptions {
  config: TelegramAdapterConfig;
  fetchImpl?: typeof fetch;
  defaultChatId?: string;
  apiBaseUrl?: string;
}

function isApprovalRelated(card: LayeredCard): boolean {
  if (
    card.actions?.some(
      (action) => action.command.startsWith("/approve") || action.command.startsWith("/deny"),
    )
  ) {
    return true;
  }
  return APPROVAL_PATTERN.test(card.title) || APPROVAL_PATTERN.test(card.body);
}

/**
 * Formats a `LayeredCard` into Telegram message text and optional inline keyboard markup.
 */
export function formatTelegramCard(card: LayeredCard): FormattedTelegramCard {
  const label = TELEGRAM_CARD_LABELS[card.kind];
  const metaParts: string[] = [];
  if (card.taskId) {
    metaParts.push(`task=${card.taskId}`);
  }
  if (card.status) {
    metaParts.push(`status=${card.status}`);
  }
  const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";

  const lines: string[] = [`${label} ${card.title}${metaSuffix}`];
  if (card.body.trim().length > 0) {
    lines.push(card.body);
  }

  if (card.provenance.length > 0) {
    lines.push("");
    lines.push("Provenance:");
    for (const item of card.provenance) {
      const scoreText = typeof item.score === "number" ? `, score=${item.score.toFixed(3)}` : "";
      lines.push(`- [${item.layer}] ${item.label} (ref=${item.refId}${scoreText})`);
    }
  }

  let replyMarkup: Record<string, unknown> | undefined;
  if (card.kind === "task" && card.status === "blocked" && card.taskId) {
    if (isApprovalRelated(card)) {
      replyMarkup = {
        inline_keyboard: [
          [
            { text: "Approve", callback_data: `/approve ${card.taskId}` },
            { text: "Deny", callback_data: `/deny ${card.taskId}` },
          ],
        ],
      };
    } else {
      replyMarkup = {
        inline_keyboard: [[{ text: "Resume", callback_data: `/resume ${card.taskId}` }]],
      };
    }
  }

  return {
    text: lines.join("\n"),
    ...(replyMarkup ? { replyMarkup } : {}),
  };
}

/**
 * Telegram Bot API adapter using Node 22 global `fetch` (zero external runtime dependencies).
 */
export class TelegramAdapter implements ChannelAdapter {
  readonly channelName = "telegram";

  private readonly config: TelegramAdapterConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultChatId?: string;
  private readonly apiBaseUrl: string;
  private readonly allowedChatIds: ReadonlySet<string>;
  private readonly handlers: ChannelMessageHandler[] = [];

  private offset = 0;
  private running = false;
  private inFlightPollPromise: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: TelegramAdapterOptions) {
    this.config = TelegramAdapterConfigSchema.parse(options.config);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.defaultChatId = options.defaultChatId;
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_TELEGRAM_API_BASE_URL).replace(/\/+$/, "");
    this.allowedChatIds = new Set(this.config.allowedChatIds ?? []);
  }

  onMessage(handler: ChannelMessageHandler): void {
    this.handlers.push(handler);
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    const intervalMs = this.config.pollingIntervalMs ?? DEFAULT_POLLING_INTERVAL_MS;
    this.pollTimer = setInterval(() => {
      if (!this.running || this.inFlightPollPromise !== null) {
        return;
      }
      const pollPromise = this.pollOnce()
        .then(() => undefined)
        .catch(() => {
          // Swallow transient polling errors so the background timer keeps running.
        })
        .finally(() => {
          if (this.inFlightPollPromise === pollPromise) {
            this.inFlightPollPromise = null;
          }
        });
      this.inFlightPollPromise = pollPromise;
    }, intervalMs);
    this.pollTimer.unref();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.inFlightPollPromise !== null) {
      await this.inFlightPollPromise;
    }
  }

  async sendCard(card: LayeredCard, chatId?: string): Promise<void> {
    const targetChatId = chatId ?? this.defaultChatId;
    if (!targetChatId) {
      throw new Error("TelegramAdapter.sendCard requires a chatId or defaultChatId");
    }

    const formatted = formatTelegramCard(card);
    const body: Record<string, unknown> = {
      chat_id: targetChatId,
      text: formatted.text,
    };
    if (formatted.replyMarkup) {
      body.reply_markup = formatted.replyMarkup;
    }

    const raw = await this.callApi("sendMessage", body);
    const parsed = TelegramApiOkResponseSchema.safeParse(raw);
    if (!parsed.success || !parsed.data.ok) {
      const reason = parsed.success ? (parsed.data.description ?? "unknown error") : "invalid body";
      throw new Error(`Telegram sendMessage failed: ${reason}`);
    }
  }

  async pollOnce(): Promise<ChannelInboundMessage[]> {
    const raw = await this.callApi("getUpdates", {
      offset: this.offset,
      timeout: 0,
    });
    const parsed = TelegramGetUpdatesResponseSchema.safeParse(raw);
    if (!parsed.success || !parsed.data.ok) {
      const reason = parsed.success ? (parsed.data.description ?? "unknown error") : "invalid body";
      throw new Error(`Telegram getUpdates failed: ${reason}`);
    }

    const dispatched: ChannelInboundMessage[] = [];
    for (const update of parsed.data.result ?? []) {
      this.offset = Math.max(this.offset, update.update_id + 1);

      if (update.message && typeof update.message.text === "string") {
        const chatId = String(update.message.chat.id);
        if (!this.isChatAllowed(chatId)) {
          continue;
        }
        const inbound: ChannelInboundMessage = {
          id: `tg-msg-${update.update_id}-${update.message.message_id}`,
          channel: this.channelName,
          senderId: String(update.message.from?.id ?? update.message.chat.id),
          text: update.message.text,
          sessionId: `tg:${chatId}`,
          metadata: {
            updateId: update.update_id,
            chatId,
            messageId: update.message.message_id,
            ...(update.message.from?.username ? { username: update.message.from.username } : {}),
          },
          receivedAt:
            update.message.date !== undefined
              ? new Date(update.message.date * 1000).toISOString()
              : new Date().toISOString(),
        };
        await this.dispatch(inbound);
        dispatched.push(inbound);
        continue;
      }

      if (update.callback_query && typeof update.callback_query.data === "string") {
        const cb = update.callback_query;
        const callbackData = update.callback_query.data;
        const chatId = cb.message ? String(cb.message.chat.id) : undefined;
        if (!chatId || !this.isChatAllowed(chatId)) {
          continue;
        }
        await this.answerCallbackQuery(cb.id);
        const inbound: ChannelInboundMessage = {
          id: `tg-cb-${update.update_id}-${cb.id}`,
          channel: this.channelName,
          senderId: String(cb.from.id),
          text: callbackData,
          sessionId: `tg:${chatId}`,
          metadata: {
            updateId: update.update_id,
            callbackQueryId: cb.id,
            chatId,
            isCallbackQuery: true,
            ...(cb.message ? { messageId: cb.message.message_id } : {}),
            ...(cb.from.username ? { username: cb.from.username } : {}),
          },
          receivedAt: new Date().toISOString(),
        };
        await this.dispatch(inbound);
        dispatched.push(inbound);
      }
    }

    return dispatched;
  }

  private isChatAllowed(chatId: string): boolean {
    return this.allowedChatIds.has(chatId);
  }

  private async answerCallbackQuery(callbackQueryId: string): Promise<void> {
    const raw = await this.callApi("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
    });
    const parsed = TelegramApiOkResponseSchema.safeParse(raw);
    if (!parsed.success || !parsed.data.ok) {
      const reason = parsed.success ? (parsed.data.description ?? "unknown error") : "invalid body";
      throw new Error(`Telegram answerCallbackQuery failed: ${reason}`);
    }
  }

  private async dispatch(message: ChannelInboundMessage): Promise<void> {
    for (const handler of this.handlers) {
      await handler(message);
    }
  }

  private async callApi(method: string, payload: Record<string, unknown>): Promise<unknown> {
    const url = `${this.apiBaseUrl}/bot${this.config.botToken}/${method}`;
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      throw new Error(`Telegram API ${method} HTTP ${response.status}`);
    }

    return response.json();
  }
}
