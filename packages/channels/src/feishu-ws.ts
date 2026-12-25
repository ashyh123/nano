/**
 * Zero-dependency Feishu/Lark WebSocket long-connection client,
 * `pbbp2.Frame` protobuf codec, fragment reassembler, and event dispatcher.
 *
 * Uses Node.js built-in `fetch` and `WebSocket` (Node >= 22).
 */

export const DEFAULT_FEISHU_WS_DOMAIN = "https://open.feishu.cn";
export const FEISHU_WS_ENDPOINT_PATH = "/callback/ws/endpoint";
export const FEISHU_FRAME_METHOD_CONTROL = 0;
export const FEISHU_FRAME_METHOD_DATA = 1;
export const FEISHU_FRAGMENT_EXPIRY_MS = 60_000;
export const FEISHU_DEFAULT_PING_TIMEOUT_SECONDS = 30;
export const FEISHU_DEFAULT_PING_INTERVAL_MS = 120_000;
export const FEISHU_DEFAULT_RECONNECT_INTERVAL_MS = 120_000;
export const FEISHU_DEFAULT_RECONNECT_NONCE_MS = 30_000;
export const FEISHU_DEFAULT_RECONNECT_COUNT = -1;

export const FeishuLoggerLevel = {
  fatal: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
} as const;

export type FeishuLoggerLevelValue = (typeof FeishuLoggerLevel)[keyof typeof FeishuLoggerLevel];

export interface FeishuWsHeader {
  key: string;
  value: string;
}

export interface FeishuWsFrame {
  SeqID: bigint;
  LogID: bigint;
  service: number;
  method: number;
  headers: FeishuWsHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
}

export type FeishuEventHandler = (data: unknown) => Promise<unknown> | unknown;

export interface FeishuEventDispatcherOptions {
  verificationToken?: string;
  encryptKey?: string;
  loggerLevel?: number;
}

export interface FeishuWsClientConfig {
  PingInterval?: number;
  ReconnectCount?: number;
  ReconnectInterval?: number;
  ReconnectNonce?: number;
}

export interface FeishuWsLogger {
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
}

export interface FeishuWsMessageEventLike {
  data: unknown;
}

export interface FeishuWsSocketLike {
  readonly readyState: number;
  binaryType?: string;
  send(data: Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: FeishuWsMessageEventLike) => void,
  ): void;
  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: FeishuWsMessageEventLike) => void,
  ): void;
}

export type FeishuWsSocketCtor = new (url: string) => FeishuWsSocketLike;

export type FeishuWsConnectionState =
  "idle" | "connecting" | "connected" | "reconnecting" | "failed";

export interface FeishuWsConnectionStatus {
  state: FeishuWsConnectionState;
  connected: boolean;
  connecting: boolean;
  reconnectAttempts: number;
  lastPongAt: number | null;
}

export interface FeishuWsClientOptions {
  appId: string;
  appSecret: string;
  domain?: string;
  autoReconnect?: boolean;
  pingTimeoutSeconds?: number;
  wsConfig?: { pingTimeout?: number };
  loggerLevel?: number;
  fetchImpl?: typeof fetch;
  webSocketCtor?: FeishuWsSocketCtor;
  logger?: FeishuWsLogger;
  onReady?: () => void;
  onError?: (err: Error) => void;
  onReconnecting?: () => void;
  onReconnected?: () => void;
}

