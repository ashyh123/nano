import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { WorktreeMergeResult, WorktreeMergeStrategy } from "@pa/protocol";

const execFileAsync = promisify(execFile);

const DEFAULT_PRUNE_MIN_AGE_MS = 10 * 60 * 1000;
const FALLBACK_GIT_NAME = "Nano PA";
const FALLBACK_GIT_EMAIL = "nano-pa@local";
const IN_PROGRESS_GIT_MARKERS = ["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD"] as const;

export interface WorktreeInfo {
  repoRoot: string;
  worktreePath: string;
  branch: string;
}

export interface RemoveWorktreeOptions {
  force?: boolean;
  deleteBranch?: boolean;
  branch?: string;
}

export interface WorktreeStatus {
  dirty: boolean;
  aheadCount: number;
  headSha: string;
  changedFilesCount: number;
}

export interface PrepareWorktreeResult {
  autoCommitted: boolean;
  headSha?: string;
}

export interface MergeWorktreeBranchInput {
  repoRoot: string;
  worktreePath?: string;
  branch: string;
  baseRef?: string;
  taskId: string;
  goal: string;
  strategy?: WorktreeMergeStrategy;
}

export interface GitWorktreeEntry {
  worktreePath: string;
  headSha?: string;
  branch?: string;
  bare?: boolean;
  detached?: boolean;
  prunable?: boolean;
  managed: boolean;
  registered: boolean;
}

export interface PruneOrphanWorktreesOptions {
  force?: boolean;
  minAgeMs?: number;
}

export interface PruneOrphanWorktreesResult {
  pruned: string[];
  skippedDirty: string[];
}

interface ExecErrorLike {
  code?: number | string;
  stdout?: string;
  stderr?: string;
  message?: string;
}

async function gitExec(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; maxBuffer?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync("git", args, {
    encoding: "utf8",
    maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
    ...(options.env ? { env: options.env } : {}),
  });
  return { stdout: res.stdout, stderr: res.stderr };
}

function formatGitError(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as ExecErrorLike;
    const stderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
    if (stderr.length > 0) {
      return stderr;
    }
    const stdout = typeof e.stdout === "string" ? e.stdout.trim() : "";
    if (stdout.length > 0) {
      return stdout;
    }
    if (typeof e.message === "string" && e.message.trim().length > 0) {
      return e.message.trim();
    }
  }
  return String(err);
}

export function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function inferManagedBranch(repoRoot: string, worktreePath: string): string | undefined {
  const resolvedRoot = safeRealpath(repoRoot);
  const managedDir = path.join(resolvedRoot, ".pa-worktrees");
  const resolvedWorktree = safeRealpath(worktreePath);
  if (path.dirname(resolvedWorktree) === managedDir) {
    const base = path.basename(resolvedWorktree);
    if (base.length > 0) {
      return `pa/${base}`;
    }
  }
  const unresolvedManagedDir = path.join(path.resolve(repoRoot), ".pa-worktrees");
  const unresolvedWorktree = path.resolve(worktreePath);
  if (path.dirname(unresolvedWorktree) === unresolvedManagedDir) {
    const base = path.basename(unresolvedWorktree);
    if (base.length > 0) {
      return `pa/${base}`;
    }
  }
  return undefined;
}

function isManagedWorktreePath(repoRoot: string, candidatePath: string): boolean {
  const managedReal = path.join(safeRealpath(repoRoot), ".pa-worktrees");
  const candidateReal = safeRealpath(candidatePath);
  if (path.dirname(candidateReal) === managedReal) {
    return true;
  }
  const managedResolved = path.join(path.resolve(repoRoot), ".pa-worktrees");
  const candidateResolved = path.resolve(candidatePath);
  return path.dirname(candidateResolved) === managedResolved;
}

