import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@pa/memory";
import type { WorkerDoneReceipt, WorkerTaskSpec } from "@pa/protocol";
import type { TaskRecord, TaskSupervisor } from "@pa/supervisor";
import type { LocalMlxProvider } from "@pa/workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CascadeRouter } from "../cascade-router.js";
import { DEFAULT_ROUTER_RUNTIME_SKELETON, type RouterModelBackend, ThinRouter } from "../router.js";

function createStubBackend(replyText = "cloud-reply"): {
  backend: RouterModelBackend;
  runTurn: ReturnType<typeof vi.fn>;
} {
  const runTurn = vi.fn(async () => ({
    text: replyText,
    provider: "cloud-test",
  }));
  return { backend: { runTurn }, runTurn };
}

describe("Phase 2 router wiring: review gate & live CascadeRouter", () => {
  let tmpDir: string;
  let memory: MemoryStore;

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    tmpDir = mkdtempSync(join(tmpdir(), "pa-phase2-router-"));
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

  it("verifyReceiptWithRework runs reviewWorkerReceipt, archives artifacts, and appends context.md on approval", async () => {
    memory.items.upsertItem({
      slug: "proj-delivery",
      title: "Delivery Project",
      goal: "Ship verified artifacts",
      contextMd: "Initial notes.",
    });

    const lifecycle: string[] = [];
    const supervisor = {
      getTask(taskId: string): TaskRecord | undefined {
        return {
          taskId,
          workerKind: "headless",
          status: "completed",
          goal: "Implement feature",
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

    const router = new ThinRouter({ memory, supervisor });
    const receipt: WorkerDoneReceipt = {
      taskId: "t-review-ok",
      workerKind: "headless",
      status: "completed",
      summary: "Implemented and verified search cache.",
      artifacts: [
        {
          kind: "file",
          location: "packages/router/src/router.ts",
          description: "Router review gate wiring",
        },
      ],
      verification: { passed: true, evidence: "vitest passed" },
      fileTrails: [],
      nextActions: [],
    };

    const result = await router.verifyReceiptWithRework(receipt, {
      originalSpec: {
        taskId: "t-review-ok",
        workerKind: "headless",
        goal: "Implement feature",
        instructions: "Run tests",
        itemSlug: "proj-delivery",
      },
    });

    expect(result.needsRework).toBe(false);
    expect(result.review).toMatchObject({
      accepted: true,
      status: "completed",
      deliveredCount: 1,
    });
    expect(lifecycle).toEqual(["reviewing:t-review-ok", "finish:t-review-ok:completed"]);

    const item = memory.items.getItem("proj-delivery");
    expect(item?.deliveries).toHaveLength(1);
    expect(item?.deliveries[0]?.location).toBe("packages/router/src/router.ts");
    expect(item?.contextMd).toContain("Implemented and verified search cache.");
  });

  it("verifyReceiptWithRework marks failed review and spawns bounded rework preserving itemSlug", async () => {
    const lifecycle: string[] = [];
    const dispatched: WorkerTaskSpec[] = [];
    const supervisor = {
      getTask(taskId: string): TaskRecord | undefined {
        return {
          taskId,
          workerKind: "pi",
          status: "completed",
          goal: "Ship feature Z",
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
    } as unknown as TaskSupervisor;

    const router = new ThinRouter({ memory, supervisor });
    const failingReceipt: WorkerDoneReceipt = {
      taskId: "t-review-fail",
      workerKind: "pi",
      status: "completed",
      summary: "Partial fix",
      artifacts: [],
      verification: { passed: false, evidence: "1 test failed" },
      fileTrails: [],
      nextActions: ["Fix test"],
    };

    const res = await router.verifyReceiptWithRework(failingReceipt, {
      maxAutoReworks: 2,
      originalSpec: {
        taskId: "t-review-fail",
        workerKind: "pi",
        goal: "Ship feature Z",
        instructions: "Implement and test",
        itemSlug: "proj-z",
      },
    });

    expect(lifecycle).toEqual(["reviewing:t-review-fail", "finish:t-review-fail:failed"]);
    expect(res.review).toMatchObject({
      accepted: false,
      status: "failed",
      deliveredCount: 0,
    });
    expect(res.needsRework).toBe(true);
    expect(res.reworkAttempt).toBe(1);
    expect(res.reworkMessageSent).toBe(true);
    expect(res.reworkTaskId).toBe("t-review-fail-rework-1");
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.itemSlug).toBe("proj-z");

    // Empty summary with verification.passed=true is also rejected coherently by review gate
    const emptySummaryRes = await router.verifyReceiptWithRework(
      {
        taskId: "t-review-empty",
        workerKind: "pi",
        status: "completed",
        summary: "   ",
        artifacts: [],
        verification: { passed: true, evidence: "all green" },
        fileTrails: [],
        nextActions: [],
      },
      {
        maxAutoReworks: 2,
        originalSpec: {
          taskId: "t-review-empty",
          workerKind: "pi",
          goal: "Ship empty summary case",
          instructions: "Return summary",
          itemSlug: "proj-empty",
        },
      },
    );
    expect(emptySummaryRes.review).toMatchObject({
      accepted: false,
      status: "failed",
    });
    expect(emptySummaryRes.needsRework).toBe(true);
    expect(dispatched[1]?.itemSlug).toBe("proj-empty");
  });

  it("syncs execution mode (fast vs ultimate) into CascadeRouter and records tier & mode in routing", async () => {
    const deadLocal = {
      model: "qwen3-4b",
      probeHealth: async () => ({ ok: false }),
      completeText: vi.fn(),
    } as unknown as LocalMlxProvider;

    const cascadeRouter = new CascadeRouter({
      localProvider: deadLocal,
      fastCloudModel: "gemini-flash",
      frontierCloudModel: "gemini-pro",
    });
    const { backend, runTurn } = createStubBackend("ok");
    const router = new ThinRouter({ memory, backend, cascadeRouter });

    const mediumPrompt = "a".repeat(320); // score = 0.26

    memory.items.setExecutionMode("fast");
    const fastRes = await router.handleMessage(mediumPrompt);
    expect(fastRes.cascadeDecision?.tier).toBe("cloud_fast");
    expect(cascadeRouter.getMode()).toBe("fast");

    memory.items.setExecutionMode("ultimate");
    const ultimateRes = await router.handleMessage(mediumPrompt);
    expect(ultimateRes.cascadeDecision?.tier).toBe("cloud_frontier");
    expect(cascadeRouter.getMode()).toBe("ultimate");

    expect(runTurn).toHaveBeenCalledTimes(2);
    const recent = memory.routing.listRecent(2);
    expect(recent[0]?.reason).toContain("cascade=cloud_frontier,mode=ultimate");
    expect(recent[1]?.reason).toContain("cascade=cloud_fast,mode=fast");
  });

  it("fails closed without invoking cloud LLM when taintedByLocalOnly and local model is unavailable", async () => {
    const deadLocal = {
      model: "qwen3-4b",
      probeHealth: async () => ({ ok: false }),
      completeText: vi.fn(),
    } as unknown as LocalMlxProvider;

    const cascadeRouter = new CascadeRouter({
      localProvider: deadLocal,
      fastCloudModel: "gemini-flash",
      frontierCloudModel: "gemini-pro",
    });
    const { backend, runTurn } = createStubBackend("should-never-run");
    const router = new ThinRouter({ memory, backend, cascadeRouter });

    const blockedRes = await router.handleMessage("帮我整理本地隐私笔记", {
      taintedByLocalOnly: true,
    });

    expect(runTurn).not.toHaveBeenCalled();
    expect(blockedRes.cascadeDecision?.tier).toBe("blocked_local_unavailable");
    expect(blockedRes.reply).toContain("本地");
    expect(blockedRes.reply).toContain("云端");
    const recent = memory.routing.listRecent(1);
    expect(recent[0]?.outcome).toBe("blocked");
    expect(recent[0]?.reason).toContain("cascade=blocked_local_unavailable");

    // Also fail closed when tainted + hasImages + local unavailable
    const blockedImgRes = await router.handleMessage("看这张图", {
      taintedByLocalOnly: true,
      images: [{ mimeType: "image/png", data: "abc" }],
    });
    expect(runTurn).not.toHaveBeenCalled();
    expect(blockedImgRes.cascadeDecision?.tier).toBe("blocked_local_unavailable");
  });

  it("routes tainted turns to healthy local MLX and fails closed if local execution throws", async () => {
    const completeText = vi.fn(async () => ({
      text: "local-mlx-reply",
      model: "qwen3-4b",
      latencyMs: 12,
      inputTokens: 10,
      outputTokens: 5,
    }));
    const healthyLocal = {
      model: "qwen3-4b",
      probeHealth: async () => ({ ok: true }),
      completeText,
    } as unknown as LocalMlxProvider;

    const cascadeRouter = new CascadeRouter({
      localProvider: healthyLocal,
      fastCloudModel: "gemini-flash",
      frontierCloudModel: "gemini-pro",
    });
    const { backend, runTurn } = createStubBackend("cloud-reply");
    const router = new ThinRouter({ memory, backend, cascadeRouter });

    const localRes = await router.handleMessage("仅本地处理这份记录", {
      taintedByLocalOnly: true,
    });
    expect(localRes.reply).toBe("local-mlx-reply");
    expect(localRes.cascadeDecision?.tier).toBe("local_mlx");
    expect(completeText).toHaveBeenCalledTimes(1);
    expect(runTurn).not.toHaveBeenCalled();

    // Non-tainted turn with images bypasses local_mlx and uses cloud backend
    const imageRes = await router.handleMessage("我的身份证照片帮我看看", {
      images: [{ mimeType: "image/png", data: "abc" }],
    });
    expect(imageRes.cascadeDecision?.tier).toBe("cloud_fast");
    expect(imageRes.cascadeDecision?.reasons).toContain("has_images");
    expect(runTurn).toHaveBeenCalledTimes(1);

    // If local execution throws on a tainted turn, MUST fail closed (no cloud call)
    completeText.mockRejectedValueOnce(new Error("mlx crashed"));
    const crashedRes = await router.handleMessage("隐私内容", {
      taintedByLocalOnly: true,
    });
    expect(crashedRes.cascadeDecision?.tier).toBe("blocked_local_unavailable");
    expect(crashedRes.reply).toContain("本地");
    expect(runTurn).toHaveBeenCalledTimes(1);
  });

  it("preserves Router tool count (<=13), schema bytes (<=9500B), and Zone C budget (<=1500B)", () => {
    const router = new ThinRouter({ memory });
    const tools = router.createRouterTools();
    expect(tools.length).toBeLessThanOrEqual(13);
    const schemaBytes = Buffer.byteLength(
      JSON.stringify(tools.map((t) => ({ name: t.name, parameters: t.parameters }))),
      "utf8",
    );
    expect(schemaBytes).toBeLessThanOrEqual(9_500);
    expect(Buffer.byteLength(DEFAULT_ROUTER_RUNTIME_SKELETON, "utf8")).toBeLessThanOrEqual(1_500);
  });
});
