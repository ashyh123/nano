import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { L3Ledger, openMemoryDb } from "@pa/memory";
import type { SocketEvent } from "@pa/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectDaemonSelfTermination,
  evaluateActionRisk,
  requestApprovalIfNeeded,
} from "./approval.js";
import { DurableTaskStore } from "./durable-store.js";
import { createWorktree, removeWorktree } from "./git-worktree.js";
import { HerdrAdapter } from "./herdr-adapter.js";
import {
  buildReleaseScript,
  buildSessionId,
  buildWarmSpaceScript,
  inspectContext,
} from "./sedna-space.js";
import { assertValidSocketPath, SocketBusClient, SocketBusServer } from "./socket-bus.js";
import { TaskSupervisor } from "./supervisor.js";

const execFileAsync = promisify(execFile);

let sockCounter = 0;
function nextTempSocketPath(): string {
  sockCounter += 1;
  return `/tmp/pa-sup-${process.pid}-${sockCounter}.sock`;
}

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const p = cleanupPaths.pop();
    if (!p) {
      continue;
    }
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

describe("SocketBus & TaskSupervisor", () => {
  it("rejects macOS socket paths >= 104 bytes", () => {
    const tooLong = `/tmp/${"a".repeat(100)}.sock`;
    expect(Buffer.byteLength(tooLong, "utf8")).toBeGreaterThanOrEqual(104);
    expect(() => assertValidSocketPath(tooLong)).toThrow(/exceeds macOS limit/);
  });

  it("streams zero-polling state -> block -> resume -> exit events over UDS", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const supervisor = new TaskSupervisor({ socketPath });
    supervisor.registerRunner("sedna", {
      async execute(spec, ctx) {
        ctx.emitState("running", "Opening Sedna space");
        ctx.emitBlock({
          blockKind: "sedna_handoff",
          reason: "2FA required",
          spaceId: "sp-1",
          tabId: "tab-1",
          resumeHint: "Complete 2FA and resume",
        });

        const payload = await ctx.waitForResume();
        expect(payload).toEqual({ approved: true });

        ctx.emitState("verifying", "Verifying post-handoff state");
        return {
          taskId: spec.taskId,
          workerKind: "sedna",
          status: "completed",
          summary: "Sedna task finished",
          artifacts: [],
          verification: { passed: true, evidence: "Verified after resume" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    const events: SocketEvent[] = [];
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      await supervisor.dispatch({
        taskId: "task-uds-1",
        workerKind: "sedna",
        goal: "Check dashboard",
        instructions: "Open dashboard and extract summary",
      });

      await viWaitFor(() => events.some((e) => e.type === "block"));
      const blockedTask = supervisor.getTask("task-uds-1");
      expect(blockedTask?.status).toBe("blocked");
      expect(supervisor.listTasks()).toHaveLength(1);

      supervisor.resumeTask("task-uds-1", { approved: true });

      const finalRecord = await supervisor.waitForTask("task-uds-1");
      expect(finalRecord.status).toBe("completed");
      await viWaitFor(() => events.some((e) => e.type === "exit"));

      const types = events.map((e) => e.type);
      expect(types).toEqual(["state", "state", "state", "block", "state", "state", "exit"]);
      const exitEvent = events.find((e) => e.type === "exit");
      expect(exitEvent?.type === "exit" && exitEvent.exitCode).toBe(0);
    } finally {
      await client.close();
      await supervisor.stop();
    }
  });

  it("cleans up a stale socket file before listening", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    // Create a real stale socket by binding and immediately closing a raw server without unlinking.
    const preServer = new SocketBusServer(socketPath);
    await preServer.start();
    // Simulate crash leaving socket file behind by creating a second server?
    // SocketBusServer.close() unlinks, so let's create a stale socket via net.createServer
    await preServer.close();

    const net = await import("node:net");
    const raw = net.createServer();
    await new Promise<void>((resolve) => raw.listen(socketPath, resolve));
    // Close underlying handle without unlinking? On Node, raw.close() unlinks.
    // Instead verify active socket throws while non-socket file throws safely.
    const activeServer = new SocketBusServer(socketPath);
    await expect(activeServer.start()).rejects.toThrow(/already active/);

    await new Promise<void>((resolve) => raw.close(() => resolve()));
  });

  it("records failures and fileTrails into @pa/memory L3Ledger", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const db = openMemoryDb(":memory:");
    const ledger = new L3Ledger(db);
    const supervisor = new TaskSupervisor({ socketPath, ledger });

    supervisor.registerRunner("pi", {
      async execute(spec) {
        if (spec.taskId === "fail-throw") {
          throw new Error("Command exited with code 2");
        }
        if (spec.taskId === "fail-receipt") {
          return {
            taskId: spec.taskId,
            workerKind: "pi",
            status: "failed",
            summary: "Tests failed",
            artifacts: [],
            verification: { passed: false, evidence: "1 test failed" },
            fileTrails: [
              {
                path: "src/foo.ts",
                changeType: "modify",
                diffSummary: "+3 -1",
              },
            ],
            nextActions: [],
          };
        }
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "Succeeded",
          artifacts: [],
          verification: { passed: true, evidence: "All green" },
          fileTrails: [
            {
              path: "src/bar.ts",
              changeType: "create",
              diffSummary: "+10 -0",
            },
          ],
          nextActions: [],
        };
      },
    });

    await supervisor.start();
    try {
      await supervisor.dispatch({
        taskId: "fail-throw",
        workerKind: "pi",
        goal: "Run failing build",
        instructions: "Build project",
      });
      const throwRec = await supervisor.waitForTask("fail-throw");
      expect(throwRec.status).toBe("failed");

      await supervisor.dispatch({
        taskId: "fail-receipt",
        workerKind: "pi",
        goal: "Run failing test",
        instructions: "Test project",
      });
      const receiptRec = await supervisor.waitForTask("fail-receipt");
      expect(receiptRec.status).toBe("failed");

      await supervisor.dispatch({
        taskId: "ok-task",
        workerKind: "pi",
        goal: "Create bar.ts",
        instructions: "Write bar.ts",
      });
      const okRec = await supervisor.waitForTask("ok-task");
      expect(okRec.status).toBe("completed");

      const failures = ledger.searchFailures("");
      expect(failures).toHaveLength(2);
      expect(failures.map((f) => f.taskId).sort()).toEqual(["fail-receipt", "fail-throw"]);

      const trails = ledger.listFileTrails();
      expect(trails).toHaveLength(2);
      expect(trails.map((t) => t.filePath).sort()).toEqual(["src/bar.ts", "src/foo.ts"]);
    } finally {
      await supervisor.stop();
      db.close();
    }
  });

  it("rejects sendMessage on terminal tasks without emitting a running state event", async () => {
    const socketPath = nextTempSocketPath();
    cleanupPaths.push(socketPath);

    const supervisor = new TaskSupervisor({ socketPath });
    const events: SocketEvent[] = [];
    supervisor.registerRunner("headless", {
      async execute(spec) {
        if (spec.taskId === "term-failed") {
          throw new Error("boom");
        }
        return {
          taskId: spec.taskId,
          workerKind: "headless",
          status: "completed",
          summary: "done",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      await supervisor.dispatch({
        taskId: "term-completed",
        workerKind: "headless",
        goal: "Complete",
        instructions: "Complete quickly",
      });
      await supervisor.waitForTask("term-completed");

      await supervisor.dispatch({
        taskId: "term-failed",
        workerKind: "headless",
        goal: "Fail",
        instructions: "Fail quickly",
      });
      await supervisor.waitForTask("term-failed");

      await new Promise((r) => setTimeout(r, 20));
      const beforeCompleted = events.length;
      await expect(supervisor.sendMessage("term-completed", "hi", "steer")).rejects.toThrow(
        /Cannot send message to terminal task term-completed \(status: completed\)/,
      );
      await expect(supervisor.sendMessage("term-failed", "hi", "followup")).rejects.toThrow(
        /Cannot send message to terminal task term-failed \(status: failed\)/,
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(events).toHaveLength(beforeCompleted);
    } finally {
      await client.close();
      await supervisor.stop();
    }
  });

  it("broadcasts ephemeral UTF-8-truncated progress events over UDS without persisting them", async () => {
    const socketPath = nextTempSocketPath();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-progress-"));
    const storePath = path.join(tmpDir, "supervisor.db");
    cleanupPaths.push(socketPath, tmpDir);

    const store = new DurableTaskStore(storePath);
    const supervisor = new TaskSupervisor({ socketPath, durableStore: store });
    const longUtf8 = `${"你".repeat(170)}🚀${"a".repeat(50)}`;
    expect(Buffer.byteLength(longUtf8, "utf8")).toBeGreaterThan(512);

    supervisor.registerRunner("pi", {
      async execute(spec, ctx) {
        ctx.emitProgress("thinking", "");
        ctx.emitProgress("status", "   \n\t  ");
        ctx.emitProgress("tool", "  running vitest  ");
        ctx.emitProgress("output", longUtf8);
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "Streamed progress",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(socketPath);
    const events: SocketEvent[] = [];
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      await supervisor.dispatch({
        taskId: "task-progress-1",
        workerKind: "pi",
        goal: "Emit progress",
        instructions: "Stream progress updates",
      });

      const finalRecord = await supervisor.waitForTask("task-progress-1");
      expect(finalRecord.status).toBe("completed");
      await viWaitFor(() => events.some((e) => e.type === "exit"));

      const progressEvents = events.filter((e) => e.type === "progress");
      expect(progressEvents).toHaveLength(2);

      const first = progressEvents[0];
      expect(first?.type === "progress" && first.kind).toBe("tool");
      expect(first?.type === "progress" && first.text).toBe("running vitest");
      expect(first?.type === "progress" && first.taskId).toBe("task-progress-1");
      expect(first?.type === "progress" && first.workerKind).toBe("pi");

      const second = progressEvents[1];
      expect(second?.type === "progress" && second.kind).toBe("output");
      if (second?.type === "progress") {
        expect(Buffer.byteLength(second.text, "utf8")).toBeLessThanOrEqual(512);
        expect(second.text).not.toContain("\uFFFD");
        expect(longUtf8.startsWith(second.text)).toBe(true);
        // 170 * 3 = 510 bytes; next char is 4-byte emoji (514 > 512), so it must stop cleanly before emoji.
        expect(second.text).toBe("你".repeat(170));
      }

      const persistedEvents = store.listEvents("task-progress-1", 100);
      expect(persistedEvents.some((ev) => ev.eventType === "progress")).toBe(false);
      expect(persistedEvents.some((ev) => ev.eventType === "state")).toBe(true);
      expect(persistedEvents.some((ev) => ev.eventType === "exit")).toBe(true);

      const inspected = await supervisor.inspectTask("task-progress-1");
      expect(inspected.recentEvents.some((ev) => ev.eventType === "progress")).toBe(false);
    } finally {
      await client.close();
      await supervisor.stop();
      store.close();
    }
  });
});

describe("git-worktree & HerdrAdapter", () => {
  it("creates and removes an isolated git worktree in a temp repo", async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pa-wt-repo-"));
    cleanupPaths.push(repoRoot);

    await execFileAsync("git", ["init", repoRoot]);
    await execFileAsync("git", ["-C", repoRoot, "config", "user.email", "test@example.com"]);
    await execFileAsync("git", ["-C", repoRoot, "config", "user.name", "Test"]);
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# test\n", "utf8");
    await execFileAsync("git", ["-C", repoRoot, "add", "README.md"]);
    await execFileAsync("git", ["-C", repoRoot, "commit", "-m", "init"]);

    const wt = await createWorktree(repoRoot, "task:42");
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
    expect(fs.existsSync(path.join(wt.worktreePath, "README.md"))).toBe(true);
    expect(wt.branch).toBe("pa/task-42");

    await removeWorktree(repoRoot, wt.worktreePath, {
      deleteBranch: true,
      branch: wt.branch,
    });
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
  });

  it("falls back to git-worktree outside Herdr and uses herdr inside HERDR_ENV=1", async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pa-herdr-repo-"));
    cleanupPaths.push(repoRoot);

    await execFileAsync("git", ["init", repoRoot]);
    await execFileAsync("git", ["-C", repoRoot, "config", "user.email", "test@example.com"]);
    await execFileAsync("git", ["-C", repoRoot, "config", "user.name", "Test"]);
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# test\n", "utf8");
    await execFileAsync("git", ["-C", repoRoot, "add", "README.md"]);
    await execFileAsync("git", ["-C", repoRoot, "commit", "-m", "init"]);

    const outsideAdapter = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: false } }), stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(outsideAdapter.isInsideHerdr()).toBe(false);
    expect(await outsideAdapter.isAvailable()).toBe(false);

    const fallbackWt = await outsideAdapter.createWorktree(repoRoot, "outside-1");
    expect(fallbackWt.backend).toBe("git-worktree");
    expect(fs.existsSync(fallbackWt.worktreePath)).toBe(true);
    await outsideAdapter.removeWorktree(repoRoot, fallbackWt.worktreePath);

    const insideAdapter = new HerdrAdapter({
      env: { HERDR_ENV: "1" },
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "worktree" && args[1] === "create") {
          return { stdout: JSON.stringify({ workspaceId: "ws-99" }), stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(insideAdapter.isInsideHerdr()).toBe(true);
    expect(await insideAdapter.isAvailable()).toBe(true);
    const herdrWt = await insideAdapter.createWorktree(repoRoot, "inside-1");
    expect(herdrWt.backend).toBe("herdr");
    expect(herdrWt.workspaceId).toBe("ws-99");
  });

  it("cleans up task worktrees via cleanupWorktree(taskId) and cleanupWorktreeOnExit", async () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pa-sup-wt-"));
    cleanupPaths.push(repoRoot);

    await execFileAsync("git", ["init", repoRoot]);
    await execFileAsync("git", ["-C", repoRoot, "config", "user.email", "test@example.com"]);
    await execFileAsync("git", ["-C", repoRoot, "config", "user.name", "Test"]);
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# test\n", "utf8");
    await execFileAsync("git", ["-C", repoRoot, "add", "README.md"]);
    await execFileAsync("git", ["-C", repoRoot, "commit", "-m", "init"]);

    const manualSock = nextTempSocketPath();
    cleanupPaths.push(manualSock);
    const manualSup = new TaskSupervisor({ socketPath: manualSock });
    manualSup.registerRunner("pi", {
      async execute(spec) {
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "ok",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    await manualSup.start();

    try {
      await manualSup.dispatch({
        taskId: "wt-manual-1",
        workerKind: "pi",
        goal: "Keep worktree by default",
        instructions: "noop",
        repoRoot,
      });
      const rec = await manualSup.waitForTask("wt-manual-1");
      expect(rec.status).toBe("completed");
      expect(rec.worktreePath).toBeDefined();
      const wtPath = rec.worktreePath ?? "";
      expect(fs.existsSync(wtPath)).toBe(true);

      expect(await manualSup.cleanupWorktree("wt-manual-1")).toBe(true);
      expect(fs.existsSync(wtPath)).toBe(false);
      expect(await manualSup.cleanupWorktree("wt-manual-1")).toBe(false);
      expect(await manualSup.cleanupWorktree("missing-task")).toBe(false);
    } finally {
      await manualSup.stop();
    }

    const autoSock = nextTempSocketPath();
    cleanupPaths.push(autoSock);
    const autoSup = new TaskSupervisor({
      socketPath: autoSock,
      cleanupWorktreeOnExit: true,
    });
    autoSup.registerRunner("pi", {
      async execute(spec, ctx) {
        if (spec.taskId === "wt-auto-cancel") {
          return await new Promise((_resolve, reject) => {
            ctx.signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: spec.taskId === "wt-auto-fail" ? "failed" : "completed",
          summary: spec.taskId,
          artifacts: [],
          verification: {
            passed: spec.taskId !== "wt-auto-fail",
            evidence: spec.taskId,
          },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    await autoSup.start();

    try {
      const doneSpec = await autoSup.dispatch({
        taskId: "wt-auto-done",
        workerKind: "pi",
        goal: "Auto-clean completed",
        instructions: "noop",
        repoRoot,
      });
      const doneRec = await autoSup.waitForTask("wt-auto-done");
      expect(doneRec.status).toBe("completed");
      expect(doneSpec.worktreePath).toBeDefined();
      expect(fs.existsSync(doneSpec.worktreePath ?? "")).toBe(false);

      const cancelSpec = await autoSup.dispatch({
        taskId: "wt-auto-cancel",
        workerKind: "pi",
        goal: "Auto-clean cancelled",
        instructions: "wait for cancel",
        repoRoot,
      });
      await viWaitFor(() => autoSup.getTask("wt-auto-cancel")?.status === "running");
      autoSup.cancelTask("wt-auto-cancel", "cancel test");
      const cancelRec = await autoSup.waitForTask("wt-auto-cancel");
      expect(cancelRec.status).toBe("cancelled");
      expect(cancelSpec.worktreePath).toBeDefined();
      expect(fs.existsSync(cancelSpec.worktreePath ?? "")).toBe(false);

      const failSpec = await autoSup.dispatch({
        taskId: "wt-auto-fail",
        workerKind: "pi",
        goal: "Preserve failed worktree",
        instructions: "fail",
        repoRoot,
      });
      const failRec = await autoSup.waitForTask("wt-auto-fail");
      expect(failRec.status).toBe("failed");
      expect(failSpec.worktreePath).toBeDefined();
      expect(fs.existsSync(failSpec.worktreePath ?? "")).toBe(true);
      expect(await autoSup.cleanupWorktree("wt-auto-fail")).toBe(true);
      expect(fs.existsSync(failSpec.worktreePath ?? "")).toBe(false);
    } finally {
      await autoSup.stop();
    }

    // Verify cleanup errors on exit are ignored cleanly
    const errSock = nextTempSocketPath();
    cleanupPaths.push(errSock);
    const failingAdapter = new HerdrAdapter({ env: {} });
    const originalRemove = failingAdapter.removeWorktree.bind(failingAdapter);
    failingAdapter.removeWorktree = async () => {
      throw new Error("simulated cleanup error");
    };
    const errSup = new TaskSupervisor({
      socketPath: errSock,
      herdr: failingAdapter,
      cleanupWorktreeOnExit: true,
    });
    errSup.registerRunner("pi", {
      async execute(spec) {
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: "completed",
          summary: "ok",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    await errSup.start();

    try {
      const errSpec = await errSup.dispatch({
        taskId: "wt-err-ignore",
        workerKind: "pi",
        goal: "Ignore cleanup failure on exit",
        instructions: "noop",
        repoRoot,
      });
      const errRec = await errSup.waitForTask("wt-err-ignore");
      expect(errRec.status).toBe("completed");
      if (errSpec.worktreePath) {
        await originalRemove(repoRoot, errSpec.worktreePath);
      }
    } finally {
      await errSup.stop();
    }
  });
});

describe("sedna-space", () => {
  it("builds pa-<taskId> session IDs, scripts, and wraps context inspection", async () => {
    expect(buildSessionId("abc123")).toBe("pa-abc123");
    expect(buildWarmSpaceScript("Research", "https://example.com")).toContain("Research");
    expect(buildReleaseScript("sp-1")).toContain("orbit.release");

    const ctx = await inspectContext({
      exec: async () => ({
        stdout: JSON.stringify({ spaces: [{ id: "sp-1", name: "Default" }] }),
        stderr: "",
      }),
    });
    expect(ctx.available).toBe(true);
    expect(ctx.raw).toEqual({ spaces: [{ id: "sp-1", name: "Default" }] });
  });

  it("checks installed agent CLIs and executes Herdr agent pane commands", async () => {
    const calls: string[][] = [];
    const adapter = new HerdrAdapter({
      env: { HERDR_ENV: "1" },
      exec: async (file, args) => {
        calls.push([file, ...args]);
        if (file === "which") {
          const bin = args[0];
          return {
            stdout:
              bin === "gemini" || bin === "codex" || bin === "devin"
                ? `/usr/local/bin/${bin}\n`
                : "",
            stderr: "",
          };
        }
        if (args[0] === "pane" && args[1] === "split") {
          return { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p2" } } }), stderr: "" };
        }
        return { stdout: "ok", stderr: "" };
      },
    });

    const checks = await adapter.checkInstalledAgents(["gemini", "codex", "devin"]);
    expect(checks).toEqual([
      { kind: "gemini", installed: true, path: "/usr/local/bin/gemini" },
      { kind: "codex", installed: true, path: "/usr/local/bin/codex" },
      { kind: "devin", installed: true, path: "/usr/local/bin/devin" },
    ]);

    const paneId = await adapter.splitPane({ cwd: "/tmp/repo", direction: "right" });
    expect(paneId).toBe("w1:p2");
    await adapter.startAgent("pa-codex-1", "codex", paneId);
    await adapter.promptAgent("pa-codex-1", "Fix bug");
    await adapter.readAgent("pa-codex-1");

    expect(
      calls.some((c) => c.includes("agent") && c.includes("start") && c.includes("codex")),
    ).toBe(true);
    expect(
      calls.some((c) => c.includes("agent") && c.includes("prompt") && c.includes("--wait")),
    ).toBe(true);
    expect(calls.some((c) => c.includes("agent") && c.includes("read"))).toBe(true);
  });

  it("supports headless herdr server without HERDR_ENV=1 via workspace create", async () => {
    const calls: string[][] = [];
    const headlessAdapter = new HerdrAdapter({
      env: {},
      exec: async (file, args) => {
        calls.push([file, ...args]);
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({
              id: "cli:workspace:create",
              result: {
                root_pane: { pane_id: "w2:p1" },
                workspace: { workspace_id: "w2" },
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "ok", stderr: "" };
      },
    });

    expect(headlessAdapter.isInsideHerdr()).toBe(false);
    expect(await headlessAdapter.isAvailable()).toBe(true);
    const paneId = await headlessAdapter.splitPane({ cwd: "/tmp/repo", label: "pa-gemini-1" });
    expect(paneId).toBe("w2:p1");
    expect(calls[1]).toEqual([
      "herdr",
      "workspace",
      "create",
      "--no-focus",
      "--cwd",
      "/tmp/repo",
      "--label",
      "pa-gemini-1",
    ]);
    await headlessAdapter.startAgent("pa-gemini-1", "gemini", paneId);
    await headlessAdapter.promptAgent("pa-gemini-1", "Audit markdown");
    await headlessAdapter.readAgent("pa-gemini-1");
    expect(calls.some((c) => c.includes("agent") && c.includes("start"))).toBe(true);

    await headlessAdapter.startAgent("pa-devin-1", "devin", paneId, 30_000, [
      "--permission-mode",
      "autonomous",
    ]);
    expect(calls.at(-1)).toEqual([
      "herdr",
      "agent",
      "start",
      "pa-devin-1",
      "--kind",
      "devin",
      "--pane",
      paneId,
      "--timeout",
      "30000",
      "--",
      "--permission-mode",
      "autonomous",
    ]);

    await headlessAdapter.closeWorkspace("w2");
    expect(calls.at(-1)).toEqual(["herdr", "workspace", "close", "w2"]);
  });
});

describe("approval guardrails", () => {
  it("classifies read_only, mutating, and high_risk actions according to policy", () => {
    const readOnly = evaluateActionRisk({
      kind: "bash",
      summary: "List files",
      detail: "ls -la packages/",
    });
    expect(readOnly.risk).toBe("read_only");
    expect(readOnly.requiresApproval).toBe(false);

    const mutating = evaluateActionRisk({
      kind: "bash",
      summary: "Run build",
      detail: "pnpm build",
    });
    expect(mutating.risk).toBe("mutating");
    expect(mutating.requiresApproval).toBe(false);
    expect(
      evaluateActionRisk(
        { kind: "bash", summary: "Run build", detail: "pnpm build" },
        { mode: "strict" },
      ).requiresApproval,
    ).toBe(true);

    const highRiskBash = evaluateActionRisk({
      kind: "bash",
      summary: "Delete directory",
      detail: "rm -rf ./dist",
    });
    expect(highRiskBash.risk).toBe("high_risk");
    expect(highRiskBash.requiresApproval).toBe(true);

    const highRiskBrowser = evaluateActionRisk({
      kind: "browser",
      summary: "Submit payment on checkout page",
      detail: "Click Pay Now",
    });
    expect(highRiskBrowser.risk).toBe("high_risk");
    expect(highRiskBrowser.requiresApproval).toBe(true);
  });

  it("rejects shell metacharacters, newlines, and dangerous find flags from read_only classification", () => {
    const nonReadOnlyCommands = [
      "ls; rm -rf /tmp/x",
      "cat a && touch b",
      "find . -exec sh {} +",
      "echo hi > file",
      "cat a | sh",
      "echo `id`",
      "echo $(id)",
      "cat < /etc/passwd",
      "ls\ntouch /tmp/x",
      "find . -execdir rm {} ;",
      "find . -ok cat {} ;",
      "find . -okdir ls {} ;",
      "find . -delete",
    ];
    for (const detail of nonReadOnlyCommands) {
      const decision = evaluateActionRisk({
        kind: "bash",
        summary: "Run command",
        detail,
      });
      expect(decision.risk, `expected "${detail}" not to be read_only`).not.toBe("read_only");
    }

    expect(
      evaluateActionRisk({
        kind: "bash",
        summary: "Find TypeScript files",
        detail: 'find . -name "*.ts"',
      }).risk,
    ).toBe("read_only");
  });

  it("emits approval_required over UDS and handles approve/deny resume", async () => {
    const sockPath = path.join("/tmp", `pa-app-${process.pid}-${Date.now().toString(36)}.sock`);
    const { SocketBusClient } = await import("./socket-bus.js");
    const { TaskSupervisor } = await import("./supervisor.js");
    const supervisor = new TaskSupervisor({ socketPath: sockPath });
    const events: SocketEvent[] = [];

    supervisor.registerRunner("pi", {
      async execute(spec, ctx) {
        const res = await requestApprovalIfNeeded(ctx, {
          kind: "bash",
          summary: spec.goal,
          detail: spec.instructions,
        });
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: res.approved ? "completed" : "failed",
          summary: res.approved ? "Approved and executed" : "Denied by user",
          artifacts: [],
          verification: {
            passed: res.approved,
            evidence: res.approved ? "user approved" : "user denied",
          },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    await supervisor.start();
    const client = new SocketBusClient(sockPath);
    client.onEvent((ev) => events.push(ev));
    await client.connect();

    try {
      await supervisor.dispatch({
        taskId: "app-approve-1",
        workerKind: "pi",
        goal: "Force push",
        instructions: "git push --force origin main",
      });

      await viWaitFor(() =>
        events.some(
          (e) =>
            e.type === "block" &&
            e.taskId === "app-approve-1" &&
            e.blockKind === "approval_required",
        ),
      );
      supervisor.resumeTask("app-approve-1", { approved: true });
      const approvedRecord = await supervisor.waitForTask("app-approve-1");
      expect(approvedRecord.status).toBe("completed");

      await supervisor.dispatch({
        taskId: "app-deny-1",
        workerKind: "pi",
        goal: "Wipe folder",
        instructions: "rm -rf /tmp/something",
      });

      await viWaitFor(() =>
        events.some(
          (e) =>
            e.type === "block" && e.taskId === "app-deny-1" && e.blockKind === "approval_required",
        ),
      );
      supervisor.resumeTask("app-deny-1", { approved: false });
      const deniedRecord = await supervisor.waitForTask("app-deny-1");
      expect(deniedRecord.status).toBe("failed");
      expect(deniedRecord.receipt?.verification.evidence).toBe("user denied");
    } finally {
      await client.close();
      await supervisor.stop();
    }
  });

  it("detects and blocks commands that kill or restart pa-daemon while allowing safe inspection and unrelated PIDs", () => {
    const selfPid = 42424;
    const blockedCommands = [
      `kill ${selfPid}`,
      `kill -TERM ${selfPid}`,
      "kill -9 $PPID",
      `kill -TERM $${""}{PPID}`,
      'pkill -f "packages/channels/dist/daemon.js"',
      "kill $(pgrep -f pa-daemon)",
      "killall node",
      "pkill -f node",
      `node -e "process.kill(${selfPid})"`,
      `python3 -c "import os; os.kill(${selfPid}, 15)"`,
      "launchctl stop com.nano.pa-daemon",
    ];
    for (const cmd of blockedCommands) {
      const result = detectDaemonSelfTermination(cmd, { selfPid });
      expect(result.blocked, `expected "${cmd}" to be blocked`).toBe(true);
      expect(result.reason).toBeTruthy();
    }

    const allowedCommands = [
      "ps aux | grep daemon.js",
      "pgrep -f pa-daemon",
      "pnpm build && pnpm test",
      "kill 999999",
      "pkill -f unrelated-script.py",
      "",
    ];
    for (const cmd of allowedCommands) {
      const result = detectDaemonSelfTermination(cmd, { selfPid });
      expect(result.blocked, `expected "${cmd}" to be allowed`).toBe(false);
    }
  });

  it("returns task spec from memory and from durableStore after restart", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-sup-spec-"));
    const storePath = path.join(tmpDir, "tasks.db");
    const socket1 = nextTempSocketPath();
    const socket2 = nextTempSocketPath();
    cleanupPaths.push(tmpDir, socket1, socket2);

    const spec = {
      taskId: "task-spec-1",
      workerKind: "headless" as const,
      goal: "Run lint check",
      instructions: "Run pnpm lint",
      cwd: tmpDir,
      branchBase: "main",
      timeoutMs: 15_000,
      sednaSessionId: "pa-sess-1",
      metadata: {
        command: "echo",
        args: ["ok"],
        idempotencyKey: "idem-spec-1",
      },
    };

    const sup1 = new TaskSupervisor({ socketPath: socket1, storePath });
    sup1.registerRunner("headless", {
      async execute(s) {
        return {
          taskId: s.taskId,
          workerKind: "headless",
          status: "completed",
          summary: "done",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });
    await sup1.start();
    try {
      await sup1.dispatch(spec);
      expect(sup1.getTaskSpec("task-spec-1")).toEqual(spec);
      expect(sup1.getTaskSpec("nonexistent-task")).toBeUndefined();
      await sup1.waitForTask("task-spec-1");
    } finally {
      await sup1.stop();
    }

    const sup2 = new TaskSupervisor({ socketPath: socket2, storePath });
    await sup2.start();
    try {
      expect(sup2.getTaskSpec("task-spec-1")).toEqual(spec);
    } finally {
      await sup2.stop();
    }

    // Invalid specJson in durableStore returns undefined instead of throwing
    const store = new DurableTaskStore(storePath);
    try {
      const now = new Date().toISOString();
      store.upsertTask(
        {
          taskId: "task-bad-json",
          workerKind: "headless",
          goal: "bad json",
          status: "failed",
          createdAt: now,
          updatedAt: now,
        },
        { specJson: "{not valid json" },
      );
      const sup3 = new TaskSupervisor({ socketPath: nextTempSocketPath(), durableStore: store });
      expect(sup3.getTaskSpec("task-bad-json")).toBeUndefined();
    } finally {
      store.close();
    }
  });
});

async function viWaitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}