async function hasGitConfig(cwd: string, key: string): Promise<boolean> {
  try {
    const { stdout } = await gitExec(["-C", cwd, "config", "--get", key]);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function getFallbackGitEnv(cwd: string): Promise<NodeJS.ProcessEnv | undefined> {
  const hasConfigName = await hasGitConfig(cwd, "user.name");
  const hasConfigEmail = await hasGitConfig(cwd, "user.email");
  const envAuthorName = process.env.GIT_AUTHOR_NAME?.trim();
  const envAuthorEmail = process.env.GIT_AUTHOR_EMAIL?.trim();
  const envCommitterName = process.env.GIT_COMMITTER_NAME?.trim();
  const envCommitterEmail = process.env.GIT_COMMITTER_EMAIL?.trim();

  const needsAuthorName = !envAuthorName && !hasConfigName;
  const needsAuthorEmail = !envAuthorEmail && !hasConfigEmail;
  const needsCommitterName = !envCommitterName && !hasConfigName;
  const needsCommitterEmail = !envCommitterEmail && !hasConfigEmail;

  if (!needsAuthorName && !needsAuthorEmail && !needsCommitterName && !needsCommitterEmail) {
    return undefined;
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (needsAuthorName) {
    env.GIT_AUTHOR_NAME = FALLBACK_GIT_NAME;
  }
  if (needsAuthorEmail) {
    env.GIT_AUTHOR_EMAIL = FALLBACK_GIT_EMAIL;
  }
  if (needsCommitterName) {
    env.GIT_COMMITTER_NAME = envAuthorName || FALLBACK_GIT_NAME;
  }
  if (needsCommitterEmail) {
    env.GIT_COMMITTER_EMAIL = envAuthorEmail || FALLBACK_GIT_EMAIL;
  }
  return env;
}

function parsePorcelainDirtyPaths(porcelainOutput: string): string[] {
  const paths: string[] = [];
  for (const rawLine of porcelainOutput.split(/\r?\n/)) {
    if (rawLine.length < 4) {
      continue;
    }
    const rest = rawLine.slice(3);
    const arrowIndex = rest.indexOf(" -> ");
    const filePath = arrowIndex >= 0 ? rest.slice(arrowIndex + 4) : rest;
    const trimmed = filePath.trim();
    if (trimmed.length > 0) {
      paths.push(trimmed);
    }
  }
  return paths;
}

function parseMergeTreeConflicts(output: string): string[] {
  const files = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const entryMatch = /^[0-7]{6}\s+[0-9a-fA-F]+\s+[123]\t(.+)$/.exec(rawLine);
    if (entryMatch?.[1]) {
      files.add(entryMatch[1].trim());
      continue;
    }
    const conflictMatch = /^CONFLICT \([^)]*\): .* in (.+)$/.exec(line);
    if (conflictMatch?.[1]) {
      files.add(conflictMatch[1].trim());
    }
  }
  return Array.from(files).sort();
}

function isUnsupportedMergeTreeError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const e = err as ExecErrorLike;
  const combined = `${e.stderr ?? ""}\n${e.stdout ?? ""}\n${e.message ?? ""}`.toLowerCase();
  if (
    combined.includes("unknown option") ||
    combined.includes("unknown switch") ||
    combined.includes("usage: git merge-tree") ||
    combined.includes("too many arguments")
  ) {
    return true;
  }
  return e.code === 129;
}

function formatShortGoal(goal: string, taskId: string): string {
  const normalized = goal.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) {
    return taskId;
  }
  return normalized.length > 72 ? `${normalized.slice(0, 69)}...` : normalized;
}

export function sanitizeWorktreeId(taskId: string): string {
  const sanitized = taskId.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized : "task";
}

export async function getGitHeadSha(repoRoot: string): Promise<string | undefined> {
  try {
    const { stdout } = await gitExec(["-C", path.resolve(repoRoot), "rev-parse", "HEAD"]);
    const sha = stdout.trim();
    return sha.length > 0 ? sha : undefined;
  } catch {
    return undefined;
  }
}

