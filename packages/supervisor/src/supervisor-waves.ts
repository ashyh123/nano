import crypto from "node:crypto";
import {
  BatchDispatchSpecSchema,
  type DurableWaveRecord,
  type WaveSettledEvent,
  type WaveStatus,
} from "@pa/protocol";
import { TERMINAL_TASK_STATUSES } from "./supervisor-config.js";
import type {
  CancelWaveResult,
  DispatchBatchInput,
  DispatchBatchResult,
  TaskRecord,
} from "./supervisor-types.js";
import type { TaskSupervisor } from "./supervisor.js";

export async function dispatchBatch(
  self: TaskSupervisor,
  input: DispatchBatchInput,
): Promise<DispatchBatchResult> {
  const parsed = BatchDispatchSpecSchema.parse({
    waveId: input.waveId,
    goal: input.goal,
    wakeMode: input.wakeMode ?? "all",
    tasks: input.tasks,
  });
  const waveId = parsed.waveId ?? `wave-${crypto.randomUUID().slice(0, 8)}`;
  const wakeMode = parsed.wakeMode;

  if (self.waves.has(waveId) || self.durableStore?.getWave(waveId)) {
    throw new Error(`Wave "${waveId}" already exists`);
  }

  const seenTaskIds = new Set<string>();
  const seenIdempotencyKeys = new Set<string>();
  for (const task of parsed.tasks) {
    if (seenTaskIds.has(task.taskId)) {
      throw new Error(`Duplicate taskId "${task.taskId}" in wave "${waveId}"`);
    }
    seenTaskIds.add(task.taskId);

    if (!self.runners.has(task.workerKind)) {
      throw new Error(`No runner registered for workerKind "${task.workerKind}"`);
    }

    const existing = self.tasks.get(task.taskId);
    if (
      existing &&
      (existing.record.status === "queued" ||
        existing.record.status === "running" ||
        existing.record.status === "blocked")
    ) {
      throw new Error(`Task "${task.taskId}" is already active`);
    }

    const metadataKey =
      typeof task.metadata?.idempotencyKey === "string" &&
      task.metadata.idempotencyKey.trim().length > 0
        ? task.metadata.idempotencyKey.trim()
        : undefined;
    if (metadataKey) {
      if (seenIdempotencyKeys.has(metadataKey)) {
        throw new Error(`Duplicate idempotencyKey "${metadataKey}" in wave "${waveId}"`);
      }
      seenIdempotencyKeys.add(metadataKey);
      if (self.durableStore) {
        const persisted = self.durableStore.getTaskByIdempotencyKey(metadataKey);
        if (persisted) {
          throw new Error(
            `Cannot reuse idempotencyKey "${metadataKey}" in wave "${waveId}" (already used by task "${persisted.taskId}" with status "${persisted.status}")`,
          );
        }
      }
    }
  }

  const now = new Date().toISOString();
  const taskIds = parsed.tasks.map((t) => t.taskId);
  const waveRecord: DurableWaveRecord = {
    waveId,
    goal: parsed.goal,
    wakeMode,
    totalCount: parsed.tasks.length,
    status: "active",
    taskIds,
    createdAt: now,
    updatedAt: now,
  };
  self.waves.set(waveId, { ...waveRecord, taskIds: [...taskIds] });
  self.durableStore?.upsertWave(waveRecord);

  const records: TaskRecord[] = [];
  for (let i = 0; i < parsed.tasks.length; i += 1) {
    const task = parsed.tasks[i];
    if (!task) {
      continue;
    }
    const record = await self.dispatch({
      ...task,
      waveId,
      wakeMode,
      waveIndex: i,
      waveTotal: parsed.tasks.length,
    });
    records.push(record);
  }

  return {
    waveId,
    wakeMode,
    taskIds,
    records,
  };
}

