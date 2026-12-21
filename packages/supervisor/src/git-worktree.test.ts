import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  createWorktree,
  getGitHeadSha,
  getWorktreeStatus,
  listGitWorktrees,
  mergeWorktreeBranch,
  prepareWorktreeForMerge,
  pruneOrphanWorktrees,
  removeWorktree,
} from "./git-worktree.js";
import { HerdrAdapter } from "./herdr-adapter.js";

const execFileAsync = promisify(execFile);

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (!dir) continue;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const res = await execFileAsync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    ...(env ? { env } : {}),
  });
  return res.stdout;
}

async function initTempRepo(options: { withIdentity?: boolean } = {}): Promise<string> {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pa-gw-test-"));
  cleanupDirs.push(repoRoot);
  await execFileAsync("git", ["init", "-b", "main", repoRoot]);
  const identityEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Init User",
    GIT_AUTHOR_EMAIL: "init@example.com",
    GIT_COMMITTER_NAME: "Init User",
    GIT_COMMITTER_EMAIL: "init@example.com",
  };
  if (options.withIdentity !== false) {
    await git(repoRoot, ["config", "user.name", "Test User"]);
    await git(repoRoot, ["config", "user.email", "test@example.com"]);
  }
  fs.writeFileSync(path.join(repoRoot, "README.md"), "# hello\nline2\n", "utf8");
  await git(repoRoot, ["add", "README.md"]);
  await git(repoRoot, ["commit", "-m", "initial commit"], identityEnv);
  return repoRoot;
}

