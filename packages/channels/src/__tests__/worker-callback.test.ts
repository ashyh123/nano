import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LayeredCard } from "@pa/protocol";
import type { RouterModelBackend, RouterTurnContext } from "@pa/router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCliRuntime } from "../cli.js";
import { createDaemonRuntime } from "../daemon.js";

function createTempFixture(prefix: string): {
  tmpDir: string;
  dataDir: string;
  sockPath: string;
} {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(tmpDir, "data");
  const l0Dir = path.join(dataDir, "l0");
  fs.mkdirSync(l0Dir, { recursive: true });
  fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nCallback Test", "utf8");
  fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
  fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep callbacks reliable.", "utf8");
  const sockPath = path.join(
    "/tmp",
    `pa-cb-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.sock`,
  );
  return { tmpDir, dataDir, sockPath };
}

async function waitForCondition(
  predicate: () => boolean,
  label: string,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function clearLlmEnv(): () => void {
  const keys = [
    "DEEPSEEK_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of keys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  return () => {
    for (const key of keys) {
      const val = saved.get(key);
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  };
}

function createMockFeishuFetch() {
  const posts: Array<{ msgType: string; content: string; receiveId?: string }> = [];
  const patches: Array<{ url: string; content: string }> = [];
  let seq = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "cb-tok", expire: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      receive_id?: string;
      msg_type?: string;
      content?: string;
    };
    if (init?.method === "PATCH") {
      patches.push({ url, content: body.content ?? "" });
      return new Response(JSON.stringify({ code: 0, data: { message_id: "om_cb_patch" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    seq += 1;
    posts.push({
      msgType: body.msg_type ?? "interactive",
      content: body.content ?? "",
      ...(body.receive_id ? { receiveId: body.receive_id } : {}),
    });
    return new Response(JSON.stringify({ code: 0, data: { message_id: `om_cb_${seq}` } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  return { fetchImpl, posts, patches };
}

describe("Worker -> Router real-time completion callbacks", () => {
  const tempDirs: string[] = [];
  const sockPaths: string[] = [];
  let restoreEnv: (() => void) | null = null;

  afterEach(() => {
    if (restoreEnv) {
      restoreEnv();
      restoreEnv = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    while (sockPaths.length > 0) {
      const sock = sockPaths.pop();
      if (sock && fs.existsSync(sock)) {
        fs.rmSync(sock, { force: true });
      }
    }
  });

  it("wakes Router after a fast headless worker exits from an inbound Feishu message without duplicating raw cards", async () => {
    restoreEnv = clearLlmEnv();
    const { tmpDir, dataDir, sockPath } = createTempFixture("pa-cb-feishu-");
    tempDirs.push(tmpDir);
    sockPaths.push(sockPath);

    const feishuMock = createMockFeishuFetch();
    const seenPrompts: string[] = [];

    const backend: RouterModelBackend = {
      async runTurn(ctx: RouterTurnContext) {
        seenPrompts.push(ctx.userMessage);
        if (ctx.userMessage.includes("查一下版本")) {
          const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
          expect(dispatchTool).toBeDefined();
          if (dispatchTool) {
            await dispatchTool.execute(
              "call-cb-1",
              {
                workerKind: "headless",
                goal: "Check node version",
                instructions: "echo v22.12.0",
                taskId: "cb-fast-hd-1",
              },
              undefined,
              undefined,
              {} as never,
            );
          }
          return {
            text: "好的，我这就去查一下版本。",
            dispatchedTaskIds: ["cb-fast-hd-1"],
          };
        }
        // Callback turn must NOT expose dispatch_worker.
        expect(ctx.tools.some((t) => t.name === "dispatch_worker")).toBe(false);
        return {
          text: `查好了：${ctx.userMessage.includes("v22.12.0") ? "当前版本是 v22.12.0" : "未找到输出"}`,
        };
      },
    };

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      workerCompletionCoalesceMs: 40,
      routerBackend: backend,
      feishu: {
        appId: "cli_cb_test",
        appSecret: "sec_cb_test",
        defaultReceiveId: "oc_cb_chat",
        apiBaseUrl: "https://feishu.cb.test",
        fetchImpl: feishuMock.fetchImpl,
      },
    });

    try {
      runtime.supervisor.registerRunner("headless", {
        async execute(spec, ctx) {
          ctx.emitProgress("output", "v22.12.0");
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "Headless command completed (exit 0): v22.12.0",
            artifacts: [],
            verification: { passed: true, evidence: "v22.12.0" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.feishu?.handleWebhookEvent({
        header: { event_id: "evt-cb-1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_cb_1" } },
          message: {
            message_id: "om_in_cb_1",
            chat_id: "oc_cb_chat",
            message_type: "text",
            content: JSON.stringify({ text: "查一下版本" }),
          },
        },
      });

      await waitForCondition(
        () => feishuMock.posts.some((p) => p.content.includes("当前版本是 v22.12.0")),
        "Feishu receives synthesized callback reply",
      );

      expect(seenPrompts).toHaveLength(2);
      expect(feishuMock.posts).toHaveLength(2);
      expect(feishuMock.posts[0]).toMatchObject({
        msgType: "text",
        content: JSON.stringify({
          text: "已派发 #cb-fast-hd-1：Check node version，完成后把结果发回这里\n好的，我这就去查一下版本。",
        }),
      });
      expect(feishuMock.posts[1]).toMatchObject({ msgType: "text" });
      expect(feishuMock.posts[1]?.content).toContain("✅ 后台任务 #cb-fast-hd-1 核验汇报");
      expect(feishuMock.posts[1]?.content).toContain("当前版本是 v22.12.0");
      expect(feishuMock.posts.some((p) => p.content.includes("任务完成"))).toBe(false);
      expect(feishuMock.posts.some((p) => p.content.includes("已记录"))).toBe(false);
      expect(feishuMock.posts.some((p) => p.content.includes("Memory Provenance"))).toBe(false);
    } finally {
      await runtime.stop();
    }
  });

  it("coalesces two workers finishing within workerCompletionCoalesceMs into a single handleWorkerCompletion call", async () => {
    restoreEnv = clearLlmEnv();
    const { tmpDir, dataDir, sockPath } = createTempFixture("pa-cb-coalesce-");
    tempDirs.push(tmpDir);
    sockPaths.push(sockPath);

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        return { text: `Merged: ${ctx.userMessage}` };
      },
    };

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      workerCompletionCoalesceMs: 120,
      routerBackend: backend,
    });

    const spy = vi.spyOn(runtime.router, "handleWorkerCompletion");

    try {
      runtime.supervisor.registerRunner("headless", {
        async execute(spec) {
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: `done-${spec.taskId}`,
            artifacts: [],
            verification: { passed: true, evidence: `ev-${spec.taskId}` },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.supervisor.dispatch({
        taskId: "coal-1",
        workerKind: "headless",
        goal: "First task",
        instructions: "first",
      });
      await runtime.supervisor.dispatch({
        taskId: "coal-2",
        workerKind: "headless",
        goal: "Second task",
        instructions: "second",
      });

      await waitForCondition(() => spy.mock.calls.length === 1, "coalesced callback invocation");
      await new Promise((resolve) => setTimeout(resolve, 180));

      expect(spy).toHaveBeenCalledTimes(1);
      const batch = spy.mock.calls[0]?.[0] ?? [];
      expect(batch.map((u) => u.taskId).sort()).toEqual(["coal-1", "coal-2"]);
    } finally {
      await runtime.stop();
    }
  });

  it("gates callback during auto-rework and preserves the originating reply target for the rework task", async () => {
    restoreEnv = clearLlmEnv();
    const { tmpDir, dataDir, sockPath } = createTempFixture("pa-cb-rework-");
    tempDirs.push(tmpDir);
    sockPaths.push(sockPath);

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        return {
          text: ctx.userMessage.includes("attempt-2-passed")
            ? "重试后成功了：attempt-2-passed"
            : `Unexpected: ${ctx.userMessage}`,
        };
      },
    };

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      workerCompletionCoalesceMs: 50,
      routerBackend: backend,
    });

    const reworkRouter = runtime.routerPool.getOrCreate("feishu:ou_rework:main").router;
    const spy = vi.spyOn(reworkRouter, "handleWorkerCompletion");
    const directReplies: LayeredCard[] = [];
    const seenTaskIds: string[] = [];

    try {
      runtime.supervisor.registerRunner("headless", {
        async execute(spec) {
          seenTaskIds.push(spec.taskId);
          if (seenTaskIds.length === 1) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return {
              taskId: spec.taskId,
              workerKind: spec.workerKind,
              status: "completed",
              summary: "attempt-1-failed-verification",
              artifacts: [],
              verification: { passed: false, evidence: "check failed once" },
              fileTrails: [],
              nextActions: ["fix and retry"],
            };
          }
          await new Promise((resolve) => setTimeout(resolve, 40));
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "attempt-2-passed",
            artifacts: [],
            verification: { passed: true, evidence: "all checks green" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "feishu",
          senderId: "ou_rework",
          text: "/dispatch headless Run check with auto rework",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          directReplies.push(card);
        },
      );

      await waitForCondition(
        () => directReplies.some((c) => c.body.includes("重试后成功了：attempt-2-passed")),
        "originating reply receives final rework callback",
      );

      expect(seenTaskIds).toHaveLength(2);
      expect(spy).toHaveBeenCalledTimes(1);
      const batch = spy.mock.calls[0]?.[0] ?? [];
      expect(batch).toHaveLength(1);
      expect(batch[0]?.taskId).toBe(seenTaskIds[1]);
      expect(batch[0]?.summary).toBe("attempt-2-passed");
      expect(directReplies.some((c) => c.body.includes("attempt-1-failed-verification"))).toBe(
        false,
      );
    } finally {
      await runtime.stop();
    }
  });

  it("falls back to sending a [Task] card when handleWorkerCompletion throws", async () => {
    restoreEnv = clearLlmEnv();
    const { tmpDir, dataDir, sockPath } = createTempFixture("pa-cb-fallback-");
    tempDirs.push(tmpDir);
    sockPaths.push(sockPath);

    const backend: RouterModelBackend = {
      async runTurn() {
        throw new Error("simulated router outage");
      },
    };

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      workerCompletionCoalesceMs: 40,
      routerBackend: backend,
    });

    const replies: LayeredCard[] = [];

    try {
      runtime.supervisor.registerRunner("headless", {
        async execute(spec) {
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "backup finished cleanly",
            artifacts: [],
            verification: { passed: true, evidence: "ok" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "feishu",
          senderId: "ou_fb",
          text: "/dispatch headless Run backup",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          replies.push(card);
        },
      );

      await waitForCondition(
        () =>
          replies.some(
            (c) =>
              c.kind === "task" &&
              c.title.includes("核验汇报") &&
              c.body.includes("backup finished cleanly"),
          ),
        "fallback [Task] card delivered after router error",
      );
    } finally {
      await runtime.stop();
    }
  });

  it("does NOT wake handleWorkerCompletion on cancelled or interrupted task exits", async () => {
    restoreEnv = clearLlmEnv();
    const { tmpDir, dataDir, sockPath } = createTempFixture("pa-cb-cancel-");
    tempDirs.push(tmpDir);
    sockPaths.push(sockPath);

    const backend: RouterModelBackend = {
      async runTurn() {
        return { text: "should not be called" };
      },
    };

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      workerCompletionCoalesceMs: 30,
      routerBackend: backend,
    });

    const spy = vi.spyOn(runtime.router, "handleWorkerCompletion");

    try {
      runtime.supervisor.registerRunner("headless", {
        async execute(_spec, ctx) {
          await new Promise<void>((_resolve, reject) => {
            if (ctx.signal.aborted) {
              reject(ctx.signal.reason ?? new Error("Cancelled"));
              return;
            }
            ctx.signal.addEventListener(
              "abort",
              () => reject(ctx.signal.reason ?? new Error("Cancelled")),
              { once: true },
            );
          });
          throw new Error("unreachable");
        },
      });

      await runtime.supervisor.dispatch({
        taskId: "cancel-cb-1",
        workerKind: "headless",
        goal: "Long task to cancel",
        instructions: "wait",
      });

      await runtime.supervisor.cancelTask("cancel-cb-1");
      await runtime.supervisor.waitForTask("cancel-cb-1");
      await new Promise((resolve) => setTimeout(resolve, 120));

      expect(spy).not.toHaveBeenCalled();
    } finally {
      await runtime.stop();
    }
  });

  it("keeps fast <1500ms headless exit card visible on IM when callback is disabled / no LLM key", async () => {
    restoreEnv = clearLlmEnv();
    const { tmpDir, dataDir, sockPath } = createTempFixture("pa-cb-disabled-");
    tempDirs.push(tmpDir);
    sockPaths.push(sockPath);

    const feishuMock = createMockFeishuFetch();
    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      enableWorkerCompletionCallback: false,
      feishu: {
        appId: "cli_cb_off",
        appSecret: "sec_cb_off",
        defaultReceiveId: "oc_cb_off",
        apiBaseUrl: "https://feishu.cb-off.test",
        fetchImpl: feishuMock.fetchImpl,
      },
    });

    try {
      runtime.supervisor.registerRunner("headless", {
        async execute(spec, ctx) {
          ctx.emitProgress("output", "visible-without-key");
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "Headless command completed (exit 0): visible-without-key",
            artifacts: [],
            verification: { passed: true, evidence: "visible-without-key" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.supervisor.dispatch({
        taskId: "cb-off-fast-1",
        workerKind: "headless",
        goal: "Fast echo without LLM key",
        instructions: "echo visible-without-key",
      });

      await runtime.supervisor.waitForTask("cb-off-fast-1");
      await waitForCondition(
        () => feishuMock.posts.some((p) => p.content.includes("visible-without-key")),
        "fast headless exit card stays visible when callback is disabled",
      );

      expect(feishuMock.posts.some((p) => p.content.includes("核验汇报"))).toBe(true);
    } finally {
      await runtime.stop();
    }
  });

  it("coalesces worker completion callbacks in CLI runtime without duplicate prints and falls back on error", async () => {
    restoreEnv = clearLlmEnv();
    const { tmpDir, dataDir, sockPath } = createTempFixture("pa-cb-cli-");
    tempDirs.push(tmpDir);
    sockPaths.push(sockPath);

    const outputs: string[] = [];
    let shouldFail = false;

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        if (shouldFail) {
          throw new Error("cli router failure");
        }
        return {
          text: `CLI回调回复: ${ctx.userMessage.includes("cli-out-ok") ? "全部完成" : "?"}`,
        };
      },
    };

    const runtime = await createCliRuntime({
      dataDir,
      socketPath: sockPath,
      color: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      workerCompletionCoalesceMs: 60,
      routerBackend: backend,
      output: (text) => outputs.push(text),
    });

    const spy = vi.spyOn(runtime.router, "handleWorkerCompletion");

    try {
      runtime.supervisor.registerRunner("headless", {
        async execute(spec) {
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: spec.taskId === "cli-fb-1" ? "fallback-cli-output" : "cli-out-ok",
            artifacts: [],
            verification: { passed: true, evidence: "ok" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.supervisor.dispatch({
        taskId: "cli-cb-1",
        workerKind: "headless",
        goal: "CLI task 1",
        instructions: "one",
      });
      await runtime.supervisor.dispatch({
        taskId: "cli-cb-2",
        workerKind: "headless",
        goal: "CLI task 2",
        instructions: "two",
      });

      await waitForCondition(
        () => outputs.some((o) => o.includes("CLI回调回复: 全部完成")),
        "CLI receives synthesized callback reply",
      );
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(spy).toHaveBeenCalledTimes(1);
      expect(outputs.filter((o) => o.includes("CLI回调回复: 全部完成"))).toHaveLength(1);
      expect(outputs.some((o) => o.includes("[Task] 任务完成"))).toBe(false);

      // Now simulate failure and verify fallback [Task] card is printed.
      shouldFail = true;
      await runtime.supervisor.dispatch({
        taskId: "cli-fb-1",
        workerKind: "headless",
        goal: "CLI fallback task",
        instructions: "fb",
      });

      await waitForCondition(
        () =>
          outputs.some(
            (o) => o.includes("[Task] ✅ 后台任务") && o.includes("fallback-cli-output"),
          ),
        "CLI prints fallback [Task] card on callback error",
      );
    } finally {
      await runtime.close();
    }
  });

  it("routes callback to originating reply target even when worker exits <50ms during a 500ms Router turn", async () => {
    restoreEnv = clearLlmEnv();
    const { tmpDir, dataDir, sockPath } = createTempFixture("pa-cb-fast-race-");
    tempDirs.push(tmpDir);
    sockPaths.push(sockPath);

    const feishuMock = createMockFeishuFetch();
    const originReplies: LayeredCard[] = [];
    let workerExitedAt = 0;
    let routerTurnEndedAt = 0;

    const backend: RouterModelBackend = {
      async runTurn(ctx: RouterTurnContext) {
        if (ctx.userMessage.includes("快速任务")) {
          const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
          expect(dispatchTool).toBeDefined();
          if (dispatchTool) {
            await dispatchTool.execute(
              "call-race-1",
              {
                workerKind: "headless",
                goal: "Fast race check",
                instructions: "echo race-ok",
                taskId: "cb-race-hd-1",
              },
              undefined,
              undefined,
              {} as never,
            );
          }
          // Hold the dispatching turn open well past workerCompletionCoalesceMs (30ms).
          await new Promise((resolve) => setTimeout(resolve, 500));
          routerTurnEndedAt = Date.now();
          return {
            text: "已派发快速任务。",
            dispatchedTaskIds: ["cb-race-hd-1"],
          };
        }
        return {
          text: `回调结果：${ctx.userMessage.includes("race-ok") ? "race-ok" : "missing"}`,
        };
      },
    };

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      workerCompletionCoalesceMs: 30,
      routerBackend: backend,
      feishu: {
        appId: "cli_cb_race",
        appSecret: "sec_cb_race",
        defaultReceiveId: "oc_default_fallback",
        apiBaseUrl: "https://feishu.cb-race.test",
        fetchImpl: feishuMock.fetchImpl,
      },
    });

    try {
      runtime.supervisor.registerRunner("headless", {
        async execute(spec) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          workerExitedAt = Date.now();
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "race-ok",
            artifacts: [],
            verification: { passed: true, evidence: "race-ok" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "feishu",
          senderId: "ou_race_user",
          metadata: { chatId: "oc_origin_race" },
          text: "快速任务",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          originReplies.push(card);
        },
      );

      await waitForCondition(
        () => originReplies.some((c) => c.body.includes("回调结果：race-ok")),
        "originating replyTarget receives callback instead of fallback broadcastToIm",
      );

      expect(workerExitedAt).toBeGreaterThan(0);
      expect(routerTurnEndedAt).toBeGreaterThan(workerExitedAt);
      expect(feishuMock.posts.some((p) => p.content.includes("回调结果：race-ok"))).toBe(false);
    } finally {
      await runtime.stop();
    }
  });

  it("triggers automatic verifyReceiptWithRework for tool-dispatched (dispatch_worker) tasks failing verification", async () => {
    restoreEnv = clearLlmEnv();
    const { tmpDir, dataDir, sockPath } = createTempFixture("pa-cb-tool-rework-");
    tempDirs.push(tmpDir);
    sockPaths.push(sockPath);

    const seenTaskIds: string[] = [];
    const originReplies: LayeredCard[] = [];

    const backend: RouterModelBackend = {
      async runTurn(ctx: RouterTurnContext) {
        if (ctx.userMessage.includes("跑校验")) {
          const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
          expect(dispatchTool).toBeDefined();
          if (dispatchTool) {
            await dispatchTool.execute(
              "call-tool-rework-1",
              {
                workerKind: "headless",
                goal: "Run verification via tool",
                instructions: "run-check",
                taskId: "cb-tool-rw-1",
              },
              undefined,
              undefined,
              {} as never,
            );
          }
          return {
            text: "已启动校验任务。",
            dispatchedTaskIds: ["cb-tool-rw-1"],
          };
        }
        return {
          text: ctx.userMessage.includes("tool-attempt-2-passed")
            ? "工具任务重试后通过"
            : `Unexpected: ${ctx.userMessage}`,
        };
      },
    };

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      workerCompletionCoalesceMs: 40,
      routerBackend: backend,
    });

    const toolRwRouter = runtime.routerPool.getOrCreate("feishu:oc_tool_rw:main").router;
    const spy = vi.spyOn(toolRwRouter, "handleWorkerCompletion");

    try {
      runtime.supervisor.registerRunner("headless", {
        async execute(spec) {
          seenTaskIds.push(spec.taskId);
          if (seenTaskIds.length === 1) {
            return {
              taskId: spec.taskId,
              workerKind: spec.workerKind,
              status: "completed",
              summary: "tool-attempt-1-failed",
              artifacts: [],
              verification: { passed: false, evidence: "lint failed once" },
              fileTrails: [],
              nextActions: ["fix lint and retry"],
            };
          }
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "tool-attempt-2-passed",
            artifacts: [],
            verification: { passed: true, evidence: "lint clean" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "feishu",
          senderId: "ou_tool_rw",
          metadata: { chatId: "oc_tool_rw" },
          text: "跑校验",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          originReplies.push(card);
        },
      );

      await waitForCondition(
        () => originReplies.some((c) => c.body.includes("工具任务重试后通过")),
        "tool-dispatched task triggers rework and delivers final callback to originating replyTarget",
      );

      expect(seenTaskIds).toHaveLength(2);
      expect(seenTaskIds[0]).toBe("cb-tool-rw-1");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]?.[0]?.taskId).toBe(seenTaskIds[1]);
    } finally {
      await runtime.stop();
    }
  });

  it("routes progressTracker cards to each task's own bound Feishu chat receiveId", async () => {
    restoreEnv = clearLlmEnv();
    const { tmpDir, dataDir, sockPath } = createTempFixture("pa-cb-multi-chat-");
    tempDirs.push(tmpDir);
    sockPaths.push(sockPath);

    const feishuMock = createMockFeishuFetch();
    const releaseMap = new Map<string, () => void>();
    const startedMap = new Map<string, () => void>();
    const startedPromises = {
      A: new Promise<void>((resolve) => startedMap.set("task-chat-A", resolve)),
      B: new Promise<void>((resolve) => startedMap.set("task-chat-B", resolve)),
    };

    const backend: RouterModelBackend = {
      async runTurn(ctx: RouterTurnContext) {
        const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
        if (ctx.userMessage.includes("ALPHA") && dispatchTool) {
          await dispatchTool.execute(
            "call-chat-a",
            {
              workerKind: "pi",
              goal: "Task for chat Alpha",
              instructions: "alpha work",
              taskId: "task-chat-A",
            },
            undefined,
            undefined,
            {} as never,
          );
          return { text: "Alpha dispatched", dispatchedTaskIds: ["task-chat-A"] };
        }
        if (ctx.userMessage.includes("BETA") && dispatchTool) {
          await dispatchTool.execute(
            "call-chat-b",
            {
              workerKind: "pi",
              goal: "Task for chat Beta",
              instructions: "beta work",
              taskId: "task-chat-B",
            },
            undefined,
            undefined,
            {} as never,
          );
          return { text: "Beta dispatched", dispatchedTaskIds: ["task-chat-B"] };
        }
        return { text: `Done: ${ctx.userMessage}` };
      },
    };

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      workerCompletionCoalesceMs: 40,
      routerBackend: backend,
      feishu: {
        appId: "cli_cb_multi",
        appSecret: "sec_cb_multi",
        defaultReceiveId: "oc_default_unused",
        apiBaseUrl: "https://feishu.cb-multi.test",
        fetchImpl: feishuMock.fetchImpl,
      },
    });

    try {
      let emitA: ((text: string) => void) | undefined;
      let emitB: ((text: string) => void) | undefined;

      runtime.supervisor.registerRunner("pi", {
        async execute(spec, ctx) {
          if (spec.taskId === "task-chat-A") {
            emitA = (text) => ctx.emitProgress("output", text);
          } else if (spec.taskId === "task-chat-B") {
            emitB = (text) => ctx.emitProgress("output", text);
          }
          startedMap.get(spec.taskId)?.();
          await new Promise<void>((resolve) => {
            releaseMap.set(spec.taskId, resolve);
          });
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: `finished-${spec.taskId}`,
            artifacts: [],
            verification: { passed: true, evidence: "ok" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.feishu?.handleWebhookEvent({
        header: { event_id: "evt-chat-a", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_a" } },
          message: {
            message_id: "om_chat_a",
            chat_id: "oc_chat_A",
            message_type: "text",
            content: JSON.stringify({ text: "ALPHA" }),
          },
        },
      });
      await startedPromises.A;

      await runtime.feishu?.handleWebhookEvent({
        header: { event_id: "evt-chat-b", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_b" } },
          message: {
            message_id: "om_chat_b",
            chat_id: "oc_chat_B",
            message_type: "text",
            content: JSON.stringify({ text: "BETA" }),
          },
        },
      });
      await startedPromises.B;

      // lastReceiveId is now oc_chat_B, yet task-chat-A's progress card MUST still go to oc_chat_A.
      emitA?.("alpha-progress-marker");
      await waitForCondition(
        () => feishuMock.posts.some((p) => p.content.includes("alpha-progress-marker")),
        "progress card for task-chat-A sent",
      );

      emitB?.("beta-progress-marker");
      await waitForCondition(
        () => feishuMock.posts.some((p) => p.content.includes("beta-progress-marker")),
        "progress card for task-chat-B sent",
      );

      const cardA = feishuMock.posts.find((p) => p.content.includes("alpha-progress-marker"));
      const cardB = feishuMock.posts.find((p) => p.content.includes("beta-progress-marker"));
      expect(cardA?.receiveId).toBe("oc_chat_A");
      expect(cardB?.receiveId).toBe("oc_chat_B");

      releaseMap.get("task-chat-A")?.();
      releaseMap.get("task-chat-B")?.();
      await runtime.supervisor.waitForTask("task-chat-A");
      await runtime.supervisor.waitForTask("task-chat-B");
    } finally {
      releaseMap.get("task-chat-A")?.();
      releaseMap.get("task-chat-B")?.();
      await runtime.stop();
    }
  });
});