const WS_OPEN_STATE = 1;
const UINT64_MAX = 0xffff_ffff_ffff_ffffn;
const MAX_BACKOFF_EXPONENT = 6;
const ENDPOINT_FETCH_TIMEOUT_MS = 15_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const maybeUnref = (timer as { unref?: () => void }).unref;
    if (typeof maybeUnref === "function") {
      maybeUnref.call(timer);
    }
  }
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function redactSecret(text: string, secret: string): string {
  if (!secret) {
    return text;
  }
  return text.split(secret).join("[REDACTED]");
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency protobuf codec for `pbbp2.Frame`
// ---------------------------------------------------------------------------

function writeVarint(out: number[], value: bigint): void {
  let v = value;
  if (v < 0n || v > UINT64_MAX) {
    throw new RangeError(`varint out of uint64 range: ${value.toString()}`);
  }
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

function writeTag(out: number[], fieldNumber: number, wireType: number): void {
  writeVarint(out, BigInt((fieldNumber << 3) | wireType));
}

function writeInt32(out: number[], fieldNumber: number, value: number): void {
  if (!Number.isInteger(value)) {
    throw new RangeError(`int32 field ${fieldNumber} must be an integer, got ${value}`);
  }
  writeTag(out, fieldNumber, 0);
  // Protobuf encodes negative int32 values as 10-byte sign-extended two's complement varints.
  writeVarint(out, BigInt.asUintN(64, BigInt(value | 0)));
}

function writeUint64(out: number[], fieldNumber: number, value: bigint): void {
  writeTag(out, fieldNumber, 0);
  writeVarint(out, value);
}

function writeBytes(out: number[], fieldNumber: number, bytes: Uint8Array): void {
  writeTag(out, fieldNumber, 2);
  writeVarint(out, BigInt(bytes.byteLength));
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out.push(bytes[i] as number);
  }
}

function writeString(out: number[], fieldNumber: number, value: string): void {
  writeBytes(out, fieldNumber, textEncoder.encode(value));
}

function encodeHeader(header: FeishuWsHeader): Uint8Array {
  const out: number[] = [];
  writeString(out, 1, header.key);
  writeString(out, 2, header.value);
  return Uint8Array.from(out);
}

/**
 * Encodes a `pbbp2.Frame` message to protobuf wire format.
 *
 * Field numbers (matching `pbbp2.proto` wire format):
 * - 1: `SeqID` (uint64)
 * - 2: `LogID` (uint64)
 * - 3: `service` (int32)
 * - 4: `method` (int32)
 * - 5: `headers` (repeated `Header { 1: key, 2: value }`)
 * - 6: `payloadEncoding` (string)
 * - 7: `payloadType` (string)
 * - 8: `payload` (bytes)
 */
export function encodeFeishuFrame(frame: FeishuWsFrame): Uint8Array {
  const out: number[] = [];
  writeUint64(out, 1, frame.SeqID);
  writeUint64(out, 2, frame.LogID);
  writeInt32(out, 3, frame.service);
  writeInt32(out, 4, frame.method);
  for (const header of frame.headers) {
    writeBytes(out, 5, encodeHeader(header));
  }
  if (frame.payloadEncoding !== undefined) {
    writeString(out, 6, frame.payloadEncoding);
  }
  if (frame.payloadType !== undefined) {
    writeString(out, 7, frame.payloadType);
  }
  if (frame.payload !== undefined) {
    writeBytes(out, 8, frame.payload);
  }
  return Uint8Array.from(out);
}

class ProtoReader {
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {}

  hasMore(): boolean {
    return this.pos < this.buf.byteLength;
  }

  readVarint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i += 1) {
      if (this.pos >= this.buf.byteLength) {
        throw new Error("Truncated protobuf varint");
      }
      const byte = this.buf[this.pos] as number;
      this.pos += 1;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return BigInt.asUintN(64, result);
      }
      shift += 7n;
    }
    throw new Error("Malformed protobuf varint: exceeds 64 bits");
  }

  readInt32(): number {
    return Number(BigInt.asIntN(32, this.readVarint()));
  }

  readLengthDelimited(): Uint8Array {
    const lengthBig = this.readVarint();
    if (lengthBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("Malformed protobuf length-delimited field: length overflow");
    }
    const length = Number(lengthBig);
    if (this.pos + length > this.buf.byteLength) {
      throw new Error(
        `Truncated protobuf length-delimited field: need ${length} bytes, have ${this.buf.byteLength - this.pos}`,
      );
    }
    const slice = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }

  readString(): string {
    return textDecoder.decode(this.readLengthDelimited());
  }

  skipField(wireType: number): void {
    switch (wireType) {
      case 0:
        this.readVarint();
        return;
      case 1:
        if (this.pos + 8 > this.buf.byteLength) {
          throw new Error("Truncated protobuf fixed64 field");
        }
        this.pos += 8;
        return;
      case 2:
        this.readLengthDelimited();
        return;
      case 5:
        if (this.pos + 4 > this.buf.byteLength) {
          throw new Error("Truncated protobuf fixed32 field");
        }
        this.pos += 4;
        return;
      default:
        throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
  }
}

function assertWireType(fieldNumber: number, actual: number, expected: number): void {
  if (actual !== expected) {
    throw new Error(
      `Invalid protobuf wire type for field ${fieldNumber}: expected ${expected}, got ${actual}`,
    );
  }
}