async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  try {
    await git(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

describe("git-worktree", () => {
  it("reports status accurately for clean, dirty, ahead, and mixed worktrees", async () => {
    const repoRoot = await initTempRepo();
    const baseRef = await getGitHeadSha(repoRoot);
    const wt = await createWorktree(repoRoot, "status-1");

    const cleanStatus = await getWorktreeStatus(wt.worktreePath, baseRef);
    expect(cleanStatus.dirty).toBe(false);
    expect(cleanStatus.aheadCount).toBe(0);
    expect(cleanStatus.changedFilesCount).toBe(0);
    expect(cleanStatus.headSha).toBe(baseRef);

    // Commit change to README.md and also modify README.md + create untracked file
    fs.writeFileSync(path.join(wt.worktreePath, "README.md"), "# hello\ncommitted\n", "utf8");
    await git(wt.worktreePath, ["add", "README.md"]);
    await git(wt.worktreePath, ["commit", "-m", "update readme"]);

    fs.writeFileSync(path.join(wt.worktreePath, "README.md"), "# hello\ndirty-again\n", "utf8");
    fs.writeFileSync(path.join(wt.worktreePath, "notes.txt"), "draft\n", "utf8");

    const mixedStatus = await getWorktreeStatus(wt.worktreePath, baseRef);
    expect(mixedStatus.dirty).toBe(true);
    expect(mixedStatus.aheadCount).toBe(1);
    // README.md (deduplicated across committed + dirty) + notes.txt = 2
    expect(mixedStatus.changedFilesCount).toBe(2);
    expect(mixedStatus.headSha).not.toBe(baseRef);
  });

  it("auto-snapshots dirty changes with fallback git identity when unconfigured", async () => {
    const repoRoot = await initTempRepo({ withIdentity: false });
    const wt = await createWorktree(repoRoot, "snap-1");

    const cleanPrep = await prepareWorktreeForMerge(wt.worktreePath, "snap-1");
    expect(cleanPrep.autoCommitted).toBe(false);

    fs.writeFileSync(path.join(wt.worktreePath, "snap.txt"), "snapshot data\n", "utf8");

    const savedEnv = {
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
    };
    const savedHome = process.env.HOME;
    const savedGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "pa-empty-home-"));
    cleanupDirs.push(emptyHome);
    delete process.env.GIT_AUTHOR_NAME;
    delete process.env.GIT_AUTHOR_EMAIL;
    delete process.env.GIT_COMMITTER_NAME;
    delete process.env.GIT_COMMITTER_EMAIL;
    process.env.HOME = emptyHome;
    process.env.GIT_CONFIG_GLOBAL = path.join(emptyHome, ".gitconfig");

    try {
      const dirtyPrep = await prepareWorktreeForMerge(wt.worktreePath, "snap-1");
      expect(dirtyPrep.autoCommitted).toBe(true);
      expect(dirtyPrep.headSha).toBeTruthy();

      const msg = (await git(wt.worktreePath, ["log", "-1", "--pretty=%s"])).trim();
      expect(msg).toBe("chore(pa): snapshot uncommitted changes for snap-1");
      const status = (await git(wt.worktreePath, ["status", "--porcelain"])).trim();
      expect(status).toBe("");
    } finally {
      process.env.HOME = savedHome;
      if (savedGitConfigGlobal === undefined) {
        delete process.env.GIT_CONFIG_GLOBAL;
      } else {
        process.env.GIT_CONFIG_GLOBAL = savedGitConfigGlobal;
      }
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it("merges committed + uncommitted mixed changes with squash strategy", async () => {
    const repoRoot = await initTempRepo();
    const baseRef = await getGitHeadSha(repoRoot);
    const wt = await createWorktree(repoRoot, "mix-1");

    fs.writeFileSync(path.join(wt.worktreePath, "a.ts"), "export const a = 1;\n", "utf8");
    await git(wt.worktreePath, ["add", "a.ts"]);
    await git(wt.worktreePath, ["commit", "-m", "add a"]);

    fs.writeFileSync(path.join(wt.worktreePath, "b.ts"), "export const b = 2;\n", "utf8");

    const res = await mergeWorktreeBranch({
      repoRoot,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      baseRef,
      taskId: "mix-1",
      goal: "Add modules a and b",
      strategy: "squash",
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe("merged");
    expect(res.strategy).toBe("squash");
    expect(res.autoCommitted).toBe(true);
    expect(res.commitSha).toBeTruthy();
    expect(res.targetBranch).toBe("main");
    expect(fs.readFileSync(path.join(repoRoot, "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(fs.readFileSync(path.join(repoRoot, "b.ts"), "utf8")).toBe("export const b = 2;\n");

    const subject = (await git(repoRoot, ["log", "-1", "--pretty=%s"])).trim();
    expect(subject).toBe("feat(nano): Add modules a and b (mix-1)");
    const count = Number((await git(repoRoot, ["rev-list", "--count", "HEAD"])).trim());
    expect(count).toBe(2);
  });

  it("supports ff-only and merge (--no-ff) strategies and returns no_changes when empty", async () => {
    const repoRoot = await initTempRepo();

    // no_changes
    const emptyWt = await createWorktree(repoRoot, "empty-1");
    const emptyRes = await mergeWorktreeBranch({
      repoRoot,
      worktreePath: emptyWt.worktreePath,
      branch: emptyWt.branch,
      taskId: "empty-1",
      goal: "Nothing to merge",
    });
    expect(emptyRes.ok).toBe(true);
    expect(emptyRes.status).toBe("no_changes");

    // ff-only success
    const ffWt = await createWorktree(repoRoot, "ff-1");
    fs.writeFileSync(path.join(ffWt.worktreePath, "ff.txt"), "fast forward\n", "utf8");
    await git(ffWt.worktreePath, ["add", "ff.txt"]);
    await git(ffWt.worktreePath, ["commit", "-m", "ff commit"]);
    const ffRes = await mergeWorktreeBranch({
      repoRoot,
      worktreePath: ffWt.worktreePath,
      branch: ffWt.branch,
      taskId: "ff-1",
      goal: "Fast forward",
      strategy: "ff-only",
    });
    expect(ffRes.ok).toBe(true);
    expect(ffRes.status).toBe("merged");
    expect(fs.readFileSync(path.join(repoRoot, "ff.txt"), "utf8")).toBe("fast forward\n");

    // merge (--no-ff)
    const mergeWt = await createWorktree(repoRoot, "noff-1");
    fs.writeFileSync(path.join(mergeWt.worktreePath, "m.txt"), "merged\n", "utf8");
    await git(mergeWt.worktreePath, ["add", "m.txt"]);
    await git(mergeWt.worktreePath, ["commit", "-m", "merge branch commit"]);
    const mergeRes = await mergeWorktreeBranch({
      repoRoot,
      worktreePath: mergeWt.worktreePath,
      branch: mergeWt.branch,
      taskId: "noff-1",
      goal: "Merge no-ff",
      strategy: "merge",
    });
    expect(mergeRes.ok).toBe(true);
    expect(mergeRes.status).toBe("merged");
    const subject = (await git(repoRoot, ["log", "-1", "--pretty=%s"])).trim();
    expect(subject).toBe("merge(nano): Merge no-ff (noff-1)");
    const parents = (await git(repoRoot, ["log", "-1", "--pretty=%P"])).trim().split(/\s+/);
    expect(parents).toHaveLength(2);

    // ff-only failure on diverged branch (non-conflicting different file)
    const divergedWt = await createWorktree(repoRoot, "ff-div");
    fs.writeFileSync(path.join(divergedWt.worktreePath, "div.txt"), "branch\n", "utf8");
    await git(divergedWt.worktreePath, ["add", "div.txt"]);
    await git(divergedWt.worktreePath, ["commit", "-m", "branch div"]);
    fs.writeFileSync(path.join(repoRoot, "main-only.txt"), "main\n", "utf8");
    await git(repoRoot, ["add", "main-only.txt"]);
    await git(repoRoot, ["commit", "-m", "main div"]);

    const divRes = await mergeWorktreeBranch({
      repoRoot,
      worktreePath: divergedWt.worktreePath,
      branch: divergedWt.branch,
      taskId: "ff-div",
      goal: "Diverged ff",
      strategy: "ff-only",
    });
    expect(divRes.ok).toBe(false);
    expect(divRes.status).toBe("conflict");
    expect(
      (await git(repoRoot, ["status", "--porcelain"]))
        .split(/\r?\n/)
        .filter((l) => l.length > 0 && !l.startsWith("?? .pa-worktrees")),
    ).toEqual([]);
  });

  it("refuses to merge when main repo is dirty or mid-operation and leaves working tree byte-identical", async () => {
    const repoRoot = await initTempRepo();
    const wt = await createWorktree(repoRoot, "dirty-main-1");
    fs.writeFileSync(path.join(wt.worktreePath, "feature.txt"), "new feature\n", "utf8");

    const dirtyBytes = Buffer.from("# hello\r\nuncommitted user edit\0keep me\n", "utf8");
    const readmePath = path.join(repoRoot, "README.md");
    fs.writeFileSync(readmePath, dirtyBytes);
    const beforeHead = await getGitHeadSha(repoRoot);
    const beforeStatus = await git(repoRoot, ["status", "--porcelain"]);
    const beforeStash = await git(repoRoot, ["stash", "list"]);

    const res = await mergeWorktreeBranch({
      repoRoot,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      taskId: "dirty-main-1",
      goal: "Should be blocked",
      strategy: "squash",
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe("dirty_main_repo");
    expect(res.cleaned).toBe(false);
    expect(fs.readFileSync(readmePath).equals(dirtyBytes)).toBe(true);
    expect(await getGitHeadSha(repoRoot)).toBe(beforeHead);
    expect(await git(repoRoot, ["status", "--porcelain"])).toBe(beforeStatus);
    expect(await git(repoRoot, ["stash", "list"])).toBe(beforeStash);
    expect(fs.existsSync(path.join(repoRoot, "feature.txt"))).toBe(false);
    expect(fs.existsSync(wt.worktreePath)).toBe(true);

    // Clean tracked file, then test MERGE_HEAD marker gate
    await git(repoRoot, ["checkout", "--", "README.md"]);
    const mergeHeadPath = path.resolve(
      repoRoot,
      (await git(repoRoot, ["rev-parse", "--git-path", "MERGE_HEAD"])).trim(),
    );
    fs.writeFileSync(mergeHeadPath, `${beforeHead}\n`, "utf8");
    try {
      const markerRes = await mergeWorktreeBranch({
        repoRoot,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        taskId: "dirty-main-1",
        goal: "Blocked by MERGE_HEAD",
      });
      expect(markerRes.ok).toBe(false);
      expect(markerRes.status).toBe("dirty_main_repo");
    } finally {
      fs.unlinkSync(mergeHeadPath);
    }
  });

  it("rolls back main repo cleanly on conflict and preserves worktree and branch", async () => {
    const repoRoot = await initTempRepo();
    const wt = await createWorktree(repoRoot, "conflict-1");

    // Diverge same line in README.md
    fs.writeFileSync(path.join(wt.worktreePath, "README.md"), "# hello\nworker-change\n", "utf8");
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# hello\nmain-change\n", "utf8");
    await git(repoRoot, ["add", "README.md"]);
    await git(repoRoot, ["commit", "-m", "main edit"]);
    const mainHead = await getGitHeadSha(repoRoot);

    for (const strategy of ["squash", "merge"] as const) {
      const res = await mergeWorktreeBranch({
        repoRoot,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        taskId: "conflict-1",
        goal: "Conflicting edit",
        strategy,
      });

      expect(res.ok).toBe(false);
      expect(res.status).toBe("conflict");
      expect(res.cleaned).toBe(false);
      expect(res.conflictedFiles).toContain("README.md");
      // Main repo stays clean at the same HEAD with its own content
      expect(await getGitHeadSha(repoRoot)).toBe(mainHead);
      expect(
        (await git(repoRoot, ["status", "--porcelain"]))
          .split(/\r?\n/)
          .filter((l) => l.length > 0 && !l.startsWith("?? .pa-worktrees")),
      ).toEqual([]);
      expect(fs.readFileSync(path.join(repoRoot, "README.md"), "utf8")).toBe(
        "# hello\nmain-change\n",
      );
      // Worktree & branch are preserved
      expect(fs.existsSync(wt.worktreePath)).toBe(true);
      expect(await branchExists(repoRoot, wt.branch)).toBe(true);
      expect(fs.readFileSync(path.join(wt.worktreePath, "README.md"), "utf8")).toBe(
        "# hello\nworker-change\n",
      );
    }
  });

  it("protects active/recent/dirty orphans and prunes only eligible clean orphans", async () => {
    const repoRoot = await initTempRepo();
    const oldTime = new Date(Date.now() - 20 * 60 * 1000);

    const protectedWt = await createWorktree(repoRoot, "wt-protected");
    const youngWt = await createWorktree(repoRoot, "wt-young");
    const dirtyOrphanWt = await createWorktree(repoRoot, "wt-dirty-orphan");
    const cleanOrphanWt = await createWorktree(repoRoot, "wt-clean-orphan");
    const unregisteredDir = path.join(repoRoot, ".pa-worktrees", "wt-unregistered-orphan");
    fs.mkdirSync(unregisteredDir, { recursive: true });

    fs.writeFileSync(path.join(dirtyOrphanWt.worktreePath, "wip.txt"), "unsaved\n", "utf8");

    // Age protected, dirtyOrphan, cleanOrphan, unregistered (leave youngWt fresh)
    for (const p of [
      protectedWt.worktreePath,
      dirtyOrphanWt.worktreePath,
      cleanOrphanWt.worktreePath,
      unregisteredDir,
    ]) {
      fs.utimesSync(p, oldTime, oldTime);
    }

    const listed = await listGitWorktrees(repoRoot);
    const managedPaths = listed.filter((e) => e.managed).map((e) => path.basename(e.worktreePath));
    expect(managedPaths.sort()).toEqual([
      "wt-clean-orphan",
      "wt-dirty-orphan",
      "wt-protected",
      "wt-unregistered-orphan",
      "wt-young",
    ]);

    // Use realpath variant in protectedPaths to verify canonical comparison
    const realProtected = fs.realpathSync(protectedWt.worktreePath);
    const firstPass = await pruneOrphanWorktrees(repoRoot, [realProtected], {
      minAgeMs: 10 * 60 * 1000,
    });

    expect(firstPass.pruned.map((p) => path.basename(p)).sort()).toEqual([
      "wt-clean-orphan",
      "wt-unregistered-orphan",
    ]);
    expect(firstPass.skippedDirty.map((p) => path.basename(p))).toEqual(["wt-dirty-orphan"]);

    // Protected, young, and dirty orphan remain intact
    expect(fs.existsSync(protectedWt.worktreePath)).toBe(true);
    expect(fs.existsSync(youngWt.worktreePath)).toBe(true);
    expect(fs.existsSync(dirtyOrphanWt.worktreePath)).toBe(true);
    expect(fs.existsSync(cleanOrphanWt.worktreePath)).toBe(false);
    expect(fs.existsSync(unregisteredDir)).toBe(false);
    expect(await branchExists(repoRoot, cleanOrphanWt.branch)).toBe(false);

    // Force prune removes dirty aged orphan too
    const forcedPass = await pruneOrphanWorktrees(repoRoot, [realProtected], {
      force: true,
      minAgeMs: 10 * 60 * 1000,
    });
    expect(forcedPass.pruned.map((p) => path.basename(p))).toEqual(["wt-dirty-orphan"]);
    expect(fs.existsSync(dirtyOrphanWt.worktreePath)).toBe(false);
    expect(await branchExists(repoRoot, dirtyOrphanWt.branch)).toBe(false);
    expect(fs.existsSync(protectedWt.worktreePath)).toBe(true);
    expect(fs.existsSync(youngWt.worktreePath)).toBe(true);
  });

  it("removes inferred pa/ branch on removeWorktree and through HerdrAdapter", async () => {
    const repoRoot = await initTempRepo();
    const wt1 = await createWorktree(repoRoot, "branch-infer");
    await removeWorktree(repoRoot, wt1.worktreePath, { deleteBranch: true });
    expect(fs.existsSync(wt1.worktreePath)).toBe(false);
    expect(await branchExists(repoRoot, wt1.branch)).toBe(false);

    const wt2 = await createWorktree(repoRoot, "herdr-rm");
    const calls: string[][] = [];
    const adapter = new HerdrAdapter({
      env: { HERDR_ENV: "1" },
      exec: async (_file, args) => {
        calls.push(args);
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "worktree" && args[1] === "remove") {
          // Simulate herdr removing the worktree directory without deleting the git branch.
          await removeWorktree(repoRoot, wt2.worktreePath, { deleteBranch: false });
          return { stdout: "", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    await adapter.removeWorktree(repoRoot, wt2.worktreePath, "ws-42", {
      deleteBranch: true,
      branch: wt2.branch,
    });
    expect(
      calls.some(
        (args) => args[0] === "worktree" && args[1] === "remove" && args.includes("ws-42"),
      ),
    ).toBe(true);
    expect(await branchExists(repoRoot, wt2.branch)).toBe(false);
  });
});