export function cancelWave(
  self: TaskSupervisor,
  waveId: string,
  reason = "Wave cancelled by supervisor",
): CancelWaveResult {
  const wave = self.loadWave(waveId);
  if (!wave) {
    throw new Error(`Unknown waveId: ${waveId}`);
  }
  if (wave.status !== "active") {
    return { waveId, cancelledTaskIds: [], status: wave.status };
  }

  for (const [taskId, entry] of Array.from(self.pendingVerifyTimers.entries())) {
    if (entry.waveId === waveId) {
      clearTimeout(entry.timer);
      self.pendingVerifyTimers.delete(taskId);
    }
  }

  self.cancellingWaves.add(waveId);
  const cancelledTaskIds: string[] = [];
  const cancelledIdSet = new Set<string>();
  try {
    for (const taskId of wave.taskIds) {
      const status = self.getTaskStatus(taskId);
      if (status === "queued" || status === "running" || status === "blocked") {
        cancelledTaskIds.push(taskId);
        cancelledIdSet.add(taskId);
        self.cancelTask(taskId, reason);
      }
    }
  } finally {
    self.cancellingWaves.delete(waveId);
  }

  let completedCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let interruptedCount = 0;
  for (const taskId of wave.taskIds) {
    const status = self.getTaskStatus(taskId);
    if (cancelledIdSet.has(taskId) || status === "cancelled") {
      cancelledCount += 1;
    } else if (status === "completed") {
      completedCount += 1;
    } else if (status === "failed") {
      failedCount += 1;
    } else if (status === "interrupted") {
      interruptedCount += 1;
    }
  }

  const now = new Date().toISOString();
  wave.status = "cancelled";
  wave.updatedAt = now;
  wave.settledAt = now;
  self.waves.set(waveId, { ...wave, taskIds: [...wave.taskIds] });
  self.durableStore?.updateWaveStatus(waveId, "cancelled", { settledAt: now, updatedAt: now });
  self.emitWaveSettledEvent(wave, {
    completedCount,
    failedCount,
    cancelledCount,
    interruptedCount,
    timestamp: now,
  });

  return {
    waveId,
    cancelledTaskIds,
    status: "cancelled",
  };
}

export function ackTaskSettled(
  self: TaskSupervisor,
  oldTaskId: string,
  opts?: { replacedByTaskId?: string },
): DurableWaveRecord | undefined {
  const pending = self.pendingVerifyTimers.get(oldTaskId);
  let waveId = pending?.waveId;
  if (pending) {
    clearTimeout(pending.timer);
    self.pendingVerifyTimers.delete(oldTaskId);
  }

  if (!waveId) {
    waveId = self.findActiveWaveIdForTask(oldTaskId);
  }
  if (!waveId) {
    return undefined;
  }

  if (opts?.replacedByTaskId) {
    const wave = self.loadWave(waveId);
    if (wave?.status !== "active") {
      return wave ? { ...wave, taskIds: [...wave.taskIds] } : undefined;
    }
    const idx = wave.taskIds.indexOf(oldTaskId);
    if (idx !== -1) {
      const nextTaskIds = [...wave.taskIds];
      nextTaskIds[idx] = opts.replacedByTaskId;
      const updatedAt = new Date().toISOString();
      const updatedWave: DurableWaveRecord = {
        ...wave,
        taskIds: nextTaskIds,
        updatedAt,
      };
      self.waves.set(waveId, updatedWave);
      self.durableStore?.replaceWaveTaskId(waveId, oldTaskId, opts.replacedByTaskId);
      return (
        self.maybeSettleWave(waveId) ?? { ...updatedWave, taskIds: [...updatedWave.taskIds] }
      );
    }
    return self.maybeSettleWave(waveId) ?? { ...wave, taskIds: [...wave.taskIds] };
  }

  return self.maybeSettleWave(waveId) ?? self.getWave(waveId);
}

export function loadWave(
  self: TaskSupervisor,
  waveId: string,
): DurableWaveRecord | undefined {
  const inMemory = self.waves.get(waveId);
  if (inMemory) {
    return inMemory;
  }
  const persisted = self.durableStore?.getWave(waveId);
  if (persisted) {
    const copy: DurableWaveRecord = { ...persisted, taskIds: [...persisted.taskIds] };
    self.waves.set(waveId, copy);
    return copy;
  }
  return undefined;
}

