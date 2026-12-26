import fs from "node:fs";
import path from "node:path";
import {
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerTaskSpec,
  type WorktreeMergeResult,
  type WorktreeState,
  type WorktreeSummary,
} from "@pa/protocol";
import {
  branchExists,
  deleteWorktreeBranch,
  getGitHeadSha,
  getWorktreeStatus,
  inferManagedBranch,
  listGitWorktrees,
  mergeWorktreeBranch,
  pruneOrphanWorktrees,
  type PruneOrphanWorktreesOptions,
  type PruneOrphanWorktreesResult,
  safeRealpath,
} from "./git-worktree.js";
import {
  durableRecordToTaskRecord,
  inferRepoRootFromWorktreePath,
  parseSpecJson,
} from "./supervisor-config.js";
import type {
  CleanupWorktreeOptions,
  DiscardWorktreeOptions,
  DiscardWorktreeResult,
  InternalTaskState,
  MergeWorktreeOptions,
  ResolvedWorktreeInfo,
  TaskRecord,
} from "./supervisor-types.js";
import type { TaskSupervisor } from "./supervisor.js";

export function resolveTaskWorktreeInfo(
  self: TaskSupervisor,
  taskId: string,
): ResolvedWorktreeInfo | undefined {
  const state = self.tasks.get(taskId);
  const persisted = self.durableStore?.getTask(taskId);
  const persistedRecord = persisted ? durableRecordToTaskRecord(persisted) : undefined;
  const spec = state?.spec ?? parseSpecJson(persisted?.specJson);
  const record = state?.record ?? persistedRecord;
  if (!record) {
    return undefined;
  }

  const worktreePath =
    state?.worktree?.worktreePath ?? record.worktreePath ?? persistedRecord?.worktreePath;
  const repoRoot =
    state?.worktree?.repoRoot ??
    record.repoRoot ??
    persistedRecord?.repoRoot ??
    spec?.repoRoot ??
    inferRepoRootFromWorktreePath(worktreePath);
  const branch =
    state?.worktree?.branch ??
    record.worktreeBranch ??
    persistedRecord?.worktreeBranch ??
    (repoRoot && worktreePath ? inferManagedBranch(repoRoot, worktreePath) : undefined);

  return {
    taskId: record.taskId,
    goal: record.goal,
    status: record.status,
    repoRoot,
    worktreePath,
    branch,
    workspaceId:
      state?.worktree?.workspaceId ??
      record.worktreeWorkspaceId ??
      persistedRecord?.worktreeWorkspaceId,
    baseRef: record.worktreeBaseRef ?? persistedRecord?.worktreeBaseRef,
    worktreeState: record.worktreeState ?? persistedRecord?.worktreeState,
    mergedCommit: record.worktreeMergedCommit ?? persistedRecord?.worktreeMergedCommit,
    spec,
    receipt: record.receipt ?? persistedRecord?.receipt,
    updatedAt: record.updatedAt,
  };
}

