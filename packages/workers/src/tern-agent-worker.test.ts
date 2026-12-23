import path from "node:path";
import type { WorkerMessage, WorkerTaskSpec } from "@pa/protocol";
import type { TernAdapter, TernWaitResult, WorkerContext } from "@pa/supervisor";
import { describe, expect, it, vi } from "vitest";
import { PA_LEDGER_GUIDANCE } from "./pi-worker.js";
import type { ExecFn } from "./sedna-runner.js";
import {
  buildTernAgentCommand,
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
} {
  const progress: Array<{ kind: string; text: string }> = [];
  const states: Array<{ phase: string; summary: string }> = [];
  let steeringHandler: ((msg: WorkerMessage) => Promise<void> | void) | undefined;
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
    registerInspector: vi.fn(),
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
  it("returns failed receipt cleanly when Tern daemon is unavailable", async () => {
    const tern = createMockTern({ isAvailable: vi.fn(async () => false) });
    const exec = createMockExec();
    const { ctx } = createMockContext({
      resolvedHerdrAgent: "codex",
      herdrOverflowFrom: "agy",
      herdrOverflowReason: "busy",
    });

    const worker = new TernAgentWorker({ tern, exec, progressPollMs: 0 });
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
