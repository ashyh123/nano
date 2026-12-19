import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import { MemoryStore, SYSTEM_PROMPT_TOTAL_MAX_BYTES } from "@pa/memory";
import type { LayeredCard, SocketEvent, WorkerDoneReceipt } from "@pa/protocol";
import { SocketBusClient, TaskSupervisor } from "@pa/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractJsonFromLlmOutput } from "./dream-llm.js";
import {
  buildAutoCompactionRecap,
  hasConfiguredLlmKey,
  PiRouterModelBackend,
  type RouterModelBackend,
  registerDeepSeekV41Flash,
  resolveRouterModelConfig,
  serializeSessionEntries,
  ThinRouter,
} from "./router.js";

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

    socketPath = path.join("/tmp", `pa-rtr-${process.pid}-${Date.now().toString(36)}.sock`);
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
        const setSlotTool = ctx.tools.find((t) => t.name === "memory_set_slot");
        await setSlotTool!.execute(
          "call-1",
          { key: "active_topic", value: ctx.userMessage },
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
        await recallTool!.execute(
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
        await dispatchTool!.execute(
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

    const cards = router.socketEventToCards(exitEvent!);
    expect(cards.map((c) => c.kind)).toEqual(["task", "memory"]);
    expect(cards[0]?.status).toBe("verified");
    expect(cards[0]?.body).toContain("vitest passed (3/3)");
    expect(cards[1]?.provenance[0]?.layer).toBe("L3_LEDGER");

    expect(() => router.verifyReceipt({ taskId: "bad" })).toThrow();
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
    expect(beforeDream!.text).toContain("city: Beijing");
    expect(beforeDream!.report.totalBytes).toBeLessThanOrEqual(SYSTEM_PROMPT_TOTAL_MAX_BYTES);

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
    expect(duringSession!.text).toContain("city: Beijing");
    expect(duringSession!.text).not.toContain("city: Tokyo");
    expect(duringSession!.report.totalBytes).toBeLessThanOrEqual(SYSTEM_PROMPT_TOTAL_MAX_BYTES);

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
    expect(afterNew!.text).toContain("city: Tokyo");
    expect(afterNew!.text).not.toContain("city: Beijing");

    await router.dispose();
  });

  it("supports obelisk_search tool L3 fallback, topics in memory_recall, and onActivity hook", async () => {
    memory.l3.appendSession({
      id: "sess-obelisk-fallback",
      channel: "cli",
      transcriptJsonl: '{"role":"user","text":"obelisk fallback query target"}\n',
      summary: "Obelisk fallback session",
    });
    memory.l1.topics.upsertTopic({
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
        const recallRes = await recallTool!.execute(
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
        const obeliskRes = await obeliskTool!.execute(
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
      memory,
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
    expect(memoryCard!.provenance.some((p) => p.layer === "L1_TOPIC")).toBe(true);
    expect(memoryCard!.provenance.some((p) => p.layer === "L3_LEDGER")).toBe(true);
  });

  it("extracts JSON from raw or fenced LLM outputs", () => {
    const fenced = '```json\n{"upsertSlots":[],"deleteSlots":[]}\n```';
    expect(extractJsonFromLlmOutput(fenced)).toEqual({ upsertSlots: [], deleteSlots: [] });
    expect(extractJsonFromLlmOutput('{"upsertSlots":[]}')).toEqual({ upsertSlots: [] });
  });
});