function decodeHeader(buf: Uint8Array): FeishuWsHeader {
  const reader = new ProtoReader(buf);
  let key = "";
  let value = "";
  while (reader.hasMore()) {
    const tag = reader.readVarint();
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 0x7n);
    if (fieldNumber <= 0) {
      throw new Error(`Invalid protobuf field number in Header: ${fieldNumber}`);
    }
    if (fieldNumber === 1) {
      assertWireType(1, wireType, 2);
      key = reader.readString();
    } else if (fieldNumber === 2) {
      assertWireType(2, wireType, 2);
      value = reader.readString();
    } else {
      reader.skipField(wireType);
    }
  }
  return { key, value };
}

/**
 * Decodes a `pbbp2.Frame` message from protobuf wire format.
 * Safely skips unknown fields with wire types 0, 1, 2, or 5.
 */
export function decodeFeishuFrame(buf: Uint8Array): FeishuWsFrame {
  const reader = new ProtoReader(buf);
  const frame: FeishuWsFrame = {
    SeqID: 0n,
    LogID: 0n,
    service: 0,
    method: 0,
    headers: [],
  };

  while (reader.hasMore()) {
    const tag = reader.readVarint();
    const fieldNumber = Number(tag >> 3n);
    const wireType = Number(tag & 0x7n);
    if (fieldNumber <= 0) {
      throw new Error(`Invalid protobuf field number in Frame: ${fieldNumber}`);
    }
    switch (fieldNumber) {
      case 1:
        assertWireType(1, wireType, 0);
        frame.SeqID = reader.readVarint();
        break;
      case 2:
        assertWireType(2, wireType, 0);
        frame.LogID = reader.readVarint();
        break;
      case 3:
        assertWireType(3, wireType, 0);
        frame.service = reader.readInt32();
        break;
      case 4:
        assertWireType(4, wireType, 0);
        frame.method = reader.readInt32();
        break;
      case 5:
        assertWireType(5, wireType, 2);
        frame.headers.push(decodeHeader(reader.readLengthDelimited()));
        break;
      case 6:
        assertWireType(6, wireType, 2);
        frame.payloadEncoding = reader.readString();
        break;
      case 7:
        assertWireType(7, wireType, 2);
        frame.payloadType = reader.readString();
        break;
      case 8:
        assertWireType(8, wireType, 2);
        frame.payload = reader.readLengthDelimited().slice();
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }

  return frame;
}

// ---------------------------------------------------------------------------
// Fragment reassembly cache (60s expiry sweep)
// ---------------------------------------------------------------------------

interface FragmentEntry {
  parts: Array<Uint8Array | undefined>;
  createdAt: number;
  traceId?: string;
}

export interface FeishuWsFragmentInput {
  messageId: string;
  sum: number;
  seq: number;
  data: Uint8Array;
  traceId?: string;
  now?: number;
}

export class FeishuWsFragmentCache {
  private readonly cache = new Map<string, FragmentEntry>();

  constructor(private readonly expiryMs: number = FEISHU_FRAGMENT_EXPIRY_MS) {}

  get size(): number {
    return this.cache.size;
  }

  sweep(now: number = Date.now()): number {
    let removed = 0;
    for (const [id, entry] of this.cache) {
      if (now - entry.createdAt >= this.expiryMs) {
        this.cache.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  merge(input: FeishuWsFragmentInput): Uint8Array | null {
    const { messageId, sum, seq, data, traceId, now = Date.now() } = input;
    this.sweep(now);

    if (!Number.isInteger(sum) || sum <= 0 || !Number.isInteger(seq) || seq < 0 || seq >= sum) {
      throw new Error(`Invalid event fragment metadata (sum=${sum}, seq=${seq})`);
    }
    if (sum === 1 && seq === 0) {
      return data;
    }
    if (!messageId) {
      throw new Error(`Missing message_id for fragmented frame (sum=${sum}, seq=${seq})`);
    }

    let entry = this.cache.get(messageId);
    if (!entry) {
      entry = {
        parts: new Array<Uint8Array | undefined>(sum).fill(undefined),
        createdAt: now,
        traceId,
      };
      this.cache.set(messageId, entry);
    } else if (entry.parts.length !== sum) {
      throw new Error(
        `Inconsistent event fragment sum for message_id=${messageId} (expected=${entry.parts.length}, got=${sum})`,
      );
    }

    entry.parts[seq] = data;
    if (entry.parts.some((part) => part === undefined)) {
      return null;
    }

    this.cache.delete(messageId);
    let totalLength = 0;
    for (const part of entry.parts) {
      totalLength += (part as Uint8Array).byteLength;
    }
    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (const part of entry.parts) {
      const chunk = part as Uint8Array;
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  clear(): void {
    this.cache.clear();
  }
}

// ---------------------------------------------------------------------------
// Event dispatcher
// ---------------------------------------------------------------------------

export class FeishuEventDispatcher {
  readonly handles: Map<string, FeishuEventHandler> = new Map();
  readonly options?: FeishuEventDispatcherOptions;

  constructor(options?: FeishuEventDispatcherOptions) {
    this.options = options;
  }

  register(handlers: Record<string, FeishuEventHandler>): this {
    for (const [eventType, handler] of Object.entries(handlers)) {
      this.handles.set(eventType, handler);
    }
    return this;
  }

  async invoke(payload: unknown): Promise<unknown> {
    if (!isRecord(payload)) {
      return undefined;
    }
    const header = isRecord(payload.header) ? payload.header : null;
    const eventType =
      readNonEmptyString(header?.event_type) ??
      readNonEmptyString(payload.type) ??
      readNonEmptyString(payload.event_type);
    if (!eventType) {
      return undefined;
    }
    const handler = this.handles.get(eventType);
    if (!handler) {
      return undefined;
    }
    return await handler(payload);
  }
}

// ---------------------------------------------------------------------------
// WebSocket long-connection client
// ---------------------------------------------------------------------------

interface PullEndpointResult {
  ok: boolean;
  retryable: boolean;
  error?: string;
}

export class FeishuWsClient {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly domain: string;
  private readonly autoReconnect: boolean;
  private readonly pingTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketCtor: FeishuWsSocketCtor;
  private readonly logger?: FeishuWsLogger;
  private readonly onReady?: () => void;
  private readonly onError?: (err: Error) => void;
  private readonly onReconnecting?: () => void;
  private readonly onReconnected?: () => void;

  private readonly fragmentCache = new FeishuWsFragmentCache(FEISHU_FRAGMENT_EXPIRY_MS);

  private eventDispatcher: FeishuEventDispatcher | null = null;
  private socket: FeishuWsSocketLike | null = null;
  private socketCleanup: (() => void) | null = null;

  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private pingIntervalMs = FEISHU_DEFAULT_PING_INTERVAL_MS;
  private reconnectCount = FEISHU_DEFAULT_RECONNECT_COUNT;
  private reconnectIntervalMs = FEISHU_DEFAULT_RECONNECT_INTERVAL_MS;
  private reconnectNonceMs = FEISHU_DEFAULT_RECONNECT_NONCE_MS;

  private serviceId = 0;
  private connectUrl = "";
  private closed = true;
  private connecting = false;
  private connected = false;
  private terminalError = false;
  private hasEverConnected = false;
  private reconnectAttempts = 0;
  private lastPongAt: number | null = null;
  private reconnectGeneration = 0;

  constructor(options: FeishuWsClientOptions) {
    this.appId = options.appId;
    this.appSecret = options.appSecret;
    this.domain = (options.domain ?? DEFAULT_FEISHU_WS_DOMAIN).replace(/\/+$/, "");
    this.autoReconnect = options.autoReconnect ?? true;
    const rawPingTimeout =
      options.pingTimeoutSeconds ??
      options.wsConfig?.pingTimeout ??
      FEISHU_DEFAULT_PING_TIMEOUT_SECONDS;
    this.pingTimeoutMs = Math.max(100, rawPingTimeout * 1000);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.webSocketCtor =
      options.webSocketCtor ?? (globalThis.WebSocket as unknown as FeishuWsSocketCtor);
    this.logger = options.logger;
    this.onReady = options.onReady;
    this.onError = options.onError;
    this.onReconnecting = options.onReconnecting;
    this.onReconnected = options.onReconnected;
  }

  getConnectionStatus(): FeishuWsConnectionStatus {
    let state: FeishuWsConnectionState = "idle";
    if (this.terminalError) {
      state = "failed";
    } else if (this.connected) {
      state = "connected";
    } else if (this.connecting) {
      state = this.hasEverConnected ? "reconnecting" : "connecting";
    }
    return {
      state,
      connected: this.connected,
      connecting: this.connecting,
      reconnectAttempts: this.reconnectAttempts,
      lastPongAt: this.lastPongAt,
    };
  }

  async start(params: { eventDispatcher: FeishuEventDispatcher }): Promise<void> {
    this.eventDispatcher = params.eventDispatcher;
    this.closed = false;
    this.terminalError = false;
    this.reconnectAttempts = 0;
    this.connecting = true;
    const generation = ++this.reconnectGeneration;

    const pulled = await this.pullConnectConfig();
    if (this.closed || generation !== this.reconnectGeneration) {
      return;
    }
    if (!pulled.ok) {
      this.connecting = false;
      this.terminalError = true;
      const err = new Error(this.redact(pulled.error ?? "Failed to fetch Feishu WS endpoint"));
      this.safeInvoke("onError", this.onError, err);
      throw err;
    }

    const opened = await this.openSocket(this.connectUrl, generation);
    if (this.closed || generation !== this.reconnectGeneration) {
      return;
    }
    if (!opened) {
      this.connecting = false;
      this.terminalError = true;
      const err = new Error("Failed to open Feishu WebSocket connection");
      this.safeInvoke("onError", this.onError, err);
      throw err;
    }

    this.hasEverConnected = true;
    this.safeInvoke("onReady", this.onReady);
  }

  async close(opts?: { force?: boolean }): Promise<void> {
    this.closed = true;
    this.connecting = false;
    this.connected = false;
    this.reconnectGeneration += 1;

    this.clearPingTimer();
    this.clearLivenessTimer();
    this.clearReconnectTimer();
    this.fragmentCache.clear();

    const socket = this.detachSocket();
    if (!socket) {
      return;
    }
    try {
      if (opts?.force && typeof socket.terminate === "function") {
        socket.terminate();
      } else {
        socket.close(1000, "client closed");
      }
    } catch {
      // Best-effort shutdown.
    }
  }

  private redact(message: string): string {
    return redactSecret(message, this.appSecret);
  }

  private safeInvoke<A extends unknown[]>(
    label: string,
    fn: ((...args: A) => void) | undefined,
    ...args: A
  ): void {
    if (!fn) {
      return;
    }
    try {
      fn(...args);
    } catch (err) {
      this.logger?.error?.(
        `[feishu-ws] ${label} callback threw:`,
        this.redact(toError(err).message),
      );
    }
  }

  private applyClientConfig(config: FeishuWsClientConfig | undefined): void {
    if (!config) {
      return;
    }
    if (typeof config.PingInterval === "number" && config.PingInterval > 0) {
      this.pingIntervalMs = config.PingInterval * 1000;
    }
    if (typeof config.ReconnectCount === "number" && Number.isFinite(config.ReconnectCount)) {
      this.reconnectCount = config.ReconnectCount;
    }
    if (typeof config.ReconnectInterval === "number" && config.ReconnectInterval > 0) {
      this.reconnectIntervalMs = config.ReconnectInterval * 1000;
    }
    if (typeof config.ReconnectNonce === "number" && config.ReconnectNonce >= 0) {
      this.reconnectNonceMs = config.ReconnectNonce * 1000;
    }
  }

  private async pullConnectConfig(): Promise<PullEndpointResult> {
    const endpointUrl = `${this.domain}${FEISHU_WS_ENDPOINT_PATH}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), ENDPOINT_FETCH_TIMEOUT_MS);
    unrefTimer(timeout);

    try {
      const response = await this.fetchImpl(endpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          locale: "zh",
        },
        body: JSON.stringify({
          AppID: this.appId,
          AppSecret: this.appSecret,
        }),
        signal: controller.signal,
      });

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        return {
          ok: false,
          retryable: response.status >= 500 || response.status === 429,
          error: `pullConnectConfig invalid JSON response (HTTP ${response.status})`,
        };
      }

      if (!response.ok) {
        return {
          ok: false,
          retryable: response.status >= 500 || response.status === 429,
          error: `pullConnectConfig HTTP ${response.status}`,
        };
      }

      if (!isRecord(payload)) {
        return { ok: false, retryable: false, error: "pullConnectConfig returned non-object body" };
      }

      const code = typeof payload.code === "number" ? payload.code : -1;
      const msg = typeof payload.msg === "string" ? payload.msg : "";
      if (code !== 0) {
        // Code 1 is internal_error in Feishu WS gateway and is retryable.
        return {
          ok: false,
          retryable: code === 1,
          error: this.redact(`pullConnectConfig failed: code=${code}, msg=${msg}`),
        };
      }

      const data = isRecord(payload.data) ? payload.data : null;
      const connectUrl = readNonEmptyString(data?.URL);
      if (!connectUrl) {
        return { ok: false, retryable: false, error: "pullConnectConfig missing data.URL" };
      }

      let serviceId = 0;
      try {
        const parsedUrl = new URL(connectUrl);
        const rawServiceId = parsedUrl.searchParams.get("service_id");
        if (rawServiceId !== null) {
          const parsedServiceId = Number.parseInt(rawServiceId, 10);
          if (Number.isInteger(parsedServiceId)) {
            serviceId = parsedServiceId;
          }
        }
      } catch {
        return {
          ok: false,
          retryable: false,
          error: "pullConnectConfig returned invalid data.URL",
        };
      }

      this.connectUrl = connectUrl;
      this.serviceId = serviceId;
      if (isRecord(data?.ClientConfig)) {
        this.applyClientConfig(data.ClientConfig as FeishuWsClientConfig);
      }
      return { ok: true, retryable: true };
    } catch (err) {
      return {
        ok: false,
        retryable: true,
        error: this.redact(toError(err).message),
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  private openSocket(url: string, generation: number): Promise<boolean> {
    if (this.closed || generation !== this.reconnectGeneration) {
      return Promise.resolve(false);
    }

    // Detach any prior socket before opening a new one.
    const previous = this.detachSocket();
    if (previous) {
      try {
        previous.close(1000, "replaced");
      } catch {
        // Best effort.
      }
    }

    let socket: FeishuWsSocketLike;
    try {
      socket = new this.webSocketCtor(url);
      if ("binaryType" in socket) {
        socket.binaryType = "arraybuffer";
      }
    } catch (err) {
      this.logger?.error?.("[feishu-ws] WebSocket ctor failed:", this.redact(toError(err).message));
      return Promise.resolve(false);
    }

    this.socket = socket;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (ok: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(ok);
      };

      const onOpen = (): void => {
        if (this.closed || generation !== this.reconnectGeneration || this.socket !== socket) {
          settle(false);
          return;
        }
        this.connected = true;
        this.connecting = false;
        this.terminalError = false;
        this.reconnectAttempts = 0;
        this.startPingLoop();
        settle(true);
      };

      const onMessage = (event: FeishuWsMessageEventLike): void => {
        if (this.closed || generation !== this.reconnectGeneration || this.socket !== socket) {
          return;
        }
        this.clearLivenessTimer();
        void this.handleMessageEvent(event.data);
      };

      const onError = (): void => {
        if (this.socket !== socket) {
          return;
        }
        this.logger?.error?.("[feishu-ws] socket error");
        if (!settled) {
          settle(false);
        }
      };

      const onClose = (): void => {
        if (this.socket !== socket) {
          return;
        }
        this.handleDisconnect(generation);
        settle(false);
      };

      socket.addEventListener("open", onOpen);
      socket.addEventListener("message", onMessage);
      socket.addEventListener("error", onError);
      socket.addEventListener("close", onClose);

      this.socketCleanup = () => {
        socket.removeEventListener("open", onOpen);
        socket.removeEventListener("message", onMessage);
        socket.removeEventListener("error", onError);
        socket.removeEventListener("close", onClose);
      };
    });
  }

  private detachSocket(): FeishuWsSocketLike | null {
    const socket = this.socket;
    const cleanup = this.socketCleanup;
    this.socket = null;
    this.socketCleanup = null;
    if (cleanup) {
      cleanup();
    }
    return socket;
  }

  private handleDisconnect(generation: number): void {
    this.clearPingTimer();
    this.clearLivenessTimer();
    this.detachSocket();
    this.connected = false;

    if (this.closed || generation !== this.reconnectGeneration) {
      return;
    }
    if (!this.autoReconnect) {
      this.connecting = false;
      this.terminalError = true;
      this.safeInvoke(
        "onError",
        this.onError,
        new Error("Feishu WebSocket closed (autoReconnect disabled)"),
      );
      return;
    }
    this.scheduleReconnect();
  }

  private startPingLoop(): void {
    this.sendPingAndSchedule();
  }

  private sendPingAndSchedule(): void {
    this.clearPingTimer();
    if (this.closed || !this.connected || !this.socket) {
      return;
    }
    if (this.socket.readyState === WS_OPEN_STATE) {
      this.sendFrame({
        SeqID: 0n,
        LogID: 0n,
        service: this.serviceId,
        method: FEISHU_FRAME_METHOD_CONTROL,
        headers: [{ key: "type", value: "ping" }],
      });
      this.armLivenessTimer();
    }
    this.scheduleNextPing();
  }

  private scheduleNextPing(): void {
    this.clearPingTimer();
    if (this.closed || !this.connected || !this.socket) {
      return;
    }
    this.pingTimer = setTimeout(() => {
      this.sendPingAndSchedule();
    }, this.pingIntervalMs);
    unrefTimer(this.pingTimer);
  }

  private armLivenessTimer(): void {
    this.clearLivenessTimer();
    const generation = this.reconnectGeneration;
    const activeSocket = this.socket;
    this.livenessTimer = setTimeout(() => {
      if (this.closed || generation !== this.reconnectGeneration || this.socket !== activeSocket) {
        return;
      }
      this.logger?.warn?.(
        `[feishu-ws] ping timeout after ${this.pingTimeoutMs}ms; forcing reconnect`,
      );
      // Tear down the dead socket first and drive reconnect directly so sleep/wake
      // recovery does not depend on the OS delivering a close event.
      this.handleDisconnect(generation);
      if (activeSocket) {
        try {
          if (typeof activeSocket.terminate === "function") {
            activeSocket.terminate();
          } else {
            activeSocket.close(4000, "ping timeout");
          }
        } catch {
          // Best effort.
        }
      }
    }, this.pingTimeoutMs);
    unrefTimer(this.livenessTimer);
  }

  private clearPingTimer(): void {
    if (this.pingTimer !== null) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearLivenessTimer(): void {
    if (this.livenessTimer !== null) {
      clearTimeout(this.livenessTimer);
      this.livenessTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private computeReconnectDelayMs(attempt: number): number {
    const exp = Math.min(Math.max(attempt - 1, 0), MAX_BACKOFF_EXPONENT);
    const base = Math.min(this.reconnectIntervalMs, 1000 * 2 ** exp);
    const maxJitter = Math.min(this.reconnectNonceMs, Math.floor(base * 0.25));
    const jitter = maxJitter > 0 ? Math.floor(Math.random() * maxJitter) : 0;
    return base + jitter;
  }

  private scheduleReconnect(): void {
    if (this.closed || !this.autoReconnect || this.reconnectTimer !== null) {
      return;
    }
    if (this.reconnectCount >= 0 && this.reconnectAttempts >= this.reconnectCount) {
      this.connecting = false;
      this.terminalError = true;
      this.safeInvoke(
        "onError",
        this.onError,
        new Error(`Feishu WS reconnect attempts exhausted (${this.reconnectAttempts})`),
      );
      return;
    }

    const wasConnecting = this.connecting;
    this.reconnectAttempts += 1;
    this.connecting = true;
    if (!wasConnecting) {
      this.safeInvoke("onReconnecting", this.onReconnecting);
    }

    const generation = this.reconnectGeneration;
    const delayMs = this.computeReconnectDelayMs(this.reconnectAttempts);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.runReconnectAttempt(generation);
    }, delayMs);
    unrefTimer(this.reconnectTimer);
  }

  private async runReconnectAttempt(generation: number): Promise<void> {
    if (this.closed || generation !== this.reconnectGeneration) {
      return;
    }

    const pulled = await this.pullConnectConfig();
    if (this.closed || generation !== this.reconnectGeneration) {
      return;
    }
    if (!pulled.ok) {
      if (pulled.retryable) {
        this.scheduleReconnect();
        return;
      }
      this.connecting = false;
      this.terminalError = true;
      this.safeInvoke(
        "onError",
        this.onError,
        new Error(this.redact(pulled.error ?? "Fatal Feishu WS reconnect error")),
      );
      return;
    }

    const opened = await this.openSocket(this.connectUrl, generation);
    if (this.closed || generation !== this.reconnectGeneration) {
      return;
    }
    if (!opened) {
      this.scheduleReconnect();
      return;
    }

    this.hasEverConnected = true;
    this.safeInvoke("onReconnected", this.onReconnected);
  }

  private async handleMessageEvent(rawData: unknown): Promise<void> {
    try {
      const bytes = await toUint8Array(rawData);
      if (!bytes) {
        return;
      }
      const frame = decodeFeishuFrame(bytes);
      if (frame.method === FEISHU_FRAME_METHOD_CONTROL) {
        this.handleControlFrame(frame);
      } else if (frame.method === FEISHU_FRAME_METHOD_DATA) {
        await this.handleDataFrame(frame);
      }
    } catch (err) {
      this.logger?.error?.(
        "[feishu-ws] failed to handle inbound frame:",
        this.redact(toError(err).message),
      );
    }
  }

  private handleControlFrame(frame: FeishuWsFrame): void {
    const type = frame.headers.find((h) => h.key === "type")?.value;
    if (type !== "pong") {
      return;
    }
    this.lastPongAt = Date.now();
    if (!frame.payload || frame.payload.byteLength === 0) {
      return;
    }
    try {
      const prevPingIntervalMs = this.pingIntervalMs;
      const parsed = JSON.parse(textDecoder.decode(frame.payload)) as unknown;
      if (isRecord(parsed)) {
        this.applyClientConfig(parsed as FeishuWsClientConfig);
        if (this.pingIntervalMs !== prevPingIntervalMs && this.connected && !this.closed) {
          this.scheduleNextPing();
        }
      }
    } catch (err) {
      this.logger?.error?.(
        "[feishu-ws] invalid pong ClientConfig payload:",
        this.redact(toError(err).message),
      );
    }
  }

  private async handleDataFrame(frame: FeishuWsFrame): Promise<void> {
    const headerMap = new Map<string, string>();
    for (const h of frame.headers) {
      headerMap.set(h.key, h.value);
    }
    const type = headerMap.get("type");
    if (type !== "event" && type !== "card") {
      return;
    }

    const messageId = headerMap.get("message_id") ?? "";
    const traceId = headerMap.get("trace_id");
    const rawSum = headerMap.get("sum");
    const rawSeq = headerMap.get("seq");
    const sum = rawSum !== undefined ? Number(rawSum) : 1;
    const seq = rawSeq !== undefined ? Number(rawSeq) : 0;

    let merged: Uint8Array | null;
    try {
      merged = this.fragmentCache.merge({
        messageId,
        sum,
        seq,
        traceId,
        data: frame.payload ?? new Uint8Array(0),
      });
    } catch (err) {
      this.logger?.error?.(
        `[feishu-ws] failed to merge fragments (message_id=${messageId}):`,
        this.redact(toError(err).message),
      );
      return;
    }
    if (!merged) {
      return;
    }

    const parsed = JSON.parse(textDecoder.decode(merged)) as unknown;
    const startTime = Date.now();
    const ackPayload: { code: number; headers: Record<string, string>; data?: string } = {
      code: 200,
      headers: {},
    };

    try {
      const result = await this.eventDispatcher?.invoke(parsed);
      if (result !== undefined && result !== null) {
        ackPayload.data = Buffer.from(JSON.stringify(result), "utf8").toString("base64");
      }
    } catch (err) {
      ackPayload.code = 500;
      this.logger?.error?.(
        `[feishu-ws] event dispatch failed (type=${type}, message_id=${messageId}):`,
        this.redact(toError(err).message),
      );
    }

    const bizRt = Math.max(0, Date.now() - startTime);
    const ackHeaders = frame.headers.filter((h) => h.key !== "biz_rt");
    ackHeaders.push({ key: "biz_rt", value: String(bizRt) });

    this.sendFrame({
      SeqID: frame.SeqID,
      LogID: frame.LogID,
      service: frame.service,
      method: frame.method,
      headers: ackHeaders,
      ...(frame.payloadEncoding !== undefined ? { payloadEncoding: frame.payloadEncoding } : {}),
      ...(frame.payloadType !== undefined ? { payloadType: frame.payloadType } : {}),
      payload: textEncoder.encode(JSON.stringify(ackPayload)),
    });
  }

  private sendFrame(frame: FeishuWsFrame): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WS_OPEN_STATE) {
      return;
    }
    try {
      socket.send(encodeFeishuFrame(frame));
    } catch (err) {
      this.logger?.error?.("[feishu-ws] send failed:", this.redact(toError(err).message));
    }
  }
}

async function toUint8Array(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  return null;
}
