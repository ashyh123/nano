import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { type UndoTransactionRecord, UndoTransactionRecordSchema } from "@pa/protocol";
import type { DurableTaskStore } from "./durable-store.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_UNDO_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_UNDO_CHECKPOINT_ROOT = path.join(os.homedir(), ".pa-checkpoints");

export interface UndoLedgerOptions {
  store?: DurableTaskStore;
  checkpointRoot?: string;
  defaultTtlMs?: number;
}

export interface UndoTaskError {
  txId: string;
  targetPath: string;
  message: string;
}

export interface UndoTaskResult {
  taskId: string;
  revertedCount: number;
  restoredPaths: string[];
  errors: UndoTaskError[];
}

export interface PruneExpiredUndoError {
  txId: string;
  snapshotPath: string;
  message: string;
}

export interface PruneExpiredUndoResult {
  prunedCount: number;
  removedTxIds: string[];
  removedSnapshotPaths: string[];
  errors: PruneExpiredUndoError[];
}

function sanitizeSegment(input: string): string {
  const sanitized = input.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return sanitized.length > 0 ? sanitized.slice(0, 80) : "task";
}

function toIsoString(value?: Date | string | number): string {
  if (value === undefined) {
    return new Date().toISOString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "number") {
    return new Date(value).toISOString();
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
}

function isPathStrictlyInside(candidate: string, root: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedRoot = path.resolve(root);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function copyWithApfsCloneFallback(src: string, dest: string): Promise<void> {
  if (process.platform === "darwin") {
    try {
      await execFileAsync("cp", ["-cR", src, dest]);
      return;
    } catch {
      fs.rmSync(dest, { recursive: true, force: true });
    }
  }
  fs.cpSync(src, dest, { recursive: true, preserveTimestamps: true, force: true });
}

function restorePathFromSnapshot(snapshotPath: string, targetPath: string): void {
  const snapStat = fs.lstatSync(snapshotPath);
  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true });

  const suffix = crypto.randomUUID().slice(0, 8);
  const tempPath = path.join(parentDir, `.${path.basename(targetPath)}.pa-restore-${suffix}`);
  const backupPath = path.join(parentDir, `.${path.basename(targetPath)}.pa-bak-${suffix}`);

  fs.rmSync(tempPath, { recursive: true, force: true });
  fs.cpSync(snapshotPath, tempPath, {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
    force: true,
  });

  const targetExists = fs.existsSync(targetPath);
  let targetIsDir = false;
  if (targetExists) {
    targetIsDir = fs.lstatSync(targetPath).isDirectory();
  }

  if (snapStat.isDirectory() || targetIsDir) {
    let movedToBackup = false;
    try {
      if (targetExists) {
        fs.renameSync(targetPath, backupPath);
        movedToBackup = true;
      }
      fs.renameSync(tempPath, targetPath);
      if (movedToBackup) {
        fs.rmSync(backupPath, { recursive: true, force: true });
      }
    } catch (err) {
      fs.rmSync(tempPath, { recursive: true, force: true });
      if (movedToBackup && !fs.existsSync(targetPath) && fs.existsSync(backupPath)) {
        fs.renameSync(backupPath, targetPath);
      }
      throw err;
    }
    return;
  }

  try {
    fs.renameSync(tempPath, targetPath);
  } catch (err) {
    fs.rmSync(tempPath, { recursive: true, force: true });
    throw err;
  }
}

export class UndoLedger {
  private readonly store?: DurableTaskStore;
  readonly checkpointRoot: string;
  private readonly defaultTtlMs: number;
  private readonly memoryRecords: UndoTransactionRecord[] = [];

  constructor(options: UndoLedgerOptions = {}) {
    this.store = options.store;
    this.checkpointRoot = path.resolve(options.checkpointRoot ?? DEFAULT_UNDO_CHECKPOINT_ROOT);
    this.defaultTtlMs =
      options.defaultTtlMs && options.defaultTtlMs > 0 ? options.defaultTtlMs : DEFAULT_UNDO_TTL_MS;
  }

  async createApfsCheckpoint(
    taskId: string,
    targetPath: string,
    ttlMs?: number,
  ): Promise<UndoTransactionRecord> {
    const resolvedTarget = path.resolve(targetPath);
    if (!fs.existsSync(resolvedTarget)) {
      throw new Error(
        `Cannot create undo checkpoint: target path does not exist: ${resolvedTarget}`,
      );
    }

    const txId = `undo-${crypto.randomUUID()}`;
    const effectiveTtlMs = ttlMs !== undefined && ttlMs > 0 ? ttlMs : this.defaultTtlMs;
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + effectiveTtlMs).toISOString();

    const txDir = path.join(this.checkpointRoot, sanitizeSegment(taskId), txId);
    fs.mkdirSync(txDir, { recursive: true });
    const snapshotPath = path.join(txDir, path.basename(resolvedTarget) || "snapshot");

    try {
      await copyWithApfsCloneFallback(resolvedTarget, snapshotPath);
    } catch (err) {
      fs.rmSync(txDir, { recursive: true, force: true });
      throw err;
    }

