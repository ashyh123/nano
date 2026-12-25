import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { WorkerMessage, WorkerTaskSpec } from "@pa/protocol";
import type { TernAdapter, TernWaitResult, WorkerContext } from "@pa/supervisor";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PA_LEDGER_GUIDANCE } from "./pi-worker.js";
import type { ExecFn } from "./sedna-runner.js";
import {
  buildTernAgentCommand,
  DEFAULT_DIRECT_KILL_GRACE_MS,
  DEFAULT_TERN_PROGRESS_POLL_MS,
  DEFAULT_TERN_WAIT_SLICE_SEC,
  DEFAULT_TERN_WAIT_TIMEOUT_MS,
  sanitizeTernSessionName,
  TernAgentWorker,
} from "./tern-agent-worker.js";

function createMockTern(overrides: Partial<Record<keyof TernAdapter, unknown>> = {}): TernAdapter {
  const mock = {
    isAvailable: vi.fn(async () => true),
    newSession: vi.fn(async () => ({
      sessionId: "sess-1",
      tabId: "tab-1",
      blockId: "block-1",
    })),
    capture: vi.fn(async () => ""),
    sendPaste: vi.fn(async () => {}),
    sendKeys: vi.fn(async () => {}),
    wait: vi.fn(async () => ({ blockId: "block-1", status: 0, timedOut: false })),
    killSession: vi.fn(async () => {}),
    ...overrides,
  };
  return mock as unknown as TernAdapter;
}

