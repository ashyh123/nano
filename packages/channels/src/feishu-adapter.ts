import type { LayeredCard } from "@pa/protocol";
import type { RouterImageAttachment } from "@pa/router";
import { z } from "zod";
import {
  type ChannelAdapter,
  type ChannelInboundMessage,
  type ChannelMessageHandler,
  type FeishuAdapterConfig,
  FeishuAdapterConfigSchema,
} from "./adapter.js";
import {
  formatFeishuInteractiveCard,
  formatFeishuPlainText,
  sanitizeFeishuCardMarkdown,
  splitFeishuCardBody,
} from "./feishu-card-format.js";
import {
  DEFAULT_FEISHU_API_BASE_URL,
  DEFAULT_FEISHU_MEDIA_DIR,
  DEFAULT_GEMINI_API_BASE_URL,
  DEFAULT_GEMINI_AUDIO_MODEL,
  DEFAULT_TOKEN_EXPIRE_SECONDS,
  MAX_CARDKIT_TRACKED_SIZE,
  MAX_FEISHU_CARD_BODY_BYTES,
  MAX_FEISHU_OUTBOUND_IMAGES,
  UNREPLIABLE_FEISHU_ERROR_CODES,
  UNSUPPORTED_MESSAGE_LABELS,
} from "./feishu-constants.js";
import {
  parseFeishuAudioContent,
  parseFeishuFileContent,
  parseFeishuImageContent,
  parseFeishuPostContent,
  parseReplyInThreadMode,
} from "./feishu-content.js";
import {
  fetchMergeForwardText,
  fetchParentMessageSnippet,
  handleCardActionEvent,
  handleReceiveMessageEvent,
  handleSdkCardAction,
  handleSdkReceiveMessage,
  handleWebhookEvent,
} from "./feishu-inbound.js";
import {
  downloadMessageAudio,
  downloadMessageFile,
  downloadMessageImage,
  transcribeAudio,
  transcribeAudioWithGemini,
  transcribeAudioWithLocalWhisper,
  uploadImage,
} from "./feishu-media.js";
import {
  FeishuApiResponseSchema,
  FeishuMessageBodySchema,
  FeishuSenderSchema,
  FeishuTokenResponseSchema,
} from "./feishu-schemas.js";
import type {
  FeishuAdapterOptions,
  FeishuAudioTranscribeInput,
  FeishuAudioTranscriber,
  FeishuConnectionMode,
  FeishuImageUploadResult,
  FeishuReceiveIdType,
  FeishuReplyInThreadMode,
  FeishuReplyOptions,
  FeishuSdkMessageGetClient,
  FeishuUpdateCardElementParams,
  FeishuUpdateCardOptions,
  FeishuWebhookResponse,
  FeishuWsClientFactory,
  FeishuWsClientFactoryParams,
  FeishuWsClientLike,
  FeishuWsHealth,
} from "./feishu-types.js";
import { FeishuEventDispatcher, FeishuLoggerLevel, FeishuWsClient } from "./feishu-ws.js";
import { normalizeWebhookPath } from "./webhook-server.js";

export {
  type FeishuAdapterOptions,
  type FeishuAudioTranscribeInput,
  type FeishuAudioTranscriber,
  type FeishuCardFormatOptions,
  type FeishuConnectionMode,
  type FeishuImageUploadResult,
  type FeishuReceiveIdType,
  type FeishuReplyInThreadMode,
  type FeishuReplyOptions,
  type FeishuSdkMessageGetClient,
  type FeishuUpdateCardElementParams,
  type FeishuUpdateCardOptions,
  type FeishuWebhookResponse,
  type FeishuWsClientFactory,
  type FeishuWsClientFactoryParams,
  type FeishuWsClientLike,
  type FeishuWsHealth,
} from "./feishu-types.js";
export {
  parseFeishuAudioContent,
  parseFeishuFileContent,
  parseFeishuImageContent,
  parseFeishuPostContent,
} from "./feishu-content.js";
export {
  buildFeishuInteractiveCard,
  formatFeishuInteractiveCard,
  formatFeishuPlainText,
  formatTelemetryFooter,
  sanitizeFeishuCardMarkdown,
  splitFeishuCardBody,
} from "./feishu-card-format.js";

