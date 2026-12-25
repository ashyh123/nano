import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BlockEvent, ExitEvent, LayeredCard, ProgressEvent, StateEvent } from "@pa/protocol";
import type { RouterModelBackend } from "@pa/router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelInboundMessage } from "./adapter.js";
import { buildWorkerCompletionUpdate, parseDispatchArgs } from "./cli.js";
import { createDaemonRuntime, loadFeishuLastTarget, saveFeishuLastTarget } from "./daemon.js";
import {
  FeishuAdapter,
  type FeishuWsClientFactory,
  type FeishuWsClientFactoryParams,
  formatFeishuInteractiveCard,
  formatFeishuPlainText,
  parseFeishuImageContent,
  parseFeishuPostContent,
  sanitizeFeishuCardMarkdown,
  splitFeishuCardBody,
} from "./feishu-adapter.js";
import type { FeishuEventDispatcher } from "./feishu-ws.js";
import { formatElapsed, TaskProgressTracker, workerRoleLabel } from "./progress-tracker.js";
import { formatTelegramCard, TelegramAdapter } from "./telegram-adapter.js";

const testSocketDir = process.env.PA_TEST_SOCKET_DIR ?? "/tmp";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeCard(overrides: Partial<LayeredCard> = {}): LayeredCard {
  return {
    id: "card-1",
    kind: "dialogue",
    title: "Hello",
    body: "Sample body",
    provenance: [],
    createdAt: "2026-12-19T10:00:00.000Z",
    ...overrides,
  };
}

function encryptFeishuTestPayload(payload: unknown, encryptKey: string): string {
  const key = crypto.createHash("sha256").update(encryptKey, "utf8").digest();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([iv, cipher.update(plaintext), cipher.final()]);
  return encrypted.toString("base64");
}

describe("TelegramAdapter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats all card kinds with status and provenance footers", () => {
    const dialogue = formatTelegramCard(
      makeCard({ kind: "dialogue", title: "Reply", body: "Hi there" }),
    );
    expect(dialogue.text).toContain("[Dialogue] Reply");
    expect(dialogue.text).toContain("Hi there");
    expect(dialogue.replyMarkup).toBeUndefined();

    const system = formatTelegramCard(
      makeCard({ kind: "system", title: "Notice", body: "Online", status: "ready" }),
    );
    expect(system.text).toContain("[System] Notice (status=ready)");

    const memory = formatTelegramCard(
      makeCard({
        kind: "memory",
        title: "Grounded",
        body: "Found slot",
        provenance: [
          {
            layer: "L1_SLOT",
            refId: "tz",
            label: "timezone=UTC",
            score: 0.912,
            timestamp: "2026-12-19T10:00:00.000Z",
          },
        ],
      }),
    );
    expect(memory.text).toContain("[Memory] Grounded");
    expect(memory.text).toContain("Provenance:");
    expect(memory.text).toContain("[L1_SLOT] timezone=UTC (ref=tz, score=0.912)");
  });

  it("attaches Approve/Deny buttons for blocked approval tasks and Resume otherwise", () => {
    const approvalCard = formatTelegramCard(
      makeCard({
        kind: "task",
        taskId: "t-app-1",
        status: "blocked",
        title: "Approval required",
        body: "Run git push --force?",
      }),
    );
    expect(approvalCard.text).toContain("[Task] Approval required (task=t-app-1, status=blocked)");
    expect(approvalCard.replyMarkup).toEqual({
      inline_keyboard: [
        [
          { text: "Approve", callback_data: "/approve t-app-1" },
          { text: "Deny", callback_data: "/deny t-app-1" },
        ],
      ],
    });

    const resumeCard = formatTelegramCard(
      makeCard({
        kind: "task",
        taskId: "t-handoff-2",
        status: "blocked",
        title: "Manual login needed",
        body: "Complete 2FA in browser.",
      }),
    );
    expect(resumeCard.replyMarkup).toEqual({
      inline_keyboard: [[{ text: "Resume", callback_data: "/resume t-handoff-2" }]],
    });

    const runningCard = formatTelegramCard(
      makeCard({
        kind: "task",
        taskId: "t-run-3",
        status: "running",
        title: "Working",
        body: "Still running",
      }),
    );
    expect(runningCard.replyMarkup).toBeUndefined();
  });

  it("sends cards via sendMessage API with inline keyboard and guards token leakage", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return jsonResponse({ ok: true, result: { message_id: 42 } });
    };

    const adapter = new TelegramAdapter({
      config: { botToken: "fake-tg-token-for-test" },
      defaultChatId: "10001",
      fetchImpl: fetchMock,
      apiBaseUrl: "https://tg.test.local/",
    });

    await adapter.sendCard(
      makeCard({
        kind: "task",
        taskId: "task-9",
        status: "blocked",
        title: "Deploy Approval",
        body: "Approve production deploy?",
      }),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://tg.test.local/botfake-tg-token-for-test/sendMessage");
    expect(calls[0]?.body.chat_id).toBe("10001");
    expect(calls[0]?.body.text).toContain("[Task] Deploy Approval");
    expect(calls[0]?.body.reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: "Approve", callback_data: "/approve task-9" },
          { text: "Deny", callback_data: "/deny task-9" },
        ],
      ],
    });

    const failingAdapter = new TelegramAdapter({
      config: { botToken: "super-sensitive-placeholder" },
      defaultChatId: "10001",
      fetchImpl: async () => jsonResponse({ ok: false, description: "Bad Request" }, 400),
    });
    await expect(failingAdapter.sendCard(makeCard())).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof Error && !err.message.includes("super-sensitive-placeholder"),
    );
  });

  it("enforces allowedChatIds, tracks offset, and routes text and callback_query updates", async () => {
    const requests: Array<{ method: string; body: Record<string, unknown> }> = [];
    let pollCount = 0;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = url.split("/").pop() ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      requests.push({ method, body });

      if (method === "getUpdates") {
        pollCount += 1;
        if (pollCount === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 10,
                message: {
                  message_id: 1,
                  chat: { id: 999 },
                  from: { id: 999, username: "intruder" },
                  text: "should be ignored",
                  date: 1700000000,
                },
              },
              {
                update_id: 11,
                message: {
                  message_id: 2,
                  chat: { id: 123 },
                  from: { id: 456, username: "jojo" },
                  text: "hello router",
                  date: 1700000005,
                },
              },
              {
                update_id: 12,
                callback_query: {
                  id: "cb-77",
                  from: { id: 456, username: "jojo" },
                  message: { message_id: 3, chat: { id: 123 } },
                  data: "/approve task-9",
                },
              },
            ],
          });
        }
        return jsonResponse({ ok: true, result: [] });
      }

      if (method === "answerCallbackQuery") {
        return jsonResponse({ ok: true, result: true });
      }

      return jsonResponse({ ok: false, description: "unexpected method" }, 404);
    };

    const adapter = new TelegramAdapter({
      config: { botToken: "test-bot-token", allowedChatIds: ["123"] },
      fetchImpl: fetchMock,
    });

    const received: ChannelInboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });

    const firstBatch = await adapter.pollOnce();
    expect(firstBatch).toHaveLength(2);
    expect(received).toHaveLength(2);
    expect(received[0]?.text).toBe("hello router");
    expect(received[0]?.senderId).toBe("456");
    expect(received[0]?.sessionId).toBe("tg:123");
    expect(received[1]?.text).toBe("/approve task-9");
    expect(received[1]?.metadata?.isCallbackQuery).toBe(true);

    expect(
      requests.some(
        (r) => r.method === "answerCallbackQuery" && r.body.callback_query_id === "cb-77",
      ),
    ).toBe(true);

    await adapter.pollOnce();
    const secondGetUpdates = requests.filter((r) => r.method === "getUpdates")[1];
    expect(secondGetUpdates?.body.offset).toBe(13);
  });

  it("starts and stops polling cleanly", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const adapter = new TelegramAdapter({
      config: { botToken: "test-bot-token", pollingIntervalMs: 500 },
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ ok: true, result: [] });
      },
    });

    await adapter.start();
    await adapter.start();
    await vi.advanceTimersByTimeAsync(1100);
    expect(calls).toBe(2);

    await adapter.stop();
    await vi.advanceTimersByTimeAsync(1500);
    expect(calls).toBe(2);
  });

  it("fails closed when allowedChatIds is unset or empty", async () => {
    const updates = {
      ok: true,
      result: [
        {
          update_id: 1,
          message: {
            message_id: 1,
            chat: { id: 123 },
            from: { id: 456 },
            text: "unauthorized hello",
          },
        },
        {
          update_id: 2,
          callback_query: {
            id: "cb-unauth",
            from: { id: 456 },
            message: { message_id: 2, chat: { id: 123 } },
            data: "/approve task-1",
          },
        },
      ],
    };

    for (const allowedChatIds of [undefined, [] as string[]]) {
      const received: ChannelInboundMessage[] = [];
      const adapter = new TelegramAdapter({
        config: {
          botToken: "test-bot-token",
          ...(allowedChatIds !== undefined ? { allowedChatIds } : {}),
        },
        fetchImpl: async () => jsonResponse(updates),
      });
      adapter.onMessage((msg) => {
        received.push(msg);
      });

      const dispatched = await adapter.pollOnce();
      expect(dispatched).toHaveLength(0);
      expect(received).toHaveLength(0);
    }
  });

  it("awaits in-flight pollOnce() during stop()", async () => {
    vi.useFakeTimers();
    let resolvePoll!: () => void;
    let pollStarted = false;
    let pollFinished = false;
    const pollGate = new Promise<void>((resolve) => {
      resolvePoll = resolve;
    });

    const adapter = new TelegramAdapter({
      config: { botToken: "test-bot-token", pollingIntervalMs: 100 },
      fetchImpl: async () => {
        pollStarted = true;
        await pollGate;
        pollFinished = true;
        return jsonResponse({ ok: true, result: [] });
      },
    });

    await adapter.start();
    await vi.advanceTimersByTimeAsync(110);
    expect(pollStarted).toBe(true);
    expect(pollFinished).toBe(false);

    let stopResolved = false;
    const stopPromise = adapter.stop().then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    resolvePoll();
    await stopPromise;
    expect(pollFinished).toBe(true);
    expect(stopResolved).toBe(true);
  });
});

