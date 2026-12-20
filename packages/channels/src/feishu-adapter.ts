import crypto from "node:crypto";
import { EventDispatcher, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import type { CardKind, LayeredCard } from "@pa/protocol";
import { z } from "zod";
import {
  type ChannelAdapter,
  type ChannelInboundMessage,
  type ChannelMessageHandler,
  type FeishuAdapterConfig,
  FeishuAdapterConfigSchema,
} from "./adapter.js";
import { normalizeWebhookPath } from "./webhook-server.js";

const DEFAULT_FEISHU_API_BASE_URL = "https://open.feishu.cn";
const DEFAULT_TOKEN_EXPIRE_SECONDS = 7200;

const FEISHU_HEADER_TEMPLATES: Record<CardKind, string> = {
  dialogue: "blue",
  task: "purple",
  system: "grey",
  memory: "green",
};

const FeishuTokenResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  tenant_access_token: z.string().min(1).optional(),
  expire: z.number().positive().optional(),
});

const FeishuApiResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: z
    .object({
      message_id: z.string().optional(),
    })
    .optional(),
});

const FeishuTextContentSchema = z.object({
  text: z.string(),
});

const FeishuUrlVerificationSchema = z.object({
  type: z.literal("url_verification"),
  challenge: z.string(),
  token: z.string().optional(),
});

const FeishuMentionSchema = z.object({
  key: z.string(),
});

const FeishuMessageBodySchema = z.object({
  message_id: z.string().min(1),
  chat_id: z.string().nullish(),
  chat_type: z.string().nullish(),
  message_type: z.string(),
  content: z.string(),
  create_time: z.union([z.string(), z.number()]).nullish(),
  mentions: z.array(FeishuMentionSchema).nullish(),
});

const FeishuSenderSchema = z.object({
  sender_id: z
    .object({
      open_id: z.string().nullish(),
      user_id: z.string().nullish(),
      union_id: z.string().nullish(),
    })
    .nullish(),
});

const FeishuReceiveMessageEventSchema = z.object({
  header: z.object({
    event_id: z.string().nullish(),
    event_type: z.literal("im.message.receive_v1"),
    token: z.string().nullish(),
  }),
  event: z.object({
    sender: FeishuSenderSchema.nullish(),
    message: FeishuMessageBodySchema,
  }),
});

const FeishuSdkReceiveMessageDataSchema = z.object({
  event_id: z.string().nullish(),
  event_type: z.string().nullish(),
  sender: FeishuSenderSchema.nullish(),
  message: FeishuMessageBodySchema,
});

const FeishuCardActionV2Schema = z.object({
  header: z.object({
    event_id: z.string().optional(),
    event_type: z.literal("card.action.trigger"),
    token: z.string().optional(),
  }),
  event: z.object({
    operator: z
      .object({
        open_id: z.string().optional(),
        user_id: z.string().optional(),
      })
      .optional(),
    context: z
      .object({
        open_chat_id: z.string().optional(),
        open_message_id: z.string().optional(),
      })
      .optional(),
    action: z.object({
      value: z.unknown(),
      tag: z.string().optional(),
      option: z.string().optional(),
    }),
  }),
});

const FeishuCardActionV1Schema = z.object({
  token: z.string().optional(),
  open_id: z.string().optional(),
  user_id: z.string().optional(),
  open_message_id: z.string().optional(),
  open_chat_id: z.string().optional(),
  action: z.object({
    value: z.unknown(),
    tag: z.string().optional(),
    option: z.string().optional(),
  }),
});

const FeishuSdkCardActionDataSchema = z.object({
  event_id: z.string().nullish(),
  event_type: z.string().nullish(),
  operator: z
    .object({
      open_id: z.string().nullish(),
      user_id: z.string().nullish(),
    })
    .nullish(),
  context: z
    .object({
      open_chat_id: z.string().nullish(),
      open_message_id: z.string().nullish(),
    })
    .nullish(),
  open_id: z.string().nullish(),
  user_id: z.string().nullish(),
  open_chat_id: z.string().nullish(),
  open_message_id: z.string().nullish(),
  action: z.object({
    value: z.unknown(),
    tag: z.string().nullish(),
    option: z.string().nullish(),
  }),
});

