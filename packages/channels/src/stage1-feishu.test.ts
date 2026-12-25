import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExitEvent, LayeredCard, ProgressEvent, StateEvent } from "@pa/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelInboundMessage } from "./adapter.js";
import { FeishuAdapter, formatFeishuInteractiveCard } from "./feishu-adapter.js";
import type { FeishuEventDispatcher } from "./feishu-ws.js";
import { TaskProgressTracker } from "./progress-tracker.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeCard(overrides: Partial<LayeredCard> = {}): LayeredCard {
  return {
    id: "card-s1",
    kind: "task",
    title: "Stage 1 Card",
    body: "Main concise body",
    provenance: [],
    createdAt: "2026-12-25T02:00:00.000Z",
    ...overrides,
  };
}

describe("Stage 1 Feishu CardKit 2.0 + Voice + Merge-Forward", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("emits Card JSON 2.0 with collapsible_panel, callback behaviors, muted telemetry, and streaming_mode", () => {
    const card = formatFeishuInteractiveCard(
      makeCard({
        taskId: "t-s1",
        status: "running",
        body: "## 概览\n| Key | Val |\n| --- | --- |\n| status | ok |",
        collapsibleSections: [
          { title: "执行细节", body: "### 步骤\n- step 1", expanded: true },
          { title: "历史日志", body: "log output", expanded: false },
        ],
        actions: [
          { id: "act-1", label: "批准", command: "/approve t-s1" },
          { id: "act-2", label: "拒绝", command: "/deny t-s1" },
        ],
        telemetry: {
          durationMs: 12_000,
          model: "gemini-2.5-flash",
          toolCalls: 3,
        },
      }),
      { streamingMode: true },
    );

    expect(card.schema).toBe("2.0");
    expect(card.config).toEqual({ wide_screen_mode: true, streaming_mode: true });
    expect(card.header).toEqual({
      template: "purple",
      title: { tag: "plain_text", content: "Stage 1 Card (running)" },
    });

    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
    expect(elements[0]).toEqual({
      tag: "markdown",
      element_id: "body_md",
      content: "**概览**\n- **Key**: status · **Val**: ok",
    });
    expect(elements[1]).toEqual({
      tag: "collapsible_panel",
      expanded: true,
      header: { title: { tag: "plain_text", content: "执行细节" } },
      elements: [{ tag: "markdown", content: "**步骤**\n- step 1" }],
    });
    expect(elements[2]).toEqual({
      tag: "collapsible_panel",
      expanded: false,
      header: { title: { tag: "plain_text", content: "历史日志" } },
      elements: [{ tag: "markdown", content: "log output" }],
    });
    expect(elements[3]).toMatchObject({
      tag: "column_set",
      columns: [
        {
          tag: "column",
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "批准" },
              behaviors: [{ type: "callback", value: { id: "act-1", command: "/approve t-s1" } }],
            },
          ],
        },
        {
          tag: "column",
          elements: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "拒绝" },
              behaviors: [{ type: "callback", value: { id: "act-2", command: "/deny t-s1" } }],
            },
          ],
        },
      ],
    });
    expect(elements[4]).toMatchObject({
      tag: "markdown",
      text_size: "notation",
    });
    expect(String(elements[4]?.content)).toContain("12s · gemini-2.5-flash · tools 3 · #s1");
  });

  it("handles both V1 and V2 card action callbacks including CardKit behaviors payload", async () => {
    const adapter = new FeishuAdapter({
      config: {
        appId: "cli_cb_test",
        appSecret: "cb-secret",
        verificationToken: "cb-vtoken",
      },
      fetchImpl: async () => jsonResponse({ code: 0 }),
    });

    const received: ChannelInboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });

    await adapter.handleWebhookEvent({
      token: "cb-vtoken",
      open_id: "ou_v1",
      open_chat_id: "oc_cb",
      open_message_id: "om_v1",
      action: { tag: "button", value: { id: "v1", command: "/approve task-v1" } },
    });

    await adapter.handleWebhookEvent({
      header: {
        event_id: "evt-v2-behaviors",
        event_type: "card.action.trigger",
        token: "cb-vtoken",
      },
      event: {
        operator: { open_id: "ou_v2" },
        context: { open_chat_id: "oc_cb", open_message_id: "om_v2" },
        action: {
          tag: "button",
          behaviors: [{ type: "callback", value: { id: "v2", command: "/deny task-v2" } }],
        },
      },
    });

    expect(received.map((m) => m.text)).toEqual(["/approve task-v1", "/deny task-v2"]);
  });

  it("keeps ProgressTracker collapsible timeline expanded while running and collapsed on terminal states", async () => {
    const sent: LayeredCard[] = [];
    const updated: Array<{ messageId: string; card: LayeredCard }> = [];
    let seq = 0;

    const tracker = new TaskProgressTracker({
      throttleMs: 5000,
      sendCard: async (card) => {
        sent.push(card);
        seq += 1;
        return `om_tl_${seq}`;
      },
      updateCard: async (messageId, card) => {
        updated.push({ messageId, card });
      },
    });

    const stateBase: StateEvent = {
      type: "state",
      taskId: "tl-1",
      workerKind: "pi",
      phase: "running",
      summary: "运行检查",
      timestamp: "2026-12-25T02:00:00.000Z",
    };
    const progressBase: ProgressEvent = {
      type: "progress",
      taskId: "tl-1",
      workerKind: "pi",
      kind: "tool",
      text: "pnpm test",
      timestamp: "2026-12-25T02:00:01.000Z",
    };
    const exitDone: ExitEvent = {
      type: "exit",
      taskId: "tl-1",
      workerKind: "pi",
      exitCode: 0,
      durationMs: 2500,
      timestamp: "2026-12-25T02:00:02.500Z",
    };

    tracker.onState(stateBase, "运行检查");
    tracker.onProgress(progressBase);
    await Promise.resolve();
    await Promise.resolve();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toContain("**任务**\n运行检查");
    expect(sent[0]?.body).not.toContain("pnpm test");
    expect(sent[0]?.collapsibleSections).toHaveLength(1);
    expect(sent[0]?.collapsibleSections?.[0]?.expanded).toBe(true);
    expect(sent[0]?.collapsibleSections?.[0]?.body).toContain("pnpm test");

    tracker.onExit(exitDone, "通过");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(updated).toHaveLength(1);
    expect(updated[0]?.card.collapsibleSections?.[0]?.expanded).toBe(false);
    expect(updated[0]?.card.collapsibleSections?.[0]?.body).toContain("pnpm test");
    expect(updated[0]?.card.body).toContain("**结果**\n通过");

    tracker.close();
  });

  it("uses CardKit element PUT when card_id is available and falls back to PATCH on error", async () => {
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    let shouldFailCardKit = false;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "ck-token", expire: 3600 });
      }
      const method = init?.method ?? "GET";
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ method, url, body });
      if (method === "PUT" && url.includes("/open-apis/cardkit/v1/cards/")) {
        if (shouldFailCardKit) {
          return jsonResponse({ code: 99991672, msg: "no cardkit permission" }, 403);
        }
        return jsonResponse({ code: 0 });
      }
      return jsonResponse({ code: 0, data: { message_id: "om_ck_1" } });
    };

    const adapter = new FeishuAdapter({
      config: { appId: "cli_ck", appSecret: "ck-secret" },
      apiBaseUrl: "https://feishu.test.local",
      fetchImpl: fetchMock,
    });

    adapter.registerCardKitId("om_ck_1", "card_abc");
    await adapter.updateCard("om_ck_1", makeCard({ body: "first update" }));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.url).toBe(
      "https://feishu.test.local/open-apis/cardkit/v1/cards/card_abc/elements/body_md/content",
    );
    expect(calls[0]?.body).toEqual({ content: "first update", sequence: 1 });

    shouldFailCardKit = true;
    await adapter.updateCard("om_ck_1", makeCard({ body: "fallback update" }));
    expect(calls).toHaveLength(3);
    expect(calls[1]?.method).toBe("PUT");
    expect(calls[1]?.body).toEqual({ content: "fallback update", sequence: 2 });
    expect(calls[2]?.method).toBe("PATCH");
    expect(calls[2]?.url).toBe("https://feishu.test.local/open-apis/im/v1/messages/om_ck_1");
    const patched = JSON.parse(String(calls[2]?.body.content)) as Record<string, unknown>;
    expect(patched.schema).toBe("2.0");
  });

  it("downloads audio, supports injected transcriber, Gemini x-goog-api-key header, and friendly fallback", async () => {
    const mediaDir = makeTempDir("pa-feishu-audio-");
    const audioBytes = Buffer.from("fake-opus-audio-bytes");

    // 1. Injected custom transcriber
    let capturedDispatcher: FeishuEventDispatcher | null = null;
    const customReceived: ChannelInboundMessage[] = [];
    const customAdapter = new FeishuAdapter({
      config: { appId: "cli_aud_1", appSecret: "sec-aud-1" },
      apiBaseUrl: "https://feishu.test.local",
      mediaDir,
      audioTranscriber: async (input) => {
        expect(input.bytes.equals(audioBytes)).toBe(true);
        expect(input.fileKey).toBe("aud_key_1");
        return "帮我查一下明天的日程";
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResponse({ code: 0, tenant_access_token: "aud-tok", expire: 3600 });
        }
        if (url.includes("/resources/aud_key_1?type=file")) {
          return new Response(audioBytes, {
            status: 200,
            headers: { "content-type": "audio/opus" },
          });
        }
        return jsonResponse({ code: 0 });
      },
      wsClientFactory: () => ({
        start: async ({ eventDispatcher }) => {
          capturedDispatcher = eventDispatcher;
        },
        close: () => {},
      }),
    });
    customAdapter.onMessage((msg) => {
      customReceived.push(msg);
    });
    await customAdapter.start();
    const receiveCustom = (capturedDispatcher as unknown as FeishuEventDispatcher).handles.get(
      "im.message.receive_v1",
    );
    await receiveCustom?.({
      event_id: "evt-aud-1",
      sender: { sender_id: { open_id: "ou_aud" } },
      message: {
        message_id: "om_aud_1",
        chat_id: "oc_aud",
        message_type: "audio",
        content: JSON.stringify({ file_key: "aud_key_1", duration: 3000 }),
      },
    });
    expect(customReceived).toHaveLength(1);
    expect(customReceived[0]?.text).toBe("[语音转写] 帮我查一下明天的日程");
    await customAdapter.stop();

    // 2. Gemini fallback uses x-goog-api-key header ONLY (never URL query param)
    let geminiUrl = "";
    let geminiApiKeyHeader = "";
    let geminiBody: Record<string, unknown> | null = null;
    const geminiReceived: ChannelInboundMessage[] = [];
    const geminiAdapter = new FeishuAdapter({
      config: { appId: "cli_aud_2", appSecret: "sec-aud-2" },
      apiBaseUrl: "https://feishu.test.local",
      geminiApiBaseUrl: "https://gemini.test.local",
      geminiApiKey: "fake-gemini-header-only-key",
      localWhisperCommand: null,
      mediaDir,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResponse({ code: 0, tenant_access_token: "aud-tok-2", expire: 3600 });
        }
        if (url.includes("/resources/aud_key_2?type=file")) {
          return new Response(audioBytes, {
            status: 200,
            headers: { "content-type": "audio/ogg" },
          });
        }
        if (url.startsWith("https://gemini.test.local/")) {
          geminiUrl = url;
          geminiApiKeyHeader = new Headers(init?.headers).get("x-goog-api-key") ?? "";
          geminiBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return jsonResponse({
            candidates: [
              {
                content: {
                  parts: [{ text: "Gemini transcribed hello" }],
                },
              },
            ],
          });
        }
        return jsonResponse({ code: 0 });
      },
    });
    geminiAdapter.onMessage((msg) => {
      geminiReceived.push(msg);
    });
    await geminiAdapter.handleWebhookEvent({
      header: { event_id: "evt-aud-2", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_aud2" } },
        message: {
          message_id: "om_aud_2",
          chat_id: "oc_aud2",
          message_type: "audio",
          content: JSON.stringify({ file_key: "aud_key_2" }),
        },
      },
    });
    expect(geminiUrl).toBe(
      "https://gemini.test.local/v1beta/models/gemini-2.5-flash:generateContent",
    );
    expect(geminiUrl).not.toContain("key=");
    expect(geminiApiKeyHeader).toBe("fake-gemini-header-only-key");
    expect(JSON.stringify(geminiBody)).toContain(audioBytes.toString("base64"));
    expect(geminiReceived).toHaveLength(1);
    expect(geminiReceived[0]?.text).toBe("[语音转写] Gemini transcribed hello");

    // 3. No transcriber available -> friendly fallback notice, no crash
    const notices: string[] = [];
    const fallbackReceived: ChannelInboundMessage[] = [];
    const noTranscriberAdapter = new FeishuAdapter({
      config: { appId: "cli_aud_3", appSecret: "sec-aud-3" },
      apiBaseUrl: "https://feishu.test.local",
      localWhisperCommand: null,
      geminiApiKey: null,
      mediaDir,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResponse({ code: 0, tenant_access_token: "aud-tok-3", expire: 3600 });
        }
        if (url.includes("/resources/aud_key_3?type=file")) {
          return new Response(audioBytes, {
            status: 200,
            headers: { "content-type": "audio/ogg" },
          });
        }
        if (url.includes("/open-apis/im/v1/messages?receive_id_type=")) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { content: string };
          const text = (JSON.parse(payload.content) as { text: string }).text;
          notices.push(text);
          return jsonResponse({ code: 0, data: { message_id: "om_notice_1" } });
        }
        return jsonResponse({ code: 0 });
      },
    });
    noTranscriberAdapter.onMessage((msg) => {
      fallbackReceived.push(msg);
    });
    await noTranscriberAdapter.handleWebhookEvent({
      header: { event_id: "evt-aud-3", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_aud3" } },
        message: {
          message_id: "om_aud_3",
          chat_id: "oc_aud3",
          message_type: "audio",
          content: JSON.stringify({ file_key: "aud_key_3" }),
        },
      },
    });
    expect(fallbackReceived).toHaveLength(0);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("已收到语音消息");
  });

  it("fetches merge_forward child messages, formats cleanly, and enforces 30-message and 8KB UTF-8 caps", async () => {
    const received: ChannelInboundMessage[] = [];
    let currentItems: Array<Record<string, unknown>> = [];

    const adapter = new FeishuAdapter({
      config: { appId: "cli_mf", appSecret: "sec-mf" },
      apiBaseUrl: "https://feishu.test.local",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResponse({ code: 0, tenant_access_token: "mf-tok", expire: 3600 });
        }
        if (url.includes("/open-apis/im/v1/messages/om_mf_")) {
          return jsonResponse({ code: 0, data: { items: currentItems } });
        }
        return jsonResponse({ code: 0 });
      },
    });
    adapter.onMessage((msg) => {
      received.push(msg);
    });

    // 1. 35 child messages -> capped to 30
    currentItems = [
      { message_id: "om_mf_1", msg_type: "merge_forward", body: { content: "{}" } },
      ...Array.from({ length: 35 }, (_, idx) => ({
        message_id: `om_child_${idx + 1}`,
        msg_type: "text",
        create_time: String(1_700_000_000_000 + idx * 1000),
        sender: { id: `ou_sender_${idx + 1}`, name: idx === 0 ? "Alice" : undefined },
        body: { content: JSON.stringify({ text: `message-${idx + 1}` }) },
      })),
    ];
    await adapter.handleWebhookEvent({
      header: { event_id: "evt-mf-1", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_fwd" } },
        message: {
          message_id: "om_mf_1",
          chat_id: "oc_mf",
          message_type: "merge_forward",
          content: "{}",
        },
      },
    });

    expect(received).toHaveLength(1);
    const text1 = received[0]?.text ?? "";
    expect(text1.startsWith("[合并转发记录]\n")).toBe(true);
    expect(text1).toContain("Alice: message-1");
    expect(text1).toContain("message-30");
    expect(text1).not.toContain("message-31");
    expect(text1).toContain("仅保留前 30 条");

    // 2. Huge UTF-8 content -> capped <= 8KB with valid UTF-8
    currentItems = [
      {
        message_id: "om_big_1",
        msg_type: "text",
        sender: { id: "ou_big" },
        body: { content: JSON.stringify({ text: "超长中文转发记录🚀".repeat(500) }) },
      },
    ];
    await adapter.handleWebhookEvent({
      header: { event_id: "evt-mf-2", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_fwd" } },
        message: {
          message_id: "om_mf_2",
          chat_id: "oc_mf",
          message_type: "merge_forward",
          content: "{}",
        },
      },
    });

    expect(received).toHaveLength(2);
    const text2 = received[1]?.text ?? "";
    expect(text2.startsWith("[合并转发记录]\n")).toBe(true);
    expect(Buffer.byteLength(text2, "utf8")).toBeLessThanOrEqual(8 * 1024);
    expect(text2).not.toContain("\uFFFD");
    expect(text2).toContain("(已截断)");
  });
});