describe("FeishuAdapter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats interactive cards with clean titles, converted headings, and no raw provenance dump", () => {
    const expectations: Array<[LayeredCard["kind"], string]> = [
      ["dialogue", "blue"],
      ["task", "purple"],
      ["system", "grey"],
      ["memory", "green"],
    ];

    for (const [kind, template] of expectations) {
      const card = formatFeishuInteractiveCard(
        makeCard({
          kind,
          title: `Card ${kind}`,
          taskId: "task-123",
          status: "completed",
          body: "## Summary\n**bold** content",
          provenance: [
            {
              layer: "L2_RECAP",
              refId: "recap-1",
              label: "rolling recap",
              score: 0.85,
              timestamp: "2026-12-19T10:00:00.000Z",
            },
          ],
          actions:
            kind === "task"
              ? [{ id: "a1", label: "Resume", command: "/resume task-1" }]
              : undefined,
        }),
      );

      expect(card.schema).toBe("2.0");
      expect(card.header).toEqual({
        template,
        title: { tag: "plain_text", content: `Card ${kind} (completed)` },
      });
      const bodyObj = card.body as { elements: Array<Record<string, unknown>> };
      const elements = bodyObj.elements;
      expect(elements[0]).toEqual({ tag: "markdown", content: "**Summary**\n**bold** content" });
      expect(JSON.stringify(elements)).not.toContain("Provenance:");
      expect(JSON.stringify(elements)).not.toContain("[L2_RECAP]");
      if (kind === "task") {
        expect(elements[1]).toMatchObject({
          tag: "column_set",
          columns: [
            {
              tag: "column",
              elements: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "Resume" },
                  behaviors: [
                    {
                      type: "callback",
                      value: { id: "a1", command: "/resume task-1" },
                    },
                  ],
                },
              ],
            },
          ],
        });
      } else {
        expect(elements).toHaveLength(1);
      }
    }

    expect(sanitizeFeishuCardMarkdown("# H1\n```md\n# keep\n```\n### H3")).toBe(
      "**H1**\n```md\n# keep\n```\n**H3**",
    );
  });

  it("formats plain text dialogue replies without raw markdown syntax", () => {
    const input = [
      "## 总结",
      "- 已经记下 `task-123` 和 **重要约定**",
      "* 顺便加上 __高亮__",
      "",
      "",
      "",
      "```ts",
      "const x = `keep`;",
      "```",
    ].join("\n");

    expect(formatFeishuPlainText(input)).toBe(
      ["总结", "• 已经记下 task-123 和 重要约定", "• 顺便加上 高亮", "", "const x = `keep`;"].join(
        "\n",
      ),
    );
  });

  it("caches tenant_access_token across sends and refreshes after expiry", async () => {
    vi.useFakeTimers();
    let tokenCalls = 0;
    const messageCalls: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        tokenCalls += 1;
        return jsonResponse({
          code: 0,
          tenant_access_token: `cached-token-${tokenCalls}`,
          expire: 120,
        });
      }
      if (url.includes("/open-apis/im/v1/messages")) {
        const headers = new Headers(init?.headers);
        messageCalls.push({
          url,
          auth: headers.get("authorization") ?? "",
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return jsonResponse({ code: 0, data: { message_id: "om_1" } });
      }
      return jsonResponse({ code: 404, msg: "not found" }, 404);
    };

    const adapter = new FeishuAdapter({
      config: { appId: "cli_test", appSecret: "test-secret" },
      defaultReceiveId: "oc_chat_1",
      receiveIdType: "chat_id",
      apiBaseUrl: "https://feishu.test.local/",
      fetchImpl: fetchMock,
    });

    await adapter.sendCard(makeCard({ title: "First", body: "已记下 `hello` 和 **重点**" }));
    await adapter.sendCard(makeCard({ title: "Second", kind: "task" }), "oc_chat_2");

    expect(tokenCalls).toBe(1);
    expect(messageCalls).toHaveLength(2);
    expect(messageCalls[0]?.url).toBe(
      "https://feishu.test.local/open-apis/im/v1/messages?receive_id_type=chat_id",
    );
    expect(messageCalls[0]?.auth).toBe("Bearer cached-token-1");
    expect(messageCalls[0]?.body.msg_type).toBe("text");
    expect(JSON.parse(String(messageCalls[0]?.body.content))).toEqual({
      text: "已记下 hello 和 重点",
    });
    expect(messageCalls[1]?.body.receive_id).toBe("oc_chat_2");
    expect(messageCalls[1]?.body.msg_type).toBe("interactive");
    const cardPayload = JSON.parse(String(messageCalls[1]?.body.content)) as Record<
      string,
      unknown
    >;
    expect(cardPayload.header).toMatchObject({
      template: "purple",
      title: { tag: "plain_text", content: "Second" },
    });

    // Advance past 120s minus 10% buffer (108s)
    await vi.advanceTimersByTimeAsync(110_000);
    await adapter.sendCard(makeCard({ title: "Third" }));
    expect(tokenCalls).toBe(2);
    expect(messageCalls[2]?.auth).toBe("Bearer cached-token-2");
  });

  it("handles url_verification challenge and rejects mismatched verificationToken", async () => {
    const openAdapter = new FeishuAdapter({
      config: { appId: "cli_test", appSecret: "test-secret" },
      fetchImpl: async () => jsonResponse({ code: 0 }),
    });
    const openRes = await openAdapter.handleWebhookEvent({
      type: "url_verification",
      challenge: "chal-open",
    });
    expect(openRes).toEqual({ status: 200, body: { challenge: "chal-open" } });

    const verifiedAdapter = new FeishuAdapter({
      config: {
        appId: "cli_test",
        appSecret: "test-secret",
        verificationToken: "expected-vtoken",
      },
      fetchImpl: async () => jsonResponse({ code: 0 }),
    });
    const rejected = await verifiedAdapter.handleWebhookEvent({
      type: "url_verification",
      challenge: "chal-bad",
      token: "wrong-vtoken",
    });
    expect(rejected.status).toBe(401);

    const accepted = await verifiedAdapter.handleWebhookEvent({
      type: "url_verification",
      challenge: "chal-good",
      token: "expected-vtoken",
    });
    expect(accepted).toEqual({ status: 200, body: { challenge: "chal-good" } });
  });

  it("dispatches im.message.receive_v1 text messages and card action callbacks", async () => {
    const adapter = new FeishuAdapter({
      config: {
        appId: "cli_test",
        appSecret: "test-secret",
        verificationToken: "expected-vtoken",
      },
      fetchImpl: async () => jsonResponse({ code: 0 }),
    });

    const received: ChannelInboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });

    const badTokenRes = await adapter.handleWebhookEvent({
      header: {
        event_id: "evt-0",
        event_type: "im.message.receive_v1",
        token: "wrong-token",
      },
      event: {
        message: {
          message_id: "om_0",
          message_type: "text",
          content: JSON.stringify({ text: "blocked" }),
        },
      },
    });
    expect(badTokenRes.status).toBe(401);
    expect(received).toHaveLength(0);

    const textRes = await adapter.handleWebhookEvent({
      header: {
        event_id: "evt-1",
        event_type: "im.message.receive_v1",
        token: "expected-vtoken",
      },
      event: {
        sender: { sender_id: { open_id: "ou_sender_1" } },
        message: {
          message_id: "om_123",
          chat_id: "oc_chat_1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "ping from feishu" }),
          create_time: "1700000000000",
        },
      },
    });
    expect(textRes).toEqual({ status: 200, body: { ok: true } });

    const stickerRes = await adapter.handleWebhookEvent({
      header: {
        event_id: "evt-2",
        event_type: "im.message.receive_v1",
        token: "expected-vtoken",
      },
      event: {
        message: {
          message_id: "om_124",
          message_type: "sticker",
          content: JSON.stringify({ file_key: "stk_1" }),
        },
      },
    });
    expect(stickerRes).toEqual({ status: 200, body: { ok: true, ignored: true } });

    const actionRes = await adapter.handleWebhookEvent({
      header: {
        event_id: "evt-3",
        event_type: "card.action.trigger",
        token: "expected-vtoken",
      },
      event: {
        operator: { open_id: "ou_sender_2" },
        context: { open_chat_id: "oc_chat_1", open_message_id: "om_card_1" },
        action: { tag: "button", value: { command: "/approve task-7" } },
      },
    });
    expect(actionRes).toEqual({ status: 200, body: { ok: true } });

    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      id: "feishu-msg-om_123",
      channel: "feishu",
      senderId: "ou_sender_1",
      text: "ping from feishu",
      sessionId: "feishu:oc_chat_1",
    });
    expect(received[1]).toMatchObject({
      id: "feishu-action-evt-3",
      channel: "feishu",
      senderId: "ou_sender_2",
      text: "/approve task-7",
      sessionId: "feishu:oc_chat_1",
      metadata: { isCardAction: true },
    });
  });

  it("accepts null optional fields in Feishu receive payloads and deduplicates repeated message_id", async () => {
    let capturedDispatcher: FeishuEventDispatcher | null = null;
    const adapter = new FeishuAdapter({
      config: { appId: "cli_null_test", appSecret: "null-secret" },
      fetchImpl: async () => jsonResponse({ code: 0 }),
      wsClientFactory: () => ({
        start: async ({ eventDispatcher }) => {
          capturedDispatcher = eventDispatcher;
        },
        close: () => {},
      }),
    });

    const received: ChannelInboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });

    await adapter.start();
    const receiveHandler = (capturedDispatcher as unknown as FeishuEventDispatcher).handles.get(
      "im.message.receive_v1",
    );

    const payload = {
      event_id: "evt-null-1",
      sender: {
        sender_id: { open_id: "ou_real", user_id: null, union_id: null },
      },
      message: {
        message_id: "om_dup_1",
        chat_id: "oc_p2p_real",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hello with nulls" }),
        create_time: 1700000000000,
        mentions: null,
      },
    };

    await receiveHandler?.(payload);
    // Duplicate retry with same message_id must be ignored
    await receiveHandler?.({ ...payload, event_id: "evt-null-2" });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      id: "feishu-msg-om_dup_1",
      senderId: "ou_real",
      text: "hello with nulls",
      sessionId: "feishu:oc_p2p_real",
    });

    await adapter.stop();
  });

  it("connects via WebSocket by default, normalizes SDK events, strips mentions, tracks lastReceiveId, and closes cleanly", async () => {
    let capturedDispatcher: FeishuEventDispatcher | null = null;
    const startSpy = vi.fn(async (params: { eventDispatcher: FeishuEventDispatcher }) => {
      capturedDispatcher = params.eventDispatcher;
    });
    const closeSpy = vi.fn();
    const factoryCalls: Array<{ appId: string; appSecret: string; loggerLevel: number }> = [];

    const wsClientFactory: FeishuWsClientFactory = (params) => {
      factoryCalls.push(params);
      return {
        start: startSpy,
        close: closeSpy,
      };
    };

    const messageCalls: Array<Record<string, unknown>> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "ws-token-1", expire: 3600 });
      }
      if (url.includes("/open-apis/im/v1/messages")) {
        messageCalls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse({ code: 0, data: { message_id: "om_reply" } });
      }
      return jsonResponse({ code: 404, msg: "not found" }, 404);
    };

    const adapter = new FeishuAdapter({
      config: { appId: "cli_ws_test", appSecret: "ws-secret-never-log" },
      fetchImpl: fetchMock,
      apiBaseUrl: "https://feishu.test.local",
      wsClientFactory,
    });

    expect(adapter.getConnectionMode()).toBe("websocket");

    const received: ChannelInboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });

    await adapter.start();
    // Idempotent second start
    await adapter.start();
    expect(adapter.isRunning()).toBe(true);
    expect(factoryCalls).toHaveLength(1);
    expect(factoryCalls[0]).toMatchObject({
      appId: "cli_ws_test",
      appSecret: "ws-secret-never-log",
    });
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(capturedDispatcher).not.toBeNull();

    const handles = (capturedDispatcher as unknown as FeishuEventDispatcher).handles;
    const receiveHandler = handles.get("im.message.receive_v1");
    const cardActionHandler = handles.get("card.action.trigger");
    expect(typeof receiveHandler).toBe("function");
    expect(typeof cardActionHandler).toBe("function");

    // Unsupported non-text and empty/mention-only messages should be ignored gracefully
    await receiveHandler?.({
      event_id: "ws-evt-sticker",
      sender: { sender_id: { open_id: "ou_1" } },
      message: {
        message_id: "om_sticker",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "sticker",
        content: JSON.stringify({ file_key: "stk_1" }),
      },
    });
    await receiveHandler?.({
      event_id: "ws-evt-empty",
      sender: { sender_id: { open_id: "ou_1" } },
      message: {
        message_id: "om_empty",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1   " }),
        mentions: [{ key: "@_user_1" }],
      },
    });
    expect(received).toHaveLength(0);

    // Group chat text with @_user_1 mention prefix stripped
    await receiveHandler?.({
      event_id: "ws-evt-1",
      event_type: "im.message.receive_v1",
      sender: { sender_id: { open_id: "ou_group_user" } },
      message: {
        message_id: "om_ws_1",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 /tasks" }),
        create_time: "1700000001000",
        mentions: [{ key: "@_user_1" }],
      },
    });

    // sendCard without explicit receiveId or defaultReceiveId falls back to lastReceiveId
    // (messageCalls[0] is the friendly notice sent for ws-evt-sticker)
    expect(messageCalls[0]?.receive_id).toBe("oc_group_1");
    expect(String(messageCalls[0]?.content)).toContain("表情贴纸");
    await adapter.sendCard(makeCard({ title: "Fallback Reply" }));
    expect(messageCalls[1]?.receive_id).toBe("oc_group_1");

    // Card action trigger updates lastReceiveId and dispatches normalized message
    await cardActionHandler?.({
      event_id: "ws-act-1",
      operator: { open_id: "ou_clicker" },
      context: { open_chat_id: "oc_dm_2", open_message_id: "om_card_2" },
      action: { tag: "button", value: { command: "/approve task-42" } },
    });

    await adapter.sendCard(makeCard({ title: "Action Reply" }));
    expect(messageCalls[2]?.receive_id).toBe("oc_dm_2");

    // Explicit receiveId overrides lastReceiveId
    await adapter.sendCard(makeCard({ title: "Explicit Reply" }), "oc_explicit_9");
    expect(messageCalls[3]?.receive_id).toBe("oc_explicit_9");

    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      id: "feishu-msg-om_ws_1",
      channel: "feishu",
      senderId: "ou_group_user",
      text: "/tasks",
      sessionId: "feishu:oc_group_1",
      metadata: {
        eventType: "im.message.receive_v1",
        messageId: "om_ws_1",
        chatId: "oc_group_1",
        chatType: "group",
      },
    });
    expect(received[1]).toMatchObject({
      id: "feishu-action-ws-act-1",
      channel: "feishu",
      senderId: "ou_clicker",
      text: "/approve task-42",
      sessionId: "feishu:oc_dm_2",
      metadata: {
        isCardAction: true,
        chatId: "oc_dm_2",
        messageId: "om_card_2",
      },
    });

    await adapter.stop();
    expect(adapter.isRunning()).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledWith({ force: true });
  });

  it("does not start WSClient when connectionMode is explicitly webhook", async () => {
    const wsClientFactory = vi.fn<FeishuWsClientFactory>();
    const adapter = new FeishuAdapter({
      config: {
        appId: "cli_wh_test",
        appSecret: "wh-secret",
        connectionMode: "webhook",
      },
      fetchImpl: async () => jsonResponse({ code: 0 }),
      wsClientFactory,
    });

    expect(adapter.getConnectionMode()).toBe("webhook");
    await adapter.start();
    expect(adapter.isRunning()).toBe(true);
    expect(wsClientFactory).not.toHaveBeenCalled();
    await adapter.stop();
    expect(adapter.isRunning()).toBe(false);
  });

  it("prefers explicit receiveId over defaultReceiveId over lastReceiveId", async () => {
    const sentTargets: string[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok", expire: 3600 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { receive_id: string };
      sentTargets.push(body.receive_id);
      return jsonResponse({ code: 0, data: { message_id: "om_ok" } });
    };

    const adapter = new FeishuAdapter({
      config: {
        appId: "cli_prec",
        appSecret: "sec",
        connectionMode: "webhook",
        verificationToken: "wh-vtoken",
      },
      defaultReceiveId: "oc_default",
      apiBaseUrl: "https://feishu.test.local",
      fetchImpl: fetchMock,
    });

    await adapter.handleWebhookEvent({
      header: { event_id: "e1", event_type: "im.message.receive_v1", token: "wh-vtoken" },
      event: {
        sender: { sender_id: { open_id: "ou_1" } },
        message: {
          message_id: "m1",
          chat_id: "oc_last",
          message_type: "text",
          content: JSON.stringify({ text: "hello" }),
        },
      },
    });

    await adapter.sendCard(makeCard({ title: "Default wins over last" }));
    await adapter.sendCard(makeCard({ title: "Explicit wins over default" }), "oc_explicit");
    expect(sentTargets).toEqual(["oc_default", "oc_explicit"]);
  });

  it("routes open_id correctly, deduplicates card action eventId, logs non-text drops, and redacts secrets", async () => {
    const sentUrls: string[] = [];
    const sentTargets: string[] = [];
    const logs: string[] = [];
    const errors: string[] = [];
    let shouldLeakToken = false;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "super-cached-tok", expire: 3600 });
      }
      sentUrls.push(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as { receive_id: string };
      sentTargets.push(body.receive_id);
      if (shouldLeakToken) {
        return jsonResponse({
          code: 999,
          msg: "leak sec-app vtok-secret enc-secret super-cached-tok",
        });
      }
      return jsonResponse({ code: 0, data: { message_id: "om_ok" } });
    };

    const adapter = new FeishuAdapter({
      config: {
        appId: "cli_openid",
        appSecret: "sec-app",
        verificationToken: "vtok-secret",
        encryptKey: "enc-secret",
        connectionMode: "webhook",
      },
      receiveIdType: "open_id",
      apiBaseUrl: "https://feishu.test.local",
      fetchImpl: fetchMock,
      logger: (msg) => logs.push(msg),
      onError: (ctx, err) => errors.push(`${ctx}:${err instanceof Error ? err.message : err}`),
    });

    const received: ChannelInboundMessage[] = [];
    let resolveAsync!: () => void;
    const asyncGate = new Promise<void>((resolve) => {
      resolveAsync = resolve;
    });
    adapter.onMessage(async (msg) => {
      received.push(msg);
      await asyncGate;
    });

    // Reject webhook mode when verificationToken is unset
    const unverifiedWebhook = new FeishuAdapter({
      config: { appId: "cli_novt", appSecret: "sec", connectionMode: "webhook" },
      fetchImpl: fetchMock,
    });
    expect(
      (
        await unverifiedWebhook.handleWebhookEvent({
          type: "url_verification",
          challenge: "chal",
        })
      ).status,
    ).toBe(401);

    // Unsupported non-text message logs concisely without secrets
    await adapter.handleWebhookEvent({
      header: { event_id: "e-stk", event_type: "im.message.receive_v1", token: "vtok-secret" },
      event: {
        sender: { sender_id: { open_id: "ou_person_1" } },
        message: {
          message_id: "om_stk_1",
          chat_id: "oc_should_not_be_used",
          message_type: "sticker",
          content: JSON.stringify({ file_key: "stk_1" }),
        },
      },
    });
    expect(logs.some((l) => l.includes("sticker") && l.includes("om_stk_1"))).toBe(true);
    expect(logs.some((l) => l.includes("sec-app") || l.includes("vtok-secret"))).toBe(false);
    // open_id stored as lastReceiveId instead of chat_id
    expect(adapter.getLastReceiveId()).toBe("ou_person_1");

    // Async ACK returns 200 immediately while handler is still pending
    const actionPayload = {
      header: { event_id: "act-dup-1", event_type: "card.action.trigger", token: "vtok-secret" },
      event: {
        operator: { open_id: "ou_person_1" },
        context: { open_chat_id: "oc_chat_x", open_message_id: "om_card_x" },
        action: { tag: "button", value: { command: "/approve t-1" } },
      },
    };
    const res1 = await adapter.handleWebhookEvent(actionPayload);
    expect(res1).toEqual({ status: 200, body: { ok: true } });
    // Duplicate card action eventId must be ignored
    const res2 = await adapter.handleWebhookEvent(actionPayload);
    expect(res2).toEqual({ status: 200, body: { ok: true } });
    resolveAsync();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received).toHaveLength(1);

    // sendCard derives receive_id_type from target prefix
    // (the first async send is the friendly sticker notice to ou_person_1)
    const beforeSendCount = sentTargets.length;
    await adapter.sendCard(makeCard({ title: "To OpenId" }));
    await adapter.sendCard(makeCard({ title: "To ChatId" }), "oc_group_99");
    expect(sentTargets.slice(beforeSendCount)).toEqual(["ou_person_1", "oc_group_99"]);
    expect(sentUrls[beforeSendCount]).toContain("receive_id_type=open_id");
    expect(sentUrls[beforeSendCount + 1]).toContain("receive_id_type=chat_id");

    // Redacts all secrets in thrown sendCard errors
    shouldLeakToken = true;
    await expect(adapter.sendCard(makeCard({ title: "Leak Test" }))).rejects.toSatisfy(
      (err: unknown) => {
        if (!(err instanceof Error)) return false;
        return (
          !err.message.includes("sec-app") &&
          !err.message.includes("vtok-secret") &&
          !err.message.includes("enc-secret") &&
          !err.message.includes("super-cached-tok") &&
          err.message.includes("[REDACTED]")
        );
      },
    );
  });

  it("parses direct and locale-wrapped Feishu post payloads and image payloads", () => {
    const direct = parseFeishuPostContent({
      title: "  Bug Report  ",
      content: [
        [
          { tag: "text", text: "See " },
          { tag: "a", text: "docs", href: "https://example.com" },
          { tag: "text", text: " and ask " },
          { tag: "at", user_name: "Nano", user_id: "ou_nano" },
        ],
        [
          { tag: "img", image_key: "img_a" },
          { tag: "text", text: " " },
          { tag: "img", image_key: "img_b" },
          { tag: "img", image_key: "img_a" },
        ],
        [{ tag: "a", href: "https://fallback.example.com" }],
        [{ tag: "at", user_id: "ou_only" }],
      ],
    });
    expect(direct).toEqual({
      text: "Bug Report\nSee docs and ask Nano\nhttps://fallback.example.com\nou_only",
      imageKeys: ["img_a", "img_b"],
    });

    const localeWrapped = parseFeishuPostContent({
      en_us: {
        title: "English Title",
        content: [[{ tag: "text", text: "english body" }]],
      },
      zh_cn: {
        title: "中文标题",
        content: [
          [
            { tag: "text", text: "看图：" },
            { tag: "img", image_key: "img_zh_1" },
          ],
          [{ tag: "img", image_key: "img_zh_1" }],
        ],
      },
    });
    expect(localeWrapped).toEqual({
      text: "中文标题\n看图：",
      imageKeys: ["img_zh_1"],
    });

    expect(parseFeishuImageContent({ image_key: " img_solo " })).toEqual({
      imageKey: "img_solo",
    });
    expect(parseFeishuImageContent({})).toEqual({});
  });

  it("downloads post images to mediaDir and attaches base64 metadata", async () => {
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-feishu-post-media-"));
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const requestedUrls: string[] = [];

    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "media-tok", expire: 3600 });
      }
      if (url.includes("/open-apis/im/v1/messages/om_post_1/resources/img_key%2F1?type=image")) {
        return new Response(pngBytes, {
          status: 200,
          headers: { "content-type": "image/png; charset=binary" },
        });
      }
      return jsonResponse({ code: 404, msg: "not found" }, 404);
    };

    try {
      let capturedDispatcher: FeishuEventDispatcher | null = null;
      const adapter = new FeishuAdapter({
        config: { appId: "cli_media", appSecret: "sec-media" },
        apiBaseUrl: "https://feishu.test.local",
        mediaDir,
        fetchImpl: fetchMock,
        wsClientFactory: () => ({
          start: async ({ eventDispatcher }) => {
            capturedDispatcher = eventDispatcher;
          },
          close: () => {},
        }),
      });

      const received: ChannelInboundMessage[] = [];
      adapter.onMessage((msg) => {
        received.push(msg);
      });

      await adapter.start();
      const receiveHandler = (capturedDispatcher as unknown as FeishuEventDispatcher).handles.get(
        "im.message.receive_v1",
      );
      await receiveHandler?.({
        event_id: "evt-post-1",
        sender: { sender_id: { open_id: "ou_post" } },
        message: {
          message_id: "om_post_1",
          chat_id: "oc_post_1",
          chat_type: "group",
          message_type: "post",
          content: JSON.stringify({
            zh_cn: {
              title: "截图说明",
              content: [
                [{ tag: "text", text: "@_user_1 帮我看看这个报错" }],
                [{ tag: "img", image_key: "img_key/1" }],
              ],
            },
          }),
          mentions: [{ key: "@_user_1" }],
        },
      });

      expect(requestedUrls.some((u) => u.includes("/resources/img_key%2F1?type=image"))).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0]?.text).toBe("截图说明\n帮我看看这个报错");
      const images = received[0]?.metadata?.images as Array<{
        mimeType: string;
        data: string;
        localPath: string;
        name: string;
      }>;
      expect(images).toHaveLength(1);
      expect(images[0]?.mimeType).toBe("image/png");
      expect(images[0]?.data).toBe(pngBytes.toString("base64"));
      expect(images[0]?.name).toBe("img_key/1");
      expect(images[0]?.localPath).toBe(path.join(mediaDir, "om_post_1-img_key_1.png"));
      expect(fs.readFileSync(images[0]?.localPath ?? "")).toEqual(pngBytes);

      await adapter.stop();
    } finally {
      fs.rmSync(mediaDir, { recursive: true, force: true });
    }
  });

  it("delivers standalone image messages with default prompt text and metadata.images", async () => {
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-feishu-img-media-"));
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "img-tok", expire: 3600 });
      }
      if (url.includes("/open-apis/im/v1/messages/om_img_solo/resources/img_solo?type=image")) {
        return new Response(jpegBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return jsonResponse({ code: 404, msg: "not found" }, 404);
    };

    try {
      let capturedDispatcher: FeishuEventDispatcher | null = null;
      const adapter = new FeishuAdapter({
        config: { appId: "cli_img", appSecret: "sec-img" },
        apiBaseUrl: "https://feishu.test.local",
        mediaDir,
        fetchImpl: fetchMock,
        wsClientFactory: () => ({
          start: async ({ eventDispatcher }) => {
            capturedDispatcher = eventDispatcher;
          },
          close: () => {},
        }),
      });

      const received: ChannelInboundMessage[] = [];
      adapter.onMessage((msg) => {
        received.push(msg);
      });

      await adapter.start();
      const receiveHandler = (capturedDispatcher as unknown as FeishuEventDispatcher).handles.get(
        "im.message.receive_v1",
      );
      await receiveHandler?.({
        event_id: "evt-img-solo",
        sender: { sender_id: { open_id: "ou_img" } },
        message: {
          message_id: "om_img_solo",
          chat_id: "oc_img_1",
          chat_type: "p2p",
          message_type: "image",
          content: JSON.stringify({ image_key: "img_solo" }),
        },
      });

      expect(received).toHaveLength(1);
      expect(received[0]?.text).toBe("（用户发送了一张图片，请结合图片内容回复或处理）");
      const images = received[0]?.metadata?.images as Array<{
        mimeType: string;
        data: string;
        localPath: string;
        name: string;
      }>;
      expect(images).toHaveLength(1);
      expect(images[0]?.mimeType).toBe("image/jpeg");
      expect(images[0]?.data).toBe(jpegBytes.toString("base64"));
      expect(images[0]?.localPath).toBe(path.join(mediaDir, "om_img_solo-img_solo.jpg"));

      await adapter.stop();
    } finally {
      fs.rmSync(mediaDir, { recursive: true, force: true });
    }
  });

  it("keeps delivering post text with a failure note when image download returns HTTP 403", async () => {
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-feishu-403-media-"));
    const logs: string[] = [];

    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok-403-secret", expire: 3600 });
      }
      return jsonResponse({ code: 230001, msg: "no permission tok-403-secret" }, 403);
    };

    try {
      let capturedDispatcher: FeishuEventDispatcher | null = null;
      const adapter = new FeishuAdapter({
        config: { appId: "cli_403", appSecret: "sec-403" },
        apiBaseUrl: "https://feishu.test.local",
        mediaDir,
        fetchImpl: fetchMock,
        logger: (msg) => logs.push(msg),
        wsClientFactory: () => ({
          start: async ({ eventDispatcher }) => {
            capturedDispatcher = eventDispatcher;
          },
          close: () => {},
        }),
      });

      const received: ChannelInboundMessage[] = [];
      adapter.onMessage((msg) => {
        received.push(msg);
      });

      await adapter.start();
      const receiveHandler = (capturedDispatcher as unknown as FeishuEventDispatcher).handles.get(
        "im.message.receive_v1",
      );
      await receiveHandler?.({
        event_id: "evt-post-403",
        sender: { sender_id: { open_id: "ou_403" } },
        message: {
          message_id: "om_post_403",
          chat_id: "oc_403",
          chat_type: "p2p",
          message_type: "post",
          content: JSON.stringify({
            content: [
              [{ tag: "text", text: "请看这张图" }],
              [{ tag: "img", image_key: "img_denied" }],
            ],
          }),
        },
      });

      expect(received).toHaveLength(1);
      expect(received[0]?.text).toBe(
        "请看这张图\n(注: 有 1 张图片下载失败，可能缺少飞书 im:resource 权限)",
      );
      expect(received[0]?.metadata?.images).toBeUndefined();
      expect(logs.some((l) => l.includes("403") && l.includes("img_denied"))).toBe(true);
      expect(logs.some((l) => l.includes("tok-403-secret"))).toBe(false);

      await adapter.stop();
    } finally {
      fs.rmSync(mediaDir, { recursive: true, force: true });
    }
  });

  it("mounts /webhooks/feishu only in webhook mode and falls back to lastReceiveId in broadcastToIm", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-daemon-feishu-mode-"));
    const wsSock = path.join(testSocketDir, `pa-fwsm-${process.pid}-${Date.now()}.sock`);
    const whSock = path.join(testSocketDir, `pa-fwhm-${process.pid}-${Date.now() + 1}.sock`);
    const l0Dir = path.join(tmpDir, "data", "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nTest", "utf8");

    const wsSentTargets: string[] = [];
    const wsFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok", expire: 3600 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { receive_id: string };
      wsSentTargets.push(body.receive_id);
      return jsonResponse({ code: 0, data: { message_id: "om_1" } });
    };

    const wsRuntime = await createDaemonRuntime({
      dataDir: path.join(tmpDir, "data"),
      socketPath: wsSock,
      webhookHost: "127.0.0.1",
      webhookPort: 0,
      webhookSecret: "test-webhook-secret-1234567890",
      startImAdapters: false,
      feishu: {
        appId: "cli_ws_mode",
        appSecret: "sec-ws",
        connectionMode: "websocket",
        apiBaseUrl: "https://feishu.test.local",
        fetchImpl: wsFetch,
        wsClientFactory: () => ({ start: async () => {}, close: () => {} }),
      },
    });

    const whRuntime = await createDaemonRuntime({
      dataDir: path.join(tmpDir, "data-wh"),
      l0Dir,
      socketPath: whSock,
      webhookHost: "127.0.0.1",
      webhookPort: 0,
      webhookSecret: "test-webhook-secret-1234567890",
      startImAdapters: false,
      feishu: {
        appId: "cli_wh_mode",
        appSecret: "sec-wh",
        verificationToken: "vt-wh",
        connectionMode: "webhook",
        apiBaseUrl: "https://feishu.test.local",
        fetchImpl: wsFetch,
      },
    });

    try {
      const wsAddr = wsRuntime.webhookAddress;
      const whAddr = whRuntime.webhookAddress;
      expect(wsAddr).not.toBeNull();
      expect(whAddr).not.toBeNull();

      // WebSocket mode must NOT expose /webhooks/feishu
      const wsWhRes = await fetch(`http://${wsAddr?.host}:${wsAddr?.port}/webhooks/feishu`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "url_verification", challenge: "no" }),
      });
      expect(wsWhRes.status).toBe(404);

      // Webhook mode mounts /webhooks/feishu and enforces verificationToken
      const whWhRes = await fetch(`http://${whAddr?.host}:${whAddr?.port}/webhooks/feishu`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "url_verification", challenge: "yes", token: "vt-wh" }),
      });
      expect(whWhRes.status).toBe(200);
      expect(await whWhRes.json()).toEqual({ challenge: "yes" });

      // Seed lastReceiveId without defaultReceiveId and trigger a blocked heartbeat to verify broadcastToIm fallback
      await wsRuntime.feishu?.handleWebhookEvent({
        header: { event_id: "e-fb", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_fb" } },
          message: {
            message_id: "om_fb",
            chat_id: "oc_fallback_broadcast",
            message_type: "text",
            content: JSON.stringify({ text: "/tasks" }),
          },
        },
      });
      wsSentTargets.length = 0;

      // Dispatch a task that fails so heartbeat surfaces it over IM via lastReceiveId
      wsRuntime.supervisor.registerRunner("headless", {
        async execute(spec) {
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "failed",
            summary: "failed for heartbeat",
            artifacts: [],
            verification: { passed: false, evidence: "boom" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });
      await wsRuntime.supervisor.dispatch({
        taskId: "hb-fail-1",
        workerKind: "headless",
        goal: "Fail for heartbeat",
        instructions: "fail",
      });
      await wsRuntime.supervisor.waitForTask("hb-fail-1");
      wsRuntime.cronScheduler.addJob({
        name: "hb-check-failed",
        scheduleExpr: "every:1m",
        actionKind: "heartbeat",
        payload: { message: "failed-task-alert" },
        now: new Date(Date.now() - 120_000),
      });
      await wsRuntime.cronScheduler.tick(new Date());
      expect(wsSentTargets).toContain("oc_fallback_broadcast");
    } finally {
      await wsRuntime.stop();
      await whRuntime.stop();
      for (const sock of [wsSock, whSock]) {
        if (fs.existsSync(sock)) {
          fs.rmSync(sock, { force: true });
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("wires daemon Feishu WebSocket startup, startImAdapters=false, and originating chatId replies", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-daemon-feishu-ws-"));
    const sockPath = path.join(testSocketDir, `pa-fws-${process.pid}-${Date.now()}.sock`);
    const l0Dir = path.join(tmpDir, "data", "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nTest", "utf8");

    const wsStart = vi.fn(async (_params: { eventDispatcher: FeishuEventDispatcher }) => {});
    const wsClose = vi.fn();
    const sentTargets: string[] = [];

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "d-tok", expire: 3600 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { receive_id: string };
      sentTargets.push(body.receive_id);
      return jsonResponse({ code: 0, data: { message_id: "om_d" } });
    };

    const runtime = await createDaemonRuntime({
      dataDir: path.join(tmpDir, "data"),
      socketPath: sockPath,
      startImAdapters: false,
      feishu: {
        appId: "cli_daemon_test",
        appSecret: "daemon-secret",
        apiBaseUrl: "https://feishu.test.local",
        fetchImpl: fetchMock,
        wsClientFactory: () => ({ start: wsStart, close: wsClose }),
      },
    });

    try {
      expect(runtime.feishu).not.toBeNull();
      expect(runtime.feishu?.getConnectionMode()).toBe("websocket");
      expect(wsStart).not.toHaveBeenCalled();

      // Verify daemon passes chatId extracted from sessionId when metadata.chatId is absent
      await runtime.feishu?.handleWebhookEvent({
        header: { event_id: "e-d1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_d1" } },
          message: {
            message_id: "om_d1",
            chat_id: "oc_origin_7",
            message_type: "text",
            content: JSON.stringify({ text: "/tasks" }),
          },
        },
      });
      expect(sentTargets).toEqual(["oc_origin_7"]);
    } finally {
      await runtime.stop();
      if (fs.existsSync(sockPath)) {
        fs.rmSync(sockPath, { force: true });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("suppresses Memory Provenance cards on Feishu IM while sending plain-text dialogue replies", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-daemon-feishu-quiet-"));
    const sockPath = path.join(testSocketDir, `pa-fq-${process.pid}-${Date.now()}.sock`);
    const l0Dir = path.join(tmpDir, "data", "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nNano", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nTest", "utf8");

    const prevKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-key-quiet";
    const sentMessages: Array<{ msgType: string; content: string }> = [];
    const emittedCards: LayeredCard[] = [];

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "q-tok", expire: 3600 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        msg_type: string;
        content: string;
      };
      sentMessages.push({ msgType: body.msg_type, content: body.content });
      return jsonResponse({ code: 0, data: { message_id: "om_q" } });
    };

    const runtime = await createDaemonRuntime({
      dataDir: path.join(tmpDir, "data"),
      socketPath: sockPath,
      startImAdapters: false,
      onCard: (card) => emittedCards.push(card),
      feishu: {
        appId: "cli_daemon_quiet",
        appSecret: "daemon-secret",
        apiBaseUrl: "https://feishu.test.local",
        fetchImpl: fetchMock,
        wsClientFactory: () => ({ start: vi.fn(async () => {}), close: vi.fn() }),
      },
    });

    try {
      const dialogueCard = makeCard({
        kind: "dialogue",
        title: "Router Reply",
        body: "好的，有结果我会直接告诉你。",
      });
      const provenanceCard = makeCard({
        id: "card-prov",
        kind: "memory",
        title: "Memory Provenance",
        body: "Grounded on 1 memory reference(s).",
        provenance: [
          {
            layer: "L1_SLOT",
            refId: "pending.tasks.notify_user",
            label: "notify_user",
            timestamp: "2026-12-19T12:00:00.000Z",
          },
        ],
      });
      const quietRouter = runtime.routerPool.getOrCreate("feishu:oc_quiet_1:main").router;
      vi.spyOn(quietRouter, "handleMessage").mockImplementationOnce(async () => {
        emittedCards.push(dialogueCard, provenanceCard);
        return {
          reply: dialogueCard.body,
          cards: [dialogueCard, provenanceCard],
          provenance: provenanceCard.provenance,
          dispatchedTaskIds: [],
          systemPromptPrefix: "",
          systemPrompt: "",
          l0Sha256: "test-sha256",
        };
      });

      await runtime.feishu?.handleWebhookEvent({
        header: { event_id: "e-q1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_q1" } },
          message: {
            message_id: "om_q1",
            chat_id: "oc_quiet_1",
            message_type: "text",
            content: JSON.stringify({ text: "以后有结果告诉我" }),
          },
        },
      });

      expect(emittedCards.some((c) => c.title === "Memory Provenance")).toBe(true);
      expect(sentMessages).toEqual([
        {
          msgType: "text",
          content: JSON.stringify({ text: "好的，有结果我会直接告诉你。" }),
        },
      ]);
    } finally {
      if (prevKey === undefined) {
        delete process.env.DEEPSEEK_API_KEY;
      } else {
        process.env.DEEPSEEK_API_KEY = prevKey;
      }
      await runtime.stop();
      if (fs.existsSync(sockPath)) {
        fs.rmSync(sockPath, { force: true });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("decrypts AES-256-CBC encrypted webhook events, returns 401 without encryptKey, and returns 400 on bad ciphertext or wrong key", async () => {
    const encryptKey = "feishu-encrypt-secret-key-xyz";
    const verificationToken = "feishu-vtoken-encrypted";
    const errors: string[] = [];

    const adapter = new FeishuAdapter({
      config: {
        appId: "cli_enc",
        appSecret: "sec-enc",
        connectionMode: "webhook",
        verificationToken,
        encryptKey,
      },
      fetchImpl: async () => jsonResponse({ code: 0 }),
      onError: (ctx, err) => errors.push(`${ctx}:${err instanceof Error ? err.message : err}`),
    });

    const received: ChannelInboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });

    // 1. Valid encrypted url_verification challenge
    const encryptedChallenge = encryptFeishuTestPayload(
      { type: "url_verification", challenge: "chal-enc-ok", token: verificationToken },
      encryptKey,
    );
    const chalRes = await adapter.handleWebhookEvent({ encrypt: encryptedChallenge });
    expect(chalRes).toEqual({ status: 200, body: { challenge: "chal-enc-ok" } });

    // 2. Valid encrypted im.message.receive_v1 event
    const encryptedMsg = encryptFeishuTestPayload(
      {
        header: {
          event_id: "evt-enc-1",
          event_type: "im.message.receive_v1",
          token: verificationToken,
        },
        event: {
          sender: { sender_id: { open_id: "ou_enc_1" } },
          message: {
            message_id: "om_enc_1",
            chat_id: "oc_enc_1",
            message_type: "text",
            content: JSON.stringify({ text: "hello encrypted" }),
          },
        },
      },
      encryptKey,
    );
    const msgRes = await adapter.handleWebhookEvent({ encrypt: encryptedMsg });
    expect(msgRes).toEqual({ status: 200, body: { ok: true } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      id: "feishu-msg-om_enc_1",
      text: "hello encrypted",
      senderId: "ou_enc_1",
    });

    // 3. Valid encrypted payload with wrong verificationToken inside -> 401
    const badInnerToken = encryptFeishuTestPayload(
      { type: "url_verification", challenge: "chal-bad", token: "wrong-inner-token" },
      encryptKey,
    );
    expect((await adapter.handleWebhookEvent({ encrypt: badInnerToken })).status).toBe(401);

    // 4. Encrypted payload when encryptKey is NOT configured -> 401 (no secret leaked)
    const noKeyAdapter = new FeishuAdapter({
      config: {
        appId: "cli_no_enc",
        appSecret: "sec-no-enc",
        connectionMode: "webhook",
        verificationToken,
      },
      fetchImpl: async () => jsonResponse({ code: 0 }),
    });
    const noKeyRes = await noKeyAdapter.handleWebhookEvent({ encrypt: encryptedChallenge });
    expect(noKeyRes.status).toBe(401);
    expect(JSON.stringify(noKeyRes.body)).not.toContain(encryptKey);

    // 5. Wrong key -> 400 with redacted error
    const wrongKeyCipher = encryptFeishuTestPayload(
      { type: "url_verification", challenge: "chal-wrong", token: verificationToken },
      "different-encrypt-key",
    );
    const wrongKeyRes = await adapter.handleWebhookEvent({ encrypt: wrongKeyCipher });
    expect(wrongKeyRes.status).toBe(400);

    // 6. Corrupted ciphertext & short buffer (< 16 bytes) -> 400
    const shortRes = await adapter.handleWebhookEvent({
      encrypt: Buffer.from("short").toString("base64"),
    });
    expect(shortRes.status).toBe(400);
    const corruptRes = await adapter.handleWebhookEvent({
      encrypt: Buffer.alloc(32, 0xaa).toString("base64"),
    });
    expect(corruptRes.status).toBe(400);

    expect(errors.length).toBeGreaterThanOrEqual(3);
    expect(errors.every((e) => !e.includes(encryptKey))).toBe(true);
  });

  it("wires custom feishu.webhookPath in createDaemonRuntime", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-daemon-feishu-path-"));
    const sockPath = path.join(testSocketDir, `pa-fpath-${process.pid}-${Date.now()}.sock`);
    const l0Dir = path.join(tmpDir, "data", "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nTest", "utf8");

    const runtime = await createDaemonRuntime({
      dataDir: path.join(tmpDir, "data"),
      socketPath: sockPath,
      webhookHost: "127.0.0.1",
      webhookPort: 0,
      webhookSecret: "test-webhook-secret-path-12345",
      startImAdapters: false,
      feishu: {
        appId: "cli_custom_path",
        appSecret: "sec-path",
        verificationToken: "vt-custom-path",
        webhookPath: "hooks/feishu-custom/",
        connectionMode: "webhook",
        fetchImpl: async () => jsonResponse({ code: 0 }),
      },
    });

    try {
      const addr = runtime.webhookAddress;
      expect(addr).not.toBeNull();
      const baseUrl = `http://${addr?.host}:${addr?.port}`;

      // Default path must return 404 when custom webhookPath is configured
      const defaultRes = await fetch(`${baseUrl}/webhooks/feishu`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "url_verification",
          challenge: "no",
          token: "vt-custom-path",
        }),
      });
      expect(defaultRes.status).toBe(404);

      // Normalized custom path routes properly
      const customRes = await fetch(`${baseUrl}/hooks/feishu-custom`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "url_verification",
          challenge: "yes-custom",
          token: "vt-custom-path",
        }),
      });
      expect(customRes.status).toBe(200);
      expect(await customRes.json()).toEqual({ challenge: "yes-custom" });
    } finally {
      await runtime.stop();
      if (fs.existsSync(sockPath)) {
        fs.rmSync(sockPath, { force: true });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports sendCardWithId and PATCH updateCard with token caching and secret redaction", async () => {
    const calls: Array<{
      url: string;
      method: string;
      auth: string;
      contentType: string;
      body: Record<string, unknown>;
    }> = [];

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({
          code: 0,
          tenant_access_token: "secret-patch-token-xyz",
          expire: 3600,
        });
      }
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization") ?? "",
        contentType: headers.get("content-type") ?? "",
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      if (init?.method === "POST") {
        return jsonResponse({ code: 0, data: { message_id: "om_progress_123" } });
      }
      return jsonResponse({ code: 0, data: { message_id: "om_progress_123" } });
    };

    const adapter = new FeishuAdapter({
      config: { appId: "cli_patch_test", appSecret: "super-secret-feishu-val" },
      defaultReceiveId: "oc_chat_patch",
      apiBaseUrl: "https://feishu.test.local",
      fetchImpl: fetchMock,
    });

    const msgId = await adapter.sendCardWithId(
      makeCard({
        kind: "task",
        title: "正在处理 · 代码助手",
        body: "**任务**\n运行测试",
        status: "running",
      }),
    );
    expect(msgId).toBe("om_progress_123");

    await adapter.updateCard(
      "om_progress_123",
      makeCard({
        kind: "task",
        title: "已完成 · 代码助手",
        body: "**任务**\n运行测试\n\n**结果**\n全部通过",
        status: "completed",
      }),
    );

    expect(calls).toHaveLength(2);
    expect(calls[1]?.method).toBe("PATCH");
    expect(calls[1]?.url).toBe(
      "https://feishu.test.local/open-apis/im/v1/messages/om_progress_123",
    );
    expect(calls[1]?.auth).toBe("Bearer secret-patch-token-xyz");
    expect(calls[1]?.contentType).toBe("application/json; charset=utf-8");
    const patchContent = JSON.parse(String(calls[1]?.body.content)) as Record<string, unknown>;
    expect(patchContent.header).toMatchObject({
      template: "purple",
      title: { tag: "plain_text", content: "已完成 · 代码助手 (completed)" },
    });

    // Missing data.message_id returns undefined cleanly
    const noIdAdapter = new FeishuAdapter({
      config: { appId: "cli_noid", appSecret: "sec-noid" },
      defaultReceiveId: "oc_chat_noid",
      fetchImpl: async (input) => {
        if (String(input).endsWith("/tenant_access_token/internal")) {
          return jsonResponse({ code: 0, tenant_access_token: "tok-noid", expire: 3600 });
        }
        return jsonResponse({ code: 0 });
      },
    });
    expect(await noIdAdapter.sendCardWithId(makeCard({ kind: "task" }))).toBeUndefined();

    // Redact secrets on updateCard network, invalid JSON, and API errors
    const errAdapter = new FeishuAdapter({
      config: { appId: "cli_err", appSecret: "my-secret-app-key" },
      fetchImpl: async (input, init) => {
        if (String(input).endsWith("/tenant_access_token/internal")) {
          return jsonResponse({
            code: 0,
            tenant_access_token: "my-secret-bearer-tok",
            expire: 3600,
          });
        }
        if (init?.method === "PATCH") {
          throw new Error("boom with my-secret-app-key and my-secret-bearer-tok");
        }
        return jsonResponse({ code: 0 });
      },
    });
    await expect(errAdapter.updateCard("om_1", makeCard({ kind: "task" }))).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("Feishu updateCard request failed:") &&
        !err.message.includes("my-secret-app-key") &&
        !err.message.includes("my-secret-bearer-tok") &&
        err.message.includes("[REDACTED]"),
    );

    const apiErrAdapter = new FeishuAdapter({
      config: { appId: "cli_err2", appSecret: "api-secret-xyz" },
      fetchImpl: async (input) => {
        if (String(input).endsWith("/tenant_access_token/internal")) {
          return jsonResponse({ code: 0, tenant_access_token: "api-tok-xyz", expire: 3600 });
        }
        return jsonResponse({ code: 230001, msg: "denied for api-secret-xyz / api-tok-xyz" });
      },
    });
    await expect(apiErrAdapter.updateCard("om_2", makeCard({ kind: "task" }))).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("Feishu updateCard failed:") &&
        !err.message.includes("api-secret-xyz") &&
        !err.message.includes("api-tok-xyz"),
    );
  });

  it("guards against empty plain-text/card payloads and includes redacted truncated HTTP 400 body details", async () => {
    const emptyInteractive = formatFeishuInteractiveCard(
      makeCard({ kind: "task", title: "空任务标题", body: "   \n  " }),
    );
    expect((emptyInteractive.body as { elements: unknown[] }).elements).toEqual([
      { tag: "markdown", content: "空任务标题" },
    ]);

    const totallyEmptyInteractive = formatFeishuInteractiveCard(
      makeCard({ kind: "task", title: "   ", body: "" }),
    );
    expect((totallyEmptyInteractive.body as { elements: unknown[] }).elements).toEqual([
      { tag: "markdown", content: "…" },
    ]);

    const sentPayloads: Array<{ msgType: string; content: string }> = [];
    let nextHttpError: { status: number; body: string } | null = null;
    const fetchMock: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({
          code: 0,
          tenant_access_token: "http400-cached-tok",
          expire: 3600,
        });
      }
      if (nextHttpError) {
        return new Response(nextHttpError.body, {
          status: nextHttpError.status,
          headers: { "content-type": "application/json" },
        });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        msg_type: string;
        content: string;
      };
      sentPayloads.push({ msgType: parsed.msg_type, content: parsed.content });
      return jsonResponse({ code: 0, data: { message_id: "om_guard_1" } });
    };

    const adapter = new FeishuAdapter({
      config: {
        appId: "cli_guard",
        appSecret: "guard-app-secret",
        verificationToken: "guard-vtok",
        encryptKey: "guard-enc-key",
      },
      defaultReceiveId: "oc_guard",
      apiBaseUrl: "https://feishu.test.local",
      fetchImpl: fetchMock,
    });

    await adapter.sendCardWithId(
      makeCard({ kind: "dialogue", title: "标题兜底", body: "```  \n```" }),
    );
    await adapter.sendCardWithId(makeCard({ kind: "dialogue", title: "  ", body: "" }));
    expect(sentPayloads).toEqual([
      { msgType: "text", content: JSON.stringify({ text: "标题兜底" }) },
      { msgType: "text", content: JSON.stringify({ text: "（空回复）" }) },
    ]);

    const longBody = `{"code":230001,\n  "msg":"bad field guard-app-secret http400-cached-tok ${"x".repeat(320)}"}`;
    nextHttpError = { status: 400, body: longBody };
    await expect(adapter.sendCardWithId(makeCard({ kind: "task", body: "hi" }))).rejects.toSatisfy(
      (err: unknown) => {
        if (!(err instanceof Error)) return false;
        const prefix = "Feishu sendCard HTTP 400: ";
        if (!err.message.startsWith(prefix)) return false;
        const detail = err.message.slice(prefix.length);
        return (
          detail.length <= 240 &&
          !detail.includes("\n") &&
          !detail.includes("guard-app-secret") &&
          !detail.includes("http400-cached-tok") &&
          detail.includes("[REDACTED]")
        );
      },
    );

    await expect(
      adapter.updateCard("om_guard_1", makeCard({ kind: "task", body: "hi" })),
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof Error)) return false;
      const prefix = "Feishu updateCard HTTP 400: ";
      if (!err.message.startsWith(prefix)) return false;
      const detail = err.message.slice(prefix.length);
      return (
        detail.length <= 240 &&
        !detail.includes("guard-app-secret") &&
        !detail.includes("http400-cached-tok") &&
        detail.includes("[REDACTED]")
      );
    });

    nextHttpError = { status: 400, body: "   " };
    await expect(adapter.sendCardWithId(makeCard({ kind: "task", body: "hi" }))).rejects.toThrow(
      /^Feishu sendCard HTTP 400$/,
    );
  });

  it("suppresses provenance, intermediate state, duplicate exit, and fast headless success cards on IM while preserving onCard and failed/blocked delivery", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-daemon-presence-filter-"));
    const sockPath = path.join(testSocketDir, `pa-pf-${process.pid}-${Date.now()}.sock`);
    const l0Dir = path.join(tmpDir, "data", "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nNano", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nTest", "utf8");

    // Deterministic mock backend: worker-completion callbacks never touch the real LLM
    // network. A fake env key previously made the failed-headless step hit the real
    // DeepSeek backend and time out; throwing here exercises the deterministic fallback
    // path (buildWorkerCompletionFallbackCard) instead.
    const routerBackend: RouterModelBackend = {
      async runTurn() {
        throw new Error("mock router backend offline (deterministic)");
      },
    };
    const feishuPosts: Array<{ msgType: string; content: string }> = [];
    const feishuPatches: Array<{ url: string; content: string }> = [];
    const emittedCards: LayeredCard[] = [];
    let msgSeq = 0;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "pf-tok", expire: 3600 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        msg_type?: string;
        content: string;
      };
      if (init?.method === "PATCH") {
        feishuPatches.push({ url, content: body.content });
        return jsonResponse({ code: 0, data: { message_id: "om_pf" } });
      }
      msgSeq += 1;
      feishuPosts.push({ msgType: body.msg_type ?? "interactive", content: body.content });
      return jsonResponse({ code: 0, data: { message_id: `om_pf_${msgSeq}` } });
    };

    const runtime = await createDaemonRuntime({
      dataDir: path.join(tmpDir, "data"),
      socketPath: sockPath,
      startImAdapters: false,
      routerBackend,
      onCard: (card) => emittedCards.push(card),
      feishu: {
        appId: "cli_presence_filter",
        appSecret: "sec_presence_filter",
        defaultReceiveId: "oc_presence_filter",
        apiBaseUrl: "https://feishu.test.local",
        fetchImpl: fetchMock,
      },
    });

    const waitForCondition = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    try {
      // 1. Suppresses Memory Provenance, Worker Receipt Provenance, and 已记录 on inbound reply
      const dialogueCard = makeCard({ kind: "dialogue", title: "Reply", body: "处理好了" });
      const memProv = makeCard({
        id: "m-1",
        kind: "memory",
        title: "Memory Provenance",
        body: "m1",
      });
      const workerProv = makeCard({
        id: "m-2",
        kind: "memory",
        title: "Worker Receipt Provenance",
        body: "m2",
      });
      const recordedCard = makeCard({
        id: "m-3",
        kind: "memory",
        title: "已记录",
        body: "保存了任务记录",
      });
      const presenceRouter = runtime.routerPool.getOrCreate(
        "feishu:oc_presence_filter:main",
      ).router;
      vi.spyOn(presenceRouter, "handleMessage").mockImplementationOnce(async () => ({
        reply: dialogueCard.body,
        cards: [dialogueCard, memProv, workerProv, recordedCard],
        provenance: [],
        dispatchedTaskIds: [],
        systemPromptPrefix: "",
        systemPrompt: "",
        l0Sha256: "sha",
      }));

      await runtime.feishu?.handleWebhookEvent({
        header: { event_id: "e-pf-1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_pf" } },
          message: {
            message_id: "om_pf_in_1",
            chat_id: "oc_presence_filter",
            message_type: "text",
            content: JSON.stringify({ text: "test filter" }),
          },
        },
      });
      expect(feishuPosts).toHaveLength(1);
      expect(feishuPosts[0]).toEqual({
        msgType: "text",
        content: JSON.stringify({ text: "处理好了" }),
      });

      // 2. Fast successful headless task -> 0 progress cards, 0 IM state/exit/provenance cards, but onCard still gets them
      feishuPosts.length = 0;
      feishuPatches.length = 0;
      emittedCards.length = 0;
      runtime.supervisor.registerRunner("headless", {
        async execute(spec, ctx) {
          ctx.emitProgress("output", "quick output");
          if (spec.taskId === "hd-fast-ok") {
            return {
              taskId: spec.taskId,
              workerKind: spec.workerKind,
              status: "completed",
              summary: "Headless command completed (exit 0): fast ok",
              artifacts: [],
              verification: { passed: true, evidence: "fast ok" },
              fileTrails: [],
              nextActions: [],
            };
          }
          if (spec.taskId === "hd-fast-fail") {
            return {
              taskId: spec.taskId,
              workerKind: spec.workerKind,
              status: "failed",
              summary: "Headless command failed (exit 1): boom",
              artifacts: [],
              verification: { passed: false, evidence: "boom" },
              fileTrails: [],
              nextActions: [],
            };
          }
          ctx.emitBlock({
            blockKind: "approval_required",
            reason: "需要批准危险操作",
            resumeHint: `/approve ${spec.taskId}`,
          });
          await ctx.waitForResume();
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "approved ok",
            artifacts: [],
            verification: { passed: true, evidence: "ok" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.supervisor.dispatch({
        taskId: "hd-fast-ok",
        workerKind: "headless",
        goal: "Quick check",
        instructions: "echo ok",
      });
      await runtime.supervisor.waitForTask("hd-fast-ok");
      await waitForCondition(
        () => emittedCards.some((c) => c.taskId === "hd-fast-ok" && c.kind === "memory"),
        "onCard receives receipt provenance card",
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(emittedCards.some((c) => c.taskId === "hd-fast-ok" && c.kind === "task")).toBe(true);
      expect(feishuPosts).toHaveLength(0);
      expect(feishuPatches).toHaveLength(0);

      // 3. Fast failed headless task (no live card) DOES surface on IM (without 已记录 provenance)
      await runtime.supervisor.dispatch({
        taskId: "hd-fast-fail",
        workerKind: "headless",
        goal: "Failing check",
        instructions: "exit 1",
      });
      await runtime.supervisor.waitForTask("hd-fast-fail");
      await waitForCondition(
        () => feishuPosts.some((p) => p.content.includes("boom")),
        "failed headless task surfaces on IM",
      );
      expect(feishuPosts.some((p) => p.content.includes("已记录"))).toBe(false);

      // 4. Blocked headless task surfaces on IM immediately
      feishuPosts.length = 0;
      await runtime.supervisor.dispatch({
        taskId: "hd-block-ok",
        workerKind: "headless",
        goal: "Dangerous check",
        instructions: "block",
      });
      await waitForCondition(
        () => feishuPosts.some((p) => p.content.includes("需要批准危险操作")),
        "blocked headless task surfaces on IM",
      );
      runtime.supervisor.resumeTask("hd-block-ok", { approved: true });
      await runtime.supervisor.waitForTask("hd-block-ok");

      // 5. Pi task with progress -> single POST + PATCH, duplicate verifyReceipt exit card suppressed on IM
      feishuPosts.length = 0;
      feishuPatches.length = 0;
      runtime.supervisor.registerRunner("pi", {
        async execute(spec, ctx) {
          ctx.emitProgress("thinking", "规划代码修改");
          ctx.emitProgress("tool", "编辑文件");
          ctx.emitProgress("output", "构建通过");
          await new Promise((resolve) => setTimeout(resolve, 40));
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "代码修改已完成",
            artifacts: [],
            verification: { passed: true, evidence: "tests green" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });
      await runtime.supervisor.dispatch({
        taskId: "pi-live-1",
        workerKind: "pi",
        goal: "重构登录模块",
        instructions: "refactor",
      });
      await runtime.supervisor.waitForTask("pi-live-1");
      await waitForCondition(
        () => feishuPatches.some((p) => p.content.includes("已完成 · 代码助手")),
        "pi live card updated in place to 已完成 · 代码助手",
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(feishuPosts).toHaveLength(1);
      expect(feishuPosts[0]?.content).toContain("进行中 · 代码助手");
      expect(feishuPosts.some((p) => p.content.includes("已记录"))).toBe(false);
    } finally {
      await runtime.stop();
      if (fs.existsSync(sockPath)) {
        fs.rmSync(sockPath, { force: true });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("converts GFM markdown tables to readable bullets while preserving pipes inside fenced code blocks", () => {
    const input = [
      "## 指标概览",
      "| 指标 | 数值 | 状态 |",
      "| --- | :---: | ---: |",
      "| CPU | 42% | 正常 |",
      "| 内存 | 71% | \\|告警\\| |",
      "| 空列 |  | 待定 |",
      "",
      "```sql",
      "| id | name |",
      "| --- | --- |",
      "| 1 | keep_pipe |",
      "```",
    ].join("\n");

    const sanitized = sanitizeFeishuCardMarkdown(input);
    expect(sanitized).toBe(
      [
        "**指标概览**",
        "- **指标**: CPU · **数值**: 42% · **状态**: 正常",
        "- **指标**: 内存 · **数值**: 71% · **状态**: |告警|",
        "- **指标**: 空列 · **数值**: - · **状态**: 待定",
        "",
        "```sql",
        "| id | name |",
        "| --- | --- |",
        "| 1 | keep_pipe |",
        "```",
      ].join("\n"),
    );

    const headerOnly = sanitizeFeishuCardMarkdown("| A | B |\n| - | - |");
    expect(headerOnly).toBe("- **A** · **B**");
  });

  it("chunks UTF-8 bodies cleanly with balanced code fences and falls back to plain text on card API error", async () => {
    // 1. Multi-byte UTF-8 safety (CJK + emoji)
    const multiByte = `${"中文测试🚀".repeat(25)}\n\n${"第二段内容✨".repeat(25)}`;
    const mbChunks = splitFeishuCardBody(multiByte, 120);
    expect(mbChunks.length).toBeGreaterThan(1);
    for (const chunk of mbChunks) {
      expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(120);
      expect(chunk).not.toContain("\uFFFD");
    }
    expect(mbChunks.join("")).not.toHaveLength(0);

    // 2. Fenced code block closing/reopening across chunks
    const codeBody = [
      "开头说明",
      "",
      "```ts",
      ...Array.from({ length: 12 }, (_, idx) => `const value${idx} = ${idx}; // sample line`),
      "```",
      "",
      "结尾说明",
    ].join("\n");
    const codeChunks = splitFeishuCardBody(codeBody, 180);
    expect(codeChunks.length).toBeGreaterThan(1);
    for (const chunk of codeChunks) {
      const fenceLines = chunk.split("\n").filter((l) => l.trimStart().startsWith("```"));
      expect(fenceLines.length % 2).toBe(0);
    }
    expect(codeChunks.some((c) => c.includes("```ts"))).toBe(true);

    // 3. sendCardWithId splits >12KB interactive card and attaches actions only on final chunk
    const sentMessages: Array<{ msg_type: string; content: string }> = [];
    let msgCounter = 0;
    const chunkFetch: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "chunk-tok", expire: 3600 });
      }
      msgCounter += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        msg_type: string;
        content: string;
      };
      sentMessages.push(body);
      return jsonResponse({ code: 0, data: { message_id: `om_chunk_${msgCounter}` } });
    };

    const chunkAdapter = new FeishuAdapter({
      config: { appId: "cli_chunk", appSecret: "sec-chunk" },
      defaultReceiveId: "oc_chunk",
      apiBaseUrl: "https://feishu.test.local",
      fetchImpl: chunkFetch,
    });

    const hugeParagraphs = Array.from(
      { length: 40 },
      (_, idx) => `第 ${idx + 1} 段：${"长文本内容用于验证自动分片。".repeat(12)}`,
    ).join("\n\n");
    const finalMsgId = await chunkAdapter.sendCardWithId(
      makeCard({
        kind: "task",
        title: "超长任务报告",
        body: hugeParagraphs,
        actions: [{ id: "btn-1", label: "确认", command: "/confirm" }],
      }),
    );

    expect(sentMessages.length).toBeGreaterThan(1);
    expect(finalMsgId).toBe(`om_chunk_${sentMessages.length}`);
    for (let i = 0; i < sentMessages.length; i += 1) {
      const payload = JSON.parse(sentMessages[i]?.content ?? "{}") as {
        schema?: string;
        body: { elements: Array<Record<string, unknown>> };
      };
      expect(payload.schema).toBe("2.0");
      expect(sentMessages[i]?.msg_type).toBe("interactive");
      const md = String(payload.body.elements[0]?.content ?? "");
      expect(md.startsWith(`[${i + 1}/${sentMessages.length}]\n`)).toBe(true);
      const hasAction = payload.body.elements.some((el) => el.tag === "column_set");
      expect(hasAction).toBe(i === sentMessages.length - 1);
    }

    // 4. Card-to-plain-text failover when interactive API returns error
    const failoverCalls: Array<{ msg_type: string; content: string }> = [];
    const failoverAdapter = new FeishuAdapter({
      config: { appId: "cli_failover", appSecret: "sec-failover" },
      defaultReceiveId: "oc_failover",
      apiBaseUrl: "https://feishu.test.local",
      fetchImpl: async (input, init) => {
        if (String(input).endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResponse({ code: 0, tenant_access_token: "failover-tok", expire: 3600 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          msg_type: string;
          content: string;
        };
        failoverCalls.push(body);
        if (body.msg_type === "interactive") {
          return jsonResponse({ code: 230099, msg: "card schema invalid" }, 400);
        }
        return jsonResponse({ code: 0, data: { message_id: "om_text_fallback" } });
      },
    });

    const fallbackId = await failoverAdapter.sendCardWithId(
      makeCard({
        kind: "task",
        title: "Fallback Card",
        body: "## 降级标题\n正文内容",
      }),
    );
    expect(fallbackId).toBe("om_text_fallback");
    expect(failoverCalls).toHaveLength(2);
    expect(failoverCalls[0]?.msg_type).toBe("interactive");
    expect(failoverCalls[1]?.msg_type).toBe("text");
    expect(JSON.parse(failoverCalls[1]?.content ?? "{}")).toEqual({
      text: "降级标题\n正文内容",
    });
  });

  it("downloads inbound file messages with 8KB UTF-8 excerpt for text files and local path for PDFs", async () => {
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-feishu-file-media-"));
    const longMd = `${"中文日志行abcdef12345\n".repeat(700)}`;
    const pdfBytes = Buffer.from("%PDF-1.7\nfake-binary-pdf-content");

    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResponse({ code: 0, tenant_access_token: "file-tok", expire: 3600 });
      }
      if (url.includes("/resources/fk_md?type=file")) {
        return new Response(Buffer.from(longMd, "utf8"), { status: 200 });
      }
      if (url.includes("/resources/fk_pdf?type=file")) {
        return new Response(pdfBytes, { status: 200 });
      }
      return jsonResponse({ code: 404, msg: "not found" }, 404);
    };

    try {
      let capturedDispatcher: FeishuEventDispatcher | null = null;
      const adapter = new FeishuAdapter({
        config: { appId: "cli_file", appSecret: "sec-file" },
        apiBaseUrl: "https://feishu.test.local",
        mediaDir,
        fetchImpl: fetchMock,
        wsClientFactory: () => ({
          start: async ({ eventDispatcher }) => {
            capturedDispatcher = eventDispatcher;
          },
          close: () => {},
        }),
      });

      const received: ChannelInboundMessage[] = [];
      adapter.onMessage((msg) => {
        received.push(msg);
      });

      await adapter.start();
      const receiveHandler = (capturedDispatcher as unknown as FeishuEventDispatcher).handles.get(
        "im.message.receive_v1",
      );

      await receiveHandler?.({
        event_id: "evt-file-md",
        sender: { sender_id: { open_id: "ou_file" } },
        message: {
          message_id: "om_file_md",
          chat_id: "oc_file_1",
          chat_type: "p2p",
          message_type: "file",
          content: JSON.stringify({ file_key: "fk_md", file_name: "notes.md" }),
        },
      });

      await receiveHandler?.({
        event_id: "evt-file-pdf",
        sender: { sender_id: { open_id: "ou_file" } },
        message: {
          message_id: "om_file_pdf",
          chat_id: "oc_file_1",
          chat_type: "p2p",
          message_type: "file",
          content: JSON.stringify({ file_key: "fk_pdf", file_name: "report.pdf" }),
        },
      });

      expect(received).toHaveLength(2);
      const mdMsg = received[0];
      expect(mdMsg?.text).toContain("[附件: notes.md");
      expect(mdMsg?.text).toContain("中文日志行");
      expect(mdMsg?.text).toContain("...(已截断)");
      expect(mdMsg?.text).not.toContain("\uFFFD");
      const mdFile = mdMsg?.metadata?.file as {
        localPath: string;
        isText: boolean;
        truncated?: boolean;
      };
      expect(mdFile.isText).toBe(true);
      expect(mdFile.truncated).toBe(true);
      expect(fs.existsSync(mdFile.localPath)).toBe(true);

      const pdfMsg = received[1];
      const pdfFile = pdfMsg?.metadata?.file as {
        fileName: string;
        sizeBytes: number;
        localPath: string;
        isText: boolean;
      };
      expect(pdfFile.isText).toBe(false);
      expect(pdfFile.fileName).toBe("report.pdf");
      expect(pdfFile.sizeBytes).toBe(pdfBytes.byteLength);
      expect(fs.readFileSync(pdfFile.localPath)).toEqual(pdfBytes);
      expect(pdfMsg?.text).toBe(
        `[附件: report.pdf (${pdfBytes.byteLength}B) -> ${pdfFile.localPath}]`,
      );

      await adapter.stop();
    } finally {
      fs.rmSync(mediaDir, { recursive: true, force: true });
    }
  });

  it("injects quoted parent_id context truncated to 500 chars and skips gracefully when im.v1.message.get is absent", async () => {
    const longParent = `引用开头-${"测".repeat(600)}`;
    const getSpy = vi.fn(async ({ path: p }: { path: { message_id: string } }) => {
      if (p.message_id === "om_parent_ok") {
        return {
          code: 0,
          data: {
            items: [
              {
                message_id: "om_parent_ok",
                msg_type: "text",
                body: { content: JSON.stringify({ text: longParent }) },
              },
            ],
          },
        };
      }
      throw new Error("parent not found");
    });

    let dispatcherWithGet: FeishuEventDispatcher | null = null;
    const adapterWithGet = new FeishuAdapter({
      config: { appId: "cli_quote", appSecret: "sec-quote" },
      fetchImpl: async () => jsonResponse({ code: 0 }),
      sdkClient: {
        im: { v1: { message: { get: getSpy } } },
      },
      wsClientFactory: () => ({
        start: async ({ eventDispatcher }) => {
          dispatcherWithGet = eventDispatcher;
        },
        close: () => {},
      }),
    });

    const received: ChannelInboundMessage[] = [];
    adapterWithGet.onMessage((msg) => {
      received.push(msg);
    });
    await adapterWithGet.start();
    const handlerWithGet = (dispatcherWithGet as unknown as FeishuEventDispatcher).handles.get(
      "im.message.receive_v1",
    );

    await handlerWithGet?.({
      event_id: "evt-q-1",
      sender: { sender_id: { open_id: "ou_q" } },
      message: {
        message_id: "om_reply_1",
        chat_id: "oc_q",
        parent_id: "om_parent_ok",
        message_type: "text",
        content: JSON.stringify({ text: "回复这条" }),
      },
    });
    await handlerWithGet?.({
      event_id: "evt-q-2",
      sender: { sender_id: { open_id: "ou_q" } },
      message: {
        message_id: "om_reply_2",
        chat_id: "oc_q",
        parent_id: "om_parent_missing",
        message_type: "text",
        content: JSON.stringify({ text: "父消息失败也要正常投递" }),
      },
    });

    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(received).toHaveLength(2);
    const expectedSnippet = Array.from(longParent).slice(0, 500).join("");
    expect(received[0]?.text).toBe(`[引用消息]: ${expectedSnippet}\n\n回复这条`);
    expect(received[1]?.text).toBe("父消息失败也要正常投递");
    await adapterWithGet.stop();

    // Without im.v1.message.get, skips gracefully without error
    let dispatcherNoGet: FeishuEventDispatcher | null = null;
    const adapterNoGet = new FeishuAdapter({
      config: { appId: "cli_noget", appSecret: "sec-noget" },
      fetchImpl: async () => jsonResponse({ code: 0 }),
      wsClientFactory: () => ({
        start: async ({ eventDispatcher }) => {
          dispatcherNoGet = eventDispatcher;
        },
        close: () => {},
      }),
    });
    const receivedNoGet: ChannelInboundMessage[] = [];
    adapterNoGet.onMessage((msg) => {
      receivedNoGet.push(msg);
    });
    await adapterNoGet.start();
    const handlerNoGet = (dispatcherNoGet as unknown as FeishuEventDispatcher).handles.get(
      "im.message.receive_v1",
    );
    await handlerNoGet?.({
      event_id: "evt-q-3",
      sender: { sender_id: { open_id: "ou_q" } },
      message: {
        message_id: "om_reply_3",
        chat_id: "oc_q",
        parent_id: "om_parent_any",
        message_type: "text",
        content: JSON.stringify({ text: "无get接口正常投递" }),
      },
    });
    expect(receivedNoGet).toHaveLength(1);
    expect(receivedNoGet[0]?.text).toBe("无get接口正常投递");
    await adapterNoGet.stop();
  });

  it("sends a friendly Chinese notice for unsupported message types and deduplicates redeliveries", async () => {
    const sentNotices: Array<{ receive_id: string; text: string }> = [];
    let shouldFailSend = false;

    let capturedDispatcher: FeishuEventDispatcher | null = null;
    const adapter = new FeishuAdapter({
      config: { appId: "cli_unsup", appSecret: "sec-unsup" },
      apiBaseUrl: "https://feishu.test.local",
      fetchImpl: async (input, init) => {
        if (String(input).endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResponse({ code: 0, tenant_access_token: "unsup-tok", expire: 3600 });
        }
        if (shouldFailSend) {
          throw new Error("network down");
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          receive_id: string;
          content: string;
        };
        const content = JSON.parse(body.content) as { text: string };
        sentNotices.push({ receive_id: body.receive_id, text: content.text });
        return jsonResponse({ code: 0, data: { message_id: "om_notice" } });
      },
      wsClientFactory: () => ({
        start: async ({ eventDispatcher }) => {
          capturedDispatcher = eventDispatcher;
        },
        close: () => {},
      }),
    });

    const received: ChannelInboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });
    await adapter.start();
    const receiveHandler = (capturedDispatcher as unknown as FeishuEventDispatcher).handles.get(
      "im.message.receive_v1",
    );

    const stickerEvent = {
      event_id: "evt-sticker-1",
      sender: { sender_id: { open_id: "ou_u" } },
      message: {
        message_id: "om_sticker_1",
        chat_id: "oc_unsup",
        message_type: "sticker",
        content: JSON.stringify({ file_key: "stk_1" }),
      },
    };
    await receiveHandler?.(stickerEvent);
    // Redelivery with same message_id must not send another notice
    await receiveHandler?.({ ...stickerEvent, event_id: "evt-sticker-2" });

    // Send failure is swallowed best-effort
    shouldFailSend = true;
    await expect(
      receiveHandler?.({
        event_id: "evt-loc-1",
        sender: { sender_id: { open_id: "ou_u" } },
        message: {
          message_id: "om_loc_1",
          chat_id: "oc_unsup",
          message_type: "location",
          content: "{}",
        },
      }),
    ).resolves.toBeUndefined();

    expect(received).toHaveLength(0);
    expect(sentNotices).toHaveLength(1);
    expect(sentNotices[0]?.receive_id).toBe("oc_unsup");
    expect(sentNotices[0]?.text).toContain("表情贴纸");

    await adapter.stop();
  });

  it("deduplicates V1 card action double-taps without event_id using a 5s SHA-256 fingerprint", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_700_000_001_000));

    const adapter = new FeishuAdapter({
      config: {
        appId: "cli_v1_dedup",
        appSecret: "sec-v1",
        verificationToken: "v1-token",
      },
      fetchImpl: async () => jsonResponse({ code: 0 }),
    });

    const received: ChannelInboundMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });

    const v1Action = {
      token: "v1-token",
      open_id: "ou_tapper",
      open_chat_id: "oc_v1",
      open_message_id: "om_card_v1",
      action: { tag: "button", value: { command: "/snooze t-9 10m" } },
    };

    await adapter.handleWebhookEvent(v1Action);
    // Double-tap 1.5s later inside the same 5s bucket is deduplicated
    vi.setSystemTime(new Date(1_700_000_002_500));
    await adapter.handleWebhookEvent(v1Action);
    expect(received).toHaveLength(1);

    // Different action value in the same 5s bucket is allowed
    await adapter.handleWebhookEvent({
      ...v1Action,
      action: { tag: "button", value: { command: "/approve t-9" } },
    });
    expect(received).toHaveLength(2);

    // Same action in the next 5s bucket is allowed
    vi.setSystemTime(new Date(1_700_000_006_000));
    await adapter.handleWebhookEvent(v1Action);
    expect(received).toHaveLength(3);
  });
});

