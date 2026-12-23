import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecFileFn } from "./herdr-adapter.js";
import { TernAdapter } from "./tern-adapter.js";

const execFileAsync = promisify(execFile);
const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

interface RecordedCall {
  file: string;
  args: string[];
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number };
}

function makeMockExec(
  handler: (
    file: string,
    args: string[],
    options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number },
  ) => Promise<{ stdout: string; stderr: string }>,
): { exec: ExecFileFn; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const exec: ExecFileFn = async (file, args, options) => {
    calls.push({ file, args, options });
    return handler(file, args, options);
  };
  return { exec, calls };
}

describe("TernAdapter", () => {
  describe("status and isAvailable", () => {
    it("returns counts when tern inspect succeeds", async () => {
      const payload = {
        sessions: [{ id: 1 }, { id: 8589934595 }],
        detached: [],
        panes: [{ id: 10 }, { id: 11 }, { id: 12 }],
        clients: [{ id: 99 }],
      };
      const { exec, calls } = makeMockExec(async () => ({
        stdout: JSON.stringify(payload),
        stderr: "",
      }));
      const adapter = new TernAdapter({ ternBin: "/opt/homebrew/bin/tern", exec });

      const status = await adapter.status();
      expect(status).toEqual({
        available: true,
        sessionCount: 2,
        paneCount: 3,
        clientCount: 1,
        raw: payload,
      });
      expect(await adapter.isAvailable()).toBe(true);
      expect(calls[0]?.file).toBe("/opt/homebrew/bin/tern");
      expect(calls[0]?.args).toEqual(["inspect", "--json"]);
      expect(calls[0]?.options?.timeout).toBe(3000);
    });

    it("returns unavailable when tern inspect fails", async () => {
      const { exec } = makeMockExec(async () => {
        throw new Error("ENOENT");
      });
      const adapter = new TernAdapter({ exec });

      expect(await adapter.status()).toEqual({
        available: false,
        sessionCount: 0,
        paneCount: 0,
        clientCount: 0,
      });
      expect(await adapter.isAvailable()).toBe(false);
    });
  });

  describe("listSessions", () => {
    it("normalizes 64-bit numeric IDs to strings and flattens tabs[].blocks[]", async () => {
      const { exec, calls } = makeMockExec(async () => ({
        stdout: JSON.stringify({
          sessions: [
            {
              id: 8589934595,
              name: "worker-1",
              shown: true,
              tabs: [
                {
                  id: 8589934596,
                  number: 1,
                  name: "main",
                  shown: true,
                  blocks: [
                    {
                      id: 8589934597,
                      title: "codex",
                      cwd: "/tmp/repo",
                      program: "env",
                      args: ["TERN_TSP=0", "codex"],
                      command: "env TERN_TSP=0 codex",
                      cols: 120,
                      rows: 40,
                      exited: null,
                      keep_open: true,
                      hibernated: false,
                      keep_awake: false,
                      focused: true,
                      live: true,
                    },
                  ],
                },
                {
                  id: 8589934598,
                  number: 2,
                  name: "logs",
                  shown: false,
                  blocks: [
                    {
                      id: 8589934599,
                      title: "tail",
                      cwd: "/tmp/repo",
                      exited: 0,
                      keep_open: false,
                      focused: false,
                      live: false,
                    },
                  ],
                },
              ],
            },
          ],
          detached: [],
        }),
        stderr: "",
      }));
      const adapter = new TernAdapter({ exec });

      const sessions = await adapter.listSessions();
      expect(calls[0]?.args).toEqual(["ls", "--json"]);
      expect(sessions).toEqual([
        {
          id: "8589934595",
          name: "worker-1",
          shown: true,
          blocks: [
            {
              id: "8589934597",
              title: "codex",
              cwd: "/tmp/repo",
              program: "env",
              args: ["TERN_TSP=0", "codex"],
              command: "env TERN_TSP=0 codex",
              exited: null,
              keepOpen: true,
              focused: true,
              live: true,
            },
            {
              id: "8589934599",
              title: "tail",
              cwd: "/tmp/repo",
              exited: 0,
              keepOpen: false,
              focused: false,
              live: false,
            },
          ],
        },
      ]);
    });
  });

  describe("newSession", () => {
    it("defaults keepOpen and disableTsp, places flags before --, and injects socket/config env", async () => {
      const baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", CUSTOM: "yes" };
      const { exec, calls } = makeMockExec(async () => ({
        stdout: JSON.stringify({
          session: 8589934595,
          tab: 8589934596,
          block: 8589934597,
        }),
        stderr: "",
      }));
      const adapter = new TernAdapter({
        socketPath: "/tmp/tern-test.sock",
        configDir: "/tmp/tern-cfg",
        env: baseEnv,
        exec,
      });

      const created = await adapter.newSession({
        name: "job-1",
        cwd: "/tmp/work",
        command: ["sh", "-c", "echo hi"],
      });

      expect(created).toEqual({
        sessionId: "8589934595",
        tabId: "8589934596",
        blockId: "8589934597",
      });
      expect(calls[0]?.args).toEqual([
        "new",
        "session",
        "job-1",
        "--cwd",
        "/tmp/work",
        "--keep-open",
        "--json",
        "--",
        "env",
        "TERN_TSP=0",
        "sh",
        "-c",
        "echo hi",
      ]);
      expect(calls[0]?.options?.env).toEqual({
        PATH: "/usr/bin:/bin",
        CUSTOM: "yes",
        TERN_DAEMON_SOCKET: "/tmp/tern-test.sock",
        TERN_CONFIG_DIR: "/tmp/tern-cfg",
      });
      expect(baseEnv.TERN_DAEMON_SOCKET).toBeUndefined();
      expect(baseEnv.TERN_CONFIG_DIR).toBeUndefined();
    });

    it("supports keepOpen: false, endOnSuccess: true, and disableTsp: false", async () => {
      const { exec, calls } = makeMockExec(async () => ({
        stdout: JSON.stringify({ session: 1, tab: 2, block: 3 }),
        stderr: "",
      }));
      const adapter = new TernAdapter({ exec });

      await adapter.newSession({
        name: "job-2",
        cwd: "/tmp/work",
        keepOpen: false,
        endOnSuccess: true,
        disableTsp: false,
        command: ["node", "script.js"],
      });

      expect(calls[0]?.args).toEqual([
        "new",
        "session",
        "job-2",
        "--cwd",
        "/tmp/work",
        "--end-on-success",
        "--json",
        "--",
        "node",
        "script.js",
      ]);
    });

    it("omits -- separator when no command is provided", async () => {
      const { exec, calls } = makeMockExec(async () => ({
        stdout: JSON.stringify({ session: 1, tab: 2, block: 3 }),
        stderr: "",
      }));
      const adapter = new TernAdapter({ exec });

      await adapter.newSession({ name: "shell", cwd: "/tmp/work" });

      expect(calls[0]?.args).toEqual([
        "new",
        "session",
        "shell",
        "--cwd",
        "/tmp/work",
        "--keep-open",
        "--json",
      ]);
    });
  });

  describe("capture and send methods", () => {
    it("captures block text with optional flags", async () => {
      const { exec, calls } = makeMockExec(async () => ({
        stdout: JSON.stringify({ block: 8589934597, text: "hello world\n" }),
        stderr: "",
      }));
      const adapter = new TernAdapter({ exec });

      expect(await adapter.capture("8589934597")).toBe("hello world\n");
      expect(calls[0]?.args).toEqual(["capture", "8589934597", "--json"]);

      expect(
        await adapter.capture("8589934597", {
          scrollback: true,
          surfaces: true,
          ansi: true,
        }),
      ).toBe("hello world\n");
      expect(calls[1]?.args).toEqual([
        "capture",
        "8589934597",
        "--scrollback",
        "--surfaces",
        "--ansi",
        "--json",
      ]);
    });

    it("sends text, paste, and keys without shell interpolation", async () => {
      const { exec, calls } = makeMockExec(async () => ({
        stdout: JSON.stringify({ block: 8589934597 }),
        stderr: "",
      }));
      const adapter = new TernAdapter({ exec });

      await adapter.sendText("8589934597", "echo $(whoami)");
      await adapter.sendPaste("8589934597", "line1\nline2");
      await adapter.sendKeys("8589934597", ["Ctrl+C", "Enter"]);
      await adapter.sendKeys("8589934597", []);

      expect(calls).toHaveLength(3);
      expect(calls[0]?.args).toEqual(["send", "8589934597", "text", "echo $(whoami)", "--json"]);
      expect(calls[1]?.args).toEqual(["send", "8589934597", "paste", "line1\nline2", "--json"]);
      expect(calls[2]?.args).toEqual(["send", "8589934597", "keys", "Ctrl+C", "Enter", "--json"]);
    });
  });

  describe("wait", () => {
    it("handles exit status 0", async () => {
      const { exec, calls } = makeMockExec(async () => ({
        stdout: JSON.stringify({ block: 8589934595, status: 0 }),
        stderr: "",
      }));
      const adapter = new TernAdapter({ exec });

      const result = await adapter.wait("8589934595", { timeoutSeconds: 10 });
      expect(calls[0]?.args).toEqual([
        "wait",
        "8589934595",
        "--until",
        "exit",
        "--timeout",
        "10",
        "--json",
      ]);
      expect(calls[0]?.options?.timeout).toBe(15000);
      expect(result).toEqual({
        blockId: "8589934595",
        status: 0,
        timedOut: false,
        raw: { block: 8589934595, status: 0 },
      });
    });

    it("parses non-zero child exit code from rejected err.stdout JSON", async () => {
      const { exec } = makeMockExec(async () => {
        const err = Object.assign(new Error("Command failed with exit code 42"), {
          code: 42,
          stdout: JSON.stringify({ block: 8589934595, status: 42 }),
          stderr: "",
        });
        throw err;
      });
      const adapter = new TernAdapter({ exec });

      const result = await adapter.wait("8589934595");
      expect(result).toEqual({
        blockId: "8589934595",
        status: 42,
        timedOut: false,
        raw: { block: 8589934595, status: 42 },
      });
    });

    it("formats until prompt and idleMs options", async () => {
      const { exec, calls } = makeMockExec(async () => ({
        stdout: JSON.stringify({ block: 8589934595 }),
        stderr: "",
      }));
      const adapter = new TernAdapter({ exec });

      await adapter.wait("8589934595", { until: "prompt" });
      await adapter.wait("8589934595", { until: { idleMs: 500 } });

      expect(calls[0]?.args).toEqual(["wait", "8589934595", "--until", "prompt", "--json"]);
      expect(calls[1]?.args).toEqual(["wait", "8589934595", "--until", "idle=500", "--json"]);
    });

    it("returns timedOut: true on ETIMEDOUT and timeout messages", async () => {
      const { exec: execCode } = makeMockExec(async () => {
        throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT", stdout: "", stderr: "" });
      });
      expect(await new TernAdapter({ exec: execCode }).wait("1")).toEqual({
        blockId: "1",
        timedOut: true,
      });

      const { exec: execMsg } = makeMockExec(async () => {
        throw Object.assign(new Error("wait failed"), {
          code: 1,
          stdout: "",
          stderr: "error: wait timed out after 5s",
        });
      });
      expect(await new TernAdapter({ exec: execMsg }).wait("1")).toEqual({
        blockId: "1",
        timedOut: true,
      });

      const { exec: execKilled } = makeMockExec(async () => {
        throw Object.assign(new Error("killed"), { killed: true, stdout: "", stderr: "" });
      });
      expect(await new TernAdapter({ exec: execKilled }).wait("1")).toEqual({
        blockId: "1",
        timedOut: true,
      });
    });

    it("rethrows non-timeout errors without JSON status", async () => {
      const boom = Object.assign(new Error("block not found"), {
        code: 1,
        stdout: "",
        stderr: "error: unknown block",
      });
      const { exec } = makeMockExec(async () => {
        throw boom;
      });
      await expect(new TernAdapter({ exec }).wait("999")).rejects.toBe(boom);
    });
  });

  describe("processInfo, closeBlock, and killSession", () => {
    it("returns parsed processInfo or null on failure", async () => {
      const info = { pane: 1, child: 123, group: 123, foreground: 456 };
      const { exec: execOk, calls } = makeMockExec(async () => ({
        stdout: JSON.stringify(info),
        stderr: "",
      }));
      expect(await new TernAdapter({ exec: execOk }).processInfo("8589934597")).toEqual(info);
      expect(calls[0]?.args).toEqual(["process", "8589934597", "--json"]);

      const { exec: execFail } = makeMockExec(async () => {
        throw new Error("gone");
      });
      expect(await new TernAdapter({ exec: execFail }).processInfo("8589934597")).toBeNull();
    });

    it("closes blocks and kills sessions with --json", async () => {
      const { exec, calls } = makeMockExec(async () => ({
        stdout: JSON.stringify({}),
        stderr: "",
      }));
      const adapter = new TernAdapter({ exec });

      await adapter.closeBlock("8589934597");
      await adapter.killSession("worker-1");

      expect(calls[0]?.args).toEqual(["close", "8589934597", "--json"]);
      expect(calls[1]?.args).toEqual(["kill", "session", "worker-1", "--json"]);
    });
  });

  describe("worktree delegation", () => {
    it("creates and removes a git worktree via git-worktree.ts", async () => {
      const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pa-tern-wt-"));
      cleanupDirs.push(repoRoot);
      await execFileAsync("git", ["init", "-b", "main", repoRoot]);
      await execFileAsync("git", ["-C", repoRoot, "config", "user.name", "Test User"]);
      await execFileAsync("git", ["-C", repoRoot, "config", "user.email", "test@example.com"]);
      fs.writeFileSync(path.join(repoRoot, "README.md"), "# test\n", "utf8");
      await execFileAsync("git", ["-C", repoRoot, "add", "README.md"]);
      await execFileAsync("git", ["-C", repoRoot, "commit", "-m", "init"]);

      const adapter = new TernAdapter({ exec: vi.fn() });
      const wt = await adapter.createWorktree(repoRoot, "tern-task-1");

      expect(wt.backend).toBe("git-worktree");
      expect(wt.branch).toBe("pa/tern-task-1");
      expect(fs.existsSync(wt.worktreePath)).toBe(true);

      await adapter.removeWorktree(repoRoot, wt.worktreePath, {
        force: true,
        deleteBranch: true,
        branch: wt.branch,
      });
      expect(fs.existsSync(wt.worktreePath)).toBe(false);
    });
  });

  describe("checkInstalledAgents", () => {
    it("checks default agents with which and reports installed paths", async () => {
      const { exec, calls } = makeMockExec(async (file, args) => {
        if (file === "which" && args[0] === "codex") {
          return { stdout: "/opt/homebrew/bin/codex\n", stderr: "" };
        }
        if (file === "which" && args[0] === "agy") {
          return { stdout: "/usr/local/bin/agy\n", stderr: "" };
        }
        throw new Error("not found");
      });
      const adapter = new TernAdapter({ exec });

      const result = await adapter.checkInstalledAgents();
      expect(calls.map((call) => [call.file, call.args])).toEqual([
        ["which", ["gemini"]],
        ["which", ["codex"]],
        ["which", ["devin"]],
        ["which", ["pi"]],
        ["which", ["agy"]],
      ]);
      expect(result).toEqual([
        { kind: "gemini", installed: false },
        { kind: "codex", installed: true, path: "/opt/homebrew/bin/codex" },
        { kind: "devin", installed: false },
        { kind: "pi", installed: false },
        { kind: "agy", installed: true, path: "/usr/local/bin/agy" },
      ]);
    });
  });
});
