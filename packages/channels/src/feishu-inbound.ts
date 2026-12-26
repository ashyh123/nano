import type { RouterImageAttachment } from "@pa/router";
import { z } from "zod";
import type { ChannelInboundMessage } from "./adapter.js";
import type { FeishuAdapter } from "./feishu-adapter.js";
import {
  DEFAULT_FEISHU_IMAGE_PROMPT,
  FEISHU_MERGE_FORWARD_TIMEOUT_MS,
  FEISHU_PARENT_MESSAGE_TIMEOUT_MS,
  MAX_FEISHU_MERGE_FORWARD_BYTES,
  MAX_FEISHU_MERGE_FORWARD_MESSAGES,
  MAX_FEISHU_POST_IMAGES,
  MAX_FEISHU_QUOTED_TEXT_CHARS,
} from "./feishu-constants.js";
import {
  extractFeishuMessageText,
  extractMergeForwardItemText,
  formatMergeForwardTimestamp,
  parseFeishuAudioContent,
  parseFeishuFileContent,
  parseFeishuImageContent,
  parseFeishuPostContent,
  parseFeishuTimestamp,
  stripFeishuMentions,
  truncateChars,
  truncateUtf8Buffer,
} from "./feishu-content.js";
import {
  computeCardActionFingerprint,
  constantTimeEquals,
  decryptFeishuPayload,
  extractActionText,
  extractWebhookToken,
} from "./feishu-payload.js";
import {
  FeishuCardActionV1Schema,
  FeishuCardActionV2Schema,
  FeishuMergeForwardResponseSchema,
  FeishuMessageBodySchema,
  FeishuParentMessageResponseSchema,
  FeishuReceiveMessageEventSchema,
  FeishuSdkCardActionDataSchema,
  FeishuSdkReceiveMessageDataSchema,
  FeishuSenderSchema,
  FeishuTextContentSchema,
  FeishuUrlVerificationSchema,
} from "./feishu-schemas.js";
import type { FeishuWebhookResponse } from "./feishu-types.js";

