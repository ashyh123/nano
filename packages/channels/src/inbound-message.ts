import type { RouterImageAttachment } from "@pa/router";
import type { ChannelInboundMessage } from "./adapter.js";

export function extractChatId(message: ChannelInboundMessage): string | undefined {
  const chatId = message.metadata?.chatId;
  return typeof chatId === "string" && chatId.length > 0 ? chatId : undefined;
}

export function extractInboundImages(message: ChannelInboundMessage): RouterImageAttachment[] {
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

export function extractFeishuChatId(message: ChannelInboundMessage): string | undefined {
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