    const record: UndoTransactionRecord = UndoTransactionRecordSchema.parse({
      txId,
      taskId,
      kind: "apfs_clone",
      targetPath: resolvedTarget,
      snapshotPath,
      createdAt,
      expiresAt,
    });

    return this.recordTransaction(record);
  }

  recordTransaction(record: UndoTransactionRecord): UndoTransactionRecord {
    const parsed = UndoTransactionRecordSchema.parse(record);
    if (this.store) {
      return this.store.insertUndoTransaction(parsed);
    }
    const existingIdx = this.memoryRecords.findIndex((r) => r.txId === parsed.txId);
    if (existingIdx !== -1) {
      this.memoryRecords[existingIdx] = parsed;
    } else {
      this.memoryRecords.push(parsed);
    }
    return { ...parsed };
  }

  listByTask(taskId: string): UndoTransactionRecord[] {
    if (this.store) {
      return this.store.listUndoByTask(taskId);
    }
    return this.memoryRecords
      .map((rec, idx) => ({ rec, idx }))
      .filter((entry) => entry.rec.taskId === taskId)
      .sort((a, b) => {
        const cmp = b.rec.createdAt.localeCompare(a.rec.createdAt);
        return cmp !== 0 ? cmp : b.idx - a.idx;
      })
      .map((entry) => ({ ...entry.rec }));
  }

  listRecent(limit = 20): UndoTransactionRecord[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    if (this.store) {
      return this.store.listRecentUndo(safeLimit);
    }
    return this.memoryRecords
      .map((rec, idx) => ({ rec, idx }))
      .sort((a, b) => {
        const cmp = b.rec.createdAt.localeCompare(a.rec.createdAt);
        return cmp !== 0 ? cmp : b.idx - a.idx;
      })
      .slice(0, safeLimit)
      .map((entry) => ({ ...entry.rec }));
  }

  pruneExpired(now?: Date | string | number): PruneExpiredUndoResult {
    const nowIso = toIsoString(now);
    let expired: UndoTransactionRecord[];

    if (this.store) {
      expired = this.store.pruneExpiredUndo(nowIso);
    } else {
      expired = [];
      const kept: UndoTransactionRecord[] = [];
      for (const rec of this.memoryRecords) {
        if (rec.expiresAt <= nowIso) {
          expired.push(rec);
        } else {
          kept.push(rec);
        }
      }
      this.memoryRecords.length = 0;
      this.memoryRecords.push(...kept);
    }

    const removedTxIds: string[] = [];
    const removedSnapshotPaths: string[] = [];
    const errors: PruneExpiredUndoError[] = [];

    for (const rec of expired) {
      removedTxIds.push(rec.txId);
      const snapshotPath = path.resolve(rec.snapshotPath);
      const txDir = path.dirname(snapshotPath);
      const cleanupTarget =
        isPathStrictlyInside(txDir, this.checkpointRoot) && path.basename(txDir) === rec.txId
          ? txDir
          : isPathStrictlyInside(snapshotPath, this.checkpointRoot)
            ? snapshotPath
            : undefined;

      if (!cleanupTarget) {
        continue;
      }

      try {
        if (fs.existsSync(cleanupTarget)) {
          fs.rmSync(cleanupTarget, { recursive: true, force: true });
          removedSnapshotPaths.push(rec.snapshotPath);
        }
        const taskDir = path.dirname(cleanupTarget);
        if (
          isPathStrictlyInside(taskDir, this.checkpointRoot) &&
          fs.existsSync(taskDir) &&
          fs.readdirSync(taskDir).length === 0
        ) {
          fs.rmdirSync(taskDir);
        }
      } catch (err) {
        errors.push({
          txId: rec.txId,
          snapshotPath: rec.snapshotPath,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      prunedCount: expired.length,
      removedTxIds,
      removedSnapshotPaths,
      errors,
    };
  }

  async undoTask(taskId: string): Promise<UndoTaskResult> {
    const records = this.listByTask(taskId).filter((rec) => !rec.revertedAt);
    let revertedCount = 0;
    const restoredPaths: string[] = [];
    const errors: UndoTaskError[] = [];

    for (const rec of records) {
      try {
        if (!fs.existsSync(rec.snapshotPath)) {
          errors.push({
            txId: rec.txId,
            targetPath: rec.targetPath,
            message: `Snapshot path does not exist: ${rec.snapshotPath}`,
          });
          continue;
        }
        restorePathFromSnapshot(rec.snapshotPath, rec.targetPath);
        const revertedAt = new Date().toISOString();
        if (this.store) {
          this.store.markUndoReverted(rec.txId, revertedAt);
        } else {
          const memRec = this.memoryRecords.find((r) => r.txId === rec.txId);
          if (memRec) {
            memRec.revertedAt = revertedAt;
          }
        }
        revertedCount += 1;
        restoredPaths.push(rec.targetPath);
      } catch (err) {
        errors.push({
          txId: rec.txId,
          targetPath: rec.targetPath,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      taskId,
      revertedCount,
      restoredPaths,
      errors,
    };
  }
}
