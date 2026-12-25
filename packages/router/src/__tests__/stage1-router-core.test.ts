import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentSession } from "@mariozechner/pi-coding-agent";
import { MemoryStore } from "@pa/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CalmGuard,
  DEFAULT_MAX_TOOL_CALLS_PER_TURN,
  parseDailyBudgetUsd,
  parseMaxToolCallsPerTurn,
} from "../calm-guard.js";
import {
  LEDGER_DRILLDOWN_MAX_BYTES,
  LEDGER_SEARCH_SNIPPET_MAX_CHARS,
  PiRouterModelBackend,
  type RouterModelBackend,
  type RouterTurnContext,
  ThinRouter,
  WORKER_CALLBACK_TOOL_NAMES,
} from "../router.js";

function createTestMemory(): { memory: MemoryStore; tmpDir: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-router-stage1-"));
  const l0Dir = path.join(tmpDir, "l0");
  fs.mkdirSync(l0Dir, { recursive: true });
  fs.writeFileSync(path.join(l0Dir, "SOUL.md"), "# Soul\nCalm personal assistant.\n");
  fs.writeFileSync(path.join(l0Dir, "OWNER.md"), "# Owner\nPrefers concise answers.\n");
  fs.writeFileSync(path.join(l0Dir, "AGENTS.md"), "# Agents\nUse tools carefully.\n");
  const memory = new MemoryStore({
    dbPath: path.join(tmpDir, "memory.db"),
    l0Dir,
  });
  return { memory, tmpDir };
}

function parseToolText(result: unknown): unknown {
  const text = (result as { content: Array<{ type: string; text: string }> }).content[0]?.text;
  return JSON.parse(text ?? "null");
}

function getToolText(result: unknown): string {
  return (result as { content: Array<{ type: string; text: string }> }).content[0]?.text ?? "";
}

