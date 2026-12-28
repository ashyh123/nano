import { randomUUID } from "node:crypto";
import { LayeredCardSchema, type SocketEvent } from "@pa/protocol";
import type { WorkerCompletionUpdate } from "@pa/router";
import type {
  DaemonContext,
  HerdrRoleMeta,
  WaveCompletionMeta,
  WorkerCompletionUpdateWithWave,
} from "./daemon-context.js";
import { buildRestartLimitCard, persistTaskReplyBinding } from "./durable-recovery.js";
import { extractMediaFromReceipt } from "./progress-tracker.js";
import { DEFAULT_SESSION_KEY } from "./router-pool.js";
import {
  buildWorkerCompletionUpdate,
  computeExitReason,
  findDreamRunFromExit,
  mapExitEventToRouteOutcome,
} from "./worker-completion.js";

export function handleDaemonSupervisorEvent(
  ctx: DaemonContext,
  event: SocketEvent,
): void {
  const {
    activeNeedInputTaskIds,
    broadcastCard,
    broadcastToIm,
    canRunWorkerCompletionCallback,
    deliverWorkerCompletionBatch,
    dispatchedSpecs,
    enqueueExitCompletion,
    enrichHerdrEvent,
    getRouterForTask,
    log,
    markWaveSettled,
    memory,
    notifyAllRoutersDreamCompleted,
    options,
    progressTracker,
    recordWaveTaskHistory,
    router,
    settledWaveIds,
    shouldSuppressExitCardOnIm,
    storeWaveUpdate,
    supervisor,
    taskEpochs,
    taskFeishuTargets,
    taskReplyTargets,
    taskSessionKeys,
    waveEpochs,
    waveFeishuTargets,
    waveReplyTargets,
    waveSessionKeys,
    waveTaskIdHistory,
    waveUpdates,
    withBatchHint,
  } = ctx;

  if (event.type === "wave_settled") {
    if (settledWaveIds.has(event.waveId)) {
      return;
    }
    markWaveSettled(event.waveId);
    progressTracker?.onWaveSettled(event);

    const replyTarget = waveReplyTargets.get(event.waveId) ?? broadcastToIm;
    const waveEpoch = waveEpochs.get(event.waveId);
    const waveSessionKey = waveSessionKeys.get(event.waveId) ?? DEFAULT_SESSION_KEY;
    const updatesMap = waveUpdates.get(event.waveId);
    const historyIds = waveTaskIdHistory.get(event.waveId);

    waveReplyTargets.delete(event.waveId);
    waveFeishuTargets.delete(event.waveId);
    waveEpochs.delete(event.waveId);
    waveSessionKeys.delete(event.waveId);
    waveUpdates.delete(event.waveId);
    waveTaskIdHistory.delete(event.waveId);

    if (event.wakeMode !== "all") {
      return;
    }

    const taskOrderIndex = new Map<string, number>();
    event.taskIds.forEach((taskId, idx) => {
      taskOrderIndex.set(taskId, idx);
    });

    const batch: WorkerCompletionUpdateWithWave[] = event.taskIds.map((taskId, idx) => {
      const recorded = updatesMap?.get(taskId);
      if (recorded) {
        return recorded.waveIndex !== undefined ? recorded : { ...recorded, waveIndex: idx };
      }
      const task = supervisor.getTask(taskId);
      const outcome =
        task?.status === "completed"
          ? "completed"
          : task?.status === "blocked"
            ? "blocked"
            : task?.status === "cancelled"
              ? "cancelled"
              : task?.status === "interrupted"
                ? "interrupted"
                : "failed";
      const fallbackHerdrAgent = task?.receipt?.herdrAgent ?? task?.herdrAgent;
      const fallbackHerdrOverflowFrom =
        task?.receipt?.herdrOverflowFrom ?? task?.herdrOverflowFrom;
      const fallbackHerdrOverflowReason =
        task?.receipt?.herdrOverflowReason ?? task?.herdrOverflowReason;
      const fallbackMedia = extractMediaFromReceipt(task?.receipt);
      const fallbackUpdate: WorkerCompletionUpdateWithWave = {
        taskId,
        workerKind: task?.workerKind ?? "headless",
        ...(task?.goal ? { goal: task.goal } : {}),
        outcome,
        durationMs: 0,
        summary:
          task?.receipt?.summary ??
          task?.error ??
          (task ? `Task status: ${task.status}` : `Task ${taskId} settled`),
        waveIndex: task?.waveIndex ?? idx,
        ...(task?.receipt?.verification.evidence
          ? { evidence: task.receipt.verification.evidence }
          : {}),
        ...(task?.receipt?.fileTrails ? { fileTrails: task.receipt.fileTrails } : {}),
        ...(task?.receipt?.worktree ? { worktree: task.receipt.worktree } : {}),
        ...(fallbackMedia.telemetry ? { telemetry: fallbackMedia.telemetry } : {}),
        ...(fallbackMedia.images && fallbackMedia.images.length > 0
          ? { images: fallbackMedia.images }
          : {}),
        ...(fallbackHerdrAgent ? { herdrAgent: fallbackHerdrAgent } : {}),
        ...(fallbackHerdrOverflowFrom ? { herdrOverflowFrom: fallbackHerdrOverflowFrom } : {}),
        ...(fallbackHerdrOverflowReason
          ? { herdrOverflowReason: fallbackHerdrOverflowReason }
          : {}),
      };
      return fallbackUpdate;
    });

    batch.sort((a, b) => {
      const idxA = a.waveIndex ?? taskOrderIndex.get(a.taskId) ?? Number.MAX_SAFE_INTEGER;
      const idxB = b.waveIndex ?? taskOrderIndex.get(b.taskId) ?? Number.MAX_SAFE_INTEGER;
      return idxA - idxB;
    });

    const consumedSet = new Set<string>(event.taskIds);
    if (historyIds) {
      for (const id of historyIds) {
        consumedSet.add(id);
      }
    }
    const consumedTaskIds = Array.from(consumedSet);
    const waveMeta: WaveCompletionMeta = {
      waveId: event.waveId,
      ...(event.goal ? { goal: event.goal } : {}),
      status: event.status,
    };

    if (canRunWorkerCompletionCallback()) {
      for (const id of consumedTaskIds) {
        taskSessionKeys.delete(id);
      }
      void deliverWorkerCompletionBatch(waveSessionKey, replyTarget, batch, {
        consumedTaskIds,
        waveMeta,
        ...(waveEpoch !== undefined ? { expectedEpoch: waveEpoch } : {}),
      });
    } else {
      const lines = [
        event.goal ? `目标：${event.goal}` : undefined,
        `状态：${event.status}（完成 ${event.completedCount} · 失败 ${event.failedCount} · 取消 ${event.cancelledCount} · 中断 ${event.interruptedCount}）`,
        ...batch.map((u) => `- ${u.taskId} [${u.outcome}]: ${u.summary}`),
      ].filter((line): line is string => Boolean(line));
      const summaryCard = LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: `批次任务${event.status === "completed" ? "完成" : "结束"} (${event.completedCount}/${event.taskIds.length})`,
        body: lines.join("\n"),
        taskId: event.waveId,
        status: event.status,
        provenance: [],
        createdAt: new Date().toISOString(),
      });
      options.onCard?.(summaryCard);
      void replyTarget(summaryCard).catch((err) => {
        log(`wave summary send error: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    return;
  }
  if (event.type === "progress") {
    if (event.workerKind !== "dreaming") {
      const taskRecord =
        event.workerKind === "herdr" ? supervisor.getTask(event.taskId) : undefined;
      progressTracker?.onProgress(enrichHerdrEvent(event, taskRecord));
    }
    return;
  }
  if (event.type === "state" && event.workerKind !== "dreaming") {
    const taskRecord = supervisor.getTask(event.taskId);
    progressTracker?.onState(enrichHerdrEvent(event, taskRecord), taskRecord?.goal);
  }
  if (event.type === "block") {
    if (event.workerKind !== "dreaming") {
      progressTracker?.onBlock(event);
    }
  }
  if (event.type === "block" && event.blockKind === "restart_limit") {
    const taskRecord = supervisor.getTask(event.taskId);
    const interruptedSteps = supervisor.durableStore?.listInterruptedSteps(event.taskId);
    const card = buildRestartLimitCard(
      taskRecord ?? {
        taskId: event.taskId,
        goal: event.taskId,
        blockReason: event.reason,
      },
      interruptedSteps,
    );
    options.onCard?.(card);
    const blockWaveId = event.waveId ?? taskRecord?.waveId;
    const feishuTarget = taskFeishuTargets.get(event.taskId);
    const boundReply =
      taskReplyTargets.get(event.taskId) ??
      (blockWaveId ? waveReplyTargets.get(blockWaveId) : undefined);
    const outboundCard = blockWaveId ? withBatchHint(card, blockWaveId) : card;
    if (boundReply) {
      void boundReply(outboundCard).catch((err) => {
        log(`restart_limit card send error: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else if (ctx.feishu && feishuTarget) {
      void ctx.feishu
        .sendCardWithId(outboundCard, feishuTarget.receiveId, feishuTarget)
        .catch((err) => {
          log(
            `restart_limit card feishu send error: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    } else {
      void broadcastToIm(outboundCard).catch((err) => {
        log(
          `restart_limit card broadcast error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
    return;
  }
  if (event.type === "block" && event.blockKind === "need_input") {
    const prev = activeNeedInputTaskIds.get(event.taskId) ?? 0;
    activeNeedInputTaskIds.set(event.taskId, prev + 1);
    const taskRouter = getRouterForTask(event.taskId);
    void taskRouter
      .tryAutoAnswerNeedInput(event)
      .catch((err) => {
        log(`tryAutoAnswerNeedInput error: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        const current = activeNeedInputTaskIds.get(event.taskId) ?? 1;
        if (current <= 1) {
          activeNeedInputTaskIds.delete(event.taskId);
        } else {
          activeNeedInputTaskIds.set(event.taskId, current - 1);
        }
      });
    return;
  }
  if (event.type === "exit") {
    const taskRecord = supervisor.getTask(event.taskId);
    const taskStatus = taskRecord?.status;
    const taskGoal = taskRecord?.goal;
    const outcome = mapExitEventToRouteOutcome(event, taskStatus);
    const originalSpec =
      dispatchedSpecs.get(event.taskId) ?? supervisor.getTaskSpec(event.taskId);
    dispatchedSpecs.delete(event.taskId);
    const waveId = event.waveId ?? taskRecord?.waveId ?? originalSpec?.waveId;
    const waveRecord = waveId ? supervisor.getWave(waveId) : undefined;
    const wakeMode = taskRecord?.wakeMode ?? originalSpec?.wakeMode ?? waveRecord?.wakeMode;
    const isWaveAll = Boolean(waveId && wakeMode === "all");
    const waveIndex = taskRecord?.waveIndex ?? originalSpec?.waveIndex;
    const exitReason = computeExitReason(event);
    const isCancelledOrInterrupted = outcome === "cancelled" || outcome === "interrupted";
    const callbackEnabled = canRunWorkerCompletionCallback() && !isCancelledOrInterrupted;
    const hadLiveCard =
      event.workerKind !== "dreaming" && Boolean(progressTracker?.hasMessage(event.taskId));
    const isFastHeadlessSuccess =
      Boolean(progressTracker) &&
      event.workerKind === "headless" &&
      outcome === "completed" &&
      event.durationMs < 1500 &&
      !hadLiveCard;
    const enrichedExitEvent = enrichHerdrEvent(event, taskRecord);
    const taskHerdrMeta: HerdrRoleMeta | undefined =
      event.workerKind === "herdr" && taskRecord
        ? {
            ...(taskRecord.herdrAgent ? { herdrAgent: taskRecord.herdrAgent } : {}),
            ...(taskRecord.herdrOverflowFrom
              ? { herdrOverflowFrom: taskRecord.herdrOverflowFrom }
              : {}),
            ...(taskRecord.herdrOverflowReason
              ? { herdrOverflowReason: taskRecord.herdrOverflowReason }
              : {}),
          }
        : undefined;
    const buildExitCompletionUpdate = (): WorkerCompletionUpdate =>
      buildWorkerCompletionUpdate(
        enrichedExitEvent,
        outcome,
        exitReason,
        taskGoal,
        taskHerdrMeta,
      );
    const buildWaveUpdate = (): WorkerCompletionUpdateWithWave => {
      const base = buildExitCompletionUpdate() as WorkerCompletionUpdateWithWave;
      if (waveIndex !== undefined) {
        base.waveIndex = waveIndex;
      }
      return base;
    };
    const exitMedia = extractMediaFromReceipt(event.receipt);
    if (event.workerKind !== "dreaming") {
      progressTracker?.onExit(enrichedExitEvent, exitReason, event.receipt?.worktree, exitMedia);
    }
    const exitRouter = getRouterForTask(event.taskId);
    exitRouter.recordSupervisorExit(event.taskId, outcome, {
      workerKind: event.workerKind,
      latencyMs: event.durationMs,
      reason: exitReason,
    });
    if (event.workerKind === "dreaming") {
      taskReplyTargets.delete(event.taskId);
      taskFeishuTargets.delete(event.taskId);
      taskEpochs.delete(event.taskId);
      taskSessionKeys.delete(event.taskId);
      const dreamRecord = findDreamRunFromExit(memory, event);
      if (dreamRecord) {
        const res = notifyAllRoutersDreamCompleted(dreamRecord);
        if (res.shouldSurface && res.card) {
          void broadcastToIm(res.card);
        }
        return;
      }
      const decision = router.calm.shouldSurfaceBackgroundEvent({
        kind: "dreaming",
        status: outcome,
        error: outcome === "failed" ? exitReason : undefined,
      });
      if (decision.surface || outcome === "failed") {
        void broadcastCard(
          LayeredCardSchema.parse({
            id: randomUUID(),
            kind: "memory",
            title: "Dreaming Failed",
            body: `Task ${event.taskId} exited without a dream run artifact (${outcome}): ${exitReason}`,
            taskId: event.taskId,
            status: outcome === "failed" ? "failed" : outcome,
            provenance: [],
            createdAt: new Date().toISOString(),
          }),
        );
      }
      return;
    }
    if (isCancelledOrInterrupted) {
      if (isWaveAll && waveId) {
        storeWaveUpdate(waveId, buildWaveUpdate());
      }
      taskReplyTargets.delete(event.taskId);
      taskFeishuTargets.delete(event.taskId);
      taskEpochs.delete(event.taskId);
      taskSessionKeys.delete(event.taskId);
    }
    if (isWaveAll && waveId && !isCancelledOrInterrupted) {
      // Record update immediately so a concurrent wave_settled never misses this task's receipt.
      storeWaveUpdate(waveId, buildWaveUpdate());
    }
    if (
      event.receipt &&
      !isCancelledOrInterrupted &&
      (event.receipt.verification.passed ||
        (originalSpec !== undefined && event.receipt.status === "completed"))
    ) {
      const receipt = event.receipt;
      void exitRouter
        .verifyReceiptWithRework(receipt, originalSpec ? { originalSpec } : undefined)
        .then((res) => {
          if (res.reworkTaskId && originalSpec) {
            dispatchedSpecs.set(res.reworkTaskId, {
              ...originalSpec,
              taskId: res.reworkTaskId,
              ...(waveId ? { waveId } : {}),
              ...(wakeMode ? { wakeMode } : {}),
              ...(waveIndex !== undefined ? { waveIndex } : {}),
            });
          }
          const isReworking =
            res.needsRework && Boolean(res.reworkTaskId || res.reworkMessageSent);
          if (isReworking) {
            const originTarget = taskReplyTargets.get(event.taskId);
            const originFeishuTarget = taskFeishuTargets.get(event.taskId);
            const originEpoch = taskEpochs.get(event.taskId);
            const originSessionKey = taskSessionKeys.get(event.taskId);
            if (res.reworkTaskId) {
              if (originTarget) {
                taskReplyTargets.set(res.reworkTaskId, originTarget);
                taskReplyTargets.delete(event.taskId);
              }
              if (originFeishuTarget) {
                taskFeishuTargets.set(res.reworkTaskId, originFeishuTarget);
                taskFeishuTargets.delete(event.taskId);
                persistTaskReplyBinding(
                  supervisor,
                  res.reworkTaskId,
                  originFeishuTarget,
                  originSessionKey,
                );
              }
              if (originEpoch !== undefined) {
                taskEpochs.set(res.reworkTaskId, originEpoch);
                taskEpochs.delete(event.taskId);
              }
              if (originSessionKey !== undefined) {
                taskSessionKeys.set(res.reworkTaskId, originSessionKey);
                taskSessionKeys.delete(event.taskId);
              }
            }
            if (isWaveAll && waveId) {
              recordWaveTaskHistory(waveId, event.taskId);
              if (res.reworkTaskId) {
                waveUpdates.get(waveId)?.delete(event.taskId);
                recordWaveTaskHistory(waveId, res.reworkTaskId);
                progressTracker?.replaceWaveTask(waveId, event.taskId, res.reworkTaskId);
                supervisor.ackTaskSettled(event.taskId, {
                  replacedByTaskId: res.reworkTaskId,
                });
              } else {
                supervisor.ackTaskSettled(event.taskId);
              }
              return;
            }
            if (!callbackEnabled) {
              for (const card of res.cards) {
                if (
                  shouldSuppressExitCardOnIm(card, {
                    hadLiveCard,
                    isFastHeadlessSuccess,
                    callbackEnabled,
                  })
                ) {
                  continue;
                }
                void broadcastToIm(card);
              }
            }
            return;
          }
          taskFeishuTargets.delete(event.taskId);
          if (isWaveAll && waveId) {
            taskReplyTargets.delete(event.taskId);
            supervisor.ackTaskSettled(event.taskId);
            return;
          }
          if (callbackEnabled) {
            enqueueExitCompletion(buildExitCompletionUpdate());
            return;
          }
          for (const card of res.cards) {
            if (
              shouldSuppressExitCardOnIm(card, {
                hadLiveCard,
                isFastHeadlessSuccess,
                callbackEnabled,
              })
            ) {
              continue;
            }
            void broadcastToIm(card);
          }
        })
        .catch((err) => {
          taskFeishuTargets.delete(event.taskId);
          log(
            `verifyReceiptWithRework error: ${err instanceof Error ? err.message : String(err)}`,
          );
          if (isWaveAll && waveId) {
            taskReplyTargets.delete(event.taskId);
            supervisor.ackTaskSettled(event.taskId);
            return;
          }
          if (callbackEnabled) {
            enqueueExitCompletion(buildExitCompletionUpdate());
          }
        });
      return;
    }
    taskFeishuTargets.delete(event.taskId);
    if (isWaveAll && waveId) {
      taskReplyTargets.delete(event.taskId);
      supervisor.ackTaskSettled(event.taskId);
      return;
    }
    if (callbackEnabled) {
      enqueueExitCompletion(buildExitCompletionUpdate());
      return;
    }
    const exitCards = router.socketEventToCards(event);
    for (const card of exitCards) {
      if (
        shouldSuppressExitCardOnIm(card, {
          hadLiveCard,
          isFastHeadlessSuccess,
          callbackEnabled,
        })
      ) {
        continue;
      }
      void broadcastToIm(card);
    }
    return;
  }
  // Note: router.socketEventToCards already applies router.calm.shouldNotifyState on "state" events.
  const cards = router.socketEventToCards(event);
  if (progressTracker && event.type === "state" && event.workerKind !== "dreaming") {
    return;
  }
  const blockWaveId =
    event.type === "block"
      ? (event.waveId ?? supervisor.getTask(event.taskId)?.waveId)
      : undefined;
  const blockReplyTarget =
    event.type === "block"
      ? (taskReplyTargets.get(event.taskId) ??
        (blockWaveId ? waveReplyTargets.get(blockWaveId) : undefined) ??
        broadcastToIm)
      : broadcastToIm;
  for (const card of cards) {
    void blockReplyTarget(blockWaveId ? withBatchHint(card, blockWaveId) : card).catch((err) => {
      log(`socket card send error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}
