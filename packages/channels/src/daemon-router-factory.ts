import { ThinRouter } from "@pa/router";
import type { RouterFactoryContext, ThinRouterOptionsWithWave } from "./daemon-context.js";
import { persistTaskReplyBinding } from "./durable-recovery.js";
import { isNeedInputDecisionCard } from "./im-card-policy.js";
import { isEphemeralSessionKey, type RouterCreateMeta } from "./router-pool.js";

export function createDaemonRouter(
  ctx: RouterFactoryContext,
  sessionKey: string,
  sessionDir?: string,
  meta?: RouterCreateMeta,
): ThinRouter {
  const {
    activeInboundContextBySession,
    activeNeedInputTaskIds,
    activeRouters,
    broadcastToIm,
    calmGuard,
    dailyBudgetUsd,
    dispatchedSpecs,
    getRouterEpoch,
    log,
    maxToolCallsPerTurn,
    memory,
    options,
    progressTracker,
    recordWaveTaskHistory,
    reminderService,
    settledWaveIds,
    supervisor,
    taskEpochs,
    taskFeishuTargets,
    taskReplyTargets,
    taskSessionKeys,
    waveEpochs,
    waveFeishuTargets,
    waveReplyTargets,
    waveSessionKeys,
    withBatchHint,
  } = ctx;

  const ephemeral = meta?.ephemeral ?? isEphemeralSessionKey(sessionKey);
  const persistSession = meta?.persistSession ?? !ephemeral;
  const epochRef: { router?: ThinRouter } = {};
  const routerOptions: ThinRouterOptionsWithWave = {
    memory,
    supervisor,
    reminders: reminderService,
    ...(options.routerBackend ? { backend: options.routerBackend } : {}),
    ...(sessionDir !== undefined ? { sessionDir } : {}),
    persistSession,
    calmGuard,
    ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
    maxToolCallsPerTurn,
    alwaysSurfaceDreamCard: options.alwaysSurfaceDreamCard ?? false,
    channel: "daemon",
    ...(!ephemeral
      ? {
          onActivity: () => {
            ctx.dreamScheduler?.recordUserActivity();
          },
        }
      : {}),
    onWaveDispatched: (info) => {
      waveSessionKeys.set(info.waveId, sessionKey);
      const epoch = info.epoch ?? getRouterEpoch(epochRef.router);
      if (epoch !== undefined) {
        waveEpochs.set(info.waveId, epoch);
      }
      progressTracker?.registerWave(info.waveId, {
        ...(info.goal ? { goal: info.goal } : {}),
        taskIds: info.taskIds,
        wakeMode: info.wakeMode,
      });
      for (const taskId of info.taskIds) {
        recordWaveTaskHistory(info.waveId, taskId);
        taskSessionKeys.set(taskId, sessionKey);
        if (epoch !== undefined) {
          taskEpochs.set(taskId, epoch);
        }
      }
      const activeCtx = activeInboundContextBySession.get(sessionKey);
      if (activeCtx) {
        if (!settledWaveIds.has(info.waveId)) {
          waveReplyTargets.set(info.waveId, activeCtx.reply);
          if (activeCtx.feishuTarget) {
            waveFeishuTargets.set(info.waveId, activeCtx.feishuTarget);
          }
        }
        for (const taskId of info.taskIds) {
          activeCtx.boundTaskIds.add(taskId);
          taskReplyTargets.set(taskId, activeCtx.reply);
          if (activeCtx.feishuTarget) {
            taskFeishuTargets.set(taskId, activeCtx.feishuTarget);
            persistTaskReplyBinding(supervisor, taskId, activeCtx.feishuTarget, sessionKey);
          }
        }
      }
    },
    onTaskDispatched: (record, spec, epochOrMeta) => {
      dispatchedSpecs.set(record.taskId, spec);
      taskSessionKeys.set(record.taskId, sessionKey);
      const callbackEpoch = typeof epochOrMeta === "number" ? epochOrMeta : epochOrMeta?.epoch;
      const epoch =
        callbackEpoch ?? (record as { epoch?: number }).epoch ?? getRouterEpoch(epochRef.router);
      if (epoch !== undefined) {
        taskEpochs.set(record.taskId, epoch);
      }
      const waveId = spec.waveId ?? record.waveId;
      if (waveId) {
        waveSessionKeys.set(waveId, sessionKey);
        if (epoch !== undefined && !waveEpochs.has(waveId)) {
          waveEpochs.set(waveId, epoch);
        }
        const waveRecord = supervisor.getWave(waveId);
        progressTracker?.registerWave(waveId, {
          ...(waveRecord?.goal ? { goal: waveRecord.goal } : { goal: spec.goal }),
          taskIds: waveRecord?.taskIds ?? [record.taskId],
          ...(spec.wakeMode || waveRecord?.wakeMode
            ? { wakeMode: spec.wakeMode ?? waveRecord?.wakeMode }
            : {}),
        });
        recordWaveTaskHistory(waveId, record.taskId);
      }
      const activeCtx = activeInboundContextBySession.get(sessionKey);
      if (activeCtx) {
        activeCtx.boundTaskIds.add(record.taskId);
        taskReplyTargets.set(record.taskId, activeCtx.reply);
        if (activeCtx.feishuTarget) {
          taskFeishuTargets.set(record.taskId, activeCtx.feishuTarget);
          persistTaskReplyBinding(supervisor, record.taskId, activeCtx.feishuTarget, sessionKey);
        }
        if (waveId && !settledWaveIds.has(waveId)) {
          waveReplyTargets.set(waveId, activeCtx.reply);
          if (activeCtx.feishuTarget) {
            waveFeishuTargets.set(waveId, activeCtx.feishuTarget);
          }
        }
      }
    },
    onCard: (card) => {
      if (ctx.suppressingPooledDreamCards && card.kind === "memory") {
        return;
      }
      options.onCard?.(card);
      if (
        card.taskId &&
        activeNeedInputTaskIds.has(card.taskId) &&
        isNeedInputDecisionCard(card)
      ) {
        const isAutoAnswer =
          card.kind === "memory" && card.title === "Auto-Answered Worker Input";
        const ownerRouter = epochRef.router;
        if (
          !isAutoAnswer ||
          !ownerRouter ||
          ownerRouter.calm.shouldSurfaceBackgroundEvent({ kind: "need_input_auto" }).surface
        ) {
          const waveId = supervisor.getTask(card.taskId)?.waveId;
          const targetReply =
            taskReplyTargets.get(card.taskId) ??
            (waveId ? waveReplyTargets.get(waveId) : undefined) ??
            broadcastToIm;
          void targetReply(withBatchHint(card, waveId)).catch((err) => {
            log(
              `need_input card send error: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }
      }
    },
  };
  const instance = new ThinRouter(routerOptions);
  epochRef.router = instance;
  activeRouters.add(instance);
  return instance;
}
