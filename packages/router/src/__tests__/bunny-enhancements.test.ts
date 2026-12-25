import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@pa/memory";
import type { WorkerTaskSpec } from "@pa/protocol";
import type { TaskRecord, TaskSupervisor } from "@pa/supervisor";
import type { LocalMlxProvider } from "@pa/workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CascadeRouter } from "../cascade-router.js";
import { DEFAULT_ROUTER_RUNTIME_SKELETON, ThinRouter } from "../router.js";

describe("Bunny-inspired Router enhancements: modes, Project Items, PTC items, reviewing", () => {
  let tmpDir: string;
  let memory: MemoryStore;

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    tmpDir = mkdtempSync(join(tmpdir(), "pa-bunny-router-"));
    memory = new MemoryStore({
      dbPath: join(tmpDir, "memory.db"),
      l0Dir: join(tmpDir, "l0"),
    });
  });

  afterEach(() => {
    memory.close();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("supports fast/balanced/ultimate CascadeRouter presets while preserving fail-closed privacy", async () => {
    const deadLocal = {
      model: "qwen3-4b",
      probeHealth: async () => ({ ok: false }),
    } as unknown as LocalMlxProvider;

    const router = new CascadeRouter({
      localProvider: deadLocal,
      fastCloudModel: "gemini-flash",
      frontierCloudModel: "gemini-pro",
      mode: "fast",
    });

    const mediumPrompt = "a".repeat(320); // score = 0.26
    expect((await router.decide({ userMessage: mediumPrompt })).tier).toBe("cloud_fast");

    router.setMode("ultimate");
    expect(router.getMode()).toBe("ultimate");
    expect((await router.decide({ userMessage: mediumPrompt })).tier).toBe("cloud_frontier");

    // Privacy taint MUST still fail closed even in ultimate mode
    const tainted = await router.decide({
      userMessage: mediumPrompt,
      mode: "ultimate",
      retrievedTiers: ["local_only_sensitive"],
    });
    expect(tainted.tier).toBe("blocked_local_unavailable");
    expect(tainted.blocked).toBe(true);
  });

  it("injects Project Item context.md into worker instructions without mutating goal, exposes PTC items, and reviews receipts", async () => {
    memory.items.upsertItem({
      slug: "proj-alpha",
      title: "Project Alpha",
      goal: "Ship search pipeline",
      contextMd: "Constraint: keep zero native deps.",
    });

    const dispatched: WorkerTaskSpec[] = [];
    const lifecycle: string[] = [];
    const supervisor = {
      async dispatch(spec: WorkerTaskSpec): Promise<TaskRecord> {
        dispatched.push(spec);
        return {
          taskId: spec.taskId,
          workerKind: spec.workerKind,
          status: "running",
          goal: spec.goal,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as TaskRecord;
      },
      markTaskReviewing(taskId: string) {
        lifecycle.push(`reviewing:${taskId}`);
        return true;
      },
      finishTaskReview(taskId: string, outcome: string) {
        lifecycle.push(`finish:${taskId}:${outcome}`);
        return true;
      },
    } as unknown as TaskSupervisor;

    const router = new ThinRouter({
      memory,
      supervisor,
      enablePtc: true,
    });

    // Hard invariants preserved
    const tools = router.createRouterTools();
    expect(tools.length).toBeLessThanOrEqual(13);
    const schemaBytes = Buffer.byteLength(
      JSON.stringify(tools.map((t) => ({ name: t.name, parameters: t.parameters }))),
      "utf8",
    );
    expect(schemaBytes).toBeLessThanOrEqual(9_500);
    expect(Buffer.byteLength(DEFAULT_ROUTER_RUNTIME_SKELETON, "utf8")).toBeLessThanOrEqual(1_500);

    // 1. Dispatch with itemSlug injects context.md into instructions without mutating goal
    await router.dispatchTask({
      taskId: "t-alpha-1",
      workerKind: "headless",
      goal: "Verify trigram search",
      instructions: "Run unit tests",
      itemSlug: "proj-alpha",
    });
    expect(dispatched[0]?.goal).toBe("Verify trigram search");
    expect(dispatched[0]?.instructions).toContain("[Project Item: proj-alpha]");
    expect(dispatched[0]?.instructions).toContain("keep zero native deps");

    // 2. PTC items namespace works with zero top-level tool growth
    const runCodeTool = tools.find((t) => t.name === "run_code");
    const ptcOut = await runCodeTool?.execute(
      "tc-items",
      {
        code: `
          const dts = await tools.discover("items");
          const items = tools.use("items");
          const list = await items.list();
          const detail = await items.get("proj-alpha");
          return { hasDts: dts.includes("declare namespace items"), list, detail };
        `,
      },
      new AbortController().signal,
      () => {},
      {} as never,
    );
    const raw = JSON.stringify(ptcOut);
    expect(raw).toContain("proj-alpha");
    expect(raw).toContain("keep zero native deps");

    // 3. reviewWorkerReceipt transitions reviewing -> completed, archives delivery, and appends context.md
    const review = router.reviewWorkerReceipt(
      "t-alpha-1",
      "Verify trigram search",
      {
        taskId: "t-alpha-1",
        workerKind: "headless",
        status: "completed",
        summary: "All trigram tests passed cleanly.",
        artifacts: [
          {
            kind: "file",
            location: "packages/memory/src/l3-vault.ts",
            description: "Vault trigram implementation",
          },
        ],
        verification: { passed: true, evidence: "vitest 5/5 passed" },
        fileTrails: [],
        nextActions: [],
      },
      "proj-alpha",
    );
    expect(review.accepted).toBe(true);
    expect(review.deliveredCount).toBe(1);
    expect(lifecycle).toEqual(["reviewing:t-alpha-1", "finish:t-alpha-1:completed"]);

    const updatedItem = memory.items.getItem("proj-alpha");
    expect(updatedItem?.deliveries).toHaveLength(1);
    expect(updatedItem?.contextMd).toContain("All trigram tests passed cleanly.");
  });
});
