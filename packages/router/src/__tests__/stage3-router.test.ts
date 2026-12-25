import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "@pa/memory";
import type { WorkerTaskSpec } from "@pa/protocol";
import type { TaskRecord, TaskSupervisor } from "@pa/supervisor";
import { LocalMlxProvider } from "@pa/workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttentionRouter } from "../attention-router.js";
import {
  CascadeRouter,
  DEFAULT_CASCADE_ESCALATE_THRESHOLD,
  scoreTurnDifficulty,
} from "../cascade-router.js";
import { DEFAULT_ROUTER_RUNTIME_SKELETON, type ReminderController, ThinRouter } from "../router.js";

function createTestMemory(): { memory: MemoryStore; tmpDir: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-router-stage3-"));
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

function createMockLocalProvider(options: {
  ok: boolean;
  model?: string;
  throws?: boolean;
}): LocalMlxProvider {
  const provider = new LocalMlxProvider({
    baseUrl: "http://127.0.0.1:8080",
    model: options.model ?? "qwen3-4b-local",
    healthCacheTtlMs: 0,
    fetchImpl: async () => {
      if (options.throws) {
        throw new Error("socket hang up");
      }
      if (!options.ok) {
        return new Response("down", { status: 503 });
      }
      return new Response(JSON.stringify({ data: [{ id: options.model ?? "qwen3-4b-local" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  return provider;
}

function createStubSupervisor(): {
  supervisor: TaskSupervisor;
  dispatched: WorkerTaskSpec[];
} {
  const dispatched: WorkerTaskSpec[] = [];
  const supervisor = {
    async dispatch(spec: WorkerTaskSpec): Promise<TaskRecord> {
      dispatched.push(spec);
      const now = new Date().toISOString();
      return {
        taskId: spec.taskId,
        workerKind: spec.workerKind,
        status: "running",
        goal: spec.goal,
        createdAt: now,
        updatedAt: now,
      } as TaskRecord;
    },
  } as unknown as TaskSupervisor;
  return { supervisor, dispatched };
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const text = (result as { content: Array<{ type: string; text: string }> }).content[0]?.text;
  return JSON.parse(text ?? "{}") as Record<string, unknown>;
}

describe("Stage 3 Wave 2: CascadeRouter", () => {
  it("exports expected default threshold and scores turn difficulty deterministically", () => {
    expect(DEFAULT_CASCADE_ESCALATE_THRESHOLD).toBe(0.68);

    const hb = scoreTurnDifficulty({ userMessage: "heartbeat check", isHeartbeat: true });
    expect(hb.score).toBe(0.05);
    expect(hb.hasPii).toBe(false);
    expect(hb.reasons).toContain("heartbeat");

    const pii = scoreTurnDifficulty({ userMessage: "帮我查下身份证尾号规则" });
    expect(pii.hasPii).toBe(true);
    expect(pii.score).toBeLessThan(DEFAULT_CASCADE_ESCALATE_THRESHOLD);
    expect(pii.reasons).toContain("pii_detected");

    const routine = scoreTurnDifficulty({ userMessage: "今天下午三点提醒我喝水" });
    expect(routine.hasPii).toBe(false);
    expect(routine.score).toBeLessThan(DEFAULT_CASCADE_ESCALATE_THRESHOLD);

    const complex = scoreTurnDifficulty({
      userMessage:
        "Please refactor the authentication architecture across multiple packages step by step, resolve the deadlock race condition, and write a SQL migration plan. " +
        "```ts\nexport class Auth {}\n```\n" +
        "a".repeat(320),
      previousToolCalls: 3,
    });
    expect(complex.score).toBeGreaterThanOrEqual(DEFAULT_CASCADE_ESCALATE_THRESHOLD);
    expect(complex.reasons).toEqual(
      expect.arrayContaining(["code_or_architecture", "multi_step_cues", "previous_tool_calls"]),
    );

    const rework = scoreTurnDifficulty({ userMessage: "Fix it again", isRework: true });
    expect(rework.reasons).toContain("rework");
  });

  it("routes heartbeat to local_mlx when healthy and falls back to cloud_fast when unhealthy", async () => {
    const healthyRouter = new CascadeRouter({
      localProvider: createMockLocalProvider({ ok: true, model: "qwen3-4b-mlx" }),
      fastCloudModel: "gemini-4-helium",
      frontierCloudModel: "gemini-4-carbon",
    });

    const healthyDecision = await healthyRouter.decide({
      userMessage: "heartbeat tick",
      isHeartbeat: true,
    });
    expect(healthyDecision).toMatchObject({
      tier: "local_mlx",
      modelId: "qwen3-4b-mlx",
      localAvailable: true,
    });
    expect(healthyDecision.reasons).toContain("heartbeat");

    const unhealthyRouter = new CascadeRouter({
      localProvider: createMockLocalProvider({ ok: false }),
      fastCloudModel: "gemini-4-helium",
      frontierCloudModel: "gemini-4-carbon",
    });
    const fallbackDecision = await unhealthyRouter.decide({
      userMessage: "heartbeat tick",
      isHeartbeat: true,
    });
    expect(fallbackDecision).toMatchObject({
      tier: "cloud_fast",
      modelId: "gemini-4-helium",
      localAvailable: false,
    });
    expect(fallbackDecision.reasons).toContain("local_unavailable_fallback");

    const noLocalRouter = new CascadeRouter({
      localProvider: null,
      fastCloudModel: "gemini-4-helium",
      frontierCloudModel: "gemini-4-carbon",
    });
    const noLocalDecision = await noLocalRouter.decide({
      userMessage: "heartbeat tick",
      isHeartbeat: true,
    });
    expect(noLocalDecision).toMatchObject({
      tier: "cloud_fast",
      modelId: "gemini-4-helium",
      localAvailable: false,
    });
    expect(noLocalDecision.reasons).toContain("local_unavailable_fallback");
  });

  it("routes short PII-sensitive turns to local_mlx when healthy and falls back if unavailable", async () => {
    const router = new CascadeRouter({
      localProvider: createMockLocalProvider({ ok: true, model: "mlx-local" }),
      fastCloudModel: "gemini-4-helium",
      frontierCloudModel: "gemini-4-carbon",
    });

    for (const msg of [
      "我的身份证号尾号是1234",
      "帮我整理银行卡账单",
      "不要泄露密码",
      "私钥文件路径在哪",
      "Handle this SSN securely",
      "Summarize this local only note",
      "仅本地总结这段内容",
    ]) {
      const decision = await router.decide({ userMessage: msg });
      expect(decision.tier).toBe("local_mlx");
      expect(decision.modelId).toBe("mlx-local");
      expect(decision.localAvailable).toBe(true);
      expect(decision.reasons).toContain("pii_detected");
    }

    const failingRouter = new CascadeRouter({
      localProvider: createMockLocalProvider({ ok: false, throws: true }),
      fastCloudModel: "gemini-4-helium",
      frontierCloudModel: "gemini-4-carbon",
    });
    const fallback = await failingRouter.decide({ userMessage: "仅本地处理我的密码备注" });
    expect(fallback.tier).toBe("cloud_fast");
    expect(fallback.localAvailable).toBe(false);
    expect(fallback.reasons).toContain("local_unavailable_fallback");
  });

  it("routes routine turns to cloud_fast and complex or rework turns to cloud_frontier", async () => {
    const router = new CascadeRouter({
      localProvider: createMockLocalProvider({ ok: true }),
      fastCloudModel: "gemini-4-helium",
      frontierCloudModel: "gemini-4-carbon",
    });

    const routine = await router.decide({ userMessage: "Summarize my unread messages" });
    expect(routine).toMatchObject({
      tier: "cloud_fast",
      modelId: "gemini-4-helium",
      localAvailable: true,
    });
    expect(routine.difficultyScore).toBeLessThan(DEFAULT_CASCADE_ESCALATE_THRESHOLD);

    const complex = await router.decide({
      userMessage:
        "Architect a multi-step migration pipeline across multiple packages to eliminate the SQLite deadlock race condition, then verify performance benchmarks.",
      previousToolCalls: 2,
    });
    expect(complex).toMatchObject({
      tier: "cloud_frontier",
      modelId: "gemini-4-carbon",
      localAvailable: true,
    });
    expect(complex.difficultyScore).toBeGreaterThanOrEqual(DEFAULT_CASCADE_ESCALATE_THRESHOLD);

    const rework = await router.decide({
      userMessage: "The last patch failed, try again",
      isRework: true,
    });
    expect(rework).toMatchObject({
      tier: "cloud_frontier",
      modelId: "gemini-4-carbon",
    });
    expect(rework.reasons).toContain("rework");
  });
});

describe("Stage 3 Wave 2: Procedural Recipe Auto-Injection & PTC recipes Namespace", () => {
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

  it("injects matching verified recipe <= 800B into instructions without mutating goal or caller spec", async () => {
    memory.recipes.upsertRecipe({
      slug: "sqlite-wal-fix",
      triggerSignature: "sqlite busy lock wal migration",
      workerKinds: ["pi"],
      steps: ["Enable WAL mode", "Set busy_timeout to 5000ms"],
      pitfalls: ["Do not hold read transactions across awaits"],
      status: "verified",
      successCount: 3,
    });
    memory.recipes.upsertRecipe({
      slug: "sqlite-candidate",
      triggerSignature: "sqlite busy lock wal migration",
      workerKinds: ["pi"],
      steps: ["Unverified candidate step"],
      status: "candidate",
    });
    memory.recipes.upsertRecipe({
      slug: "sqlite-deprecated",
      triggerSignature: "sqlite busy lock wal migration",
      workerKinds: ["pi"],
      steps: ["Deprecated step"],
      status: "deprecated",
    });

    const { supervisor, dispatched } = createStubSupervisor();
    const router = new ThinRouter({ memory, supervisor });
    try {
      const originalSpec: WorkerTaskSpec = {
        taskId: "t-recipe-1",
        workerKind: "pi",
        goal: "sqlite busy lock wal migration",
        instructions: "Inspect packages/memory and apply fix.",
      };
      await router.dispatchTask(originalSpec);

      expect(dispatched).toHaveLength(1);
      const sent = dispatched[0] as WorkerTaskSpec;
      expect(sent.goal).toBe(originalSpec.goal);
      expect(sent.instructions).toContain("[Learned Recipe: sqlite-wal-fix]");
      expect(sent.instructions).toContain("Enable WAL mode");
      expect(sent.instructions).toContain("Do not hold read transactions across awaits");
      expect(sent.instructions).toContain(originalSpec.instructions);
      expect(sent.instructions).not.toContain("Unverified candidate step");
      expect(sent.instructions).not.toContain("Deprecated step");

      // Original caller spec is untouched
      expect(originalSpec.instructions).toBe("Inspect packages/memory and apply fix.");

      // Extract injected block and verify byte budget <= 800B
      const suffix = `\n\n${originalSpec.instructions}`;
      const injectedBlock = sent.instructions.slice(0, -suffix.length);
      expect(Buffer.byteLength(injectedBlock, "utf8")).toBeLessThanOrEqual(800);

      // Mismatched workerKind should NOT receive the pi-only recipe
      await router.dispatchTask({
        taskId: "t-recipe-2",
        workerKind: "sedna",
        goal: "sqlite busy lock wal migration",
        instructions: "Open browser console.",
      });
      expect(dispatched[1]?.instructions).toBe("Open browser console.");
    } finally {
      await router.dispose();
    }
  });

  it("does not inject non-verified recipes and truncates oversized CJK recipes to <= 800B UTF-8", async () => {
    memory.recipes.upsertRecipe({
      slug: "only-candidate",
      triggerSignature: "docker build cache prune",
      workerKinds: ["headless"],
      steps: ["Run docker builder prune"],
      status: "candidate",
    });

    const longStep = "处理高并发锁竞争时先检查事务边界与重试策略并记录完整堆栈信息。".repeat(12);
    memory.recipes.upsertRecipe({
      slug: "huge-verified-cjk",
      triggerSignature: "massive cjk concurrency checklist",
      workerKinds: ["pi"],
      steps: [longStep, longStep],
      pitfalls: [longStep],
      status: "verified",
      successCount: 5,
    });

    const { supervisor, dispatched } = createStubSupervisor();
    const router = new ThinRouter({ memory, supervisor });
    try {
      await router.dispatchTask({
        taskId: "t-cand",
        workerKind: "headless",
        goal: "docker build cache prune",
        instructions: "docker system df",
      });
      expect(dispatched[0]?.instructions).toBe("docker system df");

      const tail = "Apply minimal diff.";
      await router.dispatchTask({
        taskId: "t-huge",
        workerKind: "pi",
        goal: "massive cjk concurrency checklist",
        instructions: tail,
      });
      const sent = dispatched[1] as WorkerTaskSpec;
      expect(sent.instructions.startsWith("[Learned Recipe: huge-verified-cjk]")).toBe(true);
      expect(sent.instructions.endsWith(`\n\n${tail}`)).toBe(true);
      const block = sent.instructions.slice(0, -(tail.length + 2));
      expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(800);
      expect(block.endsWith("...")).toBe(true);
    } finally {
      await router.dispose();
    }
  });

  it("fails open when memory.recipes.matchRecipes throws", async () => {
    const { supervisor, dispatched } = createStubSupervisor();
    const router = new ThinRouter({ memory, supervisor });
    const spy = vi.spyOn(memory.recipes, "matchRecipes").mockImplementation(() => {
      throw new Error("fts corruption");
    });
    try {
      await router.dispatchTask({
        taskId: "t-safe",
        workerKind: "pi",
        goal: "Continue safely",
        instructions: "Do the work.",
      });
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.instructions).toBe("Do the work.");
    } finally {
      spy.mockRestore();
      await router.dispose();
    }
  });

  it("exposes read-only recipes namespace via PTC tools.use('recipes')", async () => {
    memory.recipes.upsertRecipe({
      slug: "git-worktree-cleanup",
      triggerSignature: "stale git worktree cleanup branch",
      workerKinds: ["pi"],
      steps: ["Run git worktree prune"],
      status: "verified",
      successCount: 2,
    });
    memory.recipes.upsertRecipe({
      slug: "browser-2fa-handoff",
      triggerSignature: "browser login 2fa handoff",
      workerKinds: ["ego"],
      steps: ["Call task.handOff()"],
      status: "candidate",
    });

    const router = new ThinRouter({ memory, enablePtc: true });
    try {
      const runCodeTool = router.createRouterTools().find((t) => t.name === "run_code");
      expect(runCodeTool).toBeDefined();

      const res = parseToolJson(
        await runCodeTool?.execute(
          "ptc-recipes-1",
          {
            code: `
              const dts = await tools.discover("recipes");
              const recipes = tools.use("recipes");
              const all = await recipes.list();
              const verified = await recipes.list("verified");
              const matchedVerified = await recipes.match("git worktree", { workerKind: "pi" });
              const matchedAll = await recipes.match("2fa handoff", { status: "all", limit: 2 });
              return {
                hasDts: dts.includes("declare namespace recipes"),
                allCount: all.length,
                verifiedSlugs: verified.map((r) => r.slug),
                matchedVerifiedSlugs: matchedVerified.map((r) => r.slug),
                matchedAllSlugs: matchedAll.map((r) => r.slug),
                frozen: Object.isFrozen(recipes),
              };
            `,
          },
          undefined,
          undefined,
          {} as never,
        ),
      );
      expect(res.ok).toBe(true);
      expect(res.value).toEqual({
        hasDts: true,
        allCount: 2,
        verifiedSlugs: ["git-worktree-cleanup"],
        matchedVerifiedSlugs: ["git-worktree-cleanup"],
        matchedAllSlugs: ["browser-2fa-handoff"],
        frozen: true,
      });

      const badStatus = parseToolJson(
        await runCodeTool?.execute(
          "ptc-recipes-bad",
          {
            code: `
              try {
                await tools.use("recipes").list("bogus");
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
      expect(badStatus.ok).toBe(true);
      expect(badStatus.value).toMatchObject({
        caught: true,
        message: expect.stringContaining('Invalid recipe status "bogus"'),
      });
    } finally {
      await router.dispose();
    }
  });
});

describe("Stage 3 Wave 2: AttentionRouter Temporary Mute", () => {
  it("supports muteFor, getMuteUntil, isMuted, unmute, and urgentBypass override", () => {
    let now = new Date("2026-06-01T10:00:00.000Z");
    const attn = new AttentionRouter({
      quietHours: null,
      dailyNudgeCap: 10,
      focusReader: () => false,
      now: () => now,
    });

    expect(attn.getMuteUntil()).toBeNull();
    expect(attn.isMuted()).toBe(false);

    const muteUntil = attn.muteFor(60_000);
    expect(muteUntil).toBe("2026-06-01T10:01:00.000Z");
    expect(attn.getMuteUntil()).toBe(muteUntil);
    expect(attn.isMuted()).toBe(true);
    expect(attn.isMuted(new Date("2026-06-01T10:00:59.999Z"))).toBe(true);
    expect(attn.isMuted(new Date("2026-06-01T10:01:00.000Z"))).toBe(false);

    // High urgency is muted -> digest with computed score
    const mutedHigh = attn.route({
      source: "sys",
      title: "High",
      body: "important",
      urgency: "high",
    });
    expect(mutedHigh).toMatchObject({
      decision: "digest",
      reason: "muted",
      score: 7.5,
      dailyImmediateCount: 0,
    });

    // Low urgency is also muted -> digest with computed score
    const mutedLow = attn.route({
      source: "sys",
      title: "Low",
      body: "fyi",
      urgency: "low",
    });
    expect(mutedLow).toMatchObject({
      decision: "digest",
      reason: "muted",
      score: 2,
    });

    // urgentBypass overrides mute
    const bypassed = attn.route({
      source: "security",
      title: "Alert",
      body: "act now",
      urgency: "critical",
      urgentBypass: true,
    });
    expect(bypassed).toMatchObject({
      decision: "immediate",
      reason: "urgent_bypass",
      score: 10,
      dailyImmediateCount: 1,
    });

    // Advance past muteUntil -> unmuted naturally
    now = new Date("2026-06-01T10:01:00.000Z");
    expect(attn.isMuted()).toBe(false);
    expect(
      attn.route({ source: "sys", title: "High2", body: "after", urgency: "high" }),
    ).toMatchObject({
      decision: "immediate",
      reason: "score_immediate",
      dailyImmediateCount: 2,
    });

    // Explicit mute + unmute
    const explicitUntil = attn.muteFor(300_000, new Date("2026-06-01T12:00:00.000Z"));
    expect(explicitUntil).toBe("2026-06-01T12:05:00.000Z");
    expect(attn.getMuteUntil()).toBe(explicitUntil);
    expect(attn.isMuted(new Date("2026-06-01T12:02:00.000Z"))).toBe(true);
    attn.unmute();
    expect(attn.getMuteUntil()).toBeNull();
    expect(attn.isMuted(new Date("2026-06-01T12:02:00.000Z"))).toBe(false);

    // Non-positive duration clears mute
    attn.muteFor(60_000);
    expect(attn.isMuted()).toBe(true);
    attn.muteFor(0);
    expect(attn.isMuted()).toBe(false);
    expect(attn.getMuteUntil()).toBeNull();
  });
});

describe("Stage 3 Wave 2: Zone C & Tool Schema Budgets", () => {
  it("keeps Zone C <= 1500B and 13 top-level Router tools <= 9500B", async () => {
    const skeletonBytes = Buffer.byteLength(DEFAULT_ROUTER_RUNTIME_SKELETON, "utf8");
    expect(skeletonBytes).toBeLessThanOrEqual(1_500);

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
      memory.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