/**
 * Feishu Open Platform adapter supporting official WebSocket Long Connection mode
 * and webhook event parsing, with cached `tenant_access_token` auth.
 */
export class FeishuAdapter implements ChannelAdapter {
  readonly channelName = "feishu";
  readonly connectionMode: FeishuConnectionMode;

  /** @internal */
  readonly config: FeishuAdapterConfig;
  /** @internal */
  readonly fetchImpl: typeof fetch;
  private readonly defaultReceiveId?: string;
  /** @internal */
  readonly receiveIdType: FeishuReceiveIdType;
  /** @internal */
  readonly apiBaseUrl: string;
  /** @internal */
  readonly geminiApiBaseUrl: string;
  /** @internal */
  readonly geminiApiKey?: string | null;
  /** @internal */
  readonly geminiAudioModel: string;
  /** @internal */
  readonly localWhisperCommand?: string | null;
  /** @internal */
  readonly audioTranscriber?: FeishuAudioTranscriber;
  /** @internal */
  readonly mediaDir: string;
  /** @internal */
  readonly outboundImages: boolean;
  private readonly dialogueCardMode?: boolean;
  private readonly replyInThreadMode: FeishuReplyInThreadMode;
  /** @internal */
  readonly sdkClient?: FeishuSdkMessageGetClient;
  private readonly wsClientFactory?: FeishuWsClientFactory;
  private readonly wsReconnectWatchdogMs: number;
  private readonly onError?: (context: string, err: unknown) => void;
  private readonly logger?: (message: string) => void;
  private readonly handlers: ChannelMessageHandler[] = [];
  /** @internal */
  readonly seenMessageIds = new Set<string>();
  /** @internal */
  readonly seenActionEventIds = new Set<string>();
  /** @internal */
  readonly uploadedImageCache = new Map<string, string>();
  private readonly messageToCardKitId = new Map<string, string>();
  private readonly cardKitSequences = new Map<string, number>();

