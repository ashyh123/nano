import crypto from "node:crypto";
import type { CardKind, LayeredCard } from "@pa/protocol";
import { z } from "zod";
import {
  type ChannelAdapter,
  type ChannelInboundMessage,
  type ChannelMessageHandler,
  type FeishuAdapterConfig,
  FeishuAdapterConfigSchema,
} from "./adapter.js";

const DEFAULT_FEISHU_API_BASE_URL = "https://open.feishu.cn";
const DEFAULT_TOKEN_EXPIRE_SECONDS = 7200;

const FEISHU_HEADER_TEMPLATES: Record<CardKind, string> = {
  dialogue: "blue",
  task: "purple",
  system: "grey",
  memory: "green",
};

const FEISHU_CARD_LABELS: Record<CardKind, string> = {
  dialogue: "[Dialogue]",
  task: "[Task]",
  system: "[System]",
  memory: "[Memory]",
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
});

const FeishuTextContentSchema = z.object({
  text: z.string(),
});

const FeishuUrlVerificationSchema = z.object({
  type: z.literal("url_verification"),
  challenge: z.string(),
  token: z.string().optional(),
});

const FeishuReceiveMessageEventSchema = z.object({
  header: z.object({
    event_id: z.string().optional(),
    event_type: z.literal("im.message.receive_v1"),
    token: z.string().optional(),
  }),
  event: z.object({
    sender: z
      .object({
        sender_id: z
          .object({
            open_id: z.string().optional(),
            user_id: z.string().optional(),
            union_id: z.string().optional(),
          })
          .optional(),
      })
      .optional(),
    message: z.object({
      message_id: z.string().min(1),
      chat_id: z.string().optional(),
      chat_type: z.string().optional(),
      message_type: z.string(),
      content: z.string(),
      create_time: z.string().optional(),
    }),
  }),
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

export type FeishuReceiveIdType = "chat_id" | "open_id";

export interface FeishuAdapterOptions {
  config: FeishuAdapterConfig;
  fetchImpl?: typeof fetch;
  defaultReceiveId?: string;
  receiveIdType?: FeishuReceiveIdType;
  apiBaseUrl?: string;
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

function parseFeishuTimestamp(raw?: string): string {
  if (!raw) {
    return new Date().toISOString();
  }
  const ms = Number(raw);
  if (Number.isFinite(ms) && ms > 0) {
    return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

/**
 * Formats a `LayeredCard` as a Feishu interactive card payload.
 */
export function formatFeishuInteractiveCard(card: LayeredCard): Record<string, unknown> {
  const metaParts: string[] = [];
  if (card.taskId) {
    metaParts.push(`task=${card.taskId}`);
  }
  if (card.status) {
    metaParts.push(`status=${card.status}`);
  }
  const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
  const titleText = `${FEISHU_CARD_LABELS[card.kind]} ${card.title}${metaSuffix}`;

  const elements: Record<string, unknown>[] = [];
  if (card.body.trim().length > 0) {
    elements.push({
      tag: "markdown",
      content: card.body,
    });
  }

  if (card.provenance.length > 0) {
    const provenanceSummary = card.provenance
      .map((item) => {
        const scoreText = typeof item.score === "number" ? `, score=${item.score.toFixed(3)}` : "";
        return `[${item.layer}] ${item.label} (ref=${item.refId}${scoreText})`;
      })
      .join("; ");
    elements.push({
      tag: "note",
      elements: [
        {
          tag: "plain_text",
          content: `Provenance: ${provenanceSummary}`,
        },
      ],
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
 * Feishu Open Platform adapter with cached `tenant_access_token` auth and webhook event parsing.
 */
export class FeishuAdapter implements ChannelAdapter {
  readonly channelName = "feishu";

  private readonly config: FeishuAdapterConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultReceiveId?: string;
  private readonly receiveIdType: FeishuReceiveIdType;
  private readonly apiBaseUrl: string;
  private readonly handlers: ChannelMessageHandler[] = [];

  private cachedToken: string | null = null;
  private tokenExpiresAtMs = 0;
  private inFlightTokenPromise: Promise<string> | null = null;
  private running = false;

  constructor(options: FeishuAdapterOptions) {
    this.config = FeishuAdapterConfigSchema.parse(options.config);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.defaultReceiveId = options.defaultReceiveId;
    this.receiveIdType = options.receiveIdType ?? "chat_id";
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_FEISHU_API_BASE_URL).replace(/\/+$/, "");
  }

  onMessage(handler: ChannelMessageHandler): void {
    this.handlers.push(handler);
  }

  async start(): Promise<void> {
    this.running = true;
  }

  async stop(): Promise<void> {
    this.running = false;
  }

  isRunning(): boolean {
    return this.running;
  }

  async sendCard(card: LayeredCard, receiveId?: string): Promise<void> {
    const targetReceiveId = receiveId ?? this.defaultReceiveId;
    if (!targetReceiveId) {
      throw new Error("FeishuAdapter.sendCard requires a receiveId or defaultReceiveId");
    }

    const token = await this.getTenantAccessToken();
    const interactiveCard = formatFeishuInteractiveCard(card);
    const url = `${this.apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(this.receiveIdType)}`;

    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        receive_id: targetReceiveId,
        msg_type: "interactive",
        content: JSON.stringify(interactiveCard),
      }),
    });

    if (!response.ok) {
      throw new Error(`Feishu sendCard HTTP ${response.status}`);
    }

    const parsed = FeishuApiResponseSchema.safeParse(await response.json());
    if (!parsed.success || parsed.data.code !== 0) {
      const reason = parsed.success
        ? (parsed.data.msg ?? `code ${parsed.data.code}`)
        : "invalid body";
      throw new Error(`Feishu sendCard failed: ${reason}`);
    }
  }

  async handleWebhookEvent(payload: unknown): Promise<FeishuWebhookResponse> {
    if (typeof payload !== "object" || payload === null) {
      return { status: 400, body: { error: "Invalid webhook payload" } };
    }

    if (this.config.verificationToken !== undefined) {
      const providedToken = extractWebhookToken(payload);
      if (!providedToken || !constantTimeEquals(providedToken, this.config.verificationToken)) {
        return { status: 401, body: { error: "Invalid verification token" } };
      }
    }

    const verification = FeishuUrlVerificationSchema.safeParse(payload);
    if (verification.success) {
      return { status: 200, body: { challenge: verification.data.challenge } };
    }

    const messageEvent = FeishuReceiveMessageEventSchema.safeParse(payload);
    if (messageEvent.success) {
      const { header, event } = messageEvent.data;
      if (event.message.message_type !== "text") {
        return { status: 200, body: { ok: true, ignored: true } };
      }

      let rawContent: unknown;
      try {
        rawContent = JSON.parse(event.message.content);
      } catch {
        return { status: 200, body: { ok: true, ignored: true } };
      }

      const content = FeishuTextContentSchema.safeParse(rawContent);
      if (!content.success) {
        return { status: 200, body: { ok: true, ignored: true } };
      }

      const sender = event.sender?.sender_id;
      const senderId = sender?.open_id ?? sender?.user_id ?? sender?.union_id ?? "unknown";
      const inbound: ChannelInboundMessage = {
        id: `feishu-msg-${event.message.message_id}`,
        channel: this.channelName,
        senderId,
        text: content.data.text,
        ...(event.message.chat_id ? { sessionId: `feishu:${event.message.chat_id}` } : {}),
        metadata: {
          eventType: header.event_type,
          messageId: event.message.message_id,
          messageType: event.message.message_type,
          ...(header.event_id ? { eventId: header.event_id } : {}),
          ...(event.message.chat_id ? { chatId: event.message.chat_id } : {}),
          ...(event.message.chat_type ? { chatType: event.message.chat_type } : {}),
        },
        receivedAt: parseFeishuTimestamp(event.message.create_time),
      };
      await this.dispatch(inbound);
      return { status: 200, body: { ok: true } };
    }

    const cardActionV2 = FeishuCardActionV2Schema.safeParse(payload);
    if (cardActionV2.success) {
      const { header, event } = cardActionV2.data;
      const chatId = event.context?.open_chat_id;
      const senderId = event.operator?.open_id ?? event.operator?.user_id ?? "unknown";
      const inbound: ChannelInboundMessage = {
        id: `feishu-action-${header.event_id ?? event.context?.open_message_id ?? Date.now()}`,
        channel: this.channelName,
        senderId,
        text: extractActionText(event.action.value, event.action.option),
        ...(chatId ? { sessionId: `feishu:${chatId}` } : {}),
        metadata: {
          eventType: header.event_type,
          isCardAction: true,
          ...(header.event_id ? { eventId: header.event_id } : {}),
          ...(chatId ? { chatId } : {}),
          ...(event.context?.open_message_id ? { messageId: event.context.open_message_id } : {}),
          ...(event.action.tag ? { actionTag: event.action.tag } : {}),
        },
        receivedAt: new Date().toISOString(),
      };
      await this.dispatch(inbound);
      return { status: 200, body: { ok: true } };
    }

    const cardActionV1 = FeishuCardActionV1Schema.safeParse(payload);
    if (cardActionV1.success) {
      const data = cardActionV1.data;
      const chatId = data.open_chat_id;
      const senderId = data.open_id ?? data.user_id ?? "unknown";
      const inbound: ChannelInboundMessage = {
        id: `feishu-action-${data.open_message_id ?? Date.now()}`,
        channel: this.channelName,
        senderId,
        text: extractActionText(data.action.value, data.action.option),
        ...(chatId ? { sessionId: `feishu:${chatId}` } : {}),
        metadata: {
          isCardAction: true,
          ...(chatId ? { chatId } : {}),
          ...(data.open_message_id ? { messageId: data.open_message_id } : {}),
          ...(data.action.tag ? { actionTag: data.action.tag } : {}),
        },
        receivedAt: new Date().toISOString(),
      };
      await this.dispatch(inbound);
      return { status: 200, body: { ok: true } };
    }

    return { status: 200, body: { ok: true, ignored: true } };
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
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        app_id: this.config.appId,
        app_secret: this.config.appSecret,
      }),
    });

    if (!response.ok) {
      throw new Error(`Feishu tenant_access_token HTTP ${response.status}`);
    }

    const parsed = FeishuTokenResponseSchema.safeParse(await response.json());
    if (!parsed.success || parsed.data.code !== 0 || !parsed.data.tenant_access_token) {
      const reason = parsed.success
        ? (parsed.data.msg ?? `code ${parsed.data.code}`)
        : "invalid body";
      throw new Error(`Feishu tenant_access_token failed: ${reason}`);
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
