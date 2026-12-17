import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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

export function sanitizeWorktreeId(taskId: string): string {
  const sanitized = taskId.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized : "task";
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

  await execFileAsync("git", args);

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
    await execFileAsync("git", args);
  } catch (err) {
    if (fs.existsSync(resolvedWorktree)) {
      throw err;
    }
    await execFileAsync("git", ["-C", resolvedRoot, "worktree", "prune"]);
  }

  if (options.deleteBranch && options.branch) {
    try {
      await execFileAsync("git", ["-C", resolvedRoot, "branch", "-D", options.branch]);
    } catch {
      // Ignore if branch was already deleted or merged.
    }
  }
}
