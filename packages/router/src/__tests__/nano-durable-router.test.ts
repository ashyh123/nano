import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@pa/memory";
import type { DurableTaskRecord, WorkerDoneReceipt, WorkerTaskSpec } from "@pa/protocol";
import { DurableTaskStore, type TaskRecord, type TaskSupervisor } from "@pa/supervisor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThinRouter } from "../router.js";

function makeReceipt(
  taskId: string,
  overrides: Partial<WorkerDoneReceipt> = {},
): WorkerDoneReceipt {
  return {
    taskId,
    workerKind: "headless",
    status: "completed",
    summary: `Summary for ${taskId}`,
    artifacts: [],
    verification: { passed: true, evidence: "all checks passed" },
    fileTrails: [],
    nextActions: [],
    ...overrides,
  };
}

function makeDurableRecord(
  taskId: string,
  overrides: Partial<DurableTaskRecord> = {},
): DurableTaskRecord {
  const now = new Date().toISOString();
  return {
    taskId,
    workerKind: "headless",
    goal: `Goal for ${taskId}`,
    status: "reviewing",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("NanoDurable router rework persistence & reviewing recovery", () => {
  let tmpDir: string;
  let memory: MemoryStore;
  let store: DurableTaskStore;

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    tmpDir = mkdtempSync(join(tmpdir(), "pa-nd-router-"));
    memory = new MemoryStore({
      dbPath: join(tmpDir, "memory.db"),
      l0Dir: join(tmpDir, "l0"),
    });
    store = new DurableTaskStore(join(tmpDir, "supervisor.db"));
  });

  afterEach(() => {
    store.close();
    memory.close();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("persists rework attempts across ThinRouter re-instantiation with DurableTaskStore", async () => {
    const now = new Date().toISOString();
    store.upsertTask({
      taskId: "t-persist",
      workerKind: "headless",
      goal: "Build feature",
      status: "failed",
      createdAt: now,
      updatedAt: now,
    });

    const dispatched: WorkerTaskSpec[] = [];
    const makeSupervisor = (durableStore: DurableTaskStore): TaskSupervisor =>
      ({
        durableStore,
        getTask(taskId: string): TaskRecord | undefined {
          const rec = durableStore.getTask(taskId);
          if (!rec) return undefined;
          return {
            taskId: rec.taskId,
            workerKind: rec.workerKind,
            status: rec.status,
            goal: rec.goal,
            createdAt: rec.createdAt,
            updatedAt: rec.updatedAt,
          } as TaskRecord;
        },
        async dispatch(spec: WorkerTaskSpec): Promise<TaskRecord> {
          dispatched.push(spec);
          const ts = new Date().toISOString();
          durableStore.upsertTask({
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            goal: spec.goal,
            status: "failed",
            createdAt: ts,
            updatedAt: ts,
          });
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "failed",
            goal: spec.goal,
            createdAt: ts,
            updatedAt: ts,
          } as TaskRecord;
        },
        markTaskReviewing: vi.fn(() => true),
        finishTaskReview: vi.fn(() => true),
      }) as unknown as TaskSupervisor;

    const originalSpec: WorkerTaskSpec = {
      taskId: "t-persist",
      workerKind: "headless",
      goal: "Build feature",
      instructions: "Implement and test",
    };

    // Router instance #1 triggers rework attempt 1
    const router1 = new ThinRouter({
      memory,
      supervisor: makeSupervisor(store),
    });
    const res1 = await router1.verifyReceiptWithRework(
      makeReceipt("t-persist", {
        status: "failed",
        verification: { passed: false, evidence: "unit test 1 failed" },
      }),
      { maxAutoReworks: 2, originalSpec },
    );
    expect(res1.needsRework).toBe(true);
    expect(res1.reworkAttempt).toBe(1);
    expect(res1.reworkTaskId).toBe("t-persist-rework-1");
    expect(store.getReworkAttempts("t-persist")).toBe(1);

    // Simulate process restart: new ThinRouter instance with empty in-memory maps
    const router2 = new ThinRouter({
      memory,
      supervisor: makeSupervisor(store),
    });
    const res2 = await router2.verifyReceiptWithRework(
      makeReceipt("t-persist-rework-1", {
        status: "failed",
        verification: { passed: false, evidence: "unit test 2 failed" },
      }),
      { maxAutoReworks: 2, originalSpec },
    );
    expect(res2.needsRework).toBe(true);
    expect(res2.reworkAttempt).toBe(2);
    expect(res2.reworkTaskId).toBe("t-persist-rework-2");
    expect(store.getReworkAttempts("t-persist")).toBe(2);

    // Third router instance sees persisted reworkAttempts === 2 and stops reworking
    const router3 = new ThinRouter({
      memory,
      supervisor: makeSupervisor(store),
    });
    const res3 = await router3.verifyReceiptWithRework(
      makeReceipt("t-persist-rework-2", {
        status: "failed",
        verification: { passed: false, evidence: "unit test 3 failed" },
      }),
      { maxAutoReworks: 2, originalSpec },
    );
    expect(res3.needsRework).toBe(false);
    expect(res3.reworkAttempt).toBe(2);
    expect(res3.reworkMessageSent).toBe(false);
    expect(dispatched).toHaveLength(2);
  });

  it("resolves rework root via originalSpec.metadata.reworkOfTaskId after restart", async () => {
    const now = new Date().toISOString();
    store.upsertTask({
      taskId: "root-wave",
      workerKind: "headless",
      goal: "Wave root",
      status: "failed",
      createdAt: now,
      updatedAt: now,
    });
    store.incrementReworkAttempts("root-wave");
    store.incrementReworkAttempts("root-wave");

    const supervisor = {
      durableStore: store,
      getTask: () =>
        ({
          taskId: "child-custom-id",
          workerKind: "headless",
          status: "failed",
          goal: "Wave root",
          createdAt: now,
          updatedAt: now,
        }) as TaskRecord,
      dispatch: vi.fn(),
      markTaskReviewing: vi.fn(() => true),
      finishTaskReview: vi.fn(() => true),
    } as unknown as TaskSupervisor;

    const router = new ThinRouter({ memory, supervisor });
    const res = await router.verifyReceiptWithRework(
      makeReceipt("child-custom-id", {
        status: "failed",
        verification: { passed: false, evidence: "still failing" },
      }),
      {
        maxAutoReworks: 2,
        originalSpec: {
          taskId: "child-custom-id",
          workerKind: "headless",
          goal: "Wave root",
          instructions: "Retry",
          metadata: { reworkOfTaskId: "root-wave" },
        },
      },
    );

    expect(res.needsRework).toBe(false);
    expect(res.reworkAttempt).toBe(2);
    expect(supervisor.dispatch).not.toHaveBeenCalled();
  });

  it("recovers a crashed reviewing task with valid receiptJson and archives item delivery/context", async () => {
    memory.items.upsertItem({
      slug: "proj-durable",
      title: "Project Durable",
      goal: "Persist reviews across crashes",
      contextMd: "Initial context.",
    });

    const lifecycle: Array<{ op: string; taskId: string; status?: string; reason?: string }> = [];
    const supervisor = {
      durableStore: store,
      getTask: (taskId: string) =>
        ({
          taskId,
          workerKind: "headless",
          status: "reviewing",
          goal: "Archive verified output",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }) as TaskRecord,
      markTaskReviewing(taskId: string) {
        lifecycle.push({ op: "reviewing", taskId });
        return true;
      },
      finishTaskReview(taskId: string, status: string, reason: string) {
        lifecycle.push({ op: "finish", taskId, status, reason });
        return true;
      },
    } as unknown as TaskSupervisor;

    const router = new ThinRouter({ memory, supervisor });
    const spec: WorkerTaskSpec = {
      taskId: "t-rev-ok",
      workerKind: "headless",
      goal: "Archive verified output",
      instructions: "Run build and verify",
      itemSlug: "proj-durable",
    };
    const receipt = makeReceipt("t-rev-ok", {
      summary: "Build verified and ready.",
      artifacts: [
        {
          kind: "file",
          location: "packages/router/dist/router.js",
          description: "Built router bundle",
        },
      ],
    });

    const result = await router.recoverReviewingTask(
      makeDurableRecord("t-rev-ok", {
        status: "reviewing",
        specJson: JSON.stringify(spec),
        receiptJson: JSON.stringify(receipt),
      }),
    );

    expect(result.recovered).toBe(true);
    expect(result.status).toBe("completed");
    expect(lifecycle).toEqual([
      { op: "reviewing", taskId: "t-rev-ok" },
      expect.objectContaining({ op: "finish", taskId: "t-rev-ok", status: "completed" }),
    ]);

    const item = memory.items.getItem("proj-durable");
    expect(item?.deliveries).toHaveLength(1);
    expect(item?.deliveries[0]?.location).toBe("packages/router/dist/router.js");
    expect(item?.contextMd).toContain("Build verified and ready.");
  });

  it("reworks a crashed reviewing task with failing receiptJson instead of steering it", async () => {
    const now = new Date().toISOString();
    store.upsertTask({
      taskId: "t-rev-fail",
      workerKind: "headless",
      goal: "Fix lint errors",
      status: "reviewing",
      createdAt: now,
      updatedAt: now,
    });

    const sendMessage = vi.fn();
    const finishTaskReview = vi.fn(() => true);
    const dispatch = vi.fn(async (spec: WorkerTaskSpec) => ({
      taskId: spec.taskId,
      workerKind: spec.workerKind,
      status: "running",
      goal: spec.goal,
      createdAt: now,
      updatedAt: now,
    }));
    const supervisor = {
      durableStore: store,
      getTask: (taskId: string) =>
        ({
          taskId,
          workerKind: "headless",
          status: "reviewing",
          goal: "Fix lint errors",
          createdAt: now,
          updatedAt: now,
        }) as TaskRecord,
      markTaskReviewing: vi.fn(() => true),
      finishTaskReview,
      sendMessage,
      dispatch,
    } as unknown as TaskSupervisor;

    const router = new ThinRouter({ memory, supervisor });
    const spec: WorkerTaskSpec = {
      taskId: "t-rev-fail",
      workerKind: "headless",
      goal: "Fix lint errors",
      instructions: "Run biome",
    };
    const failingReceipt = makeReceipt("t-rev-fail", {
      status: "failed",
      verification: { passed: false, evidence: "biome found 3 errors" },
    });

    const res = await router.recoverReviewingTask(
      makeDurableRecord("t-rev-fail", {
        status: "reviewing",
        specJson: JSON.stringify(spec),
        receiptJson: JSON.stringify(failingReceipt),
      }),
    );

    expect(res.recovered).toBe(true);
    expect(res.status).toBe("reworked");
    expect(sendMessage).not.toHaveBeenCalled();
    expect(finishTaskReview).toHaveBeenCalledWith(
      "t-rev-fail",
      "failed",
      expect.stringContaining("Rejected"),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(store.getReworkAttempts("t-rev-fail")).toBe(1);
  });

  it("handles corrupted JSON, schema-invalid, missing receiptJson, and non-reviewing records", async () => {
    const finishTaskReview = vi.fn(() => true);
    const supervisor = {
      durableStore: store,
      finishTaskReview,
    } as unknown as TaskSupervisor;

    const router = new ThinRouter({ memory, supervisor });

    // Non-reviewing record is skipped without calling finishTaskReview
    const skipped = await router.recoverReviewingTask(
      makeDurableRecord("t-running", { status: "running" }),
    );
    expect(skipped).toEqual({
      recovered: false,
      status: "skipped",
      reason: "not_reviewing",
    });
    expect(finishTaskReview).not.toHaveBeenCalled();

    // Missing receiptJson -> failed
    const missing = await router.recoverReviewingTask(
      makeDurableRecord("t-missing", { status: "reviewing", receiptJson: undefined }),
    );
    expect(missing).toEqual({
      recovered: true,
      status: "failed",
      reason: "missing_receipt",
    });
    expect(finishTaskReview).toHaveBeenCalledWith(
      "t-missing",
      "failed",
      "Missing receiptJson during reviewing recovery",
    );

    // Malformed JSON receiptJson -> failed
    const malformed = await router.recoverReviewingTask(
      makeDurableRecord("t-malformed", { status: "reviewing", receiptJson: "{not-json" }),
    );
    expect(malformed).toEqual({
      recovered: true,
      status: "failed",
      reason: "corrupted_receipt",
    });
    expect(finishTaskReview).toHaveBeenCalledWith(
      "t-malformed",
      "failed",
      "Corrupted receiptJson during recovery",
    );

    // Schema-invalid receiptJson -> failed
    const invalidSchema = await router.recoverReviewingTask(
      makeDurableRecord("t-bad-schema", {
        status: "reviewing",
        receiptJson: JSON.stringify({ taskId: "t-bad-schema", status: "bogus" }),
      }),
    );
    expect(invalidSchema).toEqual({
      recovered: true,
      status: "failed",
      reason: "corrupted_receipt",
    });

    // Malformed specJson with valid passing receiptJson still recovers cleanly (best-effort)
    const badSpec = await router.recoverReviewingTask(
      makeDurableRecord("t-bad-spec", {
        status: "reviewing",
        specJson: "{broken",
        receiptJson: JSON.stringify(makeReceipt("t-bad-spec", { summary: "Recovered fine" })),
      }),
    );
    expect(badSpec.recovered).toBe(true);
    expect(badSpec.status).toBe("completed");
    expect(finishTaskReview).toHaveBeenCalledWith(
      "t-bad-spec",
      "completed",
      expect.stringContaining("Approved"),
    );
  });

  it("falls back to in-memory rework tracking when supervisor.durableStore is undefined", async () => {
    const sendMessage = vi.fn(async () => undefined);
    const supervisor = {
      getTask: (taskId: string) =>
        ({
          taskId,
          workerKind: "headless",
          status: "running",
          goal: "In-memory fallback",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }) as TaskRecord,
      sendMessage,
      markTaskReviewing: vi.fn(() => true),
      finishTaskReview: vi.fn(() => true),
    } as unknown as TaskSupervisor;

    const router = new ThinRouter({ memory, supervisor });
    const failing = makeReceipt("t-mem-only", {
      status: "failed",
      verification: { passed: false, evidence: "err" },
    });

    const r1 = await router.verifyReceiptWithRework(failing, { maxAutoReworks: 1 });
    expect(r1.needsRework).toBe(true);
    expect(r1.reworkAttempt).toBe(1);
    expect(r1.reworkMessageSent).toBe(true);

    const r2 = await router.verifyReceiptWithRework(failing, { maxAutoReworks: 1 });
    expect(r2.needsRework).toBe(false);
    expect(r2.reworkAttempt).toBe(1);
    expect(r2.reworkMessageSent).toBe(false);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
