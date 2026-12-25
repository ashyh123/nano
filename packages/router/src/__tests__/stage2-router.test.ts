import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "@pa/memory";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AttentionRouter,
  isWithinQuietHours,
  parseDailyNudgeCap,
  parseQuietHours,
  readMacOsFocusMode,
} from "../attention-router.js";
import { PtcNamespaceRegistry } from "../ptc-registry.js";
import { DEFAULT_PTC_SESSION_TTL_MS, PersistentPtcSessionManager } from "../ptc-sandbox.js";
import { DEFAULT_ROUTER_RUNTIME_SKELETON, type ReminderController, ThinRouter } from "../router.js";

function createTestMemory(): { memory: MemoryStore; tmpDir: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-router-stage2-"));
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

function parseToolJson(result: unknown): Record<string, unknown> {
  const text = (result as { content: Array<{ type: string; text: string }> }).content[0]?.text;
  return JSON.parse(text ?? "{}") as Record<string, unknown>;
}

describe("Stage 2 Wave 2: PTC 2.0 Persistent REPL & Namespace Registry", () => {
  it("preserves globalThis.$state across multiple calls, isolates sessions, survives errors, and evicts idle sessions", async () => {
    const manager = new PersistentPtcSessionManager({ idleTtlMs: 500 });
    try {
      const r1 = await manager.runInSession(
        "s1",
        'globalThis.$state = { count: 1, items: ["alpha"] }; return globalThis.$state;',
        {},
      );
      expect(r1.ok).toBe(true);
      expect(r1.value).toEqual({ count: 1, items: ["alpha"] });
      expect(manager.getSessionCount()).toBe(1);

      const r2 = await manager.runInSession(
        "s1",
        'globalThis.$state.count += 2; globalThis.$state.items.push("beta"); return globalThis.$state;',
        {},
      );
      expect(r2.ok).toBe(true);
      expect(r2.value).toEqual({ count: 3, items: ["alpha", "beta"] });

      // Execution error leaves persistent state intact
      const rErr = await manager.runInSession("s1", 'throw new Error("boom");', {});
      expect(rErr.ok).toBe(false);
      expect(rErr.error).toContain("boom");

      const r3 = await manager.runInSession(
        "s1",
        "return { count: globalThis.$state.count, len: globalThis.$state.items.length };",
        {},
      );
      expect(r3.ok).toBe(true);
      expect(r3.value).toEqual({ count: 3, len: 2 });

      // Separate session does not share state
      const s2 = await manager.runInSession("s2", "return typeof globalThis.$state;", {});
      expect(s2.ok).toBe(true);
      expect(s2.value).toBe("undefined");
      expect(manager.getSessionCount()).toBe(2);

      // TTL eviction removes idle sessions
      const evictedNone = manager.evictIdle(Date.now() + 50);
      expect(evictedNone).toBe(0);
      const evictedAll = manager.evictIdle(Date.now() + 1_000);
      expect(evictedAll).toBe(2);
      expect(manager.getSessionCount()).toBe(0);

      // Verify state is gone after eviction
      const rAfter = await manager.runInSession("s1", "return typeof globalThis.$state;", {});
      expect(rAfter.ok).toBe(true);
      expect(rAfter.value).toBe("undefined");

      // Explicit disposeSession & disposeAll
      expect(manager.disposeSession("s1")).toBe(true);
      expect(manager.disposeSession("s1")).toBe(false);
      await manager.runInSession("s3", "return 1;", {});
      await manager.runInSession("s4", "return 2;", {});
      expect(manager.getSessionCount()).toBe(2);
      manager.disposeAll();
      expect(manager.getSessionCount()).toBe(0);
      expect(DEFAULT_PTC_SESSION_TTL_MS).toBe(10 * 60 * 1000);
    } finally {
      manager.disposeAll();
    }
  });

  it("cleans up persistent session on hanging host promise timeout and enforces maxToolCalls", async () => {
    const manager = new PersistentPtcSessionManager({ timeoutMs: 120, maxToolCalls: 2 });
    try {
      const capRes = await manager.runInSession(
        "cap-s",
        "await tools.ping(); await tools.ping(); await tools.ping(); return 'no';",
        { ping: async () => "ok" },
      );
      expect(capRes.ok).toBe(false);
      expect(capRes.error).toContain("PTC tool call limit exceeded (max 2)");
      expect(capRes.toolCalls).toBe(2);

      let resolveLate: (() => void) | undefined;
      const timeoutRes = await manager.runInSession("hang-s", "return await tools.hang();", {
        hang: () =>
          new Promise<string>((resolve) => {
            resolveLate = () => resolve("late");
          }),
      });
      expect(timeoutRes.ok).toBe(false);
      expect(timeoutRes.error).toMatch(/timed out/i);
      expect(manager.getSessionCount()).toBe(1); // hang-s disposed, cap-s remains
      resolveLate?.();
    } finally {
      manager.disposeAll();
    }
  });

  it("supports PtcNamespaceRegistry discover() .d.ts filtering and use() binding", async () => {
    const registry = new PtcNamespaceRegistry();
    registry.registerNamespace({
      namespace: "graph",
      description: "Bi-temporal context graph",
      methods: [
        {
          name: "query",
          signature: "query(nameOrId: string): Promise<object | null>",
          description: "Query entity neighbors",
          handler: (name) => ({ name }),
        },
        {
          name: "history",
          signature: "history(nameOrId: string): Promise<object | null>",
          handler: (name) => ({ name, history: [] }),
        },
      ],
    });
    registry.registerNamespace({
      namespace: "tasks",
      description: "Supervisor tasks",
      methods: [
        {
          name: "list",
          signature: "list(): Promise<object[]>",
          handler: () => ["t1"],
        },
      ],
    });

    expect(registry.listNamespaces().map((n) => n.namespace)).toEqual(["graph", "tasks"]);

    const allDts = registry.discover();
    expect(allDts).toContain("declare namespace graph {");
    expect(allDts).toContain("function query(nameOrId: string): Promise<object | null>;");
    expect(allDts).toContain("declare namespace tasks {");

    const filteredDts = registry.discover("history");
    expect(filteredDts).toContain("declare namespace graph {");
    expect(filteredDts).toContain("function history(");
    expect(filteredDts).not.toContain("function query(");
    expect(filteredDts).not.toContain("declare namespace tasks {");

    const missingDts = registry.discover("nonexistent_xyz");
    expect(missingDts).toContain("No PTC namespaces matched");

    const graphApi = registry.use("graph");
    expect(await graphApi.query?.("nano")).toEqual({ name: "nano" });
    expect(() => registry.use("unknown_ns")).toThrow(/Unknown PTC namespace "unknown_ns"/);
  });

  it("wires discover(), use('graph'), graph_query, and persistent $state into ThinRouter run_code", async () => {
    const { memory, tmpDir } = createTestMemory();
    const reminders: ReminderController = {
      createReminder: () => {
        throw new Error("unused");
      },
      listReminders: () => [],
      cancelReminder: () => null,
    };
    const router = new ThinRouter({ memory, reminders, enablePtc: true });
    try {
      memory.graph.addFactEdge({
        srcName: "Nano",
        predicate: "uses",
        dstName: "QuickJS",
        factText: "Nano executes read-only scripts in QuickJS",
        validFrom: "2026-01-01T00:00:00.000Z",
        now: "2026-01-01T00:00:00.000Z",
      });
      memory.graph.addFactEdge({
        srcName: "Nano",
        predicate: "uses",
        dstName: "QuickJS 2.0",
        factText: "Nano 2.0 runs persistent QuickJS REPL sessions",
        validFrom: "2026-06-01T00:00:00.000Z",
        now: "2026-06-01T00:00:00.000Z",
      });

      const runCodeTool = router.createRouterTools().find((t) => t.name === "run_code");
      expect(runCodeTool).toBeDefined();

      // Call 1: discover + graph_query + tools.use("graph") + stash in globalThis.$state
      const first = parseToolJson(
        await runCodeTool?.execute(
          "ptc2-1",
          {
            code: `
              const dts = await tools.discover("graph");
              const flat = await tools.graph_query("Nano");
              const graph = tools.use("graph");
              const queried = await graph.query("Nano");
              const history = await graph.history("Nano");
              const ppr = await tools.use("graph").search("persistent QuickJS");
              globalThis.$state = {
                entity: queried.entity.name,
                historyCount: history.edges.length,
                pprHits: ppr.length,
              };
              return {
                hasGraphDts: dts.includes("declare namespace graph"),
                flatEntity: flat.entity.name,
                state: globalThis.$state,
                frozenNs: Object.isFrozen(graph),
              };
            `,
          },
          undefined,
          undefined,
          {} as never,
        ),
      );
      expect(first.ok).toBe(true);
      expect(first.value).toEqual({
        hasGraphDts: true,
        flatEntity: "Nano",
        state: {
          entity: "Nano",
          historyCount: 2,
          pprHits: 1,
        },
        frozenNs: true,
      });

      // Call 2: $state persists across run_code calls in the same router session
      const second = parseToolJson(
        await runCodeTool?.execute(
          "ptc2-2",
          {
            code: "return globalThis.$state;",
          },
          undefined,
          undefined,
          {} as never,
        ),
      );
      expect(second.ok).toBe(true);
      expect(second.value).toEqual({
        entity: "Nano",
        historyCount: 2,
        pprHits: 1,
      });

      // Unknown namespace throws a clean catchable error inside QuickJS
      const badNs = parseToolJson(
        await runCodeTool?.execute(
          "ptc2-bad",
          {
            code: `
              try {
                tools.use("nope");
                return { caught: false };
              } catch (err) {
                return { caught: true, message: String(err.message || err) };
              }
            `,
          },
          undefined,
          undefined,
          {} as never,
        ),
      );
      expect(badNs.ok).toBe(true);
      expect(badNs.value).toMatchObject({
        caught: true,
        message: expect.stringContaining('Unknown PTC namespace "nope"'),
      });

      // resetSession() clears persistent PTC session
      await router.resetSession();
      const afterReset = parseToolJson(
        await runCodeTool?.execute(
          "ptc2-3",
          { code: "return typeof globalThis.$state;" },
          undefined,
          undefined,
          {} as never,
        ),
      );
      expect(afterReset.ok).toBe(true);
      expect(afterReset.value).toBe("undefined");
    } finally {
      await router.dispose();
      memory.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Stage 2 Wave 2: AttentionRouter", () => {
  it("parses quiet hours and daily nudge caps safely", () => {
    const overnight = parseQuietHours("23:00-08:00");
    expect(overnight).not.toBeNull();
    expect(isWithinQuietHours(overnight, new Date(2026, 5, 1, 23, 30))).toBe(true);
    expect(isWithinQuietHours(overnight, new Date(2026, 5, 2, 7, 59))).toBe(true);
    expect(isWithinQuietHours(overnight, new Date(2026, 5, 2, 8, 0))).toBe(false);
    expect(isWithinQuietHours(overnight, new Date(2026, 5, 2, 14, 0))).toBe(false);

    const daytime = parseQuietHours("12:00-14:00");
    expect(isWithinQuietHours(daytime, new Date(2026, 5, 1, 13, 0))).toBe(true);
    expect(isWithinQuietHours(daytime, new Date(2026, 5, 1, 15, 0))).toBe(false);

    expect(parseQuietHours(undefined)).toBeNull();
    expect(parseQuietHours("off")).toBeNull();
    expect(parseQuietHours("25:00-08:00")).toBeNull();
    expect(parseQuietHours("not-a-window")).toBeNull();

    expect(parseDailyNudgeCap(undefined)).toBe(6);
    expect(parseDailyNudgeCap("10")).toBe(10);
    expect(parseDailyNudgeCap("0")).toBe(0);
    expect(parseDailyNudgeCap("-3")).toBe(6);
    expect(parseDailyNudgeCap("abc")).toBe(6);
  });

  it("reads macOS Focus Mode assertions safely without throwing", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-focus-"));
    try {
      const missingPath = path.join(tmpDir, "missing.json");
      expect(readMacOsFocusMode(missingPath)).toBe(false);

      const badJsonPath = path.join(tmpDir, "bad.json");
      fs.writeFileSync(badJsonPath, "{broken json");
      expect(readMacOsFocusMode(badJsonPath)).toBe(false);

      const inactivePath = path.join(tmpDir, "inactive.json");
      fs.writeFileSync(inactivePath, JSON.stringify({ data: [{ storeAssertionRecords: [] }] }));
      expect(readMacOsFocusMode(inactivePath)).toBe(false);

      const activePath = path.join(tmpDir, "active.json");
      fs.writeFileSync(
        activePath,
        JSON.stringify({
          data: [
            {
              storeAssertionRecords: [
                { assertionDetails: { assertionDetailsModeIdentifier: "focus" } },
              ],
            },
          ],
        }),
      );
      expect(readMacOsFocusMode(activePath)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("routes immediate, digest, silent, Focus Mode, quiet hours, daily cap, sourceWeight, and urgentBypass", () => {
    let current = new Date(2026, 5, 1, 14, 0);
    let focusActive = false;
    const weights: Record<string, number> = {
      noisy: 0.4,
      vip: 1.6,
    };

    const attn = new AttentionRouter({
      quietHours: "23:00-08:00",
      dailyNudgeCap: 2,
      getSourceWeight: (source) => weights[source] ?? 1.0,
      focusReader: () => focusActive,
      now: () => current,
    });

    // Normal routing
    expect(attn.route({ source: "sys", title: "Low", body: "fyi", urgency: "low" })).toMatchObject({
      decision: "silent",
      score: 2,
      interruptibility: 1,
    });

    expect(
      attn.route({ source: "sys", title: "Mid", body: "update", urgency: "normal" }),
    ).toMatchObject({ decision: "digest", score: 5, interruptibility: 1 });

    expect(
      attn.route({ source: "sys", title: "High", body: "act", urgency: "high" }),
    ).toMatchObject({
      decision: "immediate",
      score: 7.5,
      interruptibility: 1,
      dailyImmediateCount: 1,
    });

    // Source weight scales effectiveUrgency (5 * 1.6 = 8 -> immediate)
    expect(
      attn.route({ source: "vip", title: "VIP", body: "ping", urgency: "normal" }),
    ).toMatchObject({
      decision: "immediate",
      effectiveUrgency: 8,
      score: 8,
      dailyImmediateCount: 2,
    });

    // Daily nudge cap reached -> interruptibility drops to 0.5 (7.5 * 0.5 = 3.75 -> digest)
    expect(
      attn.route({ source: "sys", title: "High2", body: "capped", urgency: "high" }),
    ).toMatchObject({
      decision: "digest",
      interruptibility: 0.5,
      score: 3.75,
      reason: "throttled_daily_cap",
      dailyImmediateCount: 2,
    });

    // Noisy source weight + cap (5 * 0.4 * 0.5 = 1 -> silent)
    expect(
      attn.route({ source: "noisy", title: "Noise", body: "meh", urgency: "normal" }),
    ).toMatchObject({
      decision: "silent",
      effectiveUrgency: 2,
      score: 1,
    });

    // urgentBypass always delivers immediately
    expect(
      attn.route({
        source: "security",
        title: "Alert",
        body: "now",
        urgency: "critical",
        urgentBypass: true,
      }),
    ).toMatchObject({
      decision: "immediate",
      reason: "urgent_bypass",
      dailyImmediateCount: 3,
    });

    // Next local day resets count
    current = new Date(2026, 5, 2, 10, 0);
    expect(attn.getDailyImmediateCount()).toBe(0);

    // Focus Mode throttles interruptibility to 0.2 (10 * 0.2 = 2 -> silent)
    focusActive = true;
    expect(
      attn.route({ source: "sys", title: "Crit", body: "focus", urgency: "critical" }),
    ).toMatchObject({
      decision: "silent",
      inFocusMode: true,
      interruptibility: 0.2,
      score: 2,
      reason: "throttled_focus_mode",
    });

    // Quiet hours (overnight 23:30) also throttle interruptibility to 0.2
    focusActive = false;
    current = new Date(2026, 5, 2, 23, 30);
    expect(
      attn.route({ source: "sys", title: "Night", body: "sleep", urgency: "critical" }),
    ).toMatchObject({
      decision: "silent",
      inQuietHours: true,
      interruptibility: 0.2,
      score: 2,
      reason: "throttled_quiet_hours",
    });

    attn.resetDailyCount();
    expect(attn.getDailyImmediateCount()).toBe(0);
  });
});

describe("Stage 2 Wave 2: Implicit Correction Hook & Prompt/Schema Budgets", () => {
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

  it("records candidate eval_cases on implicit correction user turns only", async () => {
    const router = new ThinRouter({
      memory,
      backend: {
        async runTurn() {
          return { text: "noted" };
        },
      },
    });
    try {
      await router.handleMessage("What is the weather today?");
      expect(memory.evals.getCounts().total).toBe(0);

      await router.handleMessage("不对，你记错了，应该是东京不是大阪");
      const cases = memory.evals.listCases({ status: "candidate" });
      expect(cases).toHaveLength(1);
      expect(cases[0]).toMatchObject({
        category: "triage",
        status: "candidate",
        signalType: "implicit_reask",
        input: "不对，你记错了，应该是东京不是大阪",
      });
      expect(cases[0]?.antiPattern).toBeTruthy();

      // Worker callbacks must NOT trigger implicit correction logging
      await router.handleWorkerCompletion([
        {
          taskId: "t-cb-eval",
          workerKind: "headless",
          outcome: "failed",
          summary: "不对，command failed",
        },
      ]);
      expect(memory.evals.getCounts().total).toBe(1);
    } finally {
      await router.dispose();
    }
  });

  it("keeps Zone C skeleton <= 1500B and 13 top-level router tools <= 9500B", async () => {
    const skeletonBytes = Buffer.byteLength(DEFAULT_ROUTER_RUNTIME_SKELETON, "utf8");
    expect(skeletonBytes).toBeLessThanOrEqual(1_500);

    const reminders: ReminderController = {
      createReminder: () => {
        throw new Error("unused");
      },
      listReminders: () => [],
      cancelReminder: () => null,
    };
    const router = new ThinRouter({ memory, reminders, enablePtc: true });
    try {
      const tools = router.createRouterTools();
      expect(tools).toHaveLength(13);
      const schemaBytes = tools.reduce(
        (sum, t) =>
          sum +
          Buffer.byteLength(
            JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }),
            "utf8",
          ),
        0,
      );
      expect(schemaBytes).toBeLessThanOrEqual(9_500);
    } finally {
      await router.dispose();
    }
  });
});