describe("Stage 1 Wave 2 Router Core", () => {
  let memory: MemoryStore;
  let tmpDir: string;

  beforeEach(() => {
    const setup = createTestMemory();
    memory = setup.memory;
    tmpDir = setup.tmpDir;
  });

  afterEach(() => {
    memory.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refuses disallowed tools inside execute() during worker callbacks and keeps Pi session tools frozen", async () => {
    let refusal: unknown;
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        if (ctx.userMessage.includes("Worker Completion Callback")) {
          const allTools = ctx.registeredTools ?? [];
          const dispatch = allTools.find((t) => t.name === "dispatch_worker");
          if (!dispatch) {
            throw new Error("Expected dispatch_worker in registeredTools");
          }
          refusal = parseToolText(
            await dispatch.execute(
              "cb-dispatch",
              { workerKind: "headless", goal: "nope", instructions: "echo hi" },
              undefined,
              undefined,
              {} as never,
            ),
          );
          return { text: "done" };
        }
        return { text: "ok" };
      },
    };

    const router = new ThinRouter({ memory, backend });
    await router.handleWorkerCompletion([
      {
        taskId: "task-freeze-1",
        workerKind: "headless",
        outcome: "completed",
        summary: "ok",
      },
    ]);

    expect(refusal).toEqual({
      error: "tool_disabled_during_worker_callback",
      allowedTools: [...WORKER_CALLBACK_TOOL_NAMES],
    });

    // Also verify PiRouterModelBackend never calls setActiveToolsByName
    const setActiveToolsByName = vi.fn();
    const fakeSession = {
      getActiveToolNames: () => ["memory_recall", "dispatch_worker"],
      setActiveToolsByName,
      prompt: async () => {},
      getLastAssistantText: () => "frozen-ok",
      dispose: () => {},
    } as unknown as AgentSession;
    const piBackend = new PiRouterModelBackend({ memory });
    (piBackend as unknown as { activeSession: AgentSession }).activeSession = fakeSession;
    await piBackend.runTurn({
      userMessage: "cb",
      systemPrompt: "sys",
      systemPromptPrefix: "pre",
      tools: [{ name: "memory_recall" } as RouterTurnContext["tools"][number]],
      memory,
    });
    expect(setActiveToolsByName).not.toHaveBeenCalled();
  });

  it("returns compact JSON tool outputs, omits duplicate provenance from memory_recall text, and bounds ledger search/drilldown", async () => {
    memory.l1.slots.setSlot("deploy_target", "prod-tokyo", "test");
    const longSummary = "S".repeat(320);
    const hugeTranscript = Array.from(
      { length: 200 },
      (_, i) => `{"role":"user","i":${i},"text":"${"payload-".repeat(8)}"}`,
    ).join("\n");
    memory.l3.appendSession({
      id: "sess-bounded-1",
      channel: "cli",
      summary: longSummary,
      transcriptJsonl: hugeTranscript,
    });

    const router = new ThinRouter({ memory });
    const tools = router.createRouterTools();

    const recallTool = tools.find((t) => t.name === "memory_recall");
    const recallRes = await recallTool?.execute(
      "mr-1",
      { query: "deploy_target" },
      undefined,
      undefined,
      {} as never,
    );
    const recallText = getToolText(recallRes);
    expect(recallText).not.toContain("\n");
    const recallParsed = JSON.parse(recallText) as Record<string, unknown>;
    expect(recallParsed.provenance).toBeUndefined();
    expect(recallParsed.slots).toBeDefined();
    const recallDetails = recallRes?.details as { provenance?: unknown[] };
    expect(Array.isArray(recallDetails.provenance)).toBe(true);
    expect((recallDetails.provenance ?? []).length).toBeGreaterThanOrEqual(1);

    const ledgerTool = tools.find((t) => t.name === "ledger");
    const searchRes = await ledgerTool?.execute(
      "ls-1",
      { action: "search", query: "*", limit: 5 },
      undefined,
      undefined,
      {} as never,
    );
    const searchText = getToolText(searchRes);
    expect(searchText).not.toContain("\n");
    const searchParsed = JSON.parse(searchText) as Array<Record<string, unknown>>;
    const row = searchParsed.find((r) => r.id === "sess-bounded-1");
    expect(row).toBeDefined();
    expect(row?.transcriptJsonl).toBeUndefined();
    expect(typeof row?.snippet).toBe("string");
    expect(String(row?.snippet ?? "").length).toBeLessThanOrEqual(LEDGER_SEARCH_SNIPPET_MAX_CHARS);

    const drillRes = await ledgerTool?.execute(
      "ld-1",
      { action: "drilldown", sessionId: "sess-bounded-1" },
      undefined,
      undefined,
      {} as never,
    );
    const drillText = getToolText(drillRes);
    expect(Buffer.byteLength(drillText, "utf8")).toBeLessThanOrEqual(LEDGER_DRILLDOWN_MAX_BYTES);
    const drillParsed = JSON.parse(drillText) as {
      id: string;
      truncated: boolean;
      transcriptJsonl: string;
      originalTranscriptBytes: number;
    };
    expect(drillParsed.id).toBe("sess-bounded-1");
    expect(drillParsed.truncated).toBe(true);
    expect(drillParsed.transcriptJsonl).toContain("[truncated to 4KB]");
    expect(drillParsed.originalTranscriptBytes).toBe(Buffer.byteLength(hugeTranscript, "utf8"));
  });

  it("injects [Prefetched Context] into modelUserMessage without altering Zone A/B/C bytes", async () => {
    const capturedUserMessages: string[] = [];
    const capturedSystemPrompts: string[] = [];
    const capturedPrefixes: string[] = [];
    const router = new ThinRouter({
      memory,
      backend: {
        async runTurn(ctx) {
          capturedUserMessages.push(ctx.userMessage);
          capturedSystemPrompts.push(ctx.systemPrompt);
          capturedPrefixes.push(ctx.systemPromptPrefix);
          return { text: "ok" };
        },
      },
    });

    // Add a narrative AFTER Zone B is pinned so it is NOT already in Zone B
    memory.l1.narratives.append(
      "Kubernetes cluster migration uses blue-green rollout",
      ["ops"],
      0.8,
    );

    const baselinePrompt = router.buildSystemPrompt();
    const baselinePrefix = router.buildSystemPromptPrefix();

    await router.handleMessage("Tell me about the Kubernetes migration");

    expect(capturedSystemPrompts[0]).toBe(baselinePrompt);
    expect(capturedPrefixes[0]).toBe(baselinePrefix);
    expect(capturedUserMessages[0]).toContain("[Prefetched Context]");
    expect(capturedUserMessages[0]).toContain("blue-green rollout");
  });

  it("evaluates CalmGuard daily budget thresholds and enforces maxToolCallsPerTurn", async () => {
    expect(parseDailyBudgetUsd({})).toBeUndefined();
    expect(parseDailyBudgetUsd({ PA_DAILY_BUDGET_USD: "0" })).toBeUndefined();
    expect(parseDailyBudgetUsd({ PA_DAILY_BUDGET_USD: "-5" })).toBeUndefined();
    expect(parseDailyBudgetUsd({ PA_DAILY_BUDGET_USD: "2.5" })).toBe(2.5);
    expect(parseMaxToolCallsPerTurn({})).toBe(DEFAULT_MAX_TOOL_CALLS_PER_TURN);
    expect(parseMaxToolCallsPerTurn({ PA_MAX_TOOL_CALLS_PER_TURN: "7" })).toBe(7);

    const disabledGuard = new CalmGuard({ dailyBudgetUsd: 0 });
    expect(disabledGuard.evaluateBudget(999)).toEqual({ status: "ok", ratio: 0 });

    const guard = new CalmGuard({ dailyBudgetUsd: 10, maxToolCallsPerTurn: 2 });
    expect(guard.evaluateBudget(7.9).status).toBe("ok");
    expect(guard.evaluateBudget(8.0)).toEqual({
      status: "soft_warn",
      ratio: 0.8,
      dailyBudgetUsd: 10,
    });
    expect(guard.evaluateBudget(10.0)).toEqual({
      status: "exceeded",
      ratio: 1,
      dailyBudgetUsd: 10,
    });
    expect(guard.checkToolCallLimit(2)).toEqual({ exceeded: false, limit: 2 });
    expect(guard.checkToolCallLimit(3)).toEqual({ exceeded: true, limit: 2 });

    const results: unknown[] = [];
    const router = new ThinRouter({
      memory,
      maxToolCallsPerTurn: 2,
      backend: {
        async runTurn(ctx) {
          const tool = ctx.tools.find((t) => t.name === "dream_status");
          if (!tool) {
            throw new Error("Expected dream_status");
          }
          for (let i = 0; i < 3; i += 1) {
            results.push(
              parseToolText(await tool.execute(`ds-${i}`, {}, undefined, undefined, {} as never)),
            );
          }
          return { text: "loop checked" };
        },
      },
    });

    await router.handleMessage("check loop limit");
    expect((results[0] as Record<string, unknown>).error).toBeUndefined();
    expect((results[1] as Record<string, unknown>).error).toBeUndefined();
    expect(results[2]).toEqual({
      error: "max_tool_calls_per_turn_exceeded",
      limit: 2,
    });
  });

  it("persists telemetry_spans with promptPrefixSha256, cost, heartbeat op, and budget_blocked status", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const router = new ThinRouter({
        memory,
        dailyBudgetUsd: 1,
        backend: {
          async runTurn() {
            return {
              text: "hi",
              provider: "google",
              telemetry: {
                durationMs: 123,
                model: "gemini-4-hydrogen",
                inputTokens: 1000,
                outputTokens: 200,
                cacheReadTokens: 500,
                cacheWriteTokens: 100,
                thinkingTokens: 50,
              },
            };
          },
        },
      });

      const expectedSha = createHash("sha256")
        .update(router.buildSystemPrompt(), "utf8")
        .digest("hex");

      const turn1 = await router.handleMessage("first turn");
      expect(turn1.cards[0]?.telemetry?.promptPrefixSha256).toBe(expectedSha);

      const summary1 = memory.telemetry.summarize();
      expect(summary1.spanCount).toBe(1);
      expect(summary1.inputTokens).toBe(1000);
      expect(summary1.outputTokens).toBe(200);
      expect(summary1.cacheReadTokens).toBe(500);
      expect(summary1.cacheWriteTokens).toBe(100);
      expect(summary1.thinkingTokens).toBe(50);
      expect(summary1.totalCostUsd).toBeGreaterThan(0);

      const rows1 = memory.db
        .prepare("SELECT operation, status, provider, prompt_prefix_sha256 FROM telemetry_spans")
        .all() as Array<{
        operation: string;
        status: string;
        provider: string;
        prompt_prefix_sha256: string;
      }>;
      expect(rows1[0]).toEqual({
        operation: "router_turn",
        status: "ok",
        provider: "google",
        prompt_prefix_sha256: expectedSha,
      });

      // Seed spend >= dailyBudgetUsd to trigger budget_blocked span
      memory.telemetry.recordSpan({
        spanId: "seed-spend-1",
        traceId: "seed-trace-1",
        operation: "worker_run",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        thinkingTokens: 0,
        costUsd: 1.5,
        latencyMs: 10,
        status: "ok",
        createdAt: new Date().toISOString(),
      });

      let budgetNoticePrompt = "";
      const hbRouter = new ThinRouter({
        memory,
        channel: "heartbeat",
        dailyBudgetUsd: 1,
        backend: {
          async runTurn(ctx) {
            budgetNoticePrompt = ctx.userMessage;
            return { text: "hb ok" };
          },
        },
      });
      await hbRouter.handleMessage("ping");
      expect(budgetNoticePrompt).toContain("[Budget Notice]");

      const hbRow = memory.db
        .prepare(
          "SELECT operation, status FROM telemetry_spans WHERE operation = 'heartbeat' ORDER BY created_at DESC LIMIT 1",
        )
        .get() as { operation: string; status: string };
      expect(hbRow).toEqual({
        operation: "heartbeat",
        status: "budget_blocked",
      });
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("scopes auto-compaction L2 recaps by stable router sessionKey", async () => {
    const fakeSession = {
      sessionManager: {
        getBranch: () => [],
      },
      compact: async () => ({ summary: "Compacted session context" }),
      dispose: () => {},
    } as unknown as AgentSession;

    const backend = new PiRouterModelBackend({
      memory,
      sessionKey: "router-stable-key-42",
    });
    (backend as unknown as { activeSession: AgentSession }).activeSession = fakeSession;

    const record = await backend.triggerCompaction();
    expect(record).not.toBeNull();
    expect(record?.sessionKey).toBe("router-stable-key-42");

    const zoneB = memory.renderZoneB(undefined, { sessionId: "router-stable-key-42" });
    expect(zoneB.text).toContain("Compacted session context");
    // Unrelated session key does not leak this recap when fallbackToGlobal is false
    const otherZoneB = memory.renderZoneB(undefined, { sessionId: "router-other-key" });
    expect(otherZoneB.text).not.toContain("Compacted session context");
  });
});
