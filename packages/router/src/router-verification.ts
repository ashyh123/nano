import { randomUUID } from "node:crypto";
import {
  type BlockEvent,
  type CardAction,
  type DurableTaskRecord,
  type LayeredCard,
  LayeredCardSchema,
  type MemoryProvenance,
  MemoryProvenanceSchema,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerTaskSpec,
  WorkerTaskSpecSchema,
} from "@pa/protocol";
import { formatCompletionReport, presentTaskProgress } from "./completion-report.js";
import { formatNeedInputBody, matchSlotForNeedInput, tokenizeMeaningful } from "./need-input.js";
import {
  evaluateWorkerReceipt,
  getNonEmptyIdempotencyKey,
  TERMINAL_TASK_STATUSES,
} from "./receipt-evaluation.js";
import { buildWorktreePendingMergeActions } from "./router-tool-results.js";
import type {
  VerifyReceiptWithReworkOptions,
  VerifyReceiptWithReworkResult,
  WorkerReceiptReviewSummary,
} from "./router-types.js";
import type { ThinRouter } from "./router.js";

export function verifyReceipt(
  self: ThinRouter,
  rawReceipt: unknown,
): LayeredCard[] {
  const receipt: WorkerDoneReceipt = WorkerDoneReceiptSchema.parse(rawReceipt);
  const now = new Date().toISOString();
  const verified = receipt.status === "completed" && receipt.verification.passed;

  const progress = presentTaskProgress(receipt);
  const report =
    verified && self.isCompletionReportEnabled()
      ? formatCompletionReport(
          {
            taskId: receipt.taskId,
            summary: receipt.summary,
            completedAt: now,
            fileTrails: receipt.fileTrails,
            report: receipt.report,
          },
          self.completionReport,
        )
      : null;
  const title = report?.title ?? progress.title;
  const body = report?.body ?? progress.body;

  const nextActions: CardAction[] = receipt.nextActions.map((cmd, idx) => ({
    id: `next-${idx + 1}`,
    label: cmd,
    command: cmd,
  }));
  const worktreeActions =
    receipt.status === "completed" && receipt.worktree?.state === "pending_merge"
      ? buildWorktreePendingMergeActions(receipt.taskId)
      : [];
  const actions: CardAction[] = [...nextActions, ...worktreeActions];

  const taskCard = LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title,
    body,
    taskId: receipt.taskId,
    status: verified ? "verified" : receipt.status,
    provenance: [],
    actions,
    createdAt: now,
  });

  const provenance: MemoryProvenance[] = [
    MemoryProvenanceSchema.parse({
      layer: "L3_LEDGER",
      refId: receipt.ledgerSessionId ?? receipt.taskId,
      label: `worker-done:${receipt.workerKind}:${receipt.taskId}`,
      timestamp: now,
    }),
  ];

  const memoryCard = LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "memory",
    title: "已记录",
    body: "保存了任务记录",
    taskId: receipt.taskId,
    provenance,
    createdAt: now,
  });

  self.emitCard(taskCard);
  self.emitCard(memoryCard);

  return [taskCard, memoryCard];
}

export async function tryAutoAnswerNeedInput(
  self: ThinRouter,
  event: BlockEvent,
): Promise<{ answered: boolean; answer?: string; provenance: MemoryProvenance[] }> {
  if (event.blockKind !== "need_input") {
    return { answered: false, provenance: [] };
  }

  let recalled = await self.memory.l1.recallHybrid(event.reason, { limit: 5 });
  let match = matchSlotForNeedInput(event.reason, event.choices, recalled.slots);

  if (!match) {
    const fallbackQuery = [...tokenizeMeaningful(event.reason), ...(event.choices ?? [])]
      .join(" ")
      .trim();
    if (fallbackQuery.length > 0 && fallbackQuery !== event.reason.trim()) {
      recalled = await self.memory.l1.recallHybrid(fallbackQuery, { limit: 5 });
      match = matchSlotForNeedInput(event.reason, event.choices, recalled.slots);
    }
  }

  const now = new Date().toISOString();
  if (match && self.supervisor) {
    const { slot, answer } = match;
    const provenance: MemoryProvenance[] = [
      MemoryProvenanceSchema.parse({
        layer: "L1_SLOT",
        refId: slot.key,
        label: `${slot.key}=${slot.value}`,
        timestamp: slot.updatedAt,
      }),
    ];

    try {
      self.supervisor.resumeTask(event.taskId, { answer });
    } catch {
      return { answered: false, provenance: [] };
    }

    self.memory.routing.record({
      sessionId: self.sessionId,
      channel: self.channel,
      promptSummary: `Auto-answer ${event.taskId}: ${event.reason}`,
      routeType: "blocked_resume",
      workerKind: event.workerKind,
      reason: `auto_answer_need_input:${event.taskId}:${slot.key}`,
      outcome: "completed",
    });

    const memoryCard = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "memory",
      title: "Auto-Answered Worker Input",
      body: `Task ${event.taskId} auto-answered "${answer}" from L1 slot ${slot.key}.`,
      taskId: event.taskId,
      provenance,
      createdAt: now,
    });
    self.emitCard(memoryCard);

    return { answered: true, answer, provenance };
  }

  const blockedCard = LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title: "Task Blocked (need_input)",
    body: formatNeedInputBody(event),
    taskId: event.taskId,
    status: "blocked",
    provenance: [],
    actions: [
      {
        id: "resume",
        label: "Resume Task",
        command: `/resume ${event.taskId}`,
      },
    ],
    createdAt: now,
  });
  self.emitCard(blockedCard);

  return { answered: false, provenance: [] };
}

