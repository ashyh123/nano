import { randomUUID } from "node:crypto";
import { MemoryStore } from "@pa/memory";
import {
  type CardImage,
  type DreamRunRecord,
  type ExitEvent,
  type HerdrAgentKind,
  type HerdrOverflowReason,
  type LayeredCard,
  LayeredCardSchema,
  type ReceiptWorktreeSummary,
  type RouteOutcome,
  type TelemetrySummary,
} from "@pa/protocol";
import {
  formatCompletionReport,
  presentTaskProgress,
  type SupervisorExitOutcome,
  type WorkerCompletionUpdate,
} from "@pa/router";
import type { TaskStatus } from "@pa/supervisor";
import { extractMediaFromReceipt } from "./progress-tracker.js";

export const DEFAULT_WORKER_COMPLETION_COALESCE_MS = 350;

export function computeExitReason(event: ExitEvent): string {
  const summaryPart = event.receipt?.summary?.trim();
  const evidencePart = event.receipt?.verification.evidence?.trim();
  return summaryPart && evidencePart && summaryPart !== evidencePart
    ? `${summaryPart} | ${evidencePart}`
    : summaryPart || evidencePart || event.stderr?.trim() || `exitCode=${event.exitCode}`;
}

type HerdrExecutionMeta = {
  herdrAgent?: HerdrAgentKind;
  herdrOverflowFrom?: HerdrAgentKind;
  herdrOverflowReason?: HerdrOverflowReason;
};

type WorkerCompletionUpdateWithWorktree = WorkerCompletionUpdate & {
  worktree?: ReceiptWorktreeSummary;
  telemetry?: TelemetrySummary;
  images?: CardImage[];
} & HerdrExecutionMeta;

export function buildWorkerCompletionUpdate(
  event: ExitEvent,
  outcome: SupervisorExitOutcome,
  exitReason: string,
  goal?: string,
  herdrMeta?: HerdrExecutionMeta,
): WorkerCompletionUpdate {
  const artifacts = event.receipt?.artifacts.map((artifact) =>
    artifact.description.trim()
      ? `${artifact.location} — ${artifact.description.trim()}`
      : artifact.location,
  );
  const herdrAgent = event.receipt?.herdrAgent ?? event.herdrAgent ?? herdrMeta?.herdrAgent;
  const herdrOverflowFrom =
    event.receipt?.herdrOverflowFrom ?? event.herdrOverflowFrom ?? herdrMeta?.herdrOverflowFrom;
  const herdrOverflowReason =
    event.receipt?.herdrOverflowReason ??
    event.herdrOverflowReason ??
    herdrMeta?.herdrOverflowReason;
  const media = extractMediaFromReceipt(event.receipt);
  const update: WorkerCompletionUpdateWithWorktree = {
    taskId: event.taskId,
    workerKind: event.workerKind,
    ...(goal && goal.trim().length > 0 ? { goal: goal.trim() } : {}),
    outcome,
    durationMs: event.durationMs,
    summary: event.receipt?.summary ?? exitReason,
    ...(event.receipt?.verification.evidence
      ? { evidence: event.receipt.verification.evidence }
      : {}),
    ...(event.stderr?.trim() ? { stderr: event.stderr } : {}),
    ...(event.receipt?.fileTrails ? { fileTrails: event.receipt.fileTrails } : {}),
    ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
    ...(event.receipt?.nextActions && event.receipt.nextActions.length > 0
      ? { nextActions: event.receipt.nextActions }
      : {}),
    ...(event.receipt?.report ? { report: event.receipt.report } : {}),
    ...(event.receipt?.worktree ? { worktree: event.receipt.worktree } : {}),
    ...(media.telemetry ? { telemetry: media.telemetry } : {}),
    ...(media.images && media.images.length > 0 ? { images: media.images } : {}),
    ...(herdrAgent ? { herdrAgent } : {}),
    ...(herdrOverflowFrom ? { herdrOverflowFrom } : {}),
    ...(herdrOverflowReason ? { herdrOverflowReason } : {}),
  };
  return update;
}