describe("TaskProgressTracker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeState(overrides: Partial<StateEvent> = {}): StateEvent {
    return {
      type: "state",
      taskId: "task-1",
      workerKind: "pi",
      phase: "running",
      summary: "started",
      timestamp: "2026-12-19T12:00:00.000Z",
      ...overrides,
    };
  }

  function makeProgress(overrides: Partial<ProgressEvent> = {}): ProgressEvent {
    return {
      type: "progress",
      taskId: "task-1",
      workerKind: "pi",
      kind: "output",
      text: "line",
      timestamp: "2026-12-19T12:00:00.000Z",
      ...overrides,
    };
  }

  function makeBlock(overrides: Partial<BlockEvent> = {}): BlockEvent {
    return {
      type: "block",
      taskId: "task-1",
      workerKind: "pi",
      blockKind: "approval_required",
      reason: "等待用户确认推送",
      resumeHint: "/approve task-1",
      timestamp: "2026-12-19T12:00:01.000Z",
      ...overrides,
    };
  }

  function makeExit(overrides: Partial<ExitEvent> = {}): ExitEvent {
    return {
      type: "exit",
      taskId: "task-1",
      workerKind: "pi",
      exitCode: 0,
      durationMs: 1200,
      timestamp: "2026-12-19T12:00:02.000Z",
      ...overrides,
    };
  }

  it("serializes a single sendCard, throttles updateCard, keeps last 6 tool steps, and caps body <= 2400B", async () => {
    vi.useFakeTimers();
    const sent: LayeredCard[] = [];
    const updated: Array<{ messageId: string; card: LayeredCard }> = [];
    let resolveCreate!: (id: string | undefined) => void;
    const createGate = new Promise<string | undefined>((resolve) => {
      resolveCreate = resolve;
    });

    const tracker = new TaskProgressTracker({
      throttleMs: 1500,
      sendCard: async (card) => {
        sent.push(card);
        return createGate;
      },
      updateCard: async (messageId, card) => {
        updated.push({ messageId, card });
      },
    });

    tracker.onState(makeState(), "实现流式进度卡片");
    tracker.onProgress(makeProgress({ kind: "thinking", text: "分析现有适配器结构" }));
    for (let i = 1; i <= 8; i += 1) {
      tracker.onProgress(makeProgress({ kind: "tool", text: `步骤-${i}` }));
    }
    tracker.onProgress(makeProgress({ kind: "output", text: "输出-初始" }));

    // Even with 10 rapid deltas while sendCard is in-flight, only ONE sendCard is called.
    expect(sent).toHaveLength(1);
    expect(tracker.hasMessage("task-1")).toBe(true);
    expect(sent[0]?.title).toBe("进行中 · 代码助手");
    expect(sent[0]?.body).toContain("**任务**\n实现流式进度卡片");
    expect(sent[0]?.body).toContain("已用时 0 秒");
    expect(sent[0]?.body).toContain("#task-1 · 代码助手 · 进行中");
    expect(sent[0]?.body).not.toContain("💭 思路");
    expect(sent[0]?.body).not.toContain("⚙️ 正在做");
    expect(sent[0]?.body).not.toContain("📤 现场进展");
    expect(sent[0]?.collapsibleSections?.[0]?.expanded).toBe(true);
    expect(sent[0]?.collapsibleSections?.[0]?.body).toContain("💭 思路");

    resolveCreate("om_stream_1");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(tracker.hasMessage("task-1")).toBe(true);
    expect(updated).toHaveLength(0);

    // Advance past throttleMs -> single coalesced updateCard with latest state
    await vi.advanceTimersByTimeAsync(1500);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.messageId).toBe("om_stream_1");
    const body = updated[0]?.card.body ?? "";
    expect(body).toContain("已用时 2 秒");
    const timeline = updated[0]?.card.collapsibleSections?.[0];
    expect(timeline?.expanded).toBe(true);
    expect(timeline?.body).toContain("⚙️ 正在做");
    expect(timeline?.body).not.toContain("步骤-1");
    expect(timeline?.body).not.toContain("步骤-2");
    for (let i = 3; i <= 8; i += 1) {
      expect(timeline?.body).toContain(`步骤-${i}`);
    }
    expect(timeline?.body).toContain("输出-初始");

    // Push massive multi-byte Chinese + emoji payloads and assert strict <= 2400B valid UTF-8
    for (let i = 0; i < 15; i += 1) {
      tracker.onProgress(
        makeProgress({
          kind: "thinking",
          text: `思考片段-${i}：${"你好世界🚀".repeat(30)}`,
        }),
      );
      tracker.onProgress(
        makeProgress({
          kind: "output",
          text: `日志输出-${i}：${"构建完成✅".repeat(30)}`,
        }),
      );
    }
    await vi.advanceTimersByTimeAsync(1500);
    expect(updated).toHaveLength(2);
    const largeBody = updated[1]?.card.body ?? "";
    const largeTimeline = updated[1]?.card.collapsibleSections?.[0]?.body ?? "";
    expect(Buffer.byteLength(largeBody, "utf8")).toBeLessThanOrEqual(2400);
    expect(Buffer.byteLength(largeTimeline, "utf8")).toBeLessThanOrEqual(2400);
    expect(largeBody).not.toContain("\uFFFD");
    expect(largeTimeline).not.toContain("\uFFFD");
    expect(largeTimeline).toContain("日志输出-14");

    tracker.close();
  });

  it("flushes onBlock and onExit immediately into the same messageId (including while create is in-flight) and skips dreaming/fast tasks", async () => {
    vi.useFakeTimers();
    const sent: LayeredCard[] = [];
    const updated: Array<{ messageId: string; card: LayeredCard }> = [];
    let resolveCreate!: (id: string | undefined) => void;

    const tracker = new TaskProgressTracker({
      throttleMs: 1500,
      sendCard: async (card) => {
        sent.push(card);
        return new Promise<string | undefined>((resolve) => {
          resolveCreate = resolve;
        });
      },
      updateCard: async (messageId, card) => {
        updated.push({ messageId, card });
      },
    });

    // Dreaming tasks are completely ignored
    tracker.onState(makeState({ taskId: "dream-1", workerKind: "dreaming" }), "Dreaming");
    tracker.onProgress(makeProgress({ taskId: "dream-1", workerKind: "dreaming", text: "hi" }));
    tracker.onBlock(makeBlock({ taskId: "dream-1", workerKind: "dreaming" }));
    tracker.onExit(makeExit({ taskId: "dream-1", workerKind: "dreaming" }));
    expect(sent).toHaveLength(0);

    // Fast task without any progress event does NOT spam an extra card on exit
    tracker.onState(makeState({ taskId: "fast-1" }), "Quick task");
    tracker.onExit(makeExit({ taskId: "fast-1" }), "done fast");
    expect(sent).toHaveLength(0);
    expect(updated).toHaveLength(0);

    // Active task receives onBlock while createPromise is still in-flight
    tracker.onState(makeState({ taskId: "t-block" }), "发布版本");
    tracker.onProgress(makeProgress({ taskId: "t-block", kind: "output", text: "preparing" }));
    tracker.onBlock(makeBlock({ taskId: "t-block", reason: "需要确认部署" }));
    expect(sent).toHaveLength(1);
    expect(updated).toHaveLength(0);

    resolveCreate("om_block_1");
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(updated).toHaveLength(1);
    expect(updated[0]?.messageId).toBe("om_block_1");
    expect(updated[0]?.card.title).toBe("待确认 · 代码助手");
    expect(updated[0]?.card.body).toContain("需要确认部署");

    // Resume clears block reason and updates back to running on next throttle tick
    tracker.onProgress(makeProgress({ taskId: "t-block", kind: "output", text: "deploying" }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(updated).toHaveLength(2);
    expect(updated[1]?.card.title).toBe("进行中 · 代码助手");
    expect(updated[1]?.card.body).not.toContain("需要确认部署");

    // onExit clears any pending timer and immediately flushes terminal state
    tracker.onProgress(makeProgress({ taskId: "t-block", kind: "output", text: "almost done" }));
    tracker.onExit(makeExit({ taskId: "t-block", exitCode: 1, stderr: "timeout" }), "部署超时");
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(updated).toHaveLength(3);
    expect(updated[2]?.messageId).toBe("om_block_1");
    expect(updated[2]?.card.title).toBe("失败 · 代码助手");
    expect(updated[2]?.card.body).toContain("部署超时");
    expect(updated[2]?.card.body).toContain("#t-block · 代码助手 · 失败");
    expect(updated[2]?.card.body).toContain("用时 ");
    expect(updated[2]?.card.body).not.toContain("已用时 ");
    expect(updated[2]?.card.collapsibleSections?.[0]?.expanded).toBe(false);
    expect(tracker.hasMessage("t-block")).toBe(true);

    // Advancing timer does not send a duplicate update after onExit
    await vi.advanceTimersByTimeAsync(5000);
    expect(updated).toHaveLength(3);
    tracker.close();
  });

  it("maps Chinese role names, formats elapsed durations, strips robotic headless prefixes, and defers headless card creation", async () => {
    vi.useFakeTimers();
    expect(workerRoleLabel("pi")).toBe("代码助手");
    expect(workerRoleLabel("headless")).toBe("终端任务");
    expect(workerRoleLabel("sedna")).toBe("浏览器助手");
    expect(workerRoleLabel("herdr")).toBe("深度助手");
    expect(workerRoleLabel("dreaming")).toBe("记忆整理");

    expect(formatElapsed(-500)).toBe("0 秒");
    expect(formatElapsed(12_400)).toBe("12 秒");
    expect(formatElapsed(59_500)).toBe("1 分钟");
    expect(formatElapsed(60_000)).toBe("1 分钟");
    expect(formatElapsed(125_000)).toBe("2 分 5 秒");

    const sent: LayeredCard[] = [];
    const updated: Array<{ messageId: string; card: LayeredCard }> = [];
    let sendSeq = 0;

    const tracker = new TaskProgressTracker({
      throttleMs: 1500,
      headlessInitialDelayMs: 1200,
      sendCard: async (card) => {
        sent.push(card);
        sendSeq += 1;
        return `om_hd_${sendSeq}`;
      },
      updateCard: async (messageId, card) => {
        updated.push({ messageId, card });
      },
    });

    // 1. Fast headless task cancels deferred create -> 0 cards sent
    tracker.onState(makeState({ taskId: "hd-fast", workerKind: "headless" }), "检查 Git 状态");
    tracker.onProgress(makeProgress({ taskId: "hd-fast", workerKind: "headless", text: "clean" }));
    await vi.advanceTimersByTimeAsync(800);
    expect(sent).toHaveLength(0);
    expect(tracker.hasMessage("hd-fast")).toBe(false);
    tracker.onExit(makeExit({ taskId: "hd-fast", workerKind: "headless" }), "ok");
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toHaveLength(0);
    expect(updated).toHaveLength(0);
    expect(tracker.hasMessage("hd-fast")).toBe(false);

    // 2. Slow headless task creates 1 card after delay, strips robotic prefix, updates in place
    tracker.onState(makeState({ taskId: "hd-slow", workerKind: "headless" }), "运行全量测试");
    tracker.onProgress(
      makeProgress({ taskId: "hd-slow", workerKind: "headless", text: "running" }),
    );
    await vi.advanceTimersByTimeAsync(1199);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.title).toBe("进行中 · 终端任务");
    expect(sent[0]?.body).toContain("已用时 1 秒");
    await Promise.resolve();
    await Promise.resolve();
    expect(tracker.hasMessage("hd-slow")).toBe(true);

    await vi.advanceTimersByTimeAsync(64_000);
    tracker.onExit(
      makeExit({ taskId: "hd-slow", workerKind: "headless" }),
      "Headless command completed (exit 0): 42 passed",
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(updated).toHaveLength(1);
    expect(updated[0]?.card.title).toBe("已完成 · 终端任务");
    expect(updated[0]?.card.body).toContain("**结果**\n42 passed");
    expect(updated[0]?.card.body).not.toContain("Headless command completed");
    expect(updated[0]?.card.body).toContain("用时 1 分 5 秒");
    expect(tracker.hasMessage("hd-slow")).toBe(true);

    // 3. onBlock during headless delay creates card immediately
    tracker.onState(makeState({ taskId: "hd-block", workerKind: "headless" }), "清理目录");
    tracker.onProgress(
      makeProgress({ taskId: "hd-block", workerKind: "headless", text: "scanning" }),
    );
    tracker.onBlock(makeBlock({ taskId: "hd-block", workerKind: "headless", reason: "确认删除" }));
    expect(sent).toHaveLength(2);
    expect(sent[1]?.title).toBe("待确认 · 终端任务");
    expect(sent[1]?.body).toContain("**等待原因**\n确认删除");

    // 4. Failed sendCard clears createPromise so hasMessage() returns false
    const failingTracker = new TaskProgressTracker({
      sendCard: async () => undefined,
      updateCard: async () => {},
    });
    failingTracker.onState(makeState({ taskId: "no-id", workerKind: "sedna" }), "打开页面");
    failingTracker.onProgress(
      makeProgress({ taskId: "no-id", workerKind: "sedna", text: "loading" }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(failingTracker.hasMessage("no-id")).toBe(false);

    tracker.close();
    failingTracker.close();
  });

  it("attaches merge/discard actions only on completed pending_merge terminal progress cards without sending extra cards", async () => {
    const sent: LayeredCard[] = [];
    const updated: Array<{ messageId: string; card: LayeredCard }> = [];
    let seq = 0;

    const tracker = new TaskProgressTracker({
      throttleMs: 5000,
      sendCard: async (card) => {
        sent.push(card);
        seq += 1;
        return `om_wt_${seq}`;
      },
      updateCard: async (messageId, card) => {
        updated.push({ messageId, card });
      },
    });

    const waitTicks = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };

    // 1. completed + pending_merge -> attaches exact CardAction buttons on in-place update
    tracker.onState(makeState({ taskId: "wt-pending" }), "修改路由");
    tracker.onProgress(makeProgress({ taskId: "wt-pending", text: "editing" }));
    tracker.onExit(
      makeExit({
        taskId: "wt-pending",
        receipt: {
          taskId: "wt-pending",
          workerKind: "pi",
          status: "completed",
          summary: "done",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
          worktree: {
            path: "/tmp/repo/.pa-worktrees/wt-pending",
            branch: "pa/wt-pending",
            dirty: false,
            aheadCount: 1,
            state: "pending_merge",
          },
        },
      }),
    );
    await waitTicks();

    expect(sent).toHaveLength(1);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.messageId).toBe("om_wt_1");
    expect(updated[0]?.card.actions).toEqual([
      { id: "merge-wt-pending", label: "合并到主分支", command: "/merge wt-pending" },
      { id: "discard-wt-pending", label: "丢弃改动", command: "/discard wt-pending" },
    ]);

    // 2. completed + merged -> no action buttons
    tracker.onState(makeState({ taskId: "wt-merged" }), "已合并");
    tracker.onProgress(makeProgress({ taskId: "wt-merged", text: "editing" }));
    tracker.onExit(
      makeExit({
        taskId: "wt-merged",
        receipt: {
          taskId: "wt-merged",
          workerKind: "pi",
          status: "completed",
          summary: "merged",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
          worktree: {
            path: "/tmp/repo/.pa-worktrees/wt-merged",
            branch: "pa/wt-merged",
            dirty: false,
            aheadCount: 0,
            state: "merged",
          },
        },
      }),
    );
    await waitTicks();
    expect(updated[1]?.card.actions).toBeUndefined();

    // 3. failed + pending_merge -> no action buttons
    tracker.onState(makeState({ taskId: "wt-failed" }), "失败任务");
    tracker.onProgress(makeProgress({ taskId: "wt-failed", text: "editing" }));
    tracker.onExit(
      makeExit({
        taskId: "wt-failed",
        exitCode: 1,
        receipt: {
          taskId: "wt-failed",
          workerKind: "pi",
          status: "failed",
          summary: "boom",
          artifacts: [],
          verification: { passed: false, evidence: "err" },
          fileTrails: [],
          nextActions: [],
          worktree: {
            path: "/tmp/repo/.pa-worktrees/wt-failed",
            branch: "pa/wt-failed",
            dirty: true,
            aheadCount: 1,
            state: "pending_merge",
          },
        },
      }),
    );
    await waitTicks();
    expect(updated[2]?.card.actions).toBeUndefined();

    tracker.close();
  });

  it("renders transparent herdr subscription and overflow reason on single and wave cards, with receipt fallback", async () => {
    expect(workerRoleLabel("herdr")).toBe("深度助手");
    expect(workerRoleLabel("herdr", { herdrAgent: "agy" })).toBe("深度助手 · agy");
    expect(
      workerRoleLabel("herdr", {
        herdrAgent: "codex",
        herdrOverflowFrom: "agy",
        herdrOverflowReason: "busy",
      }),
    ).toBe("深度助手 · codex（agy 忙碌自动溢出）");
    expect(
      workerRoleLabel("herdr", {
        herdrAgent: "devin",
        herdrOverflowFrom: "agy",
        herdrOverflowReason: "cooldown",
      }),
    ).toBe("深度助手 · devin（agy 冷却自动溢出）");

    const sent: LayeredCard[] = [];
    const updated: Array<{ messageId: string; card: LayeredCard }> = [];
    let seq = 0;

    const tracker = new TaskProgressTracker({
      throttleMs: 5000,
      sendCard: async (card) => {
        sent.push(card);
        seq += 1;
        return `om_herdr_${seq}`;
      },
      updateCard: async (messageId, card) => {
        updated.push({ messageId, card });
      },
    });

    const waitTicks = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };

    // 1. Normal agy subscription on state + progress
    tracker.onState(
      makeState({ taskId: "hr-agy", workerKind: "herdr", herdrAgent: "agy" }),
      "深度重构调度器",
    );
    tracker.onProgress(
      makeProgress({ taskId: "hr-agy", workerKind: "herdr", herdrAgent: "agy", text: "analyzing" }),
    );
    await waitTicks();
    expect(sent[0]?.title).toBe("进行中 · 深度助手 · agy");
    expect(sent[0]?.body).toContain("#hr-agy · 深度助手 · agy · 进行中");

    // 2. Busy overflow to codex from agy
    tracker.onState(
      makeState({
        taskId: "hr-busy",
        workerKind: "herdr",
        herdrAgent: "codex",
        herdrOverflowFrom: "agy",
        herdrOverflowReason: "busy",
      }),
      "并行实现功能 A",
    );
    tracker.onProgress(
      makeProgress({ taskId: "hr-busy", workerKind: "herdr", text: "running codex" }),
    );
    await waitTicks();
    expect(sent[1]?.title).toBe("进行中 · 深度助手 · codex（agy 忙碌自动溢出）");
    expect(sent[1]?.body).toContain("#hr-busy · 深度助手 · codex（agy 忙碌自动溢出） · 进行中");

    // 3. Cooldown overflow to devin carried only via exit.receipt (fallback)
    tracker.onState(makeState({ taskId: "hr-cd", workerKind: "herdr" }), "并行实现功能 B");
    tracker.onProgress(makeProgress({ taskId: "hr-cd", workerKind: "herdr", text: "starting" }));
    await waitTicks();
    expect(sent[2]?.title).toBe("进行中 · 深度助手");

    tracker.onExit(
      makeExit({
        taskId: "hr-cd",
        workerKind: "herdr",
        receipt: {
          taskId: "hr-cd",
          workerKind: "herdr",
          status: "completed",
          summary: "done on devin",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
          herdrAgent: "devin",
          herdrOverflowFrom: "agy",
          herdrOverflowReason: "cooldown",
        },
      }),
    );
    await waitTicks();
    expect(updated[0]?.messageId).toBe("om_herdr_3");
    expect(updated[0]?.card.title).toBe("已完成 · 深度助手 · devin（agy 冷却自动溢出）");
    expect(updated[0]?.card.body).toContain(
      "#hr-cd · 深度助手 · devin（agy 冷却自动溢出） · 已完成",
    );

    // 4. Wave card subtask lines concisely show agy / codex overflow / devin cooldown
    tracker.registerWave("wave-herdr-1", {
      goal: "跨订阅并行任务",
      taskIds: ["wh-1", "wh-2", "wh-3"],
      wakeMode: "all",
    });
    tracker.onState(
      makeState({ taskId: "wh-1", waveId: "wave-herdr-1", workerKind: "herdr", herdrAgent: "agy" }),
      "子任务 1",
    );
    tracker.onState(
      makeState({
        taskId: "wh-2",
        waveId: "wave-herdr-1",
        workerKind: "herdr",
        herdrAgent: "codex",
        herdrOverflowFrom: "agy",
        herdrOverflowReason: "busy",
      }),
      "子任务 2",
    );
    tracker.onState(
      makeState({
        taskId: "wh-3",
        waveId: "wave-herdr-1",
        workerKind: "herdr",
        herdrAgent: "devin",
        herdrOverflowFrom: "agy",
        herdrOverflowReason: "cooldown",
      }),
      "子任务 3",
    );
    tracker.onProgress(
      makeProgress({ taskId: "wh-1", waveId: "wave-herdr-1", workerKind: "herdr", text: "运行中" }),
    );
    await waitTicks();
    expect(sent[3]?.body).toContain("深度助手·agy");
    expect(sent[3]?.body).toContain("深度助手·codex(agy忙碌溢出)");
    expect(sent[3]?.body).toContain("深度助手·devin(agy冷却溢出)");

    // 5. buildWorkerCompletionUpdate forwards receipt herdr metadata with fallback
    const update = buildWorkerCompletionUpdate(
      makeExit({
        taskId: "hr-cb",
        workerKind: "herdr",
        herdrAgent: "agy",
        receipt: {
          taskId: "hr-cb",
          workerKind: "herdr",
          status: "completed",
          summary: "ok",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
          herdrAgent: "codex",
          herdrOverflowFrom: "agy",
          herdrOverflowReason: "busy",
        },
      }),
      "completed",
      "ok",
      "实现回调透传",
    ) as {
      herdrAgent?: string;
      herdrOverflowFrom?: string;
      herdrOverflowReason?: string;
    };
    expect(update.herdrAgent).toBe("codex");
    expect(update.herdrOverflowFrom).toBe("agy");
    expect(update.herdrOverflowReason).toBe("busy");

    tracker.close();
  });

  it("parses /dispatch herdr auto and defaults omitted agent to auto", () => {
    const explicitAuto = parseDispatchArgs("herdr auto 重构状态管理", "/tmp/work");
    expect(explicitAuto.ok).toBe(true);
    if (explicitAuto.ok) {
      expect(explicitAuto.spec.workerKind).toBe("herdr");
      expect(explicitAuto.spec.herdrAgent).toBe("auto");
      expect(explicitAuto.spec.goal).toBe("重构状态管理");
    }

    const omittedAgent = parseDispatchArgs("herdr 修复边界异常", "/tmp/work");
    expect(omittedAgent.ok).toBe(true);
    if (omittedAgent.ok) {
      expect(omittedAgent.spec.workerKind).toBe("herdr");
      expect(omittedAgent.spec.herdrAgent).toBe("auto");
      expect(omittedAgent.spec.goal).toBe("修复边界异常");
    }

    const explicitCodex = parseDispatchArgs("herdr codex 优化查询性能", "/tmp/work");
    expect(explicitCodex.ok).toBe(true);
    if (explicitCodex.ok) {
      expect(explicitCodex.spec.workerKind).toBe("herdr");
      expect(explicitCodex.spec.herdrAgent).toBe("codex");
      expect(explicitCodex.spec.goal).toBe("优化查询性能");
    }

    const missingGoalAuto = parseDispatchArgs("herdr auto", "/tmp/work");
    expect(missingGoalAuto.ok).toBe(false);
    if (!missingGoalAuto.ok) {
      expect(missingGoalAuto.message).toContain("[auto|agy|codex|devin|gemini|pi]");
    }

    const missingGoalAgy = parseDispatchArgs("herdr agy", "/tmp/work");
    expect(missingGoalAgy.ok).toBe(false);
    if (!missingGoalAgy.ok) {
      expect(missingGoalAgy.message).toContain("[auto|agy|codex|devin|gemini|pi]");
    }
  });

  it("tracks Feishu WS health, resets consecutiveErrors on inbound, reconnects cleanly, and triggers watchdog", async () => {
    vi.useFakeTimers();
    const dispatchers: FeishuEventDispatcher[] = [];
    const closeSpies: ReturnType<typeof vi.fn>[] = [];
    let factoryCount = 0;

    const adapter = new FeishuAdapter({
      config: { appId: "cli_health_test", appSecret: "health-secret-redact-me" },
      fetchImpl: async () => jsonResponse({ code: 0 }),
      wsReconnectWatchdogMs: 500,
      wsClientFactory: () => {
        factoryCount += 1;
        const closeSpy = vi.fn(() => {
          if (factoryCount === 2) {
            throw new Error("close failure should be ignored");
          }
        });
        closeSpies.push(closeSpy);
        return {
          start: async ({ eventDispatcher }) => {
            dispatchers.push(eventDispatcher);
          },
          close: closeSpy,
        };
      },
    });

    // 1. Initial idle state
    expect(adapter.getHealth()).toEqual({
      mode: "websocket",
      state: "idle",
      wsErrorCount: 0,
      consecutiveErrors: 0,
      reconnectCount: 0,
    });

    // 2. Connected after start()
    await adapter.start();
    expect(adapter.getHealth().state).toBe("connected");
    expect(factoryCount).toBe(1);

    const receiveHandler = dispatchers[0]?.handles.get("im.message.receive_v1");
    expect(typeof receiveHandler).toBe("function");

    // 3. WS parse errors increment error counters and set state to "error"
    await receiveHandler?.({ bad: "payload" });
    const afterErr = adapter.getHealth();
    expect(afterErr.state).toBe("error");
    expect(afterErr.wsErrorCount).toBe(1);
    expect(afterErr.consecutiveErrors).toBe(1);
    expect(afterErr.lastError).toBeTruthy();
    expect(afterErr.lastErrorAt).toBeTruthy();

    // 4. Valid inbound WS message sets lastInboundAt, resets consecutiveErrors, restores "connected"
    await receiveHandler?.({
      event_id: "evt-health-1",
      sender: { sender_id: { open_id: "ou_health" } },
      message: {
        message_id: "om_health_1",
        chat_id: "oc_health",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "ping" }),
      },
    });
    const afterInbound = adapter.getHealth();
    expect(afterInbound.state).toBe("connected");
    expect(afterInbound.wsErrorCount).toBe(1);
    expect(afterInbound.consecutiveErrors).toBe(0);
    expect(afterInbound.lastInboundAt).toBeTruthy();

    // 5. Manual reconnectWs() restarts client and increments reconnectCount
    const reconnected = await adapter.reconnectWs();
    expect(reconnected).toBe(true);
    expect(factoryCount).toBe(2);
    expect(closeSpies[0]).toHaveBeenCalledTimes(1);
    const afterManualReconnect = adapter.getHealth();
    expect(afterManualReconnect.state).toBe("connected");
    expect(afterManualReconnect.reconnectCount).toBe(1);

    // 6. 3 consecutive WS errors trigger watchdog auto-reconnect (even when previous close throws)
    const receiveHandler2 = dispatchers[1]?.handles.get("im.message.receive_v1");
    await receiveHandler2?.({ bad: 1 });
    await receiveHandler2?.({ bad: 2 });
    await receiveHandler2?.({ bad: 3 });
    expect(adapter.getHealth().consecutiveErrors).toBe(3);

    await vi.advanceTimersByTimeAsync(550);
    // Allow microtasks from reconnectWs() to settle
    await Promise.resolve();
    await Promise.resolve();

    expect(factoryCount).toBe(3);
    expect(adapter.getHealth().reconnectCount).toBe(2);
    expect(adapter.getHealth().state).toBe("connected");
    expect(adapter.getHealth().consecutiveErrors).toBe(0);

    // 7. stop() sets state to "stopped", clears watchdog, and disables reconnectWs()
    await adapter.stop();
    expect(adapter.getHealth().state).toBe("stopped");
    expect(await adapter.reconnectWs()).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(factoryCount).toBe(3);
    vi.useRealTimers();
  });

  it("passes wsConfig.pingTimeout=30 and lifecycle callbacks to WSClient and reconnects on dead getConnectionStatus()", async () => {
    vi.useFakeTimers();
    const capturedParams: FeishuWsClientFactoryParams[] = [];
    let currentSdkState: "idle" | "connecting" | "connected" | "reconnecting" | "failed" =
      "connected";

    const adapter = new FeishuAdapter({
      config: { appId: "cli_lc_test", appSecret: "lc-secret-redact" },
      fetchImpl: async () => jsonResponse({ code: 0 }),
      wsReconnectWatchdogMs: 500,
      wsClientFactory: (params) => {
        capturedParams.push(params);
        return {
          start: async () => {},
          close: () => {},
          getConnectionStatus: () => ({ state: currentSdkState, reconnectAttempts: 0 }),
        };
      },
    });

    await adapter.start();
    expect(capturedParams).toHaveLength(1);
    expect(capturedParams[0]?.wsConfig).toEqual({ pingTimeout: 30 });

    // Lifecycle callbacks update health state accurately.
    capturedParams[0]?.onReconnecting();
    expect(adapter.getHealth().state).toBe("reconnecting");

    capturedParams[0]?.onReconnected();
    expect(adapter.getHealth().state).toBe("connected");
    expect(adapter.getHealth().reconnectCount).toBe(1);

    capturedParams[0]?.onError(new Error("socket lc-secret-redact down"));
    expect(adapter.getHealth().state).toBe("error");
    expect(adapter.getHealth().lastError).toBe("socket [REDACTED] down");
    expect(adapter.getHealth().wsErrorCount).toBe(1);

    capturedParams[0]?.onReady();
    expect(adapter.getHealth().state).toBe("connected");
    expect(adapter.getHealth().consecutiveErrors).toBe(0);

    // Dead getConnectionStatus() is reflected in getHealth() and triggers watchdog reconnect.
    currentSdkState = "failed";
    expect(adapter.getHealth().state).toBe("error");

    await vi.advanceTimersByTimeAsync(550);
    await Promise.resolve();
    await Promise.resolve();
    expect(capturedParams).toHaveLength(2);

    // Idle socket while running reports "disconnected" and also triggers reconnect.
    currentSdkState = "idle";
    expect(adapter.getHealth().state).toBe("disconnected");
    await vi.advanceTimersByTimeAsync(550);
    await Promise.resolve();
    await Promise.resolve();
    expect(capturedParams).toHaveLength(3);

    await adapter.stop();
    vi.useRealTimers();
  });

  it("supports setLastReceiveId/getLastReceiveId and persists/hydrates feishu-last-target.json", async () => {
    const adapter = new FeishuAdapter({
      config: { appId: "cli_target", appSecret: "target-secret" },
      fetchImpl: async () => jsonResponse({ code: 0 }),
    });
    expect(adapter.getLastReceiveId()).toBeUndefined();
    adapter.setLastReceiveId("   ");
    expect(adapter.getLastReceiveId()).toBeUndefined();
    adapter.setLastReceiveId("  oc_saved_123  ");
    expect(adapter.getLastReceiveId()).toBe("oc_saved_123");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-feishu-target-"));
    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nTest", "utf8");
    const dataDir = path.join(tmpDir, "data");
    saveFeishuLastTarget(dataDir, "oc_persisted_chat");
    expect(loadFeishuLastTarget(dataDir)?.receiveId).toBe("oc_persisted_chat");

    const sockPath = path.join(testSocketDir, `pa-ftarget-${process.pid}-${Date.now()}.sock`);
    const prevReceiveId = process.env.FEISHU_RECEIVE_ID;
    const prevDefaultReceiveId = process.env.FEISHU_DEFAULT_RECEIVE_ID;
    delete process.env.FEISHU_RECEIVE_ID;
    delete process.env.FEISHU_DEFAULT_RECEIVE_ID;
    const runtime = await createDaemonRuntime({
      dataDir,
      l0Dir,
      socketPath: sockPath,
      startImAdapters: false,
      feishu: {
        appId: "cli_target",
        appSecret: "target-secret",
        fetchImpl: async () => jsonResponse({ code: 0 }),
      },
    });
    try {
      expect(runtime.feishu?.getLastReceiveId()).toBe("oc_persisted_chat");

      // New inbound message persists updated target to disk.
      await runtime.handleInboundMessage(
        {
          id: "feishu-msg-om_new",
          channel: "feishu",
          senderId: "ou_1",
          text: "/slots",
          sessionId: "feishu:oc_updated_chat",
          metadata: { messageId: "om_new", chatId: "oc_updated_chat" },
          receivedAt: new Date().toISOString(),
        },
        async () => {},
      );
      expect(loadFeishuLastTarget(dataDir)?.receiveId).toBe("oc_updated_chat");
      expect(runtime.feishu?.getLastReceiveId()).toBe("oc_updated_chat");
    } finally {
      await runtime.stop();
      if (prevReceiveId === undefined) {
        delete process.env.FEISHU_RECEIVE_ID;
      } else {
        process.env.FEISHU_RECEIVE_ID = prevReceiveId;
      }
      if (prevDefaultReceiveId === undefined) {
        delete process.env.FEISHU_DEFAULT_RECEIVE_ID;
      } else {
        process.env.FEISHU_DEFAULT_RECEIVE_ID = prevDefaultReceiveId;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(sockPath, { force: true });
    }
  });

  it("keeps Feishu Turn 1 -> Turn 2 replies in the same Router session via messageSessionAliases", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-feishu-alias-"));
    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nTest", "utf8");
    const sockPath = path.join(testSocketDir, `pa-falias-${process.pid}-${Date.now()}.sock`);

    const fakeBackend: RouterModelBackend = {
      async runTurn(ctx) {
        return { text: `echo:${ctx.userMessage}` };
      },
    };

    const runtime = await createDaemonRuntime({
      dataDir: path.join(tmpDir, "data"),
      l0Dir,
      socketPath: sockPath,
      startImAdapters: false,
      routerBackend: fakeBackend,
    });

    try {
      // Turn 1: top-level message om_A -> feishu:oc_grp:main
      await runtime.handleInboundMessage(
        {
          id: "feishu-msg-om_A",
          channel: "feishu",
          senderId: "ou_1",
          text: "turn 1 hello",
          sessionId: "feishu:oc_grp",
          metadata: { messageId: "om_A", chatId: "oc_grp", chatType: "group" },
          receivedAt: new Date().toISOString(),
        },
        async () => {},
      );
      expect(runtime.routerPool.get("feishu:oc_grp:main")).toBeDefined();
      expect(runtime.routerPool.get("feishu:oc_grp:thread:omt_1")).toBeUndefined();

      // Turn 2: reply inside thread rooted at om_A -> must reuse feishu:oc_grp:main
      await runtime.handleInboundMessage(
        {
          id: "feishu-msg-om_B",
          channel: "feishu",
          senderId: "ou_1",
          text: "turn 2 followup",
          sessionId: "feishu:oc_grp",
          metadata: {
            messageId: "om_B",
            chatId: "oc_grp",
            chatType: "group",
            rootId: "om_A",
            threadId: "omt_1",
          },
          receivedAt: new Date().toISOString(),
        },
        async () => {},
      );
      expect(runtime.routerPool.get("feishu:oc_grp:thread:omt_1")).toBeUndefined();
      expect(
        runtime.routerPool.listSessions().filter((s) => s.sessionKey.startsWith("feishu:oc_grp")),
      ).toHaveLength(1);

      // Turn 3: message referencing only threadId omt_1 -> still reuses feishu:oc_grp:main
      await runtime.handleInboundMessage(
        {
          id: "feishu-msg-om_C",
          channel: "feishu",
          senderId: "ou_1",
          text: "turn 3 still same thread",
          sessionId: "feishu:oc_grp",
          metadata: {
            messageId: "om_C",
            chatId: "oc_grp",
            chatType: "group",
            threadId: "omt_1",
          },
          receivedAt: new Date().toISOString(),
        },
        async () => {},
      );
      expect(runtime.routerPool.get("feishu:oc_grp:thread:omt_1")).toBeUndefined();
      expect(
        runtime.routerPool.listSessions().filter((s) => s.sessionKey.startsWith("feishu:oc_grp")),
      ).toHaveLength(1);
    } finally {
      await runtime.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(sockPath, { force: true });
    }
  });

  it("marks recovered blocked task as failed via onRecoveredResume instead of silently completing", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-recovered-blocked-"));
    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nTest", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nTest", "utf8");

    const { DurableTaskStore } = await import("@pa/supervisor");
    const store = new DurableTaskStore(path.join(dataDir, "supervisor.db"));
    const nowIso = new Date().toISOString();
    store.upsertTask({
      taskId: "sedna-stale-1",
      workerKind: "sedna",
      goal: "stale blocked task",
      status: "blocked",
      blockKind: "approval_required",
      blockReason: "Confirm action",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    store.close();

    const sockPath = path.join(testSocketDir, `pa-recblk-${process.pid}-${Date.now()}.sock`);
    const runtime = await createDaemonRuntime({
      dataDir,
      l0Dir,
      socketPath: sockPath,
      startImAdapters: false,
    });

    try {
      expect(runtime.recovery.recoveredBlockedCount).toBe(1);
      runtime.supervisor.resumeTask("sedna-stale-1", { approved: true });
      const finalRecord = await runtime.supervisor.waitForTask("sedna-stale-1");
      expect(finalRecord.status).toBe("failed");
      expect(finalRecord.error).toContain("expired");
      expect(finalRecord.error).toContain("re-dispatch");
    } finally {
      await runtime.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(sockPath, { force: true });
    }
  });
});
