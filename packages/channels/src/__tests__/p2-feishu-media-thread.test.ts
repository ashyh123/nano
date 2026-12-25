import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LayeredCard, TelemetrySummary } from "@pa/protocol";
import type { RouterModelBackend } from "@pa/router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelInboundMessage } from "../adapter.js";
import { createCliRuntime, parseMergeCommand } from "../cli.js";
import { createDaemonRuntime } from "../daemon.js";
import {
  buildFeishuInteractiveCard,
  FeishuAdapter,
  formatTelemetryFooter,
} from "../feishu-adapter.js";
import type { FeishuEventDispatcher } from "../feishu-ws.js";
import { extractMediaFromReceipt, TaskProgressTracker } from "../progress-tracker.js";

const testSocketDir = process.env.PA_TEST_SOCKET_DIR ?? "/tmp";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeCard(overrides: Partial<LayeredCard> = {}): LayeredCard {
  return {
    id: "card-p2",
    kind: "dialogue",
    title: "P2 Card",
    body: "Sample content",
    provenance: [],
    createdAt: "2026-12-21T05:00:00.000Z",
    ...overrides,
  };
}

function makeTmpL0Dir(tmpDir: string): string {
  const l0Dir = path.join(tmpDir, "data", "l0");
  fs.mkdirSync(l0Dir, { recursive: true });
  fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nNano", "utf8");
  fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nTest", "utf8");
  fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nTest", "utf8");
  return l0Dir;
}

async function waitForCondition(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe("P2 Feishu telemetry footer & note element", () => {
  it("formats full and partial telemetry footers and renders Feishu note element", () => {
    const full: TelemetrySummary = {
      durationMs: 53_000,
      model: "gemini-4-hydrogen",
      thinkingLevel: "medium",
      inputTokens: 164_000,
      outputTokens: 2_000,
      contextTokens: 156_000,
      contextWindow: 1_000_000,
      toolCalls: 5,
    };
    expect(formatTelemetryFooter(full, "pi-20261221-f77")).toBe(
      "53s · gemini-4-hydrogen (medium) · ↑164k ↓2.0k · ctx 156k/1.0M · tools 5 · #f77",
    );

    expect(formatTelemetryFooter({ durationMs: 800 })).toBe("800ms");
    expect(formatTelemetryFooter({ durationMs: 72_000, model: "claude-sonnet" })).toBe(
      "1m12s · claude-sonnet",
    );
    expect(formatTelemetryFooter({ durationMs: 60_000, inputTokens: 500, toolCalls: 0 })).toBe(
      "1m · ↑500 · tools 0",
    );
    expect(formatTelemetryFooter({ durationMs: 12_000, contextTokens: 12_500 }, "f77")).toBe(
      "12s · ctx 13k · #f77",
    );

    const built = buildFeishuInteractiveCard(
      makeCard({
        kind: "task",
        taskId: "pi-run-f77",
        title: "已完成 · 代码助手",
        body: "修改完成",
        status: "completed",
        telemetry: full,
      }),
    );
    const body = built.body as { elements: Array<Record<string, unknown>> };
    const elements = body.elements;
    expect(built.schema).toBe("2.0");
    expect(elements.at(-1)).toEqual({
      tag: "markdown",
      content:
        "<font color='grey'>53s · gemini-4-hydrogen (medium) · ↑164k ↓2.0k · ctx 156k/1.0M · tools 5 · #f77</font>",
      text_size: "notation",
    });
  });

  it("upgrades dialogue cards to interactive when telemetry, images, actions, or dialogueCardMode is set", async () => {
    const sentPayloads: Array<{ msgType: string; content: Record<string, unknown> }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok-upg", expire: 3600 });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        msg_type: string;
        content: string;
      };
      sentPayloads.push({
        msgType: parsed.msg_type,
        content: JSON.parse(parsed.content) as Record<string, unknown>,
      });
      return jsonResponse({ code: 0, data: { message_id: "om_upg" } });
    };

    const defaultAdapter = new FeishuAdapter({
      config: { appId: "cli_upg", appSecret: "sec-upg" },
      defaultReceiveId: "oc_upg",
      apiBaseUrl: "https://feishu.test.local",
      fetchImpl: fetchMock,
    });
    await defaultAdapter.sendCard(makeCard({ kind: "dialogue", body: "plain text" }));
    await defaultAdapter.sendCard(
      makeCard({
        kind: "dialogue",
        body: "with telemetry",
        telemetry: { durationMs: 800, toolCalls: 1 },
      }),
    );
    await defaultAdapter.sendCard(
      makeCard({
        kind: "dialogue",
        body: "with image key",
        images: [{ imageKey: "img_k_1", alt: "preview" }],
      }),
    );

    const cardModeAdapter = new FeishuAdapter({
      config: { appId: "cli_upg2", appSecret: "sec-upg2" },
      defaultReceiveId: "oc_upg",
      apiBaseUrl: "https://feishu.test.local",
      dialogueCardMode: true,
      fetchImpl: fetchMock,
    });
    await cardModeAdapter.sendCard(makeCard({ kind: "dialogue", body: "card mode" }));

    expect(sentPayloads[0]?.msgType).toBe("text");
    expect(sentPayloads[1]?.msgType).toBe("interactive");
    expect(
      (
        ((
          sentPayloads[1]?.content.body as { elements?: Array<{ tag: string; text_size?: string }> }
        )?.elements ?? []) as Array<{ tag: string; text_size?: string }>
      ).map((e) => (e.text_size ? `${e.tag}:${e.text_size}` : e.tag)),
    ).toEqual(["markdown", "markdown:notation"]);
    expect(sentPayloads[2]?.msgType).toBe("interactive");
    expect(
      (
        ((sentPayloads[2]?.content.body as { elements?: Array<{ tag: string }> })?.elements ??
          []) as Array<{ tag: string }>
      ).map((e) => e.tag),
    ).toEqual(["markdown", "img"]);
    expect(sentPayloads[3]?.msgType).toBe("interactive");
  });
});