export async function getCurrentBranch(repoRoot: string): Promise<string | undefined> {
  try {
    const { stdout } = await gitExec([
      "-C",
      path.resolve(repoRoot),
      "symbolic-ref",
      "--short",
      "-q",
      "HEAD",
    ]);
    const branch = stdout.trim();
    return branch.length > 0 ? branch : undefined;
  } catch {
    return undefined;
  }
}

export async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  try {
    await gitExec([
      "-C",
      path.resolve(repoRoot),
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    return true;
  } catch {
    return false;
  }
}

export async function deleteWorktreeBranch(
  repoRoot: string,
  worktreePath: string,
  branch?: string,
): Promise<boolean> {
  const resolvedRoot = path.resolve(repoRoot);
  const targetBranch = branch?.trim() || inferManagedBranch(resolvedRoot, worktreePath);
  if (!targetBranch) {
    return false;
  }
  try {
    await gitExec(["-C", resolvedRoot, "branch", "-D", targetBranch]);
    return true;
  } catch {
    return false;
  }
}

export async function createWorktree(
  repoRoot: string,
  taskId: string,
  baseBranch?: string,
): Promise<WorktreeInfo> {
  const resolvedRoot = path.resolve(repoRoot);
  const safeId = sanitizeWorktreeId(taskId);
  const worktreesDir = path.join(resolvedRoot, ".pa-worktrees");
  const worktreePath = path.join(worktreesDir, safeId);
  const branch = `pa/${safeId}`;

  fs.mkdirSync(worktreesDir, { recursive: true });

  const args = ["-C", resolvedRoot, "worktree", "add", "-b", branch, worktreePath];
  if (baseBranch && baseBranch.trim().length > 0) {
    args.push(baseBranch.trim());
  } else {
    args.push("HEAD");
  }

  await gitExec(args);

  return {
    repoRoot: resolvedRoot,
    worktreePath,
    branch,
  };
}

export async function removeWorktree(
  repoRoot: string,
  worktreePath: string,
  options: RemoveWorktreeOptions = {},
): Promise<void> {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedWorktree = path.resolve(worktreePath);

  const args = ["-C", resolvedRoot, "worktree", "remove"];
  if (options.force !== false) {
    args.push("--force");
  }
  args.push(resolvedWorktree);

  try {
    await gitExec(args);
  } catch (err) {
    if (fs.existsSync(resolvedWorktree)) {
      const msg = formatGitError(err).toLowerCase();
      if (options.force !== false && msg.includes("not a working tree")) {
        fs.rmSync(resolvedWorktree, { recursive: true, force: true });
        await gitExec(["-C", resolvedRoot, "worktree", "prune"]);
      } else {
        throw err;
      }
    } else {
      await gitExec(["-C", resolvedRoot, "worktree", "prune"]);
    }
  }

  if (options.deleteBranch) {
    await deleteWorktreeBranch(resolvedRoot, resolvedWorktree, options.branch);
  }
}

export async function getWorktreeStatus(
  worktreePath: string,
  baseRef?: string,
): Promise<WorktreeStatus> {
  const resolvedPath = path.resolve(worktreePath);
  const { stdout: statusOut } = await gitExec(["-C", resolvedPath, "status", "--porcelain"]);
  const dirtyPaths = parsePorcelainDirtyPaths(statusOut);
  const dirty = dirtyPaths.length > 0;

  const { stdout: headOut } = await gitExec(["-C", resolvedPath, "rev-parse", "HEAD"]);
  const headSha = headOut.trim();

  const changedFiles = new Set<string>(dirtyPaths);
  let aheadCount = 0;
  const trimmedBase = baseRef?.trim();
  if (trimmedBase && trimmedBase.length > 0) {
    try {
      const { stdout: countOut } = await gitExec([
        "-C",
        resolvedPath,
        "rev-list",
        "--count",
        `${trimmedBase}..HEAD`,
      ]);
      const parsed = Number.parseInt(countOut.trim(), 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        aheadCount = parsed;
      }
    } catch {
      aheadCount = 0;
    }

    try {
      const { stdout: diffOut } = await gitExec([
        "-C",
        resolvedPath,
        "diff",
        "--name-only",
        `${trimmedBase}..HEAD`,
      ]);
      for (const line of diffOut.split(/\r?\n/)) {
        const file = line.trim();
        if (file.length > 0) {
          changedFiles.add(file);
        }
      }
    } catch {
      // Keep dirty paths if diff against baseRef fails.
    }
  }

  return {
    dirty,
    aheadCount,
    headSha,
    changedFilesCount: changedFiles.size,
  };
}

export async function prepareWorktreeForMerge(
  worktreePath: string,
  taskId: string,
): Promise<PrepareWorktreeResult> {
  const resolvedPath = path.resolve(worktreePath);
  const { stdout: statusOut } = await gitExec(["-C", resolvedPath, "status", "--porcelain"]);
  const dirty = parsePorcelainDirtyPaths(statusOut).length > 0;
  if (!dirty) {
    return {
      autoCommitted: false,
      headSha: await getGitHeadSha(resolvedPath),
    };
  }

  await gitExec(["-C", resolvedPath, "add", "-A"]);

  let hasStagedChanges = true;
  try {
    await gitExec(["-C", resolvedPath, "diff", "--cached", "--quiet"]);
    hasStagedChanges = false;
  } catch {
    hasStagedChanges = true;
  }

  if (!hasStagedChanges) {
    return {
      autoCommitted: false,
      headSha: await getGitHeadSha(resolvedPath),
    };
  }

  const commitEnv = await getFallbackGitEnv(resolvedPath);
  await gitExec(
    ["-C", resolvedPath, "commit", "-m", `chore(pa): snapshot uncommitted changes for ${taskId}`],
    { env: commitEnv },
  );

  return {
    autoCommitted: true,
    headSha: await getGitHeadSha(resolvedPath),
  };
}

function isUntrackedManagedWorktreesDirLine(rawLine: string): boolean {
  if (!rawLine.startsWith("?? ")) {
    return false;
  }
  const entryPath = rawLine.slice(3).trim();
  return (
    entryPath === ".pa-worktrees" ||
    entryPath === ".pa-worktrees/" ||
    entryPath.startsWith(".pa-worktrees/")
  );
}

async function checkMainRepoGate(
  repoRoot: string,
): Promise<{ clean: true } | { clean: false; reason: string }> {
  const { stdout: statusOut } = await gitExec(["-C", repoRoot, "status", "--porcelain"]);
  const blockingLines = statusOut
    .split(/\r?\n/)
    .filter((line) => line.length > 0 && !isUntrackedManagedWorktreesDirLine(line));
  if (blockingLines.length > 0) {
    return {
      clean: false,
      reason: "Main repository has uncommitted changes; refusing to merge or touch working tree",
    };
  }

  for (const marker of IN_PROGRESS_GIT_MARKERS) {
    try {
      const { stdout } = await gitExec(["-C", repoRoot, "rev-parse", "--git-path", marker]);
      const rawMarkerPath = stdout.trim();
      if (rawMarkerPath.length > 0) {
        const markerPath = path.isAbsolute(rawMarkerPath)
          ? rawMarkerPath
          : path.resolve(repoRoot, rawMarkerPath);
        if (fs.existsSync(markerPath)) {
          return {
            clean: false,
            reason: `Main repository has in-progress git operation (${marker}); refusing to merge`,
          };
        }
      }
    } catch {
      // Ignore if rev-parse cannot resolve marker path.
    }
  }

  return { clean: true };
}

async function collectUnmergedFiles(repoRoot: string): Promise<string[]> {
  try {
    const { stdout } = await gitExec(["-C", repoRoot, "diff", "--name-only", "--diff-filter=U"]);
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .sort();
  } catch {
    return [];
  }
}

async function removeSquashMsgIfPresent(repoRoot: string): Promise<void> {
  try {
    const { stdout } = await gitExec(["-C", repoRoot, "rev-parse", "--git-path", "SQUASH_MSG"]);
    const rawPath = stdout.trim();
    if (!rawPath) return;
    const fullPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(repoRoot, rawPath);
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
  } catch {
    // Ignore cleanup errors for SQUASH_MSG.
  }
}

export async function mergeWorktreeBranch(
  input: MergeWorktreeBranchInput,
): Promise<WorktreeMergeResult> {
  const { taskId, goal, branch } = input;
  const strategy: WorktreeMergeStrategy = input.strategy ?? "squash";
  const resolvedRoot = path.resolve(input.repoRoot);
  const resolvedWorktree = input.worktreePath ? path.resolve(input.worktreePath) : undefined;
  const targetBranch = await getCurrentBranch(resolvedRoot);

  // Hard gate: never stash, never touch main repo working tree when dirty or mid-operation.
  try {
    const gate = await checkMainRepoGate(resolvedRoot);
    if (!gate.clean) {
      return {
        taskId,
        ok: false,
        status: "dirty_main_repo",
        strategy,
        repoRoot: resolvedRoot,
        worktreePath: resolvedWorktree,
        branch,
        targetBranch,
        conflictedFiles: [],
        cleaned: false,
        message: gate.reason,
      };
    }
  } catch (err) {
    return {
      taskId,
      ok: false,
      status: "error",
      strategy,
      repoRoot: resolvedRoot,
      worktreePath: resolvedWorktree,
      branch,
      targetBranch,
      conflictedFiles: [],
      cleaned: false,
      message: `Failed to inspect main repository status: ${formatGitError(err)}`,
    };
  }

  let autoCommitted = false;
  if (resolvedWorktree && fs.existsSync(resolvedWorktree)) {
    try {
      const prepared = await prepareWorktreeForMerge(resolvedWorktree, taskId);
      autoCommitted = prepared.autoCommitted;
    } catch (err) {
      return {
        taskId,
        ok: false,
        status: "error",
        strategy,
        repoRoot: resolvedRoot,
        worktreePath: resolvedWorktree,
        branch,
        targetBranch,
        autoCommitted,
        conflictedFiles: [],
        cleaned: false,
        message: `Failed to snapshot worktree changes: ${formatGitError(err)}`,
      };
    }
  }

  if (!(await branchExists(resolvedRoot, branch))) {
    return {
      taskId,
      ok: false,
      status: "missing_worktree",
      strategy,
      repoRoot: resolvedRoot,
      worktreePath: resolvedWorktree,
      branch,
      targetBranch,
      autoCommitted,
      conflictedFiles: [],
      cleaned: false,
      message: `Branch "${branch}" does not exist`,
    };
  }

  // Check whether the branch has commits ahead of HEAD (and actual tree diff).
  try {
    const { stdout: aheadOut } = await gitExec([
      "-C",
      resolvedRoot,
      "rev-list",
      "--count",
      `HEAD..${branch}`,
    ]);
    const aheadOfHead = Number.parseInt(aheadOut.trim(), 10) || 0;
    if (aheadOfHead === 0) {
      return {
        taskId,
        ok: true,
        status: "no_changes",
        strategy,
        repoRoot: resolvedRoot,
        worktreePath: resolvedWorktree,
        branch,
        targetBranch,
        autoCommitted,
        conflictedFiles: [],
        cleaned: false,
        message: `Branch "${branch}" has no changes ahead of HEAD`,
      };
    }
  } catch (err) {
    return {
      taskId,
      ok: false,
      status: "error",
      strategy,
      repoRoot: resolvedRoot,
      worktreePath: resolvedWorktree,
      branch,
      targetBranch,
      autoCommitted,
      conflictedFiles: [],
      cleaned: false,
      message: `Failed to compare branch "${branch}" against HEAD: ${formatGitError(err)}`,
    };
  }

  // Zero-side-effect conflict dry-run using `git merge-tree --write-tree`.
  try {
    await gitExec(["-C", resolvedRoot, "merge-tree", "--write-tree", "HEAD", branch]);
  } catch (err) {
    if (!isUnsupportedMergeTreeError(err)) {
      const e = err as ExecErrorLike;
      const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
      const conflictedFiles = parseMergeTreeConflicts(combined);
      if (e.code === 1 || conflictedFiles.length > 0) {
        return {
          taskId,
          ok: false,
          status: "conflict",
          strategy,
          repoRoot: resolvedRoot,
          worktreePath: resolvedWorktree,
          branch,
          targetBranch,
          autoCommitted,
          conflictedFiles,
          cleaned: false,
          message:
            conflictedFiles.length > 0
              ? `Merge conflict detected in ${conflictedFiles.join(", ")}`
              : `Merge conflict detected while dry-running ${branch}`,
        };
      }
      return {
        taskId,
        ok: false,
        status: "error",
        strategy,
        repoRoot: resolvedRoot,
        worktreePath: resolvedWorktree,
        branch,
        targetBranch,
        autoCommitted,
        conflictedFiles: [],
        cleaned: false,
        message: `Failed during merge dry-run: ${formatGitError(err)}`,
      };
    }
  }

  const shortGoal = formatShortGoal(goal, taskId);
  const commitEnv = await getFallbackGitEnv(resolvedRoot);

  if (strategy === "squash") {
    try {
      await gitExec(["-C", resolvedRoot, "merge", "--squash", branch]);
    } catch (err) {
      const conflictedFiles = await collectUnmergedFiles(resolvedRoot);
      try {
        await gitExec(["-C", resolvedRoot, "reset", "--merge"]);
      } catch {
        // Best-effort rollback of conflicted squash merge.
      }
      await removeSquashMsgIfPresent(resolvedRoot);
      return {
        taskId,
        ok: false,
        status: conflictedFiles.length > 0 ? "conflict" : "error",
        strategy,
        repoRoot: resolvedRoot,
        worktreePath: resolvedWorktree,
        branch,
        targetBranch,
        autoCommitted,
        conflictedFiles,
        cleaned: false,
        message:
          conflictedFiles.length > 0
            ? `Squash merge conflict in ${conflictedFiles.join(", ")}`
            : `Squash merge failed: ${formatGitError(err)}`,
      };
    }

    let hasStagedDiff = true;
    try {
      await gitExec(["-C", resolvedRoot, "diff", "--cached", "--quiet"]);
      hasStagedDiff = false;
    } catch {
      hasStagedDiff = true;
    }

    if (!hasStagedDiff) {
      await removeSquashMsgIfPresent(resolvedRoot);
      return {
        taskId,
        ok: true,
        status: "no_changes",
        strategy,
        repoRoot: resolvedRoot,
        worktreePath: resolvedWorktree,
        branch,
        targetBranch,
        autoCommitted,
        conflictedFiles: [],
        cleaned: false,
        message: `Squash merge of "${branch}" produced no changes against HEAD`,
      };
    }

    try {
      await gitExec(["-C", resolvedRoot, "commit", "-m", `feat(nano): ${shortGoal} (${taskId})`], {
        env: commitEnv,
      });
      const commitSha = await getGitHeadSha(resolvedRoot);
      return {
        taskId,
        ok: true,
        status: "merged",
        strategy,
        repoRoot: resolvedRoot,
        worktreePath: resolvedWorktree,
        branch,
        targetBranch,
        commitSha,
        autoCommitted,
        conflictedFiles: [],
        cleaned: false,
        message: `Squash-merged "${branch}" into ${targetBranch ?? "HEAD"}`,
      };
    } catch (err) {
      try {
        await gitExec(["-C", resolvedRoot, "reset", "--merge"]);
      } catch {
        // Ignore rollback failure.
      }
      await removeSquashMsgIfPresent(resolvedRoot);
      return {
        taskId,
        ok: false,
        status: "error",
        strategy,
        repoRoot: resolvedRoot,
        worktreePath: resolvedWorktree,
        branch,
        targetBranch,
        autoCommitted,
        conflictedFiles: [],
        cleaned: false,
        message: `Failed to commit squash merge: ${formatGitError(err)}`,
      };
    }
  }

  if (strategy === "ff-only") {
    try {
      await gitExec(["-C", resolvedRoot, "merge", "--ff-only", branch]);
      const commitSha = await getGitHeadSha(resolvedRoot);
      return {
        taskId,
        ok: true,
        status: "merged",
        strategy,
        repoRoot: resolvedRoot,
        worktreePath: resolvedWorktree,
        branch,
        targetBranch,
        commitSha,
        autoCommitted,
        conflictedFiles: [],
        cleaned: false,
        message: `Fast-forward merged "${branch}" into ${targetBranch ?? "HEAD"}`,
      };
    } catch (err) {
      const msg = formatGitError(err);
      const isDiverged = msg.toLowerCase().includes("not possible to fast-forward");
      return {
        taskId,
        ok: false,
        status: isDiverged ? "conflict" : "error",
        strategy,
        repoRoot: resolvedRoot,
        worktreePath: resolvedWorktree,
        branch,
        targetBranch,
        autoCommitted,
        conflictedFiles: [],
        cleaned: false,
        message: `Fast-forward merge failed: ${msg}`,
      };
    }
  }

  // strategy === "merge"
  try {
    await gitExec(
      [
        "-C",
        resolvedRoot,
        "merge",
        "--no-ff",
        "-m",
        `merge(nano): ${shortGoal} (${taskId})`,
        branch,
      ],
      { env: commitEnv },
    );
    const commitSha = await getGitHeadSha(resolvedRoot);
    return {
      taskId,
      ok: true,
      status: "merged",
      strategy,
      repoRoot: resolvedRoot,
      worktreePath: resolvedWorktree,
      branch,
      targetBranch,
      commitSha,
      autoCommitted,
      conflictedFiles: [],
      cleaned: false,
      message: `Merged "${branch}" into ${targetBranch ?? "HEAD"}`,
    };
  } catch (err) {
    const conflictedFiles = await collectUnmergedFiles(resolvedRoot);
    try {
      await gitExec(["-C", resolvedRoot, "merge", "--abort"]);
    } catch {
      // Best-effort abort.
    }
    return {
      taskId,
      ok: false,
      status: conflictedFiles.length > 0 ? "conflict" : "error",
      strategy,
      repoRoot: resolvedRoot,
      worktreePath: resolvedWorktree,
      branch,
      targetBranch,
      autoCommitted,
      conflictedFiles,
      cleaned: false,
      message:
        conflictedFiles.length > 0
          ? `Merge conflict in ${conflictedFiles.join(", ")}`
          : `Merge failed: ${formatGitError(err)}`,
    };
  }
}

export async function listGitWorktrees(repoRoot: string): Promise<GitWorktreeEntry[]> {
  const resolvedRoot = path.resolve(repoRoot);
  const { stdout } = await gitExec(["-C", resolvedRoot, "worktree", "list", "--porcelain"]);
  const entries: GitWorktreeEntry[] = [];
  const seenPaths = new Set<string>();

  let current: Partial<GitWorktreeEntry> | undefined;
  const flush = () => {
    if (!current?.worktreePath) {
      current = undefined;
      return;
    }
    const wtPath = path.resolve(current.worktreePath);
    entries.push({
      worktreePath: wtPath,
      headSha: current.headSha,
      branch: current.branch,
      bare: current.bare,
      detached: current.detached,
      prunable: current.prunable,
      managed: isManagedWorktreePath(resolvedRoot, wtPath),
      registered: true,
    });
    seenPaths.add(wtPath);
    seenPaths.add(safeRealpath(wtPath));
    current = undefined;
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.trim().length === 0) {
      flush();
      continue;
    }
    if (rawLine.startsWith("worktree ")) {
      flush();
      current = { worktreePath: rawLine.slice("worktree ".length).trim() };
    } else if (current) {
      if (rawLine.startsWith("HEAD ")) {
        current.headSha = rawLine.slice("HEAD ".length).trim();
      } else if (rawLine.startsWith("branch ")) {
        const ref = rawLine.slice("branch ".length).trim();
        current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (rawLine === "bare") {
        current.bare = true;
      } else if (rawLine === "detached") {
        current.detached = true;
      } else if (rawLine.startsWith("prunable")) {
        current.prunable = true;
      }
    }
  }
  flush();

  const managedDir = path.join(resolvedRoot, ".pa-worktrees");
  if (fs.existsSync(managedDir)) {
    for (const dirent of fs.readdirSync(managedDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) {
        continue;
      }
      const fullPath = path.join(managedDir, dirent.name);
      if (seenPaths.has(path.resolve(fullPath)) || seenPaths.has(safeRealpath(fullPath))) {
        continue;
      }
      entries.push({
        worktreePath: fullPath,
        branch: `pa/${dirent.name}`,
        managed: true,
        registered: false,
      });
    }
  }

  return entries;
}

export async function pruneOrphanWorktrees(
  repoRoot: string,
  protectedPaths: Iterable<string> = [],
  options: PruneOrphanWorktreesOptions = {},
): Promise<PruneOrphanWorktreesResult> {
  const resolvedRoot = path.resolve(repoRoot);
  const minAgeMs = options.minAgeMs ?? DEFAULT_PRUNE_MIN_AGE_MS;
  const force = options.force ?? false;

  await gitExec(["-C", resolvedRoot, "worktree", "prune"]);

  const protectedSet = new Set<string>([resolvedRoot, safeRealpath(resolvedRoot)]);
  for (const p of protectedPaths) {
    if (p && p.trim().length > 0) {
      protectedSet.add(path.resolve(p));
      protectedSet.add(safeRealpath(p));
    }
  }

  const mainHead = await getGitHeadSha(resolvedRoot);
  const entries = await listGitWorktrees(resolvedRoot);
  const pruned: string[] = [];
  const skippedDirty: string[] = [];
  const now = Date.now();

  for (const entry of entries) {
    if (!entry.managed) {
      continue;
    }
    const resolvedEntry = path.resolve(entry.worktreePath);
    const realEntry = safeRealpath(resolvedEntry);
    if (protectedSet.has(resolvedEntry) || protectedSet.has(realEntry)) {
      continue;
    }

    if (!fs.existsSync(resolvedEntry)) {
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedEntry);
    } catch {
      continue;
    }
    const latestTs = Math.max(stat.mtimeMs, stat.birthtimeMs || 0);
    if (now - latestTs < minAgeMs) {
      continue;
    }

    if (!force) {
      if (!entry.registered) {
        try {
          const items = fs.readdirSync(resolvedEntry);
          if (items.length > 0) {
            skippedDirty.push(resolvedEntry);
            continue;
          }
        } catch {
          skippedDirty.push(resolvedEntry);
          continue;
        }
      } else {
        try {
          const status = await getWorktreeStatus(resolvedEntry, mainHead);
          if (status.dirty || status.aheadCount > 0) {
            skippedDirty.push(resolvedEntry);
            continue;
          }
        } catch {
          try {
            const items = fs.readdirSync(resolvedEntry);
            if (items.length > 0) {
              skippedDirty.push(resolvedEntry);
              continue;
            }
          } catch {
            skippedDirty.push(resolvedEntry);
            continue;
          }
        }
      }
    }

    try {
      await removeWorktree(resolvedRoot, resolvedEntry, {
        force: true,
        deleteBranch: true,
        branch: entry.branch,
      });
    } catch {
      if (fs.existsSync(resolvedEntry)) {
        fs.rmSync(resolvedEntry, { recursive: true, force: true });
      }
      await gitExec(["-C", resolvedRoot, "worktree", "prune"]).catch(() => undefined);
      await deleteWorktreeBranch(resolvedRoot, resolvedEntry, entry.branch);
    }
    pruned.push(resolvedEntry);
  }

  return { pruned, skippedDirty };
}
