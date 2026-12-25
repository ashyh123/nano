import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeFeishuFrame,
  encodeFeishuFrame,
  FEISHU_FRAGMENT_EXPIRY_MS,
  FEISHU_FRAME_METHOD_CONTROL,
  FEISHU_FRAME_METHOD_DATA,
  FeishuEventDispatcher,
  FeishuWsClient,
  FeishuWsFragmentCache,
  type FeishuWsFrame,
  type FeishuWsMessageEventLike,
  type FeishuWsSocketLike,
} from "./feishu-ws.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

class MockWebSocket implements FeishuWsSocketLike {
  static instances: MockWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  binaryType = "blob";
  sentFrames: Uint8Array[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  terminated = false;

  private readonly listeners = new Map<string, Set<(event: FeishuWsMessageEventLike) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: FeishuWsMessageEventLike) => void,
  ): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: FeishuWsMessageEventLike) => void,
  ): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: Uint8Array | ArrayBuffer): void {
    const bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0));
    this.sentFrames.push(bytes);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = MockWebSocket.CLOSED;
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = MockWebSocket.CLOSED;
  }

  emitOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.emit("open", { data: undefined });
  }

  emitBinaryFrame(frame: FeishuWsFrame): void {
    const bytes = encodeFeishuFrame(frame);
    this.emit("message", {
      data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    });
  }

  emitClose(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.emit("close", { data: undefined });
  }

  emitError(): void {
    this.emit("error", { data: undefined });
  }

  private emit(type: string, event: FeishuWsMessageEventLike): void {
    const set = this.listeners.get(type);
    if (!set) {
      return;
    }
    for (const listener of [...set]) {
      listener(event);
    }
  }
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function flushAsync(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeEndpointResponse(serviceId = 42, pingInterval = 120): Response {
  return new Response(
    JSON.stringify({
      code: 0,
      msg: "ok",
      data: {
        URL: `wss://msg-frontier.feishu.cn/ws/v2?device_id=dev-1&service_id=${serviceId}&ticket=secret-ticket`,
        ClientConfig: {
          PingInterval: pingInterval,
          ReconnectCount: -1,
          ReconnectInterval: 10,
          ReconnectNonce: 2,
        },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("feishu-ws protobuf codec (pbbp2.Frame)", () => {
  it("round-trips 64-bit SeqID/LogID, negative int32, headers, UTF-8, and binary payload", () => {
    const binaryPayload = Uint8Array.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x42]);
    const frame: FeishuWsFrame = {
      SeqID: 0xffff_ffff_ffff_ffffn,
      LogID: 9_007_199_254_740_999n,
      service: -12345,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "trace_id", value: "tr-你好-🚀" },
        { key: "message_id", value: "msg-1" },
      ],
      payloadEncoding: "utf8",
      payloadType: "json",
      payload: binaryPayload,
    };

    const encoded = encodeFeishuFrame(frame);
    const decoded = decodeFeishuFrame(encoded);

    expect(decoded.SeqID).toBe(frame.SeqID);
    expect(decoded.LogID).toBe(frame.LogID);
    expect(decoded.service).toBe(frame.service);
    expect(decoded.method).toBe(frame.method);
    expect(decoded.headers).toEqual(frame.headers);
    expect(decoded.payloadEncoding).toBe("utf8");
    expect(decoded.payloadType).toBe("json");
    expect(decoded.payload).toEqual(binaryPayload);
  });

  it("skips unknown fields for wire types 0, 1, 2 (including LogIDNew), and 5", () => {
    const base = encodeFeishuFrame({
      SeqID: 7n,
      LogID: 9n,
      service: 33,
      method: FEISHU_FRAME_METHOD_CONTROL,
      headers: [{ key: "type", value: "ping" }],
    });

    // field 9 (LogIDNew), wire type 2 -> tag 74, length 3, "abc"
    const unknownVarLen = Uint8Array.from([74, 3, 97, 98, 99]);
    // field 10, wire type 0 -> tag 80, value 150 (0x96 0x01)
    const unknownVarint = Uint8Array.from([80, 0x96, 0x01]);
    // field 11, wire type 1 (fixed64) -> tag 89, 8 bytes
    const unknownFixed64 = Uint8Array.from([89, 1, 2, 3, 4, 5, 6, 7, 8]);
    // field 12, wire type 5 (fixed32) -> tag 101, 4 bytes
    const unknownFixed32 = Uint8Array.from([101, 9, 10, 11, 12]);

    const combined = concatBytes(
      base,
      unknownVarLen,
      unknownVarint,
      unknownFixed64,
      unknownFixed32,
      // trailing known field 6 payloadEncoding = "pb"
      Uint8Array.from([50, 2, 112, 98]),
    );

    const decoded = decodeFeishuFrame(combined);
    expect(decoded.SeqID).toBe(7n);
    expect(decoded.LogID).toBe(9n);
    expect(decoded.service).toBe(33);
    expect(decoded.method).toBe(FEISHU_FRAME_METHOD_CONTROL);
    expect(decoded.headers).toEqual([{ key: "type", value: "ping" }]);
    expect(decoded.payloadEncoding).toBe("pb");
  });

  it("rejects malformed or truncated buffers", () => {
    // Truncated varint (MSB set with no terminating byte)
    expect(() => decodeFeishuFrame(Uint8Array.from([8, 0x80]))).toThrow(
      /Truncated protobuf varint/,
    );
    // Truncated length-delimited payload (field 8, length 10, only 2 bytes present)
    expect(() => decodeFeishuFrame(Uint8Array.from([66, 10, 1, 2]))).toThrow(
      /Truncated protobuf length-delimited field/,
    );
    // Unsupported wire type 3 (deprecated start-group)
    expect(() => decodeFeishuFrame(Uint8Array.from([(15 << 3) | 3]))).toThrow(
      /Unsupported protobuf wire type/,
    );
    // Wrong wire type for known field 1 (expected 0, got 2)
    expect(() => decodeFeishuFrame(Uint8Array.from([(1 << 3) | 2, 1, 0]))).toThrow(
      /Invalid protobuf wire type for field 1/,
    );
  });
});

describe("FeishuWsFragmentCache", () => {
  it("reassembles out-of-order fragments and clears cache entry on completion", () => {
    const cache = new FeishuWsFragmentCache(FEISHU_FRAGMENT_EXPIRY_MS);
    const part0 = encoder.encode('{"hello":');
    const part1 = encoder.encode('"world"}');

    expect(cache.merge({ messageId: "m1", sum: 2, seq: 1, data: part1, now: 1000 })).toBeNull();
    expect(cache.size).toBe(1);

    const merged = cache.merge({ messageId: "m1", sum: 2, seq: 0, data: part0, now: 1010 });
    expect(merged).not.toBeNull();
    expect(decoder.decode(merged as Uint8Array)).toBe('{"hello":"world"}');
    expect(cache.size).toBe(0);
  });

  it("expires stale fragments after 60s", () => {
    const cache = new FeishuWsFragmentCache(FEISHU_FRAGMENT_EXPIRY_MS);
    cache.merge({
      messageId: "stale-1",
      sum: 2,
      seq: 0,
      data: encoder.encode("part0"),
      now: 1000,
    });
    expect(cache.size).toBe(1);

    expect(cache.sweep(1000 + FEISHU_FRAGMENT_EXPIRY_MS - 1)).toBe(0);
    expect(cache.size).toBe(1);

    expect(cache.sweep(1000 + FEISHU_FRAGMENT_EXPIRY_MS)).toBe(1);
    expect(cache.size).toBe(0);
  });

  it("rejects inconsistent sum or out-of-range seq", () => {
    const cache = new FeishuWsFragmentCache(FEISHU_FRAGMENT_EXPIRY_MS);
    expect(() =>
      cache.merge({ messageId: "bad", sum: 2, seq: 2, data: encoder.encode("x") }),
    ).toThrow(/Invalid event fragment metadata/);

    cache.merge({ messageId: "mismatch", sum: 2, seq: 0, data: encoder.encode("a") });
    expect(() =>
      cache.merge({ messageId: "mismatch", sum: 3, seq: 1, data: encoder.encode("b") }),
    ).toThrow(/Inconsistent event fragment sum/);
  });
});

describe("FeishuWsClient lifecycle", () => {
  afterEach(() => {
    MockWebSocket.instances = [];
    vi.useRealTimers();
  });

  it("fetches endpoint without logging AppSecret, sends ping, updates ClientConfig on pong, handles pingTimeout reconnect, dispatches event/card with ACK, and closes cleanly", async () => {
    vi.useFakeTimers();

    const secret = "super-secret-value-never-log";
    const logs: string[] = [];
    const logger = {
      debug: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
      info: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
      warn: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
      error: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
    };

    const fetchCalls: Array<{ url: string; body: string }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      fetchCalls.push({ url: String(input), body: String(init?.body ?? "") });
      return makeEndpointResponse(42, 60);
    };

    const onReady = vi.fn();
    const onReconnecting = vi.fn();
    const onReconnected = vi.fn();
    const onError = vi.fn();

    const receivedEvents: unknown[] = [];
    const dispatcher = new FeishuEventDispatcher().register({
      "im.message.receive_v1": async (data) => {
        receivedEvents.push(data);
        return { ok: true };
      },
      "card.action.trigger": async (data) => {
        receivedEvents.push(data);
        return { toast: { type: "success", content: "ok" } };
      },
    });

    const client = new FeishuWsClient({
      appId: "cli_test_app",
      appSecret: secret,
      domain: "https://feishu.example.test",
      pingTimeoutSeconds: 5,
      fetchImpl: fetchMock,
      webSocketCtor: MockWebSocket,
      logger,
      onReady,
      onReconnecting,
      onReconnected,
      onError,
    });

    const startPromise = client.start({ eventDispatcher: dispatcher });
    await vi.waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    const ws1 = MockWebSocket.instances[0] as MockWebSocket;
    expect(ws1.binaryType).toBe("arraybuffer");
    ws1.emitOpen();
    await startPromise;

    expect(fetchCalls[0]?.url).toBe("https://feishu.example.test/callback/ws/endpoint");
    expect(JSON.parse(fetchCalls[0]?.body ?? "{}")).toEqual({
      AppID: "cli_test_app",
      AppSecret: secret,
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(client.getConnectionStatus()).toMatchObject({
      state: "connected",
      connected: true,
      connecting: false,
      reconnectAttempts: 0,
      lastPongAt: null,
    });

    // Initial ping control frame
    expect(ws1.sentFrames).toHaveLength(1);
    const pingFrame = decodeFeishuFrame(ws1.sentFrames[0] as Uint8Array);
    expect(pingFrame.method).toBe(FEISHU_FRAME_METHOD_CONTROL);
    expect(pingFrame.service).toBe(42);
    expect(pingFrame.headers).toEqual([{ key: "type", value: "ping" }]);

    // Pong with ClientConfig updates lastPongAt and PingInterval (10s)
    ws1.emitBinaryFrame({
      SeqID: 0n,
      LogID: 0n,
      service: 42,
      method: FEISHU_FRAME_METHOD_CONTROL,
      headers: [{ key: "type", value: "pong" }],
      payload: encoder.encode(
        JSON.stringify({
          PingInterval: 10,
          ReconnectCount: -1,
          ReconnectInterval: 5,
          ReconnectNonce: 0,
        }),
      ),
    });
    await flushAsync();
    expect(client.getConnectionStatus().lastPongAt).not.toBeNull();

    // Fragmented event data frame (out of order: seq=1 then seq=0)
    const eventJson = JSON.stringify({
      header: { event_id: "ev-1", event_type: "im.message.receive_v1" },
      event: { message: { message_id: "om_1" } },
    });
    const eventBytes = encoder.encode(eventJson);
    const splitAt = Math.floor(eventBytes.byteLength / 2);

    ws1.emitBinaryFrame({
      SeqID: 101n,
      LogID: 202n,
      service: 42,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: "msg-frag-1" },
        { key: "sum", value: "2" },
        { key: "seq", value: "1" },
      ],
      payload: eventBytes.subarray(splitAt),
    });
    await flushAsync();
    expect(receivedEvents).toHaveLength(0);
    expect(ws1.sentFrames).toHaveLength(1);

    ws1.emitBinaryFrame({
      SeqID: 101n,
      LogID: 202n,
      service: 42,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: "msg-frag-1" },
        { key: "sum", value: "2" },
        { key: "seq", value: "0" },
      ],
      payload: eventBytes.subarray(0, splitAt),
    });
    await flushAsync();

    expect(receivedEvents).toHaveLength(1);
    expect(ws1.sentFrames).toHaveLength(2);
    const eventAckFrame = decodeFeishuFrame(ws1.sentFrames[1] as Uint8Array);
    expect(eventAckFrame.SeqID).toBe(101n);
    expect(eventAckFrame.LogID).toBe(202n);
    expect(eventAckFrame.headers.some((h) => h.key === "biz_rt")).toBe(true);
    const eventAckBody = JSON.parse(decoder.decode(eventAckFrame.payload)) as {
      code: number;
      headers: Record<string, string>;
      data?: string;
    };
    expect(eventAckBody.code).toBe(200);
    expect(eventAckBody.headers).toEqual({});
    expect(JSON.parse(Buffer.from(eventAckBody.data ?? "", "base64").toString("utf8"))).toEqual({
      ok: true,
    });

    // Card callback frame (`type="card"`)
    ws1.emitBinaryFrame({
      SeqID: 102n,
      LogID: 203n,
      service: 42,
      method: FEISHU_FRAME_METHOD_DATA,
      headers: [
        { key: "type", value: "card" },
        { key: "message_id", value: "card-1" },
        { key: "sum", value: "1" },
        { key: "seq", value: "0" },
      ],
      payload: encoder.encode(
        JSON.stringify({
          header: { event_id: "card-ev-1", event_type: "card.action.trigger" },
          event: { action: { value: { cmd: "approve" } } },
        }),
      ),
    });
    await flushAsync();

    expect(receivedEvents).toHaveLength(2);
    expect(ws1.sentFrames).toHaveLength(3);
    const cardAckFrame = decodeFeishuFrame(ws1.sentFrames[2] as Uint8Array);
    expect(cardAckFrame.headers.some((h) => h.key === "biz_rt")).toBe(true);
    const cardAckBody = JSON.parse(decoder.decode(cardAckFrame.payload)) as {
      code: number;
      data?: string;
    };
    expect(cardAckBody.code).toBe(200);
    expect(JSON.parse(Buffer.from(cardAckBody.data ?? "", "base64").toString("utf8"))).toEqual({
      toast: { type: "success", content: "ok" },
    });

    // Wait 10s (updated PingInterval from pong) -> second ping is sent and liveness timer arms (5s)
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws1.sentFrames).toHaveLength(4);

    // No pong for 5s -> ping timeout forces reconnect
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ws1.terminated).toBe(true);
    expect(onReconnecting).toHaveBeenCalledTimes(1);
    expect(client.getConnectionStatus().connected).toBe(false);

    // Advance past exponential backoff (1000ms) -> new endpoint fetch & socket open
    await vi.advanceTimersByTimeAsync(1_500);
    await flushAsync();
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1] as MockWebSocket;
    ws2.emitOpen();
    await flushAsync();

    expect(onReconnected).toHaveBeenCalledTimes(1);
    expect(client.getConnectionStatus().connected).toBe(true);
    expect(onError).not.toHaveBeenCalled();

    // Clean close stops timers and prevents reconnect
    await client.close();
    expect(client.getConnectionStatus()).toMatchObject({
      state: "idle",
      connected: false,
      connecting: false,
    });
    expect(ws2.closeCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(MockWebSocket.instances).toHaveLength(2);

    // Verify AppSecret never appeared in logs
    expect(logs.join("\n")).not.toContain(secret);
  });

  it("redacts AppSecret when endpoint returns an error containing it", async () => {
    const secret = "leaked-secret-token-xyz";
    const onError = vi.fn();
    const client = new FeishuWsClient({
      appId: "cli_bad",
      appSecret: secret,
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: 1001, msg: `invalid secret ${secret}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      webSocketCtor: MockWebSocket,
      onError,
    });

    await expect(client.start({ eventDispatcher: new FeishuEventDispatcher() })).rejects.toThrow(
      /invalid secret \[REDACTED\]/,
    );
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error | undefined)?.message).not.toContain(secret);
  });
});

describe("zero @larksuiteoapi/node-sdk residue", () => {
  it("contains no larksuiteoapi references in packages/channels/src", () => {
    const matches: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith(".ts") && entry.name !== "feishu-ws.test.ts") {
          const content = fs.readFileSync(full, "utf8");
          if (content.includes("larksuiteoapi")) {
            matches.push(path.relative(__dirname, full));
          }
        }
      }
    };
    walk(__dirname);
    expect(matches).toEqual([]);
  });
});