describe("P2 Feishu outbound image upload & degradation", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("uploads local images via FormData, caches by path+mtime, enforces 10MB and 4-image limits, and degrades cleanly on 403/99991672", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-feishu-upload-"));
    tmpDirs.push(tmpDir);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const files: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const p = path.join(tmpDir, `shot-${i}.png`);
      fs.writeFileSync(p, pngBytes);
      files.push(p);
    }
    const bigFile = path.join(tmpDir, "too-big.png");
    fs.writeFileSync(bigFile, Buffer.alloc(10 * 1024 * 1024 + 1, 1));

    let uploadCalls = 0;
    let uploadMode: "ok" | "403" | "99991672" = "ok";
    const cardBodies: Array<Record<string, unknown>> = [];

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok-up-secret", expire: 3600 });
      }
      if (url.endsWith("/open-apis/im/v1/images")) {
        uploadCalls += 1;
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init?.body as FormData;
        expect(form.get("image_type")).toBe("message");
        expect(form.get("image")).toBeInstanceOf(Blob);
        if (uploadMode === "403") {
          return jsonResponse({ code: 99991672, msg: "no scope tok-up-secret" }, 403);
        }
        if (uploadMode === "99991672") {
          return jsonResponse({ code: 99991672, msg: "permission denied" }, 200);
        }
        return jsonResponse({ code: 0, data: { image_key: `img_up_${uploadCalls}` } });
      }
      if (url.includes("/open-apis/im/v1/messages")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { content: string };
        cardBodies.push(JSON.parse(body.content) as Record<string, unknown>);
        return jsonResponse({ code: 0, data: { message_id: "om_img_card" } });
      }
      return jsonResponse({ code: 404, msg: "not found" }, 404);
    };

    const adapter = new FeishuAdapter({
      config: { appId: "cli_up", appSecret: "sec-up" },
      defaultReceiveId: "oc_up",
      apiBaseUrl: "https://feishu.test.local",
      outboundImages: true,
      fetchImpl: fetchMock,
    });

    // Upload success + mtime cache hit
    const r1 = await adapter.uploadImage(files[0] ?? "");
    const r2 = await adapter.uploadImage(files[0] ?? "");
    expect(r1).toEqual({ imageKey: "img_up_1" });
    expect(r2).toEqual({ imageKey: "img_up_1" });
    expect(uploadCalls).toBe(1);

    // Oversized > 10MB and missing file degrade without throwing
    const bigRes = await adapter.uploadImage(bigFile);
    expect(bigRes.imageKey).toBeUndefined();
    expect(bigRes.fallbackNote).toContain("10MB");
    const missingRes = await adapter.uploadImage(path.join(tmpDir, "missing.png"));
    expect(missingRes.imageKey).toBeUndefined();
    expect(missingRes.fallbackNote).toContain("不存在");
    expect(uploadCalls).toBe(1);

    // >4 images: only first 4 uploaded/rendered on card
    await adapter.sendCard(
      makeCard({
        kind: "task",
        title: "截图汇总",
        body: "查看结果",
        images: files.map((localPath, idx) => ({ localPath, alt: `shot-${idx + 1}` })),
      }),
    );
    expect(uploadCalls).toBe(4); // file 0 was cached; files 1,2,3 uploaded; file 4 omitted
    const fiveImgElements = (cardBodies[0]?.body as { elements?: Array<Record<string, unknown>> })
      ?.elements as Array<Record<string, unknown>>;
    expect(fiveImgElements.filter((el) => el.tag === "img")).toHaveLength(4);
    expect(JSON.stringify(fiveImgElements)).toContain("超出 4 张上限");

    // HTTP 403 degradation never throws and appends fallbackNote into delivered card
    const fresh403 = path.join(tmpDir, "shot-403.png");
    fs.writeFileSync(fresh403, pngBytes);
    uploadMode = "403";
    const err403 = await adapter.uploadImage(fresh403);
    expect(err403.imageKey).toBeUndefined();
    expect(err403.fallbackNote).toContain("403");
    expect(err403.fallbackNote).not.toContain("tok-up-secret");

    // Business code 99991672 (HTTP 200) graceful degradation
    const freshBiz = path.join(tmpDir, "shot-biz.png");
    fs.writeFileSync(freshBiz, pngBytes);
    uploadMode = "99991672";
    await adapter.sendCard(
      makeCard({
        kind: "task",
        title: "降级卡片",
        body: "主内容",
        images: [{ localPath: freshBiz, alt: "biz-fail" }],
      }),
    );
    const degradedElements = (cardBodies[1]?.body as { elements?: Array<Record<string, unknown>> })
      ?.elements as Array<Record<string, unknown>>;
    expect(degradedElements.filter((el) => el.tag === "img")).toHaveLength(0);
    expect(JSON.stringify(degradedElements)).toContain("99991672");
    expect(JSON.stringify(degradedElements)).toContain(freshBiz);

    // outboundImages=false skips upload
    const disabledAdapter = new FeishuAdapter({
      config: { appId: "cli_up_off", appSecret: "sec-up-off" },
      defaultReceiveId: "oc_up",
      apiBaseUrl: "https://feishu.test.local",
      outboundImages: false,
      fetchImpl: fetchMock,
    });
    const disabledRes = await disabledAdapter.uploadImage(freshBiz);
    expect(disabledRes.imageKey).toBeUndefined();
    expect(disabledRes.fallbackNote).toContain("禁用");
  });

  it("attaches receipt telemetry and up to 4 local screenshot artifacts onto terminal progress card", async () => {
    const sent: LayeredCard[] = [];
    const updated: Array<{ messageId: string; card: LayeredCard }> = [];
    const tracker = new TaskProgressTracker({
      throttleMs: 5000,
      sendCard: async (card) => {
        sent.push(card);
        return "om_media_prog";
      },
      updateCard: async (messageId, card) => {
        updated.push({ messageId, card });
      },
    });

    const telemetry: TelemetrySummary = { durationMs: 4200, model: "gpt-test", toolCalls: 2 };
    const receipt = {
      taskId: "t-media",
      workerKind: "sedna" as const,
      status: "completed" as const,
      summary: "captured",
      artifacts: [
        { kind: "screenshot" as const, location: "/tmp/a.png", description: "home" },
        { kind: "file" as const, location: "/tmp/a.png", description: "dup" },
        { kind: "file" as const, location: "/tmp/b.jpg", description: "detail" },
        {
          kind: "screenshot" as const,
          location: "https://example.com/remote.png",
          description: "remote",
        },
        { kind: "file" as const, location: "/tmp/c.webp", description: "c" },
        { kind: "file" as const, location: "/tmp/d.gif", description: "d" },
        { kind: "file" as const, location: "/tmp/e.png", description: "e" },
      ],
      verification: { passed: true, evidence: "ok" },
      fileTrails: [],
      nextActions: [],
      telemetry,
    };

    const extracted = extractMediaFromReceipt(receipt);
    expect(extracted.images).toHaveLength(4);
    expect(extracted.images?.map((i) => i.localPath)).toEqual([
      "/tmp/a.png",
      "/tmp/b.jpg",
      "/tmp/c.webp",
      "/tmp/d.gif",
    ]);

    tracker.onState(
      {
        type: "state",
        taskId: "t-media",
        workerKind: "sedna",
        phase: "running",
        summary: "open page",
        timestamp: "2026-12-21T05:00:00.000Z",
      },
      "截图验证",
    );
    tracker.onProgress({
      type: "progress",
      taskId: "t-media",
      workerKind: "sedna",
      kind: "output",
      text: "capturing",
      timestamp: "2026-12-21T05:00:01.000Z",
    });
    tracker.onExit({
      type: "exit",
      taskId: "t-media",
      workerKind: "sedna",
      exitCode: 0,
      durationMs: 4200,
      receipt,
      timestamp: "2026-12-21T05:00:04.000Z",
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toHaveLength(1);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.messageId).toBe("om_media_prog");
    expect(updated[0]?.card.telemetry).toEqual(telemetry);
    expect(updated[0]?.card.images).toHaveLength(4);
    tracker.close();
  });
});