export async function handleWebhookEvent(
  self: FeishuAdapter,
  payload: unknown,
): Promise<FeishuWebhookResponse> {
  if (typeof payload !== "object" || payload === null) {
    return { status: 400, body: { error: "Invalid webhook payload" } };
  }

  let effectivePayload: unknown = payload;
  if ("encrypt" in payload && payload.encrypt !== undefined) {
    if (!self.config.encryptKey) {
      return { status: 401, body: { error: "Encrypt key is not configured" } };
    }
    if (typeof payload.encrypt !== "string" || payload.encrypt.length === 0) {
      self.reportError("webhook:decrypt", "Invalid encrypted payload");
      return { status: 400, body: { error: "Failed to decrypt webhook payload" } };
    }
    const decrypted = decryptFeishuPayload(payload.encrypt, self.config.encryptKey);
    if (!decrypted.ok) {
      self.reportError("webhook:decrypt", decrypted.error);
      return { status: 400, body: { error: "Failed to decrypt webhook payload" } };
    }
    effectivePayload = decrypted.value;
  }

  if (self.connectionMode === "webhook" && !self.config.verificationToken) {
    return { status: 401, body: { error: "Verification token is required in webhook mode" } };
  }

  if (self.config.verificationToken !== undefined) {
    const providedToken = extractWebhookToken(effectivePayload);
    if (!providedToken || !constantTimeEquals(providedToken, self.config.verificationToken)) {
      return { status: 401, body: { error: "Invalid verification token" } };
    }
  }

  const verification = FeishuUrlVerificationSchema.safeParse(effectivePayload);
  if (verification.success) {
    return { status: 200, body: { challenge: verification.data.challenge } };
  }

  const asyncAck = self.connectionMode === "webhook";

  const messageEvent = FeishuReceiveMessageEventSchema.safeParse(effectivePayload);
  if (messageEvent.success) {
    const { header, event } = messageEvent.data;
    const dispatched = await self.handleReceiveMessageEvent(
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
    await self.handleCardActionEvent(
      {
        eventId: header.event_id,
        eventType: header.event_type,
        token: header.token,
        senderId: event.operator?.open_id ?? event.operator?.user_id ?? "unknown",
        chatId: event.context?.open_chat_id,
        messageId: event.context?.open_message_id,
        actionValue: event.action.value,
        actionTag: event.action.tag,
        actionOption: event.action.option,
        actionBehaviors: event.action.behaviors,
      },
      { asyncDispatch: asyncAck },
    );
    return { status: 200, body: { ok: true } };
  }

  const cardActionV1 = FeishuCardActionV1Schema.safeParse(effectivePayload);
  if (cardActionV1.success) {
    const data = cardActionV1.data;
    await self.handleCardActionEvent(
      {
        token: data.token,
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

export async function handleSdkReceiveMessage(
  self: FeishuAdapter,
  payload: unknown,
): Promise<void> {
  const wrapped = FeishuReceiveMessageEventSchema.safeParse(payload);
  if (wrapped.success) {
    self.markWsInbound();
    await self.handleReceiveMessageEvent({
      eventId: wrapped.data.header.event_id ?? undefined,
      eventType: wrapped.data.header.event_type,
      sender: wrapped.data.event.sender,
      message: wrapped.data.event.message,
    });
    return;
  }

  const flattened = FeishuSdkReceiveMessageDataSchema.safeParse(payload);
  if (!flattened.success) {
    self.reportError("ws:parse_receive_message", flattened.error.message);
    return;
  }
  self.markWsInbound();
  await self.handleReceiveMessageEvent({
    eventId: flattened.data.event_id ?? undefined,
    eventType: flattened.data.event_type ?? "im.message.receive_v1",
    sender: flattened.data.sender,
    message: flattened.data.message,
  });
}

export async function handleSdkCardAction(
  self: FeishuAdapter,
  payload: unknown,
): Promise<void> {
  const wrapped = FeishuCardActionV2Schema.safeParse(payload);
  if (wrapped.success) {
    self.markWsInbound();
    const { header, event } = wrapped.data;
    await self.handleCardActionEvent({
      eventId: header.event_id,
      eventType: header.event_type,
      token: header.token,
      senderId: event.operator?.open_id ?? event.operator?.user_id ?? "unknown",
      chatId: event.context?.open_chat_id,
      messageId: event.context?.open_message_id,
      actionValue: event.action.value,
      actionTag: event.action.tag,
      actionOption: event.action.option,
      actionBehaviors: event.action.behaviors,
    });
    return;
  }

  const flattened = FeishuSdkCardActionDataSchema.safeParse(payload);
  if (!flattened.success) {
    self.reportError("ws:parse_card_action", flattened.error.message);
    return;
  }
  self.markWsInbound();
  const data = flattened.data;
  await self.handleCardActionEvent({
    eventId: data.event_id ?? undefined,
    eventType: data.event_type ?? "card.action.trigger",
    token: data.token ?? undefined,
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
    actionBehaviors: data.action.behaviors ?? undefined,
  });
}

export async function handleReceiveMessageEvent(
  self: FeishuAdapter,
  params: {
      eventId?: string;
      eventType: string;
      sender?: z.infer<typeof FeishuSenderSchema> | null;
      message: z.infer<typeof FeishuMessageBodySchema>;
    },
  opts?: { asyncDispatch?: boolean },
): Promise<boolean> {
  const { eventId, eventType, sender, message } = params;
  if (!self.markSeen(self.seenMessageIds, message.message_id)) {
    return false;
  }

  const senderIds = sender?.sender_id;
  const senderId = senderIds?.open_id ?? senderIds?.user_id ?? senderIds?.union_id ?? "unknown";
  const candidateReceiveId =
    self.receiveIdType === "open_id"
      ? (senderIds?.open_id ?? undefined)
      : (message.chat_id ?? undefined);
  if (candidateReceiveId) {
    self.lastReceiveId = candidateReceiveId;
  }
  if (
    message.message_type !== "text" &&
    message.message_type !== "post" &&
    message.message_type !== "image" &&
    message.message_type !== "file" &&
    message.message_type !== "audio" &&
    message.message_type !== "merge_forward"
  ) {
    self.logInfo(
      `[feishu] ignoring non-text message type=${message.message_type} id=${message.message_id}`,
    );
    if (candidateReceiveId) {
      if (opts?.asyncDispatch) {
        void self.sendUnsupportedMessageNotice(candidateReceiveId, message.message_type);
      } else {
        await self.sendUnsupportedMessageNotice(candidateReceiveId, message.message_type);
      }
    }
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
  let fileMetadata: Record<string, unknown> | undefined;
  let audioMetadata: Record<string, unknown> | undefined;
  let mergeForwardMetadata: Record<string, unknown> | undefined;
  let failedCount = 0;

  if (message.message_type === "text") {
    const content = FeishuTextContentSchema.safeParse(rawContent);
    if (!content.success) {
      self.reportError("receive_message:parse_content", content.error.message);
      return false;
    }
    cleanedText = stripFeishuMentions(content.data.text, message.mentions);
  } else if (message.message_type === "post") {
    const parsed = parseFeishuPostContent(rawContent);
    cleanedText = stripFeishuMentions(parsed.text, message.mentions);
    imageKeys = parsed.imageKeys.slice(0, MAX_FEISHU_POST_IMAGES);
    const downloaded = await Promise.all(
      imageKeys.map((key) => self.downloadMessageImage(message.message_id, key)),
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
  } else if (message.message_type === "audio") {
    const parsed = parseFeishuAudioContent(rawContent);
    if (!parsed.fileKey) {
      return false;
    }
    const downloadedAudio = await self.downloadMessageAudio(message.message_id, parsed.fileKey);
    if (!downloadedAudio) {
      if (candidateReceiveId) {
        await self.sendPlainNotice(
          candidateReceiveId,
          "已收到语音消息，但语音下载失败（可能超过 10MB 限制或缺少 im:resource 权限）。请改用文字发送～",
        );
      }
      return false;
    }
    const transcript = await self.transcribeAudio({
      localPath: downloadedAudio.localPath,
      bytes: downloadedAudio.bytes,
      mimeType: downloadedAudio.mimeType,
      messageId: message.message_id,
      fileKey: parsed.fileKey,
    });
    if (!transcript) {
      if (candidateReceiveId) {
        await self.sendPlainNotice(
          candidateReceiveId,
          "已收到语音消息，但当前未配置可用的语音转写服务（如 mlx_whisper/whisper 或 GEMINI_API_KEY）。请改用文字发送～",
        );
      }
      return false;
    }
    cleanedText = `[语音转写] ${transcript}`;
    audioMetadata = {
      fileKey: parsed.fileKey,
      sizeBytes: downloadedAudio.bytes.byteLength,
      localPath: downloadedAudio.localPath,
      mimeType: downloadedAudio.mimeType,
      ...(parsed.duration !== undefined ? { duration: parsed.duration } : {}),
    };
  } else if (message.message_type === "merge_forward") {
    const fetched = await self.fetchMergeForwardText(message.message_id);
    if (!fetched) {
      if (candidateReceiveId) {
        await self.sendPlainNotice(
          candidateReceiveId,
          "已收到合并转发消息，但暂时无法获取转发的子消息内容（可能缺少飞书消息读取权限或超时）。",
        );
      }
      return false;
    }
    cleanedText = fetched.text;
    mergeForwardMetadata = {
      itemCount: fetched.itemCount,
      truncated: fetched.truncated,
    };
  } else if (message.message_type === "file") {
    const parsed = parseFeishuFileContent(rawContent);
    if (parsed.fileKey) {
      const fileName = parsed.fileName ?? parsed.fileKey;
      const downloadedFile = await self.downloadMessageFile(
        message.message_id,
        parsed.fileKey,
        fileName,
      );
      if (downloadedFile) {
        const header = `[附件: ${downloadedFile.fileName} (${downloadedFile.sizeBytes}B) -> ${downloadedFile.localPath}]`;
        if (downloadedFile.excerpt !== undefined) {
          const suffix = downloadedFile.truncated ? "\n...(已截断)" : "";
          cleanedText =
            downloadedFile.excerpt.length > 0
              ? `${header}\n\n${downloadedFile.excerpt}${suffix}`
              : header;
        } else {
          cleanedText = header;
        }
        fileMetadata = {
          fileKey: downloadedFile.fileKey,
          fileName: downloadedFile.fileName,
          sizeBytes: downloadedFile.sizeBytes,
          localPath: downloadedFile.localPath,
          isText: downloadedFile.isText,
          ...(downloadedFile.truncated !== undefined
            ? { truncated: downloadedFile.truncated }
            : {}),
        };
      } else {
        cleanedText = `[附件: ${fileName} 下载失败，可能缺少飞书 im:resource 权限]`;
        fileMetadata = {
          fileKey: parsed.fileKey,
          fileName,
          downloadFailed: true,
        };
      }
    }
  } else {
    const parsed = parseFeishuImageContent(rawContent);
    if (parsed.imageKey) {
      imageKeys = [parsed.imageKey];
      const item = await self.downloadMessageImage(message.message_id, parsed.imageKey);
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

  if (
    cleanedText.length === 0 &&
    images.length === 0 &&
    imageKeys.length === 0 &&
    !fileMetadata &&
    !audioMetadata &&
    !mergeForwardMetadata
  ) {
    return false;
  }

  if (message.parent_id) {
    const quotedSnippet = await self.fetchParentMessageSnippet(message.parent_id);
    if (quotedSnippet) {
      cleanedText = `[引用消息]: ${quotedSnippet}\n\n${cleanedText}`;
    }
  }

  const inbound: ChannelInboundMessage = {
    id: `feishu-msg-${message.message_id}`,
    channel: self.channelName,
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
      ...(fileMetadata ? { file: fileMetadata } : {}),
      ...(audioMetadata ? { audio: audioMetadata } : {}),
      ...(mergeForwardMetadata ? { mergeForward: mergeForwardMetadata } : {}),
    },
    receivedAt: parseFeishuTimestamp(message.create_time),
  };
  if (opts?.asyncDispatch) {
    void self.dispatch(inbound).catch((err) => {
      self.reportError("webhook:im.message.receive_v1", err);
    });
    return true;
  }
  await self.dispatch(inbound);
  return true;
}

export async function handleCardActionEvent(
  self: FeishuAdapter,
  params: {
      eventId?: string;
      eventType?: string;
      token?: string;
      senderId: string;
      chatId?: string;
      messageId?: string;
      actionValue: unknown;
      actionTag?: string;
      actionOption?: string;
      actionBehaviors?: unknown;
    },
  opts?: { asyncDispatch?: boolean },
): Promise<void> {
  const {
    eventId,
    eventType,
    token,
    senderId,
    chatId,
    messageId,
    actionValue,
    actionTag,
    actionOption,
    actionBehaviors,
  } = params;
  const dedupKey = eventId
    ? eventId
    : `fp:${computeCardActionFingerprint(token, senderId, actionValue ?? actionBehaviors)}`;
  if (!self.markSeen(self.seenActionEventIds, dedupKey)) {
    return;
  }
  const candidateReceiveId =
    self.receiveIdType === "open_id" ? (senderId !== "unknown" ? senderId : undefined) : chatId;
  if (candidateReceiveId) {
    self.lastReceiveId = candidateReceiveId;
  }
  const inbound: ChannelInboundMessage = {
    id: `feishu-action-${eventId ?? messageId ?? Date.now()}`,
    channel: self.channelName,
    senderId,
    text: extractActionText(actionValue, actionOption, actionBehaviors),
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
    void self.dispatch(inbound).catch((err) => {
      self.reportError("webhook:card.action.trigger", err);
    });
    return;
  }
  await self.dispatch(inbound);
}

export async function fetchParentMessageSnippet(
  self: FeishuAdapter,
  parentId: string,
): Promise<string | undefined> {
  const messageApi = self.sdkClient?.im?.v1?.message ?? self.wsClient?.im?.v1?.message;
  if (typeof messageApi?.get !== "function") {
    return undefined;
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      messageApi.get({ path: { message_id: parentId } }),
      new Promise<undefined>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(undefined), FEISHU_PARENT_MESSAGE_TIMEOUT_MS);
        if (typeof timeoutHandle.unref === "function") {
          timeoutHandle.unref();
        }
      }),
    ]);
    if (response === undefined) {
      return undefined;
    }
    const parsed = FeishuParentMessageResponseSchema.safeParse(response);
    if (!parsed.success || (parsed.data.code !== undefined && parsed.data.code !== 0)) {
      return undefined;
    }
    const item = parsed.data.data?.items?.[0];
    if (!item) {
      return undefined;
    }
    const msgType = item.msg_type ?? item.message_type ?? "";
    const rawContent = item.body?.content ?? "";
    const extracted = extractFeishuMessageText(msgType, rawContent);
    if (!extracted) {
      return undefined;
    }
    return truncateChars(extracted, MAX_FEISHU_QUOTED_TEXT_CHARS);
  } catch {
    return undefined;
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}

export async function fetchMergeForwardText(
  self: FeishuAdapter,
  messageId: string,
): Promise<{ text: string; itemCount: number; truncated: boolean } | null> {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), FEISHU_MERGE_FORWARD_TIMEOUT_MS);
  if (typeof timeoutHandle.unref === "function") {
    timeoutHandle.unref();
  }

  try {
    const token = await self.getTenantAccessToken();
    const url = `${self.apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`;
    const response = await self.fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      self.logInfo(
        `[feishu] merge_forward fetch failed message=${messageId} status=${response.status}`,
      );
      return null;
    }
    const rawJson: unknown = await response.json();
    const parsed = FeishuMergeForwardResponseSchema.safeParse(rawJson);
    if (!parsed.success || (parsed.data.code !== undefined && parsed.data.code !== 0)) {
      return null;
    }
    const allItems = parsed.data.data?.items ?? [];
    const childItems = allItems.filter((item) => {
      const msgType = item.msg_type ?? item.message_type ?? "";
      return !(msgType === "merge_forward" && item.message_id === messageId);
    });
    if (childItems.length === 0) {
      return null;
    }

    const messageTruncated = childItems.length > MAX_FEISHU_MERGE_FORWARD_MESSAGES;
    const cappedItems = childItems.slice(0, MAX_FEISHU_MERGE_FORWARD_MESSAGES);
    const lines: string[] = [];
    for (const item of cappedItems) {
      const msgType = item.msg_type ?? item.message_type ?? "";
      const extracted = extractMergeForwardItemText(msgType, item.body?.content ?? "");
      const sender =
        item.sender?.name?.trim() ||
        item.sender?.id?.trim() ||
        item.sender?.sender_type?.trim() ||
        "未知发送者";
      const ts = formatMergeForwardTimestamp(item.create_time);
      const prefix = ts ? `- [${ts}] ${sender}: ` : `- ${sender}: `;
      lines.push(`${prefix}${extracted || "(空消息)"}`);
    }

    const header = "[合并转发记录]";
    const countSuffix = messageTruncated
      ? `\n...(仅保留前 ${MAX_FEISHU_MERGE_FORWARD_MESSAGES} 条)`
      : "";
    const fullBody = `${lines.join("\n")}${countSuffix}`;
    const fullText = `${header}\n${fullBody}`;
    const byteResult = truncateUtf8Buffer(
      Buffer.from(fullText, "utf8"),
      MAX_FEISHU_MERGE_FORWARD_BYTES,
    );
    const truncated = messageTruncated || byteResult.truncated;
    const finalText = byteResult.truncated
      ? `${truncateUtf8Buffer(Buffer.from(fullText, "utf8"), Math.max(0, MAX_FEISHU_MERGE_FORWARD_BYTES - Buffer.byteLength("\n...(已截断)", "utf8"))).text}\n...(已截断)`
      : fullText;

    return {
      text: finalText,
      itemCount: cappedItems.length,
      truncated,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.logInfo(`[feishu] merge_forward fetch error message=${messageId}: ${message}`);
    return null;
  } finally {
    clearTimeout(timeoutHandle);
  }
}
