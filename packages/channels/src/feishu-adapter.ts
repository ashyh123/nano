import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventDispatcher, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import {
  type CardKind,
  type LayeredCard,
  parseAgentRef,
  type TelemetrySummary,
} from "@pa/protocol";
import type { RouterImageAttachment } from "@pa/router";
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
const DEFAULT_FEISHU_MEDIA_DIR = path.join(os.tmpdir(), "pa-feishu-media");
const MAX_FEISHU_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FEISHU_POST_IMAGES = 5;
const MAX_FEISHU_OUTBOUND_IMAGES = 4;
const MAX_FEISHU_UPLOAD_CACHE_SIZE = 100;
const UNREPLIABLE_FEISHU_ERROR_CODES = new Set([230001, 230011]);
const DEFAULT_FEISHU_IMAGE_PROMPT = "（用户发送了一张图片，请结合图片内容回复或处理）";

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

const FeishuImageUploadResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: z
    .object({
      image_key: z.string().min(1).optional(),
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
  root_id: z.string().nullish(),
  parent_id: z.string().nullish(),
  thread_id: z.string().nullish(),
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
export type FeishuReplyInThreadMode = "auto" | "always" | "off";

export interface FeishuReplyOptions {
  replyToMessageId?: string;
  rootId?: string;
  chatType?: string;
}

export interface FeishuImageUploadResult {
  imageKey?: string;
  fallbackNote?: string;
}

export interface FeishuWsClientLike {
  start(params: { eventDispatcher: EventDispatcher }): Promise<void>;
  close?(params?: { force?: boolean }): void | Promise<void>;
  stop?(): void | Promise<void>;
  getConnectionStatus?(): { state?: string; reconnectAttempts?: number };
}

export interface FeishuWsClientFactoryParams {
  appId: string;
  appSecret: string;
  loggerLevel: LoggerLevel;
  wsConfig: { pingTimeout: number };
  onReady: () => void;
  onError: (err: Error) => void;
  onReconnecting: () => void;
  onReconnected: () => void;
}

export type FeishuWsClientFactory = (params: FeishuWsClientFactoryParams) => FeishuWsClientLike;

export interface FeishuWsHealth {
  mode: FeishuConnectionMode;
  state: "idle" | "connected" | "reconnecting" | "disconnected" | "error" | "stopped";
  wsErrorCount: number;
  consecutiveErrors: number;
  reconnectCount: number;
  lastError?: string;
  lastErrorAt?: string;
  lastInboundAt?: string;
}

export interface FeishuAdapterOptions {
  config: FeishuAdapterConfig;
  fetchImpl?: typeof fetch;
  defaultReceiveId?: string;
  receiveIdType?: FeishuReceiveIdType;
  apiBaseUrl?: string;
  mediaDir?: string;
  outboundImages?: boolean;
  dialogueCardMode?: boolean;
  replyInThreadMode?: FeishuReplyInThreadMode;
  wsClientFactory?: FeishuWsClientFactory;
  wsReconnectWatchdogMs?: number;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveFeishuPostBody(raw: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  if (Array.isArray(raw.content)) {
    return raw;
  }
  const preferredLocales = ["zh_cn", "en_us"];
  for (const locale of preferredLocales) {
    const candidate = raw[locale];
    if (isPlainRecord(candidate) && Array.isArray(candidate.content)) {
      return candidate;
    }
  }
  for (const value of Object.values(raw)) {
    if (isPlainRecord(value) && Array.isArray(value.content)) {
      return value;
    }
  }
  return null;
}

/**
 * Parses a Feishu `post` rich-text message payload (either direct `{ title?, content }`
 * or locale-wrapped `{ zh_cn: { title?, content }, ... }`) into plain text and
 * deduplicated `image_key`s in document order.
 */
export function parseFeishuPostContent(raw: unknown): { text: string; imageKeys: string[] } {
  const post = resolveFeishuPostBody(raw);
  if (!post) {
    return { text: "", imageKeys: [] };
  }

  const lines: string[] = [];
  if (typeof post.title === "string" && post.title.trim().length > 0) {
    lines.push(post.title.trim());
  }

  const imageKeys: string[] = [];
  const seenImageKeys = new Set<string>();
  const rows = post.content;
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!Array.isArray(row)) {
        continue;
      }
      const parts: string[] = [];
      for (const node of row) {
        if (!isPlainRecord(node)) {
          continue;
        }
        const tag = typeof node.tag === "string" ? node.tag : "";
        if (tag === "text") {
          if (typeof node.text === "string" && node.text.length > 0) {
            parts.push(node.text);
          }
        } else if (tag === "a") {
          const text =
            typeof node.text === "string" && node.text.length > 0
              ? node.text
              : typeof node.href === "string"
                ? node.href
                : "";
          if (text.length > 0) {
            parts.push(text);
          }
        } else if (tag === "at") {
          const mention =
            typeof node.user_name === "string" && node.user_name.length > 0
              ? node.user_name
              : typeof node.user_id === "string"
                ? node.user_id
                : "";
          if (mention.length > 0) {
            parts.push(mention);
          }
        } else if (tag === "img") {
          const key = typeof node.image_key === "string" ? node.image_key.trim() : "";
          if (key.length > 0 && !seenImageKeys.has(key)) {
            seenImageKeys.add(key);
            imageKeys.push(key);
          }
        }
      }
      const rowText = parts.join("").trim();
      if (rowText.length > 0) {
        lines.push(rowText);
      }
    }
  }

  return { text: lines.join("\n").trim(), imageKeys };
}

