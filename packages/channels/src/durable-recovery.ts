import { randomUUID } from "node:crypto";
import {
  DEFAULT_RESTART_LIMIT,
  type DurableStepRecord,
  type DurableTaskRecord,
  type LayeredCard,
  LayeredCardSchema,
  type TaskReplyBinding,
  TaskReplyBindingSchema,
  type WorkerDoneReceipt,
  type WorkerTaskSpec,
  WorkerTaskSpecSchema,
} from "@pa/protocol";
import type { DurableTaskStore, TaskRecord } from "@pa/supervisor";
import type { FeishuTargetContext } from "./daemon-config.js";
import type { ReplyTarget } from "./daemon-context.js";

export function feishuTargetToReplyBinding(
  target: FeishuTargetContext,
  sessionKey?: string,
): TaskReplyBinding {
  return {
    channel: "feishu",
    chatId: target.receiveId,
    ...(target.threadId ? { threadId: target.threadId } : {}),
    ...(target.replyToMessageId ? { replyToMessageId: target.replyToMessageId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
  };
}

export function replyBindingToFeishuTarget(
  binding: TaskReplyBinding,
): FeishuTargetContext | undefined {
  if (binding.channel !== "feishu" || !binding.chatId) {
    return undefined;
  }
  return {
    receiveId: binding.chatId,
    ...(binding.threadId ? { threadId: binding.threadId } : {}),
    ...(binding.replyToMessageId ? { replyToMessageId: binding.replyToMessageId } : {}),
  };
}

export function persistTaskReplyBinding(
  supervisor: { durableStore?: Pick<DurableTaskStore, "updateTaskReplyBinding"> },
  taskId: string,
  feishuTarget: FeishuTargetContext | undefined,
  sessionKey?: string,
): void {
  if (!feishuTarget || !supervisor.durableStore) {
    return;
  }
  try {
    supervisor.durableStore.updateTaskReplyBinding(
      taskId,
      feishuTargetToReplyBinding(feishuTarget, sessionKey),
    );
  } catch {
    // Non-fatal: reply binding persistence must never break task dispatch.
  }
}

export interface HydrateReplyBindingsInput {
  tasks: Array<Pick<TaskRecord, "taskId" | "replyBindingJson">>;
  durableStore?: Pick<DurableTaskStore, "getTaskReplyBinding">;
  taskFeishuTargets: Map<string, FeishuTargetContext>;
  taskSessionKeys: Map<string, string>;
  taskReplyTargets?: Map<string, ReplyTarget>;
  makeFeishuReplyTarget?: (target: FeishuTargetContext) => ReplyTarget;
}

export function parseReplyBindingForTask(
  task: Pick<TaskRecord, "taskId" | "replyBindingJson">,
  durableStore?: Pick<DurableTaskStore, "getTaskReplyBinding">,
): TaskReplyBinding | undefined {
  const fromStore = durableStore?.getTaskReplyBinding(task.taskId);
  if (fromStore) {
    return fromStore;
  }
  if (!task.replyBindingJson) {
    return undefined;
  }
  try {
    const parsed = TaskReplyBindingSchema.safeParse(JSON.parse(task.replyBindingJson));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function hydrateReplyBindings(input: HydrateReplyBindingsInput): number {
  let hydrated = 0;
  for (const task of input.tasks) {
    const binding = parseReplyBindingForTask(task, input.durableStore);
    if (!binding) {
      continue;
    }
    let updated = false;
    if (binding.sessionKey) {
      input.taskSessionKeys.set(task.taskId, binding.sessionKey);
      updated = true;
    }
    const feishuTarget = replyBindingToFeishuTarget(binding);
    if (feishuTarget) {
      input.taskFeishuTargets.set(task.taskId, feishuTarget);
      if (input.taskReplyTargets && input.makeFeishuReplyTarget) {
        input.taskReplyTargets.set(task.taskId, input.makeFeishuReplyTarget(feishuTarget));
      }
      updated = true;
    }
    if (updated) {
      hydrated += 1;
    }
  }
  return hydrated;
}

export function buildInterruptedToolNotice(
  steps: DurableStepRecord[] | undefined,
): string | undefined {
  if (!steps || steps.length === 0) {
    return undefined;
  }
  const relevant = steps.filter((step) => step.status === "interrupted");
  if (relevant.length === 0) {
    return undefined;
  }
  const lines = relevant.map((step) => {
    const detail = step.errorJson ? ` (${step.errorJson})` : "";
    return `- ${step.stepKey} [policy=${step.replayPolicy}]${detail}`;
  });
  return [
    "以下非幂等工具步骤在进程重启时被中断（请勿盲目重复执行，先检查外部状态再决定下一步 — handoff_to_llm）：",
    ...lines,
  ].join("\n");
}

export function buildRestartLimitCard(
  task: Pick<TaskRecord, "taskId" | "goal" | "blockReason" | "consecutiveCrashes">,
  interruptedSteps?: DurableStepRecord[],
): LayeredCard {
  const crashes = task.consecutiveCrashes ?? DEFAULT_RESTART_LIMIT;
  const reason =
    task.blockReason?.trim() ||
    `连续崩溃达到上限 (${crashes}/${DEFAULT_RESTART_LIMIT})，已自动熔断`;
  const lines = [`任务 ID：${task.taskId}`, `目标：${task.goal}`, `原因：${reason}`];
  const interruptedNotice = buildInterruptedToolNotice(interruptedSteps);
  if (interruptedNotice) {
    lines.push("", interruptedNotice);
  }
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title: `⚠️ 任务连续崩溃已熔断 (${crashes}/${DEFAULT_RESTART_LIMIT})`,
    body: lines.join("\n"),
    taskId: task.taskId,
    status: "blocked",
    provenance: [],
    actions: [
      { id: "inspect", label: "查看日志", command: `/inspect ${task.taskId}` },
      { id: "reset", label: "重置重试", command: `/resume ${task.taskId} reset` },
      { id: "deny", label: "放弃", command: `/deny ${task.taskId}` },
    ],
    createdAt: new Date().toISOString(),
  });
}

export function isDeniedOrCancelledResumePayload(payload: unknown): boolean {
  if (typeof payload === "string") {
    const normalized = payload.trim().toLowerCase();
    return normalized === "deny" || normalized === "cancel";
  }
  if (typeof payload === "object" && payload !== null) {
    if ("approved" in payload && (payload as { approved?: unknown }).approved === false) {
      return true;
    }
    if ("answer" in payload && typeof (payload as { answer?: unknown }).answer === "string") {
      const normalized = (payload as { answer: string }).answer.trim().toLowerCase();
      if (normalized === "deny" || normalized === "cancel") {
        return true;
      }
    }
    if ("action" in payload && typeof (payload as { action?: unknown }).action === "string") {
      const normalized = (payload as { action: string }).action.trim().toLowerCase();
      if (normalized === "deny" || normalized === "cancel") {
        return true;
      }
    }
  }
  return false;
}

export function summarizeResumePayload(payload: unknown): string | undefined {
  if (payload === undefined || payload === null) {
    return undefined;
  }
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.answer === "string" && obj.answer.trim().length > 0) {
      return obj.answer.trim();
    }
    if (obj.approved === true) {
      return "用户已批准继续执行";
    }
    const serialized = JSON.stringify(payload);
    return serialized && serialized !== "{}" ? serialized : undefined;
  }
  return String(payload);
}

