import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "@pa/memory";
import type { WorkerTaskSpec } from "@pa/protocol";
import type { TaskRecord, TaskSupervisor } from "@pa/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_ROUTER_RUNTIME_SKELETON, type ReminderController, ThinRouter } from "../router.js";

function createTestMemory(): { memory: MemoryStore; tmpDir: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-router-stage4-"));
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

describe("Stage 4 Wave 2: PTC skills namespace & recipe OR fallback", () => {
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

  it("lists only active crystallized skills via tools.use('skills').list()", async () => {
    memory.skills.proposeSkill({
      slug: "sum-numbers",
      description: "Sum numeric array",
      inputSchemaJson: '{"nums":"number[]"}',
      jsCode: "return input.nums.reduce((a, b) => a + b, 0);",
    });
    memory.skills.approveSkill("sum-numbers");

    memory.skills.proposeSkill({
      slug: "pending-skill",
      description: "Awaiting approval",
      jsCode: "return 'nope';",
    });

    memory.skills.proposeSkill({
      slug: "disabled-skill",
      description: "Disabled skill",
      jsCode: "return 'disabled';",
    });
    memory.skills.approveSkill("disabled-skill");
    memory.skills.disableSkill("disabled-skill");

    const router = new ThinRouter({ memory, enablePtc: true });
    try {
      const runCodeTool = router.createRouterTools().find((t) => t.name === "run_code");
      expect(runCodeTool).toBeDefined();

      const res = parseToolJson(
        await runCodeTool?.execute(
          "ptc-skills-list",
          {
            code: `
              const dts = await tools.discover("skills");
              const skills = tools.use("skills");
              const list = await skills.list();
              return { dts, list };
            `,
          },
          undefined,
          undefined,
          undefined as never,
        ),
      );

      expect(res.ok).toBe(true);
      const value = res.value as { dts: string; list: Array<Record<string, unknown>> };
      expect(value.dts).toContain("declare namespace skills");
      expect(value.list).toEqual([
        {
          slug: "sum-numbers",
          description: "Sum numeric array",
          inputSchemaJson: '{"nums":"number[]"}',
          usageCount: 0,
        },
      ]);
    } finally {
      await router.dispose();
    }
  });

  it("runs an active skill in isolated QuickJS, returns output, and increments usageCount", async () => {
    memory.skills.proposeSkill({
      slug: "summarize-items",
      description: "Normalize items and verify zero host bindings",
      inputSchemaJson: '{"items":"string[]"}',
      jsCode: `
        const hasHostBindings = Object.keys(tools).length > 0;
        const total = input.items.length;
        const upper = input.items.map((s) => s.toUpperCase());
        return { total, upper, hasHostBindings };
      `,
    });
    memory.skills.approveSkill("summarize-items");

    const router = new ThinRouter({ memory, enablePtc: true });
    try {
      const runCodeTool = router.createRouterTools().find((t) => t.name === "run_code");
      expect(runCodeTool).toBeDefined();

      const res = parseToolJson(
        await runCodeTool?.execute(
          "ptc-skills-run",
          {
            code: `
              const skills = tools.use("skills");
              const first = await skills.run("summarize-items", { items: ["alpha", "line\u2028sep"] });
              const listAfter = await skills.list();
              return { first, listAfter };
            `,
          },
          undefined,
          undefined,
          undefined as never,
        ),
      );

      expect(res.ok).toBe(true);
      const value = res.value as {
        first: { ok: boolean; slug: string; output: unknown; error?: string };
        listAfter: Array<{ slug: string; usageCount: number }>;
      };
      expect(value.first).toEqual({
        ok: true,
        slug: "summarize-items",
        output: {
          total: 2,
          upper: ["ALPHA", "LINE\u2028SEP"],
          hasHostBindings: false,
        },
      });
      expect(value.listAfter[0]?.usageCount).toBe(1);
      expect(memory.skills.getSkill("summarize-items")?.usageCount).toBe(1);
    } finally {
      await router.dispose();
    }
  });

  it("rejects pending, disabled, and missing skills with skill_not_active and does not count failed runs", async () => {
    memory.skills.proposeSkill({
      slug: "pending-only",
      description: "Pending skill",
      jsCode: "return 1;",
    });
    memory.skills.proposeSkill({
      slug: "disabled-only",
      description: "Disabled skill",
      jsCode: "return 2;",
    });
    memory.skills.approveSkill("disabled-only");
    memory.skills.disableSkill("disabled-only");

    memory.skills.proposeSkill({
      slug: "broken-skill",
      description: "Throws inside QuickJS",
      jsCode: 'throw new Error("boom");',
    });
    memory.skills.approveSkill("broken-skill");

    const router = new ThinRouter({ memory, enablePtc: true });
    try {
      const runCodeTool = router.createRouterTools().find((t) => t.name === "run_code");
      expect(runCodeTool).toBeDefined();

      const res = parseToolJson(
        await runCodeTool?.execute(
          "ptc-skills-reject",
          {
            code: `
              const skills = tools.use("skills");
              const pending = await skills.run("pending-only", {});
              const disabled = await skills.run("disabled-only", {});
              const missing = await skills.run("does-not-exist", {});
              const broken = await skills.run("broken-skill", {});
              return { pending, disabled, missing, broken };
            `,
          },
          undefined,
          undefined,
          undefined as never,
        ),
      );

      expect(res.ok).toBe(true);
      const value = res.value as {
        pending: { error: string; slug: string };
        disabled: { error: string; slug: string };
        missing: { error: string; slug: string };
        broken: { ok: boolean; slug: string; error?: string };
      };
      expect(value.pending).toEqual({ error: "skill_not_active", slug: "pending-only" });
      expect(value.disabled).toEqual({ error: "skill_not_active", slug: "disabled-only" });
      expect(value.missing).toEqual({ error: "skill_not_active", slug: "does-not-exist" });
      expect(value.broken.ok).toBe(false);
      expect(value.broken.slug).toBe("broken-skill");
      expect(value.broken.error).toContain("boom");
      expect(memory.skills.getSkill("broken-skill")?.usageCount).toBe(0);
    } finally {
      await router.dispose();
    }
  });

  it("matches verified recipes for verbose spec.goal via AND -> OR fallback in dispatchTask", async () => {
    memory.recipes.upsertRecipe({
      slug: "sqlite-wal-fix",
      triggerSignature: "sqlite busy lock wal migration",
      workerKinds: ["pi"],
      preconditions: ["Repository uses better-sqlite3"],
      steps: ["Enable WAL mode", "Set busy_timeout=5000"],
      pitfalls: ["Avoid holding write locks across awaits"],
      status: "verified",
      successCount: 3,
    });

    const { supervisor, dispatched } = createStubSupervisor();
    const router = new ThinRouter({ memory, supervisor });
    try {
      const verboseGoal =
        "Investigate intermittent database errors in production and resolve sqlite busy lock issues across the memory layer today";
      await router.dispatchTask({
        taskId: "t-verbose-or",
        workerKind: "pi",
        goal: verboseGoal,
        instructions: "Inspect packages/memory and patch carefully.",
      });

      expect(dispatched).toHaveLength(1);
      const sent = dispatched[0] as WorkerTaskSpec;
      expect(sent.instructions).toContain("[Learned Recipe: sqlite-wal-fix]");
      expect(sent.instructions).toContain("Enable WAL mode");
      expect(sent.instructions).toContain("Inspect packages/memory and patch carefully.");
    } finally {
      await router.dispose();
    }
  });

  it("keeps Zone C <= 1500B and 13 top-level Router tools <= 9500B", async () => {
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