export function applyWorktreeStatePatch(
  self: TaskSupervisor,
  taskId: string,
  patch: {
      worktreeState?: WorktreeState;
      worktreeMergedCommit?: string;
      clearLiveWorktree?: boolean;
      receiptState?: WorktreeState;
    },
): void {
  const state = self.tasks.get(taskId);
  const now = new Date().toISOString();
  let updatedReceiptJson: string | undefined;

  if (state) {
    if (patch.clearLiveWorktree) {
      state.worktree = undefined;
    }
    if (patch.worktreeState !== undefined) {
      state.record.worktreeState = patch.worktreeState;
    }
    if (patch.worktreeMergedCommit !== undefined) {
      state.record.worktreeMergedCommit = patch.worktreeMergedCommit;
    }
    if (patch.receiptState && state.record.receipt?.worktree) {
      state.record.receipt = {
        ...state.record.receipt,
        worktree: {
          ...state.record.receipt.worktree,
          state: patch.receiptState,
        },
      };
      updatedReceiptJson = JSON.stringify(state.record.receipt);
    }
    state.record.updatedAt = now;
  }

  if (!updatedReceiptJson && patch.receiptState && self.durableStore) {
    const persisted = self.durableStore.getTask(taskId);
    if (persisted?.receiptJson) {
      try {
        const parsed = WorkerDoneReceiptSchema.safeParse(JSON.parse(persisted.receiptJson));
        if (parsed.success && parsed.data.worktree) {
          updatedReceiptJson = JSON.stringify({
            ...parsed.data,
            worktree: {
              ...parsed.data.worktree,
              state: patch.receiptState,
            },
          });
        }
      } catch {
        // Ignore malformed persisted receipt JSON.
      }
    }
  }

  self.durableStore?.updateWorktreeState(taskId, {
    worktreeState: patch.worktreeState,
    worktreeMergedCommit: patch.worktreeMergedCommit,
    receiptJson: updatedReceiptJson,
    updatedAt: now,
  });
}

export async function cleanupWorktree(
  self: TaskSupervisor,
  taskId: string,
  opts: CleanupWorktreeOptions = {},
): Promise<boolean> {
  const initial = self.resolveTaskWorktreeInfo(taskId);
  if (!initial?.repoRoot || !initial.worktreePath) {
    return false;
  }

  return self.withRepoLock(initial.repoRoot, async () => {
    const info = self.resolveTaskWorktreeInfo(taskId);
    if (!info?.repoRoot || !info.worktreePath) {
      return false;
    }
    if (
      !opts.force &&
      (info.worktreeState === "pending_merge" || info.worktreeState === "conflict")
    ) {
      return false;
    }
    const hasLiveWorktree = Boolean(self.tasks.get(taskId)?.worktree);
    const existsOnDisk = fs.existsSync(info.worktreePath);
    if (!hasLiveWorktree && !existsOnDisk) {
      return false;
    }

    await self.removeWorktreeViaAdapter(info.repoRoot, info.worktreePath, info.workspaceId, {
      force: true,
      deleteBranch: true,
      branch: info.branch,
    });

    const nextState: WorktreeState | undefined =
      info.worktreeState === "merged" || info.worktreeState === "discarded"
        ? info.worktreeState
        : "cleaned";
    self.applyWorktreeStatePatch(taskId, {
      worktreeState: nextState,
      clearLiveWorktree: true,
      receiptState: nextState,
    });
    return true;
  });
}

