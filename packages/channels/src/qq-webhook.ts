import crypto from "node:crypto";
import type {
  OneBotMessageEvent,
  OneBotMessageSegment,
  PrivacyTier,
  QqWebhookPayload,
  VaultItemInput,
} from "@pa/protocol";

export interface QqNormalizeOptions {
  allowGroups?: Set<string>;
  allowUsers?: Set<string>;
  privacyTier?: PrivacyTier;
}

export function cleanCqCodes(raw: string): string {
  return raw
    .replace(/\[CQ:at,([^\]]*)\]/g, (_, params: string) => {
      const nameMatch = /(?:^|,)name=([^,]+)/.exec(params);
      const qqMatch = /(?:^|,)qq=([^,]+)/.exec(params);
      const label = (nameMatch?.[1] || qqMatch?.[1] || "someone").trim();
      return `@${label}`;
    })
    .replace(/\[CQ:reply,[^\]]*\]/g, "")
    .replace(/\[CQ:image,[^\]]*\]/g, "[图片]")
    .replace(/\[CQ:face,[^\]]*\]/g, "[表情]")
    .replace(/\[CQ:record,[^\]]*\]/g, "[语音]")
    .replace(/\[CQ:video,[^\]]*\]/g, "[视频]")
    .replace(/\[CQ:file,[^\]]*?(?:file=([^,\]]+))[^\]]*\]/g, (_, file) => `[文件: ${file.trim()}]`)
    .replace(/\[CQ:([a-z0-9_]+),[^\]]*\]/g, "[$1]")
    .replace(/\s+/g, " ")
    .trim();
}

