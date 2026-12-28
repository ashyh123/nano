import { type BlockEvent, DEFAULT_RESTART_LIMIT, type DurableWaveRecord } from "@pa/protocol";
import type { TaskSupervisor } from "./supervisor.js";
import { durableRecordToTaskRecord, isApprovalDenied } from "./supervisor-config.js";
import type { InternalTaskState, RecoverResult, TaskRecord } from "./supervisor-types.js";

function attachRecoveredBlockedTask(self: TaskSupervisor, record: TaskRecord): TaskRecord {
  const controller = new AbortController();
  const state: InternalTaskState = {
    record,
    controller,
    isRecoveredBlocked: true,
    events: [],
    messages: [],
    steeringInbox: [],
  };

  state.completionPromise = new Promise<TaskRecord>((resolveCompletion) => {
    state.resumeResolver = (payload: unknown) => {
      const resumedAt = Date.now();
      void (async () => {
        try {
          if (self.onRecoveredResume) {
            await self.onRecoveredResume({ ...state.record }, payload);
          } else if (isApprovalDenied(payload)) {
            const message = "Approval denied";
            state.record.status = "cancelled";
            state.record.error = message;
            state.record.blockKind = undefined;
            state.record.blockReason = undefined;
            state.record.updatedAt = new Date().toISOString();
            self.persistTask(state.record);
            self.emitExitEvent({
              type: "exit",
              taskId: state.record.taskId,
              workerKind: state.record.workerKind,
              exitCode: 1,
              stderr: message,
              durationMs: Math.max(0, Date.now() - resumedAt),
              ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
              timestamp: state.record.updatedAt,
            });
            if (state.record.waveId) {
              self.maybeSettleWave(state.record.waveId);
            }
            resolveCompletion({ ...state.record });
            return;
          }
          state.record.status = "completed";
          state.record.updatedAt = new Date().toISOString();
          self.persistTask(state.record);
          self.emitExitEvent({
            type: "exit",
            taskId: state.record.taskId,
            workerKind: state.record.workerKind,
            exitCode: 0,
            durationMs: Math.max(0, Date.now() - resumedAt),
            ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
            timestamp: state.record.updatedAt,
          });
          if (state.record.waveId) {
            self.maybeSettleWave(state.record.waveId);
          }
          resolveCompletion({ ...state.record });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const cancelled = state.controller.signal.aborted;
          if (self.ledger && !cancelled) {
            self.ledger.appendFailure({
              taskId: state.record.taskId,
              workerKind: state.record.workerKind,
              commandOrAction: state.record.goal,
              exitCode: 1,
              stderr: message,
            });
          }
          state.record.status = cancelled ? "cancelled" : "failed";
          state.record.error = message;
          state.record.updatedAt = new Date().toISOString();
          self.persistTask(state.record);
          self.emitExitEvent({
            type: "exit",
            taskId: state.record.taskId,
            workerKind: state.record.workerKind,
            exitCode: 1,
            stderr: message,
            durationMs: Math.max(0, Date.now() - resumedAt),
            ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
            timestamp: state.record.updatedAt,
          });
          if (state.record.waveId) {
            self.maybeSettleWave(state.record.waveId);
          }
          resolveCompletion({ ...state.record });
        }
      })();
    };

    state.resumeRejecter = (err: Error) => {
      if (self.stopping) {
        // Preserve persisted "blocked" status across graceful shutdown.
        resolveCompletion({ ...state.record });
        return;
      }
      const message = err.message || "Cancelled by supervisor";
      state.record.status = "cancelled";
      state.record.error = message;
      state.record.blockKind = undefined;
      state.record.blockReason = undefined;
      state.record.updatedAt = new Date().toISOString();
      self.persistTask(state.record);
      self.emitExitEvent({
        type: "exit",
        taskId: state.record.taskId,
        workerKind: state.record.workerKind,
        exitCode: 1,
        stderr: message,
        durationMs: 0,
        ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
        timestamp: state.record.updatedAt,
      });
      if (state.record.waveId) {
        self.maybeSettleWave(state.record.waveId);
      }
      resolveCompletion({ ...state.record });
    };
  });

  self.tasks.set(record.taskId, state);
  return { ...record };
}