export function findActiveWaveIdForTask(
  self: TaskSupervisor,
  taskId: string,
): string | undefined {
  const taskWaveId = self.tasks.get(taskId)?.record.waveId;
  if (taskWaveId) {
    const wave = self.loadWave(taskWaveId);
    if (wave && wave.status === "active") {
      return wave.waveId;
    }
  }
  for (const wave of self.waves.values()) {
    if (wave.status === "active" && wave.taskIds.includes(taskId)) {
      return wave.waveId;
    }
  }
  if (self.durableStore) {
    for (const wave of self.durableStore.listWaves(["active"])) {
      if (wave.taskIds.includes(taskId)) {
        self.waves.set(wave.waveId, { ...wave, taskIds: [...wave.taskIds] });
        return wave.waveId;
      }
    }
  }
  return undefined;
}

export function markPendingVerify(
  self: TaskSupervisor,
  taskId: string,
  waveId: string,
): void {
  const existing = self.pendingVerifyTimers.get(taskId);
  if (existing) {
    clearTimeout(existing.timer);
  }
  const timer = setTimeout(() => {
    const current = self.pendingVerifyTimers.get(taskId);
    if (!current || current.timer !== timer) {
      return;
    }
    self.pendingVerifyTimers.delete(taskId);
    self.maybeSettleWave(waveId);
  }, self.pendingVerifyTimeoutMs);
  timer.unref?.();
  self.pendingVerifyTimers.set(taskId, { waveId, timer });
}

export function hasPendingVerifyForWave(
  self: TaskSupervisor,
  waveId: string,
): boolean {
  for (const entry of self.pendingVerifyTimers.values()) {
    if (entry.waveId === waveId) {
      return true;
    }
  }
  return false;
}

export function maybeSettleWave(
  self: TaskSupervisor,
  waveId: string,
): DurableWaveRecord | undefined {
  if (self.cancellingWaves.has(waveId)) {
    return undefined;
  }
  const wave = self.loadWave(waveId);
  if (wave?.status !== "active") {
    return undefined;
  }
  if (self.hasPendingVerifyForWave(waveId)) {
    return undefined;
  }

  let completedCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let interruptedCount = 0;
  for (const taskId of wave.taskIds) {
    const record = self.getTask(taskId);
    if (!record || !TERMINAL_TASK_STATUSES.has(record.status)) {
      return undefined;
    }
    if (record.status === "completed" && record.receipt?.verification?.passed === false) {
      failedCount += 1;
    } else if (record.status === "completed") {
      completedCount += 1;
    } else if (record.status === "failed") {
      failedCount += 1;
    } else if (record.status === "cancelled") {
      cancelledCount += 1;
    } else if (record.status === "interrupted") {
      interruptedCount += 1;
    }
  }

  const total = wave.taskIds.length;
  let nextStatus: WaveStatus;
  if (total > 0 && completedCount === total) {
    nextStatus = "completed";
  } else if (total > 0 && cancelledCount === total) {
    nextStatus = "cancelled";
  } else if (interruptedCount > 0 && failedCount === 0) {
    nextStatus = "interrupted";
  } else {
    nextStatus = "partial_failed";
  }

  const now = new Date().toISOString();
  wave.status = nextStatus;
  wave.updatedAt = now;
  wave.settledAt = now;
  self.waves.set(waveId, { ...wave, taskIds: [...wave.taskIds] });
  self.durableStore?.updateWaveStatus(waveId, nextStatus, { settledAt: now, updatedAt: now });
  self.emitWaveSettledEvent(wave, {
    completedCount,
    failedCount,
    cancelledCount,
    interruptedCount,
    timestamp: now,
  });
  return { ...wave, taskIds: [...wave.taskIds] };
}

export function emitWaveSettledEvent(
  self: TaskSupervisor,
  wave: DurableWaveRecord,
  counts: {
      completedCount: number;
      failedCount: number;
      cancelledCount: number;
      interruptedCount: number;
      timestamp: string;
    },
): void {
  const startMs = Date.parse(wave.createdAt);
  const endMs = Date.parse(counts.timestamp);
  const durationMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
  const event: WaveSettledEvent = {
    type: "wave_settled",
    waveId: wave.waveId,
    wakeMode: wave.wakeMode,
    status: wave.status,
    ...(wave.goal !== undefined ? { goal: wave.goal } : {}),
    taskIds: [...wave.taskIds],
    completedCount: counts.completedCount,
    failedCount: counts.failedCount,
    cancelledCount: counts.cancelledCount,
    interruptedCount: counts.interruptedCount,
    durationMs,
    timestamp: counts.timestamp,
  };
  self.bus.emit(event);
}