/**
 * Parses a Feishu `image` message payload `{ image_key }`.
 */
export function parseFeishuImageContent(raw: unknown): { imageKey?: string } {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const key = typeof raw.image_key === "string" ? raw.image_key.trim() : "";
  return key.length > 0 ? { imageKey: key } : {};
}

function deriveImageMimeAndExt(contentTypeHeader: string | null): {
  mimeType: string;
  ext: string;
} {
  const base = contentTypeHeader?.split(";")[0]?.trim().toLowerCase() ?? "";
  const mimeType = base.startsWith("image/") ? base : "image/png";
  if (mimeType === "image/jpeg" || mimeType === "image/jpg") {
    return { mimeType, ext: "jpg" };
  }
  if (mimeType === "image/webp") {
    return { mimeType, ext: "webp" };
  }
  if (mimeType === "image/gif") {
    return { mimeType, ext: "gif" };
  }
  return { mimeType, ext: "png" };
}

function guessImageMimeTypeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".png":
      return "image/png";
    default:
      return "application/octet-stream";
  }
}

function parseReplyInThreadMode(raw: string | undefined): FeishuReplyInThreadMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "always" || normalized === "off" || normalized === "auto") {
    return normalized;
  }
  return "auto";
}

function formatTelemetryDuration(durationMs: number): string {
  const safeMs = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  if (safeMs < 1000) {
    return `${Math.round(safeMs)}ms`;
  }
  const totalSeconds = Math.round(safeMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
}

function formatCompactTokens(value: number): string {
  const safe = Math.max(0, Number.isFinite(value) ? value : 0);
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1)}M`;
  }
  if (safe >= 1_000) {
    return safe >= 10_000 ? `${Math.round(safe / 1_000)}k` : `${(safe / 1_000).toFixed(1)}k`;
  }
  return `${Math.round(safe)}`;
}

function formatShortTaskTag(taskId: string): string {
  const cleaned = parseAgentRef(taskId);
  if (!cleaned) {
    return "";
  }
  const segments = cleaned.split("-").filter(Boolean);
  const tail = segments.length > 1 ? (segments[segments.length - 1] ?? cleaned) : cleaned;
  const suffix = tail.length > 8 ? tail.slice(-6) : tail;
  return `#${suffix}`;
}

/**
 * Formats a compact gray-text telemetry footer for Feishu interactive card `note` elements.
 * Example: `53s · gemini-4-hydrogen (medium) · ↑164k ↓2.0k · ctx 156k/1.0M · tools 5 · #f77`
 * Automatically omits missing optional fields.
 */
export function formatTelemetryFooter(telemetry: TelemetrySummary, taskId?: string): string {
  const parts: string[] = [];

  if (typeof telemetry.durationMs === "number" && Number.isFinite(telemetry.durationMs)) {
    parts.push(formatTelemetryDuration(telemetry.durationMs));
  }

  const model = telemetry.model?.trim();
  const thinking = telemetry.thinkingLevel?.trim();
  if (model && thinking) {
    parts.push(`${model} (${thinking})`);
  } else if (model) {
    parts.push(model);
  } else if (thinking) {
    parts.push(`(${thinking})`);
  }

  const tokenParts: string[] = [];
  if (typeof telemetry.inputTokens === "number" && Number.isFinite(telemetry.inputTokens)) {
    tokenParts.push(`↑${formatCompactTokens(telemetry.inputTokens)}`);
  }
  if (typeof telemetry.outputTokens === "number" && Number.isFinite(telemetry.outputTokens)) {
    tokenParts.push(`↓${formatCompactTokens(telemetry.outputTokens)}`);
  }
  if (tokenParts.length > 0) {
    parts.push(tokenParts.join(" "));
  }

  if (typeof telemetry.contextTokens === "number" && Number.isFinite(telemetry.contextTokens)) {
    if (
      typeof telemetry.contextWindow === "number" &&
      Number.isFinite(telemetry.contextWindow) &&
      telemetry.contextWindow > 0
    ) {
      parts.push(
        `ctx ${formatCompactTokens(telemetry.contextTokens)}/${formatCompactTokens(telemetry.contextWindow)}`,
      );
    } else {
      parts.push(`ctx ${formatCompactTokens(telemetry.contextTokens)}`);
    }
  }

  if (typeof telemetry.toolCalls === "number" && Number.isFinite(telemetry.toolCalls)) {
    parts.push(`tools ${telemetry.toolCalls}`);
  }

  if (taskId) {
    const tag = formatShortTaskTag(taskId);
    if (tag) {
      parts.push(tag);
    }
  }

  return parts.join(" · ");
}

function sanitizeMediaIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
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
export function formatFeishuInteractiveCard(
  card: LayeredCard,
  options?: { imageNotes?: string[] },
): Record<string, unknown> {
  const statusSuffix =
    card.status && !card.title.toLowerCase().includes(card.status.toLowerCase())
      ? ` (${card.status})`
      : "";
  const titleText = `${card.title}${statusSuffix}`;

  const elements: Record<string, unknown>[] = [];
  const cleanedBody = sanitizeFeishuCardMarkdown(card.body);
  const imageNotes = (options?.imageNotes ?? []).map((n) => n.trim()).filter((n) => n.length > 0);
  const combinedBody = [cleanedBody, ...imageNotes].filter((s) => s.length > 0).join("\n\n");
  if (combinedBody.length > 0) {
    elements.push({
      tag: "markdown",
      content: combinedBody,
    });
  }

  if (card.images && card.images.length > 0) {
    for (const img of card.images.slice(0, MAX_FEISHU_OUTBOUND_IMAGES)) {
      if (img.imageKey) {
        elements.push({
          tag: "img",
          img_key: img.imageKey,
          alt: {
            tag: "plain_text",
            content: img.alt?.trim() || "screenshot",
          },
        });
      }
    }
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

  if (card.telemetry) {
    const footer = formatTelemetryFooter(card.telemetry, card.taskId);
    if (footer.length > 0) {
      elements.push({
        tag: "note",
        elements: [
          {
            tag: "plain_text",
            content: footer,
          },
        ],
      });
    }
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

export const buildFeishuInteractiveCard = formatFeishuInteractiveCard;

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
  private readonly mediaDir: string;
  private readonly outboundImages: boolean;
  private readonly dialogueCardMode?: boolean;
  private readonly replyInThreadMode: FeishuReplyInThreadMode;
  private readonly wsClientFactory?: FeishuWsClientFactory;
  private readonly wsReconnectWatchdogMs: number;
  private readonly onError?: (context: string, err: unknown) => void;
  private readonly logger?: (message: string) => void;
  private readonly handlers: ChannelMessageHandler[] = [];
  private readonly seenMessageIds = new Set<string>();
  private readonly seenActionEventIds = new Set<string>();
  private readonly uploadedImageCache = new Map<string, string>();

  private cachedToken: string | null = null;
  private tokenExpiresAtMs = 0;
  private inFlightTokenPromise: Promise<string> | null = null;
  private lastReceiveId: string | undefined;
  private wsClient: FeishuWsClientLike | null = null;
  private eventDispatcher: EventDispatcher | null = null;
  private wsWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  private wsState: FeishuWsHealth["state"] = "idle";
  private wsErrorCount = 0;
  private consecutiveErrors = 0;
  private reconnectCount = 0;
  private lastError?: string;
  private lastErrorAt?: string;
  private lastInboundAt?: string;
  private reconnectInFlight = false;
  private running = false;

  constructor(options: FeishuAdapterOptions) {
    this.config = FeishuAdapterConfigSchema.parse(options.config);
    this.connectionMode = this.config.connectionMode ?? "websocket";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.defaultReceiveId = options.defaultReceiveId;
    this.receiveIdType = options.receiveIdType ?? "chat_id";
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_FEISHU_API_BASE_URL).replace(/\/+$/, "");
    this.mediaDir = options.mediaDir ?? DEFAULT_FEISHU_MEDIA_DIR;
    this.outboundImages = options.outboundImages ?? process.env.PA_FEISHU_OUTBOUND_IMAGES !== "0";
    this.dialogueCardMode = options.dialogueCardMode;
    this.replyInThreadMode =
      options.replyInThreadMode ?? parseReplyInThreadMode(process.env.PA_FEISHU_REPLY_IN_THREAD);
    this.wsClientFactory = options.wsClientFactory;
    this.wsReconnectWatchdogMs =
      options.wsReconnectWatchdogMs !== undefined
        ? Math.max(0, options.wsReconnectWatchdogMs)
        : this.connectionMode === "websocket" && !this.wsClientFactory
          ? 60_000
          : 0;
    this.onError = options.onError;
    this.logger = options.logger;
  }

  getConnectionMode(): FeishuConnectionMode {
    return this.connectionMode;
  }

  getHealth(): FeishuWsHealth {
    let effectiveState = this.wsState;
    if (this.running && this.wsClient) {
      const sdkState = this.wsClient.getConnectionStatus?.()?.state;
      if (sdkState === "failed") {
        effectiveState = "error";
      } else if (sdkState === "reconnecting") {
        effectiveState = "reconnecting";
      } else if (sdkState === "idle" && effectiveState === "connected") {
        effectiveState = "disconnected";
      }
    }
    return {
      mode: this.connectionMode,
      state: effectiveState,
      wsErrorCount: this.wsErrorCount,
      consecutiveErrors: this.consecutiveErrors,
      reconnectCount: this.reconnectCount,
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
      ...(this.lastErrorAt !== undefined ? { lastErrorAt: this.lastErrorAt } : {}),
      ...(this.lastInboundAt !== undefined ? { lastInboundAt: this.lastInboundAt } : {}),
    };
  }

  getWebhookPath(): string {
    return normalizeWebhookPath(this.config.webhookPath);
  }

  getLastReceiveId(): string | undefined {
    return this.lastReceiveId;
  }

  setLastReceiveId(receiveId: string): void {
    const trimmed = receiveId.trim();
    if (trimmed.length > 0) {
      this.lastReceiveId = trimmed;
    }
  }

  onMessage(handler: ChannelMessageHandler): void {
    this.handlers.push(handler);
  }

  private createEventDispatcher(): EventDispatcher {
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
    return eventDispatcher;
  }

  private async startWsClient(eventDispatcher: EventDispatcher): Promise<void> {
    let wsClient: FeishuWsClientLike | null = null;
    const wsParams: FeishuWsClientFactoryParams = {
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      loggerLevel: LoggerLevel.error,
      wsConfig: { pingTimeout: 30 },
      onReady: () => {
        if (!this.running || this.wsClient !== wsClient) {
          return;
        }
        this.wsState = "connected";
        this.consecutiveErrors = 0;
      },
      onError: (err) => {
        if (!this.running || this.wsClient !== wsClient) {
          return;
        }
        this.reportError("ws:lifecycle", err);
      },
      onReconnecting: () => {
        if (!this.running || this.wsClient !== wsClient) {
          return;
        }
        this.wsState = "reconnecting";
      },
      onReconnected: () => {
        if (!this.running || this.wsClient !== wsClient) {
          return;
        }
        this.wsState = "connected";
        this.consecutiveErrors = 0;
        this.reconnectCount += 1;
      },
    };
    wsClient = this.wsClientFactory ? this.wsClientFactory(wsParams) : new WSClient(wsParams);
    this.wsClient = wsClient;
    try {
      await wsClient.start({ eventDispatcher });
    } catch (err) {
      if (this.wsClient === wsClient) {
        this.wsClient = null;
      }
      throw err;
    }
  }

  private async closeWsClient(client: FeishuWsClientLike | null): Promise<void> {
    if (!client) {
      return;
    }
    if (typeof client.close === "function") {
      await client.close({ force: true });
    } else if (typeof client.stop === "function") {
      await client.stop();
    }
  }

  private startWsWatchdog(): void {
    this.clearWsWatchdog();
    if (this.connectionMode !== "websocket" || this.wsReconnectWatchdogMs <= 0 || !this.running) {
      return;
    }
    const timer = setInterval(() => {
      if (!this.running || this.reconnectInFlight) {
        return;
      }
      const sdkState = this.wsClient?.getConnectionStatus?.()?.state;
      const socketDead = sdkState === "failed" || sdkState === "idle";
      if (sdkState === "failed") {
        this.wsState = "error";
      } else if (sdkState === "reconnecting") {
        this.wsState = "reconnecting";
      } else if (sdkState === "idle" && this.wsState === "connected") {
        this.wsState = "disconnected";
      }
      if (this.consecutiveErrors >= 3 || socketDead) {
        void this.reconnectWs();
      }
    }, this.wsReconnectWatchdogMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    this.wsWatchdogTimer = timer;
  }

  private clearWsWatchdog(): void {
    if (this.wsWatchdogTimer !== null) {
      clearInterval(this.wsWatchdogTimer);
      this.wsWatchdogTimer = null;
    }
  }

  private markWsInbound(): void {
    this.lastInboundAt = new Date().toISOString();
    this.consecutiveErrors = 0;
    if (this.running) {
      this.wsState = "connected";
    }
  }

  async reconnectWs(): Promise<boolean> {
    if (this.connectionMode !== "websocket" || !this.running || this.reconnectInFlight) {
      return false;
    }
    this.reconnectInFlight = true;
    this.wsState = "reconnecting";
    const previousClient = this.wsClient;
    this.wsClient = null;
    try {
      try {
        await this.closeWsClient(previousClient);
      } catch (err) {
        this.logInfo(
          `[feishu] reconnect close error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!this.running) {
        this.wsState = "stopped";
        return false;
      }
      this.reconnectCount += 1;
      const dispatcher = this.eventDispatcher ?? this.createEventDispatcher();
      this.eventDispatcher = dispatcher;
      await this.startWsClient(dispatcher);
      if (!this.running) {
        const createdClient = this.wsClient;
        this.wsClient = null;
        try {
          await this.closeWsClient(createdClient);
        } catch {
          // Best-effort cleanup after concurrent stop().
        }
        this.wsState = "stopped";
        return false;
      }
      this.wsState = "connected";
      this.consecutiveErrors = 0;
      return true;
    } catch (err) {
      const redacted = this.redactSecret(err instanceof Error ? err.message : String(err));
      this.lastError = redacted;
      this.lastErrorAt = new Date().toISOString();
      if (this.running) {
        this.wsState = "error";
      }
      this.onError?.("ws:reconnect", new Error(redacted));
      return false;
    } finally {
      this.reconnectInFlight = false;
    }
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    if (this.connectionMode === "webhook") {
      return;
    }

    const eventDispatcher = this.createEventDispatcher();
    this.eventDispatcher = eventDispatcher;

    try {
      await this.startWsClient(eventDispatcher);
      if (this.wsState !== "error" && this.wsState !== "reconnecting") {
        this.wsState = "connected";
      }
      this.startWsWatchdog();
    } catch (err) {
      this.wsClient = null;
      this.running = false;
      const message = this.redactSecret(err instanceof Error ? err.message : String(err));
      this.wsState = "error";
      this.wsErrorCount += 1;
      this.consecutiveErrors += 1;
      this.lastError = message;
      this.lastErrorAt = new Date().toISOString();
      throw new Error(`Feishu WebSocket start failed: ${message}`);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wsState = "stopped";
    this.clearWsWatchdog();
    const client = this.wsClient;
    this.wsClient = null;
    await this.closeWsClient(client);
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * Uploads a local image file to Feishu via `POST /open-apis/im/v1/images`
   * with mtime-keyed LRU caching. Never throws; degrades to `fallbackNote`.
   */
  async uploadImage(localPath: string): Promise<FeishuImageUploadResult> {
    if (!this.outboundImages) {
      return { fallbackNote: `截图无法上传（已禁用出站图片）: ${localPath}` };
    }

    const resolvedPath = path.resolve(localPath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedPath);
    } catch {
      return { fallbackNote: `截图无法上传（文件不存在）: ${localPath}` };
    }
    if (!stat.isFile()) {
      return { fallbackNote: `截图无法上传（不是普通文件）: ${localPath}` };
    }
    if (stat.size <= 0) {
      return { fallbackNote: `截图无法上传（文件为空）: ${localPath}` };
    }
    if (stat.size > MAX_FEISHU_IMAGE_BYTES) {
      return { fallbackNote: `截图无法上传（超过 10MB 限制）: ${localPath}` };
    }

    const cacheKey = `${resolvedPath}:${stat.mtimeMs}`;
    const cachedKey = this.uploadedImageCache.get(cacheKey);
    if (cachedKey) {
      this.uploadedImageCache.delete(cacheKey);
      this.uploadedImageCache.set(cacheKey, cachedKey);
      return { imageKey: cachedKey };
    }

    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(resolvedPath);
    } catch (err) {
      const reason = this.redactSecret(err instanceof Error ? err.message : String(err));
      return { fallbackNote: `截图无法上传（读取失败: ${reason}）: ${localPath}` };
    }

    try {
      const token = await this.getTenantAccessToken();
      const form = new FormData();
      form.append("image_type", "message");
      const mimeType = guessImageMimeTypeFromPath(resolvedPath);
      form.append(
        "image",
        new Blob([new Uint8Array(bytes)], { type: mimeType }),
        path.basename(resolvedPath),
      );
      const url = `${this.apiBaseUrl}/open-apis/im/v1/images`;
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
        },
        body: form,
      });

      const rawText = await response.text().catch(() => "");
      let rawJson: unknown;
      try {
        rawJson = rawText ? JSON.parse(rawText) : null;
      } catch {
        rawJson = null;
      }
      const parsed = FeishuImageUploadResponseSchema.safeParse(rawJson);

      if (!response.ok) {
        const apiCode = parsed.success ? parsed.data.code : undefined;
        if (response.status === 403 || apiCode === 99991672) {
          return {
            fallbackNote: `截图无法上传（HTTP ${response.status}${apiCode ? ` / ${apiCode}` : ""} 缺少飞书上传图片权限）: ${localPath}`,
          };
        }
        const detail = parsed.success
          ? (parsed.data.msg ?? `code ${parsed.data.code}`)
          : `HTTP ${response.status}`;
        return {
          fallbackNote: `截图无法上传（${this.redactSecret(detail)}）: ${localPath}`,
        };
      }

      if (!parsed.success || parsed.data.code !== 0 || !parsed.data.data?.image_key) {
        const apiCode = parsed.success ? parsed.data.code : undefined;
        if (apiCode === 99991672) {
          return {
            fallbackNote: `截图无法上传（99991672 缺少飞书上传图片权限）: ${localPath}`,
          };
        }
        const reason = parsed.success
          ? (parsed.data.msg ?? `code ${parsed.data.code}`)
          : "invalid response";
        return {
          fallbackNote: `截图无法上传（${this.redactSecret(reason)}）: ${localPath}`,
        };
      }

      const imageKey = parsed.data.data.image_key;
      this.uploadedImageCache.set(cacheKey, imageKey);
      while (this.uploadedImageCache.size > MAX_FEISHU_UPLOAD_CACHE_SIZE) {
        const oldest = this.uploadedImageCache.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        this.uploadedImageCache.delete(oldest);
      }
      return { imageKey };
    } catch (err) {
      const reason = this.redactSecret(err instanceof Error ? err.message : String(err));
      return { fallbackNote: `截图无法上传（${reason}）: ${localPath}` };
    }
  }

  private async resolveCardImages(
    card: LayeredCard,
  ): Promise<{ resolvedCard: LayeredCard; imageNotes: string[] }> {
    if (!card.images || card.images.length === 0) {
      return { resolvedCard: card, imageNotes: [] };
    }
    const imageNotes: string[] = [];
    const resolvedImages: NonNullable<LayeredCard["images"]> = [];
    for (const img of card.images.slice(0, MAX_FEISHU_OUTBOUND_IMAGES)) {
      if (img.imageKey) {
        resolvedImages.push(img);
        continue;
      }
      if (img.localPath) {
        const uploaded = await this.uploadImage(img.localPath);
        if (uploaded.imageKey) {
          resolvedImages.push({ ...img, imageKey: uploaded.imageKey });
        } else if (uploaded.fallbackNote) {
          imageNotes.push(uploaded.fallbackNote);
        }
      }
    }
    if (card.images.length > MAX_FEISHU_OUTBOUND_IMAGES) {
      imageNotes.push(
        `（注: 图片超出 ${MAX_FEISHU_OUTBOUND_IMAGES} 张上限，已省略 ${card.images.length - MAX_FEISHU_OUTBOUND_IMAGES} 张）`,
      );
    }
    return {
      resolvedCard: {
        ...card,
        images: resolvedImages,
      },
      imageNotes,
    };
  }

  private shouldReplyInThread(replyOpts?: FeishuReplyOptions): string | undefined {
    if (!replyOpts || this.replyInThreadMode === "off") {
      return undefined;
    }
    const targetMsgId = replyOpts.rootId?.trim() || replyOpts.replyToMessageId?.trim();
    if (!targetMsgId) {
      return undefined;
    }
    if (this.replyInThreadMode === "always") {
      return targetMsgId;
    }
    return replyOpts.chatType === "group" ? targetMsgId : undefined;
  }

  private async postMessagePayload(
    url: string,
    token: string,
    body: Record<string, unknown>,
  ): Promise<{ ok: true; messageId?: string } | { ok: false; unreplyable: boolean; error: Error }> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        unreplyable: false,
        error: new Error(`Feishu sendCard request failed: ${this.redactSecret(message)}`),
      };
    }

    const rawText = await response.text().catch(() => "");
    let rawJson: unknown;
    try {
      rawJson = rawText ? JSON.parse(rawText) : null;
    } catch {
      rawJson = undefined;
    }
    const parsed = rawJson !== undefined ? FeishuApiResponseSchema.safeParse(rawJson) : null;
    const apiCode = parsed?.success ? parsed.data.code : undefined;

    if (!response.ok) {
      const redacted = this.redactSecret(rawText).replace(/\s+/g, " ").trim();
      const detail = redacted.length > 240 ? `${redacted.slice(0, 239)}…` : redacted;
      const error = new Error(
        detail.length > 0
          ? `Feishu sendCard HTTP ${response.status}: ${detail}`
          : `Feishu sendCard HTTP ${response.status}`,
      );
      const unreplyable =
        response.status === 400 ||
        (apiCode !== undefined && UNREPLIABLE_FEISHU_ERROR_CODES.has(apiCode));
      return { ok: false, unreplyable, error };
    }

    if (rawJson === undefined) {
      return {
        ok: false,
        unreplyable: false,
        error: new Error("Feishu sendCard invalid JSON: unexpected response body"),
      };
    }

    if (!parsed?.success || parsed.data.code !== 0) {
      const reason = parsed?.success
        ? (parsed.data.msg ?? `code ${parsed.data.code}`)
        : "invalid body";
      const unreplyable = apiCode !== undefined && UNREPLIABLE_FEISHU_ERROR_CODES.has(apiCode);
      return {
        ok: false,
        unreplyable,
        error: new Error(`Feishu sendCard failed: ${this.redactSecret(reason)}`),
      };
    }

    return { ok: true, messageId: parsed.data.data?.message_id };
  }

  async sendCard(
    card: LayeredCard,
    receiveId?: string,
    replyOpts?: FeishuReplyOptions,
  ): Promise<void> {
    await this.sendCardWithId(card, receiveId, replyOpts);
  }

  async sendCardWithId(
    card: LayeredCard,
    receiveId?: string,
    replyOpts?: FeishuReplyOptions,
  ): Promise<string | undefined> {
    const threadTargetMsgId = this.shouldReplyInThread(replyOpts);
    const targetReceiveId = receiveId ?? this.defaultReceiveId ?? this.lastReceiveId;
    if (!targetReceiveId && !threadTargetMsgId) {
      throw new Error(
        "FeishuAdapter.sendCard requires a receiveId, defaultReceiveId, or prior inbound chat",
      );
    }

    const hasRichCardContent =
      Boolean(card.actions && card.actions.length > 0) ||
      Boolean(card.images && card.images.length > 0) ||
      Boolean(card.telemetry);
    const sendAsPlainText =
      card.kind === "dialogue" && !hasRichCardContent && this.dialogueCardMode !== true;
    const msgType = sendAsPlainText ? "text" : "interactive";

    let payloadContent: Record<string, unknown>;
    if (sendAsPlainText) {
      payloadContent = {
        text: formatFeishuPlainText(card.body) || formatFeishuPlainText(card.title) || "（空回复）",
      };
    } else {
      const { resolvedCard, imageNotes } = await this.resolveCardImages(card);
      payloadContent = formatFeishuInteractiveCard(resolvedCard, { imageNotes });
    }

    const token = await this.getTenantAccessToken();
    const contentJson = JSON.stringify(payloadContent);

    if (threadTargetMsgId) {
      const replyUrl = `${this.apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(threadTargetMsgId)}/reply`;
      const replyResult = await this.postMessagePayload(replyUrl, token, {
        msg_type: msgType,
        content: contentJson,
        reply_in_thread: true,
      });
      if (replyResult.ok) {
        return replyResult.messageId;
      }
      if (!replyResult.unreplyable || !targetReceiveId) {
        throw replyResult.error;
      }
      this.logInfo(
        `[feishu] thread reply fallback to /messages target=${threadTargetMsgId}: ${replyResult.error.message}`,
      );
    }

    if (!targetReceiveId) {
      throw new Error(
        "FeishuAdapter.sendCard requires a receiveId, defaultReceiveId, or prior inbound chat",
      );
    }
    const resolvedReceiveIdType: FeishuReceiveIdType = targetReceiveId.startsWith("ou_")
      ? "open_id"
      : targetReceiveId.startsWith("oc_")
        ? "chat_id"
        : this.receiveIdType;
    const url = `${this.apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(resolvedReceiveIdType)}`;
    const result = await this.postMessagePayload(url, token, {
      receive_id: targetReceiveId,
      msg_type: msgType,
      content: contentJson,
    });
    if (!result.ok) {
      throw result.error;
    }
    return result.messageId;
  }

  async updateCard(messageId: string, card: LayeredCard): Promise<void> {
    if (!messageId) {
      throw new Error("FeishuAdapter.updateCard requires a messageId");
    }

    const { resolvedCard, imageNotes } = await this.resolveCardImages(card);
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
          content: JSON.stringify(formatFeishuInteractiveCard(resolvedCard, { imageNotes })),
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
      this.markWsInbound();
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
    this.markWsInbound();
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
      this.markWsInbound();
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
    this.markWsInbound();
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
    if (
      message.message_type !== "text" &&
      message.message_type !== "post" &&
      message.message_type !== "image"
    ) {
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

    let cleanedText = "";
    let imageKeys: string[] = [];
    const images: RouterImageAttachment[] = [];
    let failedCount = 0;

    if (message.message_type === "text") {
      const content = FeishuTextContentSchema.safeParse(rawContent);
      if (!content.success) {
        this.reportError("receive_message:parse_content", content.error.message);
        return false;
      }
      cleanedText = stripFeishuMentions(content.data.text, message.mentions);
    } else if (message.message_type === "post") {
      const parsed = parseFeishuPostContent(rawContent);
      cleanedText = stripFeishuMentions(parsed.text, message.mentions);
      imageKeys = parsed.imageKeys.slice(0, MAX_FEISHU_POST_IMAGES);
      const downloaded = await Promise.all(
        imageKeys.map((key) => this.downloadMessageImage(message.message_id, key)),
      );
      for (const item of downloaded) {
        if (item) {
          images.push(item);
        } else {
          failedCount += 1;
        }
      }
      if (cleanedText.length === 0 && images.length > 0) {
        cleanedText = DEFAULT_FEISHU_IMAGE_PROMPT;
      }
      if (failedCount > 0) {
        const note = `(注: 有 ${failedCount} 张图片下载失败，可能缺少飞书 im:resource 权限)`;
        cleanedText = cleanedText.length > 0 ? `${cleanedText}\n${note}` : note;
      }
    } else {
      const parsed = parseFeishuImageContent(rawContent);
      if (parsed.imageKey) {
        imageKeys = [parsed.imageKey];
        const item = await this.downloadMessageImage(message.message_id, parsed.imageKey);
        if (item) {
          images.push(item);
        } else {
          failedCount = 1;
        }
        cleanedText = DEFAULT_FEISHU_IMAGE_PROMPT;
        if (failedCount > 0) {
          cleanedText = `${cleanedText}\n(注: 有 ${failedCount} 张图片下载失败，可能缺少飞书 im:resource 权限)`;
        }
      }
    }

    if (cleanedText.length === 0 && images.length === 0 && imageKeys.length === 0) {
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
        ...(message.root_id ? { rootId: message.root_id } : {}),
        ...(message.parent_id ? { parentId: message.parent_id } : {}),
        ...(message.thread_id ? { threadId: message.thread_id } : {}),
        ...(images.length > 0 ? { images } : {}),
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
    const raw = err instanceof Error ? err.message : String(err);
    const redacted = this.redactSecret(raw);
    if (context.startsWith("ws:")) {
      this.wsErrorCount += 1;
      this.consecutiveErrors += 1;
      this.lastError = redacted;
      this.lastErrorAt = new Date().toISOString();
      if (this.wsState !== "stopped") {
        this.wsState = "error";
      }
    }
    if (!this.onError) {
      return;
    }
    this.onError(context, new Error(redacted));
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

  private async downloadMessageImage(
    messageId: string,
    imageKey: string,
  ): Promise<RouterImageAttachment | null> {
    try {
      const token = await this.getTenantAccessToken();
      const url = `${this.apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(imageKey)}?type=image`;
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          authorization: `Bearer ${token}`,
        },
      });
      if (!response.ok) {
        this.logInfo(
          `[feishu] image download failed message=${messageId} key=${imageKey} status=${response.status}`,
        );
        return null;
      }

      const contentLengthRaw = response.headers.get("content-length");
      if (contentLengthRaw) {
        const contentLength = Number(contentLengthRaw);
        if (Number.isFinite(contentLength) && contentLength > MAX_FEISHU_IMAGE_BYTES) {
          this.logInfo(
            `[feishu] image too large message=${messageId} key=${imageKey} contentLength=${contentLength}`,
          );
          return null;
        }
      }

      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > MAX_FEISHU_IMAGE_BYTES) {
        this.logInfo(
          `[feishu] image rejected message=${messageId} key=${imageKey} bytes=${buf.byteLength}`,
        );
        return null;
      }

      const { mimeType, ext } = deriveImageMimeAndExt(response.headers.get("content-type"));
      const safeMsgId = sanitizeMediaIdPart(messageId);
      const safeKey = sanitizeMediaIdPart(imageKey);
      fs.mkdirSync(this.mediaDir, { recursive: true });
      const localPath = path.join(this.mediaDir, `${safeMsgId}-${safeKey}.${ext}`);
      fs.writeFileSync(localPath, buf);

      return {
        mimeType,
        data: buf.toString("base64"),
        localPath,
        name: imageKey,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logInfo(
        `[feishu] image download error message=${messageId} key=${imageKey}: ${message}`,
      );
      return null;
    }
  }

  private async dispatch(message: ChannelInboundMessage): Promise<void> {
    for (const handler of this.handlers) {
      await handler(message);
    }
  }
}