export type FeishuReceiveIdType = "chat_id" | "open_id";
export type FeishuConnectionMode = NonNullable<FeishuAdapterConfig["connectionMode"]>;

export interface FeishuWsClientLike {
  start(params: { eventDispatcher: EventDispatcher }): Promise<void>;
  close?(params?: { force?: boolean }): void | Promise<void>;
  stop?(): void | Promise<void>;
}

export type FeishuWsClientFactory = (params: {
  appId: string;
  appSecret: string;
  loggerLevel: LoggerLevel;
}) => FeishuWsClientLike;

export interface FeishuAdapterOptions {
  config: FeishuAdapterConfig;
  fetchImpl?: typeof fetch;
  defaultReceiveId?: string;
  receiveIdType?: FeishuReceiveIdType;
  apiBaseUrl?: string;
  wsClientFactory?: FeishuWsClientFactory;
  onError?: (context: string, err: unknown) => void;
  logger?: (message: string) => void;
}

export interface FeishuWebhookResponse {
  status: number;
  body: Record<string, unknown>;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function decryptFeishuPayload(
  encrypted: string,
  encryptKey: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const key = crypto.createHash("sha256").update(encryptKey, "utf8").digest();
    const buf = Buffer.from(encrypted, "base64");
    if (buf.length < 16) {
      return { ok: false, error: "Encrypted payload too short (< 16 bytes)" };
    }
    const iv = buf.subarray(0, 16);
    const ciphertext = buf.subarray(16);
    const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      "utf8",
    );
    const parsed: unknown = JSON.parse(plaintext);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "Decrypted payload is not a JSON object" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function extractWebhookToken(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  if ("header" in payload && typeof payload.header === "object" && payload.header !== null) {
    if ("token" in payload.header && typeof payload.header.token === "string") {
      return payload.header.token;
    }
  }
  if ("token" in payload && typeof payload.token === "string") {
    return payload.token;
  }
  return undefined;
}

function extractActionText(value: unknown, option?: string): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && value !== null) {
    if ("command" in value && typeof value.command === "string") {
      return value.command;
    }
    if ("text" in value && typeof value.text === "string") {
      return value.text;
    }
  }
  if (typeof option === "string") {
    return option;
  }
  return JSON.stringify(value ?? "");
}

function stripFeishuMentions(text: string, mentions?: Array<{ key: string }> | null): string {
  let cleaned = text.replace(/@_user_\d+\s*/g, "");
  if (mentions) {
    for (const mention of mentions) {
      if (mention.key) {
        cleaned = cleaned.split(mention.key).join("");
      }
    }
  }
  return cleaned.trim();
}