function stripReworkSuffix(taskId: string): string {
  let current = taskId;
  while (true) {
    const match = /^(.+)-rework-\d+$/.exec(current);
    if (!match?.[1]) {
      return current;
    }
    current = match[1];
  }
}

function resolveReworkRootTaskId(
  self: ThinRouter,
  taskId: string,
  originalSpec?: WorkerTaskSpec,
): string {
  const mapped = self.reworkRootByTaskId.get(taskId);
  if (mapped) {
    return mapped;
  }
  const metaRoot = originalSpec?.metadata?.reworkOfTaskId;
  if (typeof metaRoot === "string" && metaRoot.trim().length > 0) {
    const trimmed = metaRoot.trim();
    return self.reworkRootByTaskId.get(trimmed) ?? stripReworkSuffix(trimmed);
  }
  return stripReworkSuffix(taskId);
}

export interface RecoverReviewingTaskResult {
  recovered: boolean;
  status: "completed" | "failed" | "reworked" | "skipped";
  reason: string;
}

export async function recoverReviewingTask(
  self: ThinRouter,
  record: DurableTaskRecord,
): Promise<RecoverReviewingTaskResult> {
  if (record.status !== "reviewing") {
    return { recovered: false, status: "skipped", reason: "not_reviewing" };
  }

  if (!record.receiptJson) {
    self.supervisor?.finishTaskReview?.(
      record.taskId,
      "failed",
      "Missing receiptJson during reviewing recovery",
    );
    return { recovered: true, status: "failed", reason: "missing_receipt" };
  }

  let parsedReceiptJson: unknown;
  try {
    parsedReceiptJson = JSON.parse(record.receiptJson);
  } catch {
    self.supervisor?.finishTaskReview?.(
      record.taskId,
      "failed",
      "Corrupted receiptJson during recovery",
    );
    return { recovered: true, status: "failed", reason: "corrupted_receipt" };
  }

  const parsedReceipt = WorkerDoneReceiptSchema.safeParse(parsedReceiptJson);
  if (!parsedReceipt.success) {
    self.supervisor?.finishTaskReview?.(
      record.taskId,
      "failed",
      "Corrupted receiptJson during recovery",
    );
    return { recovered: true, status: "failed", reason: "corrupted_receipt" };
  }

  let originalSpec: WorkerTaskSpec | undefined;
  if (record.specJson) {
    try {
      const parsedSpecJson: unknown = JSON.parse(record.specJson);
      const parsedSpec = WorkerTaskSpecSchema.safeParse(parsedSpecJson);
      if (parsedSpec.success) {
        originalSpec = parsedSpec.data;
      }
    } catch {
      // Best-effort: malformed specJson must not block receipt recovery.
    }
  }

  const res = await verifyReceiptWithRework(
    self,
    parsedReceipt.data,
    originalSpec ? { originalSpec } : undefined,
  );
  return {
    recovered: true,
    status: res.needsRework ? "reworked" : (res.review?.status ?? "completed"),
    reason: res.review?.reason ?? "recovered",
  };
}

