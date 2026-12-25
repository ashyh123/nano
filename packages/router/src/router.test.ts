import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import { MemoryStore, SYSTEM_PROMPT_TOTAL_MAX_BYTES, ZONE_C_RUNTIME_MAX_BYTES } from "@pa/memory";
import type {
  BlockEvent,
  DreamRunRecord,
  LayeredCard,
  ReminderRecord,
  RoutingRecord,
  SocketEvent,
  WorkerDoneReceipt,
} from "@pa/protocol";
import { SocketBusClient, TaskSupervisor } from "@pa/supervisor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CalmGuard, DEFAULT_CALM_POLICY } from "./calm-guard.js";
import { buildDreamConsolidationPrompt, extractJsonFromLlmOutput } from "./dream-llm.js";
import {
  buildAutoCompactionRecap,
  DEFAULT_GOOGLE_HELIUM_MODEL_ID,
  DEFAULT_ROUTER_RUNTIME_SKELETON,
  extractCompletionCardImages,
  formatBeijingTime,
  formatCompletionReport,
  formatDispatchConfirmation,
  formatDreamApprovalCard,
  formatReportBasisLine,
  formatWorkerCompletionPrompt,
  hasConfiguredLlmKey,
  isRetryableUpstreamError,
  PiRouterModelBackend,
  presentTaskProgress,
  type ReminderController,
  type RouterImageAttachment,
  type RouterModelBackend,
  registerDeepSeekV41Flash,
  registerGoogleGeminiModels,
  resolveRouterFallbackModels,
  resolveRouterModelConfig,
  serializeSessionEntries,
  TASK_BODY_MAX_CHARS,
  ThinRouter,
  WORKER_CALLBACK_TOOL_NAMES,
} from "./router.js";

