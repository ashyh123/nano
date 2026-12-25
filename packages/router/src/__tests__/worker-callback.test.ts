import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentSession } from "@mariozechner/pi-coding-agent";
import { MemoryStore } from "@pa/memory";
import type { LayeredCard } from "@pa/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatWorkerCompletionPrompt,
  PiRouterModelBackend,
  type RouterModelBackend,
  type RouterTurnContext,
  ThinRouter,
  WORKER_CALLBACK_PROMPT_MAX_BYTES,
  WORKER_CALLBACK_STDERR_MAX_CHARS,
  type WorkerCompletionUpdate,
} from "../index.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("ThinRouter.handleWorkerCompletion", () => {
  let tmpDir: string;
  let memory: MemoryStore;

  beforeEach(() => {
    tmpDir = createTempDir("pa-router-callback-test-");
    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nNano Router", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test User", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 immutable.", "utf8");

    memory = new MemoryStore({
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir,
    });
  });

  afterEach(() => {
    memory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns null for an empty updates array without invoking the backend", async () => {
    const runTurn = vi.fn<RouterModelBackend["runTurn"]>();
    const onCard = vi.fn();
    const router = new ThinRouter({ memory, backend: { runTurn }, onCard });

    const result = await router.handleWorkerCompletion([]);

    expect(result).toBeNull();
    expect(runTurn).not.toHaveBeenCalled();
    expect(onCard).not.toHaveBeenCalled();
  });

  it("serializes on turnQueue, synthesizes a dialogue card, records routing, and dedupes pendingWorkerUpdates", async () => {
    const events: string[] = [];
    const seenMessages: string[] = [];
    const cards: LayeredCard[] = [];
    let releaseFirstTurn!: () => void;

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        seenMessages.push(ctx.userMessage);
        if (ctx.userMessage.startsWith("user-1")) {
          events.push("user-1:start");
          await new Promise<void>((resolve) => {
            releaseFirstTurn = resolve;
          });
          events.push("user-1:end");
          return { text: "First reply" };
        }
        if (ctx.userMessage.includes("后台任务完成通知")) {
          events.push("callback:start");
          events.push("callback:end");
          return { text: "代码审查完成了，没有发现阻塞问题。" };
        }
        events.push("user-2:start");
        events.push("user-2:end");
        return { text: "Second reply" };
      },
    };

    const router = new ThinRouter({
      memory,
      backend,
      onCard: (card) => cards.push(card),
    });

    const p1 = router.handleMessage("user-1");
    await vi.waitFor(() => {
      expect(events).toEqual(["user-1:start"]);
    });

    // Record exits WHILE user-1 is actively running (after user-1 drained pendingWorkerUpdates)
    router.recordSupervisorExit("task-cb-1", "completed", {
      workerKind: "pi",
      reason: "Review completed cleanly",
    });
    router.recordSupervisorExit("task-other-2", "failed", {
      workerKind: "headless",
      reason: "Lint failed",
    });

    const pCallback = router.handleWorkerCompletion([
      {
        taskId: "task-cb-1",
        workerKind: "pi",
        goal: "Review router callback diff",
        outcome: "completed",
        durationMs: 4200,
        summary: "Reviewed diff with no blockers",
        evidence: "All 12 assertions passed in router suite.",
        fileTrails: [{ path: "packages/router/src/router.ts", changeType: "modified" }],
        artifacts: ["reports/review.md"],
        nextActions: ["Merge when ready"],
      },
    ]);
    const p2 = router.handleMessage("user-2");

    releaseFirstTurn();

    const [r1, rCb, r2] = await Promise.all([p1, pCallback, p2]);
    expect(r1.reply).toBe("First reply");
    expect(seenMessages[0]).toBe("user-1");
    expect(rCb).not.toBeNull();
    expect(rCb?.reply).toContain("代码审查完成了，没有发现阻塞问题。");
    expect(rCb?.reply).toContain("✅ 后台任务 #task-cb-1 核验汇报");
    expect(rCb?.reply).toContain("完成时间：");
    expect(rCb?.cards).toHaveLength(1);
    expect(rCb?.cards[0]?.kind).toBe("dialogue");
    expect(rCb?.cards[0]?.body).toContain("代码审查完成了，没有发现阻塞问题。");
    expect(r2.reply).toBe("Second reply");

    expect(events).toEqual([
      "user-1:start",
      "user-1:end",
      "callback:start",
      "callback:end",
      "user-2:start",
      "user-2:end",
    ]);

    // Callback prompt includes synthesized details and does not repeat task-cb-1 under [Background Worker Updates]
    const callbackPrompt = seenMessages[1] ?? "";
    expect(callbackPrompt).toContain("Review router callback diff");
    expect(callbackPrompt).toContain("Reviewed diff with no blockers");
    expect(callbackPrompt).toContain("All 12 assertions passed in router suite.");
    expect(callbackPrompt).toContain("packages/router/src/router.ts (modified)");
    expect(callbackPrompt).toContain("reports/review.md");
    expect(callbackPrompt).toContain("Merge when ready");
    expect(callbackPrompt).not.toContain("task-cb-1 [pi]");
    // Unrelated update is still drained and preserved once
    expect(callbackPrompt).toContain("task-other-2 [headless] failed: Lint failed");

    // Subsequent user turn does not repeat task-cb-1 or task-other-2
    expect(seenMessages[2]).toBe("user-2");

    // Routing record matches worker_completion_callback contract
    const records = memory.routing.listRecent(10);
    const cbRecord = records.find((r) => r.reason === "worker_completion_callback");
    expect(cbRecord).toBeDefined();
    expect(cbRecord?.routeType).toBe("fast_triage");
    expect(cbRecord?.taskId).toBe("task-cb-1");
    expect(cbRecord?.outcome).toBe("completed");
  });

  it("restricts ctx.tools to read-only tools and excludes dispatch_worker/message_worker/write tools", async () => {
    let callbackToolNames: string[] = [];
    let registeredToolNames: string[] = [];
    let userToolNames: string[] = [];

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        if (ctx.userMessage.includes("Worker Completion Callback")) {
          callbackToolNames = ctx.tools.map((t) => t.name);
          registeredToolNames = (ctx.registeredTools ?? []).map((t) => t.name);
          return { text: "已汇报结果" };
        }
        userToolNames = ctx.tools.map((t) => t.name);
        return { text: "正常回复" };
      },
    };

    const router = new ThinRouter({ memory, backend });

    await router.handleWorkerCompletion([
      {
        taskId: "task-guard-1",
        workerKind: "headless",
        outcome: "completed",
        summary: "Checks passed",
      },
    ]);
    await router.handleMessage("hello");

    expect(callbackToolNames.sort()).toEqual([
      "dream_status",
      "inspect_worker",
      "ledger",
      "memory_recall",
      "obelisk_search",
      "worktree",
    ]);
    expect(callbackToolNames).not.toContain("dispatch_worker");
    expect(callbackToolNames).not.toContain("message_worker");
    expect(callbackToolNames).not.toContain("resume_blocked_task");
    expect(callbackToolNames).not.toContain("memory_write");
    expect(callbackToolNames).not.toContain("reminder");

    expect(registeredToolNames).toContain("dispatch_worker");
    expect(registeredToolNames).toContain("message_worker");
    expect(userToolNames).toContain("dispatch_worker");
    expect(userToolNames).toContain("message_worker");
  });

  it("blocks worktree merge and discard with CALLBACK_READ_ONLY during worker callbacks while allowing list", async () => {
    const listWorktrees = vi.fn(async () => []);
    const mergeWorktree = vi.fn(async () => ({
      taskId: "t-wt-cb",
      ok: true,
      status: "merged",
      conflictedFiles: [],
      cleaned: true,
      message: "merged",
    }));
    const discardWorktree = vi.fn(async () => ({
      taskId: "t-wt-cb",
      ok: true,
      status: "discarded",
      message: "discarded",
    }));
    const fakeSupervisor = {
      listWorktrees,
      mergeWorktree,
      discardWorktree,
    } as unknown as NonNullable<RouterTurnContext["supervisor"]>;

    const parseJson = (res: unknown): Record<string, unknown> => {
      const content = (res as { content: Array<{ type: string; text: string }> }).content;
      return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
    };

    const callbackResults: Record<string, Record<string, unknown>> = {};
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        const wt = ctx.tools.find((t) => t.name === "worktree");
        if (!wt) {
          throw new Error("Expected worktree tool");
        }
        if (ctx.userMessage.includes("Worker Completion Callback")) {
          callbackResults.list = parseJson(
            await wt.execute("cb-list", { action: "list" }, undefined, undefined, {} as never),
          );
          callbackResults.merge = parseJson(
            await wt.execute(
              "cb-merge",
              { action: "merge", taskId: "t-wt-cb" },
              undefined,
              undefined,
              {} as never,
            ),
          );
          callbackResults.discard = parseJson(
            await wt.execute(
              "cb-discard",
              { action: "discard", taskId: "t-wt-cb" },
              undefined,
              undefined,
              {} as never,
            ),
          );
          return { text: "checked worktrees" };
        }
        await wt.execute(
          "user-merge",
          { action: "merge", taskId: "t-wt-cb" },
          undefined,
          undefined,
          {} as never,
        );
        return { text: "merged" };
      },
    };

    const router = new ThinRouter({ memory, supervisor: fakeSupervisor, backend });
    await router.handleWorkerCompletion([
      {
        taskId: "t-wt-cb",
        workerKind: "pi",
        outcome: "completed",
        summary: "Done",
      },
    ]);

    expect(callbackResults.list).toMatchObject({ total: 0, worktrees: [] });
    expect(callbackResults.merge).toMatchObject({ error: "CALLBACK_READ_ONLY" });
    expect(callbackResults.discard).toMatchObject({ error: "CALLBACK_READ_ONLY" });
    expect(listWorktrees).toHaveBeenCalledTimes(1);
    expect(mergeWorktree).not.toHaveBeenCalled();
    expect(discardWorktree).not.toHaveBeenCalled();

    // After callback finishes, normal user turn can mutate worktrees again
    await router.handleMessage("merge it");
    expect(mergeWorktree).toHaveBeenCalledTimes(1);
  });

  it("emits Memory Provenance card during callback only when provenance is collected", async () => {
    memory.l1.slots.setSlot("deploy_env", "staging", "test");
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        const recall = ctx.tools.find((t) => t.name === "memory_recall");
        if (recall) {
          await recall.execute(
            "call-1",
            { query: "deploy_env" },
            undefined,
            undefined,
            {} as never,
          );
        }
        return { text: "部署已完成（staging 环境）。" };
      },
    };

    const router = new ThinRouter({ memory, backend });
    const result = await router.handleWorkerCompletion([
      {
        taskId: "task-prov-1",
        workerKind: "headless",
        outcome: "completed",
        summary: "Deploy ok",
      },
    ]);

    expect(result?.cards.map((c) => c.kind)).toEqual(["dialogue", "memory"]);
    expect(result?.cards[1]?.title).toBe("Memory Provenance");
    expect(result?.cards[1]?.provenance.length).toBeGreaterThan(0);
  });

  it("batches multiple worker completions into one synthesized reply, preserves long evidence, and caps oversized stderr with drilldown hint", async () => {
    let capturedPrompt = "";
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        capturedPrompt = ctx.userMessage;
        return { text: "两个任务都处理完了：第一个已通过，第二个失败需要你确认是否重试。" };
      },
    };

    const router = new ThinRouter({ memory, backend });
    const longEvidence = `HEAD_EVIDENCE_START\n${"E".repeat(2500)}\nMIDDLE_EVIDENCE_BODY\n${"E".repeat(2500)}\nTAIL_EVIDENCE_END`;
    const longStderr = `HEAD_STDERR_START\n${"S".repeat(WORKER_CALLBACK_STDERR_MAX_CHARS + 1200)}\nTAIL_STDERR_END`;
    const updates: WorkerCompletionUpdate[] = [
      {
        taskId: "task-batch-1",
        workerKind: "pi",
        goal: "Refactor parser",
        outcome: "completed",
        summary: "Parser refactored cleanly",
        evidence: longEvidence,
        stderr: "should-not-appear-for-completed",
        fileTrails: Array.from({ length: 13 }, (_, i) => ({
          path: `src/file-${i + 1}.ts`,
          changeType: "modified",
        })),
        artifacts: Array.from({ length: 7 }, (_, i) => `art-${i + 1}.log`),
      },
      {
        taskId: "task-batch-2",
        workerKind: "headless",
        goal: "Run integration tests",
        outcome: "failed",
        summary: "Integration tests failed",
        stderr: longStderr,
        nextActions: ["Retry failed suite"],
      },
    ];

    const result = await router.handleWorkerCompletion(updates);

    expect(result?.cards).toHaveLength(1);
    expect(result?.reply).toContain("两个任务都处理完了");
    expect(capturedPrompt).toContain("批量完成通知 (2 项)");
    expect(capturedPrompt).toContain("Refactor parser");
    expect(capturedPrompt).toContain("Run integration tests");
    expect(capturedPrompt).toContain("(+3 more)");
    expect(capturedPrompt).toContain("(+2 more)");
    expect(capturedPrompt).toContain("Retry failed suite");
    expect(capturedPrompt).not.toContain("should-not-appear-for-completed");
    // Full 5,000+ char evidence fits comfortably within the 64KB callback budget without middle truncation
    expect(capturedPrompt).toContain(longEvidence);
    expect(capturedPrompt).toContain("HEAD_EVIDENCE_START");
    expect(capturedPrompt).toContain("MIDDLE_EVIDENCE_BODY");
    expect(capturedPrompt).toContain("TAIL_EVIDENCE_END");
    // Oversized failed-task stderr is middle-truncated with explicit inspect_worker drilldown notice
    expect(capturedPrompt).not.toContain("S".repeat(WORKER_CALLBACK_STDERR_MAX_CHARS + 1));
    expect(capturedPrompt).toContain("HEAD_STDERR_START");
    expect(capturedPrompt).toContain("TAIL_STDERR_END");
    expect(capturedPrompt).toContain("omitted");
    expect(capturedPrompt).toContain('inspect_worker("agent://task-batch-2")');
  });

  it("preserves full long Chinese article summary and evidence without silent middle truncation within budget", () => {
    const sections = Array.from(
      { length: 20 },
      (_, idx) =>
        `## 第 ${idx + 1} 节\n这是文章深度摘要的第 ${idx + 1} 段核心观点与事实论据，包含关键数据、背景脉络与结论推导。${"要点详情说明。".repeat(25)}`,
    );
    const fullReport = sections.join("\n\n");
    expect(fullReport.length).toBeGreaterThan(4000);
    expect(Buffer.byteLength(fullReport, "utf8")).toBeLessThan(WORKER_CALLBACK_PROMPT_MAX_BYTES);

    const prompt = formatWorkerCompletionPrompt([
      {
        taskId: "task-article-1",
        workerKind: "ego",
        goal: "阅读并总结长文",
        outcome: "completed",
        summary: fullReport.slice(0, 240),
        evidence: fullReport,
      },
    ]);

    expect(prompt).toContain(fullReport);
    expect(prompt).toContain("## 第 1 节");
    expect(prompt).toContain("## 第 10 节");
    expect(prompt).toContain("## 第 20 节");
    expect(prompt).not.toContain("omitted");
    expect(prompt).not.toContain("已裁剪部分详情");
  });

  it("middle-truncates oversized evidence to fill remaining budget and emits inspect_worker notices when exceeding 64KB", () => {
    const hugeEvidence = `HEAD_EVIDENCE_START\n${"line-payload-0123456789\n".repeat(3500)}TAIL_EVIDENCE_END`;
    expect(Buffer.byteLength(hugeEvidence, "utf8")).toBeGreaterThan(
      WORKER_CALLBACK_PROMPT_MAX_BYTES,
    );

    const prompt = formatWorkerCompletionPrompt([
      {
        taskId: "task-huge-evidence",
        workerKind: "pi",
        goal: "Generate very large report",
        outcome: "completed",
        summary: "Large report completed",
        evidence: hugeEvidence,
      },
    ]);

    const byteLen = Buffer.byteLength(prompt, "utf8");
    expect(byteLen).toBeLessThanOrEqual(WORKER_CALLBACK_PROMPT_MAX_BYTES);
    // Uses remaining budget rather than dropping evidence completely
    expect(byteLen).toBeGreaterThan(WORKER_CALLBACK_PROMPT_MAX_BYTES - 4096);
    expect(prompt).toContain("HEAD_EVIDENCE_START");
    expect(prompt).toContain("TAIL_EVIDENCE_END");
    expect(prompt).toContain("omitted");
    expect(prompt).toContain('inspect_worker("agent://task-huge-evidence")');
    expect(prompt).toContain("64KB 预算");
  });

  it("records a failed routing entry when callback backend throws", async () => {
    const backend: RouterModelBackend = {
      async runTurn() {
        throw new Error("llm down");
      },
    };

    const router = new ThinRouter({ memory, backend });
    await expect(
      router.handleWorkerCompletion([
        {
          taskId: "task-err-1",
          workerKind: "pi",
          outcome: "completed",
          summary: "Done",
        },
      ]),
    ).rejects.toThrow("llm down");

    const record = memory.routing.listRecent(5).find((r) => r.taskId === "task-err-1");
    expect(record).toBeDefined();
    expect(record?.routeType).toBe("fast_triage");
    expect(record?.reason).toBe("worker_completion_callback");
    expect(record?.outcome).toBe("failed");
  });

  it("keeps active tools frozen on reused PiRouterModelBackend session across turns to preserve KV cache", async () => {
    const activeTools = ["memory_recall", "dispatch_worker", "message_worker", "dream_status"];
    const setActiveToolsByName = vi.fn();
    const calls: string[] = [];

    const fakeSession = {
      getActiveToolNames: () => [...activeTools],
      setActiveToolsByName,
      prompt: async () => {
        calls.push(`prompt:${activeTools.join(",")}`);
      },
      getLastAssistantText: () => "synthesized",
      dispose: () => {},
    } as unknown as AgentSession;

    const backend = new PiRouterModelBackend({ memory });
    (backend as unknown as { activeSession: AgentSession }).activeSession = fakeSession;

    const makeCtx = (toolNames: string[], shouldThrow = false): RouterTurnContext => ({
      userMessage: shouldThrow ? "boom" : "cb",
      systemPrompt: "sys",
      systemPromptPrefix: "prefix",
      tools: toolNames.map((name) => ({ name }) as RouterTurnContext["tools"][number]),
      memory,
    });

    const resp = await backend.runTurn(makeCtx(["memory_recall", "dream_status"]));
    expect(resp.text).toBe("synthesized");
    expect(setActiveToolsByName).not.toHaveBeenCalled();
    expect(activeTools).toEqual([
      "memory_recall",
      "dispatch_worker",
      "message_worker",
      "dream_status",
    ]);
    expect(calls).toEqual(["prompt:memory_recall,dispatch_worker,message_worker,dream_status"]);

    // Verify tool list remains frozen even when prompt throws
    fakeSession.prompt = async () => {
      throw new Error("prompt failed");
    };
    await expect(backend.runTurn(makeCtx(["memory_recall"]))).rejects.toThrow("prompt failed");
    expect(setActiveToolsByName).not.toHaveBeenCalled();
    expect(activeTools).toEqual([
      "memory_recall",
      "dispatch_worker",
      "message_worker",
      "dream_status",
    ]);
  });

  it("passes deduplicated local screenshot images (max 4, ignoring http URLs) and telemetry onto dialogue card", async () => {
    const routerTelemetry = {
      durationMs: 420,
      model: "deepseek-flash",
      inputTokens: 500,
      outputTokens: 80,
      toolCalls: 0,
    };
    const workerTelemetry = {
      durationMs: 9100,
      model: "codex-1",
      inputTokens: 4000,
      outputTokens: 600,
      toolCalls: 5,
    };

    let useRouterTelemetry = false;
    const backend: RouterModelBackend = {
      async runTurn() {
        return useRouterTelemetry
          ? { text: "已完成并附截图", telemetry: routerTelemetry }
          : { text: "已完成并附截图" };
      },
    };

    const router = new ThinRouter({ memory, backend });
    const single = await router.handleWorkerCompletion([
      {
        taskId: "task-media-1",
        workerKind: "sedna",
        outcome: "completed",
        summary: "Captured screenshots",
        telemetry: workerTelemetry,
        images: [{ localPath: "/tmp/shot-1.png", alt: "first" }],
        artifacts: [
          "https://example.com/ignored.png",
          { kind: "url", location: "http://example.com/ignored2.jpg", description: "http" },
          { kind: "screenshot", location: "/tmp/shot-1.png", description: "duplicate" },
          { kind: "screenshot", location: "/tmp/shot-2", description: "no ext screenshot" },
          "/tmp/shot-3.jpg",
          { kind: "file", location: "/tmp/shot-4.webp", description: "webp file" },
          "/tmp/shot-5.jpeg",
          "/tmp/notes.md",
        ],
      },
    ]);

    expect(single?.cards[0]?.kind).toBe("dialogue");
    expect(single?.cards[0]?.telemetry).toEqual(workerTelemetry);
    expect(single?.cards[0]?.images).toEqual([
      { localPath: "/tmp/shot-1.png", alt: "first" },
      { localPath: "/tmp/shot-2", alt: "no ext screenshot" },
      { localPath: "/tmp/shot-3.jpg" },
      { localPath: "/tmp/shot-4.webp", alt: "webp file" },
    ]);

    useRouterTelemetry = true;
    const withRouterTelemetry = await router.handleWorkerCompletion([
      {
        taskId: "task-media-2",
        workerKind: "pi",
        outcome: "completed",
        summary: "Done without images",
        telemetry: workerTelemetry,
        artifacts: ["https://example.com/only-url.png", "reports/out.md"],
      },
    ]);

    expect(withRouterTelemetry?.cards[0]?.telemetry).toMatchObject(routerTelemetry);
    expect(withRouterTelemetry?.cards[0]?.telemetry?.promptPrefixSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(withRouterTelemetry?.cards[0]?.images).toBeUndefined();
  });

  it("drops stale callbacks when expectedEpoch does not match after newSession() and clears pending updates", async () => {
    const seenMessages: string[] = [];
    let releaseFirstTurn!: () => void;

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        seenMessages.push(ctx.userMessage);
        if (ctx.userMessage === "active-turn") {
          await new Promise<void>((resolve) => {
            releaseFirstTurn = resolve;
          });
          return { text: "first" };
        }
        return { text: "fresh" };
      },
    };

    const router = new ThinRouter({ memory, backend });
    const oldEpoch = router.getAsyncDeliveryEpoch();
    expect(oldEpoch).toBe(0);

    // Queue a stale callback while a turn is active, then rotate session before it runs.
    const activeTurn = router.handleMessage("active-turn");
    await vi.waitFor(() => {
      expect(seenMessages).toEqual(["active-turn"]);
    });
    router.recordSupervisorExit("task-stale-queued", "completed", {
      workerKind: "pi",
      reason: "old session task",
    });
    const staleQueued = router.handleWorkerCompletion(
      [
        {
          taskId: "task-stale-queued",
          workerKind: "pi",
          outcome: "completed",
          summary: "Old summary",
        },
      ],
      { expectedEpoch: oldEpoch },
    );

    await router.newSession();
    expect(router.getAsyncDeliveryEpoch()).toBe(oldEpoch + 1);
    releaseFirstTurn();

    const [, queuedResult] = await Promise.all([activeTurn, staleQueued]);
    expect(queuedResult).toBeNull();

    // Direct call with old epoch after newSession() returns null and clears consumed/pending IDs.
    router.recordSupervisorExit("task-stale-direct", "completed", {
      workerKind: "headless",
      reason: "stale direct",
    });
    router.recordSupervisorExit("task-stale-rework", "failed", {
      workerKind: "headless",
      reason: "stale consumed",
    });
    const directStaleResult = await router.handleWorkerCompletion(
      [
        {
          taskId: "task-stale-direct",
          workerKind: "headless",
          outcome: "completed",
          summary: "Should be dropped",
        },
      ],
      { expectedEpoch: oldEpoch, consumedTaskIds: ["task-stale-rework"] },
    );
    expect(directStaleResult).toBeNull();

    // Next turn in new session is completely clean.
    const freshTurn = await router.handleMessage("hello new session");
    expect(freshTurn.reply).toBe("fresh");
    expect(seenMessages).toEqual(["active-turn", "hello new session"]);
  });

  it("includes inspect_worker agent://<taskId> pointer in truncation notice", () => {
    const prompt = formatWorkerCompletionPrompt([
      {
        taskId: "task-big-1",
        workerKind: "pi",
        outcome: "completed",
        summary: "x".repeat(WORKER_CALLBACK_PROMPT_MAX_BYTES + 4_000),
      },
    ]);
    expect(prompt).toContain('inspect_worker("agent://task-big-1")');
  });
});