function parseFeishuTimestamp(raw?: string | number | null): string {
  if (raw === undefined || raw === null || raw === "") {
    return new Date().toISOString();
  }
  const ms = Number(raw);
  if (Number.isFinite(ms) && ms > 0) {
    return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

/**
 * Strips raw Markdown syntax that Feishu plain `text` messages do not render.
 */
export function formatFeishuPlainText(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inCodeBlock = false;

  for (const rawLine of lines) {
    if (rawLine.trimStart().startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) {
      out.push(rawLine);
      continue;
    }

    let line = rawLine;
    // Strip heading markers (# / ## / ### ...)
    line = line.replace(/^\s{0,3}#{1,6}\s+/, "");
    // Convert markdown bullets (- / *) to clean dot bullets
    line = line.replace(/^(\s*)[-*]\s+/, "$1• ");
    // Strip inline bold/code markers while preserving inner text
    line = line.replace(/\*\*([^*]+)\*\*/g, "$1");
    line = line.replace(/__([^_]+)__/g, "$1");
    line = line.replace(/`([^`]+)`/g, "$1");
    out.push(line);
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Converts Markdown headings unsupported by Feishu interactive card markdown
 * into bold lines so card content renders cleanly.
 */
export function sanitizeFeishuCardMarkdown(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inCodeBlock = false;

  for (const rawLine of lines) {
    if (rawLine.trimStart().startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      out.push(rawLine);
      continue;
    }
    if (inCodeBlock) {
      out.push(rawLine);
      continue;
    }
    const headingMatch = rawLine.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch?.[1]) {
      out.push(`**${headingMatch[1]}**`);
      continue;
    }
    out.push(rawLine);
  }

  return out.join("\n").trim();
}

/**
 * Formats a `LayeredCard` as a Feishu interactive card payload.
 */
export function formatFeishuInteractiveCard(card: LayeredCard): Record<string, unknown> {
  const statusSuffix =
    card.status && !card.title.toLowerCase().includes(card.status.toLowerCase())
      ? ` (${card.status})`
      : "";
  const titleText = `${card.title}${statusSuffix}`;

  const elements: Record<string, unknown>[] = [];
  const cleanedBody = sanitizeFeishuCardMarkdown(card.body);
  if (cleanedBody.length > 0) {
    elements.push({
      tag: "markdown",
      content: cleanedBody,
    });
  }

  if (card.actions && card.actions.length > 0) {
    elements.push({
      tag: "action",
      actions: card.actions.map((action) => ({
        tag: "button",
        text: {
          tag: "plain_text",
          content: action.label,
        },
        value: {
          id: action.id,
          command: action.command,
        },
      })),
    });
  }

  if (elements.length === 0) {
    elements.push({
      tag: "markdown",
      content: card.title.trim() || "…",
    });
  }

  return {
    config: {
      wide_screen_mode: true,
    },
    header: {
      template: FEISHU_HEADER_TEMPLATES[card.kind],
      title: {
        tag: "plain_text",
        content: titleText,
      },
    },
    elements,
  };
}

/**
 * Feishu Open Platform adapter supporting official WebSocket Long Connection mode
 * and webhook event parsing, with cached `tenant_access_token` auth.
 */
export class FeishuAdapter implements ChannelAdapter {
  readonly channelName = "feishu";
  readonly connectionMode: FeishuConnectionMode;

  private readonly config: FeishuAdapterConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultReceiveId?: string;
  private readonly receiveIdType: FeishuReceiveIdType;
  private readonly apiBaseUrl: string;
  private readonly wsClientFactory?: FeishuWsClientFactory;
  private readonly onError?: (context: string, err: unknown) => void;
  private readonly logger?: (message: string) => void;
  private readonly handlers: ChannelMessageHandler[] = [];
  private readonly seenMessageIds = new Set<string>();
  private readonly seenActionEventIds = new Set<string>();

  private cachedToken: string | null = null;
  private tokenExpiresAtMs = 0;
  private inFlightTokenPromise: Promise<string> | null = null;
  private lastReceiveId: string | undefined;
  private wsClient: FeishuWsClientLike | null = null;
  private running = false;

  constructor(options: FeishuAdapterOptions) {
    this.config = FeishuAdapterConfigSchema.parse(options.config);
    this.connectionMode = this.config.connectionMode ?? "websocket";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.defaultReceiveId = options.defaultReceiveId;
    this.receiveIdType = options.receiveIdType ?? "chat_id";
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_FEISHU_API_BASE_URL).replace(/\/+$/, "");
    this.wsClientFactory = options.wsClientFactory;
    this.onError = options.onError;
    this.logger = options.logger;
  }

  getConnectionMode(): FeishuConnectionMode {
    return this.connectionMode;
  }

  getWebhookPath(): string {
    return normalizeWebhookPath(this.config.webhookPath);
  }

  getLastReceiveId(): string | undefined {
    return this.lastReceiveId;
  }

  onMessage(handler: ChannelMessageHandler): void {
    this.handlers.push(handler);
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    if (this.connectionMode === "webhook") {
      return;
    }

    const eventDispatcher = new EventDispatcher({
      ...(this.config.verificationToken
        ? { verificationToken: this.config.verificationToken }
        : {}),
      ...(this.config.encryptKey ? { encryptKey: this.config.encryptKey } : {}),
      loggerLevel: LoggerLevel.error,
    });

    eventDispatcher.register({
      "im.message.receive_v1": async (data) => {
        if (this.wsClientFactory) {
          await this.handleSdkReceiveMessage(data);
          return;
        }
        // Avoid blocking Feishu's 3-second WebSocket ACK while the Router/LLM runs
        void this.handleSdkReceiveMessage(data).catch((err) => {
          this.reportError("ws:im.message.receive_v1", err);
        });
      },
      "card.action.trigger": async (data: unknown) => {
        if (this.wsClientFactory) {
          await this.handleSdkCardAction(data);
          return;
        }
        void this.handleSdkCardAction(data).catch((err) => {
          this.reportError("ws:card.action.trigger", err);
        });
      },
    });

    const wsParams = {
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      loggerLevel: LoggerLevel.error,
    };
    const wsClient = this.wsClientFactory ? this.wsClientFactory(wsParams) : new WSClient(wsParams);

    this.wsClient = wsClient;
    try {
      await wsClient.start({ eventDispatcher });
    } catch (err) {
      this.wsClient = null;
      this.running = false;
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Feishu WebSocket start failed: ${this.redactSecret(message)}`);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    const client = this.wsClient;
    this.wsClient = null;
    if (client) {
      if (typeof client.close === "function") {
        await client.close({ force: true });
      } else if (typeof client.stop === "function") {
        await client.stop();
      }
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  async sendCard(card: LayeredCard, receiveId?: string): Promise<void> {
    await this.sendCardWithId(card, receiveId);
  }

  async sendCardWithId(card: LayeredCard, receiveId?: string): Promise<string | undefined> {
    const targetReceiveId = receiveId ?? this.defaultReceiveId ?? this.lastReceiveId;
    if (!targetReceiveId) {
      throw new Error(
        "FeishuAdapter.sendCard requires a receiveId, defaultReceiveId, or prior inbound chat",
      );
    }

    const token = await this.getTenantAccessToken();
    const sendAsPlainText =
      card.kind === "dialogue" && (!card.actions || card.actions.length === 0);
    const msgType = sendAsPlainText ? "text" : "interactive";
    const payloadContent = sendAsPlainText
      ? {
          text:
            formatFeishuPlainText(card.body) || formatFeishuPlainText(card.title) || "（空回复）",
        }
      : formatFeishuInteractiveCard(card);
    const resolvedReceiveIdType: FeishuReceiveIdType = targetReceiveId.startsWith("ou_")
      ? "open_id"
      : targetReceiveId.startsWith("oc_")
        ? "chat_id"
        : this.receiveIdType;
    const url = `${this.apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(resolvedReceiveIdType)}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          receive_id: targetReceiveId,
          msg_type: msgType,
          content: JSON.stringify(payloadContent),
        }),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Feishu sendCard request failed: ${this.redactSecret(message)}`);
    }

    if (!response.ok) {
      throw await this.formatHttpError("Feishu sendCard", response);
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Feishu sendCard invalid JSON: ${this.redactSecret(message)}`);
    }

    const parsed = FeishuApiResponseSchema.safeParse(rawJson);
    if (!parsed.success || parsed.data.code !== 0) {
      const reason = parsed.success
        ? (parsed.data.msg ?? `code ${parsed.data.code}`)
        : "invalid body";
      throw new Error(`Feishu sendCard failed: ${this.redactSecret(reason)}`);
    }

    return parsed.data.data?.message_id;
  }

  async updateCard(messageId: string, card: LayeredCard): Promise<void> {
    if (!messageId) {
      throw new Error("FeishuAdapter.updateCard requires a messageId");
    }

    const token = await this.getTenantAccessToken();
    const url = `${this.apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          content: JSON.stringify(formatFeishuInteractiveCard(card)),
        }),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Feishu updateCard request failed: ${this.redactSecret(message)}`);
    }

    if (!response.ok) {
      throw await this.formatHttpError("Feishu updateCard", response);
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Feishu updateCard invalid JSON: ${this.redactSecret(message)}`);
    }

    const parsed = FeishuApiResponseSchema.safeParse(rawJson);
    if (!parsed.success || parsed.data.code !== 0) {
      const reason = parsed.success
        ? (parsed.data.msg ?? `code ${parsed.data.code}`)
        : "invalid body";
      throw new Error(`Feishu updateCard failed: ${this.redactSecret(reason)}`);
    }
  }

  async handleWebhookEvent(payload: unknown): Promise<FeishuWebhookResponse> {
    if (typeof payload !== "object" || payload === null) {
      return { status: 400, body: { error: "Invalid webhook payload" } };
    }

    let effectivePayload: unknown = payload;
    if ("encrypt" in payload && payload.encrypt !== undefined) {
      if (!this.config.encryptKey) {
        return { status: 401, body: { error: "Encrypt key is not configured" } };
      }
      if (typeof payload.encrypt !== "string" || payload.encrypt.length === 0) {
        this.reportError("webhook:decrypt", "Invalid encrypted payload");
        return { status: 400, body: { error: "Failed to decrypt webhook payload" } };
      }
      const decrypted = decryptFeishuPayload(payload.encrypt, this.config.encryptKey);
      if (!decrypted.ok) {
        this.reportError("webhook:decrypt", decrypted.error);
        return { status: 400, body: { error: "Failed to decrypt webhook payload" } };
      }
      effectivePayload = decrypted.value;
    }

    if (this.connectionMode === "webhook" && !this.config.verificationToken) {
      return { status: 401, body: { error: "Verification token is required in webhook mode" } };
    }

    if (this.config.verificationToken !== undefined) {
      const providedToken = extractWebhookToken(effectivePayload);
      if (!providedToken || !constantTimeEquals(providedToken, this.config.verificationToken)) {
        return { status: 401, body: { error: "Invalid verification token" } };
      }
    }

    const verification = FeishuUrlVerificationSchema.safeParse(effectivePayload);
    if (verification.success) {
      return { status: 200, body: { challenge: verification.data.challenge } };
    }

    const asyncAck = this.connectionMode === "webhook";

    const messageEvent = FeishuReceiveMessageEventSchema.safeParse(effectivePayload);
    if (messageEvent.success) {
      const { header, event } = messageEvent.data;
      const dispatched = await this.handleReceiveMessageEvent(
        {
          eventId: header.event_id ?? undefined,
          eventType: header.event_type,
          sender: event.sender,
          message: event.message,
        },
        { asyncDispatch: asyncAck },
      );
      return dispatched
        ? { status: 200, body: { ok: true } }
        : { status: 200, body: { ok: true, ignored: true } };
    }

    const cardActionV2 = FeishuCardActionV2Schema.safeParse(effectivePayload);
    if (cardActionV2.success) {
      const { header, event } = cardActionV2.data;
      await this.handleCardActionEvent(
        {
          eventId: header.event_id,
          eventType: header.event_type,
          senderId: event.operator?.open_id ?? event.operator?.user_id ?? "unknown",
          chatId: event.context?.open_chat_id,
          messageId: event.context?.open_message_id,
          actionValue: event.action.value,
          actionTag: event.action.tag,
          actionOption: event.action.option,
        },
        { asyncDispatch: asyncAck },
      );
      return { status: 200, body: { ok: true } };
    }

    const cardActionV1 = FeishuCardActionV1Schema.safeParse(effectivePayload);
    if (cardActionV1.success) {
      const data = cardActionV1.data;
      await this.handleCardActionEvent(
        {
          senderId: data.open_id ?? data.user_id ?? "unknown",
          chatId: data.open_chat_id,
          messageId: data.open_message_id,
          actionValue: data.action.value,
          actionTag: data.action.tag,
          actionOption: data.action.option,
        },
        { asyncDispatch: asyncAck },
      );
      return { status: 200, body: { ok: true } };
    }

    return { status: 200, body: { ok: true, ignored: true } };
  }

  private async handleSdkReceiveMessage(payload: unknown): Promise<void> {
    const wrapped = FeishuReceiveMessageEventSchema.safeParse(payload);
    if (wrapped.success) {
      await this.handleReceiveMessageEvent({
        eventId: wrapped.data.header.event_id ?? undefined,
        eventType: wrapped.data.header.event_type,
        sender: wrapped.data.event.sender,
        message: wrapped.data.event.message,
      });
      return;
    }

    const flattened = FeishuSdkReceiveMessageDataSchema.safeParse(payload);
    if (!flattened.success) {
      this.reportError("ws:parse_receive_message", flattened.error.message);
      return;
    }
    await this.handleReceiveMessageEvent({
      eventId: flattened.data.event_id ?? undefined,
      eventType: flattened.data.event_type ?? "im.message.receive_v1",
      sender: flattened.data.sender,
      message: flattened.data.message,
    });
  }

  private async handleSdkCardAction(payload: unknown): Promise<void> {
    const wrapped = FeishuCardActionV2Schema.safeParse(payload);
    if (wrapped.success) {
      const { header, event } = wrapped.data;
      await this.handleCardActionEvent({
        eventId: header.event_id,
        eventType: header.event_type,
        senderId: event.operator?.open_id ?? event.operator?.user_id ?? "unknown",
        chatId: event.context?.open_chat_id,
        messageId: event.context?.open_message_id,
        actionValue: event.action.value,
        actionTag: event.action.tag,
        actionOption: event.action.option,
      });
      return;
    }

    const flattened = FeishuSdkCardActionDataSchema.safeParse(payload);
    if (!flattened.success) {
      this.reportError("ws:parse_card_action", flattened.error.message);
      return;
    }
    const data = flattened.data;
    await this.handleCardActionEvent({
      eventId: data.event_id ?? undefined,
      eventType: data.event_type ?? "card.action.trigger",
      senderId:
        data.operator?.open_id ??
        data.operator?.user_id ??
        data.open_id ??
        data.user_id ??
        "unknown",
      chatId: data.context?.open_chat_id ?? data.open_chat_id ?? undefined,
      messageId: data.context?.open_message_id ?? data.open_message_id ?? undefined,
      actionValue: data.action.value,
      actionTag: data.action.tag ?? undefined,
      actionOption: data.action.option ?? undefined,
    });
  }

  private markSeen(set: Set<string>, id: string): boolean {
    if (set.has(id)) {
      return false;
    }
    set.add(id);
    if (set.size > 500) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) {
        set.delete(oldest);
      }
    }
    return true;
  }

  private async handleReceiveMessageEvent(
    params: {
      eventId?: string;
      eventType: string;
      sender?: z.infer<typeof FeishuSenderSchema> | null;
      message: z.infer<typeof FeishuMessageBodySchema>;
    },
    opts?: { asyncDispatch?: boolean },
  ): Promise<boolean> {
    const { eventId, eventType, sender, message } = params;
    if (!this.markSeen(this.seenMessageIds, message.message_id)) {
      return false;
    }

    const senderIds = sender?.sender_id;
    const senderId = senderIds?.open_id ?? senderIds?.user_id ?? senderIds?.union_id ?? "unknown";
    const candidateReceiveId =
      this.receiveIdType === "open_id"
        ? (senderIds?.open_id ?? undefined)
        : (message.chat_id ?? undefined);
    if (candidateReceiveId) {
      this.lastReceiveId = candidateReceiveId;
    }
    if (message.message_type !== "text") {
      this.logInfo(
        `[feishu] ignoring non-text message type=${message.message_type} id=${message.message_id}`,
      );
      return false;
    }

    let rawContent: unknown;
    try {
      rawContent = JSON.parse(message.content);
    } catch {
      return false;
    }

    const content = FeishuTextContentSchema.safeParse(rawContent);
    if (!content.success) {
      this.reportError("receive_message:parse_content", content.error.message);
      return false;
    }

    const cleanedText = stripFeishuMentions(content.data.text, message.mentions);
    if (cleanedText.length === 0) {
      return false;
    }

    const inbound: ChannelInboundMessage = {
      id: `feishu-msg-${message.message_id}`,
      channel: this.channelName,
      senderId,
      text: cleanedText,
      ...(message.chat_id ? { sessionId: `feishu:${message.chat_id}` } : {}),
      metadata: {
        eventType,
        messageId: message.message_id,
        messageType: message.message_type,
        ...(eventId ? { eventId } : {}),
        ...(message.chat_id ? { chatId: message.chat_id } : {}),
        ...(message.chat_type ? { chatType: message.chat_type } : {}),
      },
      receivedAt: parseFeishuTimestamp(message.create_time),
    };
    if (opts?.asyncDispatch) {
      void this.dispatch(inbound).catch((err) => {
        this.reportError("webhook:im.message.receive_v1", err);
      });
      return true;
    }
    await this.dispatch(inbound);
    return true;
  }

  private async handleCardActionEvent(
    params: {
      eventId?: string;
      eventType?: string;
      senderId: string;
      chatId?: string;
      messageId?: string;
      actionValue: unknown;
      actionTag?: string;
      actionOption?: string;
    },
    opts?: { asyncDispatch?: boolean },
  ): Promise<void> {
    const {
      eventId,
      eventType,
      senderId,
      chatId,
      messageId,
      actionValue,
      actionTag,
      actionOption,
    } = params;
    if (eventId && !this.markSeen(this.seenActionEventIds, eventId)) {
      return;
    }
    const candidateReceiveId =
      this.receiveIdType === "open_id" ? (senderId !== "unknown" ? senderId : undefined) : chatId;
    if (candidateReceiveId) {
      this.lastReceiveId = candidateReceiveId;
    }
    const inbound: ChannelInboundMessage = {
      id: `feishu-action-${eventId ?? messageId ?? Date.now()}`,
      channel: this.channelName,
      senderId,
      text: extractActionText(actionValue, actionOption),
      ...(chatId ? { sessionId: `feishu:${chatId}` } : {}),
      metadata: {
        ...(eventType ? { eventType } : {}),
        isCardAction: true,
        ...(eventId ? { eventId } : {}),
        ...(chatId ? { chatId } : {}),
        ...(messageId ? { messageId } : {}),
        ...(actionTag ? { actionTag } : {}),
      },
      receivedAt: new Date().toISOString(),
    };
    if (opts?.asyncDispatch) {
      void this.dispatch(inbound).catch((err) => {
        this.reportError("webhook:card.action.trigger", err);
      });
      return;
    }
    await this.dispatch(inbound);
  }

  private logInfo(message: string): void {
    const redacted = this.redactSecret(message);
    if (this.logger) {
      this.logger(redacted);
    } else {
      console.debug(redacted);
    }
  }

  private reportError(context: string, err: unknown): void {
    if (!this.onError) {
      return;
    }
    const raw = err instanceof Error ? err.message : String(err);
    this.onError(context, new Error(this.redactSecret(raw)));
  }

  private async formatHttpError(prefix: string, response: Response): Promise<Error> {
    const raw = await response.text().catch(() => "");
    const redacted = this.redactSecret(raw).replace(/\s+/g, " ").trim();
    const detail = redacted.length > 240 ? `${redacted.slice(0, 239)}…` : redacted;
    return new Error(
      detail.length > 0
        ? `${prefix} HTTP ${response.status}: ${detail}`
        : `${prefix} HTTP ${response.status}`,
    );
  }

  private redactSecret(text: string): string {
    const secrets = [
      this.config.appSecret,
      this.config.verificationToken,
      this.config.encryptKey,
      this.cachedToken,
    ];
    let redacted = text;
    for (const secret of secrets) {
      if (secret && secret.length > 0) {
        redacted = redacted.split(secret).join("[REDACTED]");
      }
    }
    return redacted;
  }

  private async getTenantAccessToken(): Promise<string> {
    if (this.cachedToken !== null && Date.now() < this.tokenExpiresAtMs) {
      return this.cachedToken;
    }

    if (this.inFlightTokenPromise !== null) {
      return this.inFlightTokenPromise;
    }

    this.inFlightTokenPromise = this.fetchTenantAccessToken().finally(() => {
      this.inFlightTokenPromise = null;
    });
    return this.inFlightTokenPromise;
  }

  private async fetchTenantAccessToken(): Promise<string> {
    const url = `${this.apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          app_id: this.config.appId,
          app_secret: this.config.appSecret,
        }),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Feishu tenant_access_token request failed: ${this.redactSecret(message)}`);
    }

    if (!response.ok) {
      throw new Error(`Feishu tenant_access_token HTTP ${response.status}`);
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Feishu tenant_access_token invalid JSON: ${this.redactSecret(message)}`);
    }

    const parsed = FeishuTokenResponseSchema.safeParse(rawJson);
    if (!parsed.success || parsed.data.code !== 0 || !parsed.data.tenant_access_token) {
      const reason = parsed.success
        ? (parsed.data.msg ?? `code ${parsed.data.code}`)
        : "invalid body";
      throw new Error(`Feishu tenant_access_token failed: ${this.redactSecret(reason)}`);
    }

    const expireSeconds = parsed.data.expire ?? DEFAULT_TOKEN_EXPIRE_SECONDS;
    const bufferSeconds = expireSeconds > 120 ? 60 : Math.floor(expireSeconds * 0.1);
    const ttlMs = Math.max(expireSeconds - bufferSeconds, 1) * 1000;

    this.cachedToken = parsed.data.tenant_access_token;
    this.tokenExpiresAtMs = Date.now() + ttlMs;
    return this.cachedToken;
  }

  private async dispatch(message: ChannelInboundMessage): Promise<void> {
    for (const handler of this.handlers) {
      await handler(message);
    }
  }
}