describe("P2 Feishu thread replies & fallback", () => {
  it("exposes rootId/parentId/threadId/chatType on inbound messages and respects auto/always/off + fallback on 400/230001/230011", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    let replyErrorResponse: Response | null = null;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok-th", expire: 3600 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push({ url, body });
      if (url.endsWith("/reply") && replyErrorResponse) {
        const res = replyErrorResponse;
        replyErrorResponse = null;
        return res;
      }
      return jsonResponse({ code: 0, data: { message_id: "om_sent" } });
    };

    const autoAdapter = new FeishuAdapter({
      config: { appId: "cli_th", appSecret: "sec-th" },
      apiBaseUrl: "https://feishu.test.local",
      replyInThreadMode: "auto",
      fetchImpl: fetchMock,
    });

    let capturedDispatcher: FeishuEventDispatcher | null = null;
    const inbound: ChannelInboundMessage[] = [];
    autoAdapter.onMessage((msg) => {
      inbound.push(msg);
    });
    const wsAdapter = new FeishuAdapter({
      config: { appId: "cli_th_ws", appSecret: "sec-th-ws" },
      apiBaseUrl: "https://feishu.test.local",
      fetchImpl: fetchMock,
      wsClientFactory: () => ({
        start: async ({ eventDispatcher }) => {
          capturedDispatcher = eventDispatcher;
        },
        close: () => {},
      }),
    });
    wsAdapter.onMessage((msg) => {
      inbound.push(msg);
    });
    await wsAdapter.start();
    const receiveHandler = (capturedDispatcher as unknown as FeishuEventDispatcher).handles.get(
      "im.message.receive_v1",
    );
    await receiveHandler?.({
      event_id: "evt-th-1",
      sender: { sender_id: { open_id: "ou_th" } },
      message: {
        message_id: "om_child",
        chat_id: "oc_group",
        chat_type: "group",
        root_id: "om_root",
        parent_id: "om_parent",
        thread_id: "omt_123",
        message_type: "text",
        content: JSON.stringify({ text: "in thread" }),
      },
    });
    expect(inbound[0]?.metadata).toMatchObject({
      messageId: "om_child",
      rootId: "om_root",
      parentId: "om_parent",
      threadId: "omt_123",
      chatType: "group",
    });
    await wsAdapter.stop();

    // auto + group -> replies to rootId with reply_in_thread=true
    await autoAdapter.sendCard(makeCard({ body: "grp" }), "oc_group", {
      replyToMessageId: "om_child",
      rootId: "om_root",
      chatType: "group",
    });
    expect(requests[0]?.url).toBe(
      "https://feishu.test.local/open-apis/im/v1/messages/om_root/reply",
    );
    expect(requests[0]?.body.reply_in_thread).toBe(true);

    // auto + p2p -> sends via /messages
    await autoAdapter.sendCard(makeCard({ body: "dm" }), "oc_dm", {
      replyToMessageId: "om_dm_1",
      chatType: "p2p",
    });
    expect(requests[1]?.url).toContain("/open-apis/im/v1/messages?receive_id_type=chat_id");

    // always + p2p -> replies in thread
    const alwaysAdapter = new FeishuAdapter({
      config: { appId: "cli_always", appSecret: "sec-always" },
      apiBaseUrl: "https://feishu.test.local",
      replyInThreadMode: "always",
      fetchImpl: fetchMock,
    });
    await alwaysAdapter.sendCard(makeCard({ body: "always" }), "oc_dm", {
      replyToMessageId: "om_dm_2",
      chatType: "p2p",
    });
    expect(requests[2]?.url).toBe(
      "https://feishu.test.local/open-apis/im/v1/messages/om_dm_2/reply",
    );
    expect(requests[2]?.body.reply_in_thread).toBe(true);

    // off + group -> sends via /messages
    const offAdapter = new FeishuAdapter({
      config: { appId: "cli_off", appSecret: "sec-off" },
      apiBaseUrl: "https://feishu.test.local",
      replyInThreadMode: "off",
      fetchImpl: fetchMock,
    });
    await offAdapter.sendCard(makeCard({ body: "off" }), "oc_group", {
      replyToMessageId: "om_g_2",
      chatType: "group",
    });
    expect(requests[3]?.url).toContain("/open-apis/im/v1/messages?receive_id_type=chat_id");

    // Fallback on HTTP 400
    replyErrorResponse = jsonResponse({ code: 999, msg: "bad msg" }, 400);
    await autoAdapter.sendCard(makeCard({ body: "fb400" }), "oc_group", {
      replyToMessageId: "om_gone",
      chatType: "group",
    });
    expect(requests[4]?.url).toContain("/om_gone/reply");
    expect(requests[5]?.url).toContain("/open-apis/im/v1/messages?receive_id_type=chat_id");

    // Fallback on code 230001 / 230011 with HTTP 200
    replyErrorResponse = jsonResponse({ code: 230011, msg: "withdrawn" }, 200);
    await autoAdapter.sendCard(makeCard({ body: "fb230011" }), "oc_group", {
      replyToMessageId: "om_withdrawn",
      chatType: "group",
    });
    expect(requests[6]?.url).toContain("/om_withdrawn/reply");
    expect(requests[7]?.url).toContain("/open-apis/im/v1/messages?receive_id_type=chat_id");

    replyErrorResponse = jsonResponse({ code: 230001, msg: "invalid" }, 200);
    await autoAdapter.sendCard(makeCard({ body: "fb230001" }), "oc_group", {
      replyToMessageId: "om_invalid",
      chatType: "group",
    });
    expect(requests[8]?.url).toContain("/om_invalid/reply");
    expect(requests[9]?.url).toContain("/open-apis/im/v1/messages?receive_id_type=chat_id");
  });
});

