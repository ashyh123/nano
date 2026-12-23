import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkerInspectResultSchema } from "@pa/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { DurableTaskStore } from "./durable-store.js";
import {
  cleanupExpiredArtifacts,
  queryOutputFile,
  WORKER_OUTPUT_ARTIFACT_DESC_PREFIX,
  WORKER_OUTPUT_ARTIFACT_SUFFIX,
} from "./output-artifacts.js";
import { TaskSupervisor } from "./supervisor.js";

const cleanupPaths: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

function nextSocketPath(dir: string, name: string): string {
  return path.join(dir, `${name}.sock`);
}

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop();
    if (p) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }
});

describe("TaskSupervisor.inspectTask drilldown", () => {
  it("supports head, range, grep, and tail drilldown on persisted output artifacts across restarts within <= 2KB", async () => {
    const dir = makeTempDir("pa-sup-drilldown-");
    const storePath = path.join(dir, "supervisor.db");
    const artifactDir = path.join(dir, "artifacts");
    fs.mkdirSync(artifactDir, { recursive: true });

    const artifactPath = path.join(artifactDir, `task-drill-1${WORKER_OUTPUT_ARTIFACT_SUFFIX}`);
    const lines = Array.from({ length: 200 }, (_, idx) => {
      const n = idx + 1;
      if (n === 1) return "BOOT: starting test pipeline 中文🚀";
      if (n === 75) return "WARN: transient retry on shard-3";
      if (n === 120) return "ERROR: assertion failed in module-alpha";
      if (n === 200) return "DONE: pipeline finished";
      return `step-${n}: ${"数据🚀".repeat(8)}`;
    });
    const fullText = `${lines.join("\n")}\n`;
    fs.writeFileSync(artifactPath, fullText, "utf8");

    const sup1 = new TaskSupervisor({
      socketPath: nextSocketPath(dir, "s1"),
      storePath,
      artifactDir,
    });
    sup1.registerRunner("headless", {
      async execute(spec) {
        return {
          taskId: spec.taskId,
          workerKind: "headless",
          status: "completed",
          summary: "Finished with artifact",
          artifacts: [
            {
              kind: "file",
              location: artifactPath,
              description: `${WORKER_OUTPUT_ARTIFACT_DESC_PREFIX} 200 lines, ${Buffer.byteLength(fullText, "utf8")} bytes`,
            },
          ],
          verification: { passed: true, evidence: "see artifact" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    await sup1.start();
    await sup1.dispatch({
      taskId: "task-drill-1",
      workerKind: "headless",
      goal: "Produce big artifact",
      instructions: "noop",
    });
    await sup1.waitForTask("task-drill-1");
    await sup1.stop();

    // Reopen fresh supervisor instance (simulating daemon restart, reading from durableStore + artifact file)
    const store = new DurableTaskStore(storePath);
    const sup2 = new TaskSupervisor({
      socketPath: nextSocketPath(dir, "s2"),
      durableStore: store,
      artifactDir,
    });
    await sup2.start();

    const headSnap = WorkerInspectResultSchema.parse(
      await sup2.inspectTask("task-drill-1", { head: 3 }),
    );
    expect(headSnap.outputTail).toContain("BOOT: starting test pipeline 中文🚀");
    expect(headSnap.outputMeta?.mode).toBe("head");
    expect(headSnap.outputMeta?.totalLines).toBe(200);
    expect(Buffer.byteLength(JSON.stringify(headSnap), "utf8")).toBeLessThanOrEqual(2048);

    const rangeSnap = WorkerInspectResultSchema.parse(
      await sup2.inspectTask("task-drill-1", { range: { startLine: 74, endLine: 76 } }),
    );
    expect(rangeSnap.outputTail).toContain("L75: WARN: transient retry on shard-3");
    expect(rangeSnap.outputMeta?.mode).toBe("range");
    expect(Buffer.byteLength(JSON.stringify(rangeSnap), "utf8")).toBeLessThanOrEqual(2048);

    const grepSnap = WorkerInspectResultSchema.parse(
      await sup2.inspectTask("task-drill-1", { grep: "error: assertion" }),
    );
    expect(grepSnap.outputTail).toContain("L120: ERROR: assertion failed in module-alpha");
    expect(grepSnap.outputMeta?.mode).toBe("grep");
    expect(grepSnap.outputMeta?.matchCount).toBe(1);
    expect(Buffer.byteLength(JSON.stringify(grepSnap), "utf8")).toBeLessThanOrEqual(2048);

    // Oversized head/range/grep remains bounded <= 2048 bytes and valid UTF-8
    const hugeRangeSnap = WorkerInspectResultSchema.parse(
      await sup2.inspectTask("task-drill-1", { range: { startLine: 1, endLine: 200 } }),
    );
    expect(hugeRangeSnap.truncated).toBe(true);
    expect(hugeRangeSnap.outputTail).toContain("L1: BOOT: starting test pipeline");
    expect(hugeRangeSnap.outputTail ?? "").not.toContain("\uFFFD");
    expect(Buffer.byteLength(JSON.stringify(hugeRangeSnap), "utf8")).toBeLessThanOrEqual(2048);

    await sup2.stop();
    store.close();
  });

  it("refuses to read symlinks in queryOutputFile", () => {
    const dir = makeTempDir("pa-sup-symlink-");
    const target = path.join(dir, "secret.txt");
    const link = path.join(dir, `evil${WORKER_OUTPUT_ARTIFACT_SUFFIX}`);
    fs.writeFileSync(target, "secret-data\n", "utf8");
    fs.symlinkSync(target, link);

    expect(queryOutputFile(link, { head: 10 }, 1536)).toBeNull();
  });
});

describe("cleanupExpiredArtifacts", () => {
  it("is a safe no-op when artifactDir does not exist and never creates it", () => {
    const missingDir = path.join(makeTempDir("pa-clean-missing-"), "does-not-exist");
    const res = cleanupExpiredArtifacts({ artifactDir: missingDir });
    expect(res).toEqual({
      scanned: 0,
      deleted: 0,
      skipped: 0,
      deletedPaths: [],
      errors: [],
    });
    expect(fs.existsSync(missingDir)).toBe(false);
  });

  it("deletes only expired managed .output.log files, respects maxFiles/excludePaths, and never touches symlinks or unmanaged files", () => {
    const dir = makeTempDir("pa-clean-safe-");
    const nowMs = 1_700_000_000_000;
    const oldDate = new Date(nowMs - 10 * 24 * 60 * 60 * 1000);
    const freshDate1 = new Date(nowMs - 3 * 60 * 60 * 1000);
    const freshDate2 = new Date(nowMs - 2 * 60 * 60 * 1000);
    const freshDate3 = new Date(nowMs - 1 * 60 * 60 * 1000);

    const expiredFile = path.join(dir, `old-task${WORKER_OUTPUT_ARTIFACT_SUFFIX}`);
    const excludedExpired = path.join(dir, `active-task${WORKER_OUTPUT_ARTIFACT_SUFFIX}`);
    const fresh1 = path.join(dir, `fresh-1${WORKER_OUTPUT_ARTIFACT_SUFFIX}`);
    const fresh2 = path.join(dir, `fresh-2${WORKER_OUTPUT_ARTIFACT_SUFFIX}`);
    const fresh3 = path.join(dir, `fresh-3${WORKER_OUTPUT_ARTIFACT_SUFFIX}`);
    const unmanaged = path.join(dir, "notes.txt");
    const subDir = path.join(dir, `subdir${WORKER_OUTPUT_ARTIFACT_SUFFIX}`);
    const symlinkTarget = path.join(dir, "keep-target.txt");
    const symlinkArtifact = path.join(dir, `link${WORKER_OUTPUT_ARTIFACT_SUFFIX}`);

    fs.writeFileSync(expiredFile, "old", "utf8");
    fs.writeFileSync(excludedExpired, "active", "utf8");
    fs.writeFileSync(fresh1, "f1", "utf8");
    fs.writeFileSync(fresh2, "f2", "utf8");
    fs.writeFileSync(fresh3, "f3", "utf8");
    fs.writeFileSync(unmanaged, "user file", "utf8");
    fs.mkdirSync(subDir);
    fs.writeFileSync(symlinkTarget, "do not delete", "utf8");
    fs.symlinkSync(symlinkTarget, symlinkArtifact);

    fs.utimesSync(expiredFile, oldDate, oldDate);
    fs.utimesSync(excludedExpired, oldDate, oldDate);
    fs.utimesSync(unmanaged, oldDate, oldDate);
    fs.utimesSync(fresh1, freshDate1, freshDate1);
    fs.utimesSync(fresh2, freshDate2, freshDate2);
    fs.utimesSync(fresh3, freshDate3, freshDate3);

    const res = cleanupExpiredArtifacts({
      artifactDir: dir,
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
      maxFiles: 2,
      nowMs,
      excludePaths: new Set([excludedExpired]),
    });

    expect(res.errors).toEqual([]);
    // expiredFile deleted by age; fresh1 deleted by maxFiles=2 cap (oldest among fresh1/2/3)
    expect(res.deleted).toBe(2);
    expect(fs.existsSync(expiredFile)).toBe(false);
    expect(fs.existsSync(fresh1)).toBe(false);

    // Everything else preserved safely
    expect(fs.existsSync(excludedExpired)).toBe(true);
    expect(fs.existsSync(fresh2)).toBe(true);
    expect(fs.existsSync(fresh3)).toBe(true);
    expect(fs.existsSync(unmanaged)).toBe(true);
    expect(fs.existsSync(subDir)).toBe(true);
    expect(fs.lstatSync(symlinkArtifact).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(symlinkTarget)).toBe(true);
  });

  it("runs automatic expired artifact cleanup on TaskSupervisor.start()", async () => {
    const dir = makeTempDir("pa-sup-autoclean-");
    const artifactDir = path.join(dir, "artifacts");
    fs.mkdirSync(artifactDir, { recursive: true });

    const stale = path.join(artifactDir, `stale-1${WORKER_OUTPUT_ARTIFACT_SUFFIX}`);
    const recent = path.join(artifactDir, `recent-1${WORKER_OUTPUT_ARTIFACT_SUFFIX}`);
    fs.writeFileSync(stale, "stale", "utf8");
    fs.writeFileSync(recent, "recent", "utf8");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stale, tenDaysAgo, tenDaysAgo);

    const sup = new TaskSupervisor({
      socketPath: nextSocketPath(dir, "autoclean"),
      artifactDir,
      artifactRetentionMs: 7 * 24 * 60 * 60 * 1000,
    });
    await sup.start();

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);

    await sup.stop();
  });
});
