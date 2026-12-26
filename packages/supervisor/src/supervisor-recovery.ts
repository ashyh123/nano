import type { DurableWaveRecord } from "@pa/protocol";
import { durableRecordToTaskRecord, isApprovalDenied } from "./supervisor-config.js";
import type { InternalTaskState, RecoverResult, TaskRecord } from "./supervisor-types.js";
import type { TaskSupervisor } from "./supervisor.js";

export function recover(
  self: TaskSupervisor,
): RecoverResult {
  if (!self.durableStore) {
    return { recoveredBlocked: [], markedInterrupted: [], settledInterruptedWaves: [] };
  }

  const recoveredBlocked: TaskRecord[] = [];
  const markedInterrupted: TaskRecord[] = [];
  const active = self.durableStore.listActiveTasks();

  for (const durable of active) {
    const existing = self.tasks.get(durable.taskId);
    if (existing && !existing.isRecoveredBlocked && existing.completionPromise) {
      continue;
    }

    if (durable.status === "blocked") {
      const record = durableRecordToTaskRecord(durable);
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
      recoveredBlocked.push({ ...record });
    } else {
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
  }

  const settledInterruptedWaves: DurableWaveRecord[] = [];
  for (const activeWave of self.durableStore.listWaves(["active"])) {
    self.waves.set(activeWave.waveId, { ...activeWave, taskIds: [...activeWave.taskIds] });
    const settled = self.maybeSettleWave(activeWave.waveId);
    if (settled) {
      settledInterruptedWaves.push(settled);
    }
  }

  return { recoveredBlocked, markedInterrupted, settledInterruptedWaves };
}