export async function verifyReceiptWithRework(
  self: ThinRouter,
  receipt: WorkerDoneReceipt,
  opts?: VerifyReceiptWithReworkOptions,
): Promise<VerifyReceiptWithReworkResult> {
  const maxAutoReworks = opts?.maxAutoReworks ?? 2;
  const cards = self.verifyReceipt(receipt);
  const rootTaskId = resolveReworkRootTaskId(self, receipt.taskId, opts?.originalSpec);
  if (rootTaskId !== receipt.taskId) {
    self.reworkRootByTaskId.set(receipt.taskId, rootTaskId);
  }
  const memoryPrevious = self.reworkAttempts.get(rootTaskId) ?? 0;
  const persistedPrevious =
    typeof self.supervisor?.durableStore?.getReworkAttempts === "function"
      ? self.supervisor.durableStore.getReworkAttempts(rootTaskId)
      : 0;
  const previous = Math.max(memoryPrevious, persistedPrevious);
  const nextAttempt = previous + 1;
  const itemSlug =
    opts?.originalSpec?.itemSlug ??
    (typeof opts?.originalSpec?.metadata?.itemSlug === "string"
      ? opts.originalSpec.metadata.itemSlug.trim() || undefined
      : undefined);
  const reviewGoal = opts?.originalSpec?.goal ?? receipt.summary;
  const taskBeforeReview = self.supervisor?.getTask?.(receipt.taskId);
  const isTerminal =
    taskBeforeReview !== undefined &&
    (TERMINAL_TASK_STATUSES.has(taskBeforeReview.status) ||
      taskBeforeReview.status === "reviewing");
  const isLiveTask = taskBeforeReview !== undefined && !isTerminal;
  const preview = evaluateWorkerReceipt(receipt);
  const willSteerLiveTask =
    !preview.accepted && isLiveTask && nextAttempt <= maxAutoReworks && Boolean(self.supervisor);

  let review: WorkerReceiptReviewSummary;
  if (willSteerLiveTask) {
    // Defer markTaskReviewing/finishTaskReview while steering a live task:
    // TaskSupervisor.sendMessage only dispatches steeringHandler for running/queued/blocked
    // and rejects terminal statuses like "failed".
    review = { ...preview, deliveredCount: 0 };
  } else {
    review = self.reviewWorkerReceipt(receipt.taskId, reviewGoal, receipt, itemSlug);
  }

  if (review.accepted) {
    self.memory.routing.updateByTaskId(receipt.taskId, {
      outcome: "completed",
      workerKind: receipt.workerKind,
    });
    const circuitKey = self.resolveHerdrCircuitKey(
      receipt.workerKind,
      receipt.taskId,
      receipt.herdrAgent,
      opts?.originalSpec?.herdrAgent,
    );
    self.calm.recordWorkerOutcome(circuitKey, "completed", undefined, receipt.taskId);
    return {
      cards,
      review,
      needsRework: false,
      reworkAttempt: previous,
      reworkMessageSent: false,
    };
  }

  if (nextAttempt <= maxAutoReworks && self.supervisor) {
    let persistedNext: number | undefined;
    if (typeof self.supervisor.durableStore?.incrementReworkAttempts === "function") {
      const updated = self.supervisor.durableStore.incrementReworkAttempts(rootTaskId);
      if (updated > 0) {
        persistedNext = updated;
      }
    }
    const effectiveAttempt = persistedNext ?? nextAttempt;
    self.reworkAttempts.set(rootTaskId, effectiveAttempt);
    self.memory.routing.updateByTaskId(receipt.taskId, {
      outcome: "reworked",
      workerKind: receipt.workerKind,
      reason: `Rework attempt ${effectiveAttempt}/${maxAutoReworks}: ${(receipt.verification.evidence || review.reason).slice(0, 80)}`,
    });
    const goalLine = opts?.originalSpec?.goal ? `\nGoal: ${opts.originalSpec.goal}` : "";
    const nextLine =
      receipt.nextActions.length > 0 ? `\nNext actions: ${receipt.nextActions.join("; ")}` : "";
    const reworkMessage = [
      `Rework required for task ${receipt.taskId} (attempt ${effectiveAttempt}/${maxAutoReworks}).`,
      `Summary: ${receipt.summary}`,
      `Failed verification: ${receipt.verification.evidence || review.reason}${goalLine}${nextLine}`,
    ].join("\n");

    let reworkMessageSent = false;
    let reworkTaskId: string | undefined;

    if (isTerminal) {
      if (opts?.originalSpec) {
        const originalSpec = opts.originalSpec;
        const nextTaskId = `${rootTaskId}-rework-${effectiveAttempt}`;
        const hasWaveFields =
          originalSpec.waveId !== undefined ||
          originalSpec.wakeMode !== undefined ||
          originalSpec.waveIndex !== undefined ||
          originalSpec.waveTotal !== undefined;
        const rawMetaKey = getNonEmptyIdempotencyKey(originalSpec.metadata?.idempotencyKey);
        const rawTopLevelKey = Object.hasOwn(originalSpec, "idempotencyKey")
          ? getNonEmptyIdempotencyKey(Reflect.get(originalSpec, "idempotencyKey"))
          : undefined;
        const nextMetadata: Record<string, unknown> | undefined =
          hasWaveFields || rawMetaKey !== undefined
            ? {
                ...(originalSpec.metadata ?? {}),
                ...(rawMetaKey !== undefined
                  ? { idempotencyKey: `${rawMetaKey}:rework:${effectiveAttempt}` }
                  : {}),
                ...(hasWaveFields ? { reworkOfTaskId: originalSpec.taskId } : {}),
              }
            : originalSpec.metadata;
        const reworkSpec: WorkerTaskSpec = {
          ...originalSpec,
          taskId: nextTaskId,
          instructions: `${originalSpec.instructions}\n\n${reworkMessage}`,
          ...(itemSlug !== undefined ? { itemSlug } : {}),
          ...(rawTopLevelKey !== undefined
            ? { idempotencyKey: `${rawTopLevelKey}:rework:${effectiveAttempt}` }
            : {}),
          ...(originalSpec.waveId !== undefined ? { waveId: originalSpec.waveId } : {}),
          ...(originalSpec.wakeMode !== undefined ? { wakeMode: originalSpec.wakeMode } : {}),
          ...(originalSpec.waveIndex !== undefined ? { waveIndex: originalSpec.waveIndex } : {}),
          ...(originalSpec.waveTotal !== undefined ? { waveTotal: originalSpec.waveTotal } : {}),
          ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
        };
        const reworkRouting = self.memory.routing.record({
          sessionId: self.sessionId,
          channel: self.channel,
          promptSummary: reworkSpec.goal,
          routeType: "worker_dispatch",
          workerKind: reworkSpec.workerKind,
          taskId: nextTaskId,
          reason: `auto_rework:${rootTaskId}:${effectiveAttempt}/${maxAutoReworks}`,
          outcome: "pending",
        });
        self.dispatchRecordIdByTaskId.set(nextTaskId, reworkRouting.id);
        self.reworkRootByTaskId.set(nextTaskId, rootTaskId);
        try {
          const dispatched = await self.supervisor.dispatch(reworkSpec);
          reworkTaskId = dispatched.taskId;
          reworkMessageSent = true;
          if (dispatched.taskId !== nextTaskId) {
            self.dispatchRecordIdByTaskId.delete(nextTaskId);
            self.dispatchRecordIdByTaskId.set(dispatched.taskId, reworkRouting.id);
            self.reworkRootByTaskId.set(dispatched.taskId, rootTaskId);
            self.memory.routing.updateOutcome(reworkRouting.id, {
              outcome: "pending",
              taskId: dispatched.taskId,
            });
          }
        } catch (err) {
          self.memory.routing.updateOutcome(reworkRouting.id, {
            outcome: "failed",
            reason: err instanceof Error ? err.message : "rework_dispatch_failed",
          });
          self.dispatchRecordIdByTaskId.delete(nextTaskId);
          reworkMessageSent = false;
        }
      }
    } else {
      try {
        await self.supervisor.sendMessage(receipt.taskId, reworkMessage, "followup");
        reworkMessageSent = true;
      } catch {
        reworkMessageSent = false;
      }
    }

    return {
      cards,
      review,
      needsRework: true,
      reworkAttempt: effectiveAttempt,
      reworkMessageSent,
      ...(reworkTaskId ? { reworkTaskId } : {}),
    };
  }

  self.memory.routing.updateByTaskId(receipt.taskId, {
    outcome: "failed",
    workerKind: receipt.workerKind,
    reason: (receipt.verification.evidence || review.reason).slice(0, 120),
  });
  const circuitKey = self.resolveHerdrCircuitKey(
    receipt.workerKind,
    receipt.taskId,
    receipt.herdrAgent,
    opts?.originalSpec?.herdrAgent,
  );
  self.calm.recordWorkerOutcome(circuitKey, "failed", undefined, receipt.taskId);

  return {
    cards,
    review,
    needsRework: false,
    reworkAttempt: previous,
    reworkMessageSent: false,
  };
}