export function recover(self: TaskSupervisor): RecoverResult {
  if (!self.durableStore) {
    return {
      recoveredBlocked: [],
      markedInterrupted: [],
      settledInterruptedWaves: [],
      recoveredReviewing: [],
      parkedRestartLimit: [],
    };
  }

  const recoveredBlocked: TaskRecord[] = [];
  const markedInterrupted: TaskRecord[] = [];
  const recoveredReviewing: TaskRecord[] = [];
  const parkedRestartLimit: TaskRecord[] = [];
  const active = self.durableStore.listActiveTasks();

  for (const durable of active) {
    const existing = self.tasks.get(durable.taskId);
    if (existing && !existing.isRecoveredBlocked && existing.completionPromise) {
      continue;
    }

    if (durable.status === "blocked") {
      const record = durableRecordToTaskRecord(durable);
      recoveredBlocked.push(attachRecoveredBlockedTask(self, record));
      continue;
    }

    if (durable.status === "reviewing") {
      const record = durableRecordToTaskRecord(durable);
      self.tasks.set(record.taskId, {
        record,
        controller: new AbortController(),
        events: [],
        messages: [],
        steeringInbox: [],
      });
      recoveredReviewing.push({ ...record });
      continue;
    }

    if (durable.status === "running") {
      self.durableStore.markRunningUnsafeStepsInterrupted(durable.taskId);
      const crash = self.durableStore.recordTaskCrash(durable.taskId);
      if (crash.parked) {
        const now = new Date().toISOString();
        const record: TaskRecord = crash.record
          ? durableRecordToTaskRecord(crash.record)
          : {
              ...durableRecordToTaskRecord(durable),
              status: "blocked",
              blockKind: "restart_limit",
              blockReason: `连续崩溃达到上限 (${crash.consecutiveCrashes}/${DEFAULT_RESTART_LIMIT})，已自动熔断等待处理`,
              consecutiveCrashes: crash.consecutiveCrashes,
              updatedAt: now,
            };
        const attached = attachRecoveredBlockedTask(self, record);
        const blockEvent: BlockEvent = {
          type: "block",
          taskId: record.taskId,
          workerKind: record.workerKind,
          blockKind: "restart_limit",
          reason:
            record.blockReason ??
            `连续崩溃达到上限 (${crash.consecutiveCrashes}/${DEFAULT_RESTART_LIMIT})，已自动熔断等待处理`,
          resumeHint: "Inspect failure logs and call resetRestartLimit or resume to continue",
          ...(record.waveId ? { waveId: record.waveId } : {}),
          timestamp: record.updatedAt,
        };
        self.bus.emit(blockEvent);
        self.durableStore.appendEvent(blockEvent.taskId, blockEvent.type, blockEvent);
        self.pushInspectEvent(
          blockEvent.taskId,
          blockEvent.type,
          blockEvent.reason,
          blockEvent.timestamp,
        );
        recoveredBlocked.push(attached);
        parkedRestartLimit.push(attached);
        continue;
      }

      const record = durableRecordToTaskRecord(durable);
      record.consecutiveCrashes = crash.consecutiveCrashes;
      record.status = "interrupted";
      record.error = "Process interrupted before completion";
      record.updatedAt = new Date().toISOString();

      self.tasks.set(record.taskId, {
        record,
        controller: new AbortController(),
        events: [],
        messages: [],
        steeringInbox: [],
      });
      self.persistTask(record);
      self.ledger?.appendFailure({
        taskId: record.taskId,
        workerKind: record.workerKind,
        commandOrAction: record.goal,
        exitCode: 1,
        stderr: record.error,
      });
      markedInterrupted.push({ ...record });
      continue;
    }

    const record = durableRecordToTaskRecord(durable);
    record.status = "interrupted";
    record.error = "Process interrupted before completion";
    record.updatedAt = new Date().toISOString();

    self.tasks.set(record.taskId, {
      record,
      controller: new AbortController(),
      events: [],
      messages: [],
      steeringInbox: [],
    });
    self.persistTask(record);
    self.ledger?.appendFailure({
      taskId: record.taskId,
      workerKind: record.workerKind,
      commandOrAction: record.goal,
      exitCode: 1,
      stderr: record.error,
    });
    markedInterrupted.push({ ...record });
  }

  const settledInterruptedWaves: DurableWaveRecord[] = [];
  for (const activeWave of self.durableStore.listWaves(["active"])) {
    self.waves.set(activeWave.waveId, { ...activeWave, taskIds: [...activeWave.taskIds] });
    const settled = self.maybeSettleWave(activeWave.waveId);
    if (settled) {
      settledInterruptedWaves.push(settled);
    }
  }

  return {
    recoveredBlocked,
    markedInterrupted,
    settledInterruptedWaves,
    recoveredReviewing,
    parkedRestartLimit,
  };
}