export async function mergeWorktree(
  self: TaskSupervisor,
  taskId: string,
  opts: MergeWorktreeOptions = {},
): Promise<WorktreeMergeResult> {
  const initial = self.resolveTaskWorktreeInfo(taskId);
  if (!initial?.repoRoot || (!initial.worktreePath && !initial.branch)) {
    return {
      taskId,
      ok: false,
      status: "missing_worktree",
      conflictedFiles: [],
      cleaned: false,
      message: `Task "${taskId}" has no worktree to merge`,
    };
  }

  return self.withRepoLock(initial.repoRoot, async () => {
    const info = self.resolveTaskWorktreeInfo(taskId);
    if (!info?.repoRoot || (!info.worktreePath && !info.branch)) {
      return {
        taskId,
        ok: false,
        status: "missing_worktree",
        conflictedFiles: [],
        cleaned: false,
        message: `Task "${taskId}" has no worktree to merge`,
      };
    }

    if (info.worktreeState === "merged") {
      return {
        taskId,
        ok: true,
        status: "merged",
        repoRoot: info.repoRoot,
        worktreePath: info.worktreePath,
        branch: info.branch,
        commitSha: info.mergedCommit,
        conflictedFiles: [],
        cleaned: !info.worktreePath || !fs.existsSync(info.worktreePath),
        message: `Worktree for task "${taskId}" was already merged`,
      };
    }

    if (info.worktreeState === "discarded") {
      return {
        taskId,
        ok: false,
        status: "missing_worktree",
        repoRoot: info.repoRoot,
        worktreePath: info.worktreePath,
        branch: info.branch,
        conflictedFiles: [],
        cleaned: true,
        message: `Worktree for task "${taskId}" was already discarded`,
      };
    }

    const branch =
      info.branch ??
      (info.worktreePath ? inferManagedBranch(info.repoRoot, info.worktreePath) : undefined);
    if (!branch) {
      return {
        taskId,
        ok: false,
        status: "missing_worktree",
        repoRoot: info.repoRoot,
        worktreePath: info.worktreePath,
        conflictedFiles: [],
        cleaned: false,
        message: `Task "${taskId}" has no worktree branch to merge`,
      };
    }

    const wtExists = info.worktreePath ? fs.existsSync(info.worktreePath) : false;
    const brExists = await branchExists(info.repoRoot, branch);
    if (!wtExists && !brExists) {
      return {
        taskId,
        ok: false,
        status: "missing_worktree",
        repoRoot: info.repoRoot,
        worktreePath: info.worktreePath,
        branch,
        conflictedFiles: [],
        cleaned: false,
        message: `Worktree and branch "${branch}" for task "${taskId}" are missing`,
      };
    }

    const strategy = opts.strategy ?? info.spec?.mergeStrategy ?? self.defaultMergeStrategy;
    const mergeResult = await mergeWorktreeBranch({
      repoRoot: info.repoRoot,
      worktreePath: info.worktreePath,
      branch,
      baseRef: info.baseRef,
      taskId,
      goal: info.goal,
      strategy,
    });

    const shouldCleanup = opts.cleanup !== false;
    let cleaned = false;

    if (mergeResult.status === "merged") {
      if (shouldCleanup) {
        try {
          if (info.worktreePath && fs.existsSync(info.worktreePath)) {
            await self.removeWorktreeViaAdapter(
              info.repoRoot,
              info.worktreePath,
              info.workspaceId,
              {
                force: true,
                deleteBranch: true,
                branch,
              },
            );
          } else {
            await deleteWorktreeBranch(info.repoRoot, info.worktreePath ?? "", branch);
          }
          cleaned = true;
        } catch {
          cleaned = false;
        }
      }
      self.applyWorktreeStatePatch(taskId, {
        worktreeState: "merged",
        worktreeMergedCommit: mergeResult.commitSha,
        clearLiveWorktree: cleaned,
        receiptState: "merged",
      });
    } else if (mergeResult.status === "no_changes") {
      if (shouldCleanup) {
        try {
          if (info.worktreePath && fs.existsSync(info.worktreePath)) {
            await self.removeWorktreeViaAdapter(
              info.repoRoot,
              info.worktreePath,
              info.workspaceId,
              {
                force: true,
                deleteBranch: true,
                branch,
              },
            );
          } else {
            await deleteWorktreeBranch(info.repoRoot, info.worktreePath ?? "", branch);
          }
          cleaned = true;
        } catch {
          cleaned = false;
        }
      }
      if (cleaned) {
        self.applyWorktreeStatePatch(taskId, {
          worktreeState: "cleaned",
          clearLiveWorktree: true,
          receiptState: "cleaned",
        });
      }
    } else if (mergeResult.status === "conflict") {
      self.applyWorktreeStatePatch(taskId, {
        worktreeState: "conflict",
        receiptState: "conflict",
      });
    } else if (mergeResult.status === "dirty_main_repo") {
      self.applyWorktreeStatePatch(taskId, {
        worktreeState: "pending_merge",
        receiptState: "pending_merge",
      });
    }

    return { ...mergeResult, cleaned };
  });
}