function parseTaskSpecJson(raw?: string): WorkerTaskSpec | undefined {
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = WorkerTaskSpecSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface RecoveredResumeDeps {
  durableStore?: Pick<
    DurableTaskStore,
    | "enqueueSignal"
    | "resetRestartLimit"
    | "listInterruptedSteps"
    | "getTask"
    | "updateTaskReplyBinding"
  >;
  dispatch: (spec: WorkerTaskSpec, options?: { idempotencyKey?: string }) => Promise<TaskRecord>;
  taskFeishuTargets: Map<string, FeishuTargetContext>;
  taskSessionKeys: Map<string, string>;
  taskReplyTargets?: Map<string, ReplyTarget>;
  log?: (message: string) => void;
  now?: () => number;
}

export interface RecoveredResumeResult {
  action: "redispatched_reset" | "redispatched_resume";
  newTaskId: string;
  idempotencyKey: string;
}

function copyTaskBindings(deps: RecoveredResumeDeps, fromTaskId: string, toTaskId: string): void {
  const sessionKey = deps.taskSessionKeys.get(fromTaskId);
  if (sessionKey) {
    deps.taskSessionKeys.set(toTaskId, sessionKey);
  }
  const feishuTarget = deps.taskFeishuTargets.get(fromTaskId);
  if (feishuTarget) {
    deps.taskFeishuTargets.set(toTaskId, feishuTarget);
    persistTaskReplyBinding(deps, toTaskId, feishuTarget, sessionKey);
  }
  const replyTarget = deps.taskReplyTargets?.get(fromTaskId);
  if (replyTarget && deps.taskReplyTargets) {
    deps.taskReplyTargets.set(toTaskId, replyTarget);
  }
}

function buildRedispatchSpec(params: {
  baseSpec: WorkerTaskSpec;
  originalTaskId: string;
  newTaskId: string;
  idempotencyKey: string;
  sessionFile?: string;
  interruptedToolNotice?: string;
  signalSummary?: string;
}): WorkerTaskSpec {
  const metadata: Record<string, unknown> = { ...(params.baseSpec.metadata ?? {}) };
  delete metadata.idempotencyKey;
  metadata.idempotencyKey = params.idempotencyKey;
  metadata.recoveredFromTaskId = params.originalTaskId;
  if (params.sessionFile) {
    metadata.resumeSessionFile = params.sessionFile;
  }
  if (params.interruptedToolNotice) {
    metadata.interruptedToolNotice = params.interruptedToolNotice;
  }

  const extraLines: string[] = [];
  if (params.signalSummary) {
    extraLines.push(`恢复信号：${params.signalSummary}`);
  }
  if (params.interruptedToolNotice) {
    extraLines.push(params.interruptedToolNotice);
  }
  const instructions =
    extraLines.length > 0
      ? `${params.baseSpec.instructions}\n\n[跨重启恢复上下文]\n${extraLines.join("\n\n")}`
      : params.baseSpec.instructions;

  return {
    ...params.baseSpec,
    taskId: params.newTaskId,
    instructions,
    metadata,
  };
}

export async function handleRecoveredResume(
  deps: RecoveredResumeDeps,
  record: TaskRecord & { specJson?: string },
  payload: unknown,
): Promise<RecoveredResumeResult> {
  const log = deps.log ?? (() => {});
  const nowMs = (deps.now ?? Date.now)();
  const signalName = record.blockKind ?? "resume";
  deps.durableStore?.enqueueSignal(record.taskId, signalName, payload);

  const durable = deps.durableStore?.getTask(record.taskId) as DurableTaskRecord | undefined;
  const specJson = record.specJson ?? durable?.specJson;
  const sessionFile = record.sessionFile ?? durable?.sessionFile;
  const parsedSpec = parseTaskSpecJson(specJson);
  const origKey = record.idempotencyKey ?? durable?.idempotencyKey ?? record.taskId;
  const denied = isDeniedOrCancelledResumePayload(payload);

  // Case A: restart_limit circuit breaker
  if (record.blockKind === "restart_limit") {
    if (denied) {
      const summary = `Recovered restart-limit task ${record.taskId} (${record.workerKind}) cancelled by user.`;
      log(`recovered restart_limit task cancelled: ${record.taskId}`);
      throw new Error(summary);
    }

    deps.durableStore?.resetRestartLimit(record.taskId);
    if (!parsedSpec) {
      const summary = `Restart limit reset for ${record.taskId}, but no valid specJson was persisted to auto-redispatch. Please re-dispatch manually.`;
      log(`recovered restart_limit reset without specJson: ${record.taskId}`);
      throw new Error(summary);
    }

    const interruptedSteps = deps.durableStore?.listInterruptedSteps(record.taskId);
    const interruptedToolNotice = buildInterruptedToolNotice(interruptedSteps);
    const rawSummary = summarizeResumePayload(payload);
    const signalSummary =
      rawSummary && rawSummary.trim().toLowerCase() !== "reset" ? rawSummary : undefined;
    const newTaskId = `${record.taskId}-reset-${nowMs}`;
    const idempotencyKey = `${origKey}:reset:${nowMs}`;
    const nextSpec = buildRedispatchSpec({
      baseSpec: parsedSpec,
      originalTaskId: record.taskId,
      newTaskId,
      idempotencyKey,
      sessionFile,
      interruptedToolNotice,
      signalSummary,
    });
    const dispatched = await deps.dispatch(nextSpec, { idempotencyKey });
    copyTaskBindings(deps, record.taskId, dispatched.taskId);
    log(
      `recovered restart_limit task reset and redispatched: ${record.taskId} -> ${dispatched.taskId}`,
    );
    return {
      action: "redispatched_reset",
      newTaskId: dispatched.taskId,
      idempotencyKey,
    };
  }

  // Case B: normal durable task with BOTH valid specJson AND sessionFile
  if (parsedSpec && sessionFile && sessionFile.trim().length > 0) {
    if (denied) {
      const summary = `Approval denied for recovered task ${record.taskId} (${record.workerKind}); task cancelled.`;
      log(`recovered durable task resume denied: ${record.taskId}`);
      throw new Error(summary);
    }

    const interruptedSteps = deps.durableStore?.listInterruptedSteps(record.taskId);
    const interruptedToolNotice = buildInterruptedToolNotice(interruptedSteps);
    const signalSummary = summarizeResumePayload(payload);
    const newTaskId = `${record.taskId}-resume-${nowMs}`;
    const idempotencyKey = `${origKey}:resume:${nowMs}`;
    const nextSpec = buildRedispatchSpec({
      baseSpec: parsedSpec,
      originalTaskId: record.taskId,
      newTaskId,
      idempotencyKey,
      sessionFile: sessionFile.trim(),
      interruptedToolNotice,
      signalSummary,
    });
    const dispatched = await deps.dispatch(nextSpec, { idempotencyKey });
    copyTaskBindings(deps, record.taskId, dispatched.taskId);
    log(
      `recovered durable task redispatched with sessionFile: ${record.taskId} -> ${dispatched.taskId}`,
    );
    return {
      action: "redispatched_resume",
      newTaskId: dispatched.taskId,
      idempotencyKey,
    };
  }

  // Case C: legacy recovered task missing specJson OR sessionFile
  const summary = denied
    ? `Approval denied for recovered task ${record.taskId} (${record.workerKind}): pre-restart worker handle has expired; please re-dispatch if still needed.`
    : `Recovered blocked task ${record.taskId} (${record.workerKind}) cannot continue because its pre-restart worker handle expired after daemon restart. Please re-dispatch this task.`;
  const receipt: WorkerDoneReceipt = {
    taskId: record.taskId,
    workerKind: record.workerKind,
    status: "failed",
    summary,
    artifacts: [],
    verification: { passed: false, evidence: summary },
    fileTrails: [],
    nextActions: [`Re-dispatch ${record.taskId} if still needed.`],
  };
  log(`recovered blocked task resume rejected: ${record.taskId} (denied=${denied})`);
  // TaskSupervisor.onRecoveredResume ignores return values and only avoids marking
  // the task "completed" when the callback throws.
  throw new Error(receipt.summary);
}