  private cachedToken: string | null = null;
  private tokenExpiresAtMs = 0;
  private inFlightTokenPromise: Promise<string> | null = null;
  /** @internal */
  lastReceiveId: string | undefined;
  /** @internal */
  wsClient: FeishuWsClientLike | null = null;
  private eventDispatcher: FeishuEventDispatcher | null = null;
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
    this.geminiApiBaseUrl = (options.geminiApiBaseUrl ?? DEFAULT_GEMINI_API_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.geminiApiKey = options.geminiApiKey;
    this.geminiAudioModel =
      options.geminiAudioModel ?? process.env.PA_GEMINI_AUDIO_MODEL ?? DEFAULT_GEMINI_AUDIO_MODEL;
    this.localWhisperCommand = options.localWhisperCommand;
    this.audioTranscriber = options.audioTranscriber;
    this.mediaDir = options.mediaDir ?? DEFAULT_FEISHU_MEDIA_DIR;
    this.outboundImages = options.outboundImages ?? process.env.PA_FEISHU_OUTBOUND_IMAGES !== "0";
    this.dialogueCardMode = options.dialogueCardMode;
    this.replyInThreadMode =
      options.replyInThreadMode ?? parseReplyInThreadMode(process.env.PA_FEISHU_REPLY_IN_THREAD);
    this.sdkClient = options.sdkClient;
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

  private createEventDispatcher(): FeishuEventDispatcher {
    const eventDispatcher = new FeishuEventDispatcher({
      ...(this.config.verificationToken
        ? { verificationToken: this.config.verificationToken }
        : {}),
      ...(this.config.encryptKey ? { encryptKey: this.config.encryptKey } : {}),
      loggerLevel: FeishuLoggerLevel.error,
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

  private async startWsClient(eventDispatcher: FeishuEventDispatcher): Promise<void> {
    let wsClient: FeishuWsClientLike | null = null;
    const wsParams: FeishuWsClientFactoryParams = {
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      loggerLevel: FeishuLoggerLevel.error,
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
    wsClient = this.wsClientFactory ? this.wsClientFactory(wsParams) : new FeishuWsClient(wsParams);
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

  /** @internal */
  markWsInbound(): void {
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
  uploadImage(localPath: string): Promise<FeishuImageUploadResult> {
    return uploadImage(this, localPath);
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

  private resolveTargetReceiveIdType(targetReceiveId: string): FeishuReceiveIdType {
    return targetReceiveId.startsWith("ou_")
      ? "open_id"
      : targetReceiveId.startsWith("oc_")
        ? "chat_id"
        : this.receiveIdType;
  }

  private async postWithThreadFallback(params: {
    token: string;
    targetReceiveId?: string;
    threadTargetMsgId?: string;
    msgType: "text" | "interactive";
    contentJson: string;
  }): Promise<{ ok: true; messageId?: string } | { ok: false; error: Error }> {
    const { token, targetReceiveId, threadTargetMsgId, msgType, contentJson } = params;
    if (threadTargetMsgId) {
      const replyUrl = `${this.apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(threadTargetMsgId)}/reply`;
      const replyResult = await this.postMessagePayload(replyUrl, token, {
        msg_type: msgType,
        content: contentJson,
        reply_in_thread: true,
      });
      if (replyResult.ok) {
        return { ok: true, messageId: replyResult.messageId };
      }
      if (!replyResult.unreplyable || !targetReceiveId) {
        return { ok: false, error: replyResult.error };
      }
      this.logInfo(
        `[feishu] thread reply fallback to /messages target=${threadTargetMsgId}: ${replyResult.error.message}`,
      );
    }

    if (!targetReceiveId) {
      return {
        ok: false,
        error: new Error(
          "FeishuAdapter.sendCard requires a receiveId, defaultReceiveId, or prior inbound chat",
        ),
      };
    }
    const resolvedReceiveIdType = this.resolveTargetReceiveIdType(targetReceiveId);
    const url = `${this.apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(resolvedReceiveIdType)}`;
    const result = await this.postMessagePayload(url, token, {
      receive_id: targetReceiveId,
      msg_type: msgType,
      content: contentJson,
    });
    if (!result.ok) {
      return { ok: false, error: result.error };
    }
    return { ok: true, messageId: result.messageId };
  }

  private async sendPlainTextChunks(params: {
    token: string;
    targetReceiveId?: string;
    threadTargetMsgId?: string;
    text: string;
    alreadyPrefixed?: boolean;
  }): Promise<{ ok: true; messageId?: string } | { ok: false; error: Error }> {
    const { token, targetReceiveId, threadTargetMsgId, text, alreadyPrefixed } = params;
    const rawText = text.length > 0 ? text : "（空回复）";
    const needsChunk = Buffer.byteLength(rawText, "utf8") > MAX_FEISHU_CARD_BODY_BYTES;
    const chunks = needsChunk
      ? splitFeishuCardBody(rawText, MAX_FEISHU_CARD_BODY_BYTES - 24)
      : [rawText];
    let lastMessageId: string | undefined;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i] ?? "";
      const chunkText =
        !alreadyPrefixed && chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n${chunk}` : chunk;
      const result = await this.postWithThreadFallback({
        token,
        targetReceiveId,
        threadTargetMsgId,
        msgType: "text",
        contentJson: JSON.stringify({ text: chunkText }),
      });
      if (!result.ok) {
        return result;
      }
      lastMessageId = result.messageId;
    }
    return { ok: true, messageId: lastMessageId };
  }

  async sendCard(
    card: LayeredCard,
    receiveId?: string,
    replyOpts?: FeishuReplyOptions,
  ): Promise<void> {
    await this.sendCardWithId(card, receiveId, replyOpts);
  }

  registerCardKitId(messageId: string, cardId: string): void {
    const trimmedMsg = messageId.trim();
    const trimmedCard = cardId.trim();
    if (!trimmedMsg || !trimmedCard) {
      return;
    }
    this.messageToCardKitId.set(trimmedMsg, trimmedCard);
    while (this.messageToCardKitId.size > MAX_CARDKIT_TRACKED_SIZE) {
      const oldest = this.messageToCardKitId.keys().next().value;
      if (oldest === undefined) break;
      this.messageToCardKitId.delete(oldest);
    }
  }

  private nextCardKitSequence(cardId: string): number {
    const next = (this.cardKitSequences.get(cardId) ?? 0) + 1;
    this.cardKitSequences.set(cardId, next);
    while (this.cardKitSequences.size > MAX_CARDKIT_TRACKED_SIZE) {
      const oldest = this.cardKitSequences.keys().next().value;
      if (oldest === undefined) break;
      this.cardKitSequences.delete(oldest);
    }
    return next;
  }

  async updateCardElement(
    params: FeishuUpdateCardElementParams,
  ): Promise<{ method: "cardkit" | "patch" }> {
    const elementId = params.elementId?.trim() || "body_md";
    const cardId = params.cardId.trim();
    if (!cardId) {
      throw new Error("FeishuAdapter.updateCardElement requires a cardId");
    }

    try {
      const token = await this.getTenantAccessToken();
      const sequence = this.nextCardKitSequence(cardId);
      const url = `${this.apiBaseUrl}/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/${encodeURIComponent(elementId)}/content`;
      const response = await this.fetchImpl(url, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          content: params.content,
          sequence,
        }),
      });
      if (!response.ok) {
        throw await this.formatHttpError("Feishu CardKit updateCardElement", response);
      }
      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Feishu CardKit updateCardElement invalid JSON: ${this.redactSecret(message)}`,
        );
      }
      const parsed = FeishuApiResponseSchema.safeParse(rawJson);
      if (!parsed.success || parsed.data.code !== 0) {
        const reason = parsed.success
          ? (parsed.data.msg ?? `code ${parsed.data.code}`)
          : "invalid body";
        throw new Error(`Feishu CardKit updateCardElement failed: ${this.redactSecret(reason)}`);
      }
      return { method: "cardkit" };
    } catch (err) {
      const reason = this.redactSecret(err instanceof Error ? err.message : String(err));
      if (params.fallbackMessageId && params.fallbackCard) {
        this.logInfo(
          `[feishu] CardKit element update failed for cardId=${cardId}, falling back to PATCH message=${params.fallbackMessageId}: ${reason}`,
        );
        await this.patchCardMessage(params.fallbackMessageId, params.fallbackCard);
        return { method: "patch" };
      }
      throw err instanceof Error
        ? new Error(reason)
        : new Error(`Feishu CardKit updateCardElement failed: ${reason}`);
    }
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
      Boolean(card.collapsibleSections && card.collapsibleSections.length > 0) ||
      Boolean(card.telemetry);
    const sendAsPlainText =
      card.kind === "dialogue" && !hasRichCardContent && this.dialogueCardMode !== true;

    const token = await this.getTenantAccessToken();

    if (sendAsPlainText) {
      const plainText =
        formatFeishuPlainText(card.body) || formatFeishuPlainText(card.title) || "（空回复）";
      const result = await this.sendPlainTextChunks({
        token,
        targetReceiveId,
        threadTargetMsgId,
        text: plainText,
      });
      if (!result.ok) {
        throw result.error;
      }
      return result.messageId;
    }

    const { resolvedCard, imageNotes } = await this.resolveCardImages(card);
    const sanitizedBody = sanitizeFeishuCardMarkdown(resolvedCard.body);
    const chunks =
      Buffer.byteLength(sanitizedBody, "utf8") > MAX_FEISHU_CARD_BODY_BYTES
        ? splitFeishuCardBody(sanitizedBody, MAX_FEISHU_CARD_BODY_BYTES - 24)
        : [sanitizedBody];

    let lastMessageId: string | undefined;
    for (let i = 0; i < chunks.length; i += 1) {
      const isLast = i === chunks.length - 1;
      const chunk = chunks[i] ?? "";
      const chunkBody = chunks.length > 1 ? `[${i + 1}/${chunks.length}]\n${chunk}` : chunk;
      const chunkCard: LayeredCard = {
        ...resolvedCard,
        body: chunkBody,
        images: isLast ? resolvedCard.images : undefined,
        actions: isLast ? resolvedCard.actions : undefined,
        collapsibleSections: isLast ? resolvedCard.collapsibleSections : undefined,
        telemetry: isLast ? resolvedCard.telemetry : undefined,
      };
      const payloadContent = formatFeishuInteractiveCard(chunkCard, {
        imageNotes: isLast ? imageNotes : [],
      });
      const result = await this.postWithThreadFallback({
        token,
        targetReceiveId,
        threadTargetMsgId,
        msgType: "interactive",
        contentJson: JSON.stringify(payloadContent),
      });
      if (result.ok) {
        lastMessageId = result.messageId;
        continue;
      }

      this.logInfo(
        `[feishu] interactive card send failed, falling back to plain text: ${result.error.message}`,
      );
      const fallbackText =
        formatFeishuPlainText(chunkCard.body) ||
        formatFeishuPlainText(chunkCard.title) ||
        "（空回复）";
      const fallbackResult = await this.sendPlainTextChunks({
        token,
        targetReceiveId,
        threadTargetMsgId,
        text: fallbackText,
        alreadyPrefixed: chunks.length > 1,
      });
      if (!fallbackResult.ok) {
        throw result.error;
      }
      lastMessageId = fallbackResult.messageId;
    }

    return lastMessageId;
  }

  async updateCard(
    messageId: string,
    card: LayeredCard,
    options?: FeishuUpdateCardOptions,
  ): Promise<void> {
    if (!messageId) {
      throw new Error("FeishuAdapter.updateCard requires a messageId");
    }
    const cardId = options?.cardId?.trim() || this.messageToCardKitId.get(messageId);
    if (cardId) {
      await this.updateCardElement({
        cardId,
        elementId: options?.elementId,
        content: sanitizeFeishuCardMarkdown(card.body),
        fallbackMessageId: messageId,
        fallbackCard: card,
      });
      return;
    }
    await this.patchCardMessage(messageId, card);
  }

  private async patchCardMessage(messageId: string, card: LayeredCard): Promise<void> {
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

  handleWebhookEvent(payload: unknown): Promise<FeishuWebhookResponse> {
    return handleWebhookEvent(this, payload);
  }

  private handleSdkReceiveMessage(payload: unknown): Promise<void> {
    return handleSdkReceiveMessage(this, payload);
  }

  private handleSdkCardAction(payload: unknown): Promise<void> {
    return handleSdkCardAction(this, payload);
  }

  /** @internal */
  markSeen(set: Set<string>, id: string): boolean {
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

  /** @internal */
  handleReceiveMessageEvent(
    params: {
      eventId?: string;
      eventType: string;
      sender?: z.infer<typeof FeishuSenderSchema> | null;
      message: z.infer<typeof FeishuMessageBodySchema>;
    },
    opts?: { asyncDispatch?: boolean },
  ): Promise<boolean> {
    return handleReceiveMessageEvent(this, params, opts);
  }

  /** @internal */
  handleCardActionEvent(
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
    return handleCardActionEvent(this, params, opts);
  }

  /** @internal */
  logInfo(message: string): void {
    const redacted = this.redactSecret(message);
    if (this.logger) {
      this.logger(redacted);
    } else {
      console.debug(redacted);
    }
  }

  /** @internal */
  reportError(context: string, err: unknown): void {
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

  /** @internal */
  redactSecret(text: string): string {
    const resolvedGeminiKey =
      this.geminiApiKey !== undefined ? this.geminiApiKey : process.env.GEMINI_API_KEY;
    const secrets = [
      this.config.appSecret,
      this.config.verificationToken,
      this.config.encryptKey,
      this.cachedToken,
      resolvedGeminiKey ?? undefined,
    ];
    let redacted = text;
    for (const secret of secrets) {
      if (secret && secret.length > 0) {
        redacted = redacted.split(secret).join("[REDACTED]");
      }
    }
    return redacted;
  }

  /** @internal */
  async getTenantAccessToken(): Promise<string> {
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

  /** @internal */
  downloadMessageImage(
    messageId: string,
    imageKey: string,
  ): Promise<RouterImageAttachment | null> {
    return downloadMessageImage(this, messageId, imageKey);
  }

  /** @internal */
  downloadMessageFile(
    messageId: string,
    fileKey: string,
    fileName: string,
  ): Promise<{
    fileKey: string;
    fileName: string;
    sizeBytes: number;
    localPath: string;
    isText: boolean;
    excerpt?: string;
    truncated?: boolean;
  } | null> {
    return downloadMessageFile(this, messageId, fileKey, fileName);
  }

  /** @internal */
  fetchParentMessageSnippet(parentId: string): Promise<string | undefined> {
    return fetchParentMessageSnippet(this, parentId);
  }

  /** @internal */
  downloadMessageAudio(
    messageId: string,
    fileKey: string,
  ): Promise<{ bytes: Buffer; mimeType: string; localPath: string } | null> {
    return downloadMessageAudio(this, messageId, fileKey);
  }

  /** @internal */
  transcribeAudio(input: FeishuAudioTranscribeInput): Promise<string | undefined> {
    return transcribeAudio(this, input);
  }

  /** @internal */
  transcribeAudioWithLocalWhisper(localPath: string): Promise<string | undefined> {
    return transcribeAudioWithLocalWhisper(this, localPath);
  }

  /** @internal */
  transcribeAudioWithGemini(
    bytes: Buffer,
    mimeType: string,
  ): Promise<string | undefined> {
    return transcribeAudioWithGemini(this, bytes, mimeType);
  }

  /** @internal */
  fetchMergeForwardText(
    messageId: string,
  ): Promise<{ text: string; itemCount: number; truncated: boolean } | null> {
    return fetchMergeForwardText(this, messageId);
  }

  /** @internal */
  async sendPlainNotice(receiveId: string, text: string): Promise<void> {
    try {
      const token = await this.getTenantAccessToken();
      const receiveIdType = this.resolveTargetReceiveIdType(receiveId);
      const url = `${this.apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`;
      await this.postMessagePayload(url, token, {
        receive_id: receiveId,
        msg_type: "text",
        content: JSON.stringify({ text }),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logInfo(`[feishu] notice failed target=${receiveId}: ${message}`);
    }
  }

  /** @internal */
  async sendUnsupportedMessageNotice(
    receiveId: string,
    messageType: string,
  ): Promise<void> {
    const label = UNSUPPORTED_MESSAGE_LABELS[messageType] ?? `「${messageType}」`;
    const text = `暂不支持${label}消息，目前支持文字、富文本、图片、语音、合并转发和常见文件（如 .txt/.md/.json/.pdf 等）。请改用文字或文件发送～`;
    await this.sendPlainNotice(receiveId, text);
  }

  /** @internal */
  async dispatch(message: ChannelInboundMessage): Promise<void> {
    for (const handler of this.handlers) {
      await handler(message);
    }
  }
}