const testSocketDir = process.env.PA_TEST_SOCKET_DIR ?? "/tmp";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("ThinRouter", () => {
  let tmpDir: string;
  let memory: MemoryStore;
  let supervisor: TaskSupervisor;
  let socketPath: string;

  beforeEach(async () => {
    tmpDir = createTempDir("pa-router-test-");
    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nPersonal Agent Router", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test User", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 immutable.", "utf8");

    memory = new MemoryStore({
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir,
    });

    socketPath = path.join(testSocketDir, `pa-rtr-${process.pid}-${Date.now().toString(36)}.sock`);
    supervisor = new TaskSupervisor({ socketPath });
    await supervisor.start();
  });

  afterEach(async () => {
    await supervisor.stop();
    memory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(socketPath)) {
      fs.rmSync(socketPath, { force: true });
    }
  });

  it("keeps L0 static core <= 8KB, frozen, and immutable at the start of system prompt across turns", async () => {
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        expect(ctx.systemPrompt.startsWith(ctx.systemPromptPrefix)).toBe(true);
        const writeTool = ctx.tools.find((t) => t.name === "memory_write");
        if (!writeTool) {
          throw new Error("Expected memory_write tool to be registered");
        }
        await writeTool.execute(
          "call-1",
          { kind: "slot", key: "active_topic", value: ctx.userMessage },
          undefined,
          undefined,
          {} as never,
        );
        return { text: `Ack: ${ctx.userMessage}` };
      },
    };

    const router = new ThinRouter({ memory, supervisor, backend });
    const l0Meta = router.getL0Metadata();
    expect(l0Meta.frozen).toBe(true);
    expect(l0Meta.bytes).toBeLessThanOrEqual(8192);

    const turn1 = await router.handleMessage("Turn one");
    router.compactSession({
      sessionId: "sess-l0-check",
      channel: "cli",
      transcriptJsonl: '{"role":"user","text":"Turn one"}\n',
      recap: {
        goal: "Test L0 stability",
        decisions: ["Pin L0"],
        state: "Turn 1 complete",
        artifacts: [],
        risks: [],
        next: ["Turn 2"],
      },
    });
    const turn2 = await router.handleMessage("Turn two");

    expect(turn1.systemPromptPrefix).toBe(l0Meta.text);
    expect(turn2.systemPromptPrefix).toBe(l0Meta.text);
    expect(turn1.l0Sha256).toBe(turn2.l0Sha256);
    expect(turn2.systemPrompt.startsWith(turn2.systemPromptPrefix)).toBe(true);
    expect(turn2.systemPrompt).toContain("Dreamed Memory (Zone B)");
    expect(turn2.systemPrompt).toContain("Latest Recap");
    expect(turn2.systemPrompt).toContain("Test L0 stability");
  });

  it("supports Fast Triage direct reply and emits Memory Provenance card", async () => {
    memory.l1.slots.setSlot("timezone", "Asia/Tokyo", "test");
    memory.l1.narratives.append("User prefers concise morning summaries", ["prefs"], 1.5);

    const emittedCards: LayeredCard[] = [];
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        const recallTool = ctx.tools.find((t) => t.name === "memory_recall");
        expect(recallTool).toBeDefined();
        if (!recallTool) {
          throw new Error("Expected memory_recall tool to be registered");
        }
        await recallTool.execute(
          "recall-1",
          { query: "timezone morning" },
          undefined,
          undefined,
          {} as never,
        );
        return { text: "Your timezone is Asia/Tokyo and I will keep summaries concise." };
      },
    };

    const router = new ThinRouter({
      memory,
      supervisor,
      backend,
      onCard: (card) => emittedCards.push(card),
    });

    const result = await router.handleMessage("What is my timezone?");
    expect(result.reply).toContain("Asia/Tokyo");
    expect(result.cards.map((c) => c.kind)).toEqual(["dialogue", "memory"]);
    expect(emittedCards).toHaveLength(2);
    expect(result.cards[1]?.title).toBe("Memory Provenance");
    expect(result.cards[1]?.provenance.length).toBeGreaterThanOrEqual(1);
  });

  it("dispatches worker via TaskSupervisor, streams socket events, and emits verified worker-done cards", async () => {
    const receipt: WorkerDoneReceipt = {
      taskId: "task-verify-1",
      workerKind: "pi",
      status: "completed",
      summary: "Implemented feature X",
      artifacts: [{ kind: "file", location: "src/x.ts", description: "New module" }],
      verification: { passed: true, evidence: "vitest passed (3/3)" },
      fileTrails: [{ path: "src/x.ts", changeType: "create", diffSummary: "+42 lines" }],
      ledgerSessionId: "sess-worker-1",
      nextActions: ["Review src/x.ts"],
    };

    supervisor.registerRunner("pi", {
      async execute(_spec, ctx) {
        ctx.emitState("running", "Running unit tests");
        return receipt;
      },
    });

    const socketEvents: SocketEvent[] = [];
    const client = new SocketBusClient(socketPath);
    client.onEvent((evt) => socketEvents.push(evt));
    await client.connect();

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
        if (!dispatchTool) {
          throw new Error("Expected dispatch_worker tool to be registered");
        }
        await dispatchTool.execute(
          "disp-1",
          {
            taskId: "task-verify-1",
            workerKind: "pi",
            goal: "Implement feature X",
            instructions: "Write src/x.ts and run tests",
          },
          undefined,
          undefined,
          {} as never,
        );
        return { text: "Dispatched task-verify-1." };
      },
    };

    const router = new ThinRouter({ memory, supervisor, backend });
    const turn = await router.handleMessage("Please implement feature X");
    expect(turn.dispatchedTaskIds).toContain("task-verify-1");

    const record = await supervisor.waitForTask("task-verify-1");
    expect(record.status).toBe("completed");

    // Allow NDJSON flush over Unix socket
    await new Promise((r) => setTimeout(r, 50));
    await client.close();

    const exitEvent = socketEvents.find((e) => e.type === "exit");
    expect(exitEvent).toBeDefined();
    if (!exitEvent) {
      throw new Error("Expected exit socket event");
    }

    const cards = router.socketEventToCards(exitEvent);
    expect(cards.map((c) => c.kind)).toEqual(["task", "memory"]);
    expect(cards[0]?.status).toBe("verified");
    expect(cards[0]?.title).toBe("✅ 后台任务 #task-verify-1 核验汇报");
    expect(cards[0]?.body).toContain("完成时间：");
    expect(cards[0]?.body).toContain("Implemented feature X");
    expect(cards[0]?.body).toContain("改动 1 个文件");
    expect(cards[0]?.body).not.toContain("口径与基线");
    expect(cards[1]?.title).toBe("已记录");
    expect(cards[1]?.provenance[0]?.layer).toBe("L3_LEDGER");

    expect(() => router.verifyReceipt({ taskId: "bad" })).toThrow();
  });

  it("renders user-facing Chinese progress copy without internal terms", () => {
    const base = {
      status: "completed",
      verification: { passed: true },
      fileTrails: [],
      summary: "Headless command completed (exit 0): 整理周报",
    };

    // completed + passed: strips the internal prefix and keeps the goal
    expect(presentTaskProgress(base)).toEqual({
      title: "任务完成",
      body: "整理周报",
    });

    // failed: prefers evidence, never leaks "exit code"/"Verification"
    expect(
      presentTaskProgress({
        status: "failed",
        verification: { passed: false, evidence: "Command exited with code 1" },
        fileTrails: [],
        summary: "Headless command failed (exit 1): 部署脚本",
      }),
    ).toEqual({ title: "任务失败", body: "部署脚本" });

    // completed but unverified: treated as failure
    expect(
      presentTaskProgress({
        status: "completed",
        verification: { passed: false, evidence: "2 个用例未通过" },
        fileTrails: [],
        summary: "Partial implementation",
      }),
    ).toEqual({ title: "任务失败", body: "2 个用例未通过" });

    // blocked: tells the user what is waiting on them
    expect(
      presentTaskProgress({
        status: "blocked",
        verification: { passed: false, evidence: "" },
        fileTrails: [],
        summary: "需要登录后继续",
      }),
    ).toEqual({ title: "等你确认", body: "需要登录后继续" });

    // other statuses: in-progress
    expect(
      presentTaskProgress({
        status: "partial",
        verification: { passed: true },
        fileTrails: [],
        summary: "部分完成",
      }),
    ).toEqual({ title: "进行中", body: "部分完成" });

    // file trails append a count, never the path list
    const withFiles = presentTaskProgress({
      status: "completed",
      verification: { passed: true },
      fileTrails: [
        { path: "src/a.ts", changeType: "create" },
        { path: "src/b.ts", changeType: "modify" },
      ],
      summary: "实现功能",
    });
    expect(withFiles.title).toBe("任务完成");
    expect(withFiles.body).toBe("实现功能，改动 2 个文件");

    // normal long reports (e.g. 4,000+ chars) are preserved without truncation
    const normalLongSummary = "摘要正文要点。".repeat(600);
    expect(normalLongSummary.length).toBeGreaterThan(4000);
    const normalLongBody = presentTaskProgress({
      status: "completed",
      verification: { passed: true },
      fileTrails: [],
      summary: normalLongSummary,
    });
    expect(normalLongBody.body).toBe(normalLongSummary);

    // oversized bodies are capped at TASK_BODY_MAX_CHARS
    const longBody = presentTaskProgress({
      status: "completed",
      verification: { passed: true },
      fileTrails: [],
      summary: "x".repeat(TASK_BODY_MAX_CHARS + 500),
    });
    expect(longBody.body.length).toBe(TASK_BODY_MAX_CHARS);
    expect(longBody.body.endsWith("…")).toBe(true);

    // pi / sedna / herdr internal prefixes and boilerplate are stripped
    expect(
      presentTaskProgress({
        status: "completed",
        verification: { passed: true },
        fileTrails: [],
        summary: "Pi session completed for task-42",
      }),
    ).toEqual({ title: "任务完成", body: "已完成" });
    expect(
      presentTaskProgress({
        status: "failed",
        verification: { passed: false },
        fileTrails: [],
        summary: "Pi session failed: 依赖安装超时",
      }),
    ).toEqual({ title: "任务失败", body: "依赖安装超时" });
    expect(
      presentTaskProgress({
        status: "failed",
        verification: { passed: false, evidence: "Action denied by user approval policy" },
        fileTrails: [],
        summary: "Pi task denied by approval policy: 删除生产表",
      }),
    ).toEqual({ title: "任务失败", body: "未获批准，已停止执行" });

    expect(
      presentTaskProgress({
        status: "completed",
        verification: { passed: true },
        fileTrails: [],
        summary: "Sedna task completed after handoff in session s-9",
      }),
    ).toEqual({ title: "任务完成", body: "已完成" });
    expect(
      presentTaskProgress({
        status: "failed",
        verification: { passed: false },
        fileTrails: [],
        summary: "Sedna task failed in session s-9: Agentic Sedna task failed: 页面加载超时",
      }),
    ).toEqual({ title: "任务失败", body: "页面加载超时" });

    expect(
      presentTaskProgress({
        status: "completed",
        verification: { passed: true },
        fileTrails: [],
        summary: "codex (task-7-codex) completed: 修复登录校验",
      }),
    ).toEqual({ title: "任务完成", body: "修复登录校验" });
    expect(
      presentTaskProgress({
        status: "failed",
        verification: {
          passed: false,
          evidence:
            "HerdrAdapter.isAvailable() returned false. Start the headless server via `herdr server` (or launch `herdr`).",
        },
        fileTrails: [],
        summary: "Herdr server is not running for codex",
      }),
    ).toEqual({ title: "任务失败", body: "遇到点问题，可以再试一次" });
    expect(
      presentTaskProgress({
        status: "failed",
        verification: {
          passed: false,
          evidence:
            "TernAdapter.isAvailable() returned false. Start the Tern daemon via `tern daemon --login` (or launch Tern.app).",
        },
        fileTrails: [],
        summary: "Tern daemon is not running for codex",
      }),
    ).toEqual({ title: "任务失败", body: "遇到点问题，可以再试一次" });
    expect(
      presentTaskProgress({
        status: "failed",
        verification: { passed: false },
        fileTrails: [],
        summary: "agy execution failed: 连接中断",
      }),
    ).toEqual({ title: "任务失败", body: "连接中断" });
    expect(
      presentTaskProgress({
        status: "failed",
        verification: {
          passed: false,
          evidence: "No command found in spec.metadata.command or spec.instructions",
        },
        fileTrails: [],
        summary: "Headless task missing command: 清理缓存",
      }),
    ).toEqual({ title: "任务失败", body: "缺少可执行命令" });

    // socketEventToCards(exit) without receipt uses friendly Chinese copy and formatted duration
    const router = new ThinRouter({ memory, supervisor });
    const baseExit = {
      type: "exit" as const,
      taskId: "t-exit-copy",
      workerKind: "headless" as const,
      timestamp: "2026-12-20T01:00:00.000Z",
    };

    const okShort = router.socketEventToCards({ ...baseExit, exitCode: 0, durationMs: 1234 });
    expect(okShort).toHaveLength(1);
    expect(okShort[0]?.title).toBe("任务完成");
    expect(okShort[0]?.body).toBe("已完成，用时 1.23 秒");

    const okMin = router.socketEventToCards({ ...baseExit, exitCode: 0, durationMs: 119_900 });
    expect(okMin[0]?.body).toBe("已完成，用时 2 分钟");

    const okMinSec = router.socketEventToCards({ ...baseExit, exitCode: 0, durationMs: 65_000 });
    expect(okMinSec[0]?.body).toBe("已完成，用时 1 分 5 秒");

    const failExit = router.socketEventToCards({
      ...baseExit,
      exitCode: 1,
      durationMs: 500,
      stderr: "exitCode=1 boom",
    });
    expect(failExit).toHaveLength(1);
    expect(failExit[0]?.title).toBe("任务失败");
    expect(failExit[0]?.body).toBe("遇到点问题，可以再试一次");
  });

  it("applies the fixed dispatch-confirmation template by default and disables it via config", async () => {
    supervisor.registerRunner("headless", {
      async execute(spec) {
        return {
          taskId: spec.taskId,
          workerKind: spec.workerKind,
          status: "completed",
          summary: "ok",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
        await dispatchTool?.execute(
          "call-dc-1",
          {
            taskId: "task-dc-1",
            workerKind: "headless",
            goal: "Check version",
            instructions: "echo v1",
          },
          undefined,
          undefined,
          {} as never,
        );
        return { text: "自由发挥的确认文案" };
      },
    };

    const onRouter = new ThinRouter({ memory, supervisor, backend });
    const onResult = await onRouter.handleMessage("查一下版本");
    expect(onResult.reply).toBe(
      "已派发 #task-dc-1：Check version，完成后把结果发回这里\n自由发挥的确认文案",
    );
    expect(onResult.dispatchedTaskIds).toContain("task-dc-1");

    const offRouter = new ThinRouter({
      memory,
      supervisor,
      backend,
      dispatchConfirmation: { enabled: false },
    });
    const offResult = await offRouter.handleMessage("查一下版本");
    expect(offResult.reply).toBe("自由发挥的确认文案");
  });

  it("disables the completion-report template via config and falls back to the legacy title", () => {
    const receipt: WorkerDoneReceipt = {
      taskId: "task-cr-1",
      workerKind: "pi",
      status: "completed",
      summary: "Implemented feature",
      artifacts: [],
      verification: { passed: true, evidence: "ok" },
      fileTrails: [],
      nextActions: [],
    };

    const off = new ThinRouter({ memory, supervisor, completionReport: { enabled: false } });
    const offCards = off.verifyReceipt(receipt);
    expect(offCards[0]?.title).toBe("任务完成");

    const on = new ThinRouter({ memory, supervisor });
    const onCards = on.verifyReceipt({
      ...receipt,
      report: { metricName: "用例数", baseline: "昨天", change: "+2" },
    });
    expect(onCards[0]?.title).toBe("✅ 后台任务 #task-cr-1 核验汇报");
    expect(onCards[0]?.body).toContain("口径与基线：口径：用例数；对比基线：昨天；变化：+2");
  });

  it("archives pre-compaction transcript to L3 and stores validated 6-part L2RollingRecap", () => {
    const router = new ThinRouter({ memory, supervisor });
    const result = router.compactSession({
      sessionId: "sess-compact-99",
      channel: "cli",
      transcriptJsonl: '{"role":"user","text":"hello"}\n{"role":"assistant","text":"hi"}\n',
      recap: {
        goal: "Ship Phase 1 router",
        decisions: ["Use pi-coding-agent", "Pin L0"],
        state: "Router tests passing",
        artifacts: ["packages/router/src/router.ts"],
        risks: ["Missing live API key in CI"],
        next: ["Wire CLI channel"],
      },
    });

    expect(result.ledgerSessionId).toBe("sess-compact-99");
    expect(result.recap.goal).toBe("Ship Phase 1 router");

    const latest = memory.l2.getLatestRecap();
    expect(latest).not.toBeNull();
    expect(latest?.ledgerSessionId).toBe("sess-compact-99");
    expect(latest?.decisions).toEqual(["Use pi-coding-agent", "Pin L0"]);

    const archived = memory.l3.drilldown("sess-compact-99");
    expect(archived).not.toBeNull();
    expect(archived?.transcriptJsonl).toContain('"role":"assistant"');
  });

  it("recognizes DEEPSEEK_API_KEY and resolves DeepSeek-V4.1-Flash (deepseek-flash) with multimodal input", () => {
    expect(hasConfiguredLlmKey({ DEEPSEEK_API_KEY: "sk-test-placeholder" })).toBe(true);

    const authStorage = AuthStorage.inMemory();
    const modelRegistry = ModelRegistry.inMemory(authStorage);
    registerDeepSeekV41Flash(modelRegistry);

    const resolved = resolveRouterModelConfig(modelRegistry, {
      DEEPSEEK_API_KEY: "sk-test-placeholder",
    });
    expect(resolved.thinkingLevel).toBe("off");
    expect(resolved.model?.provider).toBe("deepseek");
    expect(resolved.model?.id).toBe("deepseek-flash");
    expect(resolved.model?.input).toEqual(["text", "image"]);
  });

  it("recognizes GEMINI_API_KEY and defaults to google/gemini-4-helium with multimodal input and overrides", () => {
    expect(hasConfiguredLlmKey({ GEMINI_API_KEY: "AIza-test-placeholder" })).toBe(true);

    const authStorage = AuthStorage.inMemory();
    const modelRegistry = ModelRegistry.inMemory(authStorage);
    registerDeepSeekV41Flash(modelRegistry);
    registerGoogleGeminiModels(modelRegistry);

    const resolved = resolveRouterModelConfig(modelRegistry, {
      GEMINI_API_KEY: "AIza-test-placeholder",
      DEEPSEEK_API_KEY: "sk-test-placeholder",
    });
    expect(resolved.thinkingLevel).toBe("off");
    expect(resolved.model?.provider).toBe("google");
    expect(resolved.model?.id).toBe(DEFAULT_GOOGLE_HELIUM_MODEL_ID);
    expect(resolved.model?.input).toEqual(["text", "image"]);

    const hydrogen = resolveRouterModelConfig(modelRegistry, {
      GEMINI_API_KEY: "AIza-test-placeholder",
      PA_PROVIDER: "google",
      PA_MODEL: "gemini-4-hydrogen",
    });
    expect(hydrogen.model?.provider).toBe("google");
    expect(hydrogen.model?.id).toBe("gemini-4-hydrogen");

    const deepseekExplicit = resolveRouterModelConfig(modelRegistry, {
      GEMINI_API_KEY: "AIza-test-placeholder",
      DEEPSEEK_API_KEY: "sk-test-placeholder",
      PA_PROVIDER: "deepseek",
    });
    expect(deepseekExplicit.model?.provider).toBe("deepseek");
    expect(deepseekExplicit.model?.id).toBe("deepseek-flash");
  });

  it("synthesizes L2RollingRecap from session entries and renders approval_required actions", () => {
    const entries = [
      {
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: "2026-12-17T10:00:00.000Z",
        message: { role: "user", content: "Organize my calendar", timestamp: 1 },
      },
    ] as unknown as Parameters<typeof buildAutoCompactionRecap>[0];

    const recap = buildAutoCompactionRecap(entries, "Summarized calendar workflow");
    expect(recap.goal).toContain("Organize my calendar");
    expect(recap.state).toContain("Summarized calendar workflow");
    expect(serializeSessionEntries(entries)).toContain("Organize my calendar");

    const router = new ThinRouter({ memory, supervisor });
    const cards = router.socketEventToCards({
      type: "block",
      taskId: "t-app-1",
      workerKind: "pi",
      blockKind: "approval_required",
      reason: "Force push requested",
      resumeHint: "Approve or deny",
      timestamp: "2026-12-17T10:00:00.000Z",
    });
    expect(cards[0]?.actions?.map((a) => a.command)).toEqual(["/approve t-app-1", "/deny t-app-1"]);
  });

  it("enforces 16KB hard cap and reports Zone A/B/C budget", () => {
    for (let i = 0; i < 30; i++) {
      memory.l1.slots.setSlot(`slot_${i}`, `value_${"x".repeat(80)}_${i}`, "test");
    }
    const router = new ThinRouter({ memory, supervisor });
    const hugeRuntime = "RUNTIME_INFO ".repeat(1_000);
    const prompt = router.buildSystemPrompt(hugeRuntime);
    const report = router.getSystemPromptBudgetReport(hugeRuntime);

    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(SYSTEM_PROMPT_TOTAL_MAX_BYTES);
    expect(report.totalBytes).toBeLessThanOrEqual(SYSTEM_PROMPT_TOTAL_MAX_BYTES);
    expect(report.zoneABytes).toBeLessThanOrEqual(8_192);
    expect(report.zoneBBytes).toBeLessThanOrEqual(4_096);
    expect(report.zoneCBytes).toBeLessThanOrEqual(4_096);
    expect(prompt.startsWith(router.buildSystemPromptPrefix())).toBe(true);
    expect(report.l0Sha256).toBe(router.getL0Metadata().sha256);
  });

  it("injects DEFAULT_ROUTER_RUNTIME_SKELETON within Zone C and documents headless/tool routing", async () => {
    const skeletonBytes = Buffer.byteLength(DEFAULT_ROUTER_RUNTIME_SKELETON, "utf8");
    expect(skeletonBytes).toBeLessThanOrEqual(ZONE_C_RUNTIME_MAX_BYTES);
    expect(skeletonBytes).toBeGreaterThanOrEqual(500);
    expect(skeletonBytes).toBeLessThanOrEqual(1_500);

    const router = new ThinRouter({ memory, supervisor });
    const l0Prefix = router.buildSystemPromptPrefix();

    // Direct ThinRouter system prompt
    const prompt = router.buildSystemPrompt();
    const report = router.getSystemPromptBudgetReport();
    expect(prompt.startsWith(l0Prefix)).toBe(true);
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(SYSTEM_PROMPT_TOTAL_MAX_BYTES);
    expect(report.zoneCBytes).toBeLessThanOrEqual(ZONE_C_RUNTIME_MAX_BYTES);
    for (const token of [
      "Fast Triage",
      "pi",
      "headless",
      "ego",
      "handOff",
      "herdr",
      "codex",
      "gemini",
      "devin",
      "memory_recall",
      "memory_write",
      "obelisk_search",
      "ledger",
      "worktree",
      "reminder",
      "dispatch_worker",
      "dispatch_batch",
      "message_worker",
      "inspect_worker",
      "resume_blocked_task",
      "dreaming",
      "dream_status",
      "write-bound",
      "Routing records",
      "circuit breaker",
      "coalesce",
    ]) {
      expect(prompt).toContain(token);
    }

    // dispatch_worker & dispatch_batch keep essential rules without duplicating Zone C guide
    const dispatchTool = router.createRouterTools().find((t) => t.name === "dispatch_worker");
    expect(dispatchTool).toBeDefined();
    expect(dispatchTool?.description).toContain("headless");
    expect(dispatchTool?.description).toContain("literal shell cmd");
    expect(dispatchTool?.description).toContain("herdr");
    expect(dispatchTool?.description).toContain("tern");
    expect(dispatchTool?.description).toContain("pa-daemon");
    const batchTool = router.createRouterTools().find((t) => t.name === "dispatch_batch");
    expect(batchTool?.description).toContain("tern");

    // PiRouterModelBackend preserves skeleton even when runtime prompt overflows 4KB
    const backend = new PiRouterModelBackend({
      memory,
      authStorage: AuthStorage.inMemory(),
    });
    await backend.ensureSession({
      userMessage: "init",
      systemPrompt: prompt,
      systemPromptPrefix: l0Prefix,
      l0: router.getL0Metadata(),
      zoneB: memory.renderZoneB(),
      tools: router.createRouterTools(),
      memory,
      supervisor,
    });
    const pinned = backend.buildPinnedSystemPrompt(
      `You are an expert coding assistant operating inside pi.\nCurrent date: 2026-12-25\nPI_RUNTIME ${"Z".repeat(10_000)}`,
    );
    if (!pinned) {
      throw new Error("Expected pinned system prompt to be assembled");
    }
    expect(pinned.text.startsWith(l0Prefix)).toBe(true);
    expect(Buffer.byteLength(pinned.text, "utf8")).toBeLessThanOrEqual(
      SYSTEM_PROMPT_TOTAL_MAX_BYTES,
    );
    expect(pinned.report.zoneCBytes).toBeLessThanOrEqual(ZONE_C_RUNTIME_MAX_BYTES);
    expect(pinned.report.zoneCBytes).toBeLessThanOrEqual(1_500);
    expect(pinned.text).not.toContain("PI_RUNTIME");
    expect(pinned.text).not.toContain("You are an expert coding assistant operating inside pi");
    expect(pinned.text).not.toContain("Current date:");
    expect(pinned.text).toContain("headless");
    expect(pinned.text).toContain("obelisk_search");
    expect(pinned.text).toContain("message_worker");
    expect(pinned.text).toContain("inspect_worker");

    // Does not duplicate skeleton when already present in raw prompt
    const deduped = backend.buildPinnedSystemPrompt(prompt);
    if (!deduped) {
      throw new Error("Expected deduped pinned system prompt to be assembled");
    }
    expect(deduped.text.split(DEFAULT_ROUTER_RUNTIME_SKELETON).length - 1).toBe(1);

    await backend.dispose();
  });

  it("pins Zone A + Zone B snapshot per session across background Dreaming runs until /new", async () => {
    memory.l1.slots.setSlot("city", "Beijing", "test");

    const backend = new PiRouterModelBackend({
      memory,
      authStorage: AuthStorage.inMemory(),
    });
    const router = new ThinRouter({ memory, supervisor, backend });

    await backend.ensureSession({
      userMessage: "init",
      systemPrompt: router.buildSystemPrompt(),
      systemPromptPrefix: router.buildSystemPromptPrefix(),
      l0: router.getL0Metadata(),
      zoneB: memory.renderZoneB(),
      tools: router.createRouterTools(),
      memory,
      supervisor,
    });

    const beforeDream = backend.buildPinnedSystemPrompt("Runtime A");
    expect(beforeDream).not.toBeNull();
    if (!beforeDream) {
      throw new Error("Expected beforeDream pinned prompt");
    }
    expect(beforeDream.text).toContain("city: Beijing");
    expect(beforeDream.report.totalBytes).toBeLessThanOrEqual(SYSTEM_PROMPT_TOTAL_MAX_BYTES);

    // Background Dreaming updates city -> Tokyo
    const dreamRun = await memory.dream.run({
      triggerMode: "manual",
      force: true,
      generator: async () => ({
        upsertSlots: [{ key: "city", value: "Tokyo", reason: "relocated" }],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [],
      }),
    });
    expect(dreamRun.status).toBe("completed");

    // Mid-session prompt MUST remain pinned to Beijing and <= 16KB even with huge runtime prompt
    const duringSession = backend.buildPinnedSystemPrompt("Y".repeat(10_000));
    expect(duringSession).not.toBeNull();
    if (!duringSession) {
      throw new Error("Expected duringSession pinned prompt");
    }
    expect(duringSession.text).toContain("city: Beijing");
    expect(duringSession.text).not.toContain("city: Tokyo");
    expect(duringSession.report.totalBytes).toBeLessThanOrEqual(SYSTEM_PROMPT_TOTAL_MAX_BYTES);

    // /new resets session and picks up the new Dreamed Zone B snapshot
    await router.newSession();
    await backend.ensureSession({
      userMessage: "after-new",
      systemPrompt: router.buildSystemPrompt(),
      systemPromptPrefix: router.buildSystemPromptPrefix(),
      l0: router.getL0Metadata(),
      zoneB: memory.renderZoneB(),
      tools: router.createRouterTools(),
      memory,
      supervisor,
    });

    const afterNew = backend.buildPinnedSystemPrompt("Runtime B");
    expect(afterNew).not.toBeNull();
    if (!afterNew) {
      throw new Error("Expected afterNew pinned prompt");
    }
    expect(afterNew.text).toContain("city: Tokyo");
    expect(afterNew.text).not.toContain("city: Beijing");

    await router.dispose();
  });

  it("supports obelisk_search tool L3 fallback, topics in memory_recall, and onActivity hook", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-router-obelisk-fallback-"));
    const fallbackMemory = new MemoryStore({
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir: path.join(tmpDir, "l0"),
      obelisk: { binPath: "/nonexistent/obelisk-binary" },
    });
    try {
      fallbackMemory.l3.appendSession({
        id: "sess-obelisk-fallback",
        channel: "cli",
        transcriptJsonl: '{"role":"user","text":"obelisk fallback query target"}\n',
        summary: "Obelisk fallback session",
      });
      fallbackMemory.l1.topics.upsertTopic({
        slug: "dreaming-arch",
        title: "Dreaming Architecture",
        summary: "Nightly consolidation into Zone B",
        synonyms: ["consolidation"],
        ledgerRefs: ["sess-obelisk-fallback"],
        weight: 2,
      });

      let activityCalls = 0;
      const backend: RouterModelBackend = {
        async runTurn(ctx) {
          const recallTool = ctx.tools.find((t) => t.name === "memory_recall");
          if (!recallTool) {
            throw new Error("Expected memory_recall tool to be registered");
          }
          const recallRes = await recallTool.execute(
            "recall-topics",
            { query: "consolidation" },
            undefined,
            undefined,
            {} as never,
          );
          const recallDetails = recallRes.details as { topics: Array<{ slug: string }> };
          expect(recallDetails.topics.some((t) => t.slug === "dreaming-arch")).toBe(true);

          const obeliskTool = ctx.tools.find((t) => t.name === "obelisk_search");
          expect(obeliskTool).toBeDefined();
          if (!obeliskTool) {
            throw new Error("Expected obelisk_search tool to be registered");
          }
          const obeliskRes = await obeliskTool.execute(
            "obelisk-1",
            { query: "fallback" },
            undefined,
            undefined,
            {} as never,
          );
          const obeliskDetails = obeliskRes.details as {
            source: string;
            hits: Array<{ id: string }>;
          };
          expect(obeliskDetails.source).toBe("l3_fallback");
          expect(obeliskDetails.hits.some((h) => h.id === "sess-obelisk-fallback")).toBe(true);

          return { text: "Checked topics and obelisk." };
        },
      };

      const router = new ThinRouter({
        memory: fallbackMemory,
        supervisor,
        backend,
        onActivity: () => {
          activityCalls += 1;
        },
      });

      const turn = await router.handleMessage("Search memory and obelisk");
      expect(activityCalls).toBe(1);
      const memoryCard = turn.cards.find((c) => c.kind === "memory");
      expect(memoryCard).toBeDefined();
      if (!memoryCard) {
        throw new Error("Expected memory card");
      }
      expect(memoryCard.provenance.some((p) => p.layer === "L1_TOPIC")).toBe(true);
      expect(memoryCard.provenance.some((p) => p.layer === "L3_LEDGER")).toBe(true);
    } finally {
      fallbackMemory.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts JSON from raw or fenced LLM outputs", () => {
    const fenced = '```json\n{"upsertSlots":[],"deleteSlots":[]}\n```';
    expect(extractJsonFromLlmOutput(fenced)).toEqual({ upsertSlots: [], deleteSlots: [] });
    expect(extractJsonFromLlmOutput('{"upsertSlots":[]}')).toEqual({ upsertSlots: [] });
  });

  it("executes message_worker and inspect_worker router tools against TaskSupervisor", async () => {
    const receivedMessages: Array<{ mode: string; text: string }> = [];
    let releaseTask!: () => void;
    const taskHold = new Promise<void>((resolve) => {
      releaseTask = resolve;
    });

    supervisor.registerRunner("pi", {
      async execute(spec, ctx) {
        ctx.onSteeringMessage((msg) => {
          receivedMessages.push({ mode: msg.mode, text: msg.text });
        });
        ctx.registerInspector(() => "line-1\nline-2\nline-3");
        ctx.emitState("running", "Working on refactor");
        await taskHold;
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "Done after steering",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    await supervisor.dispatch({
      taskId: "task-comms-1",
      workerKind: "pi",
      goal: "Refactor router tools",
      instructions: "Wait for steering",
    });

    const router = new ThinRouter({ memory, supervisor });
    const tools = router.createRouterTools();
    const messageTool = tools.find((t) => t.name === "message_worker");
    const inspectTool = tools.find((t) => t.name === "inspect_worker");
    if (!messageTool || !inspectTool) {
      throw new Error("Expected message_worker and inspect_worker tools to be registered");
    }

    const msgRes = await messageTool.execute(
      "msg-1",
      { taskId: "task-comms-1", text: "Focus on unit tests first", mode: "steer" },
      undefined,
      undefined,
      {} as never,
    );
    const msgDetails = msgRes.details as { direction: string; mode: string; text: string };
    expect(msgDetails.direction).toBe("router_to_worker");
    expect(msgDetails.mode).toBe("steer");
    expect(receivedMessages).toEqual([{ mode: "steer", text: "Focus on unit tests first" }]);

    const inspectRes = await inspectTool.execute(
      "insp-1",
      { taskId: "task-comms-1", tailLines: 20 },
      undefined,
      undefined,
      {} as never,
    );
    const inspectDetails = inspectRes.details as {
      taskId: string;
      status: string;
      outputTail?: string;
      recentMessages: Array<{ text: string }>;
    };
    expect(inspectDetails.taskId).toBe("task-comms-1");
    expect(inspectDetails.status).toBe("running");
    expect(inspectDetails.outputTail).toContain("line-3");
    expect(inspectDetails.recentMessages.some((m) => m.text === "Focus on unit tests first")).toBe(
      true,
    );
    expect(Buffer.byteLength(JSON.stringify(inspectDetails), "utf8")).toBeLessThanOrEqual(2048);

    releaseTask();
    await supervisor.waitForTask("task-comms-1");
  });

  it("throttles inspect_worker: same-turn repeat, cooldown window, and unchanged fingerprint", async () => {
    let inspectorOutput = "line-1\nline-2";
    let releaseInspect!: () => void;
    const inspectHold = new Promise<void>((resolve) => {
      releaseInspect = resolve;
    });

    supervisor.registerRunner("pi", {
      async execute(spec, ctx) {
        ctx.registerInspector(() => inspectorOutput);
        await inspectHold;
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "Inspect throttle done",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    await supervisor.dispatch({
      taskId: "task-inspect-throttle",
      workerKind: "pi",
      goal: "Inspect throttle task",
      instructions: "Stay running while inspected",
    });

    const router = new ThinRouter({
      memory,
      supervisor,
      backend: { runTurn: async () => ({ text: "ok" }) },
    });
    const inspectTool = router.createRouterTools().find((t) => t.name === "inspect_worker");
    if (!inspectTool) {
      throw new Error("Expected inspect_worker tool to be registered");
    }

    const exec = (callId: string, tailLines?: number) =>
      inspectTool.execute(
        callId,
        { taskId: "task-inspect-throttle", ...(tailLines ? { tailLines } : {}) },
        undefined,
        undefined,
        {} as never,
      );

    type InspectDetails = {
      taskId?: string;
      status?: string;
      outputTail?: string;
      throttled?: boolean;
      reason?: string;
      unchanged?: boolean;
    };
    const detailsOf = (res: { details: unknown }): InspectDetails => res.details as InspectDetails;

    const nowSpy = vi.spyOn(Date, "now");
    let nowMs = 1_700_000_000_000;
    nowSpy.mockImplementation(() => nowMs);

    try {
      // 1. First call returns the full snapshot (no throttling, no unchanged flag).
      const firstDetails = detailsOf(await exec("insp-1", 20));
      expect(firstDetails.unchanged).toBeUndefined();
      expect(firstDetails.throttled).toBeUndefined();
      expect(firstDetails.outputTail).toContain("line-2");

      // 2. Second call within the same turn is short-circuited and leaks no outputTail.
      const sameTurnDetails = detailsOf(await exec("insp-2", 20));
      expect(sameTurnDetails.throttled).toBe(true);
      expect(sameTurnDetails.reason).toBe("already_inspected_this_turn");
      expect(sameTurnDetails.outputTail).toBeUndefined();

      // 3. A new turn clears the same-turn marker, but the cooldown still applies.
      await router.handleMessage("ping");
      nowMs += 10_000;
      const cooldownDetails = detailsOf(await exec("insp-3", 20));
      expect(cooldownDetails.throttled).toBe(true);
      expect(cooldownDetails.reason).toBe("cooldown");
      expect(cooldownDetails.outputTail).toBeUndefined();

      // 4. Cooldown expired but content unchanged -> unchanged: true, outputTail omitted.
      nowMs += 30_000;
      const unchangedDetails = detailsOf(await exec("insp-4", 20));
      expect(unchangedDetails.unchanged).toBe(true);
      expect(unchangedDetails.outputTail).toBeUndefined();
      expect(unchangedDetails.throttled).toBeUndefined();

      // 5. New turn + changed outputTail -> full snapshot again.
      await router.handleMessage("ping-2");
      inspectorOutput = "line-1\nline-2\nline-3";
      nowMs += 31_000;
      const changedDetails = detailsOf(await exec("insp-5", 20));
      expect(changedDetails.unchanged).toBeUndefined();
      expect(changedDetails.outputTail).toContain("line-3");
    } finally {
      nowSpy.mockRestore();
      releaseInspect();
      await supervisor.waitForTask("task-inspect-throttle");
    }
  });

  it("supports head, range, and grep drilldown via inspect_worker while enforcing per-turn drilldown bounds", async () => {
    let releaseTask!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseTask = resolve;
    });

    const lines = Array.from({ length: 100 }, (_, i) => {
      const n = i + 1;
      if (n === 1) return "START_HEADER_LINE";
      if (n === 42) return "ERROR: root cause at line 42";
      if (n === 100) return "END_FOOTER_LINE";
      return `body-line-${n}`;
    });
    const fullOutput = lines.join("\n");

    supervisor.registerRunner("headless", {
      async execute(spec, ctx) {
        ctx.registerInspector((_tailLines, query) => {
          if (!query) return fullOutput;
          if (query.head) {
            return {
              text: lines.slice(0, query.head).join("\n"),
              meta: { totalLines: lines.length, totalBytes: fullOutput.length, mode: "head" },
            };
          }
          if (query.range) {
            const slice = lines.slice(query.range.startLine - 1, query.range.endLine);
            return {
              text: slice
                .map((l, idx) => `L${(query.range?.startLine ?? 1) + idx}: ${l}`)
                .join("\n"),
              meta: { totalLines: lines.length, totalBytes: fullOutput.length, mode: "range" },
            };
          }
          if (query.grep) {
            const needle = query.grep.toLowerCase();
            const hits = lines
              .map((l, idx) => ({ l, n: idx + 1 }))
              .filter(({ l }) => l.toLowerCase().includes(needle));
            return {
              text: hits.map(({ l, n }) => `L${n}: ${l}`).join("\n"),
              meta: {
                totalLines: lines.length,
                totalBytes: fullOutput.length,
                mode: "grep",
                matchCount: hits.length,
              },
            };
          }
          return fullOutput;
        });
        await hold;
        return {
          taskId: spec.taskId,
          workerKind: "headless",
          status: "completed",
          summary: "Done",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    await supervisor.dispatch({
      taskId: "task-drill-router-1",
      workerKind: "headless",
      goal: "Drilldown router test",
      instructions: "Hold for inspect_worker drilldown",
    });

    const router = new ThinRouter({
      memory,
      supervisor,
      backend: { runTurn: async () => ({ text: "ok" }) },
    });
    const inspectTool = router.createRouterTools().find((t) => t.name === "inspect_worker");
    if (!inspectTool) {
      throw new Error("Expected inspect_worker tool to be registered");
    }

    try {
      const headRes = await inspectTool.execute(
        "d-head",
        { taskId: "agent://task-drill-router-1", head: 2 },
        undefined,
        undefined,
        {} as never,
      );
      const headDetails = headRes.details as {
        outputTail?: string;
        outputMeta?: { mode?: string };
      };
      expect(headDetails.outputTail).toContain("START_HEADER_LINE");
      expect(headDetails.outputMeta?.mode).toBe("head");
      expect(Buffer.byteLength(JSON.stringify(headDetails), "utf8")).toBeLessThanOrEqual(2048);

      // Identical drilldown in the same turn is throttled
      const dupHeadRes = await inspectTool.execute(
        "d-head-dup",
        { taskId: "agent://task-drill-router-1", head: 2 },
        undefined,
        undefined,
        {} as never,
      );
      expect((dupHeadRes.details as { throttled?: boolean; reason?: string }).throttled).toBe(true);
      expect((dupHeadRes.details as { reason?: string }).reason).toBe(
        "already_inspected_this_turn",
      );

      // Distinct range and grep drilldowns succeed within the same turn (up to 3 total)
      const rangeRes = await inspectTool.execute(
        "d-range",
        { taskId: "task-drill-router-1", range: { startLine: 41, endLine: 43 } },
        undefined,
        undefined,
        {} as never,
      );
      expect((rangeRes.details as { outputTail?: string }).outputTail).toContain(
        "L42: ERROR: root cause at line 42",
      );

      const grepRes = await inspectTool.execute(
        "d-grep",
        { taskId: "task-drill-router-1", grep: "root cause" },
        undefined,
        undefined,
        {} as never,
      );
      const grepDetails = grepRes.details as {
        outputTail?: string;
        outputMeta?: { matchCount?: number };
      };
      expect(grepDetails.outputTail).toContain("L42: ERROR: root cause at line 42");
      expect(grepDetails.outputMeta?.matchCount).toBe(1);

      // 4th distinct drilldown in the same turn hits drilldown_turn_limit
      const fourthRes = await inspectTool.execute(
        "d-fourth",
        { taskId: "task-drill-router-1", head: 5 },
        undefined,
        undefined,
        {} as never,
      );
      expect((fourthRes.details as { throttled?: boolean; reason?: string }).throttled).toBe(true);
      expect((fourthRes.details as { reason?: string }).reason).toBe("drilldown_turn_limit");
    } finally {
      releaseTask();
      await supervisor.waitForTask("task-drill-router-1");
    }
  });

  it("auto-answers need_input from L1 slots (key or choice match) and escalates on miss with numbered choices", async () => {
    memory.l1.slots.setSlot("timezone", "Asia/Tokyo", "profile");
    memory.l1.slots.setSlot("pkg_tooling", "pnpm", "repo");

    const emittedCards: LayeredCard[] = [];
    const router = new ThinRouter({
      memory,
      supervisor,
      onCard: (card) => emittedCards.push(card),
    });

    // Non-need_input block is ignored
    const ignored = await router.tryAutoAnswerNeedInput({
      type: "block",
      taskId: "task-app-ignored",
      workerKind: "pi",
      blockKind: "approval_required",
      reason: "timezone?",
      resumeHint: "Approve",
      timestamp: new Date().toISOString(),
    });
    expect(ignored).toEqual({ answered: false, provenance: [] });
    expect(emittedCards).toHaveLength(0);

    // Live worker waiting on askRouter for timezone
    let capturedTimezone = "";
    supervisor.registerRunner("pi", {
      async execute(spec, ctx) {
        capturedTimezone = await ctx.askRouter("What is your timezone?");
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: `Used ${capturedTimezone}`,
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    await supervisor.dispatch({
      taskId: "task-ask-tz",
      workerKind: "pi",
      goal: "Format timestamps",
      instructions: "Ask for timezone",
    });
    await new Promise((r) => setTimeout(r, 20));

    const hitEvent: BlockEvent = {
      type: "block",
      taskId: "task-ask-tz",
      workerKind: "pi",
      blockKind: "need_input",
      reason: "What is your timezone?",
      resumeHint: "Answer",
      timestamp: new Date().toISOString(),
    };
    const hit = await router.tryAutoAnswerNeedInput(hitEvent);
    expect(hit.answered).toBe(true);
    expect(hit.answer).toBe("Asia/Tokyo");
    expect(hit.provenance).toHaveLength(1);
    expect(hit.provenance[0]?.layer).toBe("L1_SLOT");
    expect(hit.provenance[0]?.refId).toBe("timezone");

    const done = await supervisor.waitForTask("task-ask-tz");
    expect(done.status).toBe("completed");
    expect(capturedTimezone).toBe("Asia/Tokyo");

    const autoCard = emittedCards[emittedCards.length - 1];
    expect(autoCard?.kind).toBe("memory");
    expect(autoCard?.body).toContain("Asia/Tokyo");
    expect(autoCard?.provenance[0]?.refId).toBe("timezone");

    // Choice match (case-insensitive) against recalled slot value on a real blocked task
    let capturedChoice = "";
    supervisor.registerRunner("sedna", {
      async execute(spec, ctx) {
        capturedChoice = await ctx.askRouter("Which one should I pick?", ["NPM", "PNPM", "Yarn"]);
        return {
          taskId: spec.taskId,
          workerKind: "sedna",
          status: "completed",
          summary: `Picked ${capturedChoice}`,
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    await supervisor.dispatch({
      taskId: "task-ask-choice",
      workerKind: "sedna",
      goal: "Pick package manager",
      instructions: "Ask for package manager",
    });
    await new Promise((r) => setTimeout(r, 20));

    const choiceHit = await router.tryAutoAnswerNeedInput({
      type: "block",
      taskId: "task-ask-choice",
      workerKind: "sedna",
      blockKind: "need_input",
      reason: "Which one should I pick?",
      choices: ["NPM", "PNPM", "Yarn"],
      resumeHint: "Answer",
      timestamp: new Date().toISOString(),
    });
    expect(choiceHit.answered).toBe(true);
    expect(choiceHit.answer).toBe("PNPM");
    expect(choiceHit.provenance[0]?.refId).toBe("pkg_tooling");
    const choiceDone = await supervisor.waitForTask("task-ask-choice");
    expect(choiceDone.status).toBe("completed");
    expect(capturedChoice).toBe("PNPM");

    // When resumeTask throws (e.g. unknown/non-blocked taskId), do NOT emit auto-answer card
    const cardsBeforeThrow = emittedCards.length;
    const failedResume = await router.tryAutoAnswerNeedInput({
      type: "block",
      taskId: "task-nonexistent-blocked",
      workerKind: "pi",
      blockKind: "need_input",
      reason: "What is your timezone?",
      resumeHint: "Answer",
      timestamp: new Date().toISOString(),
    });
    expect(failedResume).toEqual({ answered: false, provenance: [] });
    expect(emittedCards).toHaveLength(cardsBeforeThrow);

    // Miss escalates with numbered choices and /resume + /msg hints
    const missEvent: BlockEvent = {
      type: "block",
      taskId: "task-ask-miss",
      workerKind: "pi",
      blockKind: "need_input",
      reason: "Which deployment region?",
      choices: ["us-east-1", "ap-northeast-1"],
      resumeHint: "Answer via /resume",
      timestamp: new Date().toISOString(),
    };
    const miss = await router.tryAutoAnswerNeedInput(missEvent);
    expect(miss).toEqual({ answered: false, provenance: [] });
    const escalated = emittedCards[emittedCards.length - 1];
    expect(escalated?.kind).toBe("task");
    expect(escalated?.status).toBe("blocked");
    expect(escalated?.body).toContain("1. us-east-1");
    expect(escalated?.body).toContain("2. ap-northeast-1");
    expect(escalated?.body).toContain("/resume task-ask-miss <answer>");
    expect(escalated?.body).toContain("/msg task-ask-miss <answer>");

    // socketEventToCards also includes choices for need_input
    const socketCards = router.socketEventToCards(missEvent);
    expect(socketCards[0]?.body).toContain("1. us-east-1");
    expect(socketCards[0]?.body).toContain("2. ap-northeast-1");
  });

  it("caps verifyReceiptWithRework follow-up messages at maxAutoReworks = 2", async () => {
    const receivedFollowups: string[] = [];
    let releaseTask!: () => void;
    const taskHold = new Promise<void>((resolve) => {
      releaseTask = resolve;
    });

    supervisor.registerRunner("pi", {
      async execute(spec, ctx) {
        ctx.onSteeringMessage((msg) => {
          if (msg.mode === "followup") {
            receivedFollowups.push(msg.text);
          }
        });
        await taskHold;
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "Finished after reworks",
          artifacts: [],
          verification: { passed: true, evidence: "all green" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    await supervisor.dispatch({
      taskId: "task-rework-1",
      workerKind: "pi",
      goal: "Ship feature Y",
      instructions: "Implement and verify",
    });

    const router = new ThinRouter({ memory, supervisor });
    const failingReceipt: WorkerDoneReceipt = {
      taskId: "task-rework-1",
      workerKind: "pi",
      status: "completed",
      summary: "Partial implementation",
      artifacts: [],
      verification: { passed: false, evidence: "2 unit tests failed" },
      fileTrails: [],
      nextActions: ["Fix failing assertions"],
    };

    const r1 = await router.verifyReceiptWithRework(failingReceipt, {
      originalSpec: {
        taskId: "task-rework-1",
        workerKind: "pi",
        goal: "Ship feature Y",
        instructions: "Implement and verify",
      },
    });
    expect(r1.needsRework).toBe(true);
    expect(r1.reworkAttempt).toBe(1);
    expect(r1.reworkMessageSent).toBe(true);
    expect(r1.cards.map((c) => c.kind)).toEqual(["task", "memory"]);

    const r2 = await router.verifyReceiptWithRework(failingReceipt);
    expect(r2.needsRework).toBe(true);
    expect(r2.reworkAttempt).toBe(2);
    expect(r2.reworkMessageSent).toBe(true);

    const r3 = await router.verifyReceiptWithRework(failingReceipt);
    expect(r3.needsRework).toBe(false);
    expect(r3.reworkAttempt).toBe(2);
    expect(r3.reworkMessageSent).toBe(false);

    expect(receivedFollowups).toHaveLength(2);
    expect(receivedFollowups[0]).toContain("attempt 1/2");
    expect(receivedFollowups[0]).toContain("Ship feature Y");
    expect(receivedFollowups[1]).toContain("attempt 2/2");

    const passingRes = await router.verifyReceiptWithRework({
      ...failingReceipt,
      verification: { passed: true, evidence: "all green" },
    });
    expect(passingRes.needsRework).toBe(false);
    expect(passingRes.reworkMessageSent).toBe(false);

    releaseTask();
    await supervisor.waitForTask("task-rework-1");
  });

  it("enforces CalmGuard state debounce, background quiet policy, and failure circuit breaker", () => {
    expect(DEFAULT_CALM_POLICY.stateDebounceMs).toBe(3000);
    expect(DEFAULT_CALM_POLICY.failureThreshold).toBe(3);
    expect(DEFAULT_CALM_POLICY.failureWindowMs).toBe(300_000);
    expect(DEFAULT_CALM_POLICY.cooldownMs).toBe(60_000);

    const guard = new CalmGuard();

    // State debounce suppresses rapid intermediate states for same taskId
    expect(guard.shouldNotifyState("t1", "running", 1_000)).toBe(true);
    expect(guard.shouldNotifyState("t1", "running", 2_500)).toBe(false);
    expect(guard.shouldNotifyState("t1", "starting", 3_999)).toBe(false);
    expect(guard.shouldNotifyState("t1", "running", 4_000)).toBe(true);

    // Other taskId is independent
    expect(guard.shouldNotifyState("t2", "running", 4_100)).toBe(true);

    // Terminal / actionable states ALWAYS pass through
    for (const terminal of ["blocked", "failed", "completed", "cancelled", "interrupted"]) {
      expect(guard.shouldNotifyState("t1", terminal, 4_050)).toBe(true);
    }

    // Background quiet policy
    expect(
      guard.shouldSurfaceBackgroundEvent({
        kind: "dreaming",
        status: "completed",
        pendingL0Proposals: 0,
      }).surface,
    ).toBe(false);
    expect(
      guard.shouldSurfaceBackgroundEvent({
        kind: "dreaming",
        status: "completed",
        pendingL0Proposals: 2,
      }).surface,
    ).toBe(true);
    expect(
      guard.shouldSurfaceBackgroundEvent({
        kind: "dreaming",
        status: "failed",
        error: "timeout",
      }).surface,
    ).toBe(true);
    expect(guard.shouldSurfaceBackgroundEvent({ kind: "need_input_auto" }).surface).toBe(false);
    expect(guard.shouldSurfaceBackgroundEvent({ kind: "heartbeat", status: "ok" }).surface).toBe(
      false,
    );
    expect(
      guard.shouldSurfaceBackgroundEvent({ kind: "heartbeat", status: "degraded" }).surface,
    ).toBe(true);
    expect(
      guard.shouldSurfaceBackgroundEvent({ kind: "cron", status: "failed", error: "boom" }).surface,
    ).toBe(true);
    expect(guard.shouldSurfaceBackgroundEvent({ kind: "cron", status: "completed" })).toEqual({
      surface: true,
      reason: "cron_completed",
    });
    expect(
      guard.shouldSurfaceBackgroundEvent({ kind: "cron", status: "completed", quiet: true })
        .surface,
    ).toBe(false);
    expect(
      guard.shouldSurfaceBackgroundEvent({
        kind: "cron",
        status: "completed",
        quiet: true,
        pendingL0Proposals: 1,
      }).surface,
    ).toBe(true);
    expect(guard.shouldSurfaceBackgroundEvent({ kind: "cron", status: "skipped" }).surface).toBe(
      false,
    );

    // Circuit breaker opens after 3 failures within window
    const t0 = 10_000;
    guard.recordWorkerOutcome("sedna", "failed", t0);
    guard.recordWorkerOutcome("sedna", "failed", t0 + 1_000);
    expect(guard.checkCircuit("sedna", t0 + 1_500).open).toBe(false);

    guard.recordWorkerOutcome("sedna", "failed", t0 + 2_000);
    const openState = guard.checkCircuit("sedna", t0 + 3_000);
    expect(openState.open).toBe(true);
    expect(openState.failures).toBe(3);
    expect(openState.retryAfterMs).toBe(59_000);
    expect(openState.message).toContain("sedna");

    // Half-open after cooldown expires
    expect(guard.checkCircuit("sedna", t0 + 62_000).open).toBe(false);

    // Completed resets failure count
    guard.recordWorkerOutcome("sedna", "completed", t0 + 63_000);
    expect(guard.checkCircuit("sedna", t0 + 63_500)).toEqual({
      open: false,
      failures: 0,
      retryAfterMs: 0,
    });

    // Failures outside window expire
    guard.recordWorkerOutcome("headless", "failed", 0);
    guard.recordWorkerOutcome("headless", "failed", 10_000);
    guard.recordWorkerOutcome("headless", "failed", 320_000);
    expect(guard.checkCircuit("headless", 320_500).open).toBe(false);
    expect(guard.checkCircuit("headless", 320_500).failures).toBe(1);

    guard.resetTask("t2");
    guard.resetAll();
  });

  it("enforces per-turn WriteBudgetTracker without throwing on memory_write (slot and narrative)", async () => {
    const toolOutputs: string[] = [];
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        const memoryWrite = ctx.tools.find((t) => t.name === "memory_write");
        if (!memoryWrite) {
          throw new Error("Expected memory_write tool to be registered");
        }

        const r1 = await memoryWrite.execute(
          "s1",
          { kind: "slot", key: "k1", value: "v1" },
          undefined,
          undefined,
          {} as never,
        );
        const r2 = await memoryWrite.execute(
          "n1",
          { kind: "narrative", content: "note 1" },
          undefined,
          undefined,
          {} as never,
        );
        const r3 = await memoryWrite.execute(
          "s2",
          { kind: "slot", key: "k2", value: "v2" },
          undefined,
          undefined,
          {} as never,
        );
        const r4 = await memoryWrite.execute(
          "n2",
          { kind: "narrative", content: "note 2" },
          undefined,
          undefined,
          {} as never,
        );
        toolOutputs.push(
          r1.content[0]?.type === "text" ? r1.content[0].text : "",
          r2.content[0]?.type === "text" ? r2.content[0].text : "",
          r3.content[0]?.type === "text" ? r3.content[0].text : "",
          r4.content[0]?.type === "text" ? r4.content[0].text : "",
        );
        return { text: "Done with bounded writes." };
      },
    };

    const router = new ThinRouter({
      memory,
      supervisor,
      backend,
      maxOnlineWritesPerTurn: 2,
    });

    const turn1 = await router.handleMessage("Write too many notes");
    expect(turn1.reply).toBe("Done with bounded writes.");
    expect(toolOutputs[0]).toContain('"key":"k1"');
    expect(toolOutputs[1]).toContain('"content":"note 1"');
    expect(toolOutputs[2]).toContain("MEMORY_WRITE_BOUND");
    expect(toolOutputs[2]).toContain("WRITE_BUDGET_EXCEEDED");
    expect(toolOutputs[3]).toContain("MEMORY_WRITE_BOUND");
    expect(memory.l1.slots.getSlot("k2")).toBeNull();

    // Next turn resets the budget
    toolOutputs.length = 0;
    await router.handleMessage("Second turn");
    expect(toolOutputs[0]).toContain('"key":"k1"');
    expect(toolOutputs[1]).toContain('"content":"note 1"');
  });

  it("auto-instruments routing records and enforces circuit breaker on dispatch", async () => {
    supervisor.registerRunner("pi", {
      async execute(spec) {
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "ok",
          artifacts: [],
          verification: { passed: true, evidence: "green" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    supervisor.registerRunner("headless", {
      async execute(spec) {
        return {
          taskId: spec.taskId,
          workerKind: "headless",
          status: "completed",
          summary: "ok",
          artifacts: [],
          verification: { passed: true, evidence: "green" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    const calmGuard = new CalmGuard({ failureThreshold: 2, cooldownMs: 60_000 });
    let dispatchResultText = "";
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        if (ctx.userMessage.startsWith("Dispatch:")) {
          const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
          if (!dispatchTool) {
            throw new Error("Expected dispatch_worker tool to be registered");
          }
          const res = await dispatchTool.execute(
            "d1",
            {
              taskId: "task-route-1",
              workerKind: "pi",
              goal: "Build module",
              instructions: "Implement module",
            },
            undefined,
            undefined,
            {} as never,
          );
          dispatchResultText = res.content[0]?.type === "text" ? res.content[0].text : "";
          return { text: "Dispatched" };
        }
        return { text: "Quick reply" };
      },
    };

    const router = new ThinRouter({
      memory,
      supervisor,
      backend,
      calmGuard,
      sessionId: "sess-r-1",
      channel: "cli",
    });

    // Fast triage turn
    await router.handleMessage("What time is it?");
    // Worker dispatch turn
    await router.handleMessage("Dispatch: build module");
    await supervisor.waitForTask("task-route-1");

    // Direct dispatchTask
    await router.dispatchTask({
      taskId: "task-direct-1",
      workerKind: "headless",
      goal: "Run audit",
      instructions: "Run pnpm lint",
    });
    await supervisor.waitForTask("task-direct-1");

    const records = memory.routing.listRecent(10);
    expect(records.some((r) => r.routeType === "fast_triage" && r.outcome === "completed")).toBe(
      true,
    );
    const piRec = records.find((r) => r.taskId === "task-route-1");
    expect(piRec?.routeType).toBe("worker_dispatch");
    expect(piRec?.workerKind).toBe("pi");
    expect(piRec?.sessionId).toBe("sess-r-1");
    expect(piRec?.channel).toBe("cli");

    const directRec = records.find((r) => r.taskId === "task-direct-1");
    expect(directRec?.routeType).toBe("worker_dispatch");
    expect(directRec?.workerKind).toBe("headless");

    // verifyReceiptWithRework updates outcome -> reworked -> failed (and trips circuit after 2 failures)
    const failingReceipt: WorkerDoneReceipt = {
      taskId: "task-route-1",
      workerKind: "pi",
      status: "completed",
      summary: "broken",
      artifacts: [],
      verification: { passed: false, evidence: "tests failed" },
      fileTrails: [],
      nextActions: [],
    };
    await router.verifyReceiptWithRework(failingReceipt, { maxAutoReworks: 1 });
    expect(piRec).toBeDefined();
    expect(memory.routing.getById(piRec?.id ?? "")?.reworkCount).toBe(1);

    await router.verifyReceiptWithRework(failingReceipt, { maxAutoReworks: 1 });
    expect(memory.routing.getById(piRec?.id ?? "")?.outcome).toBe("failed");

    // recordSupervisorExit marks another failure and trips circuit breaker (threshold=2)
    router.recordSupervisorExit("task-direct-1", "completed", { workerKind: "headless" });
    expect(directRec).toBeDefined();
    expect(memory.routing.getById(directRec?.id ?? "")?.outcome).toBe("completed");
    calmGuard.recordWorkerOutcome("pi", "failed");

    // Circuit open: dispatch_worker returns calm CIRCUIT_OPEN notice without throwing
    await router.handleMessage("Dispatch: build module again");
    expect(dispatchResultText).toContain("CIRCUIT_OPEN");

    // Circuit open: dispatchTask throws calm diagnostic
    await expect(
      router.dispatchTask({
        taskId: "task-blocked-1",
        workerKind: "pi",
        goal: "Should fail fast",
        instructions: "Blocked by circuit",
      }),
    ).rejects.toThrow(/paused/i);
  });

  it("wires dream_status tool, notifyDreamCompleted quiet/surfaced cards, and deferred Zone B refresh", async () => {
    memory.l1.slots.setSlot("city", "Beijing", "test");

    const emittedCards: LayeredCard[] = [];
    const router = new ThinRouter({
      memory,
      supervisor,
      onCard: (card) => emittedCards.push(card),
    });

    // Active prompt is pinned to Beijing
    expect(router.buildSystemPrompt()).toContain("city: Beijing");

    // 1. Clean Dreaming run (no pending L0 proposals)
    const cleanRun = await memory.dream.run({
      triggerMode: "manual",
      force: true,
      generator: async () => ({
        upsertSlots: [{ key: "city", value: "Tokyo", reason: "moved" }],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [],
      }),
    });

    const cleanNotify = router.notifyDreamCompleted(cleanRun);
    expect(cleanNotify.pendingMemoryRefresh).toBe(true);
    expect(cleanNotify.shouldSurface).toBe(false);
    expect(cleanNotify.pendingL0ProposalCount).toBe(0);
    expect(cleanNotify.card).toBeUndefined();
    expect(emittedCards).toHaveLength(0);
    expect(router.hasPendingMemoryRefresh()).toBe(true);

    // Pinned Zone B MUST still be Beijing until idle refresh or /new
    expect(router.buildSystemPrompt()).toContain("city: Beijing");
    expect(router.buildSystemPrompt()).not.toContain("city: Tokyo");

    // dream_status tool returns status, latestDiff, pendingL0Proposals, pendingMemoryRefresh
    const dreamTool = router.createRouterTools().find((t) => t.name === "dream_status");
    if (!dreamTool) {
      throw new Error("Expected dream_status tool to be registered");
    }
    const dreamRes = await dreamTool.execute("ds-1", {}, undefined, undefined, {} as never);
    const dreamDetails = dreamRes.details as {
      status: { latestRun: { id: string } };
      latestDiff: { diffSummary: string } | null;
      pendingL0Proposals: unknown[];
      pendingMemoryRefresh: boolean;
    };
    expect(dreamDetails.status.latestRun.id).toBe(cleanRun.id);
    expect(dreamDetails.latestDiff).not.toBeNull();
    expect(dreamDetails.pendingL0Proposals).toHaveLength(0);
    expect(dreamDetails.pendingMemoryRefresh).toBe(true);

    // refreshMemorySnapshotIfIdle() applies Tokyo and clears pendingMemoryRefresh
    expect(router.refreshMemorySnapshotIfIdle()).toBe(true);
    expect(router.hasPendingMemoryRefresh()).toBe(false);
    expect(router.refreshMemorySnapshotIfIdle()).toBe(false);
    expect(router.buildSystemPrompt()).toContain("city: Tokyo");

    // 2. Dreaming run with pending L0 proposal surfaces a [Memory] card
    const proposalRun = await memory.dream.run({
      triggerMode: "manual",
      force: true,
      generator: async () => ({
        upsertSlots: [{ key: "city", value: "Osaka", reason: "trip" }],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [
          {
            targetFile: "profile.md",
            rationale: "User relocated",
            proposedAddition: "Base city: Japan",
          },
        ],
      }),
    });

    const proposalNotify = router.notifyDreamCompleted(proposalRun);
    expect(proposalNotify.shouldSurface).toBe(true);
    expect(proposalNotify.pendingL0ProposalCount).toBe(1);
    expect(proposalNotify.card?.kind).toBe("memory");
    expect(proposalNotify.card?.body).toContain("Base city: Japan");
    expect(router.buildSystemPrompt()).toContain("city: Tokyo");

    // resetSession() refreshes Zone B and clears pendingMemoryRefresh
    await router.resetSession();
    expect(router.hasPendingMemoryRefresh()).toBe(false);
    expect(router.buildSystemPrompt()).toContain("city: Osaka");

    // 3. Failed Dreaming run surfaces a [Memory] card without flipping pendingMemoryRefresh
    const failedRun: DreamRunRecord = {
      id: "dream-fail-1",
      runDate: "2026-12-19",
      triggerMode: "scheduled",
      status: "failed",
      error: "LLM rate limit",
      startedAt: new Date().toISOString(),
    };
    const failNotify = router.notifyDreamCompleted(failedRun);
    expect(failNotify.shouldSurface).toBe(true);
    expect(failNotify.pendingMemoryRefresh).toBe(false);
    expect(failNotify.card?.title).toContain("failed");
    expect(failNotify.card?.body).toContain("LLM rate limit");
  });

  it("includes Recent Routing Records section in Dreaming LLM prompt when present", () => {
    const emptyPrompt = buildDreamConsolidationPrompt({
      runDate: "2026-12-19",
      sessions: [],
      narratives: [],
      currentSlots: [],
      currentTopics: [],
      latestRecap: null,
    });
    expect(emptyPrompt).not.toContain("## Recent Routing Records");
    expect(emptyPrompt).not.toContain("DeepSeek-V4.1-Flash");
    expect(emptyPrompt).toContain("<= 160 UTF-8 bytes (~50 CJK chars)");

    const routingRecords: RoutingRecord[] = [
      {
        id: "r1",
        sessionId: "s1",
        channel: "cli",
        promptSummary: "Refactor auth middleware",
        routeType: "worker_dispatch",
        workerKind: "pi",
        taskId: "t1",
        reason: "code edit",
        outcome: "reworked",
        reworkCount: 2,
        latencyMs: 1200,
        createdAt: "2026-12-19T10:00:00.000Z",
      },
      {
        id: "r2",
        sessionId: "s1",
        channel: "cli",
        promptSummary: "Check timezone",
        routeType: "fast_triage",
        reason: "direct lookup",
        outcome: "completed",
        reworkCount: 0,
        latencyMs: 150,
        createdAt: "2026-12-19T11:00:00.000Z",
      },
    ];

    const prompt = buildDreamConsolidationPrompt({
      runDate: "2026-12-19",
      sessions: [],
      narratives: [],
      currentSlots: [],
      currentTopics: [],
      latestRecap: null,
      routingRecords,
    });
    expect(prompt).toContain("## Recent Routing Records");
    expect(prompt).toContain("Total: 2");
    expect(prompt).toContain("totalReworks=2");
    expect(prompt).toContain("worker_dispatch/pi");
    expect(prompt).toContain("Refactor auth middleware");
    expect(prompt).toContain("fast_triage");
  });

  it("refreshes pending Dreamed Zone B at idle handleMessage boundary without mid-turn mutation", async () => {
    memory.l1.slots.setSlot("city", "Beijing", "test");
    const promptsSeen: string[] = [];
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        promptsSeen.push(ctx.systemPrompt);
        return { text: "ok" };
      },
    };
    const router = new ThinRouter({ memory, supervisor, backend });

    await router.handleMessage("Turn 1");
    expect(promptsSeen[0]).toContain("city: Beijing");

    const dreamRun = await memory.dream.run({
      triggerMode: "manual",
      force: true,
      generator: async () => ({
        upsertSlots: [{ key: "city", value: "Kyoto", reason: "moved" }],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [],
      }),
    });
    router.notifyDreamCompleted(dreamRun);
    expect(router.hasPendingMemoryRefresh()).toBe(true);

    // Next idle user turn refreshes Zone B automatically
    await router.handleMessage("Turn 2");
    expect(router.hasPendingMemoryRefresh()).toBe(false);
    expect(promptsSeen[1]).toContain("city: Kyoto");
    expect(promptsSeen[1]).not.toContain("city: Beijing");
  });

  it("does not burn WriteBudgetTracker on rejected writes and accepts dreaming in dispatch_worker", async () => {
    let outputs: Array<{ error?: string; code?: string; key?: string; content?: string }> = [];
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        const memoryWrite = ctx.tools.find((t) => t.name === "memory_write");
        if (!memoryWrite) {
          throw new Error("Expected memory_write tool");
        }
        // Rejected write (oversized value > 1024B) must NOT consume turn write budget
        const badSlot = await memoryWrite.execute(
          "bad-slot",
          { kind: "slot", key: "too_big", value: "x".repeat(2000) },
          undefined,
          undefined,
          {} as never,
        );
        // Valid write should still succeed with budget=1
        const goodSlot = await memoryWrite.execute(
          "good-slot",
          { kind: "slot", key: "valid_key", value: "valid_val" },
          undefined,
          undefined,
          {} as never,
        );
        // Budget is now exhausted
        const overBudget = await memoryWrite.execute(
          "over-budget",
          { kind: "narrative", content: "should be rejected" },
          undefined,
          undefined,
          {} as never,
        );
        outputs = [
          badSlot.details as { error?: string; code?: string },
          goodSlot.details as { key?: string },
          overBudget.details as { error?: string; code?: string },
        ];
        return { text: "ok" };
      },
    };

    const router = new ThinRouter({
      memory,
      supervisor,
      backend,
      maxOnlineWritesPerTurn: 1,
    });
    await router.handleMessage("Test write budget");
    expect(outputs[0]?.error).toBe("MEMORY_WRITE_BOUND");
    expect(outputs[1]?.key).toBe("valid_key");
    expect(outputs[2]?.code).toBe("WRITE_BUDGET_EXCEEDED");

    const dispatchTool = router.createRouterTools().find((t) => t.name === "dispatch_worker");
    if (!dispatchTool) {
      throw new Error("Expected dispatch_worker tool to be registered");
    }
    const schemaJson = JSON.stringify(dispatchTool.parameters);
    expect(schemaJson).toContain("dreaming");
  });

  it("serializes concurrent handleMessage calls, prevents duplicate throw-path rows, and preserves fast worker latency", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    supervisor.registerRunner("headless", {
      async execute(spec) {
        return {
          taskId: spec.taskId,
          workerKind: "headless",
          status: "completed",
          summary: "fast",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        order.push(`start:${ctx.userMessage}`);
        if (ctx.userMessage === "first") {
          const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
          if (!dispatchTool) {
            throw new Error("Expected dispatch_worker tool to be registered");
          }
          await dispatchTool.execute(
            "d-fast",
            {
              taskId: "task-fast-exit",
              workerKind: "headless",
              goal: "Fast task",
              instructions: "Finish immediately",
            },
            undefined,
            undefined,
            {} as never,
          );
          await firstHold;
          // Simulate fast worker exit recorded before turn finishes
          router.recordSupervisorExit("task-fast-exit", "completed", {
            workerKind: "headless",
            latencyMs: 7,
            reason: "fast exit",
          });
          order.push("end:first");
          return { text: "first done" };
        }
        if (ctx.userMessage === "throw-after-dispatch") {
          const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
          if (!dispatchTool) {
            throw new Error("Expected dispatch_worker tool to be registered");
          }
          await dispatchTool.execute(
            "d-throw",
            {
              taskId: "task-throw-after-dispatch",
              workerKind: "headless",
              goal: "Dispatch then throw",
              instructions: "Test error path",
            },
            undefined,
            undefined,
            {} as never,
          );
          throw new Error("model exploded after dispatch");
        }
        const recallTool = ctx.tools.find((t) => t.name === "memory_recall");
        if (!recallTool) {
          throw new Error("Expected memory_recall tool to be registered");
        }
        await recallTool.execute("rec-1", { query: "*" }, undefined, undefined, {} as never);
        order.push(`end:${ctx.userMessage}`);
        return { text: "second done" };
      },
    };

    const router = new ThinRouter({ memory, supervisor, backend });
    const p1 = router.handleMessage("first");
    const p2 = router.handleMessage("second");
    await new Promise((r) => setTimeout(r, 25));
    expect(order).toEqual(["start:first"]);
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(order[0]).toBe("start:first");
    expect(order[1]).toBe("end:first");
    expect(order[2]?.startsWith("start:second")).toBe(true);
    expect(order[2]).toContain("[Background Worker Updates]");
    expect(order[2]).toContain("task-fast-exit [headless] completed: fast exit");
    expect(order[3]?.startsWith("end:second")).toBe(true);

    const fastRec = memory.routing.listRecent(20).find((r) => r.taskId === "task-fast-exit");
    expect(fastRec?.outcome).toBe("completed");
    expect(fastRec?.latencyMs).toBe(7);

    // memory_recall turn without worker dispatch records routeType "memory_recall"
    const recallRec = memory.routing.listRecent(20).find((r) => r.promptSummary === "second");
    expect(recallRec?.routeType).toBe("memory_recall");

    // Throw after dispatch must NOT create a spurious duplicate fast_triage/failed row
    const beforeThrow = memory.routing.listRecent(50).length;
    await expect(router.handleMessage("throw-after-dispatch")).rejects.toThrow("model exploded");
    const afterThrow = memory.routing.listRecent(50);
    expect(afterThrow).toHaveLength(beforeThrow + 1);
    const throwRec = afterThrow.find((r) => r.taskId === "task-throw-after-dispatch");
    expect(throwRec?.routeType).toBe("worker_dispatch");
    expect(throwRec?.outcome).toBe("pending");
    await supervisor.waitForTask("task-throw-after-dispatch");
  });

  it("suppresses pending L0 proposals on skipped Dreaming runs and includes approve/reject hints on completed runs", async () => {
    const router = new ThinRouter({ memory, supervisor });
    const proposalRun = await memory.dream.run({
      triggerMode: "manual",
      force: true,
      generator: async () => ({
        upsertSlots: [],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [
          {
            targetFile: "rules.md",
            rationale: "Avoid verbose logs",
            proposedAddition: "Keep stdout concise.",
          },
        ],
      }),
    });
    const pending = memory.dream.listPendingL0Proposals();
    expect(pending).toHaveLength(1);
    const firstPending = pending[0];
    if (!firstPending) {
      throw new Error("Expected pending L0 proposal");
    }
    const propId = firstPending.id;

    const completedNotify = router.notifyDreamCompleted(proposalRun);
    expect(completedNotify.shouldSurface).toBe(true);
    expect(completedNotify.card?.body).toContain(propId);
    expect(completedNotify.card?.body).toContain("Avoid verbose logs");
    expect(completedNotify.card?.body).toContain(`/dream approve ${propId}`);
    expect(completedNotify.card?.body).toContain(`/dream reject ${propId}`);

    const skippedRun: DreamRunRecord = {
      id: "dream-skip-1",
      runDate: "2026-12-19",
      triggerMode: "scheduled",
      status: "skipped",
      startedAt: new Date().toISOString(),
    };
    const skippedNotify = router.notifyDreamCompleted(skippedRun);
    expect(skippedNotify.shouldSurface).toBe(false);
    expect(skippedNotify.pendingL0ProposalCount).toBe(0);
    expect(skippedNotify.card).toBeUndefined();
  });

  it("deduplicates CalmGuard outcomes per taskId and resets failure history after cooldown", () => {
    const guard = new CalmGuard({
      failureThreshold: 2,
      failureWindowMs: 300_000,
      cooldownMs: 10_000,
    });
    const t0 = 1_000;

    // Same taskId failure counted only once
    guard.recordWorkerOutcome("pi", "failed", t0, "task-dup-1");
    guard.recordWorkerOutcome("pi", "failed", t0 + 100, "task-dup-1");
    expect(guard.checkCircuit("pi", t0 + 200).open).toBe(false);
    expect(guard.checkCircuit("pi", t0 + 200).failures).toBe(1);

    // Distinct taskId trips the circuit
    guard.recordWorkerOutcome("pi", "failed", t0 + 300, "task-dup-2");
    expect(guard.checkCircuit("pi", t0 + 400).open).toBe(true);

    // After cooldown expires, failureTimestamps are cleared so a single failure does NOT immediately re-open
    guard.recordWorkerOutcome("pi", "failed", t0 + 11_000, "task-post-cooldown-1");
    const afterHalfOpen = guard.checkCircuit("pi", t0 + 11_100);
    expect(afterHalfOpen.open).toBe(false);
    expect(afterHalfOpen.failures).toBe(1);
  });

  it("re-dispatches terminal rework tasks when originalSpec is provided and caps across rework chain", async () => {
    const seenInstructions: string[] = [];
    supervisor.registerRunner("pi", {
      async execute(spec) {
        seenInstructions.push(spec.instructions);
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "attempt",
          artifacts: [],
          verification: { passed: false, evidence: "still failing" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    const router = new ThinRouter({ memory, supervisor });
    const originalSpec = {
      taskId: "task-term-rework",
      workerKind: "pi" as const,
      goal: "Fix build",
      instructions: "Run build and verify",
    };
    await router.dispatchTask(originalSpec);
    const done1 = await supervisor.waitForTask("task-term-rework");
    expect(done1.status).toBe("completed");
    if (!done1.receipt) {
      throw new Error("Expected done1 receipt");
    }

    const r1 = await router.verifyReceiptWithRework(done1.receipt, {
      maxAutoReworks: 1,
      originalSpec,
    });
    expect(r1.needsRework).toBe(true);
    expect(r1.reworkAttempt).toBe(1);
    expect(r1.reworkMessageSent).toBe(true);
    expect(r1.reworkTaskId).toBe("task-term-rework-rework-1");

    const done2 = await supervisor.waitForTask("task-term-rework-rework-1");
    if (!done2.receipt) {
      throw new Error("Expected done2 receipt");
    }
    const r2 = await router.verifyReceiptWithRework(done2.receipt, {
      maxAutoReworks: 1,
      originalSpec,
    });
    expect(r2.needsRework).toBe(false);
    expect(r2.reworkMessageSent).toBe(false);
    expect(seenInstructions).toHaveLength(2);
    expect(seenInstructions[1]).toContain("attempt 1/1");
  });

  it("persists only one L2 recap when compaction hooks fire during triggerCompaction", async () => {
    const backend = new PiRouterModelBackend({
      memory,
      authStorage: AuthStorage.inMemory(),
    });
    const fakeSession = {
      sessionManager: {
        getBranch: () => [
          {
            type: "message",
            id: "m1",
            parentId: null,
            timestamp: "2026-12-19T00:00:00.000Z",
            message: { role: "user", content: "Hello compact", timestamp: 1 },
          },
        ],
      },
      compact: async () => {
        const beforeHandler = handlers.get("session_before_compact");
        const compactHandler = handlers.get("session_compact");
        beforeHandler?.({ branchEntries: fakeSession.sessionManager.getBranch() });
        compactHandler?.({ compactionEntry: { summary: "Hooked summary" } });
        return { summary: "Hooked summary" };
      },
      dispose: () => {},
    };
    const handlers = new Map<string, (event: unknown) => unknown>();
    // Exercise the actual compaction guard by calling recordCompaction only once
    const backendInternal = backend as unknown as {
      activeSession: unknown;
      pendingBranchEntries: unknown[];
      pendingLedgerSessionId?: string;
      compactionHandledInHook: boolean;
      lastCompactionResult: unknown;
      onCompactionComplete?: (r: unknown) => void;
    };
    let callbacks = 0;
    backendInternal.onCompactionComplete = () => {
      callbacks += 1;
    };
    handlers.set("session_before_compact", (event) => {
      const ev = event as { branchEntries: unknown[] };
      backendInternal.pendingBranchEntries = ev.branchEntries;
      backendInternal.pendingLedgerSessionId = backendInternal.pendingLedgerSessionId ?? "sess-h1";
      backendInternal.compactionHandledInHook = false;
      backendInternal.lastCompactionResult = null;
      return { cancel: false };
    });
    handlers.set("session_compact", (event) => {
      const ev = event as { compactionEntry: { summary: string } };
      const res = memory.l2.recordCompaction({
        sessionId: backendInternal.pendingLedgerSessionId ?? "sess-h1",
        channel: "router",
        transcriptJsonl: serializeSessionEntries(
          backendInternal.pendingBranchEntries as Parameters<typeof serializeSessionEntries>[0],
        ),
        recap: buildAutoCompactionRecap(
          backendInternal.pendingBranchEntries as Parameters<typeof buildAutoCompactionRecap>[0],
          ev.compactionEntry.summary,
        ),
      });
      backendInternal.lastCompactionResult = res;
      backendInternal.compactionHandledInHook = true;
      callbacks += 1;
    });
    backendInternal.activeSession = fakeSession;

    const recordSpy = vi.spyOn(memory.l2, "recordCompaction");
    const result = await backend.triggerCompaction();
    expect(result).not.toBeNull();
    expect(callbacks).toBe(1);
    expect(recordSpy).toHaveBeenCalledTimes(1);
    const latest = memory.l2.getLatestRecap();
    expect(latest?.state).toContain("Hooked summary");
  });

  it("records blocked_resume without shadowing worker_dispatch and ignores cancelled/interrupted in CalmGuard", async () => {
    const calmGuard = new CalmGuard({ failureThreshold: 1, cooldownMs: 60_000 });
    const router = new ThinRouter({ memory, supervisor, calmGuard });

    let releaseTask!: () => void;
    const taskHold = new Promise<void>((resolve) => {
      releaseTask = resolve;
    });
    supervisor.registerRunner("pi", {
      async execute(spec, ctx) {
        await ctx.askRouter("Need timezone?");
        await taskHold;
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "done",
          artifacts: [],
          verification: { passed: true, evidence: "all good" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    await router.dispatchTask({
      taskId: "task-cancel-1",
      workerKind: "pi",
      goal: "Test cancel and resume",
      instructions: "Ask and wait",
    });
    await new Promise((r) => setTimeout(r, 20));

    const resumeTool = router.createRouterTools().find((t) => t.name === "resume_blocked_task");
    if (!resumeTool) {
      throw new Error("Expected resume_blocked_task tool to be registered");
    }
    await resumeTool.execute(
      "res-1",
      { taskId: "task-cancel-1", payload: { answer: "UTC" } },
      undefined,
      undefined,
      {} as never,
    );
    const resumeRec = memory.routing.listRecent(10).find((r) => r.routeType === "blocked_resume");
    expect(resumeRec).toBeDefined();
    expect(resumeRec?.outcome).toBe("completed");
    expect(resumeRec?.taskId).toBeUndefined();

    // Simulate rework note then cancelled exit
    memory.routing.updateByTaskId("task-cancel-1", {
      outcome: "reworked",
      reason: "Rework attempt 1/2: lint failed",
    });
    router.recordSupervisorExit("task-cancel-1", "cancelled", {
      workerKind: "pi",
      latencyMs: 120,
      reason: "user aborted",
    });
    expect(calmGuard.checkCircuit("pi").open).toBe(false);

    const dispatchRec = memory.routing.listRecent(20).find((r) => r.taskId === "task-cancel-1");
    expect(dispatchRec?.outcome).toBe("blocked");
    expect(dispatchRec?.reason).toContain("Rework attempt 1/2");
    expect(dispatchRec?.reason).toContain("cancelled: user aborted");

    // interrupted and skipCircuitBreaker also never trip circuit breaker
    router.recordSupervisorExit("task-int-1", "interrupted", {
      workerKind: "pi",
      reason: "daemon restart",
    });
    router.recordSupervisorExit("task-skip-cb-1", "failed", {
      workerKind: "pi",
      skipCircuitBreaker: true,
      reason: "external abort",
    });
    expect(calmGuard.checkCircuit("pi").open).toBe(false);

    releaseTask();
    await supervisor.waitForTask("task-cancel-1");
  });

  it("injects pendingWorkerUpdates into the next handleMessage turn and drains once", async () => {
    const receivedMessages: string[] = [];
    const backend: RouterModelBackend = {
      async runTurn(input) {
        receivedMessages.push(input.userMessage);
        return { text: "收到，已经帮你看了结果。" };
      },
    };
    const router = new ThinRouter({ memory, supervisor, backend });

    router.recordSupervisorExit("task-b9db941f", "failed", {
      workerKind: "headless",
      latencyMs: 55,
      reason: "Headless command failed (exit 127)",
    });
    // Duplicate taskId updates in place
    router.recordSupervisorExit("task-b9db941f", "completed", {
      workerKind: "headless",
      latencyMs: 60,
      reason: "Clean working tree",
    });
    router.recordSupervisorExit("task-ce1debb9", "failed", {
      workerKind: "herdr",
      latencyMs: 5,
      reason: "Herdr runtime is not active",
    });

    await router.handleMessage("有结果了吗");
    expect(receivedMessages).toHaveLength(1);
    expect(receivedMessages[0]).toContain("[Background Worker Updates]");
    expect(receivedMessages[0]).toContain("task-b9db941f [headless] completed: Clean working tree");
    expect(receivedMessages[0]).toContain(
      "task-ce1debb9 [herdr] failed: Herdr runtime is not active",
    );
    expect(receivedMessages[0]).toContain("有结果了吗");

    // Routing record keeps the clean original user prompt
    const lastRec = memory.routing.listRecent(1)[0];
    expect(lastRec?.promptSummary).toBe("有结果了吗");

    // Next turn has drained updates and does not repeat them
    await router.handleMessage("继续");
    expect(receivedMessages[1]).toBe("继续");
  });

  it("returns no cards for ephemeral progress socket events", () => {
    const onCard = vi.fn();
    const router = new ThinRouter({ memory, supervisor, onCard });
    const progressEvent: SocketEvent = {
      type: "progress",
      taskId: "task-stream-1",
      workerKind: "pi",
      kind: "thinking",
      text: "Inspecting router.ts",
      timestamp: new Date().toISOString(),
    };

    const cards = router.socketEventToCards(progressEvent);
    expect(cards).toEqual([]);
    expect(onCard).not.toHaveBeenCalled();
  });

  it("blocks headless dispatch_worker commands that target pa-daemon without dispatching", async () => {
    const dispatchSpy = vi.spyOn(supervisor, "dispatch");
    let toolDetails: { error?: string; workerKind?: string; taskId?: string } | undefined;

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
        if (!dispatchTool) {
          throw new Error("Expected dispatch_worker tool to be registered");
        }
        const res = await dispatchTool.execute(
          "call-selfterm",
          {
            taskId: "task-selfterm-blocked",
            workerKind: "headless",
            goal: "Restart pa-daemon",
            instructions: "pkill -f pa-daemon",
          },
          undefined,
          undefined,
          {} as never,
        );
        toolDetails = res.details as { error?: string; workerKind?: string; taskId?: string };
        return { text: "Cannot restart daemon from worker." };
      },
    };

    const router = new ThinRouter({ memory, supervisor, backend });
    await router.handleMessage("Restart daemon");

    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(toolDetails?.error).toBe("SELF_TERMINATION_BLOCKED");
    expect(toolDetails?.workerKind).toBe("headless");
    expect(toolDetails?.taskId).toBe("task-selfterm-blocked");

    const record = memory.routing.listRecent(5).find((r) => r.taskId === "task-selfterm-blocked");
    expect(record?.outcome).toBe("blocked");
  });

  it("forwards extended WorkerTaskSpec fields, fires onTaskDispatched before turn ends, and blocks kill command/args", async () => {
    const dispatchedSpecs: Parameters<typeof supervisor.dispatch>[0][] = [];
    const hookEvents: Array<{
      recordTaskId: string;
      spec: Parameters<typeof supervisor.dispatch>[0];
      turnFinished: boolean;
    }> = [];
    let turnFinished = false;

    supervisor.registerRunner("headless", {
      async execute(spec) {
        dispatchedSpecs.push(spec);
        return {
          taskId: spec.taskId,
          workerKind: "headless",
          status: "completed",
          summary: "ok",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
        if (!dispatchTool) {
          throw new Error("Expected dispatch_worker tool to be registered");
        }

        // 1. Valid dispatch with extended fields
        await dispatchTool.execute(
          "call-ext",
          {
            taskId: "task-ext-1",
            workerKind: "headless",
            goal: "Run echo command",
            instructions: "echo hello",
            branchBase: "develop",
            timeoutMs: 30_000,
            sednaSessionId: "pa-sedna-42",
            command: "echo",
            args: ["hello", "world"],
            idempotencyKey: "idem-ext-1",
          },
          undefined,
          undefined,
          {} as never,
        );

        // Hook MUST have fired synchronously during dispatch, before turn finishes
        expect(hookEvents).toHaveLength(1);
        expect(hookEvents[0]?.turnFinished).toBe(false);
        expect(hookEvents[0]?.recordTaskId).toBe("task-ext-1");
        expect(hookEvents[0]?.spec).toEqual(
          expect.objectContaining({
            taskId: "task-ext-1",
            workerKind: "headless",
            branchBase: "develop",
            timeoutMs: 30_000,
            sednaSessionId: "pa-sedna-42",
            metadata: {
              command: "echo",
              args: ["hello", "world"],
              idempotencyKey: "idem-ext-1",
            },
          }),
        );

        // 2. Blocked kill via command + args
        const blockedRes = await dispatchTool.execute(
          "call-kill-cmd",
          {
            taskId: "task-kill-cmd",
            workerKind: "headless",
            goal: "Stop process",
            instructions: "safe text here",
            command: "kill",
            args: [String(process.pid)],
          },
          undefined,
          undefined,
          {} as never,
        );
        const details = blockedRes.details as { error?: string; taskId?: string };
        expect(details.error).toBe("SELF_TERMINATION_BLOCKED");
        expect(details.taskId).toBe("task-kill-cmd");

        return { text: "Done." };
      },
    };

    const router = new ThinRouter({
      memory,
      supervisor,
      backend,
      onTaskDispatched: (record, spec) => {
        hookEvents.push({ recordTaskId: record.taskId, spec, turnFinished });
      },
    });

    await router.handleMessage("Run extended dispatch");
    turnFinished = true;

    expect(dispatchedSpecs).toHaveLength(1);
    expect(dispatchedSpecs[0]?.branchBase).toBe("develop");
    expect(dispatchedSpecs[0]?.timeoutMs).toBe(30_000);
    expect(dispatchedSpecs[0]?.sednaSessionId).toBe("pa-sedna-42");
    expect(dispatchedSpecs[0]?.metadata).toEqual({
      command: "echo",
      args: ["hello", "world"],
      idempotencyKey: "idem-ext-1",
    });

    // Also verify dispatchTask() invokes onTaskDispatched and remaps spec.taskId when supervisor returns another taskId
    const dispatchSpy = vi.spyOn(supervisor, "dispatch").mockResolvedValueOnce({
      taskId: "task-remapped-99",
      workerKind: "headless",
      goal: "Direct dispatch",
      status: "queued",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    try {
      await router.dispatchTask({
        taskId: "task-orig-99",
        workerKind: "headless",
        goal: "Direct dispatch",
        instructions: "echo direct",
      });
    } finally {
      dispatchSpy.mockRestore();
    }
    expect(hookEvents).toHaveLength(2);
    expect(hookEvents[1]?.recordTaskId).toBe("task-remapped-99");
    expect(hookEvents[1]?.spec.taskId).toBe("task-remapped-99");

    const blockedRecord = memory.routing.listRecent(10).find((r) => r.taskId === "task-kill-cmd");
    expect(blockedRecord?.outcome).toBe("blocked");

    await supervisor.waitForTask("task-ext-1");
  });

  it("dispatches workerKind 'cua' via dispatch_worker and instructs offline Dreaming for routine preference extraction", async () => {
    const dispatchedSpecs: Parameters<typeof supervisor.dispatch>[0][] = [];
    supervisor.registerRunner("cua", {
      async execute(spec) {
        dispatchedSpecs.push(spec);
        return {
          taskId: spec.taskId,
          workerKind: "cua",
          status: "completed",
          summary: "Checked macOS Calendar",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        const dispatchTool = ctx.tools.find((t) => t.name === "dispatch_worker");
        if (!dispatchTool) {
          throw new Error("Expected dispatch_worker tool to be registered");
        }
        await dispatchTool.execute(
          "call-cua",
          {
            taskId: "task-cua-1",
            workerKind: "cua",
            goal: "Check today's Calendar events",
            instructions: "Open Calendar and read today's schedule",
          },
          undefined,
          undefined,
          {} as never,
        );
        return { text: "Dispatched CUA task." };
      },
    };

    const router = new ThinRouter({ memory, supervisor, backend });
    const tools = router.createRouterTools();

    const dispatchTool = tools.find((t) => t.name === "dispatch_worker");
    expect(dispatchTool?.description).toContain("herdr");
    expect(dispatchTool?.description).toContain("headless");

    // Verify offline Dreaming guidance in Zone C skeleton and memory_write tool
    expect(DEFAULT_ROUTER_RUNTIME_SKELETON).toContain("cua:");
    expect(DEFAULT_ROUTER_RUNTIME_SKELETON).toContain("offline Dreaming");
    expect(DEFAULT_ROUTER_RUNTIME_SKELETON).toContain("remember...");
    expect(DEFAULT_ROUTER_RUNTIME_SKELETON).toContain("记住...");

    const memoryWrite = tools.find((t) => t.name === "memory_write");
    expect(memoryWrite).toBeDefined();
    expect(memoryWrite?.description).toContain("slot|narrative");
    expect(memoryWrite?.description).toContain("ONLY on explicit");
    expect(memoryWrite?.description).toContain("记住...");
    expect(memoryWrite?.description).toContain("remember...");

    const turn = await router.handleMessage("Check my Calendar");
    expect(turn.dispatchedTaskIds).toContain("task-cua-1");

    const record = await supervisor.waitForTask("task-cua-1");
    expect(record.status).toBe("completed");
    expect(dispatchedSpecs).toHaveLength(1);
    expect(dispatchedSpecs[0]?.workerKind).toBe("cua");
  });

  it("forwards image attachments in handleMessage, appends [Attached Images], and keeps routing promptSummary clean", async () => {
    const seenContexts: Array<{ userMessage: string; images?: RouterImageAttachment[] }> = [];
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        seenContexts.push({ userMessage: ctx.userMessage, images: ctx.images });
        return { text: "已收到图片。" };
      },
    };
    const router = new ThinRouter({ memory, supervisor, backend });

    const attachments: RouterImageAttachment[] = [
      {
        mimeType: "image/png",
        data: "aGVsbG8=",
        localPath: "/tmp/uploads/chart.png",
        name: "chart.png",
      },
      {
        mimeType: "image/jpeg",
        data: "d29ybGQ=",
        name: "photo.jpg",
      },
    ];

    await router.handleMessage("分析这张图", { images: attachments });
    expect(seenContexts).toHaveLength(1);
    expect(seenContexts[0]?.images).toEqual(attachments);
    expect(seenContexts[0]?.userMessage).toContain("分析这张图");
    expect(seenContexts[0]?.userMessage).toContain("[Attached Images]");
    expect(seenContexts[0]?.userMessage).toContain("- /tmp/uploads/chart.png (image/png)");
    expect(seenContexts[0]?.userMessage).toContain("- photo.jpg (image/jpeg)");

    const lastRec = memory.routing.listRecent(1)[0];
    expect(lastRec?.promptSummary).toBe("分析这张图");

    // Empty images array is omitted and does not append [Attached Images]
    await router.handleMessage("纯文本消息", { images: [] });
    expect(seenContexts[1]?.images).toBeUndefined();
    expect(seenContexts[1]?.userMessage).toBe("纯文本消息");
  });

  it("PiRouterModelBackend passes images to session.prompt, retries plain text on vision-unsupported errors, and rethrows unrelated errors", async () => {
    const createMockBackend = (
      promptImpl: (text: string, options?: { images?: unknown[] }) => Promise<void>,
      lastText = "fallback ok",
    ) => {
      const backend = new PiRouterModelBackend({
        memory,
        authStorage: AuthStorage.inMemory(),
      });
      const prompt = vi.fn(promptImpl);
      const fakeSession = {
        getActiveToolNames: () => [],
        setActiveToolsByName: vi.fn(),
        prompt,
        getLastAssistantText: () => lastText,
        dispose: () => {},
      };
      (backend as unknown as { activeSession: unknown }).activeSession = fakeSession;
      return { backend, prompt };
    };

    const images: RouterImageAttachment[] = [
      {
        mimeType: "image/png",
        data: "aGVsbG8=",
        localPath: "/tmp/diagram.png",
        name: "diagram.png",
      },
    ];
    const baseCtx = {
      userMessage: "分析这张图\n\n[Attached Images]\n- /tmp/diagram.png (image/png)",
      images,
      systemPrompt: "sys",
      systemPromptPrefix: "sys",
      tools: [],
      memory,
      supervisor,
    };

    // 1. Sends mapped ImageContent[] on success
    const ok = createMockBackend(async () => {}, "vision reply");
    const okRes = await ok.backend.runTurn(baseCtx);
    expect(okRes.text).toBe("vision reply");
    expect(ok.prompt).toHaveBeenCalledTimes(1);
    expect(ok.prompt).toHaveBeenCalledWith(baseCtx.userMessage, {
      images: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
    });

    // 2. Retries ONCE as plain text when model rejects image input
    let calls = 0;
    const unsupported = createMockBackend(async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("400 Bad Request: Unknown variant `image_url`, expected `text`");
      }
    }, "delegated via path");
    const fallbackRes = await unsupported.backend.runTurn(baseCtx);
    expect(fallbackRes.text).toBe("delegated via path");
    expect(unsupported.prompt).toHaveBeenCalledTimes(2);
    expect(unsupported.prompt).toHaveBeenNthCalledWith(1, baseCtx.userMessage, {
      images: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
    });
    expect(unsupported.prompt).toHaveBeenNthCalledWith(2, baseCtx.userMessage);

    // 3. Rethrows unrelated errors (auth / timeout / abort) without retrying
    const unrelatedErrors = [
      new Error("401 Unauthorized: invalid api key"),
      new Error("Network timeout uploading image"),
      Object.assign(new Error("Request aborted"), { name: "AbortError" }),
    ];
    for (const err of unrelatedErrors) {
      const failing = createMockBackend(async () => {
        throw err;
      });
      await expect(failing.backend.runTurn(baseCtx)).rejects.toThrow(err.message);
      expect(failing.prompt).toHaveBeenCalledTimes(1);
    }
  });
});

describe("P0 fixed templates (dispatch confirmation + completion report)", () => {
  it("renders the fixed completion report with Beijing time and 口径/基线 declaration line", () => {
    const report = formatCompletionReport({
      taskId: "task-1",
      summary: "完成 12 个文件",
      completedAt: "2026-12-20T08:30:00.000Z",
      fileTrails: [{ path: "src/a.ts", changeType: "create" }],
      report: { metricName: "本周提交数", baseline: "上周同期", change: "+12%" },
    });
    expect(report.title).toBe("✅ 后台任务 #task-1 核验汇报");
    expect(report.body).toContain("完成时间：");
    expect(report.body).toContain("完成 12 个文件，改动 1 个文件");
    expect(report.body).toContain("口径与基线：口径：本周提交数；对比基线：上周同期；变化：+12%");
  });

  it("degrades the 口径与基线 line when report fields are absent", () => {
    const report = formatCompletionReport({ taskId: "task-2", summary: "已整理完周报" });
    expect(report.title).toBe("✅ 后台任务 #task-2 核验汇报");
    expect(report.body).toContain("完成时间：");
    expect(report.body).toContain("已整理完周报");
    expect(report.body).not.toContain("口径与基线");
  });

  it("formats 口径/基线 partial fields and strips internal prefixes", () => {
    expect(formatReportBasisLine({ metricName: "本周提交数", baseline: "上周" })).toBe(
      "口径与基线：口径：本周提交数；对比基线：上周",
    );
    expect(formatReportBasisLine({})).toBe("");
    expect(formatReportBasisLine(undefined)).toBe("");

    const stripped = formatCompletionReport({
      taskId: "task-3",
      summary: "Sedna task completed after handoff in session s-9",
    });
    expect(stripped.body).toContain("已完成");

    const longArticleSummary = "这是一段完整文章深度总结的核心论点与结论。".repeat(220);
    expect(longArticleSummary.length).toBeGreaterThan(4000);
    const longReport = formatCompletionReport({
      taskId: "task-long-1",
      summary: longArticleSummary,
    });
    expect(longReport.body).toContain(longArticleSummary);
    expect(longReport.body.endsWith("…")).toBe(false);
  });

  it("formats the dispatch confirmation with a fixed template and goal fallback", () => {
    expect(formatDispatchConfirmation([{ taskId: "t-9", goal: "跑测试" }])).toBe(
      "已派发 #t-9：跑测试，完成后把结果发回这里",
    );
    expect(formatDispatchConfirmation([{ taskId: "t-10" }])).toBe(
      "已派发 #t-10：处理中，完成后把结果发回这里",
    );
    expect(
      formatDispatchConfirmation([
        { taskId: "t-a", goal: "A" },
        { taskId: "t-b", goal: "B" },
      ]),
    ).toBe("已派发 #t-a：A，完成后把结果发回这里\n已派发 #t-b：B，完成后把结果发回这里");
  });

  it("appends the LLM text as a supplementary line unless empty or duplicating the template", () => {
    expect(
      formatDispatchConfirmation([{ taskId: "t-9", goal: "跑测试" }], {
        llmText: "好的，有结果同步给你。",
      }),
    ).toBe("已派发 #t-9：跑测试，完成后把结果发回这里\n好的，有结果同步给你。");

    // Empty / whitespace LLM text is omitted.
    expect(formatDispatchConfirmation([{ taskId: "t-9", goal: "跑测试" }], { llmText: "" })).toBe(
      "已派发 #t-9：跑测试，完成后把结果发回这里",
    );
    expect(formatDispatchConfirmation([{ taskId: "t-9", goal: "跑测试" }], { llmText: "  " })).toBe(
      "已派发 #t-9：跑测试，完成后把结果发回这里",
    );

    // LLM text identical to the rendered template (or a single line) is omitted.
    expect(
      formatDispatchConfirmation([{ taskId: "t-9", goal: "跑测试" }], {
        llmText: "已派发 #t-9：跑测试，完成后把结果发回这里",
      }),
    ).toBe("已派发 #t-9：跑测试，完成后把结果发回这里");

    // LLM text that already echoes the template prefix is omitted.
    expect(
      formatDispatchConfirmation([{ taskId: "t-9", goal: "跑测试" }], {
        llmText: "已派发 #t-9：跑测试，完成后把结果发回这里。预计五分钟。",
      }),
    ).toBe("已派发 #t-9：跑测试，完成后把结果发回这里");

    // appendLlmText: false disables the supplement entirely.
    expect(
      formatDispatchConfirmation([{ taskId: "t-9", goal: "跑测试" }], {
        appendLlmText: false,
        llmText: "好的，有结果同步给你。",
      }),
    ).toBe("已派发 #t-9：跑测试，完成后把结果发回这里");
  });

  it("dedupeMode controls how the LLM text is treated", () => {
    const body = "已派发 #t-9：跑测试，完成后把结果发回这里";
    // "always" appends verbatim even when it duplicates the rendered body.
    expect(
      formatDispatchConfirmation([{ taskId: "t-9", goal: "跑测试" }], {
        dedupeMode: "always",
        llmText: body,
      }),
    ).toBe(`${body}\n${body}`);
    // "skip" never appends the supplementary reply.
    expect(
      formatDispatchConfirmation([{ taskId: "t-9", goal: "跑测试" }], {
        dedupeMode: "skip",
        llmText: "好的，有结果同步给你。",
      }),
    ).toBe(body);
    // "exact" (default) omits only exact/template-duplicating replies.
    expect(
      formatDispatchConfirmation([{ taskId: "t-9", goal: "跑测试" }], {
        dedupeMode: "exact",
        llmText: "好的，有结果同步给你。",
      }),
    ).toBe(`${body}\n好的，有结果同步给你。`);
  });

  it("supports configurable/custom templates and title", () => {
    const custom = formatCompletionReport(
      { taskId: "t-x", summary: "完成", report: { change: "+3" } },
      { titleTemplate: "核验 #{taskId}" },
    );
    expect(custom.title).toBe("核验 #t-x");
    expect(custom.body).toContain("变化：+3");

    expect(
      formatDispatchConfirmation([{ taskId: "t-y", goal: "g" }], {
        lineTemplate: "DISPATCHED {taskId} ({goal})",
      }),
    ).toBe("DISPATCHED t-y (g)");
  });

  it("formats Beijing time deterministically", () => {
    const beijing = formatBeijingTime("2026-12-20T00:00:00.000Z");
    expect(beijing).toContain("2026/12/20");
    expect(beijing).toContain("08:00:00");
  });
});

describe("worktree tools & pending_merge actions", () => {
  let tmpDir: string;
  let memory: MemoryStore;

  beforeEach(() => {
    tmpDir = createTempDir("pa-router-wt-");
    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    memory = new MemoryStore({
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir,
    });
  });

  afterEach(() => {
    memory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("registers list/merge/discard worktree tools and allows only list in worker_callback", async () => {
    const listWorktrees = vi.fn().mockResolvedValue(
      Array.from({ length: 22 }, (_, idx) => ({
        taskId: `t-${idx}`,
        repoRoot: "/repo",
        worktreePath: `/repo/.worktrees/t-${idx}`,
        branch: `pa/t-${idx}`,
        state: "pending_merge" as const,
        dirty: false,
        aheadCount: 1,
        changedFilesCount: 2,
        updatedAt: "2026-12-21T00:00:00.000Z",
      })),
    );
    const mergeWorktree = vi.fn().mockResolvedValue({
      taskId: "t-wt-1",
      ok: true,
      status: "merged",
      strategy: "squash",
      conflictedFiles: [],
      cleaned: true,
      message: "merged",
    });
    const discardWorktree = vi.fn().mockResolvedValue({
      taskId: "t-wt-2",
      ok: true,
      status: "discarded",
      message: "discarded",
    });
    const fakeSupervisor = {
      listWorktrees,
      mergeWorktree,
      discardWorktree,
    } as unknown as TaskSupervisor;

    expect(WORKER_CALLBACK_TOOL_NAMES.has("worktree")).toBe(true);
    expect(WORKER_CALLBACK_TOOL_NAMES.has("ledger")).toBe(true);
    expect(WORKER_CALLBACK_TOOL_NAMES.has("list_worker_worktrees")).toBe(false);
    expect(WORKER_CALLBACK_TOOL_NAMES.has("merge_worker_worktree")).toBe(false);
    expect(WORKER_CALLBACK_TOOL_NAMES.has("discard_worker_worktree")).toBe(false);

    const router = new ThinRouter({ memory, supervisor: fakeSupervisor });
    const tools = router.createRouterTools();

    const worktreeTool = tools.find((t) => t.name === "worktree");
    expect(worktreeTool).toBeDefined();

    const listRes = await worktreeTool?.execute(
      "call-list",
      { action: "list", repoRoot: "/repo" },
      undefined,
      undefined,
      {} as never,
    );
    expect(listWorktrees).toHaveBeenCalledWith("/repo");
    const listText =
      listRes?.content[0] && "text" in listRes.content[0] ? listRes.content[0].text : "";
    expect(listText).not.toContain("\n");
    const parsedList = JSON.parse(listText) as {
      total: number;
      truncated: boolean;
      worktrees: Array<{ taskId: string; branch: string; updatedAt?: string }>;
    };
    expect(parsedList.total).toBe(22);
    expect(parsedList.truncated).toBe(true);
    expect(parsedList.worktrees).toHaveLength(20);
    expect(parsedList.worktrees[0]?.updatedAt).toBeUndefined();

    await worktreeTool?.execute(
      "call-merge",
      { action: "merge", taskId: "t-wt-1", strategy: "squash", cleanup: true },
      undefined,
      undefined,
      {} as never,
    );
    expect(mergeWorktree).toHaveBeenCalledWith("t-wt-1", { strategy: "squash", cleanup: true });

    await worktreeTool?.execute(
      "call-discard",
      { action: "discard", taskId: "t-wt-2", force: true },
      undefined,
      undefined,
      {} as never,
    );
    expect(discardWorktree).toHaveBeenCalledWith("t-wt-2", { force: true });

    const missingTaskIdRes = await worktreeTool?.execute(
      "call-missing-id",
      { action: "merge" },
      undefined,
      undefined,
      {} as never,
    );
    const missingText =
      missingTaskIdRes?.content[0] && "text" in missingTaskIdRes.content[0]
        ? missingTaskIdRes.content[0].text
        : "";
    expect(JSON.parse(missingText)).toMatchObject({ error: "INVALID_PARAMS" });
  });

  it("attaches merge/discard actions on completed pending_merge receipts and callbacks", async () => {
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        expect(ctx.tools.map((t) => t.name)).toContain("worktree");
        expect(ctx.tools.map((t) => t.name)).not.toContain("dispatch_worker");
        expect(ctx.tools.map((t) => t.name)).not.toContain("memory_write");
        return { text: "任务已完成，改动保留在独立分支中。" };
      },
    };
    const router = new ThinRouter({ memory, backend });

    const receiptCards = router.verifyReceipt({
      taskId: "t-pm-1",
      workerKind: "pi",
      status: "completed",
      summary: "Refactored parser",
      verification: { passed: true, evidence: "tests green" },
      worktree: {
        path: "/repo/.worktrees/t-pm-1",
        branch: "pa/t-pm-1",
        dirty: false,
        aheadCount: 2,
        state: "pending_merge",
      },
    });
    expect(receiptCards[0]?.actions).toEqual([
      { id: "merge", label: "合并到主分支", command: "/merge t-pm-1" },
      { id: "discard", label: "丢弃改动", command: "/discard t-pm-1" },
    ]);

    const mergedCards = router.verifyReceipt({
      taskId: "t-merged-1",
      workerKind: "pi",
      status: "completed",
      summary: "Already merged",
      verification: { passed: true, evidence: "ok" },
      worktree: {
        path: "/repo/.worktrees/t-merged-1",
        dirty: false,
        aheadCount: 0,
        state: "merged",
      },
    });
    expect(mergedCards[0]?.actions).toEqual([]);

    const cbResult = await router.handleWorkerCompletion([
      {
        taskId: "t-cb-pm",
        workerKind: "pi",
        outcome: "completed",
        summary: "Added feature",
        worktree: {
          path: "/repo/.worktrees/t-cb-pm",
          branch: "pa/t-cb-pm",
          dirty: false,
          aheadCount: 1,
          state: "pending_merge",
        },
      },
    ]);
    expect(cbResult?.cards[0]?.actions).toEqual([
      { id: "merge", label: "合并到主分支", command: "/merge t-cb-pm" },
      { id: "discard", label: "丢弃改动", command: "/discard t-cb-pm" },
    ]);
  });

  it("includes worktree hints in formatWorkerCompletionPrompt for pending_merge and conflict", () => {
    const pendingPrompt = formatWorkerCompletionPrompt([
      {
        taskId: "t-p1",
        workerKind: "pi",
        outcome: "completed",
        summary: "Done in branch",
        worktree: {
          path: "/repo/.worktrees/t-p1",
          branch: "pa/t-p1",
          dirty: false,
          aheadCount: 1,
          state: "pending_merge",
        },
      },
    ]);
    expect(pendingPrompt).toContain("pending_merge");
    expect(pendingPrompt).toContain("pa/t-p1");
    expect(pendingPrompt).toContain("/merge t-p1");
    expect(pendingPrompt).toContain("/discard t-p1");

    const conflictPrompt = formatWorkerCompletionPrompt([
      {
        taskId: "t-c1",
        workerKind: "pi",
        outcome: "failed",
        summary: "Merge conflict",
        worktree: {
          path: "/repo/.worktrees/t-c1",
          branch: "pa/t-c1",
          dirty: true,
          aheadCount: 1,
          state: "conflict",
        },
      },
    ]);
    expect(conflictPrompt).toContain("conflict");
    expect(conflictPrompt).toContain("pa/t-c1");
    expect(conflictPrompt).toContain("冲突");
    expect(conflictPrompt).toContain("/discard t-c1");
  });

  it("keeps DEFAULT_ROUTER_RUNTIME_SKELETON within Zone C budget with worktree routing", () => {
    const bytes = Buffer.byteLength(DEFAULT_ROUTER_RUNTIME_SKELETON, "utf8");
    expect(bytes).toBeLessThanOrEqual(ZONE_C_RUNTIME_MAX_BYTES);
    expect(bytes).toBeLessThanOrEqual(1_500);
    expect(DEFAULT_ROUTER_RUNTIME_SKELETON).toContain("worktree (list|merge|discard)");
    expect(DEFAULT_ROUTER_RUNTIME_SKELETON).toContain("auto");
    expect(DEFAULT_ROUTER_RUNTIME_SKELETON).toContain("agy->codex->devin");
  });
});

describe("herdr auto routing & per-subscription circuit isolation", () => {
  let tmpDir: string;
  let memory: MemoryStore;
  let supervisor: TaskSupervisor;
  let socketPath: string;

  beforeEach(async () => {
    tmpDir = createTempDir("pa-router-herdr-");
    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nPersonal Agent Router", "utf8");
    memory = new MemoryStore({
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir,
    });
    socketPath = path.join(
      testSocketDir,
      `pa-rtr-h-${process.pid}-${Date.now().toString(36)}.sock`,
    );
    supervisor = new TaskSupervisor({ socketPath });
    await supervisor.start();
  });

  afterEach(async () => {
    await supervisor.stop();
    memory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(socketPath)) {
      fs.rmSync(socketPath, { force: true });
    }
  });

  it("passes herdrAgent 'auto' to supervisor.dispatch and documents overflow pool priority", async () => {
    const dispatchedSpecs: Array<{ taskId: string; herdrAgent?: string }> = [];
    supervisor.registerRunner("herdr", {
      async execute(spec) {
        dispatchedSpecs.push({ taskId: spec.taskId, herdrAgent: spec.herdrAgent });
        return {
          taskId: spec.taskId,
          workerKind: "herdr",
          herdrAgent: spec.herdrAgent && spec.herdrAgent !== "auto" ? spec.herdrAgent : "agy",
          status: "completed",
          summary: "done",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    const router = new ThinRouter({ memory, supervisor });
    const dispatchTool = router.createRouterTools().find((t) => t.name === "dispatch_worker");
    expect(dispatchTool).toBeDefined();
    expect(dispatchTool?.description).toContain("auto");
    expect(dispatchTool?.description).toContain("agy -> codex -> devin");

    await dispatchTool?.execute(
      "call-herdr-auto",
      {
        taskId: "task-herdr-auto-1",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "Refactor parser",
        instructions: "Fix edge case in parser",
      },
      undefined,
      undefined,
      {} as never,
    );
    await supervisor.waitForTask("task-herdr-auto-1");
    expect(dispatchedSpecs).toContainEqual({
      taskId: "task-herdr-auto-1",
      herdrAgent: "auto",
    });

    await router.dispatchBatch({
      waveId: "wave-herdr-auto",
      tasks: [
        {
          taskId: "task-herdr-batch-auto",
          workerKind: "herdr",
          herdrAgent: "auto",
          goal: "Batch auto",
          instructions: "Run batch task",
        },
      ],
    });
    await supervisor.waitForTask("task-herdr-batch-auto");
    expect(dispatchedSpecs).toContainEqual({
      taskId: "task-herdr-batch-auto",
      herdrAgent: "auto",
    });
  });

  it("isolates CalmGuard circuit breakers per herdr subscription without blocking codex or auto", async () => {
    supervisor.registerRunner("herdr", {
      async execute(spec) {
        return {
          taskId: spec.taskId,
          workerKind: "herdr",
          herdrAgent: spec.herdrAgent && spec.herdrAgent !== "auto" ? spec.herdrAgent : "codex",
          status: "completed",
          summary: "ok",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    const calmGuard = new CalmGuard({ failureThreshold: 2, cooldownMs: 60_000 });
    const router = new ThinRouter({ memory, supervisor, calmGuard });
    const dispatchTool = router.createRouterTools().find((t) => t.name === "dispatch_worker");
    expect(dispatchTool).toBeDefined();

    // Failure 1 via recordSupervisorExit with explicit herdrAgent
    router.recordSupervisorExit("task-agy-fail-1", "failed", {
      workerKind: "herdr",
      herdrAgent: "agy",
      reason: "agy quota exhausted",
    });
    // Failure 2 via verifyReceiptWithRework (maxAutoReworks: 0) with receipt.herdrAgent
    await router.verifyReceiptWithRework(
      {
        taskId: "task-agy-fail-2",
        workerKind: "herdr",
        herdrAgent: "agy",
        status: "failed",
        summary: "agy failed",
        artifacts: [],
        verification: { passed: false, evidence: "timeout" },
        fileTrails: [],
        nextActions: [],
      },
      { maxAutoReworks: 0 },
    );

    expect(calmGuard.checkCircuit("herdr:agy").open).toBe(true);
    expect(calmGuard.checkCircuit("herdr").open).toBe(false);
    expect(calmGuard.checkCircuit("herdr:codex").open).toBe(false);

    // Explicit herdr:agy dispatch is blocked
    const agyRes = await dispatchTool?.execute(
      "call-agy-blocked",
      {
        taskId: "task-agy-blocked",
        workerKind: "herdr",
        herdrAgent: "agy",
        goal: "Use agy directly",
        instructions: "Should trip circuit",
      },
      undefined,
      undefined,
      {} as never,
    );
    const agyText = agyRes?.content[0]?.type === "text" ? agyRes.content[0].text : "";
    expect(agyText).toContain("CIRCUIT_OPEN");
    expect(agyText).toContain("herdr:agy");

    await expect(
      router.dispatchTask({
        taskId: "task-agy-direct-blocked",
        workerKind: "herdr",
        herdrAgent: "agy",
        goal: "Direct agy",
        instructions: "Should throw circuit open",
      }),
    ).rejects.toThrow(/herdr:agy/);

    // Explicit herdr:codex dispatch still passes
    await router.dispatchTask({
      taskId: "task-codex-ok",
      workerKind: "herdr",
      herdrAgent: "codex",
      goal: "Use codex directly",
      instructions: "Should succeed",
    });
    expect((await supervisor.waitForTask("task-codex-ok")).status).toBe("completed");

    // herdr:auto and omitted herdrAgent still pass through to supervisor pool
    await router.dispatchTask({
      taskId: "task-auto-ok",
      workerKind: "herdr",
      herdrAgent: "auto",
      goal: "Use overflow pool",
      instructions: "Should route to healthy subscription",
    });
    expect((await supervisor.waitForTask("task-auto-ok")).status).toBe("completed");

    const omitRes = await dispatchTool?.execute(
      "call-omit-ok",
      {
        taskId: "task-omit-ok",
        workerKind: "herdr",
        goal: "Omit herdrAgent",
        instructions: "Should route via pool",
      },
      undefined,
      undefined,
      {} as never,
    );
    const omitText = omitRes?.content[0]?.type === "text" ? omitRes.content[0].text : "";
    expect(omitText).not.toContain("CIRCUIT_OPEN");
    expect((await supervisor.waitForTask("task-omit-ok")).status).toBe("completed");

    // Record failure fallback resolves herdrAgent from supervisor TaskRecord when omitted
    router.recordSupervisorExit("task-codex-ok", "failed", {
      workerKind: "herdr",
      reason: "codex crashed once",
    });
    expect(calmGuard.checkCircuit("herdr:codex").failures).toBe(1);
    expect(calmGuard.checkCircuit("herdr").failures).toBe(0);

    // When all pool subscriptions are circuit-broken, auto is rejected calmly
    calmGuard.recordWorkerOutcome("herdr:codex", "failed", undefined, "codex-fail-2");
    calmGuard.recordWorkerOutcome("herdr:devin", "failed", undefined, "devin-fail-1");
    calmGuard.recordWorkerOutcome("herdr:devin", "failed", undefined, "devin-fail-2");
    const allOpenRes = await dispatchTool?.execute(
      "call-auto-all-open",
      {
        taskId: "task-auto-all-open",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "Pool exhausted",
        instructions: "All subscriptions paused",
      },
      undefined,
      undefined,
      {} as never,
    );
    const allOpenText = allOpenRes?.content[0]?.type === "text" ? allOpenRes.content[0].text : "";
    expect(allOpenText).toContain("CIRCUIT_OPEN");

    // Legacy global "herdr" circuit remains compatible
    calmGuard.resetAll();
    calmGuard.recordWorkerOutcome("herdr", "failed", undefined, "global-1");
    calmGuard.recordWorkerOutcome("herdr", "failed", undefined, "global-2");
    await expect(
      router.dispatchTask({
        taskId: "task-codex-global-blocked",
        workerKind: "herdr",
        herdrAgent: "codex",
        goal: "Blocked by legacy global herdr",
        instructions: "Should fail fast",
      }),
    ).rejects.toThrow(/paused/i);
    await expect(
      router.dispatchTask({
        taskId: "task-auto-global-blocked",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "Blocked by legacy global herdr",
        instructions: "Should fail fast",
      }),
    ).rejects.toThrow(/paused/i);
  });

  it("collects exact per-turn telemetry deltas across consecutive turns and mid-session compaction", async () => {
    const listeners = new Set<(event: unknown) => void>();
    const emit = (event: unknown) => {
      for (const listener of listeners) {
        listener(event);
      }
    };
    let turnNumber = 0;
    let contextTokens = 12_000;

    const fakeSession = {
      model: { id: "deepseek-flash" },
      thinkingLevel: "high",
      getActiveToolNames: () => ["memory_recall"],
      setActiveToolsByName: () => {},
      subscribe: (listener: (event: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getContextUsage: () => ({ tokens: contextTokens, contextWindow: 1_000_000 }),
      prompt: async () => {
        turnNumber += 1;
        if (turnNumber === 1) {
          emit({ type: "tool_execution_start", toolName: "memory_recall" });
          emit({
            type: "message_end",
            message: {
              usage: { input: 1000, output: 120, cacheRead: 200, cost: { total: 0.01 } },
            },
          });
          contextTokens = 13_120;
        } else {
          // Simulate smaller post-compaction context window without polluting turn 2 deltas.
          emit({ type: "tool_execution_start", toolName: "dispatch_worker" });
          emit({ type: "tool_execution_start", toolName: "inspect_worker" });
          emit({
            type: "message_end",
            message: {
              usage: { input: 350, output: 60, cacheRead: 50, cost: { total: 0.004 } },
            },
          });
          contextTokens = 2_400;
        }
      },
      getLastAssistantText: () => `reply-${turnNumber}`,
      dispose: () => {},
    };

    const backend = new PiRouterModelBackend({ memory });
    (backend as unknown as { activeSession: unknown }).activeSession = fakeSession;
    const router = new ThinRouter({ memory, supervisor, backend });

    const r1 = await router.handleMessage("First turn");
    expect(r1.cards[0]?.kind).toBe("dialogue");
    expect(r1.cards[0]?.telemetry).toMatchObject({
      model: "deepseek-flash",
      thinkingLevel: "high",
      inputTokens: 1000,
      outputTokens: 120,
      cacheReadTokens: 200,
      contextTokens: 13_120,
      contextWindow: 1_000_000,
      toolCalls: 1,
      costUsd: 0.01,
    });
    expect(r1.cards[0]?.telemetry?.durationMs).toBeGreaterThanOrEqual(0);

    // Simulate compaction reducing contextTokens before turn 2.
    contextTokens = 2_000;

    const r2 = await router.handleMessage("Second turn after compaction");
    expect(r2.cards[0]?.telemetry).toMatchObject({
      model: "deepseek-flash",
      thinkingLevel: "high",
      inputTokens: 350,
      outputTokens: 60,
      cacheReadTokens: 50,
      contextTokens: 2_400,
      contextWindow: 1_000_000,
      toolCalls: 2,
      costUsd: 0.004,
    });
    expect(r2.cards[0]?.telemetry?.durationMs).toBeGreaterThanOrEqual(0);
    expect(listeners.size).toBe(0);
  });

  it("normalizes agent://<taskId> refs in worker inspection, messaging, and worktree tools", async () => {
    const inspectSpy = vi.spyOn(supervisor, "inspectTask").mockResolvedValue({
      taskId: "task-ref-1",
      workerKind: "pi",
      status: "running",
      goal: "Ref test",
      recentEvents: [],
      recentMessages: [],
      outputTail: "running...",
      truncated: false,
    });
    const sendSpy = vi.spyOn(supervisor, "sendMessage").mockResolvedValue({
      id: "msg-1",
      taskId: "task-ref-1",
      direction: "router_to_worker",
      mode: "steer",
      text: "keep going",
      createdAt: "2026-12-21T05:00:00.000Z",
    });
    const mergeSpy = vi.spyOn(supervisor, "mergeWorktree").mockResolvedValue({
      taskId: "task-ref-1",
      ok: true,
      status: "merged",
      conflictedFiles: [],
      cleaned: true,
      message: "merged",
    });
    const discardSpy = vi.spyOn(supervisor, "discardWorktree").mockResolvedValue({
      taskId: "task-ref-1",
      ok: true,
      status: "discarded",
      message: "discarded",
    });

    const dispatchedEpochs: Array<{ taskId: string; epoch?: number }> = [];
    const router = new ThinRouter({
      memory,
      supervisor,
      onTaskDispatched: (record, _spec, epoch) => {
        dispatchedEpochs.push({ taskId: record.taskId, epoch });
      },
    });
    const tools = router.createRouterTools();
    const inspectTool = tools.find((t) => t.name === "inspect_worker");
    const messageTool = tools.find((t) => t.name === "message_worker");
    const worktreeTool = tools.find((t) => t.name === "worktree");
    expect(inspectTool && messageTool && worktreeTool).toBeTruthy();

    await inspectTool?.execute(
      "i1",
      { taskId: "agent://task-ref-1", tailLines: 20 },
      undefined,
      undefined,
      {} as never,
    );
    await messageTool?.execute(
      "m1",
      { taskId: "agent://task-ref-1", text: "keep going", mode: "steer" },
      undefined,
      undefined,
      {} as never,
    );
    await worktreeTool?.execute(
      "mg1",
      { action: "merge", taskId: "agent://task-ref-1", strategy: "squash", cleanup: true },
      undefined,
      undefined,
      {} as never,
    );
    await worktreeTool?.execute(
      "d1",
      { action: "discard", taskId: "agent://task-ref-1", force: true },
      undefined,
      undefined,
      {} as never,
    );

    expect(inspectSpy).toHaveBeenCalledWith("task-ref-1", 20);
    expect(sendSpy).toHaveBeenCalledWith("task-ref-1", "keep going", "steer");
    expect(mergeSpy).toHaveBeenCalledWith("task-ref-1", { strategy: "squash", cleanup: true });
    expect(discardSpy).toHaveBeenCalledWith("task-ref-1", { force: true });

    // Confirm onTaskDispatched carries the current asyncDeliveryEpoch and helper matches protocol contract.
    supervisor.registerRunner("headless", {
      async execute(spec) {
        return {
          taskId: spec.taskId,
          workerKind: "headless",
          status: "completed",
          summary: "ok",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    expect(router.getAsyncDeliveryEpoch()).toBe(0);
    await router.dispatchTask({
      taskId: "task-epoch-0",
      workerKind: "headless",
      goal: "epoch check",
      instructions: "echo hi",
    });
    await router.newSession();
    expect(router.getAsyncDeliveryEpoch()).toBe(1);
    await router.dispatchTask({
      taskId: "task-epoch-1",
      workerKind: "headless",
      goal: "epoch check 2",
      instructions: "echo hi",
    });
    expect(dispatchedEpochs).toEqual([
      { taskId: "task-epoch-0", epoch: 0 },
      { taskId: "task-epoch-1", epoch: 1 },
    ]);
    expect(
      extractCompletionCardImages([
        {
          taskId: "task-img",
          workerKind: "sedna",
          outcome: "completed",
          summary: "done",
          artifacts: [
            { kind: "url", location: "https://example.com/a.png", description: "remote" },
            { kind: "screenshot", location: "/tmp/local.png", description: "local shot" },
          ],
        },
      ]),
    ).toEqual([{ localPath: "/tmp/local.png", alt: "local shot" }]);
  });
});

describe("ThinRouter reminder tools", () => {
  let tmpDir: string;
  let memory: MemoryStore;
  let supervisor: TaskSupervisor;
  let socketPath: string;

  beforeEach(async () => {
    tmpDir = createTempDir("pa-router-rem-");
    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nReminder Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test User", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 immutable.", "utf8");

    memory = new MemoryStore({
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir,
    });
    socketPath = path.join(
      testSocketDir,
      `pa-rtr-rem-${process.pid}-${Date.now().toString(36)}.sock`,
    );
    supervisor = new TaskSupervisor({ socketPath });
    await supervisor.start();
  });

  afterEach(async () => {
    await supervisor.stop();
    memory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(socketPath)) {
      fs.rmSync(socketPath, { force: true });
    }
  });

  it("omits reminder tool when reminders option is absent and registers it when provided", () => {
    const withoutReminders = new ThinRouter({ memory, supervisor });
    const withoutNames = withoutReminders.createRouterTools().map((t) => t.name);
    expect(withoutNames).not.toContain("reminder");

    const controller: ReminderController = {
      createReminder: vi.fn(),
      listReminders: vi.fn(() => []),
      cancelReminder: vi.fn(() => null),
    };
    const withReminders = new ThinRouter({ memory, supervisor, reminders: controller });
    const withNames = withReminders.createRouterTools().map((t) => t.name);
    expect(withNames).toContain("reminder");
  });

  it("executes reminder actions (schedule, list, cancel) including error paths", async () => {
    const nowIso = "2026-12-21T09:00:00.000Z";
    const sample: ReminderRecord = {
      id: "rem-1",
      name: "drink-water",
      title: "Nano 提醒",
      message: "喝水",
      scheduleExpr: "once:2026-12-21T09:10:00.000Z",
      oneShot: true,
      enabled: true,
      nextRunAt: "2026-12-21T09:10:00.000Z",
      delivery: "both",
      snoozeMinutes: 10,
      syncFeishu: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const disabledSample: ReminderRecord = {
      ...sample,
      id: "rem-2",
      name: "done-once",
      enabled: false,
      nextRunAt: undefined,
    };

    const createReminder = vi.fn((input) => {
      if (input.when === "invalid-expr") {
        throw new Error("Invalid reminder schedule: invalid-expr");
      }
      return {
        ...sample,
        message: input.message,
        title: input.title ?? sample.title,
        name: input.name ?? sample.name,
        delivery: input.delivery ?? sample.delivery,
        snoozeMinutes: input.snoozeMinutes ?? sample.snoozeMinutes,
        syncFeishu: input.syncFeishu ?? sample.syncFeishu,
      };
    });
    const listReminders = vi.fn((options?: { includeDisabled?: boolean }) =>
      options?.includeDisabled ? [sample, disabledSample] : [sample],
    );
    const cancelReminder = vi.fn((idOrName: string) =>
      idOrName === "rem-1" || idOrName === "drink-water" ? sample : null,
    );

    const router = new ThinRouter({
      memory,
      supervisor,
      reminders: { createReminder, listReminders, cancelReminder },
    });
    const tools = router.createRouterTools();
    const reminderTool = tools.find((t) => t.name === "reminder");
    expect(reminderTool).toBeDefined();

    const parseJson = (res: unknown): Record<string, unknown> => {
      const content = (res as { content: Array<{ type: string; text: string }> }).content;
      return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
    };

    const createdRes = await reminderTool?.execute(
      "r1",
      {
        action: "schedule",
        when: "10m",
        message: "喝水",
        title: "自定义提醒",
        name: "drink-water",
        delivery: "both",
        snoozeMinutes: 10,
        syncFeishu: false,
        sound: "Glass",
      },
      undefined,
      undefined,
      {} as never,
    );
    expect(createReminder).toHaveBeenCalledWith({
      when: "10m",
      message: "喝水",
      title: "自定义提醒",
      name: "drink-water",
      delivery: "both",
      snoozeMinutes: 10,
      syncFeishu: false,
      sound: "Glass",
    });
    expect(parseJson(createdRes)).toMatchObject({
      id: "rem-1",
      name: "drink-water",
      nextRunAt: "2026-12-21T09:10:00.000Z",
      oneShot: true,
    });

    const invalidRes = await reminderTool?.execute(
      "r2",
      { action: "schedule", when: "invalid-expr", message: "oops" },
      undefined,
      undefined,
      {} as never,
    );
    expect(parseJson(invalidRes)).toEqual({
      error: "REMINDER_ERROR",
      message: "Invalid reminder schedule: invalid-expr",
    });

    const listEnabledRes = await reminderTool?.execute(
      "r3",
      { action: "list" },
      undefined,
      undefined,
      {} as never,
    );
    expect(listReminders).toHaveBeenCalledWith({ includeDisabled: undefined });
    expect(parseJson(listEnabledRes).reminders as unknown[]).toHaveLength(1);

    const listAllRes = await reminderTool?.execute(
      "r4",
      { action: "list", includeDisabled: true },
      undefined,
      undefined,
      {} as never,
    );
    expect(listReminders).toHaveBeenCalledWith({ includeDisabled: true });
    expect(parseJson(listAllRes).reminders as unknown[]).toHaveLength(2);

    const cancelOkRes = await reminderTool?.execute(
      "r5",
      { action: "cancel", idOrName: "rem-1" },
      undefined,
      undefined,
      {} as never,
    );
    expect(cancelReminder).toHaveBeenCalledWith("rem-1");
    expect(parseJson(cancelOkRes)).toEqual({ cancelled: true, reminder: sample });

    const cancelMissRes = await reminderTool?.execute(
      "r6",
      { action: "cancel", idOrName: "missing-rem" },
      undefined,
      undefined,
      {} as never,
    );
    expect(parseJson(cancelMissRes)).toEqual({
      cancelled: false,
      error: "Reminder not found: missing-rem",
    });
  });

  it("keeps DEFAULT_ROUTER_RUNTIME_SKELETON <= 1500 UTF-8 bytes with reminder tool documented", () => {
    const bytes = Buffer.byteLength(DEFAULT_ROUTER_RUNTIME_SKELETON, "utf8");
    expect(bytes).toBeLessThanOrEqual(1_500);
    expect(DEFAULT_ROUTER_RUNTIME_SKELETON).toContain(
      "- Reminders: reminder (schedule|list|cancel).",
    );
  });

  it("exposes 13 consolidated tools with serialized schema <= 9500 bytes", () => {
    const reminders: ReminderController = {
      createReminder: vi.fn(),
      listReminders: vi.fn(() => []),
      cancelReminder: vi.fn(() => null),
    };
    const router = new ThinRouter({ memory, supervisor, reminders, enablePtc: true });
    const tools = router.createRouterTools();
    expect(tools).toHaveLength(13);
    expect(tools.map((t) => t.name)).toEqual([
      "memory_recall",
      "memory_write",
      "dream_status",
      "obelisk_search",
      "ledger",
      "dispatch_worker",
      "dispatch_batch",
      "resume_blocked_task",
      "message_worker",
      "inspect_worker",
      "worktree",
      "reminder",
      "run_code",
    ]);
    const totalBytes = tools.reduce(
      (sum, t) =>
        sum +
        Buffer.byteLength(
          JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }),
          "utf8",
        ),
      0,
    );
    expect(totalBytes).toBeLessThanOrEqual(9_500);
  });

  it("validates memory_write and ledger consolidated tool params and provenance", async () => {
    memory.l2.recordCompaction({
      sessionId: "sess-ledger-1",
      channel: "cli",
      transcriptJsonl: '{"role":"user","text":"hello ledger"}\n',
      recap: {
        goal: "Test ledger",
        decisions: [],
        state: "ok",
        artifacts: [],
        risks: [],
        next: [],
      },
    });
    const router = new ThinRouter({ memory, supervisor });
    const tools = router.createRouterTools();
    const memoryWrite = tools.find((t) => t.name === "memory_write");
    const ledgerTool = tools.find((t) => t.name === "ledger");
    const parse = (res: unknown): Record<string, unknown> => {
      const text = (res as { content: Array<{ text: string }> }).content[0]?.text ?? "{}";
      return JSON.parse(text) as Record<string, unknown>;
    };

    expect(
      parse(
        await memoryWrite?.execute(
          "mw-bad-slot",
          { kind: "slot", key: "only" },
          undefined,
          undefined,
          {} as never,
        ),
      ),
    ).toMatchObject({ error: "INVALID_PARAMS" });
    expect(
      parse(
        await memoryWrite?.execute(
          "mw-bad-nar",
          { kind: "narrative" },
          undefined,
          undefined,
          {} as never,
        ),
      ),
    ).toMatchObject({ error: "INVALID_PARAMS" });

    const searchRes = await ledgerTool?.execute(
      "l-s",
      { action: "search", query: "*", limit: 5 },
      undefined,
      undefined,
      {} as never,
    );
    const searchText =
      searchRes?.content[0] && "text" in searchRes.content[0] ? searchRes.content[0].text : "[]";
    expect(JSON.parse(searchText) as Array<{ id: string }>).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "sess-ledger-1" })]),
    );

    const drillRes = await ledgerTool?.execute(
      "l-d",
      { action: "drilldown", sessionId: "sess-ledger-1" },
      undefined,
      undefined,
      {} as never,
    );
    expect(parse(drillRes)).toMatchObject({ id: "sess-ledger-1" });
    expect(
      parse(
        await ledgerTool?.execute(
          "l-miss",
          { action: "drilldown" },
          undefined,
          undefined,
          {} as never,
        ),
      ),
    ).toMatchObject({ error: "INVALID_PARAMS" });
  });

  it("registers run_code by default, respects enablePtc: false, and keeps Zone C skeleton <= 1500 bytes", () => {
    const defaultRouter = new ThinRouter({ memory, supervisor });
    expect(defaultRouter.createRouterTools().some((t) => t.name === "run_code")).toBe(true);

    const enabledRouter = new ThinRouter({ memory, supervisor, enablePtc: true });
    expect(enabledRouter.createRouterTools().some((t) => t.name === "run_code")).toBe(true);

    const disabledRouter = new ThinRouter({ memory, supervisor, enablePtc: false });
    expect(disabledRouter.createRouterTools().some((t) => t.name === "run_code")).toBe(false);

    const bytes = Buffer.byteLength(DEFAULT_ROUTER_RUNTIME_SKELETON, "utf8");
    expect(bytes).toBeLessThanOrEqual(1_500);
    expect(DEFAULT_ROUTER_RUNTIME_SKELETON).toContain("run_code");
  });

  it("executes multi-tool read-only aggregation in run_code with no mutating bindings exposed", async () => {
    memory.l1.slots.setSlot("project", "personal-agent", "test");
    memory.l1.narratives.append("User prefers concise summaries", ["prefs"], 1.2);
    memory.l2.recordCompaction({
      sessionId: "sess-ptc-1",
      channel: "cli",
      transcriptJsonl: '{"role":"user","text":"check roadmap"}\n',
      recap: {
        goal: "Ship QuickJS PTC",
        decisions: ["Read-only sandbox"],
        state: "In progress",
        artifacts: [],
        risks: [],
        next: ["Run tests"],
      },
    });

    const sampleReminder: ReminderRecord = {
      id: "rem-ptc-1",
      name: "standup",
      title: "Standup",
      message: "Daily sync",
      scheduleExpr: "daily:09:30",
      delivery: "popup",
      snoozeMinutes: 5,
      syncFeishu: false,
      enabled: true,
      oneShot: false,
      nextRunAt: "2026-12-22T01:30:00.000Z",
      createdAt: "2026-12-21T01:00:00.000Z",
      updatedAt: "2026-12-21T01:00:00.000Z",
    };
    const reminders: ReminderController = {
      createReminder: vi.fn(),
      listReminders: vi.fn(() => [sampleReminder]),
      cancelReminder: vi.fn(),
    };

    const router = new ThinRouter({ memory, supervisor, reminders });
    const runCodeTool = router.createRouterTools().find((t) => t.name === "run_code");
    expect(runCodeTool).toBeDefined();

    const parseJson = (res: unknown): Record<string, unknown> => {
      const text = (res as { content: Array<{ text: string }> }).content[0]?.text ?? "{}";
      return JSON.parse(text) as Record<string, unknown>;
    };

    const keysRes = await runCodeTool?.execute(
      "ptc-keys",
      { code: "return Object.keys(tools).sort();" },
      undefined,
      undefined,
      {} as never,
    );
    const keysPayload = parseJson(keysRes);
    expect(keysPayload.ok).toBe(true);
    const toolKeys = keysPayload.value as string[];
    expect(toolKeys).toEqual([
      "discover",
      "graph_query",
      "ledger_drilldown",
      "ledger_failures",
      "ledger_file_trails",
      "ledger_search",
      "memory_recall",
      "obelisk_search",
      "reminders_list",
      "tasks_inspect",
      "tasks_list",
      "use",
      "worktrees_list",
    ]);
    const forbidden = /(write|dispatch|cancel|merge|discard|set|log|create|delete|resume|message)/i;
    expect(toolKeys.filter((k) => forbidden.test(k))).toEqual([]);

    memory.l3.appendFailure({
      taskId: "task-ptc-fail-1",
      workerKind: "headless",
      commandOrAction: "pnpm test",
      exitCode: 1,
      stderr: "Timeout connecting to upstream database",
      resolution: "Retried after restart",
    });
    memory.l3.appendFileTrail({
      taskId: "task-ptc-trail-1",
      sessionId: "sess-ptc-1",
      filePath: "packages/router/src/router.ts",
      changeType: "modify",
      diffSummary: "+42 -3",
    });

    const aggRes = await runCodeTool?.execute(
      "ptc-agg",
      {
        code: `
          const mem = await tools.memory_recall("*");
          const sessions = await tools.ledger_search("", 5);
          const rems = await tools.reminders_list();
          const failures = await tools.ledger_failures("upstream", 5);
          const trails = await tools.ledger_file_trails({ path: "router.ts", limit: 5 });
          return {
            project: mem.slots.find((s) => s.key === "project")?.value ?? null,
            narrativeCount: mem.narratives.length,
            sessionIds: sessions.map((s) => s.id),
            reminderNames: rems.map((r) => r.name),
            failureTaskIds: failures.map((f) => f.taskId),
            trailPaths: trails.map((t) => t.filePath),
          };
        `,
      },
      undefined,
      undefined,
      {} as never,
    );
    const aggPayload = parseJson(aggRes);
    expect(aggPayload.ok).toBe(true);
    expect(aggPayload.toolCalls).toBe(5);
    expect(aggPayload.value).toEqual({
      project: "personal-agent",
      narrativeCount: 1,
      sessionIds: ["sess-ptc-1"],
      reminderNames: ["standup"],
      failureTaskIds: ["task-ptc-fail-1"],
      trailPaths: ["packages/router/src/router.ts"],
    });
  });

  it("detects retryable upstream errors accurately and excludes non-retryable errors", () => {
    expect(isRetryableUpstreamError(Object.assign(new Error("boom"), { status: 503 }))).toBe(true);
    expect(isRetryableUpstreamError(Object.assign(new Error("boom"), { status: 429 }))).toBe(true);
    expect(isRetryableUpstreamError(Object.assign(new Error("boom"), { statusCode: 502 }))).toBe(
      true,
    );
    expect(
      isRetryableUpstreamError(Object.assign(new Error("boom"), { response: { status: 504 } })),
    ).toBe(true);
    expect(isRetryableUpstreamError(new Error("UNAVAILABLE: model overloaded"))).toBe(true);
    expect(isRetryableUpstreamError(new Error("high demand right now"))).toBe(true);
    expect(isRetryableUpstreamError(new Error("Rate limit exceeded"))).toBe(true);
    expect(isRetryableUpstreamError(new Error("RESOURCE_EXHAUSTED"))).toBe(true);
    expect(isRetryableUpstreamError(new Error("Request timeout after 30s"))).toBe(true);
    expect(isRetryableUpstreamError(Object.assign(new Error("net"), { code: "ETIMEDOUT" }))).toBe(
      true,
    );
    expect(isRetryableUpstreamError(Object.assign(new Error("net"), { code: "ECONNRESET" }))).toBe(
      true,
    );

    expect(isRetryableUpstreamError(Object.assign(new Error("bad req"), { status: 400 }))).toBe(
      false,
    );
    expect(isRetryableUpstreamError(new Error("Invalid parameter: temperature"))).toBe(false);
    const abortErr = new Error("Request aborted");
    abortErr.name = "AbortError";
    expect(isRetryableUpstreamError(abortErr)).toBe(false);
  });

  it("resolves fallback models via auto-derivation and explicit PA_FALLBACK_MODELS override", () => {
    const authStorage = AuthStorage.inMemory();
    const modelRegistry = ModelRegistry.inMemory(authStorage);
    registerDeepSeekV41Flash(modelRegistry);
    registerGoogleGeminiModels(modelRegistry);

    const helium = modelRegistry.find("google", DEFAULT_GOOGLE_HELIUM_MODEL_ID);
    const hydrogen = modelRegistry.find("google", "gemini-4-hydrogen");
    const deepseekFlash = modelRegistry.find("deepseek", "deepseek-flash");

    // Auto-derive from google/gemini-4-helium with both keys
    expect(
      resolveRouterFallbackModels(modelRegistry, helium, {
        GEMINI_API_KEY: "AIza-test",
        DEEPSEEK_API_KEY: "sk-test",
      }).map((m) => `${m.provider}/${m.id}`),
    ).toEqual(["google/gemini-4-hydrogen", "deepseek/deepseek-flash"]);

    // Auto-derive from google/gemini-4-helium with only GEMINI_API_KEY
    expect(
      resolveRouterFallbackModels(modelRegistry, helium, {
        GEMINI_API_KEY: "AIza-test",
      }).map((m) => `${m.provider}/${m.id}`),
    ).toEqual(["google/gemini-4-hydrogen"]);

    // Auto-derive from another google/* model -> deepseek/deepseek-flash
    expect(
      resolveRouterFallbackModels(modelRegistry, hydrogen, {
        GEMINI_API_KEY: "AIza-test",
        DEEPSEEK_API_KEY: "sk-test",
      }).map((m) => `${m.provider}/${m.id}`),
    ).toEqual(["deepseek/deepseek-flash"]);

    // Auto-derive from deepseek/* -> google/gemini-4-helium
    expect(
      resolveRouterFallbackModels(modelRegistry, deepseekFlash, {
        GEMINI_API_KEY: "AIza-test",
        DEEPSEEK_API_KEY: "sk-test",
      }).map((m) => `${m.provider}/${m.id}`),
    ).toEqual([`google/${DEFAULT_GOOGLE_HELIUM_MODEL_ID}`]);

    // Explicit override with duplicates, primary, invalid, and missing entries
    expect(
      resolveRouterFallbackModels(modelRegistry, helium, {
        PA_FALLBACK_MODELS:
          "google/gemini-4-helium, deepseek/deepseek-flash, bad-entry, google/nonexistent, deepseek/deepseek-flash, google/gemini-4-hydrogen",
      }).map((m) => `${m.provider}/${m.id}`),
    ).toEqual(["deepseek/deepseek-flash", "google/gemini-4-hydrogen"]);
  });

  it("falls back on retryable upstream errors in PiRouterModelBackend.runTurn and restores primary model", async () => {
    const authStorage = AuthStorage.inMemory();
    const modelRegistry = ModelRegistry.inMemory(authStorage);
    registerDeepSeekV41Flash(modelRegistry);
    registerGoogleGeminiModels(modelRegistry);

    const primary = modelRegistry.find("google", DEFAULT_GOOGLE_HELIUM_MODEL_ID);
    const fb1 = modelRegistry.find("google", "gemini-4-hydrogen");
    const fb2 = modelRegistry.find("deepseek", "deepseek-flash");
    if (!primary || !fb1 || !fb2) {
      throw new Error("Expected registered fallback models");
    }

    let currentModel = primary;
    const setModelCalls: string[] = [];
    const promptModels: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const fakeSession = {
        getActiveToolNames: () => [],
        setActiveToolsByName: () => {},
        setModel: async (m: typeof primary) => {
          currentModel = m;
          setModelCalls.push(`${m.provider}/${m.id}`);
        },
        prompt: async () => {
          promptModels.push(`${currentModel.provider}/${currentModel.id}`);
          if (currentModel === primary) {
            throw Object.assign(new Error("503 UNAVAILABLE key=sk-secret1234567890"), {
              status: 503,
            });
          }
          if (currentModel === fb1) {
            throw Object.assign(new Error("429 RESOURCE_EXHAUSTED"), { status: 429 });
          }
        },
        getLastAssistantText: () => "ok-from-fb2",
        dispose: () => {},
      };

      const backend = new PiRouterModelBackend({ memory, authStorage });
      Object.assign(backend, {
        activeSession: fakeSession,
        primaryModel: primary,
        fallbackModels: [fb1, fb2],
      });

      const res = await backend.runTurn({
        userMessage: "hello",
        systemPrompt: "sys",
        systemPromptPrefix: "pre",
        tools: [],
        memory,
      });

      expect(res.text).toBe("ok-from-fb2");
      expect(promptModels).toEqual([
        `google/${DEFAULT_GOOGLE_HELIUM_MODEL_ID}`,
        "google/gemini-4-hydrogen",
        "deepseek/deepseek-flash",
      ]);
      expect(setModelCalls).toEqual([
        "google/gemini-4-hydrogen",
        "deepseek/deepseek-flash",
        `google/${DEFAULT_GOOGLE_HELIUM_MODEL_ID}`,
      ]);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      const allWarnings = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(allWarnings).not.toContain("sk-secret1234567890");
      expect(allWarnings).toContain("[REDACTED]");

      // Non-retryable error throws immediately without fallback
      setModelCalls.length = 0;
      promptModels.length = 0;
      fakeSession.prompt = async () => {
        promptModels.push(`${currentModel.provider}/${currentModel.id}`);
        throw Object.assign(new Error("400 Invalid request"), { status: 400 });
      };
      await expect(
        backend.runTurn({
          userMessage: "bad",
          systemPrompt: "sys",
          systemPromptPrefix: "pre",
          tools: [],
          memory,
        }),
      ).rejects.toThrow("400 Invalid request");
      expect(setModelCalls).toEqual([]);
      expect(promptModels).toEqual([`google/${DEFAULT_GOOGLE_HELIUM_MODEL_ID}`]);

      // Missing setModel rethrows cleanly
      const noSetModelSession = {
        getActiveToolNames: () => [],
        setActiveToolsByName: () => {},
        prompt: async () => {
          throw Object.assign(new Error("503 overloaded"), { status: 503 });
        },
        getLastAssistantText: () => "",
        dispose: () => {},
      };
      Object.assign(backend, { activeSession: noSetModelSession });
      await expect(
        backend.runTurn({
          userMessage: "no-set-model",
          systemPrompt: "sys",
          systemPromptPrefix: "pre",
          tools: [],
          memory,
        }),
      ).rejects.toThrow("503 overloaded");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("surfaces rich Dreaming diff & approval card when alwaysSurfaceDreamCard is true", async () => {
    const n1 = memory.l1.narratives.append("Old note 1", ["old"], 0.1);
    const n2 = memory.l1.narratives.append("Old note 2", ["old"], 0.1);

    const emittedCards: LayeredCard[] = [];
    const router = new ThinRouter({
      memory,
      supervisor,
      alwaysSurfaceDreamCard: true,
      onCard: (card) => emittedCards.push(card),
    });

    const dreamRun = await memory.dream.run({
      triggerMode: "manual",
      force: true,
      generator: async () => ({
        upsertSlots: [{ key: "editor", value: "neovim", reason: "user preference" }],
        deleteSlots: ["obsolete.slot"],
        upsertTopics: [
          {
            slug: "router-hardening",
            title: "Router Hardening",
            summary: "Fallback chain and PTC L3 bindings",
            synonyms: ["hardening"],
            ledgerRefs: [],
            weight: 1,
          },
        ],
        archiveTopics: ["old-topic"],
        pruneNarrativeIds: [n1.id, n2.id],
        l0Proposals: [
          {
            targetFile: "profile.md",
            rationale: "Confirmed preference",
            proposedAddition: "Editor: neovim",
          },
          {
            targetFile: "rules.md",
            rationale: "Safety rule",
            proposedAddition: "Always run biome check",
          },
        ],
      }),
    });

    const pending = memory.dream.listPendingL0Proposals();
    expect(pending).toHaveLength(2);
    const [p1, p2] = pending;
    if (!p1 || !p2) {
      throw new Error("Expected two pending L0 proposals");
    }

    const notify = router.notifyDreamCompleted(dreamRun);
    expect(notify.shouldSurface).toBe(true);
    expect(emittedCards).toHaveLength(1);
    const card = notify.card;
    if (!card) {
      throw new Error("Expected emitted dream card");
    }
    expect(card.title).toBe("Dreaming 审批 · 待确认 2 条 L0 提议");
    expect(card.body).toContain("➕ 加入 / 更新：");
    expect(card.body).toContain("editor = neovim");
    expect(card.body).toContain("Router Hardening");
    expect(card.body).toContain("Editor: neovim");
    expect(card.body).toContain("➖ 减少 / 清理：");
    expect(card.body).toContain("obsolete.slot");
    expect(card.body).toContain("old-topic");
    expect(card.body).toContain("清理 narrative (2 条)");
    expect(card.body).toContain(n1.id.slice(0, 8));
    expect(card.actions?.map((a) => a.command)).toEqual([
      `/dream approve ${p1.id}`,
      `/dream reject ${p1.id}`,
      `/dream approve ${p2.id}`,
      `/dream reject ${p2.id}`,
      "/dream rollback",
      "/dream diff",
    ]);

    // Empty completed run still surfaces when alwaysSurfaceDreamCard: true
    const emptyCard = formatDreamApprovalCard({
      record: {
        id: "dream-empty-1",
        runDate: "2026-12-23",
        triggerMode: "manual",
        status: "completed",
        startedAt: new Date().toISOString(),
      },
      latestDiff: null,
      pendingProposals: [],
    });
    expect(emptyCard.title).toBe("Dreaming 记忆整理报告");
    expect(emptyCard.body).toContain("本次无新增或删减项。");
    expect(emptyCard.actions?.map((a) => a.command)).toEqual(["/dream diff"]);
  });

  it("refreshL0Snapshot updates cached L0 prefix on ThinRouter and active PiRouterModelBackend", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-router-l0-refresh-"));
    const localMemory = new MemoryStore({
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir: path.join(tmpDir, "l0"),
    });
    try {
      const backend = new PiRouterModelBackend({
        memory: localMemory,
        authStorage: AuthStorage.inMemory(),
      });
      const router = new ThinRouter({ memory: localMemory, supervisor, backend });
      const originalL0 = router.getL0Metadata();

      await backend.ensureSession({
        userMessage: "init",
        systemPrompt: router.buildSystemPrompt(),
        systemPromptPrefix: router.buildSystemPromptPrefix(),
        l0: originalL0,
        zoneB: localMemory.renderZoneB(),
        tools: router.createRouterTools(),
        memory: localMemory,
        supervisor,
      });

      const updatedText = `${originalL0.text}\n- Prefer concise Chinese replies.`;
      const updatedL0 = {
        ...originalL0,
        text: updatedText,
        bytes: Buffer.byteLength(updatedText, "utf8"),
        sha256: createHash("sha256").update(updatedText, "utf8").digest("hex"),
      };
      Object.defineProperty(localMemory, "l0", {
        value: updatedL0,
        configurable: true,
      });

      // Still cached until explicit refreshL0Snapshot()
      expect(router.getL0Metadata().sha256).toBe(originalL0.sha256);
      expect(router.buildSystemPromptPrefix()).not.toContain("Prefer concise Chinese replies.");

      router.refreshL0Snapshot();

      expect(router.getL0Metadata().sha256).toBe(updatedL0.sha256);
      expect(router.buildSystemPromptPrefix()).toContain("Prefer concise Chinese replies.");
      expect(router.buildSystemPrompt()).toContain("Prefer concise Chinese replies.");
      expect(backend.getPinnedSnapshot()?.l0.sha256).toBe(updatedL0.sha256);

      const pinned = backend.buildPinnedSystemPrompt(
        "You are an expert coding assistant operating inside pi.\nCurrent date: 2099-01-01",
      );
      expect(pinned?.text).toContain("Prefer concise Chinese replies.");
      expect(pinned?.text).not.toContain("Current date:");
      expect(pinned?.text).not.toContain("expert coding assistant");

      await router.dispose();
    } finally {
      localMemory.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