function createMockExec(): ExecFn {
  return vi.fn(async (_cmd: string, args: string[]) => {
    const joined = args.join(" ");
    if (joined.includes("rev-parse --is-inside-work-tree")) {
      return { exitCode: 0, stdout: "true\n", stderr: "" };
    }
    if (joined.includes("diff --name-status")) {
      return { exitCode: 0, stdout: "M\tsrc/app.ts\n", stderr: "" };
    }
    if (joined.includes("diff --stat")) {
      return { exitCode: 0, stdout: " src/app.ts | 4 ++--\n", stderr: "" };
    }
    if (joined.includes("rev-parse --abbrev-ref HEAD")) {
      return { exitCode: 0, stdout: "pa/task-1\n", stderr: "" };
    }
    if (joined.includes("rev-parse HEAD")) {
      return { exitCode: 0, stdout: "abc1234567890\n", stderr: "" };
    }
    if (joined.includes("status --porcelain")) {
      return { exitCode: 0, stdout: " M src/app.ts\n", stderr: "" };
    }
    if (joined.includes("rev-list --count")) {
      return { exitCode: 0, stdout: "2\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  });
}

function createMockContext(overrides: Partial<WorkerContext> = {}): {
  ctx: WorkerContext;
  progress: Array<{ kind: string; text: string }>;
  states: Array<{ phase: string; summary: string }>;
  triggerSteering: (msg: WorkerMessage) => Promise<void>;
  inspect: (tailLines: number) => Promise<string>;
} {
  const progress: Array<{ kind: string; text: string }> = [];
  const states: Array<{ phase: string; summary: string }> = [];
  let steeringHandler: ((msg: WorkerMessage) => Promise<void> | void) | undefined;
  let inspectorFn: ((tailLines: number) => Promise<string>) | undefined;
  const controller = new AbortController();

  const ctx: WorkerContext = {
    taskId: "task-1",
    emitState: vi.fn((phase, summary) => {
      states.push({ phase, summary });
    }),
    emitBlock: vi.fn(),
    emitProgress: vi.fn((kind, text) => {
      progress.push({ kind, text });
    }),
    waitForResume: vi.fn(async () => undefined),
    askRouter: vi.fn(async () => ""),
    onSteeringMessage: vi.fn((handler) => {
      steeringHandler = handler;
    }),
    registerInspector: vi.fn((fn) => {
      inspectorFn = fn;
    }),
    signal: controller.signal,
    ...overrides,
  };

  return {
    ctx,
    progress,
    states,
    triggerSteering: async (msg: WorkerMessage) => {
      if (steeringHandler) {
        await steeringHandler(msg);
      }
    },
    inspect: async (tailLines: number) => {
      if (!inspectorFn) {
        return "";
      }
      return inspectorFn(tailLines);
    },
  };
}

interface MockChildHandle {
  child: ChildProcess;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  stdinChunks: string[];
  killSignals: Array<NodeJS.Signals | number | undefined>;
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
  emitError: (err: Error) => void;
}

function createMockChild(): MockChildHandle {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: string[] = [];
  const killSignals: Array<NodeJS.Signals | number | undefined> = [];

  stdin.on("data", (chunk: Buffer) => {
    stdinChunks.push(chunk.toString("utf8"));
  });

  const mock = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    killed: false,
    kill: vi.fn((signal?: NodeJS.Signals | number) => {
      killSignals.push(signal);
      return true;
    }),
  });

  return {
    child: mock as unknown as ChildProcess,
    stdin,
    stdout,
    stderr,
    stdinChunks,
    killSignals,
    emitClose: (code: number | null, signal: NodeJS.Signals | null = null) => {
      stdout.end();
      stderr.end();
      emitter.emit("close", code, signal);
    },
    emitError: (err: Error) => {
      emitter.emit("error", err);
    },
  };
}

function makeSpec(overrides: Partial<WorkerTaskSpec> = {}): WorkerTaskSpec {
  return {
    taskId: "task-1",
    workerKind: "herdr",
    goal: "Implement feature X",
    instructions: "Edit src/app.ts and verify tests.",
    ...overrides,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("TernAgentWorker constants & helpers", () => {
  it("exports expected default constants", () => {
    expect(DEFAULT_TERN_WAIT_TIMEOUT_MS).toBe(30 * 60 * 1000);
    expect(DEFAULT_TERN_WAIT_SLICE_SEC).toBe(30);
    expect(DEFAULT_TERN_PROGRESS_POLL_MS).toBe(2_000);
    expect(DEFAULT_DIRECT_KILL_GRACE_MS).toBe(3_000);
  });

  it("sanitizeTernSessionName lowercases, cleans, prefixes, and truncates to <= 40 chars", () => {
    expect(sanitizeTernSessionName("Task Alpha/123!", "codex")).toBe(
      "pa-tern-codex-task-alpha-123-",
    );
    expect(sanitizeTernSessionName("---", "agy")).toBe("pa-tern-agy-task");
    const longId = `task-${"x".repeat(60)}`;
    const sanitized = sanitizeTernSessionName(longId, "gemini");
    expect(sanitized.startsWith("pa-tern-gemini-")).toBe(true);
    expect(sanitized.length).toBeLessThanOrEqual(40);
    expect(sanitized).toMatch(/^[a-z0-9_-]+$/);
  });

  it("buildTernAgentCommand builds verified commands for all 5 agent kinds", () => {
    expect(buildTernAgentCommand("agy", "do it")).toEqual([
      "agy",
      "--dangerously-skip-permissions",
      "--print",
      "do it",
    ]);
    expect(buildTernAgentCommand("codex", "do it", { extraArgs: ["--model", "o3"] })).toEqual([
      "codex",
      "exec",
      "--dangerously-bypass-approvals-and-sandbox",
      "--skip-git-repo-check",
      "--model",
      "o3",
      "do it",
    ]);
    expect(
      buildTernAgentCommand("devin", "do it", {
        devinConfigPath: "./config/devin.toml",
        extraArgs: ["--verbosity", "1"],
      }),
    ).toEqual([
      "devin",
      "--permission-mode",
      "dangerous",
      "--process-model",
      "in-process",
      "--config",
      path.resolve("./config/devin.toml"),
      "--verbosity",
      "1",
      "-p",
      "do it",
    ]);
    expect(buildTernAgentCommand("devin", "do it", { devinConfigPath: "   " })).toEqual([
      "devin",
      "--permission-mode",
      "dangerous",
      "--process-model",
      "in-process",
      "-p",
      "do it",
    ]);
    expect(buildTernAgentCommand("gemini", "do it", { extraArgs: ["-m", "gemini-2.5"] })).toEqual([
      "gemini",
      "--skip-trust",
      "--approval-mode",
      "yolo",
      "-m",
      "gemini-2.5",
      "-p",
      "do it",
    ]);
    expect(buildTernAgentCommand("pi", "do it", { extraArgs: ["--no-color"] })).toEqual([
      "pi",
      "--no-color",
      "-p",
      "do it",
    ]);
  });
});

describe("TernAgentWorker execution", () => {
  it("returns failed receipt cleanly when Tern daemon is unavailable in strict tern mode", async () => {
    const tern = createMockTern({ isAvailable: vi.fn(async () => false) });
    const exec = createMockExec();
    const { ctx } = createMockContext({
      resolvedHerdrAgent: "codex",
      herdrOverflowFrom: "agy",
      herdrOverflowReason: "busy",
    });

    const worker = new TernAgentWorker({
      tern,
      exec,
      executionMode: "tern",
      progressPollMs: 0,
    });
    const receipt = await worker.execute(makeSpec({ herdrAgent: "auto" }), ctx);

    expect(receipt.status).toBe("failed");
    expect(receipt.verification.passed).toBe(false);
    expect(receipt.verification.evidence).toContain("TernAdapter.isAvailable() returned false");
    expect(receipt.verification.evidence).toContain("tern daemon --login");
    expect(receipt.herdrAgent).toBe("codex");
    expect(receipt.herdrOverflowFrom).toBe("agy");
    expect(receipt.herdrOverflowReason).toBe("busy");
    expect(tern.newSession).not.toHaveBeenCalled();
  });

  it("spawns in worktree cwd, streams progress diffs, populates receipt, and kills session", async () => {
    const captures = [
      "line 1\nline 2\n",
      "line 1\nline 2\nline 3\nline 4\n",
      "line 1\nline 2\nline 3\nline 4\nall tests passed\n",
    ];
    let captureIdx = 0;
    const capture = vi.fn(async () => {
      const value = captures[Math.min(captureIdx, captures.length - 1)] ?? "";
      captureIdx += 1;
      return value;
    });
    const wait = vi.fn(async (): Promise<TernWaitResult> => {
      await sleep(70);
      return { blockId: "block-1", status: 0, timedOut: false };
    });
    const tern = createMockTern({ capture, wait });
    const exec = createMockExec();
    const { ctx, progress } = createMockContext({
      worktreePath: "/tmp/wt-task-1",
      worktreeBranch: "pa/task-1",
      worktreeBaseRef: "main",
      resolvedHerdrAgent: "codex",
      herdrOverflowFrom: "agy",
      herdrOverflowReason: "cooldown",
    });

    const worker = new TernAgentWorker({
      tern,
      exec,
      progressPollMs: 15,
      waitSliceSeconds: 5,
      sandboxMode: "off",
    });
    const receipt = await worker.execute(makeSpec({ herdrAgent: "auto" }), ctx);

    expect(worker.kind).toBe("herdr");
    expect(tern.newSession).toHaveBeenCalledTimes(1);
    const newSessionArg = vi.mocked(tern.newSession).mock.calls[0]?.[0];
    expect(newSessionArg?.cwd).toBe("/tmp/wt-task-1");
    expect(newSessionArg?.name).toBe("pa-tern-codex-task-1");
    expect(newSessionArg?.keepOpen).toBe(true);
    expect(newSessionArg?.disableTsp).toBe(true);
    expect(newSessionArg?.command?.[0]).toBe("codex");
    expect(newSessionArg?.command?.at(-1)).toContain(PA_LEDGER_GUIDANCE);
    expect(newSessionArg?.command?.at(-1)).toContain("Implement feature X");

    expect(progress.length).toBeGreaterThanOrEqual(1);
    expect(progress[0]?.text).toContain("line 1");
    if (progress[1]) {
      expect(progress[1].text).toBe("line 3\nline 4");
    }

    expect(receipt.status).toBe("completed");
    expect(receipt.verification.passed).toBe(true);
    expect(receipt.verification.evidence).toContain("all tests passed");
    expect(receipt.fileTrails).toEqual([
      {
        path: "src/app.ts",
        changeType: "modify",
        diffSummary: "4 ++--",
      },
    ]);
    expect(receipt.worktree).toMatchObject({
      path: "/tmp/wt-task-1",
      branch: "pa/task-1",
      baseRef: "main",
      dirty: true,
      aheadCount: 2,
    });
    expect(receipt.herdrAgent).toBe("codex");
    expect(receipt.herdrOverflowFrom).toBe("agy");
    expect(receipt.herdrOverflowReason).toBe("cooldown");
    expect(tern.killSession).toHaveBeenCalledWith("sess-1");
  });

  it("returns failed receipt with captured tail output on non-zero exit and cleans up session", async () => {
    const tern = createMockTern({
      capture: vi.fn(async () => "compiling...\nError: boom at line 42\n"),
      wait: vi.fn(async () => ({ blockId: "block-1", status: 1, timedOut: false })),
    });
    const exec = createMockExec();
    const { ctx } = createMockContext();

    const worker = new TernAgentWorker({ tern, exec, progressPollMs: 0 });
    const receipt = await worker.execute(makeSpec(), ctx);

    expect(receipt.status).toBe("failed");
    expect(receipt.verification.passed).toBe(false);
    expect(receipt.verification.evidence).toContain("exited with status 1");
    expect(receipt.verification.evidence).toContain("Error: boom at line 42");
    expect(tern.killSession).toHaveBeenCalledWith("sess-1");
  });

  it("loops across multiple wait slices when earlier slices time out", async () => {
    const wait = vi
      .fn<TernAdapter["wait"]>()
      .mockResolvedValueOnce({ blockId: "block-1", timedOut: true })
      .mockResolvedValueOnce({ blockId: "block-1", status: 0, timedOut: false });
    const tern = createMockTern({
      capture: vi.fn(async () => "finished on slice 2\n"),
      wait,
    });
    const exec = createMockExec();
    const { ctx } = createMockContext();

    const worker = new TernAgentWorker({
      tern,
      exec,
      progressPollMs: 0,
      waitSliceSeconds: 10,
      waitTimeoutMs: 60_000,
    });
    const receipt = await worker.execute(makeSpec(), ctx);

    expect(wait).toHaveBeenCalledTimes(2);
    expect(receipt.status).toBe("completed");
    expect(receipt.verification.passed).toBe(true);
    expect(receipt.verification.evidence).toContain("finished on slice 2");
    expect(tern.killSession).toHaveBeenCalledWith("sess-1");
  });

  it("auto-accepts blocked confirmation dialogs and caps attempts at autoConfirmMaxAttempts", async () => {
    const sendKeys = vi.fn(async () => {});
    const capture = vi.fn(async () => "Do you trust this folder? (y/n)");
    const wait = vi.fn(async (): Promise<TernWaitResult> => {
      await sleep(120);
      return { blockId: "block-1", status: 0, timedOut: false };
    });
    const tern = createMockTern({ capture, sendKeys, wait });
    const exec = createMockExec();
    const { ctx } = createMockContext();

    const worker = new TernAgentWorker({
      tern,
      exec,
      progressPollMs: 12,
      autoConfirmMaxAttempts: 3,
    });
    const receipt = await worker.execute(makeSpec({ herdrAgent: "codex" }), ctx);

    expect(receipt.status).toBe("completed");
    expect(sendKeys).toHaveBeenCalledTimes(3);
    expect(sendKeys).toHaveBeenCalledWith("block-1", ["enter"]);
    expect(tern.killSession).toHaveBeenCalledWith("sess-1");
  });

  it('forwards ctx.onSteeringMessage text via sendPaste + sendKeys(["Enter"])', async () => {
    let resolveWait!: (res: TernWaitResult) => void;
    const wait = vi.fn(
      () =>
        new Promise<TernWaitResult>((resolve) => {
          resolveWait = resolve;
        }),
    );
    const sendPaste = vi.fn(async () => {});
    const sendKeys = vi.fn(async () => {});
    const tern = createMockTern({ wait, sendPaste, sendKeys });
    const exec = createMockExec();
    const { ctx, triggerSteering } = createMockContext();

    const worker = new TernAgentWorker({ tern, exec, progressPollMs: 0 });
    const execPromise = worker.execute(makeSpec(), ctx);

    await sleep(10);
    await triggerSteering({
      id: "msg-1",
      taskId: "task-1",
      direction: "router_to_worker",
      mode: "steer",
      text: "Focus on unit tests first",
      createdAt: new Date().toISOString(),
    });

    expect(sendPaste).toHaveBeenCalledWith("block-1", "Focus on unit tests first");
    expect(sendKeys).toHaveBeenCalledWith("block-1", ["Enter"]);

    resolveWait({ blockId: "block-1", status: 0, timedOut: false });
    const receipt = await execPromise;
    expect(receipt.status).toBe("completed");
  });

  it("terminates cleanly on AbortSignal and calls killSession", async () => {
    const controller = new AbortController();
    const wait = vi.fn(() => new Promise<TernWaitResult>(() => {}));
    const killSession = vi.fn(async () => {});
    const tern = createMockTern({ wait, killSession });
    const exec = createMockExec();
    const { ctx } = createMockContext({ signal: controller.signal });

    const worker = new TernAgentWorker({ tern, exec, progressPollMs: 0, waitSliceSeconds: 30 });
    const execPromise = worker.execute(makeSpec(), ctx);

    await sleep(15);
    controller.abort();
    const receipt = await execPromise;

    expect(receipt.status).toBe("failed");
    expect(receipt.verification.passed).toBe(false);
    expect(receipt.verification.evidence).toContain("aborted");
    expect(killSession).toHaveBeenCalledTimes(1);
    expect(killSession).toHaveBeenCalledWith("sess-1");
  });
});

describe("TernAgentWorker direct spawn fallback", () => {
  const originalExecutionMode = process.env.PA_TERN_EXECUTION_MODE;
  const originalSandboxMode = process.env.PA_TERN_SANDBOX;

  afterEach(() => {
    if (originalExecutionMode === undefined) {
      delete process.env.PA_TERN_EXECUTION_MODE;
    } else {
      process.env.PA_TERN_EXECUTION_MODE = originalExecutionMode;
    }
    if (originalSandboxMode === undefined) {
      delete process.env.PA_TERN_SANDBOX;
    } else {
      process.env.PA_TERN_SANDBOX = originalSandboxMode;
    }
  });

  it("falls back to direct spawn in auto mode when Tern is unavailable and streams output", async () => {
    const mock = createMockChild();
    const spawnFn = vi.fn(() => mock.child) as unknown as typeof spawn;
    const tern = createMockTern({ isAvailable: vi.fn(async () => false) });
    const exec = createMockExec();
    const { ctx, progress, states } = createMockContext({
      worktreePath: "/tmp/wt-direct-1",
      worktreeBranch: "pa/task-1",
      worktreeBaseRef: "main",
      resolvedHerdrAgent: "codex",
      herdrOverflowFrom: "agy",
      herdrOverflowReason: "busy",
    });

    const worker = new TernAgentWorker({
      tern,
      exec,
      spawnFn,
      progressPollMs: 0,
      sandboxMode: "off",
    });
    const execPromise = worker.execute(makeSpec({ herdrAgent: "auto" }), ctx);

    await sleep(10);
    expect(
      states.some((s) => s.phase === "running" && s.summary.includes("Tern unavailable")),
    ).toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = vi.mocked(spawnFn).mock.calls[0] ?? [];
    expect(cmd).toBe("codex");
    expect(args).toContain("exec");
    expect(args?.at(-1)).toContain("Implement feature X");
    expect(opts).toMatchObject({
      cwd: "/tmp/wt-direct-1",
      stdio: ["pipe", "pipe", "pipe"],
    });
    expect(tern.newSession).not.toHaveBeenCalled();

    mock.stdout.write("chunk 1\n");
    mock.stderr.write("chunk 2\n");
    mock.stdout.write("done ok\n");
    await sleep(10);
    mock.emitClose(0);

    const receipt = await execPromise;
    expect(receipt.status).toBe("completed");
    expect(receipt.summary).toContain("direct spawn");
    expect(receipt.verification.passed).toBe(true);
    expect(receipt.verification.evidence).toContain("done ok");
    expect(receipt.herdrAgent).toBe("codex");
    expect(receipt.herdrOverflowFrom).toBe("agy");
    expect(receipt.herdrOverflowReason).toBe("busy");
    expect(receipt.fileTrails).toEqual([
      {
        path: "src/app.ts",
        changeType: "modify",
        diffSummary: "4 ++--",
      },
    ]);
    expect(progress.map((p) => p.text).join("")).toBe("chunk 1\nchunk 2\ndone ok\n");
    // Coalesced into a single flush on close rather than one emit per chunk.
    expect(progress).toHaveLength(1);
  });

  it("skips Tern check in direct mode and respects PA_TERN_EXECUTION_MODE env var", async () => {
    const mock = createMockChild();
    const spawnFn = vi.fn(() => mock.child) as unknown as typeof spawn;
    const isAvailable = vi.fn(async () => true);
    const tern = createMockTern({ isAvailable });
    const exec = createMockExec();
    const { ctx } = createMockContext();

    process.env.PA_TERN_EXECUTION_MODE = "direct";
    process.env.PA_TERN_SANDBOX = "off";
    const worker = new TernAgentWorker({ tern, exec, spawnFn });
    const execPromise = worker.execute(makeSpec({ herdrAgent: "pi" }), ctx);

    await sleep(10);
    mock.stdout.write("pi direct output\n");
    mock.emitClose(0);

    const receipt = await execPromise;
    expect(receipt.status).toBe("completed");
    expect(isAvailable).not.toHaveBeenCalled();
    expect(tern.newSession).not.toHaveBeenCalled();
    expect(vi.mocked(spawnFn).mock.calls[0]?.[0]).toBe("pi");

    // Invalid env value falls back to "auto".
    process.env.PA_TERN_EXECUTION_MODE = "invalid-mode";
    const isAvailableAuto = vi.fn(async () => false);
    const mock2 = createMockChild();
    const spawnFn2 = vi.fn(() => mock2.child) as unknown as typeof spawn;
    const worker2 = new TernAgentWorker({
      tern: createMockTern({ isAvailable: isAvailableAuto }),
      exec,
      spawnFn: spawnFn2,
    });
    const execPromise2 = worker2.execute(makeSpec({ herdrAgent: "agy" }), createMockContext().ctx);
    await sleep(10);
    mock2.emitClose(0);
    const receipt2 = await execPromise2;
    expect(isAvailableAuto).toHaveBeenCalledTimes(1);
    expect(spawnFn2).toHaveBeenCalledTimes(1);
    expect(receipt2.status).toBe("completed");
  });

  it("exposes live tail output via registerInspector with a 64KB rolling buffer", async () => {
    const mock = createMockChild();
    const spawnFn = vi.fn(() => mock.child) as unknown as typeof spawn;
    const tern = createMockTern({ isAvailable: vi.fn(async () => false) });
    const exec = createMockExec();
    const { ctx, inspect } = createMockContext();

    const worker = new TernAgentWorker({ tern, exec, spawnFn, executionMode: "direct" });
    const execPromise = worker.execute(makeSpec(), ctx);

    await sleep(10);
    const prefix = `${"A".repeat(70 * 1024)}\n`;
    const tail = "line-a\nline-b\nline-c\n";
    mock.stdout.write(prefix + tail);
    await sleep(10);

    const inspectedAll = await inspect(100);
    expect(Buffer.byteLength(inspectedAll, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(inspectedAll.endsWith(tail.trimEnd())).toBe(true);
    expect(await inspect(2)).toBe("line-b\nline-c");

    mock.emitClose(0);
    const receipt = await execPromise;
    expect(receipt.status).toBe("completed");
  });

  it("writes steering messages to child.stdin and ignores them after close", async () => {
    const mock = createMockChild();
    const spawnFn = vi.fn(() => mock.child) as unknown as typeof spawn;
    const tern = createMockTern({ isAvailable: vi.fn(async () => false) });
    const exec = createMockExec();
    const { ctx, triggerSteering } = createMockContext();

    const worker = new TernAgentWorker({ tern, exec, spawnFn, executionMode: "direct" });
    const execPromise = worker.execute(makeSpec(), ctx);

    await sleep(10);
    await triggerSteering({
      id: "msg-1",
      taskId: "task-1",
      direction: "router_to_worker",
      mode: "steer",
      text: "Check edge cases",
      createdAt: new Date().toISOString(),
    });
    expect(mock.stdinChunks.join("")).toBe("Check edge cases\n");

    mock.emitClose(0);
    await execPromise;

    await triggerSteering({
      id: "msg-2",
      taskId: "task-1",
      direction: "router_to_worker",
      mode: "steer",
      text: "Too late",
      createdAt: new Date().toISOString(),
    });
    expect(mock.stdinChunks.join("")).toBe("Check edge cases\n");
  });

  it("auto-confirms prompts on stdout immediately via stdin without polling", async () => {
    const mock = createMockChild();
    const spawnFn = vi.fn(() => mock.child) as unknown as typeof spawn;
    const tern = createMockTern({ isAvailable: vi.fn(async () => false) });
    const exec = createMockExec();
    const { ctx, states } = createMockContext();

    const worker = new TernAgentWorker({
      tern,
      exec,
      spawnFn,
      executionMode: "direct",
      autoConfirmMaxAttempts: 2,
    });
    const execPromise = worker.execute(makeSpec({ herdrAgent: "codex" }), ctx);

    await sleep(10);
    mock.stdout.write("Do you trust this folder?\n");
    await sleep(5);
    expect(mock.stdinChunks).toEqual(["\n"]);

    mock.stdout.write("Allow this edit?\n");
    await sleep(5);
    expect(mock.stdinChunks).toEqual(["\n", "\n"]);

    // Exceeding autoConfirmMaxAttempts stops further writes.
    mock.stdout.write("Allow all edits?\n");
    await sleep(5);
    expect(mock.stdinChunks).toEqual(["\n", "\n"]);

    mock.emitClose(0);
    const receipt = await execPromise;
    expect(receipt.status).toBe("completed");
    expect(states.some((s) => s.summary.includes("Auto-confirmed codex approvals"))).toBe(true);
  });

  it("sends SIGTERM then SIGKILL on AbortSignal and returns failed receipt", async () => {
    const mock = createMockChild();
    const spawnFn = vi.fn(() => mock.child) as unknown as typeof spawn;
    const controller = new AbortController();
    const tern = createMockTern({ isAvailable: vi.fn(async () => false) });
    const exec = createMockExec();
    const { ctx } = createMockContext({ signal: controller.signal });

    const worker = new TernAgentWorker({
      tern,
      exec,
      spawnFn,
      executionMode: "direct",
      directKillGraceMs: 25,
    });
    const execPromise = worker.execute(makeSpec(), ctx);

    await sleep(10);
    controller.abort();
    await sleep(10);
    expect(mock.killSignals).toEqual(["SIGTERM"]);

    await sleep(35);
    expect(mock.killSignals).toEqual(["SIGTERM", "SIGKILL"]);

    mock.emitClose(null, "SIGKILL");
    const receipt = await execPromise;
    expect(receipt.status).toBe("failed");
    expect(receipt.verification.passed).toBe(false);
    expect(receipt.verification.evidence).toContain("aborted");
  });

  it("sends SIGTERM then SIGKILL on timeoutMs and returns failed receipt", async () => {
    const mock = createMockChild();
    const spawnFn = vi.fn(() => mock.child) as unknown as typeof spawn;
    const tern = createMockTern({ isAvailable: vi.fn(async () => false) });
    const exec = createMockExec();
    const { ctx } = createMockContext();

    const worker = new TernAgentWorker({
      tern,
      exec,
      spawnFn,
      executionMode: "direct",
      directKillGraceMs: 25,
    });
    const execPromise = worker.execute(makeSpec({ timeoutMs: 30 }), ctx);

    await sleep(45);
    expect(mock.killSignals).toEqual(["SIGTERM"]);

    await sleep(35);
    expect(mock.killSignals).toEqual(["SIGTERM", "SIGKILL"]);

    mock.emitClose(null, "SIGKILL");
    const receipt = await execPromise;
    expect(receipt.status).toBe("failed");
    expect(receipt.verification.passed).toBe(false);
    expect(receipt.verification.evidence).toContain("timed out after 30ms");
  });

  it("handles ENOENT spawn error cleanly without hanging", async () => {
    const mock = createMockChild();
    const spawnFn = vi.fn(() => mock.child) as unknown as typeof spawn;
    const tern = createMockTern({ isAvailable: vi.fn(async () => false) });
    const exec = createMockExec();
    const { ctx } = createMockContext();

    const worker = new TernAgentWorker({
      tern,
      exec,
      spawnFn,
      executionMode: "direct",
      sandboxMode: "off",
    });
    const execPromise = worker.execute(makeSpec({ herdrAgent: "codex" }), ctx);

    await sleep(10);
    const err = Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
    mock.emitError(err);

    const receipt = await execPromise;
    expect(receipt.status).toBe("failed");
    expect(receipt.verification.passed).toBe(false);
    expect(receipt.verification.evidence).toContain('CLI "codex" not found in PATH');
    expect(receipt.nextActions[0]).toContain("PATH");
  });

  it("wraps both tern.newSession and executeDirect commands with Seatbelt by default on macOS and respects PA_TERN_SANDBOX=off", async () => {
    const canRunSeatbelt = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-tern-wrap-"));
    try {
      delete process.env.PA_TERN_SANDBOX;

      // 1. tern.newSession path
      const tern = createMockTern();
      const exec = createMockExec();
      const ternWorker = new TernAgentWorker({ tern, exec, progressPollMs: 0 });
      await ternWorker.execute(
        makeSpec({ herdrAgent: "codex", cwd: workdir, repoRoot: workdir }),
        createMockContext().ctx,
      );
      const ternCmd = vi.mocked(tern.newSession).mock.calls[0]?.[0]?.command ?? [];
      if (canRunSeatbelt) {
        expect(ternCmd[0]).toBe("/usr/bin/sandbox-exec");
        expect(ternCmd[1]).toBe("-p");
        expect(ternCmd[2]).toContain('.ssh"');
        expect(ternCmd[2]).toContain('.config/gh"');
        expect(ternCmd[2]).toContain('/data/l0(/|$)"');
        expect(ternCmd[3]).toBe("codex");
      } else {
        expect(ternCmd[0]).toBe("codex");
      }

      // 2. executeDirect path
      const mockChild = createMockChild();
      const spawnFn = vi.fn(() => mockChild.child) as unknown as typeof spawn;
      const directWorker = new TernAgentWorker({
        tern: createMockTern({ isAvailable: vi.fn(async () => false) }),
        exec,
        spawnFn,
        executionMode: "direct",
      });
      const directPromise = directWorker.execute(
        makeSpec({ herdrAgent: "gemini", cwd: workdir }),
        createMockContext().ctx,
      );
      await sleep(10);
      mockChild.emitClose(0);
      await directPromise;

      const [directCmd, directArgs] = vi.mocked(spawnFn).mock.calls[0] ?? [];
      if (canRunSeatbelt) {
        expect(directCmd).toBe("/usr/bin/sandbox-exec");
        expect(directArgs?.[0]).toBe("-p");
        expect(directArgs?.[1]).toContain("(deny file-read* file-write*");
        expect(directArgs?.[2]).toBe("gemini");
      } else {
        expect(directCmd).toBe("gemini");
      }

      // 3. PA_TERN_SANDBOX=off disables wrapping on both paths
      process.env.PA_TERN_SANDBOX = "off";
      const ternOff = createMockTern();
      await new TernAgentWorker({ tern: ternOff, exec, progressPollMs: 0 }).execute(
        makeSpec({ herdrAgent: "codex", cwd: workdir }),
        createMockContext().ctx,
      );
      expect(vi.mocked(ternOff.newSession).mock.calls[0]?.[0]?.command?.[0]).toBe("codex");

      const mockChildOff = createMockChild();
      const spawnFnOff = vi.fn(() => mockChildOff.child) as unknown as typeof spawn;
      const offPromise = new TernAgentWorker({
        tern: createMockTern({ isAvailable: vi.fn(async () => false) }),
        exec,
        spawnFn: spawnFnOff,
        executionMode: "direct",
      }).execute(makeSpec({ herdrAgent: "gemini", cwd: workdir }), createMockContext().ctx);
      await sleep(10);
      mockChildOff.emitClose(0);
      await offPromise;
      expect(vi.mocked(spawnFnOff).mock.calls[0]?.[0]).toBe("gemini");
    } finally {
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("streams and flushes real node child process output via event-driven pipes", async () => {
    const realNodeSpawn = ((
      _cmd: string,
      _args: readonly string[],
      opts: Parameters<typeof spawn>[2],
    ) =>
      spawn(
        process.execPath,
        [
          "-e",
          "process.stdout.write('hello-real\\n'); process.stdin.once('data', (d) => { process.stdout.write('echo:' + d.toString()); process.exit(0); });",
        ],
        opts,
      )) as unknown as typeof spawn;

    const tern = createMockTern({ isAvailable: vi.fn(async () => false) });
    const exec = createMockExec();
    const { ctx, progress, triggerSteering } = createMockContext();

    const worker = new TernAgentWorker({
      tern,
      exec,
      spawnFn: realNodeSpawn,
      executionMode: "auto",
    });
    const execPromise = worker.execute(makeSpec({ herdrAgent: "codex" }), ctx);

    await sleep(80);
    await triggerSteering({
      id: "msg-real",
      taskId: "task-1",
      direction: "router_to_worker",
      mode: "steer",
      text: "ping",
      createdAt: new Date().toISOString(),
    });

    const receipt = await execPromise;
    expect(receipt.status).toBe("completed");
    expect(receipt.verification.evidence).toContain("hello-real");
    expect(receipt.verification.evidence).toContain("echo:ping");
    expect(progress.map((p) => p.text).join("")).toContain("echo:ping");
  });
});