export async function discardWorktree(
  self: TaskSupervisor,
  taskId: string,
  opts: DiscardWorktreeOptions = {},
): Promise<DiscardWorktreeResult> {
  const initial = self.resolveTaskWorktreeInfo(taskId);
  if (!initial) {
    return {
      taskId,
      ok: false,
      status: "missing_worktree",
      message: `Unknown task "${taskId}"`,
    };
  }
  if (!initial.repoRoot) {
    if (initial.worktreeState === "discarded") {
      return {
        taskId,
        ok: true,
        status: "already_discarded",
        message: `Worktree for task "${taskId}" was already discarded`,
      };
    }
    if (initial.worktreeState === "merged") {
      return {
        taskId,
        ok: false,
        status: "already_merged",
        message: `Worktree for task "${taskId}" was already merged`,
      };
    }
    return {
      taskId,
      ok: false,
      status: "missing_worktree",
      message: `Task "${taskId}" has no worktree repository root`,
    };
  }

  return self.withRepoLock(initial.repoRoot, async () => {
    const info = self.resolveTaskWorktreeInfo(taskId);
    if (!info?.repoRoot) {
      return {
        taskId,
        ok: false,
        status: "missing_worktree",
        message: `Task "${taskId}" has no worktree`,
      };
    }

    if (info.worktreeState === "discarded") {
      return {
        taskId,
        ok: true,
        status: "already_discarded",
        message: `Worktree for task "${taskId}" was already discarded`,
      };
    }

    if (info.worktreeState === "merged" && !opts.force) {
      return {
        taskId,
        ok: false,
        status: "already_merged",
        message: `Worktree for task "${taskId}" was already merged`,
      };
    }

    const branch =
      info.branch ??
      (info.worktreePath ? inferManagedBranch(info.repoRoot, info.worktreePath) : undefined);
    const wtExists = info.worktreePath ? fs.existsSync(info.worktreePath) : false;
    const brExists = branch ? await branchExists(info.repoRoot, branch) : false;
    if (!wtExists && !brExists) {
      const shouldConverge =
        opts.force === true ||
        info.worktreeState === "active" ||
        info.worktreeState === "pending_merge" ||
        info.worktreeState === "conflict";
      if (shouldConverge) {
        self.applyWorktreeStatePatch(taskId, {
          worktreeState: "discarded",
          clearLiveWorktree: true,
          receiptState: "discarded",
        });
        return {
          taskId,
          ok: true,
          status: "discarded",
          message: `Worktree and branch for task "${taskId}" are already gone; marked as discarded`,
        };
      }
      return {
        taskId,
        ok: false,
        status: "missing_worktree",
        message: `Worktree for task "${taskId}" does not exist`,
      };
    }

    try {
      if (info.worktreePath && wtExists) {
        await self.removeWorktreeViaAdapter(info.repoRoot, info.worktreePath, info.workspaceId, {
          force: true,
          deleteBranch: true,
          branch,
        });
      } else if (branch) {
        await deleteWorktreeBranch(info.repoRoot, info.worktreePath ?? "", branch);
      }

      self.applyWorktreeStatePatch(taskId, {
        worktreeState: "discarded",
        clearLiveWorktree: true,
        receiptState: "discarded",
      });

      return {
        taskId,
        ok: true,
        status: "discarded",
        message: `Discarded worktree for task "${taskId}"`,
      };
    } catch (err) {
      return {
        taskId,
        ok: false,
        status: "error",
        message: `Failed to discard worktree: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  });
}

export async function listWorktrees(
  self: TaskSupervisor,
  repoRoot?: string,
): Promise<WorktreeSummary[]> {
  const taskByPath = new Map<string, TaskRecord>();
  const roots = new Set<string>();
  const normalizedFilter = repoRoot ? safeRealpath(path.resolve(repoRoot)) : undefined;

  if (normalizedFilter) {
    roots.add(path.resolve(repoRoot as string));
  }

  const collectTask = (rec: TaskRecord) => {
    if (!rec.worktreePath) {
      return;
    }
    const inferredRoot = rec.repoRoot ?? inferRepoRootFromWorktreePath(rec.worktreePath);
    if (normalizedFilter && inferredRoot) {
      if (safeRealpath(path.resolve(inferredRoot)) !== normalizedFilter) {
        return;
      }
    } else if (normalizedFilter && !inferredRoot) {
      return;
    }
    if (!normalizedFilter && inferredRoot) {
      roots.add(path.resolve(inferredRoot));
    }
    taskByPath.set(safeRealpath(rec.worktreePath), rec);
  };

  if (self.durableStore) {
    for (const persisted of self.durableStore.listTasksWithWorktree()) {
      collectTask(durableRecordToTaskRecord(persisted));
    }
  }
  for (const state of self.tasks.values()) {
    collectTask(state.record);
  }

  const summaries: WorktreeSummary[] = [];
  const seenPaths = new Set<string>();

  for (const root of roots) {
    if (!fs.existsSync(root)) {
      continue;
    }
    let mainHead: string | undefined;
    let entries: Awaited<ReturnType<typeof listGitWorktrees>> = [];
    try {
      mainHead = await getGitHeadSha(root);
      entries = await listGitWorktrees(root);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.managed) {
        continue;
      }
      const realKey = safeRealpath(entry.worktreePath);
      seenPaths.add(realKey);
      const matched = taskByPath.get(realKey);
      let dirty = false;
      let aheadCount = 0;
      let changedFilesCount = 0;
      if (fs.existsSync(entry.worktreePath)) {
        try {
          const st = await getWorktreeStatus(
            entry.worktreePath,
            matched?.worktreeBaseRef ?? mainHead,
          );
          dirty = st.dirty;
          aheadCount = st.aheadCount;
          changedFilesCount = st.changedFilesCount;
        } catch {
          // Leave counts at zero if worktree metadata is unreadable.
        }
      }
      summaries.push({
        taskId: matched?.taskId,
        repoRoot: root,
        worktreePath: entry.worktreePath,
        branch: entry.branch ?? matched?.worktreeBranch,
        state: matched?.worktreeState ?? "orphan",
        dirty,
        aheadCount,
        changedFilesCount,
        updatedAt: matched?.updatedAt,
      });
    }
  }

  for (const [realKey, rec] of taskByPath.entries()) {
    if (seenPaths.has(realKey)) {
      continue;
    }
    if (
      rec.worktreeState === "pending_merge" ||
      rec.worktreeState === "conflict" ||
      rec.worktreeState === "active"
    ) {
      const inferredRoot = rec.repoRoot ?? inferRepoRootFromWorktreePath(rec.worktreePath) ?? "";
      summaries.push({
        taskId: rec.taskId,
        repoRoot: inferredRoot,
        worktreePath: rec.worktreePath ?? "",
        branch: rec.worktreeBranch,
        state: rec.worktreeState,
        dirty: false,
        aheadCount: 0,
        changedFilesCount: 0,
        updatedAt: rec.updatedAt,
      });
    }
  }

  summaries.sort((a, b) => {
    if (a.updatedAt && b.updatedAt) {
      return b.updatedAt.localeCompare(a.updatedAt);
    }
    if (a.updatedAt) return -1;
    if (b.updatedAt) return 1;
    return a.worktreePath.localeCompare(b.worktreePath);
  });

  return summaries;
}

export async function pruneWorktrees(
  self: TaskSupervisor,
  repoRoot: string,
  opts: PruneOrphanWorktreesOptions = {},
): Promise<PruneOrphanWorktreesResult> {
  return self.withRepoLock(repoRoot, async () => {
    const protectedPaths = new Set<string>();
    const consider = (rec: TaskRecord) => {
      if (!rec.worktreePath) {
        return;
      }
      const isActiveTask =
        rec.status === "queued" || rec.status === "running" || rec.status === "blocked";
      const isProtectedWorktree =
        rec.worktreeState === "pending_merge" || rec.worktreeState === "conflict";
      if (isActiveTask || isProtectedWorktree) {
        protectedPaths.add(rec.worktreePath);
      }
    };

    if (self.durableStore) {
      for (const persisted of self.durableStore.listTasksWithWorktree()) {
        consider(durableRecordToTaskRecord(persisted));
      }
    }
    for (const state of self.tasks.values()) {
      consider(state.record);
    }

    return pruneOrphanWorktrees(repoRoot, protectedPaths, opts);
  });
}

export async function finalizeCompletedWorktree(
  self: TaskSupervisor,
  spec: WorkerTaskSpec,
  state: InternalTaskState,
  receipt: WorkerDoneReceipt,
): Promise<WorkerDoneReceipt> {
  const worktreePath = state.record.worktreePath;
  if (!worktreePath) {
    return receipt;
  }

  let wtStatus: Awaited<ReturnType<typeof getWorktreeStatus>>;
  try {
    wtStatus = await getWorktreeStatus(worktreePath, state.record.worktreeBaseRef);
  } catch {
    return receipt;
  }

  let updatedReceipt: WorkerDoneReceipt = {
    ...receipt,
    worktree: receipt.worktree ?? {
      path: worktreePath,
      branch: state.record.worktreeBranch,
      baseRef: state.record.worktreeBaseRef,
      headSha: wtStatus.headSha,
      dirty: wtStatus.dirty,
      aheadCount: wtStatus.aheadCount,
      state: state.record.worktreeState ?? "active",
    },
  };

  const setReceiptWorktreeState = (nextState: WorktreeState) => {
    updatedReceipt = {
      ...updatedReceipt,
      worktree: updatedReceipt.worktree
        ? { ...updatedReceipt.worktree, state: nextState }
        : undefined,
    };
    state.record.receipt = updatedReceipt;
  };

  if (!wtStatus.dirty && wtStatus.aheadCount === 0) {
    try {
      await self.cleanupWorktree(spec.taskId, { force: true });
      state.record.worktreeState = "cleaned";
      setReceiptWorktreeState("cleaned");
    } catch {
      // Ignore cleanup errors on task exit; keep existing state.
    }
    state.record.updatedAt = new Date().toISOString();
    self.persistTask(state.record, { receiptJson: JSON.stringify(updatedReceipt) });
    return updatedReceipt;
  }

  const shouldAutoMerge = spec.autoMerge ?? self.worktreeAutoMerge;
  if (shouldAutoMerge) {
    const strategy = spec.mergeStrategy ?? self.defaultMergeStrategy;
    const mergeRes = await self.mergeWorktree(spec.taskId, { strategy });
    let nextState: WorktreeState = "pending_merge";
    if (mergeRes.status === "merged") {
      nextState = "merged";
      state.record.worktreeMergedCommit = mergeRes.commitSha;
    } else if (mergeRes.status === "no_changes") {
      nextState = mergeRes.cleaned ? "cleaned" : "pending_merge";
    } else if (mergeRes.status === "conflict") {
      nextState = "conflict";
    } else if (mergeRes.status === "dirty_main_repo") {
      nextState = "pending_merge";
    }
    state.record.worktreeState = nextState;
    setReceiptWorktreeState(nextState);
    state.record.updatedAt = new Date().toISOString();
    self.persistTask(state.record, { receiptJson: JSON.stringify(updatedReceipt) });
    return updatedReceipt;
  }

  state.record.worktreeState = "pending_merge";
  setReceiptWorktreeState("pending_merge");
  state.record.updatedAt = new Date().toISOString();
  self.persistTask(state.record, { receiptJson: JSON.stringify(updatedReceipt) });
  return updatedReceipt;
}

export async function maybeCleanupWorktreeOnExit(
  self: TaskSupervisor,
  taskId: string,
): Promise<void> {
  if (!self.cleanupWorktreeOnExit) {
    return;
  }
  try {
    await self.cleanupWorktree(taskId);
  } catch {
    // Ignore worktree cleanup errors on task exit.
  }
}
