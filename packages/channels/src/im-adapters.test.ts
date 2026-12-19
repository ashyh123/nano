import type { LayeredCard } from "@pa/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelInboundMessage } from "./adapter.js";
import { FeishuAdapter, formatFeishuInteractiveCard } from "./feishu-adapter.js";
import { formatTelegramCard, TelegramAdapter } from "./telegram-adapter.js";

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
});

describe("FeishuAdapter", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats interactive cards with color-coded header templates, markdown body, and provenance note", () => {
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
          body: "**bold** content",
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

      expect(card.header).toMatchObject({ template });
      const elements = card.elements as Array<Record<string, unknown>>;
      expect(elements[0]).toEqual({ tag: "markdown", content: "**bold** content" });
      expect(elements[1]).toMatchObject({ tag: "note" });
      expect(JSON.stringify(elements[1])).toContain("[L2_RECAP] rolling recap");
      if (kind === "task") {
        expect(elements[2]).toMatchObject({ tag: "action" });
      }
    }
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

    await adapter.sendCard(makeCard({ title: "First" }));
    await adapter.sendCard(makeCard({ title: "Second", kind: "task" }), "oc_chat_2");

    expect(tokenCalls).toBe(1);
    expect(messageCalls).toHaveLength(2);
    expect(messageCalls[0]?.url).toBe(
      "https://feishu.test.local/open-apis/im/v1/messages?receive_id_type=chat_id",
    );
    expect(messageCalls[0]?.auth).toBe("Bearer cached-token-1");
    expect(messageCalls[1]?.body.receive_id).toBe("oc_chat_2");
    expect(messageCalls[1]?.body.msg_type).toBe("interactive");
    const cardPayload = JSON.parse(String(messageCalls[1]?.body.content)) as Record<
      string,
      unknown
    >;
    expect(cardPayload.header).toMatchObject({ template: "purple" });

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

    const imageRes = await adapter.handleWebhookEvent({
      header: {
        event_id: "evt-2",
        event_type: "im.message.receive_v1",
        token: "expected-vtoken",
      },
      event: {
        message: {
          message_id: "om_124",
          message_type: "image",
          content: JSON.stringify({ image_key: "img_1" }),
        },
      },
    });
    expect(imageRes).toEqual({ status: 200, body: { ok: true, ignored: true } });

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
});