export function buildWorkerCompletionFallbackCard(update: WorkerCompletionUpdate): LayeredCard {
  const statusForReceipt =
    update.outcome === "completed"
      ? "completed"
      : update.outcome === "blocked"
        ? "blocked"
        : "failed";
  const progress = presentTaskProgress({
    status: statusForReceipt,
    verification: {
      passed: update.outcome === "completed",
      evidence: update.evidence ?? update.stderr,
    },
    fileTrails: update.fileTrails ?? [],
    summary: update.summary,
  });

  const report =
    update.outcome === "completed"
      ? formatCompletionReport({
          taskId: update.taskId,
          summary: update.summary,
          fileTrails: update.fileTrails ?? [],
          report: update.report,
        })
      : null;

  const updateWithMedia = update as WorkerCompletionUpdateWithWorktree;
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title: report?.title ?? progress.title,
    body: report?.body ?? progress.body,
    taskId: update.taskId,
    status: statusForReceipt,
    provenance: [],
    ...(updateWithMedia.telemetry ? { telemetry: updateWithMedia.telemetry } : {}),
    ...(updateWithMedia.images && updateWithMedia.images.length > 0
      ? { images: updateWithMedia.images.slice(0, 4) }
      : {}),
    createdAt: new Date().toISOString(),
  });
}

export interface WorkerCompletionCoalescer<TTarget> {
  enqueue: (target: TTarget, update: WorkerCompletionUpdate) => void;
  close: () => void;
}

export function createWorkerCompletionCoalescer<TTarget>(options: {
  coalesceMs?: number;
  onFlush: (target: TTarget, batch: WorkerCompletionUpdate[]) => Promise<void>;
}): WorkerCompletionCoalescer<TTarget> {
  const coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_WORKER_COMPLETION_COALESCE_MS);
  const buffers = new Map<
    TTarget,
    { updates: WorkerCompletionUpdate[]; timer: ReturnType<typeof setTimeout> }
  >();
  let closed = false;

  const flush = (target: TTarget): void => {
    if (closed) {
      return;
    }
    const entry = buffers.get(target);
    if (!entry) {
      return;
    }
    clearTimeout(entry.timer);
    buffers.delete(target);
    if (entry.updates.length === 0) {
      return;
    }
    void options.onFlush(target, entry.updates);
  };

  return {
    enqueue(target, update) {
      if (closed) {
        return;
      }
      const existing = buffers.get(target);
      if (existing) {
        existing.updates.push(update);
        return;
      }
      const timer = setTimeout(() => {
        flush(target);
      }, coalesceMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      buffers.set(target, { updates: [update], timer });
    },
    close() {
      closed = true;
      for (const entry of buffers.values()) {
        clearTimeout(entry.timer);
      }
      buffers.clear();
    },
  };
}

export function mapExitEventToRouteOutcome(
  event: ExitEvent,
  taskStatus?: TaskStatus,
): RouteOutcome | "cancelled" | "interrupted" {
  if (taskStatus === "cancelled" || taskStatus === "interrupted") {
    return taskStatus;
  }
  if (event.receipt) {
    if (event.receipt.status === "blocked") {
      return "blocked";
    }
    if (event.receipt.status === "failed" || !event.receipt.verification.passed) {
      return "failed";
    }
    return "completed";
  }
  return event.exitCode === 0 ? "completed" : "failed";
}

export function findDreamRunFromExit(memory: MemoryStore, event: ExitEvent): DreamRunRecord | null {
  const artifactLoc = event.receipt?.artifacts.find((a) =>
    a.location.startsWith("dream_run:"),
  )?.location;
  const runId = artifactLoc?.slice("dream_run:".length);
  if (runId) {
    return memory.dream.getRunById(runId);
  }
  return null;
}
