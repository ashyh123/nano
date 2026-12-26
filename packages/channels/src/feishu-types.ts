import type { LayeredCard } from "@pa/protocol";
import type { FeishuAdapterConfig } from "./adapter.js";
import { FeishuEventDispatcher } from "./feishu-ws.js";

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

export interface FeishuSdkMessageGetClient {
  im?: {
    v1?: {
      message?: {
        get?: (params: { path: { message_id: string } }) => Promise<unknown>;
      };
    };
  };
}

export interface FeishuWsClientLike {
  start(params: { eventDispatcher: FeishuEventDispatcher }): Promise<void>;
  close?(params?: { force?: boolean }): void | Promise<void>;
  stop?(): void | Promise<void>;
  getConnectionStatus?(): {
    state?: string;
    connected?: boolean;
    connecting?: boolean;
    reconnectAttempts?: number;
    lastPongAt?: number | null;
  };
  im?: FeishuSdkMessageGetClient["im"];
}

export interface FeishuWsClientFactoryParams {
  appId: string;
  appSecret: string;
  loggerLevel: number;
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

export interface FeishuAudioTranscribeInput {
  localPath: string;
  bytes: Buffer;
  mimeType: string;
  messageId: string;
  fileKey: string;
}

export type FeishuAudioTranscriber = (
  input: FeishuAudioTranscribeInput,
) => Promise<string | null | undefined>;

export interface FeishuCardFormatOptions {
  imageNotes?: string[];
  streamingMode?: boolean;
  bodyElementId?: string;
}

export interface FeishuUpdateCardElementParams {
  cardId: string;
  elementId?: string;
  content: string;
  fallbackMessageId?: string;
  fallbackCard?: LayeredCard;
}

export interface FeishuUpdateCardOptions {
  cardId?: string;
  elementId?: string;
}

export interface FeishuAdapterOptions {
  config: FeishuAdapterConfig;
  fetchImpl?: typeof fetch;
  defaultReceiveId?: string;
  receiveIdType?: FeishuReceiveIdType;
  apiBaseUrl?: string;
  geminiApiBaseUrl?: string;
  geminiApiKey?: string | null;
  geminiAudioModel?: string;
  localWhisperCommand?: string | null;
  audioTranscriber?: FeishuAudioTranscriber;
  mediaDir?: string;
  outboundImages?: boolean;
  dialogueCardMode?: boolean;
  replyInThreadMode?: FeishuReplyInThreadMode;
  sdkClient?: FeishuSdkMessageGetClient;
  wsClientFactory?: FeishuWsClientFactory;
  wsReconnectWatchdogMs?: number;
  onError?: (context: string, err: unknown) => void;
  logger?: (message: string) => void;
}

export interface FeishuWebhookResponse {
  status: number;
  body: Record<string, unknown>;
}
