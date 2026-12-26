import type { WorkerDoneReceipt } from "@pa/protocol";

export const LOCAL_ONLY_BLOCKED_REPLY =
  "该请求涉及仅限本地处理的敏感内容，当前本地模型不可用，已按隐私保护策略拦截，未发送到云端模型。请先启动或恢复本地模型后重试。";

export function evaluateWorkerReceipt(receipt: WorkerDoneReceipt): {
  accepted: boolean;
  reason: string;
  status: "completed" | "failed";
} {
  const summary = receipt.summary.trim();
  const accepted =
    receipt.status === "completed" && receipt.verification.passed && summary.length > 0;
  const reason = accepted
    ? `Approved: ${summary.slice(0, 160)}`
    : receipt.status !== "completed"
      ? `Rejected: receipt status="${receipt.status}"`
      : !receipt.verification.passed
        ? `Rejected: verification failed (${receipt.verification.evidence.slice(0, 100)})`
        : "Rejected: empty receipt summary";
  return { accepted, reason, status: accepted ? "completed" : "failed" };
}

export const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export function getNonEmptyIdempotencyKey(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
