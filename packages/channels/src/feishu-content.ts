import { FeishuTextContentSchema } from "./feishu-schemas.js";
import type { FeishuReplyInThreadMode } from "./feishu-types.js";

export function truncateUtf8Buffer(buf: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  if (buf.byteLength <= maxBytes) {
    return { text: buf.toString("utf8"), truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] ?? 0) >= 0x80 && (buf[end] ?? 0) < 0xc0) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

export function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) {
    return text;
  }
  return `${chars.slice(0, maxChars).join("")}`;
}

export function stripFeishuMentions(text: string, mentions?: Array<{ key: string }> | null): string {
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

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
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

/**
 * Parses a Feishu `file` message payload `{ file_key, file_name? }`.
 */
export function parseFeishuFileContent(raw: unknown): { fileKey?: string; fileName?: string } {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const fileKey = typeof raw.file_key === "string" ? raw.file_key.trim() : "";
  const fileName = typeof raw.file_name === "string" ? raw.file_name.trim() : "";
  return {
    ...(fileKey.length > 0 ? { fileKey } : {}),
    ...(fileName.length > 0 ? { fileName } : {}),
  };
}

/**
 * Parses a Feishu `audio` message payload `{ file_key, duration? }`.
 */
export function parseFeishuAudioContent(raw: unknown): { fileKey?: string; duration?: number } {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const fileKey = typeof raw.file_key === "string" ? raw.file_key.trim() : "";
  const duration =
    typeof raw.duration === "number" && Number.isFinite(raw.duration) ? raw.duration : undefined;
  return {
    ...(fileKey.length > 0 ? { fileKey } : {}),
    ...(duration !== undefined ? { duration } : {}),
  };
}

export function extractFeishuMessageText(msgType: string, rawContent: string): string {
  if (!rawContent) {
    return "";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    return "";
  }
  if (msgType === "text") {
    const textParsed = FeishuTextContentSchema.safeParse(parsed);
    return textParsed.success ? textParsed.data.text.trim() : "";
  }
  if (msgType === "post") {
    return parseFeishuPostContent(parsed).text.trim();
  }
  if (msgType === "file") {
    const fileParsed = parseFeishuFileContent(parsed);
    return fileParsed.fileName ? `[附件: ${fileParsed.fileName}]` : "[附件]";
  }
  return "";
}

export function extractMergeForwardItemText(msgType: string, rawContent: string): string {
  const extracted = extractFeishuMessageText(msgType, rawContent);
  if (extracted) {
    return extracted;
  }
  switch (msgType) {
    case "image":
      return "[图片]";
    case "audio":
      return "[语音]";
    case "media":
      return "[视频/媒体]";
    case "sticker":
      return "[表情]";
    case "merge_forward":
      return "[合并转发]";
    case "location":
      return "[位置]";
    default:
      return msgType ? `[${msgType}]` : "";
  }
}

export function formatMergeForwardTimestamp(raw?: string | number | null): string | undefined {
  if (raw === undefined || raw === null || raw === "") {
    return undefined;
  }
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) {
    return undefined;
  }
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

export function parseReplyInThreadMode(raw: string | undefined): FeishuReplyInThreadMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "always" || normalized === "off" || normalized === "auto") {
    return normalized;
  }
  return "auto";
}

export function parseFeishuTimestamp(raw?: string | number | null): string {
  if (raw === undefined || raw === null || raw === "") {
    return new Date().toISOString();
  }
  const ms = Number(raw);
  if (Number.isFinite(ms) && ms > 0) {
    return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}