function segmentsToText(segments: OneBotMessageSegment[]): string {
  const parts: string[] = [];
  for (const seg of segments) {
    switch (seg.type) {
      case "text": {
        const text = typeof seg.data.text === "string" ? seg.data.text : "";
        if (text) parts.push(text);
        break;
      }
      case "at": {
        const label = String(seg.data.name ?? seg.data.qq ?? "someone");
        parts.push(`@${label}`);
        break;
      }
      case "image":
        parts.push("[图片]");
        break;
      case "record":
        parts.push("[语音]");
        break;
      case "video":
        parts.push("[视频]");
        break;
      case "file":
        parts.push(`[文件: ${String(seg.data.file ?? seg.data.name ?? "attachment")}]`);
        break;
      case "face":
        parts.push("[表情]");
        break;
      case "reply":
        break;
      default:
        parts.push(`[${seg.type}]`);
        break;
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function isOneBotPayload(payload: QqWebhookPayload): payload is OneBotMessageEvent {
  return "post_type" in payload || "raw_message" in payload || "message_type" in payload;
}

/**
 * Verifies OneBot `X-Signature: sha1=<hex>` HMAC-SHA1 signature using constant-time equality.
 */
export function verifyOneBotSha1Signature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret || !signatureHeader) {
    return false;
  }
  const match = /^sha1=([a-f0-9]{40})$/i.exec(signatureHeader.trim());
  if (!match?.[1]) {
    return false;
  }
  const expectedHex = crypto.createHmac("sha1", secret).update(rawBody).digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const providedBuf = Buffer.from(match[1], "hex");
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Parses comma-separated allowlist env vars (e.g. `PA_QQ_ALLOW_GROUPS`, `PA_QQ_ALLOW_USERS`).
 */
export function parseQqAllowlist(raw?: string): Set<string> | undefined {
  const items = raw
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!items || items.length === 0) {
    return undefined;
  }
  return new Set(items);
}

/**
 * Normalizes a OneBot v11/v12 or generic QQ webhook payload into a `VaultItemInput`.
 * Returns `null` if the event is non-message, empty, or filtered out by allowlists.
 * Defaults to `privacyTier: "local_only_sensitive"`.
 */
export function normalizeQqWebhookToVaultItem(
  payload: QqWebhookPayload,
  options?: QqNormalizeOptions,
): VaultItemInput | null {
  const privacyTier: PrivacyTier = options?.privacyTier ?? "local_only_sensitive";

  if (isOneBotPayload(payload)) {
    if (payload.post_type && payload.post_type !== "message") {
      return null;
    }
    const isGroup = payload.message_type === "group" || payload.group_id !== undefined;
    const chatType = isGroup ? "group" : "private";
    const groupId = payload.group_id !== undefined ? String(payload.group_id) : undefined;
    const userId =
      payload.user_id !== undefined
        ? String(payload.user_id)
        : payload.sender?.user_id !== undefined
          ? String(payload.sender.user_id)
          : undefined;

    if (
      chatType === "group" &&
      options?.allowGroups &&
      (!groupId || !options.allowGroups.has(groupId))
    ) {
      return null;
    }
    if (
      chatType === "private" &&
      options?.allowUsers &&
      (!userId || !options.allowUsers.has(userId))
    ) {
      return null;
    }

    const rawText = Array.isArray(payload.message)
      ? segmentsToText(payload.message)
      : typeof payload.raw_message === "string"
        ? cleanCqCodes(payload.raw_message)
        : typeof payload.message === "string"
          ? cleanCqCodes(payload.message)
          : "";

    if (!rawText) {
      return null;
    }

    const senderName = (
      payload.sender?.card ||
      payload.sender?.nickname ||
      userId ||
      "unknown"
    ).trim();
    const chatId = chatType === "group" ? (groupId ?? "unknown") : (userId ?? "unknown");
    const sourceId = `qq:${chatType}:${chatId}`;
    const externalId =
      payload.message_id !== undefined
        ? String(payload.message_id)
        : crypto
            .createHash("sha256")
            .update(`${sourceId}|${payload.time ?? 0}|${rawText}`)
            .digest("hex")
            .slice(0, 24);
    const occurredAt =
      typeof payload.time === "number" && Number.isFinite(payload.time) && payload.time > 0
        ? new Date(payload.time * 1000).toISOString()
        : new Date().toISOString();

    return {
      sourceId,
      connectorKind: "qq_onebot",
      externalId,
      domain: "qq",
      title: `QQ ${chatType === "group" ? `群 ${chatId}` : `私聊 ${senderName}`}`,
      rawText: `${senderName}: ${rawText}`,
      sourceUri: `qq://${chatType}/${chatId}/${externalId}`,
      author: senderName,
      participants: userId ? [userId] : [],
      tags: ["qq", chatType],
      meta: {
        chatType,
        chatId,
        ...(userId ? { userId } : {}),
        ...(payload.self_id !== undefined ? { selfId: String(payload.self_id) } : {}),
      },
      privacyTier,
      occurredAt,
    };
  }

  // Generic QQ webhook payload
  const chatType = payload.chatType ?? "private";
  const chatId =
    payload.chatId !== undefined
      ? String(payload.chatId)
      : payload.senderId !== undefined
        ? String(payload.senderId)
        : "default";
  const senderId = payload.senderId !== undefined ? String(payload.senderId) : undefined;

  if (chatType === "group" && options?.allowGroups && !options.allowGroups.has(chatId)) {
    return null;
  }
  if (
    chatType === "private" &&
    options?.allowUsers &&
    (!senderId || !options.allowUsers.has(senderId))
  ) {
    return null;
  }

  const text = cleanCqCodes(payload.text);
  if (!text) {
    return null;
  }
  const senderName = (payload.senderName || senderId || "unknown").trim();
  const sourceId = `qq:${chatType}:${chatId}`;
  const externalId =
    payload.id !== undefined
      ? String(payload.id)
      : crypto
          .createHash("sha256")
          .update(`${sourceId}|${payload.timestamp ?? ""}|${text}`)
          .digest("hex")
          .slice(0, 24);

  return {
    sourceId,
    connectorKind: "qq_webhook",
    externalId,
    domain: "qq",
    title: `QQ ${chatType === "group" ? `群 ${chatId}` : `私聊 ${senderName}`}`,
    rawText: `${senderName}: ${text}`,
    sourceUri: `qq://${chatType}/${chatId}/${externalId}`,
    author: senderName,
    participants: senderId ? [senderId] : [],
    tags: ["qq", chatType, ...(payload.tags ?? [])].slice(0, 16),
    meta: { chatType, chatId, ...(senderId ? { userId: senderId } : {}) },
    privacyTier,
    occurredAt: payload.timestamp ?? new Date().toISOString(),
  };
}