describe("P2 daemon thread routing, stale epoch filtering & agent:// refs", () => {
  it("routes progress card, block approval card, and completion callback to originating Feishu thread, and skips fallback on stale epoch null", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-p2-daemon-"));
    const sockPath = path.join(testSocketDir, `pa-p2d-${process.pid}-${Date.now()}.sock`);
    makeTmpL0Dir(tmpDir);

    const feishuCalls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    let msgSeq = 0;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok-d-p2", expire: 3600 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      feishuCalls.push({ method: init?.method ?? "POST", url, body });
      msgSeq += 1;
      return jsonResponse({ code: 0, data: { message_id: `om_out_${msgSeq}` } });
    };

    const seenExpectedEpochs: Array<number | undefined> = [];
    const routerBackend: RouterModelBackend = {
      async runTurn() {
        return {
          text: "completed reply",
          toolCalls: [],
        };
      },
    };

    const runtime = await createDaemonRuntime({
      dataDir: path.join(tmpDir, "data"),
      socketPath: sockPath,
      startImAdapters: false,
      routerBackend,
      workerCompletionCoalesceMs: 20,
      feishu: {
        appId: "cli_p2d",
        appSecret: "sec-p2d",
        defaultReceiveId: "oc_default_other",
        replyInThreadMode: "auto",
        apiBaseUrl: "https://feishu.test.local",
        fetchImpl: fetchMock,
        wsClientFactory: () => ({ start: async () => {}, close: () => {} }),
      },
    });

    try {
      const thread1Router = runtime.routerPool.getOrCreate(
        "feishu:oc_group_p2:thread:om_root_1",
      ).router;
      const staleRouter = runtime.routerPool.getOrCreate(
        "feishu:oc_group_p2:thread:om_root_stale",
      ).router;
      const initialEpoch = staleRouter.getAsyncDeliveryEpoch();
      const mockCompletionFor =
        (targetRouter: typeof thread1Router) =>
        async (_updates: unknown, opts?: { expectedEpoch?: number }) => {
          const expectedEpoch = opts?.expectedEpoch;
          seenExpectedEpochs.push(expectedEpoch);
          if (
            expectedEpoch !== undefined &&
            expectedEpoch !== targetRouter.getAsyncDeliveryEpoch()
          ) {
            return null;
          }
          return {
            reply: "任务已收尾并回到原话题",
            cards: [
              makeCard({
                kind: "dialogue",
                title: "完成汇总",
                body: "任务已收尾并回到原话题",
              }),
            ],
            provenance: [],
            dispatchedTaskIds: [],
            systemPromptPrefix: "",
            systemPrompt: "",
            l0Sha256: "sha",
          };
        };
      vi.spyOn(thread1Router, "handleWorkerCompletion").mockImplementation(
        mockCompletionFor(thread1Router),
      );
      vi.spyOn(staleRouter, "handleWorkerCompletion").mockImplementation(
        mockCompletionFor(staleRouter),
      );

      runtime.supervisor.registerRunner("pi", {
        async execute(spec, ctx) {
          ctx.emitProgress("thinking", "规划中");
          if (spec.taskId.startsWith("pi-thread")) {
            ctx.emitBlock({
              blockKind: "approval_required",
              reason: "等待原话题批准",
              resumeHint: `/approve ${spec.taskId}`,
            });
            await ctx.waitForResume();
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: `done ${spec.taskId}`,
            artifacts: [],
            verification: { passed: true, evidence: "ok" },
            fileTrails: [],
            nextActions: [],
            telemetry: { durationMs: 3200, model: "gemini-test", toolCalls: 3 },
          };
        },
      });

      // 1. Dispatch via Feishu group thread message -> progress card, block approval card, completion callback all hit om_root_1
      vi.spyOn(thread1Router, "handleMessage").mockImplementationOnce(async () => {
        await thread1Router.dispatchTask({
          taskId: "pi-thread-1",
          workerKind: "pi",
          goal: "话题内任务",
          instructions: "run",
        });
        return {
          reply: "已派发到话题",
          cards: [makeCard({ kind: "dialogue", title: "Dispatch", body: "已派发到话题" })],
          provenance: [],
          dispatchedTaskIds: ["pi-thread-1"],
          systemPromptPrefix: "",
          systemPrompt: "",
          l0Sha256: "sha",
        };
      });

      await runtime.feishu?.handleWebhookEvent({
        header: { event_id: "evt-p2d-1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_p2d" } },
          message: {
            message_id: "om_msg_1",
            root_id: "om_root_1",
            chat_id: "oc_group_p2",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "开始执行任务" }),
          },
        },
      });

      await waitForCondition(
        () =>
          feishuCalls.some(
            (c) => c.body.content && String(c.body.content).includes("等待原话题批准"),
          ),
        "block approval card routed to thread",
      );

      const progressPost = feishuCalls.find(
        (c) => c.method === "POST" && String(c.body.content).includes("进行中 · 代码助手"),
      );
      expect(progressPost?.url).toContain("/messages/om_root_1/reply");
      expect(progressPost?.body.reply_in_thread).toBe(true);

      const blockPost = feishuCalls.find(
        (c) => c.method === "POST" && String(c.body.content).includes("等待原话题批准"),
      );
      expect(blockPost?.url).toContain("/messages/om_root_1/reply");
      expect(blockPost?.body.reply_in_thread).toBe(true);

      // Approve via agent:// ref
      await runtime.feishu?.handleWebhookEvent({
        header: { event_id: "evt-p2d-app", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_p2d" } },
          message: {
            message_id: "om_msg_app",
            root_id: "om_root_1",
            chat_id: "oc_group_p2",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "/approve agent://pi-thread-1" }),
          },
        },
      });
      await runtime.supervisor.waitForTask("pi-thread-1");
      await waitForCondition(
        () => feishuCalls.some((c) => String(c.body.content).includes("任务已收尾并回到原话题")),
        "completion callback routed to thread",
      );
      const completionPost = feishuCalls.find((c) =>
        String(c.body.content).includes("任务已收尾并回到原话题"),
      );
      expect(completionPost?.url).toContain("/messages/om_root_1/reply");
      expect(completionPost?.body.reply_in_thread).toBe(true);

      // Verify PATCH updateCard includes telemetry notation footer
      const terminalPatch = feishuCalls.find(
        (c) => c.method === "PATCH" && String(c.body.content).includes("gemini-test"),
      );
      expect(terminalPatch).toBeDefined();
      expect(String(terminalPatch?.body.content)).toContain('"text_size":"notation"');

      // 2. Dispatch a task under initialEpoch, advance epoch via /new, verify stale null silently drops fallback card
      feishuCalls.length = 0;
      seenExpectedEpochs.length = 0;
      vi.spyOn(staleRouter, "handleMessage").mockImplementationOnce(async () => {
        await staleRouter.dispatchTask({
          taskId: "pi-stale-1",
          workerKind: "pi",
          goal: "旧会话任务",
          instructions: "run",
        });
        return {
          reply: "已派发旧任务",
          cards: [],
          provenance: [],
          dispatchedTaskIds: ["pi-stale-1"],
          systemPromptPrefix: "",
          systemPrompt: "",
          l0Sha256: "sha",
        };
      });

      await runtime.feishu?.handleWebhookEvent({
        header: { event_id: "evt-stale-1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_p2d" } },
          message: {
            message_id: "om_stale_1",
            root_id: "om_root_stale",
            chat_id: "oc_group_p2",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "派发旧会话任务" }),
          },
        },
      });
      await staleRouter.newSession();
      expect(staleRouter.getAsyncDeliveryEpoch()).toBeGreaterThan(initialEpoch);
      await runtime.supervisor.waitForTask("pi-stale-1");
      await waitForCondition(
        () => seenExpectedEpochs.includes(initialEpoch),
        `handleWorkerCompletion called with expectedEpoch=${initialEpoch}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      // No completion callback or fallback POST card sent into the new session!
      expect(
        feishuCalls.some((c) => String(c.body.content).includes("任务已收尾并回到原话题")),
      ).toBe(false);
      expect(
        feishuCalls.some(
          (c) => c.method === "POST" && String(c.body.content).includes("done pi-stale-1"),
        ),
      ).toBe(false);
    } finally {
      await runtime.stop();
      if (fs.existsSync(sockPath)) {
        fs.rmSync(sockPath, { force: true });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("normalizes agent://<taskId> in CLI /inspect, /msg, /merge, /discard", async () => {
    expect(parseMergeCommand("/merge agent://task-merge-1 --strategy=squash")).toEqual({
      ok: true,
      taskId: "task-merge-1",
      strategy: "squash",
    });
    expect(parseMergeCommand("/merge agent://")).toMatchObject({ ok: false });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-p2-cli-"));
    const sockPath = path.join(testSocketDir, `pa-p2c-${process.pid}-${Date.now()}.sock`);
    makeTmpL0Dir(tmpDir);
    const outputs: string[] = [];

    const runtime = await createCliRuntime({
      dataDir: path.join(tmpDir, "data"),
      socketPath: sockPath,
      color: false,
      output: (text) => outputs.push(text),
    });

    try {
      const inspectSpy = vi.spyOn(runtime.supervisor, "inspectTask").mockResolvedValue({
        taskId: "task-ref-1",
        workerKind: "pi",
        status: "running",
        goal: "test",
        recentEvents: [],
        recentMessages: [],
        truncated: false,
      });
      const msgSpy = vi.spyOn(runtime.supervisor, "sendMessage").mockResolvedValue({
        id: "m-1",
        taskId: "task-ref-1",
        direction: "router_to_worker",
        mode: "steer",
        text: "keep going",
        createdAt: "2026-12-21T05:00:00.000Z",
      });
      const mergeSpy = vi.spyOn(runtime.supervisor, "mergeWorktree").mockResolvedValue({
        ok: true,
        taskId: "task-ref-1",
        status: "no_changes",
        cleaned: true,
        conflictedFiles: [],
        message: "no changes",
      });
      const discardSpy = vi.spyOn(runtime.supervisor, "discardWorktree").mockResolvedValue({
        ok: true,
        taskId: "task-ref-1",
        status: "discarded",
        message: "discarded",
      });

      await runtime.handleLine("/inspect agent://task-ref-1");
      await runtime.handleLine("/msg agent://task-ref-1 keep going");
      await runtime.handleLine("/merge agent://task-ref-1 --strategy=ff-only");
      await runtime.handleLine("/discard agent://task-ref-1");

      expect(inspectSpy).toHaveBeenCalledWith("task-ref-1");
      expect(msgSpy).toHaveBeenCalledWith("task-ref-1", "keep going", "steer");
      expect(mergeSpy).toHaveBeenCalledWith("task-ref-1", { strategy: "ff-only" });
      expect(discardSpy).toHaveBeenCalledWith("task-ref-1");
    } finally {
      await runtime.close();
      if (fs.existsSync(sockPath)) {
        fs.rmSync(sockPath, { force: true });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
