import { describe, expect, it } from "vitest";
import {
  L2RollingRecapSchema,
  LayeredCardSchema,
  SocketEventSchema,
  WorkerDoneReceiptSchema,
  WorkerTaskSpecSchema,
} from "./index.js";

describe("@pa/protocol", () => {
  it("validates a LayeredCard with memory provenance", () => {
    const card = LayeredCardSchema.parse({
      id: "card-1",
      kind: "memory",
      title: "Preference Recall",
      body: "Using pnpm workspace.",
      provenance: [
        {
          layer: "L1_SLOT",
          refId: "pkg_manager",
          label: "L1 Slot: pkg_manager",
          timestamp: "2026-12-17T10:00:00.000Z",
        },
      ],
      createdAt: "2026-12-17T10:00:00.000Z",
    });

    expect(card.kind).toBe("memory");
    expect(card.provenance).toHaveLength(1);
  });

  it("validates discriminated SocketEvent union", () => {
    const blockEvent = SocketEventSchema.parse({
      type: "block",
      taskId: "task-1",
      workerKind: "sedna",
      blockKind: "sedna_handoff",
      reason: "2FA required on target site",
      spaceId: "space-42",
      resumeHint: "Complete 2FA in Sedna, click Resume Agent, then run /resume task-1",
      timestamp: "2026-12-17T10:00:00.000Z",
    });

    expect(blockEvent.type).toBe("block");
    if (blockEvent.type === "block") {
      expect(blockEvent.blockKind).toBe("sedna_handoff");
    }
  });

  it("validates WorkerTaskSpec, WorkerDoneReceipt, and L2RollingRecap", () => {
    const spec = WorkerTaskSpecSchema.parse({
      taskId: "task-2",
      workerKind: "pi",
      goal: "Add unit test",
      instructions: "Write a test in src/foo.test.ts",
    });
    expect(spec.workerKind).toBe("pi");

    const receipt = WorkerDoneReceiptSchema.parse({
      taskId: "task-2",
      workerKind: "pi",
      status: "completed",
      summary: "Added unit test and verified green",
      verification: { passed: true, evidence: "vitest passed 1/1" },
    });
    expect(receipt.artifacts).toEqual([]);
    expect(receipt.nextActions).toEqual([]);

    const recap = L2RollingRecapSchema.parse({
      goal: "Ship Phase 0",
      decisions: ["Use pnpm workspace"],
      state: "Protocol tested",
      artifacts: ["packages/protocol"],
      risks: [],
      next: ["Build memory"],
      ledgerSessionId: "sess-1",
      createdAt: "2026-12-17T10:00:00.000Z",
    });
    expect(recap.ledgerSessionId).toBe("sess-1");
  });

  it("rejects malformed WorkerDoneReceipt", () => {
    expect(() =>
      WorkerDoneReceiptSchema.parse({
        taskId: "task-bad",
        workerKind: "sedna",
        status: "completed",
        summary: "",
        verification: { passed: true, evidence: "ok" },
      }),
    ).toThrow();
  });
});
