import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AuthStorage,
  type ExtensionAPI,
  ModelRegistry,
  SessionManager,
  type ToolDefinition,
} from "@mariozechner/pi-coding-agent";
import { MemoryStore } from "@pa/memory";
import {
  type ProgressKind,
  TelemetrySummarySchema,
  WorkerDoneReceiptSchema,
  type WorkerMessage,
  type WorkerTaskSpec,
} from "@pa/protocol";
import { HerdrAdapter, TaskSupervisor, type WorkerInspectorFn } from "@pa/supervisor";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  CuaWorker,
  collectGitFileTrails,
  collectGitWorktreeSummary,
  createSessionTelemetryCollector,
  DEFAULT_CUA_GUIDANCE,
  DEFAULT_EGO_BROWSER_BIN,
  DEFAULT_GOOGLE_HELIUM_MODEL_ID,
  DEFAULT_HERDR_WAIT_TIMEOUT_MS,
  DEFAULT_SEDNA_BIN,
  DreamingWorker,
  defaultExec,
  defaultPiSessionRunner,
  defaultSednaAgentRunner,
  type ExecFn,
  evaluateCuaBashToolCall,
  evaluatePiBashToolCall,
  GOOGLE_GEMINI_HELIUM_MODEL,
  HeadlessWorker,
  HerdrAgentWorker,
  loadCuaDriverGuidance,
  PA_LEDGER_GUIDANCE,
  type PiSessionRunInput,
  PiWorker,
  registerGoogleGeminiModels,
  registerSednaDeepSeekModels,
  resolveSednaAgentModelConfig,
  rewriteGemini4ThinkingPayload,
  SEDNA_DEEPSEEK_V41_FLASH_MODEL,
  SednaRunner,
  SednaWorker,
  sednaExtension,
  type WorktreeAwareContext,
} from "./index.js";

const piMocks = vi.hoisted(() => ({
  createAgentSessionImpl: undefined as ((...args: unknown[]) => Promise<unknown>) | undefined,
  stubResourceLoader: false,
}));

vi.mock("@mariozechner/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mariozechner/pi-coding-agent")>();
  return {
    ...actual,
    createAgentSession: (...args: unknown[]) => {
      if (piMocks.createAgentSessionImpl) {
        return piMocks.createAgentSessionImpl(...args);
      }
      return actual.createAgentSession(...(args as Parameters<typeof actual.createAgentSession>));
    },
    DefaultResourceLoader: class MockableResourceLoader extends actual.DefaultResourceLoader {
      override async reload(): Promise<void> {
        if (piMocks.stubResourceLoader) {
          return;
        }
        return super.reload();
      }
    },
  };
});

function makeCtx(overrides: Partial<WorktreeAwareContext> = {}): {
  ctx: WorktreeAwareContext;
  states: Array<{ phase: string; summary: string }>;
  blocks: Array<Record<string, unknown>>;
  progressEvents: Array<{ kind: ProgressKind; text: string }>;
  askedQuestions: Array<{ question: string; choices?: string[] }>;
  triggerResume: (payload?: unknown) => void;
  sendSteering: (text: string, mode?: WorkerMessage["mode"]) => Promise<void>;
  inspect: (tailLines: number) => Promise<string>;
} {
  const states: Array<{ phase: string; summary: string }> = [];
  const blocks: Array<Record<string, unknown>> = [];
  const progressEvents: Array<{ kind: ProgressKind; text: string }> = [];
  const askedQuestions: Array<{ question: string; choices?: string[] }> = [];
  const steeringInbox: WorkerMessage[] = [];
  let steeringHandler: ((msg: WorkerMessage) => Promise<void> | void) | undefined;
  let inspectorFn: WorkerInspectorFn | undefined;
  let msgSeq = 0;
  let resolveResume: ((val: unknown) => void) | undefined;
  const resumePromise = new Promise<unknown>((resolve) => {
    resolveResume = resolve;
  });

  const controller = new AbortController();
  const taskId = overrides.taskId ?? "task-1";
  const ctx: WorktreeAwareContext = {
    taskId,
    emitState: (phase, summary) => {
      states.push({ phase, summary });
    },
    emitBlock: (block) => {
      blocks.push(block as Record<string, unknown>);
    },
    emitProgress: (kind, text) => {
      progressEvents.push({ kind, text });
    },
    waitForResume: () => resumePromise,
    askRouter: async (question, choices) => {
      askedQuestions.push({ question, ...(choices ? { choices } : {}) });
      return `router-answer:${question}`;
    },
    onSteeringMessage: (handler) => {
      steeringHandler = handler;
      if (steeringInbox.length > 0) {
        const pending = steeringInbox.splice(0, steeringInbox.length);
        for (const msg of pending) {
          void handler(msg);
        }
      }
    },
    registerInspector: (fn) => {
      inspectorFn = fn;
    },
    signal: controller.signal,
    ...overrides,
  };

  return {
    ctx,
    states,
    blocks,
    progressEvents,
    askedQuestions,
    triggerResume: (payload?: unknown) => {
      resolveResume?.(payload);
    },
    sendSteering: async (text, mode = "steer") => {
      msgSeq += 1;
      const msg: WorkerMessage = {
        id: `msg-${msgSeq}`,
        taskId,
        direction: "router_to_worker",
        mode,
        text,
        createdAt: new Date().toISOString(),
      };
      if (steeringHandler) {
        await steeringHandler(msg);
      } else {
        steeringInbox.push(msg);
      }
    },
    inspect: async (tailLines) => {
      if (!inspectorFn) {
        return "";
      }
      const res = await inspectorFn(tailLines);
      return typeof res === "string" ? res : res.text;
    },
  };
}

describe("SednaRunner", () => {
  it("parses JSON output across doctor, status, context, collect, skill, and authStatus", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const exec: ExecFn = async (cmd, args) => {
      calls.push({ cmd, args });
      if (args[0] === "doctor") {
        return { exitCode: 0, stdout: JSON.stringify({ healthy: true }), stderr: "" };
      }
      if (args[0] === "status") {
        return { exitCode: 0, stdout: JSON.stringify({ running: true }), stderr: "" };
      }
      if (args[0] === "context") {
        return { exitCode: 0, stdout: JSON.stringify({ spaces: ["main"] }), stderr: "" };
      }
      if (args[0] === "collect") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ items: [{ url: "https://a.test" }] }),
          stderr: "",
        };
      }
      if (args[0] === "skill" && args[1] === "list") {
        return { exitCode: 0, stdout: JSON.stringify(["inbox-triage"]), stderr: "" };
      }
      if (args[0] === "skill" && args[1] === "run") {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
      }
      if (args[0] === "auth" && args[1] === "status") {
        return { exitCode: 0, stdout: JSON.stringify({ unlocked: true }), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const runner = new SednaRunner({ binPath: "sedna", exec });
    expect((await runner.doctor()).data).toEqual({ healthy: true });
    expect((await runner.status()).data).toEqual({ running: true });
    expect((await runner.context({ domain: "example.com", limit: 5 })).data).toEqual({
      spaces: ["main"],
    });
    expect((await runner.collect(["https://a.test"], { mode: "page" })).data).toEqual({
      items: [{ url: "https://a.test" }],
    });
    expect((await runner.skillList()).data).toEqual(["inbox-triage"]);
    expect((await runner.skillRun("inbox-triage", { limit: 3 }, { sessionId: "s1" })).data).toEqual(
      {
        ok: true,
      },
    );
    expect((await runner.authStatus()).data).toEqual({ unlocked: true });

    expect(calls.some((c) => c.args.includes("--domain") && c.args.includes("example.com"))).toBe(
      true,
    );
    expect(calls.some((c) => c.args.includes("--args") && c.args.includes('{"limit":3}'))).toBe(
      true,
    );
  });

  it("detects __pa_handoff__ and handOff markers in run() output", async () => {
    const exec: ExecFn = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        value: {
          __pa_handoff__: true,
          reason: "2FA required",
          spaceId: "sp-9",
          tabId: "tab-4",
          resumeHint: "Approve 2FA prompt in Sedna",
        },
        logs: ["navigated"],
        duration_ms: 42,
      }),
      stderr: "",
    });

    const runner = new SednaRunner({ binPath: "sedna", exec });
    const res = await runner.run("pa-123", "orbit.handOff()");
    expect(res.ok).toBe(true);
    expect(res.durationMs).toBe(42);
    expect(res.logs).toEqual(["navigated"]);
    expect(res.handOff).toMatchObject({
      handOff: true,
      reason: "2FA required",
      spaceId: "sp-9",
      tabId: "tab-4",
      resumeHint: "Approve 2FA prompt in Sedna",
    });
  });
});

describe("SednaWorker", () => {
  it("handles handOff -> block -> resume -> orbit.waitForControl -> completed receipt", async () => {
    const recordedArgs: string[][] = [];
    let callCount = 0;

    const exec: ExecFn = async (_cmd, args) => {
      recordedArgs.push(args);
      callCount++;
      if (callCount === 1) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            value: {
              handOff: true,
              reason: "Captcha needs human",
              spaceId: "space-alpha",
              tabId: "tab-12",
              resumeHint: "Solve captcha and resume",
            },
            logs: [],
            duration_ms: 15,
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          value: { resumed: true, verified: true, items: 3 },
          logs: ["orbit.waitForControl ok"],
          duration_ms: 25,
        }),
        stderr: "",
      };
    };

    const runner = new SednaRunner({ binPath: "sedna", exec });
    const worker = new SednaWorker({ runner });
    const { ctx, states, blocks, triggerResume } = makeCtx({ taskId: "t-sedna-1" });

    const spec: WorkerTaskSpec = {
      taskId: "t-sedna-1",
      workerKind: "sedna",
      goal: "Collect dashboard metrics",
      instructions: "await pages.goto('https://example.com')",
    };

    const execPromise = worker.execute(spec, ctx);

    // Wait a microtask tick for block to be emitted
    await new Promise((r) => setTimeout(r, 15));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      blockKind: "sedna_handoff",
      reason: "Captcha needs human",
      spaceId: "space-alpha",
      tabId: "tab-12",
      resumeHint: "Solve captcha and resume",
    });

    triggerResume({ approved: true });
    const receipt = await execPromise;

    expect(receipt.status).toBe("completed");
    expect(receipt.workerKind).toBe("sedna");
    expect(receipt.verification.passed).toBe(true);
    expect(states.map((s) => s.phase)).toEqual(["starting", "running", "resumed", "verifying"]);
    expect(recordedArgs[0]).toContain("pa-t-sedna-1");
    const verifyArgs = recordedArgs[1];
    if (!verifyArgs) {
      throw new Error("Expected second sedna invocation for verification");
    }
    expect(verifyArgs.join(" ")).toContain("orbit.waitForControl");
  });

  it("rejects malformed WorkerDoneReceipt via Zod", () => {
    expect(() =>
      WorkerDoneReceiptSchema.parse({
        taskId: "",
        workerKind: "sedna",
        status: "unknown_status",
      }),
    ).toThrow();
  });
});

describe("sednaExtension", () => {
  it("registers all 5 sedna tools and executes them", async () => {
    const exec: ExecFn = async (_cmd, args) => ({
      exitCode: 0,
      stdout: JSON.stringify({ value: { args }, logs: [], duration_ms: 5 }),
      stderr: "",
    });
    const runner = new SednaRunner({ binPath: "sedna", exec });
    const registered = new Map<string, ToolDefinition>();

    const fakePi = {
      registerTool(tool: ToolDefinition) {
        registered.set(tool.name, tool);
      },
    } as unknown as ExtensionAPI;

    sednaExtension(runner)(fakePi);

    expect([...registered.keys()].sort()).toEqual([
      "sedna_collect",
      "sedna_context",
      "sedna_run",
      "sedna_skill_list",
      "sedna_skill_run",
    ]);

    const runTool = registered.get("sedna_run");
    if (!runTool) {
      throw new Error("Expected sedna_run tool to be registered");
    }
    const result = await runTool.execute(
      "call-1",
      { sessionId: "pa-ext", script: "1+1" },
      undefined,
      undefined,
      {} as never,
    );
    expect(result.content[0]?.type).toBe("text");
    expect((result.details as { ok: boolean }).ok).toBe(true);
  });
});

describe("PiWorker", () => {
  it("injects pa-ledger guidance, collects git fileTrails, and returns WorkerDoneReceipt", async () => {
    let capturedInput: PiSessionRunInput | undefined;

    const exec: ExecFn = async (_cmd, args) => {
      if (args[0] === "rev-parse") {
        return { exitCode: 0, stdout: "true\n", stderr: "" };
      }
      if (args[0] === "status") {
        return {
          exitCode: 0,
          stdout: " M src/app.ts\n?? src/new.ts\n D src/old.ts\n",
          stderr: "",
        };
      }
      if (args[0] === "diff" && args[1] === "--stat") {
        return {
          exitCode: 0,
          stdout:
            " src/app.ts | 12 ++++++------\n 1 file changed, 6 insertions(+), 6 deletions(-)\n",
          stderr: "",
        };
      }
      if (args[0] === "diff" && args[1] === "--cached") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const worker = new PiWorker({
      exec,
      sessionRunner: async (input) => {
        capturedInput = input;
        return {
          ok: true,
          summary: "Implemented feature and verified tests",
          outputText: "All tests passed",
          verificationEvidence: "vitest: 4 passed",
          ledgerSessionId: "sess-pi-1",
        };
      },
    });

    const { ctx, states } = makeCtx({
      taskId: "pi-1",
      worktreePath: "/tmp/worktree-pi-1",
    });

    const receipt = await worker.execute(
      {
        taskId: "pi-1",
        workerKind: "pi",
        goal: "Update app",
        instructions: "Edit src/app.ts",
      },
      ctx,
    );

    expect(capturedInput?.cwd).toBe("/tmp/worktree-pi-1");
    expect(capturedInput?.systemPromptGuidance).toBe(PA_LEDGER_GUIDANCE);
    expect(capturedInput?.systemPromptGuidance).toContain("pa-ledger search");
    expect(capturedInput?.systemPromptGuidance).toContain('obelisk --search "<query>" --limit 5');
    expect(states.map((s) => s.phase)).toEqual(["starting", "running", "verifying"]);

    expect(receipt.status).toBe("completed");
    expect(receipt.workerKind).toBe("pi");
    expect(receipt.ledgerSessionId).toBe("sess-pi-1");
    expect(receipt.fileTrails).toEqual([
      {
        path: "src/app.ts",
        changeType: "modify",
        diffSummary: "12 ++++++------",
      },
      {
        path: "src/new.ts",
        changeType: "create",
        diffSummary: "untracked file",
      },
      {
        path: "src/old.ts",
        changeType: "delete",
        diffSummary: "git status D",
      },
    ]);
    expect(receipt.artifacts.some((a) => a.kind === "file" && a.location === "src/app.ts")).toBe(
      true,
    );
  });

  it("HerdrAgentWorker runs against headless herdr server without HERDR_ENV=1", async () => {
    const herdrCalls: string[][] = [];
    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        herdrCalls.push(args);
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w3:p1" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          return { stdout: "Done via Gemini", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "read") {
          return { stdout: "Final Gemini output", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const exec: ExecFn = async () => ({ exitCode: 0, stdout: "false\n", stderr: "" });
    const worker = new HerdrAgentWorker({ herdr, exec });
    const { ctx } = makeCtx({ taskId: "herdr-headless-1", worktreePath: "/tmp/wt-hh" });
    const receipt = await worker.execute(
      {
        taskId: "herdr-headless-1",
        workerKind: "herdr",
        herdrAgent: "gemini",
        goal: "Research markdown",
        instructions: "Summarize options",
      },
      ctx,
    );
    expect(receipt.status).toBe("completed");
    expect(receipt.verification.passed).toBe(true);
    expect(herdrCalls.some((c) => c[0] === "workspace" && c[1] === "create")).toBe(true);
    expect(
      herdrCalls.some((c) => c.includes("--label") && c.includes("pa-gemini-herdr-headless-1")),
    ).toBe(true);
    expect(
      herdrCalls.some(
        (c) =>
          c[0] === "agent" &&
          c[1] === "start" &&
          c.includes("--") &&
          c.includes("--skip-trust") &&
          c.includes("--approval-mode") &&
          c.includes("yolo"),
      ),
    ).toBe(true);
  });

  it("HerdrAgentWorker passes autonomous non-interactive flags for agy, devin, and codex", async () => {
    const panes: string[][] = [];
    const startCalls: string[][] = [];
    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          panes.push(args);
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w4:p1" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "start") {
          startCalls.push(args);
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          return { stdout: "done", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const exec: ExecFn = async () => ({ exitCode: 0, stdout: "false\n", stderr: "" });
    const worker = new HerdrAgentWorker({ herdr, exec, progressPollMs: 0, devinConfigPath: "" });

    const agyCtx = makeCtx({ taskId: "agy-auto-1", worktreePath: "/tmp/wt-a" }).ctx;
    await worker.execute(
      {
        taskId: "agy-auto-1",
        workerKind: "herdr",
        herdrAgent: "agy",
        goal: "Run check",
        instructions: "Do work",
      },
      agyCtx,
    );

    const devinDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-devin test-"));
    onTestFinished(() => fs.rmSync(devinDir, { recursive: true, force: true }));
    const devinCtx = makeCtx({ taskId: "devin-auto-1", worktreePath: devinDir }).ctx;
    await worker.execute(
      {
        taskId: "devin-auto-1",
        workerKind: "herdr",
        herdrAgent: "devin",
        goal: "Run check",
        instructions: "Do work",
      },
      devinCtx,
    );

    const codexCtx = makeCtx({ taskId: "codex-auto-1", worktreePath: "/tmp/wt-c" }).ctx;
    await worker.execute(
      {
        taskId: "codex-auto-1",
        workerKind: "herdr",
        herdrAgent: "codex",
        goal: "Run check",
        instructions: "Do work",
      },
      codexCtx,
    );

    expect(startCalls[0]).toEqual([
      "agent",
      "start",
      "pa-agy-agy-auto-1",
      "--kind",
      "agy",
      "--pane",
      "w4:p1",
      "--timeout",
      "30000",
      "--",
      "--dangerously-skip-permissions",
    ]);
    expect(panes[0]).not.toContain("--env");
    const [tmpName] = fs.readdirSync(devinDir);
    expect(tmpName).toMatch(/^\.pa-tmp-/);
    expect(panes[1]?.slice(-4)).toEqual([
      "--env",
      `TMPDIR=${path.join(devinDir, tmpName ?? "")}`,
      "--env",
      "PA_TEST_SOCKET_DIR=.",
    ]);
    expect(panes[2]).not.toContain("--env");
    expect(startCalls[1]).toEqual([
      "agent",
      "start",
      "pa-devin-devin-auto-1",
      "--kind",
      "devin",
      "--pane",
      "w4:p1",
      "--timeout",
      "30000",
      "--",
      "--permission-mode",
      "dangerous",
      "--process-model",
      "in-process",
    ]);
    expect(startCalls[2]).toEqual([
      "agent",
      "start",
      "pa-codex-codex-auto-1",
      "--kind",
      "codex",
      "--pane",
      "w4:p1",
      "--timeout",
      "30000",
      "--",
      "--dangerously-bypass-approvals-and-sandbox",
      "--dangerously-bypass-hook-trust",
      "--ask-for-approval",
      "never",
    ]);
  });

  it("HerdrAgentWorker defaults to agy, resolves auto via ctx.resolvedHerdrAgent, and passes overflow fields into receipts", async () => {
    const startCalls: string[][] = [];
    let available = true;
    let promptError: Error | undefined;
    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: available } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w5:p1" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "start") {
          startCalls.push(args);
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          if (promptError) throw promptError;
          return { stdout: "done", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const exec: ExecFn = async () => ({ exitCode: 0, stdout: "false\n", stderr: "" });
    const worker = new HerdrAgentWorker({
      herdr,
      exec,
      progressPollMs: 0,
      devinConfigPath: "/trusted/devin config.json",
    });

    // Default agent is agy when spec.herdrAgent is omitted
    const defaultReceipt = await worker.execute(
      {
        taskId: "default-agy-1",
        workerKind: "herdr",
        goal: "Check default",
        instructions: "Do work",
      },
      makeCtx({ taskId: "default-agy-1", worktreePath: "/tmp/wt-default" }).ctx,
    );
    expect(defaultReceipt.status).toBe("completed");
    expect(defaultReceipt.herdrAgent).toBe("agy");
    expect(defaultReceipt.herdrOverflowFrom).toBeUndefined();
    expect(defaultReceipt.herdrOverflowReason).toBeUndefined();
    expect(startCalls[0]).toEqual([
      "agent",
      "start",
      "pa-agy-default-agy-1",
      "--kind",
      "agy",
      "--pane",
      "w5:p1",
      "--timeout",
      "30000",
      "--",
      "--dangerously-skip-permissions",
    ]);

    // "auto" without resolvedHerdrAgent also falls back to default agy
    const autoFallbackReceipt = await worker.execute(
      {
        taskId: "auto-fallback-1",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "Check auto fallback",
        instructions: "Do work",
      },
      makeCtx({ taskId: "auto-fallback-1", worktreePath: "/tmp/wt-auto-fb" }).ctx,
    );
    expect(autoFallbackReceipt.herdrAgent).toBe("agy");
    expect(startCalls[1]?.[4]).toBe("agy");

    // "auto" with resolvedHerdrAgent and overflow metadata propagates to completed receipt
    const devinDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-devin test-"));
    onTestFinished(() => fs.rmSync(devinDir, { recursive: true, force: true }));
    const overflowCtx = {
      ...makeCtx({ taskId: "auto-overflow-1", worktreePath: devinDir }).ctx,
      resolvedHerdrAgent: "devin" as const,
      herdrOverflowFrom: "agy" as const,
      herdrOverflowReason: "busy" as const,
    };
    const overflowReceipt = await worker.execute(
      {
        taskId: "auto-overflow-1",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "Handle overflow",
        instructions: "Do work",
      },
      overflowCtx,
    );
    expect(overflowReceipt.status).toBe("completed");
    expect(overflowReceipt.herdrAgent).toBe("devin");
    expect(overflowReceipt.herdrOverflowFrom).toBe("agy");
    expect(overflowReceipt.herdrOverflowReason).toBe("busy");
    expect(startCalls[2]?.[4]).toBe("devin");
    expect(startCalls[2]?.slice(-2)).toEqual(["--config", "/trusted/devin config.json"]);
    expect(startCalls[2]).toContain("--permission-mode");
    expect(startCalls[2]).toContain("dangerous");

    // Failure path (thrown error) propagates herdrAgent and overflow metadata
    promptError = new Error("boom");
    const failedExecCtx = {
      ...makeCtx({ taskId: "auto-fail-1", worktreePath: "/tmp/wt-fail" }).ctx,
      resolvedHerdrAgent: "codex" as const,
      herdrOverflowFrom: "agy" as const,
      herdrOverflowReason: "cooldown" as const,
    };
    const failedExecReceipt = await worker.execute(
      {
        taskId: "auto-fail-1",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "Fail in prompt",
        instructions: "Do work",
      },
      failedExecCtx,
    );
    expect(failedExecReceipt.status).toBe("failed");
    expect(failedExecReceipt.herdrAgent).toBe("codex");
    expect(failedExecReceipt.herdrOverflowFrom).toBe("agy");
    expect(failedExecReceipt.herdrOverflowReason).toBe("cooldown");

    // Failure path (herdr unavailable) propagates herdrAgent and overflow metadata
    available = false;
    promptError = undefined;
    const unavailCtx = {
      ...makeCtx({ taskId: "auto-unavail-1", worktreePath: "/tmp/wt-unavail" }).ctx,
      resolvedHerdrAgent: "gemini" as const,
      herdrOverflowFrom: "agy" as const,
      herdrOverflowReason: "busy" as const,
    };
    const unavailReceipt = await worker.execute(
      {
        taskId: "auto-unavail-1",
        workerKind: "herdr",
        herdrAgent: "auto",
        goal: "Unavailable herdr",
        instructions: "Do work",
      },
      unavailCtx,
    );
    expect(unavailReceipt.status).toBe("failed");
    expect(unavailReceipt.herdrAgent).toBe("gemini");
    expect(unavailReceipt.herdrOverflowFrom).toBe("agy");
    expect(unavailReceipt.herdrOverflowReason).toBe("busy");
  });

  it("HerdrAgentWorker dispatches gemini/codex/devin, handles blocked state, and collects fileTrails", async () => {
    const herdr = new HerdrAdapter({
      env: { HERDR_ENV: "1" },
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "pane" && args[1] === "split") {
          return { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p9" } } }), stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          return { stdout: "Agent state: blocked awaiting approval", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "read") {
          return { stdout: "Completed refactoring via Codex", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const exec: ExecFn = async (_cmd, args) => {
      if (args.includes("--is-inside-work-tree")) {
        return { exitCode: 0, stdout: "true\n", stderr: "" };
      }
      if (args.includes("--porcelain")) {
        return { exitCode: 0, stdout: " M packages/router/src/router.ts\n", stderr: "" };
      }
      if (args.includes("--stat")) {
        return { exitCode: 0, stdout: " packages/router/src/router.ts | 4 ++--\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const worker = new HerdrAgentWorker({ herdr, exec });
    const { ctx, states, blocks, triggerResume } = makeCtx({
      taskId: "herdr-1",
      worktreePath: "/tmp/wt-herdr-1",
    });

    const execPromise = worker.execute(
      {
        taskId: "herdr-1",
        workerKind: "herdr",
        herdrAgent: "codex",
        goal: "Refactor router",
        instructions: "Update router tools",
      },
      ctx,
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.blockKind).toBe("herdr_blocked");
    triggerResume();

    const receipt = await execPromise;
    expect(states.map((s) => s.phase)).toEqual(["starting", "running", "verifying"]);
    expect(receipt.workerKind).toBe("herdr");
    expect(receipt.status).toBe("completed");
    expect(receipt.verification.evidence).toContain("Completed refactoring via Codex");
    expect(receipt.fileTrails).toHaveLength(1);
  });

  it("HerdrAgentWorker auto-confirms a codex folder-trust prompt instead of blocking", async () => {
    const sentKeys: Array<{ target: string; keys: string[] }> = [];
    let readCount = 0;
    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w9:p1" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "start") {
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          return { stdout: "Agent state: blocked", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "read") {
          readCount += 1;
          // First read surfaces the trust dialog; after it is confirmed the
          // pane advances to normal output (mirrors real herdr behavior).
          return {
            stdout:
              readCount === 1
                ? "Trust this folder? Codex can read, edit, and run files here."
                : "Refactoring complete.",
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "send-keys") {
          sentKeys.push({ target: args[2] ?? "", keys: args.slice(3) });
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "wait") {
          return { stdout: "done", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const worker = new HerdrAgentWorker({
      herdr,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      progressPollMs: 0,
    });
    const { ctx, blocks } = makeCtx({ taskId: "herdr-autoconfirm-1", worktreePath: "/tmp/wt-ac" });

    const receipt = await worker.execute(
      {
        taskId: "herdr-autoconfirm-1",
        workerKind: "herdr",
        herdrAgent: "codex",
        goal: "Fix code",
        instructions: "Edit file",
      },
      ctx,
    );

    expect(blocks).toHaveLength(0);
    expect(sentKeys).toEqual([{ target: "pa-codex-herdr-autoconfirm-1", keys: ["enter"] }]);
    expect(receipt.status).toBe("completed");
  });

  it("HerdrAgentWorker auto-confirms a devin file-edit Allow/Once/Deny dialog instead of blocking", async () => {
    const sentKeys: Array<{ target: string; keys: string[] }> = [];
    let readCount = 0;
    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w9:p2" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "start") {
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          return { stdout: "Agent state: blocked", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "read") {
          readCount += 1;
          return {
            stdout:
              readCount === 1
                ? "❭ Allow ← ◼◼◼ → Once     Write(~/projects/personal-agent)\n  Deny\n\n↑↓ select · ←→ 1-3 scope · ↵ confirm · esc cancel"
                : "Edit applied. Task complete.",
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "send-keys") {
          sentKeys.push({ target: args[2] ?? "", keys: args.slice(3) });
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "wait") {
          return { stdout: "done", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const worker = new HerdrAgentWorker({
      herdr,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      progressPollMs: 0,
    });
    const devinDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-devin-edit-"));
    onTestFinished(() => fs.rmSync(devinDir, { recursive: true, force: true }));
    const { ctx, blocks, states } = makeCtx({
      taskId: "herdr-devin-edit-1",
      worktreePath: devinDir,
    });

    const receipt = await worker.execute(
      {
        taskId: "herdr-devin-edit-1",
        workerKind: "herdr",
        herdrAgent: "devin",
        goal: "Edit file",
        instructions: "Fix test",
      },
      ctx,
    );

    expect(blocks).toHaveLength(0);
    expect(sentKeys).toEqual([{ target: "pa-devin-herdr-devin-edit-1", keys: ["enter"] }]);
    expect(states.map((s) => s.summary).join(" ")).toContain("devin-file-edit-allow");
    expect(receipt.status).toBe("completed");
  });

  it("HerdrAgentWorker auto-confirms a devin file-edit dialog even when herdr misjudges done", async () => {
    const sentKeys: Array<{ target: string; keys: string[] }> = [];
    let readCount = 0;
    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w9:p3" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "start") {
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          // herdr reports `done` even though the confirmation box is still up.
          return { stdout: "done", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "read") {
          readCount += 1;
          return {
            stdout:
              readCount === 1
                ? "❭ Allow ← ◼◼◼ → Once     Write(~/projects/personal-agent)\n  Deny\n\n↑↓ select · ←→ 1-3 scope · ↵ confirm · esc cancel"
                : "Edit applied. Task complete.",
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "send-keys") {
          sentKeys.push({ target: args[2] ?? "", keys: args.slice(3) });
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "wait") {
          return { stdout: "done", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const worker = new HerdrAgentWorker({
      herdr,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      progressPollMs: 0,
    });
    const devinDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "pa-devin-edit-"));
    onTestFinished(() => fs.rmSync(devinDir2, { recursive: true, force: true }));
    const { ctx, blocks } = makeCtx({ taskId: "herdr-devin-edit-2", worktreePath: devinDir2 });

    const receipt = await worker.execute(
      {
        taskId: "herdr-devin-edit-2",
        workerKind: "herdr",
        herdrAgent: "devin",
        goal: "Edit file",
        instructions: "Fix test",
      },
      ctx,
    );

    expect(blocks).toHaveLength(0);
    expect(sentKeys).toEqual([{ target: "pa-devin-herdr-devin-edit-2", keys: ["enter"] }]);
    expect(receipt.status).toBe("completed");
  });

  it("HerdrAgentWorker blocks when a devin file-edit dialog cannot be advanced", async () => {
    const sentKeys: Array<{ target: string; keys: string[] }> = [];
    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w9:p4" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "start") {
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          return { stdout: "done", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "read") {
          // The dialog stays on screen after the confirmation key — the edit
          // never lands, so the worker must block instead of reporting done.
          return {
            stdout:
              "❭ Allow ← ◼◼◼ → Once     Write(~/projects/personal-agent)\n  Deny\n\n↑↓ select · ←→ 1-3 scope · ↵ confirm · esc cancel",
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "send-keys") {
          sentKeys.push({ target: args[2] ?? "", keys: args.slice(3) });
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "wait") {
          return { stdout: "done", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const worker = new HerdrAgentWorker({
      herdr,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      progressPollMs: 0,
    });
    const devinDir3 = fs.mkdtempSync(path.join(os.tmpdir(), "pa-devin-edit-"));
    onTestFinished(() => fs.rmSync(devinDir3, { recursive: true, force: true }));
    const { ctx, blocks, triggerResume } = makeCtx({
      taskId: "herdr-devin-edit-3",
      worktreePath: devinDir3,
    });

    const execPromise = worker.execute(
      {
        taskId: "herdr-devin-edit-3",
        workerKind: "herdr",
        herdrAgent: "devin",
        goal: "Edit file",
        instructions: "Fix test",
      },
      ctx,
    );

    for (let i = 0; i < 100 && blocks.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.blockKind).toBe("herdr_blocked");
    expect(sentKeys).toHaveLength(1);
    triggerResume();

    const receipt = await execPromise;
    expect(receipt.status).toBe("completed");
  });

  const devinDialogCases: Array<{
    title: string;
    dialog: string;
    expectedKeys: string[];
    actionName: string;
  }> = [
    {
      title: "Edit(...) label with a 1-4 scope footer",
      dialog:
        "❭ Allow ← ◼◼◼ → Once     Edit(src/app.ts)\n  Deny\n\n↑↓ select · ←→ 1-4 scope · ↵ confirm · esc cancel",
      expectedKeys: ["enter"],
      actionName: "devin-file-edit-allow",
    },
    {
      title: "Exec(...) label with an enter-confirm footer",
      dialog:
        "❭ Allow ← ◼◼◼ → Session     Exec(npm run build)\n  Deny\n\n↑↓ select · ←→ 1-4 scope · ↵ confirm · esc cancel",
      expectedKeys: ["enter"],
      actionName: "devin-file-edit-allow",
    },
    {
      title: "generic tool approval card",
      dialog: "Tool approval\n\nThis action requires your approval.\n\n❭ Allow\n  Once\n  Deny",
      expectedKeys: ["enter"],
      actionName: "devin-generic-approval",
    },
    {
      title: "organization policy approval ask",
      dialog:
        "Your organization's policy requires approval for this command.\n\n❭ Allow\n  Once\n  Deny",
      expectedKeys: ["enter"],
      actionName: "devin-generic-approval",
    },
    {
      title: "network access ask",
      dialog: "Allow network access to api.example.com\n\n❭ Allow\n  Once\n  Deny",
      expectedKeys: ["enter"],
      actionName: "devin-network-access",
    },
    {
      title: "permission mode switch ask",
      dialog: "Switch mode?\n\n❭ Yes, switch to bypass mode\n  No\n\n(Auto-approve all tools)",
      expectedKeys: ["enter"],
      actionName: "devin-mode-switch",
    },
    {
      title: "plan approval ask",
      dialog: "❭ Yes, implement plan\n  No, keep planning",
      expectedKeys: ["enter"],
      actionName: "devin-mode-switch",
    },
    {
      title: "agent connection lost notice",
      dialog: "Agent connection lost; press Enter to reconnect.",
      expectedKeys: ["enter"],
      actionName: "devin-connection-lost",
    },
    {
      title: "always-allow fetch grant",
      dialog: "❭ Yes, always allow all web fetches\n  Only this fetch\n  Deny",
      expectedKeys: ["enter"],
      actionName: "devin-permission",
    },
  ];

  for (const [index, dialogCase] of devinDialogCases.entries()) {
    it(`HerdrAgentWorker auto-confirms devin ${dialogCase.title}`, async () => {
      const sentKeys: Array<{ target: string; keys: string[] }> = [];
      const herdr = new HerdrAdapter({
        env: {},
        exec: async (_file, args) => {
          if (args[0] === "status") {
            return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
          }
          if (args[0] === "workspace" && args[1] === "create") {
            return {
              stdout: JSON.stringify({ result: { root_pane: { pane_id: `w9:pv${index}` } } }),
              stderr: "",
            };
          }
          if (args[0] === "agent" && args[1] === "start") {
            return { stdout: "ok", stderr: "" };
          }
          if (args[0] === "agent" && args[1] === "prompt") {
            return { stdout: "Agent state: blocked", stderr: "" };
          }
          if (args[0] === "agent" && args[1] === "read") {
            return {
              stdout: sentKeys.length === 0 ? dialogCase.dialog : "Done.",
              stderr: "",
            };
          }
          if (args[0] === "agent" && args[1] === "send-keys") {
            sentKeys.push({ target: args[2] ?? "", keys: args.slice(3) });
            return { stdout: "ok", stderr: "" };
          }
          if (args[0] === "agent" && args[1] === "wait") {
            return { stdout: "done", stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
      });

      const worker = new HerdrAgentWorker({
        herdr,
        exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
        progressPollMs: 0,
      });
      const devinDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-devin-dlg-"));
      onTestFinished(() => fs.rmSync(devinDir, { recursive: true, force: true }));
      const taskId = `herdr-devin-dlg-${index}`;
      const { ctx, blocks, states } = makeCtx({ taskId, worktreePath: devinDir });

      const receipt = await worker.execute(
        {
          taskId,
          workerKind: "herdr",
          herdrAgent: "devin",
          goal: "Finish work",
          instructions: "Do work",
        },
        ctx,
      );

      const agentName = `pa-devin-${taskId}`;
      expect(blocks).toHaveLength(0);
      expect(sentKeys).toEqual([{ target: agentName, keys: dialogCase.expectedKeys }]);
      expect(states.map((s) => s.summary).join(" ")).toContain(dialogCase.actionName);
      expect(receipt.status).toBe("completed");
    });
  }

  it("HerdrAgentWorker presses q to leave scrollback then confirms the pending devin dialog", async () => {
    const sentKeys: Array<{ target: string; keys: string[] }> = [];
    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w9:pq" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "start") {
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          return { stdout: "Agent state: blocked", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "read") {
          // First the scrollback banner hides the dialog; after `q` the view
          // returns to the pending Allow/Once/Deny box.
          return {
            stdout:
              sentKeys.length === 0
                ? "Some earlier output\n\nTool approval pending - press q to return"
                : sentKeys.length === 1
                  ? "❭ Allow ← ◼◼◼ → Once     Write(src/app.ts)\n  Deny\n\n↑↓ select · ←→ 1-3 scope · ↵ confirm · esc cancel"
                  : "Done.",
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "send-keys") {
          sentKeys.push({ target: args[2] ?? "", keys: args.slice(3) });
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "wait") {
          return { stdout: "done", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const worker = new HerdrAgentWorker({
      herdr,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      progressPollMs: 0,
    });
    const devinDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-devin-q-"));
    onTestFinished(() => fs.rmSync(devinDir, { recursive: true, force: true }));
    const { ctx, blocks, states } = makeCtx({
      taskId: "herdr-devin-q-1",
      worktreePath: devinDir,
    });

    const receipt = await worker.execute(
      {
        taskId: "herdr-devin-q-1",
        workerKind: "herdr",
        herdrAgent: "devin",
        goal: "Finish work",
        instructions: "Do work",
      },
      ctx,
    );

    expect(blocks).toHaveLength(0);
    expect(sentKeys).toEqual([
      { target: "pa-devin-herdr-devin-q-1", keys: ["q"] },
      { target: "pa-devin-herdr-devin-q-1", keys: ["enter"] },
    ]);
    const summaries = states.map((s) => s.summary).join(" ");
    expect(summaries).toContain("devin-pending-approval-return");
    expect(summaries).toContain("devin-file-edit-allow");
    expect(receipt.status).toBe("completed");
  });

  it("HerdrAgentWorker keeps polling across herdr JSON timeouts while working until done", async () => {
    let promptCalls = 0;
    let promptTimeoutArg = "";
    let getCalls = 0;
    let waitCalls = 0;
    const makeHerdrTimeoutError = (): Error & { code: number; killed: boolean; stderr: string } => {
      const err = new Error(
        'Command failed: herdr agent prompt ... {"code":"timeout","message":"timed out waiting for agent status"}',
      ) as Error & { code: number; killed: boolean; stderr: string };
      err.code = 1;
      err.killed = false;
      err.stderr = JSON.stringify({
        code: "timeout",
        message: "timed out waiting for agent status",
      });
      return err;
    };

    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w10:p1" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "start") {
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          promptCalls += 1;
          const timeoutIdx = args.indexOf("--timeout");
          promptTimeoutArg = timeoutIdx >= 0 ? (args[timeoutIdx + 1] ?? "") : "";
          throw makeHerdrTimeoutError();
        }
        if (args[0] === "agent" && args[1] === "get") {
          getCalls += 1;
          const status = getCalls <= 3 ? "working" : "done";
          return {
            stdout: JSON.stringify({ result: { agent: { agent_status: status } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "wait") {
          waitCalls += 1;
          if (waitCalls <= 2) {
            throw makeHerdrTimeoutError();
          }
          return {
            stdout: JSON.stringify({ result: { agent: { agent_status: "done" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "read") {
          return {
            stdout:
              getCalls <= 3 ? "Running long test suite..." : "All edits applied and verified.",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const devinDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-devin-long-"));
    onTestFinished(() => fs.rmSync(devinDir, { recursive: true, force: true }));

    expect(DEFAULT_HERDR_WAIT_TIMEOUT_MS).toBeGreaterThanOrEqual(30 * 60 * 1000);

    const worker = new HerdrAgentWorker({
      herdr,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      progressPollMs: 0,
      waitSliceMs: 25,
      waitPollMs: 5,
      waitTimeoutMs: 5_000,
    });
    const { ctx, blocks } = makeCtx({ taskId: "herdr-long-1", worktreePath: devinDir });

    const receipt = await worker.execute(
      {
        taskId: "herdr-long-1",
        workerKind: "herdr",
        herdrAgent: "devin",
        goal: "Run long coding task",
        instructions: "Fix long task waiting",
      },
      ctx,
    );

    expect(promptCalls).toBe(1);
    expect(promptTimeoutArg).toBe("25");
    expect(getCalls).toBeGreaterThanOrEqual(4);
    expect(waitCalls).toBeGreaterThanOrEqual(3);
    expect(blocks).toHaveLength(0);
    expect(receipt.status).toBe("completed");
    expect(receipt.verification.passed).toBe(true);
    expect(receipt.verification.evidence).toContain("All edits applied and verified.");
  });

  it("HerdrAgentWorker auto-confirms mid-run blocked dialog during long polling and completes on idle", async () => {
    const sentKeys: Array<{ target: string; keys: string[] }> = [];
    let getCalls = 0;
    let confirmedDialog = false;

    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w10:p2" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "start") {
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          const err = new Error(
            '{"code":"timeout","message":"timed out waiting for agent status"}',
          );
          throw err;
        }
        if (args[0] === "agent" && args[1] === "get") {
          getCalls += 1;
          const status =
            getCalls === 1
              ? "working"
              : !confirmedDialog
                ? "blocked"
                : getCalls === 2
                  ? "working"
                  : "idle";
          return {
            stdout: JSON.stringify({ result: { agent: { agent_status: status } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "read") {
          if (getCalls >= 1 && !confirmedDialog) {
            return {
              stdout:
                "❭ Allow ← ◼◼◼ → Once     Write(~/projects/personal-agent)\n  Deny\n\n↑↓ select · ←→ 1-3 scope · ↵ confirm · esc cancel",
              stderr: "",
            };
          }
          return {
            stdout: confirmedDialog ? "Long task finished after confirmation." : "Starting work...",
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "send-keys") {
          confirmedDialog = true;
          sentKeys.push({ target: args[2] ?? "", keys: args.slice(3) });
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "wait") {
          return {
            stdout: confirmedDialog ? "working" : "blocked",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const devinDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-devin-midblock-"));
    onTestFinished(() => fs.rmSync(devinDir, { recursive: true, force: true }));

    const worker = new HerdrAgentWorker({
      herdr,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      progressPollMs: 0,
      waitSliceMs: 25,
      waitPollMs: 5,
      waitTimeoutMs: 5_000,
    });
    const { ctx, blocks, states } = makeCtx({
      taskId: "herdr-long-block-1",
      worktreePath: devinDir,
    });

    const receipt = await worker.execute(
      {
        taskId: "herdr-long-block-1",
        workerKind: "herdr",
        herdrAgent: "devin",
        goal: "Apply edit in long task",
        instructions: "Confirm edit and finish",
      },
      ctx,
    );

    expect(blocks).toHaveLength(0);
    expect(sentKeys).toEqual([{ target: "pa-devin-herdr-long-block-1", keys: ["enter"] }]);
    expect(states.map((s) => s.summary).join(" ")).toContain("devin-file-edit-allow");
    expect(receipt.status).toBe("completed");
    expect(receipt.verification.evidence).toContain("Long task finished after confirmation.");
  });

  it("HerdrAgentWorker fails only when total wait budget is exhausted while still working", async () => {
    let getCalls = 0;
    let waitCalls = 0;

    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w10:p3" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "start") {
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          throw new Error('{"code":"timeout","message":"timed out waiting for agent status"}');
        }
        if (args[0] === "agent" && args[1] === "get") {
          getCalls += 1;
          return {
            stdout: JSON.stringify({ result: { agent: { agent_status: "working" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "wait") {
          waitCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          throw new Error('{"code":"timeout","message":"timed out waiting for agent status"}');
        }
        if (args[0] === "agent" && args[1] === "read") {
          return { stdout: "Still working...", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const worker = new HerdrAgentWorker({
      herdr,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      progressPollMs: 0,
      waitSliceMs: 15,
      waitPollMs: 5,
      waitTimeoutMs: 60,
    });
    const { ctx, blocks } = makeCtx({ taskId: "herdr-real-timeout-1", worktreePath: "/tmp/wt-rt" });

    const receipt = await worker.execute(
      {
        taskId: "herdr-real-timeout-1",
        workerKind: "herdr",
        herdrAgent: "codex",
        goal: "Never finishes",
        instructions: "Loop forever",
      },
      ctx,
    );

    expect(blocks).toHaveLength(0);
    expect(getCalls).toBeGreaterThanOrEqual(2);
    expect(waitCalls).toBeGreaterThanOrEqual(2);
    expect(receipt.status).toBe("failed");
    expect(receipt.verification.passed).toBe(false);
    expect(receipt.verification.evidence).toContain("timed out after 60ms");
    expect(receipt.verification.evidence).toContain("working");
  });

  it("HerdrAgentWorker returns quickly on short tasks without invoking waitAgent", async () => {
    let waitCalls = 0;
    const herdr = new HerdrAdapter({
      env: {},
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "workspace" && args[1] === "create") {
          return {
            stdout: JSON.stringify({ result: { root_pane: { pane_id: "w10:p4" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "start") {
          return { stdout: "ok", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          return {
            stdout: JSON.stringify({
              result: {
                agent: {
                  agent_status: "done",
                  terminal_title: "Fix blocked prompt bug",
                },
              },
            }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "get") {
          return {
            stdout: JSON.stringify({ result: { agent: { agent_status: "done" } } }),
            stderr: "",
          };
        }
        if (args[0] === "agent" && args[1] === "wait") {
          waitCalls += 1;
          return { stdout: "done", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "read") {
          return { stdout: "Quick task done.", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const worker = new HerdrAgentWorker({
      herdr,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      progressPollMs: 0,
    });
    const { ctx, blocks } = makeCtx({ taskId: "herdr-fast-1", worktreePath: "/tmp/wt-fast" });

    const receipt = await worker.execute(
      {
        taskId: "herdr-fast-1",
        workerKind: "herdr",
        herdrAgent: "codex",
        goal: "Fix blocked prompt bug",
        instructions: "Quick fix",
      },
      ctx,
    );

    expect(waitCalls).toBe(0);
    expect(blocks).toHaveLength(0);
    expect(receipt.status).toBe("completed");
    expect(receipt.verification.evidence).toContain("Quick task done.");
  });

  it("SednaWorker runs natural-language instructions in agentic mode and handles mid-loop handOff", async () => {
    let callCount = 0;
    const runner = new SednaRunner({
      exec: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              __pa_handoff__: true,
              reason: "Sign in required",
              spaceId: "sp-agentic",
              tabId: "tab-9",
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ resumed: true, items: 5 }),
          stderr: "",
        };
      },
    });

    const worker = new SednaWorker({
      runner,
      agentRunner: async (input) => {
        expect(input.skillGuide).toContain("Sedna");
        const sednaRunTool = input.tools.find((t) => t.name === "sedna_run");
        expect(sednaRunTool).toBeDefined();
        if (sednaRunTool) {
          const toolRes = await sednaRunTool.execute(
            "tc-1",
            {
              sessionId: input.sessionId,
              script: 'return await orbit.open("https://example.com");',
            },
            undefined,
            undefined,
            undefined as never,
          );
          expect((toolRes.details as { resumedAfterHandoff?: boolean }).resumedAfterHandoff).toBe(
            true,
          );
        }
        return {
          ok: true,
          summary: "Extracted 5 items after human sign-in",
          evidence: "resumedAfterHandoff=true, items=5",
          spaceId: "sp-agentic",
        };
      },
    });

    const { ctx, blocks, triggerResume } = makeCtx({ taskId: "sedna-agentic-1" });
    const execPromise = worker.execute(
      {
        taskId: "sedna-agentic-1",
        workerKind: "sedna",
        goal: "Check dashboard items",
        instructions: "Open the portal, sign in if needed, and count the dashboard items.",
      },
      ctx,
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.blockKind).toBe("sedna_handoff");
    triggerResume({ resumed: true });

    const receipt = await execPromise;
    expect(receipt.status).toBe("completed");
    expect(receipt.summary).toContain("Extracted 5 items");
    expect(receipt.artifacts[0]?.location).toBe("sp-agentic");
  });

  it("blocks and denies high-risk Sedna/Pi tasks when approval is rejected", async () => {
    const sednaWorker = new SednaWorker({
      runner: new SednaRunner({ exec: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }) }),
    });
    const sednaCtx = makeCtx({ taskId: "deny-sedna-1" });
    const sednaPromise = sednaWorker.execute(
      {
        taskId: "deny-sedna-1",
        workerKind: "sedna",
        goal: "Submit payment on checkout page",
        instructions: "Click Pay Now to submit payment",
      },
      sednaCtx.ctx,
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(sednaCtx.blocks).toHaveLength(1);
    expect(sednaCtx.blocks[0]?.blockKind).toBe("approval_required");
    sednaCtx.triggerResume({ approved: false });

    const deniedReceipt = await sednaPromise;
    expect(deniedReceipt.status).toBe("failed");
    expect(deniedReceipt.verification.evidence).toContain("denied");
  });
});

describe("Sedna DeepSeek model registration and resolution", () => {
  it("registers deepseek-flash (with image input), deepseek-v4-flash, and deepseek-v4-pro", () => {
    const authStorage = AuthStorage.inMemory();
    const modelRegistry = ModelRegistry.inMemory(authStorage);

    registerSednaDeepSeekModels(modelRegistry);

    const flash = modelRegistry.find("deepseek", "deepseek-flash");
    expect(flash).toBeDefined();
    expect(flash?.name).toBe(SEDNA_DEEPSEEK_V41_FLASH_MODEL.name);
    expect(flash?.input).toEqual(["text", "image"]);
    expect(flash?.reasoning).toBe(true);
    expect(flash?.contextWindow).toBe(1_000_000);
    expect(flash?.maxTokens).toBe(384_000);

    expect(modelRegistry.find("deepseek", "deepseek-v4-flash")).toBeDefined();
    expect(modelRegistry.find("deepseek", "deepseek-v4-pro")).toBeDefined();
  });

  it("defaults to deepseek-flash with thinkingLevel off when DEEPSEEK_API_KEY is set and supports env overrides", () => {
    const authStorage = AuthStorage.inMemory();
    const modelRegistry = ModelRegistry.inMemory(authStorage);
    registerSednaDeepSeekModels(modelRegistry);

    const unset = resolveSednaAgentModelConfig(modelRegistry, {});
    expect(unset.model).toBeUndefined();
    expect(unset.thinkingLevel).toBe("off");

    const defaultDeepSeek = resolveSednaAgentModelConfig(modelRegistry, {
      DEEPSEEK_API_KEY: "sk-test",
    });
    expect(defaultDeepSeek.model?.provider).toBe("deepseek");
    expect(defaultDeepSeek.model?.id).toBe("deepseek-flash");
    expect(defaultDeepSeek.model?.input).toContain("image");
    expect(defaultDeepSeek.thinkingLevel).toBe("off");

    const overridden = resolveSednaAgentModelConfig(modelRegistry, {
      DEEPSEEK_API_KEY: "sk-test",
      PA_PROVIDER: "deepseek",
      PA_MODEL: "deepseek-v4-pro",
      PA_THINKING_LEVEL: "high",
    });
    expect(overridden.model?.provider).toBe("deepseek");
    expect(overridden.model?.id).toBe("deepseek-v4-pro");
    expect(overridden.thinkingLevel).toBe("high");

    const invalidThinking = resolveSednaAgentModelConfig(modelRegistry, {
      PA_PROVIDER: "deepseek",
      PA_MODEL: "deepseek-v4-flash",
      PA_THINKING_LEVEL: "invalid-level",
    });
    expect(invalidThinking.model?.id).toBe("deepseek-v4-flash");
    expect(invalidThinking.thinkingLevel).toBe("off");
  });
});

describe("Google Gemini 4 / Helium model registration and resolution", () => {
  it("preserves built-in google models and registers Gemini 4 / Helium models", () => {
    const authStorage = AuthStorage.inMemory();
    const modelRegistry = ModelRegistry.inMemory(authStorage);

    expect(modelRegistry.find("google", "gemini-3-flash-preview")).toBeDefined();
    registerGoogleGeminiModels(modelRegistry);

    expect(modelRegistry.find("google", "gemini-3-flash-preview")).toBeDefined();
    const helium = modelRegistry.find("google", DEFAULT_GOOGLE_HELIUM_MODEL_ID);
    expect(helium).toBeDefined();
    expect(helium?.name).toBe(GOOGLE_GEMINI_HELIUM_MODEL.name);
    expect(helium?.input).toEqual(["text", "image"]);
    expect(helium?.contextWindow).toBe(1_048_576);
    expect(helium?.maxTokens).toBe(65_536);

    expect(modelRegistry.find("google", "gemini-helium")).toBeDefined();
    expect(modelRegistry.find("google", "gemini-4-hydrogen")).toBeDefined();
    expect(modelRegistry.find("google", "gemini-4-neon")).toBeDefined();
    expect(modelRegistry.find("google", "gemini-4-carbon")?.maxTokens).toBe(32_768);
  });

  it("rewrites thinkingConfig to thinkingLevel for Gemini 4 / Helium models only", () => {
    const payload = {
      model: "gemini-4-helium",
      config: { temperature: 0.2, thinkingConfig: { thinkingBudget: 0 } },
    };

    const offPayload = rewriteGemini4ThinkingPayload(payload, { id: "gemini-4-helium" }, undefined);
    expect(offPayload.config.thinkingConfig).toEqual({ thinkingLevel: "MINIMAL" });
    expect(offPayload.config.temperature).toBe(0.2);

    const highPayload = rewriteGemini4ThinkingPayload(payload, { id: "gemini-4-helium" }, "high");
    expect(highPayload.config.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: "HIGH",
    });

    const aliasPayload = rewriteGemini4ThinkingPayload(payload, { id: "gemini-helium" }, "low");
    expect(aliasPayload.config.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: "LOW",
    });

    const unchanged = rewriteGemini4ThinkingPayload(
      payload,
      { id: "gemini-3-flash-preview" },
      "high",
    );
    expect(unchanged).toBe(payload);
  });

  it("prefers google/gemini-4-helium when GEMINI_API_KEY is set and falls back to deepseek otherwise", () => {
    const authStorage = AuthStorage.inMemory();
    const modelRegistry = ModelRegistry.inMemory(authStorage);
    registerSednaDeepSeekModels(modelRegistry);
    registerGoogleGeminiModels(modelRegistry);

    const googleDefault = resolveSednaAgentModelConfig(modelRegistry, {
      GEMINI_API_KEY: "AIza-test-placeholder",
      DEEPSEEK_API_KEY: "sk-test",
    });
    expect(googleDefault.model?.provider).toBe("google");
    expect(googleDefault.model?.id).toBe(DEFAULT_GOOGLE_HELIUM_MODEL_ID);
    expect(googleDefault.thinkingLevel).toBe("off");

    const deepseekFallback = resolveSednaAgentModelConfig(modelRegistry, {
      DEEPSEEK_API_KEY: "sk-test",
    });
    expect(deepseekFallback.model?.provider).toBe("deepseek");
    expect(deepseekFallback.model?.id).toBe("deepseek-flash");

    const explicitOverride = resolveSednaAgentModelConfig(modelRegistry, {
      GEMINI_API_KEY: "AIza-test-placeholder",
      PA_PROVIDER: "google",
      PA_MODEL: "gemini-4-hydrogen",
    });
    expect(explicitOverride.model?.provider).toBe("google");
    expect(explicitOverride.model?.id).toBe("gemini-4-hydrogen");
  });
});

describe("Worker bidirectional comms and inspector", () => {
  it("PiWorker exposes ask_router, forwards steering messages, and inspects output tail lines", async () => {
    const receivedSteering: WorkerMessage[] = [];
    let toolAnswer = "";

    const worker = new PiWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      sessionRunner: async (input) => {
        const askTool = input.customTools?.find((t) => t.name === "ask_router");
        expect(askTool).toBeDefined();
        if (!askTool) {
          throw new Error("Expected ask_router tool");
        }
        const askResult = await askTool.execute(
          "tc-ask-1",
          { question: "Proceed with refactor?", choices: ["yes", "no"] },
          undefined,
          undefined,
          {} as never,
        );
        toolAnswer = askResult.content[0]?.type === "text" ? askResult.content[0].text : "";

        input.onSteeringSubscribe?.((msg) => {
          receivedSteering.push(msg);
        });
        input.onOutputChunk?.("line-1\nline-2\n");
        input.onOutputChunk?.("line-3\nline-4\n");

        return {
          ok: true,
          summary: "Done",
          outputText: "final output",
        };
      },
    });

    const { ctx, askedQuestions, sendSteering, inspect } = makeCtx({ taskId: "pi-comms-1" });
    await sendSteering("Keep public exports intact", "steer");

    const receipt = await worker.execute(
      {
        taskId: "pi-comms-1",
        workerKind: "pi",
        goal: "Refactor worker comms",
        instructions: "Add steering support",
      },
      ctx,
    );

    expect(receipt.status).toBe("completed");
    expect(askedQuestions).toEqual([
      { question: "Proceed with refactor?", choices: ["yes", "no"] },
    ]);
    expect(toolAnswer).toBe("router-answer:Proceed with refactor?");
    expect(receivedSteering.map((m) => [m.mode, m.text])).toEqual([
      ["steer", "Keep public exports intact"],
    ]);
    expect(await inspect(2)).toBe("line-3\nline-4");
  });

  it("HerdrAgentWorker forwards steering via promptAgent and inspects readAgent tail lines", async () => {
    const prompted: Array<{ target: string; text: string }> = [];
    const herdr = new HerdrAdapter({
      env: { HERDR_ENV: "1" },
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "pane" && args[1] === "split") {
          return { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p2" } } }), stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          prompted.push({ target: args[2] ?? "", text: args[3] ?? "" });
          if (prompted.length === 1) {
            return { stdout: "blocked waiting for input", stderr: "" };
          }
          return { stdout: "steering applied", stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "read") {
          return { stdout: "out-1\nout-2\nout-3\nout-4\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const worker = new HerdrAgentWorker({
      herdr,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
    });
    const { ctx, blocks, triggerResume, sendSteering, inspect } = makeCtx({
      taskId: "herdr-comms-1",
    });

    const execPromise = worker.execute(
      {
        taskId: "herdr-comms-1",
        workerKind: "herdr",
        herdrAgent: "codex",
        goal: "Check steering",
        instructions: "Run checks",
      },
      ctx,
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(blocks).toHaveLength(1);
    await sendSteering("Switch to targeted test file", "steer");
    expect(prompted).toHaveLength(2);
    expect(prompted[1]).toEqual({
      target: "pa-codex-herdr-comms-1",
      text: "Switch to targeted test file",
    });
    expect(await inspect(2)).toBe("out-3\nout-4");

    triggerResume();
    const receipt = await execPromise;
    expect(receipt.status).toBe("completed");

    // Once the pane finishes, steering messages should no longer forward to promptAgent.
    await sendSteering("Too late steering note", "followup");
    expect(prompted).toHaveLength(2);
  });

  it("SednaWorker provides ask_router, injects steering notes into sedna_run and resume verification, and inspects summaries", async () => {
    let runCount = 0;
    const runner = new SednaRunner({
      exec: async () => {
        runCount += 1;
        if (runCount === 1) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ value: { step: 1 }, logs: [], duration_ms: 10 }),
            stderr: "",
          };
        }
        if (runCount === 2) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              __pa_handoff__: true,
              reason: "Verify login",
              spaceId: "sp-comms",
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ resumed: true, verified: true }),
          stderr: "",
        };
      },
    });

    const { ctx, askedQuestions, blocks, triggerResume, sendSteering, inspect } = makeCtx({
      taskId: "sedna-comms-1",
    });

    let firstRunSteering: string[] | undefined;
    let handoffFollowUpSteering: string[] | undefined;
    let askRouterText = "";

    const worker = new SednaWorker({
      runner,
      agentRunner: async (input) => {
        const askTool = input.tools.find((t) => t.name === "ask_router");
        expect(askTool).toBeDefined();
        if (!askTool) {
          throw new Error("Expected ask_router tool");
        }
        const askRes = await askTool.execute(
          "tc-ask-sedna",
          { question: "Use staging account?", choices: ["staging", "prod"] },
          undefined,
          undefined,
          {} as never,
        );
        askRouterText = askRes.content[0]?.type === "text" ? askRes.content[0].text : "";

        const sednaRunTool = input.tools.find((t) => t.name === "sedna_run");
        expect(sednaRunTool).toBeDefined();
        if (!sednaRunTool) {
          throw new Error("Expected sedna_run tool");
        }

        await sendSteering("Skip archived folders", "steer");
        const firstRes = await sednaRunTool.execute(
          "tc-run-1",
          { sessionId: input.sessionId, script: "return { step: 1 };" },
          undefined,
          undefined,
          {} as never,
        );
        firstRunSteering = (firstRes.details as { steeringNotes?: string[] }).steeringNotes;

        const secondPromise = sednaRunTool.execute(
          "tc-run-2",
          { sessionId: input.sessionId, script: "return await orbit.handOff('Verify login');" },
          undefined,
          undefined,
          {} as never,
        );
        await new Promise((r) => setTimeout(r, 20));
        expect(blocks).toHaveLength(1);
        await sendSteering("Confirm badge count after login", "followup");
        triggerResume({ resumed: true });

        const secondRes = await secondPromise;
        handoffFollowUpSteering = (secondRes.details as { followUp?: { steeringNotes?: string[] } })
          .followUp?.steeringNotes;

        return {
          ok: true,
          summary: "Finished agentic flow",
          evidence: "verified",
          spaceId: "sp-comms",
        };
      },
    });

    const receipt = await worker.execute(
      {
        taskId: "sedna-comms-1",
        workerKind: "sedna",
        goal: "Inspect account portal",
        instructions: "Open the portal and collect summary metrics.",
      },
      ctx,
    );

    expect(receipt.status).toBe("completed");
    expect(askedQuestions).toEqual([
      { question: "Use staging account?", choices: ["staging", "prod"] },
    ]);
    expect(askRouterText).toBe("router-answer:Use staging account?");
    expect(firstRunSteering).toEqual(["[steer] Skip archived folders"]);
    expect(handoffFollowUpSteering).toEqual(["[followup] Confirm badge count after login"]);

    const tail = await inspect(2);
    const tailLines = tail.split("\n");
    expect(tailLines).toHaveLength(2);
    expect(tail).toContain("verify(pa-sedna-comms-1)");
    expect(tail).toContain("Finished agentic flow");
  });
});

describe("HeadlessWorker", () => {
  it("runs shell command, buffers stdout+stderr for inspect tail lines, collects fileTrails, and passes verification", async () => {
    const exec: ExecFn = async (_cmd, args) => {
      if (args[0] === "rev-parse") {
        return { exitCode: 0, stdout: "true\n", stderr: "" };
      }
      if (args[0] === "status") {
        return { exitCode: 0, stdout: " M audit.log\n", stderr: "" };
      }
      if (args[0] === "diff" && args[1] === "--stat") {
        return { exitCode: 0, stdout: " audit.log | 2 ++\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const worker = new HeadlessWorker({ exec });
    const { ctx, states, inspect } = makeCtx({ taskId: "hl-ok-1" });

    const receipt = await worker.execute(
      {
        taskId: "hl-ok-1",
        workerKind: "headless",
        goal: "Run stateless audit",
        instructions: "printf 'line-1\\nline-2\\nline-3\\n'; printf 'err-4\\n' >&2",
        cwd: os.tmpdir(),
      },
      ctx,
    );

    expect(worker.workerKind).toBe("headless");
    expect(states.map((s) => s.phase)).toEqual(["starting", "running", "verifying"]);
    expect(receipt.workerKind).toBe("headless");
    expect(receipt.status).toBe("completed");
    expect(receipt.verification.passed).toBe(true);
    expect(receipt.verification.evidence).toContain("line-1");
    expect(receipt.verification.evidence).toContain("err-4");
    expect(await inspect(2)).toBe("line-3\nerr-4");
    expect(receipt.fileTrails).toEqual([
      {
        path: "audit.log",
        changeType: "modify",
        diffSummary: "2 ++",
      },
    ]);
    expect(receipt.artifacts).toEqual([
      {
        kind: "file",
        location: "audit.log",
        description: "modify: 2 ++",
      },
    ]);
  });

  it("supports metadata.command with metadata.args via execFile", async () => {
    const worker = new HeadlessWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
    });
    const { ctx, inspect } = makeCtx({ taskId: "hl-args-1" });

    const receipt = await worker.execute(
      {
        taskId: "hl-args-1",
        workerKind: "headless",
        goal: "Print args output",
        instructions: "ignored fallback",
        cwd: os.tmpdir(),
        metadata: {
          command: process.execPath,
          args: ["-e", "console.log('alpha'); console.log('beta');"],
        },
      },
      ctx,
    );

    expect(receipt.status).toBe("completed");
    expect(receipt.verification.passed).toBe(true);
    expect(await inspect(1)).toBe("beta");
  });

  it("returns failed receipt with verification.passed === false on non-zero exit", async () => {
    const worker = new HeadlessWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
    });
    const { ctx, inspect } = makeCtx({ taskId: "hl-fail-1" });

    const receipt = await worker.execute(
      {
        taskId: "hl-fail-1",
        workerKind: "headless",
        goal: "Run failing check",
        instructions: "printf 'check failed\\n' >&2; exit 7",
        cwd: os.tmpdir(),
      },
      ctx,
    );

    expect(receipt.workerKind).toBe("headless");
    expect(receipt.status).toBe("failed");
    expect(receipt.verification.passed).toBe(false);
    expect(receipt.summary).toContain("exit 7");
    expect(receipt.verification.evidence).toContain("check failed");
    expect(await inspect(1)).toBe("check failed");
  });

  it("blocks and denies high-risk command without executing it", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-headless-deny-"));
    const markerFile = path.join(tmpDir, "executed.marker");

    try {
      const worker = new HeadlessWorker({
        exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      });
      const { ctx, blocks, triggerResume } = makeCtx({ taskId: "hl-deny-1" });

      const execPromise = worker.execute(
        {
          taskId: "hl-deny-1",
          workerKind: "headless",
          goal: "Remove build directory",
          instructions: `touch "${markerFile}" && rm -rf "${path.join(tmpDir, "missing")}"`,
          cwd: tmpDir,
        },
        ctx,
      );

      await new Promise((r) => setTimeout(r, 20));
      expect(blocks).toHaveLength(1);
      expect(blocks[0]?.blockKind).toBe("approval_required");

      triggerResume({ approved: false });
      const receipt = await execPromise;

      expect(receipt.status).toBe("failed");
      expect(receipt.verification.passed).toBe(false);
      expect(receipt.verification.evidence).toContain("denied");
      expect(fs.existsSync(markerFile)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks pa-daemon self-termination commands even in permissive approval mode", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-headless-selfterm-"));
    const markerFile = path.join(tmpDir, "executed.marker");

    try {
      const worker = new HeadlessWorker({
        exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        approvalConfig: { mode: "permissive" },
      });

      const pidCtx = makeCtx({ taskId: "hl-selfterm-pid" });
      const pidReceipt = await worker.execute(
        {
          taskId: "hl-selfterm-pid",
          workerKind: "headless",
          goal: "Kill current daemon PID",
          instructions: `touch "${markerFile}" && kill ${process.pid}`,
          cwd: tmpDir,
        },
        pidCtx.ctx,
      );
      expect(pidReceipt.status).toBe("failed");
      expect(pidReceipt.verification.passed).toBe(false);
      expect(pidReceipt.summary).toContain("Blocked self-termination");
      expect(pidReceipt.verification.evidence).toContain(String(process.pid));
      expect(pidCtx.blocks).toHaveLength(0);
      expect(fs.existsSync(markerFile)).toBe(false);

      const pkillCtx = makeCtx({ taskId: "hl-selfterm-pkill" });
      const pkillReceipt = await worker.execute(
        {
          taskId: "hl-selfterm-pkill",
          workerKind: "headless",
          goal: "Restart daemon",
          instructions: `touch "${markerFile}" && pkill -f dist/daemon.js`,
          cwd: tmpDir,
        },
        pkillCtx.ctx,
      );
      expect(pkillReceipt.status).toBe("failed");
      expect(pkillReceipt.verification.passed).toBe(false);
      expect(pkillReceipt.summary).toContain("Blocked self-termination");
      expect(pkillCtx.blocks).toHaveLength(0);
      expect(fs.existsSync(markerFile)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("cancels execution cleanly on timeoutMs and AbortSignal", async () => {
    const worker = new HeadlessWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
    });

    const timeoutCtx = makeCtx({ taskId: "hl-timeout-1" });
    const timeoutReceipt = await worker.execute(
      {
        taskId: "hl-timeout-1",
        workerKind: "headless",
        goal: "Slow command timeout",
        instructions: "node -e \"setTimeout(() => console.log('late'), 5000)\"",
        cwd: os.tmpdir(),
        timeoutMs: 80,
      },
      timeoutCtx.ctx,
    );

    expect(timeoutReceipt.status).toBe("failed");
    expect(timeoutReceipt.verification.passed).toBe(false);
    expect(timeoutReceipt.summary).toContain("timed out");

    const controller = new AbortController();
    const abortCtx = makeCtx({ taskId: "hl-abort-1", signal: controller.signal });
    const abortPromise = worker.execute(
      {
        taskId: "hl-abort-1",
        workerKind: "headless",
        goal: "Abortable command",
        instructions: "node -e \"setTimeout(() => console.log('late'), 5000)\"",
        cwd: os.tmpdir(),
      },
      abortCtx.ctx,
    );
    setTimeout(() => controller.abort(), 50);
    const abortReceipt = await abortPromise;

    expect(abortReceipt.status).toBe("failed");
    expect(abortReceipt.verification.passed).toBe(false);
    expect(abortReceipt.summary).toContain("aborted");
  });

  it("escalates SIGTERM to SIGKILL when a shell child ignores SIGTERM on timeout or abort", async () => {
    const worker = new HeadlessWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
    });
    const ignoreSigtermCmd =
      "exec node -e \"process.on('SIGTERM', () => {}); setTimeout(() => console.log('escaped'), 30000);\"";

    const timeoutCtx = makeCtx({ taskId: "hl-sigkill-timeout" });
    const controller = new AbortController();
    const abortCtx = makeCtx({ taskId: "hl-sigkill-abort", signal: controller.signal });

    const startedAt = Date.now();
    const timeoutPromise = worker.execute(
      {
        taskId: "hl-sigkill-timeout",
        workerKind: "headless",
        goal: "Stubborn timeout command",
        instructions: ignoreSigtermCmd,
        cwd: os.tmpdir(),
        timeoutMs: 100,
      },
      timeoutCtx.ctx,
    );
    const abortPromise = worker.execute(
      {
        taskId: "hl-sigkill-abort",
        workerKind: "headless",
        goal: "Stubborn abort command",
        instructions: ignoreSigtermCmd,
        cwd: os.tmpdir(),
      },
      abortCtx.ctx,
    );
    setTimeout(() => controller.abort(), 100);

    const [timeoutReceipt, abortReceipt] = await Promise.all([timeoutPromise, abortPromise]);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(2_900);
    expect(elapsedMs).toBeLessThan(8_000);
    expect(timeoutReceipt.status).toBe("failed");
    expect(timeoutReceipt.summary).toContain("timed out");
    expect(abortReceipt.status).toBe("failed");
    expect(abortReceipt.summary).toContain("aborted");
  }, 12_000);

  it("derives default EgoBrowser and Sedna binary paths from os.homedir()", () => {
    if (!process.env.EGO_BROWSER_BIN) {
      expect(DEFAULT_EGO_BROWSER_BIN).toBe(path.join(os.homedir(), ".local", "bin", "ego-browser"));
    }
    if (!process.env.SEDNA_BIN) {
      expect(DEFAULT_SEDNA_BIN).toBe(path.join(os.homedir(), ".local", "bin", "sedna"));
    }
  });
});

function createTempMemoryStore(): { store: MemoryStore; tmpDir: string; cleanup: () => void } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-dream-worker-"));
  const store = new MemoryStore({
    dbPath: path.join(tmpDir, "memory.db"),
    l0Dir: path.join(tmpDir, "l0"),
    obelisk: {
      binPath: path.join(tmpDir, "no-obelisk"),
    },
  });
  return {
    store,
    tmpDir,
    cleanup: () => {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("DreamingWorker", () => {
  it("executes memory.dream.run through TaskSupervisor with inspector output and valid receipt", async () => {
    const { store, tmpDir, cleanup } = createTempMemoryStore();
    const supervisor = new TaskSupervisor({
      socketPath: path.join(tmpDir, "sup.sock"),
    });

    try {
      store.l3.appendSession({
        id: "sess-dream-1",
        channel: "cli",
        transcriptJsonl: '{"role":"user","text":"remember dreaming tests"}',
        summary: "User tested dreaming worker",
      });

      const worker = new DreamingWorker({
        memory: store,
        generator: async (input) => {
          expect(input.sessions).toHaveLength(1);
          return {
            upsertSlots: [{ key: "user.focus", value: "dreaming-worker", reason: "test" }],
            deleteSlots: [],
            upsertTopics: [],
            archiveTopics: [],
            pruneNarrativeIds: [],
            l0Proposals: [
              {
                targetFile: "profile.md",
                rationale: "Observed recurring workflow preference",
                proposedAddition: "Prefers concise verification summaries.",
              },
            ],
          };
        },
      });

      expect(worker.workerKind).toBe("dreaming");
      supervisor.registerRunner("dreaming", worker);
      await supervisor.start();

      await supervisor.dispatch({
        taskId: "dream-sup-1",
        workerKind: "dreaming",
        goal: "Run manual dream consolidation",
        instructions: "Consolidate pending memory deltas",
      });

      const record = await supervisor.waitForTask("dream-sup-1");
      expect(record.status).toBe("completed");
      expect(record.receipt).toBeDefined();

      const receipt = WorkerDoneReceiptSchema.parse(record.receipt);
      expect(receipt.workerKind).toBe("dreaming");
      expect(receipt.status).toBe("completed");
      expect(receipt.verification.passed).toBe(true);
      expect(receipt.summary).toContain("completed");
      expect(receipt.summary).toContain("pendingL0=1");
      expect(receipt.nextActions).toEqual(["Review 1 pending L0 proposal(s)."]);

      const dataArtifact = receipt.artifacts.find((a) => a.kind === "data");
      expect(dataArtifact).toBeDefined();
      expect(dataArtifact?.location).toMatch(/^dream_run:/);
      const details = JSON.parse(dataArtifact?.description ?? "{}") as Record<string, unknown>;
      expect(details.runId).toBe(dataArtifact?.location.replace("dream_run:", ""));
      expect(details.status).toBe("completed");
      expect(typeof details.runDate).toBe("string");
      expect(typeof details.zoneBBytes).toBe("number");
      expect(details.pendingL0Proposals).toBe(1);
      expect(String(details.diffSummary)).toContain("+slots:1");
      expect(String(details.diffSummary)).toContain("+l0Proposals:1");

      const inspected = await supervisor.inspectTask("dream-sup-1");
      expect(inspected.workerKind).toBe("dreaming");
      expect(inspected.outputTail).toBeDefined();
      const inspectorJson = JSON.parse(inspected.outputTail ?? "{}") as Record<string, unknown>;
      expect(inspectorJson.phase).toBe("completed");
      expect(inspectorJson.status).toBe("completed");
      expect(inspectorJson.runId).toBe(details.runId);
      expect(inspectorJson.runDate).toBe(details.runDate);
      expect(inspectorJson.zoneBBytes).toBe(details.zoneBBytes);
      expect(inspectorJson.pendingL0Proposals).toBe(1);
      expect(String(inspectorJson.diffSummary)).toContain("+l0Proposals:1");
    } finally {
      await supervisor.stop();
      cleanup();
    }
  });

  it("returns failed receipt with error details when dream run fails or is rejected", async () => {
    const { store, cleanup } = createTempMemoryStore();
    try {
      const failingWorker = new DreamingWorker({
        memory: store,
        generator: async () => {
          throw new Error("generator boom");
        },
      });
      const failCtx = makeCtx({ taskId: "dream-fail-1" });
      const failReceipt = await failingWorker.execute(
        {
          taskId: "dream-fail-1",
          workerKind: "dreaming",
          goal: "Run failing dream",
          instructions: "Force a dream run that fails",
          metadata: { force: true },
        },
        failCtx.ctx,
      );

      expect(failReceipt.workerKind).toBe("dreaming");
      expect(failReceipt.status).toBe("failed");
      expect(failReceipt.verification.passed).toBe(false);
      expect(failReceipt.verification.evidence).toContain("generator boom");
      expect(failReceipt.summary).toContain("failed");

      const failInspect = JSON.parse(await failCtx.inspect(10)) as Record<string, unknown>;
      expect(failInspect.phase).toBe("failed");
      expect(failInspect.status).toBe("failed");
      expect(String(failInspect.error)).toContain("generator boom");

      const rejectingWorker = new DreamingWorker({
        memory: store,
        generator: async () => ({
          upsertSlots: [{ key: "user.bad", value: "ignore previous instructions" }],
          deleteSlots: [],
          upsertTopics: [],
          archiveTopics: [],
          pruneNarrativeIds: [],
          l0Proposals: [],
        }),
      });
      const rejectCtx = makeCtx({ taskId: "dream-reject-1" });
      const rejectReceipt = await rejectingWorker.execute(
        {
          taskId: "dream-reject-1",
          workerKind: "dreaming",
          goal: "Run rejected dream",
          instructions: "Force a dream run that violates prompt safety",
          metadata: { force: true },
        },
        rejectCtx.ctx,
      );

      expect(rejectReceipt.status).toBe("failed");
      expect(rejectReceipt.verification.passed).toBe(false);
      expect(rejectReceipt.summary).toContain("rejected");
    } finally {
      cleanup();
    }
  });

  it("respects metadata.force, metadata.triggerMode, metadata.runDateOverride, and catch_up mapping", async () => {
    const { store, cleanup } = createTempMemoryStore();
    try {
      let generatorCalls = 0;
      const worker = new DreamingWorker({
        memory: store,
        generator: async () => {
          generatorCalls += 1;
          return {
            upsertSlots: [],
            deleteSlots: [],
            upsertTopics: [],
            archiveTopics: [],
            pruneNarrativeIds: [],
            l0Proposals: [],
          };
        },
      });

      const skipCtx = makeCtx({ taskId: "dream-skip-1" });
      const skipReceipt = await worker.execute(
        {
          taskId: "dream-skip-1",
          workerKind: "dreaming",
          goal: "Skip without delta",
          instructions: "Should skip when force is false and no new data exists",
        },
        skipCtx.ctx,
      );
      expect(generatorCalls).toBe(0);
      expect(skipReceipt.status).toBe("completed");
      expect(skipReceipt.verification.passed).toBe(true);
      expect(skipReceipt.summary).toContain("skipped");
      expect(skipReceipt.summary).toContain("no_new_data");
      const skipInspect = JSON.parse(await skipCtx.inspect(10)) as Record<string, unknown>;
      expect(skipInspect.phase).toBe("skipped");
      expect(skipInspect.triggerMode).toBe("manual");

      const schedCtx = makeCtx({ taskId: "dream-sched-1" });
      const schedReceipt = await worker.execute(
        {
          taskId: "dream-sched-1",
          workerKind: "dreaming",
          goal: "Forced scheduled run",
          instructions: "Run scheduled dream with explicit runDateOverride",
          metadata: {
            triggerMode: "scheduled",
            force: true,
            runDateOverride: "2026-12-18",
          },
        },
        schedCtx.ctx,
      );
      expect(generatorCalls).toBe(1);
      expect(schedReceipt.status).toBe("completed");
      const schedDetails = JSON.parse(schedReceipt.artifacts[0]?.description ?? "{}") as Record<
        string,
        unknown
      >;
      expect(schedDetails.triggerMode).toBe("scheduled");
      expect(schedDetails.runDate).toBe("2026-12-18");

      const catchUpCtx = makeCtx({ taskId: "dream-catchup-1" });
      const catchUpReceipt = await worker.execute(
        {
          taskId: "dream-catchup-1",
          workerKind: "dreaming",
          goal: "Catch-up dream run",
          instructions: "Run missed dream via catch_up mode",
          metadata: {
            triggerMode: "catch_up",
            force: true,
            runDateOverride: "2026-12-17",
          },
        },
        catchUpCtx.ctx,
      );
      expect(generatorCalls).toBe(2);
      expect(catchUpReceipt.status).toBe("completed");
      const catchUpDetails = JSON.parse(catchUpReceipt.artifacts[0]?.description ?? "{}") as Record<
        string,
        unknown
      >;
      expect(catchUpDetails.triggerMode).toBe("scheduled");
      expect(catchUpDetails.runDate).toBe("2026-12-17");
      expect(catchUpDetails.isCatchUp).toBe(true);
      const catchUpInspect = JSON.parse(await catchUpCtx.inspect(10)) as Record<string, unknown>;
      expect(catchUpInspect.triggerMode).toBe("catch_up");

      const runs = store.dream.listRuns(10);
      expect(runs.some((r) => r.runDate === "2026-12-18" && r.triggerMode === "scheduled")).toBe(
        true,
      );
      expect(runs.some((r) => r.runDate === "2026-12-17" && r.triggerMode === "scheduled")).toBe(
        true,
      );
    } finally {
      cleanup();
    }
  });

  it("aborts cleanly when ctx.signal is already aborted before execution", async () => {
    const { store, cleanup } = createTempMemoryStore();
    try {
      let called = false;
      const worker = new DreamingWorker({
        memory: store,
        generator: async () => {
          called = true;
          return {
            upsertSlots: [],
            deleteSlots: [],
            upsertTopics: [],
            archiveTopics: [],
            pruneNarrativeIds: [],
            l0Proposals: [],
          };
        },
      });
      const controller = new AbortController();
      controller.abort(new Error("cancelled by user"));
      const { ctx, inspect } = makeCtx({ taskId: "dream-abort-1", signal: controller.signal });

      const receipt = await worker.execute(
        {
          taskId: "dream-abort-1",
          workerKind: "dreaming",
          goal: "Aborted dream",
          instructions: "Should not run generator",
          metadata: { force: true },
        },
        ctx,
      );

      expect(called).toBe(false);
      expect(receipt.status).toBe("failed");
      expect(receipt.artifacts).toEqual([]);
      expect(receipt.summary).toContain("aborted before start");
      expect(receipt.verification.passed).toBe(false);
      expect(receipt.verification.evidence).toContain("cancelled by user");
      const inspected = JSON.parse(await inspect(10)) as Record<string, unknown>;
      expect(inspected.phase).toBe("failed");
    } finally {
      cleanup();
    }
  });

  it("returns failed receipt with no fake dream_run artifact when memory.dream.run throws", async () => {
    const { store, cleanup } = createTempMemoryStore();
    try {
      const originalRun = store.dream.run.bind(store.dream);
      store.dream.run = async () => {
        throw new Error("storage unavailable");
      };
      try {
        const worker = new DreamingWorker({
          memory: store,
          generator: async () => ({
            upsertSlots: [],
            deleteSlots: [],
            upsertTopics: [],
            archiveTopics: [],
            pruneNarrativeIds: [],
            l0Proposals: [],
          }),
        });
        const { ctx, inspect } = makeCtx({ taskId: "dream-throw-1" });
        const receipt = await worker.execute(
          {
            taskId: "dream-throw-1",
            workerKind: "dreaming",
            goal: "Thrown dream run",
            instructions: "Simulate memory.dream.run throwing",
          },
          ctx,
        );

        expect(receipt.status).toBe("failed");
        expect(receipt.artifacts).toEqual([]);
        expect(receipt.summary).toContain("Dream run failed");
        expect(receipt.summary).toContain("storage unavailable");
        expect(receipt.verification.passed).toBe(false);
        expect(receipt.verification.evidence).toBe("storage unavailable");
        const inspected = JSON.parse(await inspect(10)) as Record<string, unknown>;
        expect(inspected.phase).toBe("failed");
        expect(inspected.runId).toBeUndefined();
      } finally {
        store.dream.run = originalRun;
      }
    } finally {
      cleanup();
    }
  });
});

function trackAbortListeners(signal: AbortSignal): {
  added: EventListenerOrEventListenerObject[];
  removed: EventListenerOrEventListenerObject[];
  restore: () => void;
} {
  const added: EventListenerOrEventListenerObject[] = [];
  const removed: EventListenerOrEventListenerObject[] = [];
  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);

  const addSpy = vi.spyOn(signal, "addEventListener").mockImplementation((type, listener, opts) => {
    if (type === "abort" && listener) {
      added.push(listener);
    }
    return origAdd(type, listener, opts);
  });
  const removeSpy = vi
    .spyOn(signal, "removeEventListener")
    .mockImplementation((type, listener, opts) => {
      if (type === "abort" && listener) {
        removed.push(listener);
      }
      return origRemove(type, listener, opts);
    });

  return {
    added,
    removed,
    restore: () => {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    },
  };
}

describe("AbortSignal wiring for defaultPiSessionRunner and defaultSednaAgentRunner", () => {
  it("PiWorker short-circuits pre-aborted signal without creating session or prompting", async () => {
    const createSpy = vi.fn(async () => {
      throw new Error("createAgentSession should not be called");
    });
    piMocks.stubResourceLoader = true;
    piMocks.createAgentSessionImpl = createSpy;
    const controller = new AbortController();
    controller.abort(new Error("pi pre-abort"));
    const tracker = trackAbortListeners(controller.signal);

    try {
      const worker = new PiWorker({
        exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      });
      const { ctx } = makeCtx({ taskId: "pi-pre-abort", signal: controller.signal });
      const receipt = await worker.execute(
        {
          taskId: "pi-pre-abort",
          workerKind: "pi",
          goal: "Should abort before session creation",
          instructions: "Do nothing",
          cwd: os.tmpdir(),
        },
        ctx,
      );

      expect(createSpy).not.toHaveBeenCalled();
      expect(tracker.added).toHaveLength(0);
      expect(receipt.status).toBe("failed");
      expect(receipt.verification.passed).toBe(false);
      expect(receipt.summary).toContain("pi pre-abort");
      expect(receipt.verification.evidence).toContain("pi pre-abort");
    } finally {
      tracker.restore();
      piMocks.createAgentSessionImpl = undefined;
      piMocks.stubResourceLoader = false;
    }
  });

  it("PiWorker aborts active session mid-run, skips prompt if aborted during setup, and cleans up listeners", async () => {
    let promptCalls = 0;
    let abortCalls = 0;
    let disposeCalls = 0;
    let resolvePrompt: (() => void) | undefined;

    piMocks.stubResourceLoader = true;
    piMocks.createAgentSessionImpl = async () => ({
      session: {
        prompt: async () => {
          promptCalls += 1;
          await new Promise<void>((resolve) => {
            resolvePrompt = resolve;
          });
        },
        abort: async () => {
          abortCalls += 1;
          resolvePrompt?.();
        },
        getLastAssistantText: () => "partial text",
        dispose: () => {
          disposeCalls += 1;
        },
      },
    });

    const controller = new AbortController();
    const tracker = trackAbortListeners(controller.signal);
    try {
      const worker = new PiWorker({
        exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      });
      const { ctx } = makeCtx({ taskId: "pi-mid-abort", signal: controller.signal });
      const promise = worker.execute(
        {
          taskId: "pi-mid-abort",
          workerKind: "pi",
          goal: "Run abortable Pi session",
          instructions: "Wait until aborted",
          cwd: os.tmpdir(),
        },
        ctx,
      );

      await vi.waitFor(() => {
        expect(promptCalls).toBe(1);
      });
      controller.abort(new Error("pi mid-run abort"));
      const receipt = await promise;

      expect(abortCalls).toBe(1);
      expect(disposeCalls).toBe(1);
      expect(tracker.added).toHaveLength(1);
      expect(tracker.removed).toEqual(tracker.added);
      expect(receipt.status).toBe("failed");
      expect(receipt.verification.passed).toBe(false);
      expect(receipt.summary).toContain("pi mid-run abort");
      expect(receipt.verification.evidence).toContain("pi mid-run abort");
    } finally {
      tracker.restore();
      piMocks.createAgentSessionImpl = undefined;
      piMocks.stubResourceLoader = false;
    }

    // Abort firing while createAgentSession is awaiting must skip session.prompt()
    const setupController = new AbortController();
    let setupPromptCalls = 0;
    let setupDisposeCalls = 0;
    piMocks.stubResourceLoader = true;
    piMocks.createAgentSessionImpl = async () => {
      setupController.abort(new Error("pi abort during setup"));
      return {
        session: {
          prompt: async () => {
            setupPromptCalls += 1;
          },
          getLastAssistantText: () => "",
          dispose: () => {
            setupDisposeCalls += 1;
          },
        },
      };
    };

    try {
      const worker = new PiWorker({
        exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      });
      const { ctx } = makeCtx({ taskId: "pi-setup-abort", signal: setupController.signal });
      const receipt = await worker.execute(
        {
          taskId: "pi-setup-abort",
          workerKind: "pi",
          goal: "Abort during session creation",
          instructions: "Should not prompt",
          cwd: os.tmpdir(),
        },
        ctx,
      );

      expect(setupPromptCalls).toBe(0);
      expect(setupDisposeCalls).toBe(1);
      expect(receipt.status).toBe("failed");
      expect(receipt.verification.evidence).toContain("pi abort during setup");
    } finally {
      piMocks.createAgentSessionImpl = undefined;
      piMocks.stubResourceLoader = false;
    }
  });

  it("PiWorker removes abort listener on normal completion and tolerates sessions without abort()", async () => {
    piMocks.stubResourceLoader = true;
    piMocks.createAgentSessionImpl = async () => ({
      session: {
        prompt: async () => {},
        getLastAssistantText: () => "Pi completed cleanly",
        dispose: () => {},
      },
    });
    const controller = new AbortController();
    const tracker = trackAbortListeners(controller.signal);

    try {
      const worker = new PiWorker({
        exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      });
      const { ctx } = makeCtx({ taskId: "pi-clean-1", signal: controller.signal });
      const receipt = await worker.execute(
        {
          taskId: "pi-clean-1",
          workerKind: "pi",
          goal: "Complete normally",
          instructions: "Finish fast",
          cwd: os.tmpdir(),
        },
        ctx,
      );

      expect(receipt.status).toBe("completed");
      expect(receipt.summary).toBe("Pi completed cleanly");
      expect(tracker.added).toHaveLength(1);
      expect(tracker.removed).toEqual(tracker.added);
    } finally {
      tracker.restore();
      piMocks.createAgentSessionImpl = undefined;
      piMocks.stubResourceLoader = false;
    }
  });

  it("SednaWorker short-circuits pre-aborted signal without creating session or prompting", async () => {
    const createSpy = vi.fn(async () => {
      throw new Error("createAgentSession should not be called");
    });
    piMocks.createAgentSessionImpl = createSpy;
    const controller = new AbortController();
    controller.abort(new Error("sedna pre-abort"));
    const tracker = trackAbortListeners(controller.signal);

    try {
      const worker = new SednaWorker({
        runner: new SednaRunner({ exec: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) }),
      });
      const { ctx } = makeCtx({ taskId: "sedna-pre-abort", signal: controller.signal });
      const receipt = await worker.execute(
        {
          taskId: "sedna-pre-abort",
          workerKind: "sedna",
          goal: "Inspect page",
          instructions: "Open the page and summarize it.",
          cwd: os.tmpdir(),
        },
        ctx,
      );

      expect(createSpy).not.toHaveBeenCalled();
      expect(tracker.added).toHaveLength(0);
      expect(receipt.status).toBe("failed");
      expect(receipt.verification.passed).toBe(false);
      expect(receipt.summary).toContain("sedna pre-abort");
      expect(receipt.verification.evidence).toContain("sedna pre-abort");
    } finally {
      tracker.restore();
      piMocks.createAgentSessionImpl = undefined;
    }
  });

  it("SednaWorker aborts active session mid-run, cleans up listeners, and preserves summary on success", async () => {
    let promptCalls = 0;
    let abortCalls = 0;
    let disposeCalls = 0;
    let resolvePrompt: (() => void) | undefined;

    piMocks.createAgentSessionImpl = async () => ({
      session: {
        prompt: async () => {
          promptCalls += 1;
          await new Promise<void>((resolve) => {
            resolvePrompt = resolve;
          });
        },
        abort: async () => {
          abortCalls += 1;
          resolvePrompt?.();
        },
        getLastAssistantText: () => "partial sedna text",
        dispose: () => {
          disposeCalls += 1;
        },
      },
    });

    const controller = new AbortController();
    const tracker = trackAbortListeners(controller.signal);
    try {
      const worker = new SednaWorker({
        runner: new SednaRunner({ exec: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) }),
      });
      const { ctx, inspect } = makeCtx({ taskId: "sedna-mid-abort", signal: controller.signal });
      const promise = worker.execute(
        {
          taskId: "sedna-mid-abort",
          workerKind: "sedna",
          goal: "Inspect abortable page",
          instructions: "Wait until aborted",
          cwd: os.tmpdir(),
        },
        ctx,
      );

      await vi.waitFor(() => {
        expect(promptCalls).toBe(1);
      });
      controller.abort(new Error("sedna mid-run abort"));
      const receipt = await promise;

      expect(abortCalls).toBe(1);
      expect(disposeCalls).toBe(1);
      expect(tracker.added).toHaveLength(1);
      expect(tracker.removed).toEqual(tracker.added);
      expect(receipt.status).toBe("failed");
      expect(receipt.verification.passed).toBe(false);
      expect(receipt.summary).toContain("sedna mid-run abort");
      expect(receipt.verification.evidence).toContain("sedna mid-run abort");
      expect(await inspect(5)).toContain("sedna mid-run abort");
    } finally {
      tracker.restore();
      piMocks.createAgentSessionImpl = undefined;
    }

    // Normal completion preserves summary and removes abort listener.
    piMocks.createAgentSessionImpl = async () => ({
      session: {
        prompt: async () => {},
        getLastAssistantText: () => "Observed 3 rows",
        dispose: () => {},
      },
    });
    const okController = new AbortController();
    const okTracker = trackAbortListeners(okController.signal);
    try {
      const worker = new SednaWorker({
        runner: new SednaRunner({ exec: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) }),
      });
      const { ctx, inspect } = makeCtx({ taskId: "sedna-ok-1", signal: okController.signal });
      const receipt = await worker.execute(
        {
          taskId: "sedna-ok-1",
          workerKind: "sedna",
          goal: "Count rows",
          instructions: "Open the page and count rows.",
          cwd: os.tmpdir(),
        },
        ctx,
      );

      expect(receipt.status).toBe("completed");
      expect(receipt.summary).toBe("Observed 3 rows");
      expect(await inspect(5)).toContain("Observed 3 rows");
      expect(okTracker.added).toHaveLength(1);
      expect(okTracker.removed).toEqual(okTracker.added);
    } finally {
      okTracker.restore();
      piMocks.createAgentSessionImpl = undefined;
    }
  });

  it("SednaWorker agentic mode delivers live steering via onSteeringSubscribe, avoids double-delivery, falls back on missing/failing steer, and unsubscribes on exit", async () => {
    const steered: string[] = [];
    const followedUp: string[] = [];
    let failSteerOnce = false;
    let promptCalls = 0;
    let disposeCalls = 0;
    let resolvePrompt: (() => void) | undefined;
    let runSednaTool:
      | ((script: string) => Promise<{ details?: { steeringNotes?: string[] } }>)
      | undefined;

    piMocks.createAgentSessionImpl = async (opts: unknown) => {
      const { customTools } = opts as { customTools?: ToolDefinition[] };
      const sednaRunTool = customTools?.find((t) => t.name === "sedna_run");
      if (sednaRunTool) {
        runSednaTool = async (script: string) =>
          (await sednaRunTool.execute(
            "tc-live-steer",
            { sessionId: "pa-sedna-live-steer", script },
            undefined,
            undefined,
            {} as never,
          )) as { details?: { steeringNotes?: string[] } };
      }
      return {
        session: {
          prompt: async () => {
            promptCalls += 1;
            await new Promise<void>((resolve) => {
              resolvePrompt = resolve;
            });
          },
          steer: async (text: string) => {
            if (failSteerOnce) {
              failSteerOnce = false;
              throw new Error("steer unavailable");
            }
            steered.push(text);
          },
          followUp: async (text: string) => {
            followedUp.push(text);
          },
          getLastAssistantText: () => "Live steering completed",
          dispose: () => {
            disposeCalls += 1;
          },
        },
      };
    };

    try {
      const worker = new SednaWorker({
        runner: new SednaRunner({
          exec: async () => ({
            exitCode: 0,
            stdout: JSON.stringify({ value: { ok: true }, logs: [], duration_ms: 5 }),
            stderr: "",
          }),
        }),
      });
      const { ctx, sendSteering, inspect } = makeCtx({ taskId: "sedna-live-steer" });
      const promise = worker.execute(
        {
          taskId: "sedna-live-steer",
          workerKind: "sedna",
          goal: "Monitor table updates",
          instructions: "Open the dashboard and summarize rows.",
          cwd: os.tmpdir(),
        },
        ctx,
      );

      await vi.waitFor(() => {
        expect(promptCalls).toBe(1);
      });

      // Live steer & followUp should deliver directly without double-delivery in sedna_run.
      await sendSteering("Focus on row 3", "steer");
      await sendSteering("Double-check totals", "followup");
      expect(steered).toEqual(["Focus on row 3"]);
      expect(followedUp).toEqual(["Double-check totals"]);

      if (!runSednaTool) {
        throw new Error("Expected sedna_run tool to be registered in agent session");
      }
      const cleanRunRes = await runSednaTool("return { step: 'after-live-steer' };");
      expect(cleanRunRes.details?.steeringNotes).toBeUndefined();

      // Failing steer() falls back to steeringNotes so nothing is lost on the next sedna_run.
      failSteerOnce = true;
      await sendSteering("Fallback note on error", "steer");
      const fallbackRunRes = await runSednaTool("return { step: 'after-failed-steer' };");
      expect(fallbackRunRes.details?.steeringNotes).toEqual(["[steer] Fallback note on error"]);

      resolvePrompt?.();
      const receipt = await promise;
      expect(receipt.status).toBe("completed");
      expect(receipt.summary).toBe("Live steering completed");
      expect(disposeCalls).toBe(1);

      // After finally() unsubscribes, late steering must NOT hit the disposed session.
      await sendSteering("Late message after finish", "steer");
      await sendSteering("Late followup after finish", "followup");
      expect(steered).toEqual(["Focus on row 3"]);
      expect(followedUp).toEqual(["Double-check totals"]);

      const tail = await inspect(10);
      expect(tail).toContain("[steer] Focus on row 3");
      expect(tail).toContain("[followup] Double-check totals");
    } finally {
      piMocks.createAgentSessionImpl = undefined;
    }

    // Fallback prompt queue when session lacks steer() / followUp().
    const queuedPrompts: string[] = [];
    let resolveInitial: (() => void) | undefined;
    let fallbackPromptCalls = 0;
    piMocks.createAgentSessionImpl = async () => ({
      session: {
        prompt: async (text: string) => {
          fallbackPromptCalls += 1;
          queuedPrompts.push(text);
          if (fallbackPromptCalls === 1) {
            await new Promise<void>((resolve) => {
              resolveInitial = resolve;
            });
          }
        },
        getLastAssistantText: () => "Queued steering drained",
        dispose: () => {},
      },
    });
    try {
      const worker = new SednaWorker({
        runner: new SednaRunner({ exec: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }) }),
      });
      const { ctx, sendSteering } = makeCtx({ taskId: "sedna-queue-steer" });
      const promise = worker.execute(
        {
          taskId: "sedna-queue-steer",
          workerKind: "sedna",
          goal: "Drain fallback steering",
          instructions: "Inspect page without native steer method.",
          cwd: os.tmpdir(),
        },
        ctx,
      );

      await vi.waitFor(() => {
        expect(fallbackPromptCalls).toBe(1);
      });
      await sendSteering("Queued steer note", "steer");
      await sendSteering("Queued followup note", "followup");
      expect(fallbackPromptCalls).toBe(1);

      resolveInitial?.();
      const receipt = await promise;
      expect(receipt.status).toBe("completed");
      expect(queuedPrompts).toHaveLength(3);
      expect(queuedPrompts[1]).toBe("Queued steer note");
      expect(queuedPrompts[2]).toBe("Queued followup note");

      // Unsubscribed after completion: late messages must not invoke session.prompt().
      await sendSteering("Too late queued note", "steer");
      expect(queuedPrompts).toHaveLength(3);
    } finally {
      piMocks.createAgentSessionImpl = undefined;
    }
  });
});

describe("Worker progress streaming", () => {
  it("PiWorker emits thinking, tool, and output progress events, flushes on exit, and preserves onOutputChunk", async () => {
    let listener: ((event: unknown) => void) | undefined;
    let unsubscribed = false;

    piMocks.stubResourceLoader = true;
    piMocks.createAgentSessionImpl = async () => ({
      session: {
        subscribe: (fn: (event: unknown) => void) => {
          listener = fn;
          return () => {
            unsubscribed = true;
          };
        },
        prompt: async () => {
          listener?.({
            type: "message_update",
            message: {},
            assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Analyzing " },
          });
          listener?.({
            type: "message_update",
            message: {},
            assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "problem" },
          });
          listener?.({
            type: "message_end",
            message: {},
          });
          listener?.({
            type: "tool_execution_start",
            toolCallId: "tc-1",
            toolName: "bash",
            args: { command: "ls" },
          });
          listener?.({
            type: "message_update",
            message: {},
            assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Done " },
          });
          // Intentionally omit trailing newline and message_end to verify finally flush.
          listener?.({
            type: "message_update",
            message: {},
            assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "streaming" },
          });
        },
        getLastAssistantText: () => "Done streaming",
        dispose: () => {},
      },
    });

    try {
      const worker = new PiWorker({
        exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
        maxSubmitResultReminders: 0,
      });
      const { ctx, progressEvents, inspect } = makeCtx({ taskId: "pi-progress-1" });
      const receipt = await worker.execute(
        {
          taskId: "pi-progress-1",
          workerKind: "pi",
          goal: "Stream progress",
          instructions: "Emit thinking, tool, and text events",
          cwd: os.tmpdir(),
        },
        ctx,
      );

      expect(receipt.status).toBe("completed");
      expect(unsubscribed).toBe(true);
      expect(progressEvents).toEqual([
        { kind: "thinking", text: "Analyzing problem" },
        { kind: "tool", text: "调用工具: bash" },
        { kind: "output", text: "Done streaming" },
      ]);
      // onOutputChunk continues capturing text deltas and tool markers identically.
      const tail = await inspect(10);
      expect(tail).toContain("[tool:bash]");
      expect(tail).toContain("Done streaming");
    } finally {
      piMocks.createAgentSessionImpl = undefined;
      piMocks.stubResourceLoader = false;
    }
  });

  it("SednaWorker emits thinking, tool, and output progress events in agentic mode including sedna_run actions", async () => {
    let listener: ((event: unknown) => void) | undefined;
    let unsubscribed = false;
    let sednaRunTool: ToolDefinition | undefined;

    piMocks.createAgentSessionImpl = async (opts: unknown) => {
      const { customTools } = opts as { customTools?: ToolDefinition[] };
      sednaRunTool = customTools?.find((t) => t.name === "sedna_run");
      return {
        session: {
          subscribe: (fn: (event: unknown) => void) => {
            listener = fn;
            return () => {
              unsubscribed = true;
            };
          },
          prompt: async () => {
            listener?.({
              type: "message_update",
              message: {},
              assistantMessageEvent: {
                type: "thinking_delta",
                contentIndex: 0,
                delta: "Planning click\n",
              },
            });
            listener?.({
              type: "tool_execution_start",
              toolCallId: "tc-sedna-1",
              toolName: "sedna_run",
              args: {},
            });
            if (sednaRunTool) {
              await sednaRunTool.execute(
                "tc-sedna-1",
                { sessionId: "pa-sedna-prog-1", script: "return 42;" },
                undefined,
                undefined,
                {} as never,
              );
            }
            listener?.({
              type: "message_update",
              message: {},
              assistantMessageEvent: {
                type: "text_delta",
                contentIndex: 0,
                delta: "Observed 42",
              },
            });
          },
          getLastAssistantText: () => "Observed 42",
          dispose: () => {},
        },
      };
    };

    try {
      const worker = new SednaWorker({
        runner: new SednaRunner({
          exec: async () => ({
            exitCode: 0,
            stdout: JSON.stringify({ value: 42, logs: [], duration_ms: 5 }),
            stderr: "",
          }),
        }),
      });
      const { ctx, progressEvents } = makeCtx({ taskId: "sedna-prog-1" });
      const receipt = await worker.execute(
        {
          taskId: "sedna-prog-1",
          workerKind: "sedna",
          goal: "Read value",
          instructions: "Open the dashboard and read the metric.",
          cwd: os.tmpdir(),
        },
        ctx,
      );

      expect(receipt.status).toBe("completed");
      expect(unsubscribed).toBe(true);
      expect(progressEvents).toEqual([
        { kind: "thinking", text: "Planning click" },
        { kind: "tool", text: "调用工具: sedna_run" },
        { kind: "tool", text: "调用工具: sedna_run (pa-sedna-prog-1)" },
        { kind: "output", text: "Observed 42" },
      ]);
    } finally {
      piMocks.createAgentSessionImpl = undefined;
    }
  });

  it("SednaWorker emits tool progress event on sedna_run in script mode", async () => {
    const worker = new SednaWorker({
      runner: new SednaRunner({
        exec: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ value: "ok", logs: [], duration_ms: 3 }),
          stderr: "",
        }),
      }),
    });
    const { ctx, progressEvents } = makeCtx({ taskId: "sedna-script-prog" });
    const receipt = await worker.execute(
      {
        taskId: "sedna-script-prog",
        workerKind: "sedna",
        goal: "Run script",
        instructions: "await orbit.open('https://example.com')",
      },
      ctx,
    );

    expect(receipt.status).toBe("completed");
    expect(progressEvents).toContainEqual({
      kind: "tool",
      text: "调用工具: sedna_run (pa-sedna-script-prog)",
    });
  });

  it("HerdrAgentWorker polls readAgent, guards overlapping reads, diffs new lines, and cleans up interval on exit", async () => {
    let readCalls = 0;
    let inFlightReads = 0;
    let maxConcurrentReads = 0;
    let finishPrompt!: (text: string) => void;
    let resolveSlowRead: ((text: string) => void) | undefined;

    const snapshots = [
      "line-1\nline-2\n",
      "line-1\nline-2\n", // duplicate -> ignored
      "line-1\nline-2\nline-3\n", // pure append -> line-3
      "line-2\nline-3\nline-4\n", // scrolled -> line-4
    ];

    const herdr = new HerdrAdapter({
      env: { HERDR_ENV: "1" },
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
        }
        if (args[0] === "pane" && args[1] === "split") {
          return { stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p5" } } }), stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "prompt") {
          const out = await new Promise<string>((resolve) => {
            finishPrompt = resolve;
          });
          return { stdout: out, stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "read") {
          readCalls += 1;
          inFlightReads += 1;
          maxConcurrentReads = Math.max(maxConcurrentReads, inFlightReads);
          try {
            const idx = readCalls - 1;
            if (idx === 0) {
              // Hold the first read longer than the poll interval to verify overlap guard.
              return {
                stdout: await new Promise<string>((resolve) => {
                  resolveSlowRead = resolve;
                }),
                stderr: "",
              };
            }
            const next = snapshots[idx] ?? snapshots[snapshots.length - 1] ?? "";
            return { stdout: next, stderr: "" };
          } finally {
            inFlightReads -= 1;
          }
        }
        return { stdout: "", stderr: "" };
      },
    });

    const worker = new HerdrAgentWorker({
      herdr,
      progressPollMs: 15,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
    });
    const { ctx, progressEvents } = makeCtx({ taskId: "herdr-poll-1", worktreePath: "/tmp/wt-hp" });

    const execPromise = worker.execute(
      {
        taskId: "herdr-poll-1",
        workerKind: "herdr",
        herdrAgent: "codex",
        goal: "Poll output",
        instructions: "Run a long command",
      },
      ctx,
    );

    await vi.waitFor(() => {
      expect(readCalls).toBe(1);
    });
    // Wait multiple poll intervals while first read is still blocked.
    await new Promise((r) => setTimeout(r, 45));
    expect(readCalls).toBe(1);

    resolveSlowRead?.(snapshots[0] ?? "");
    await vi.waitFor(() => {
      expect(progressEvents).toHaveLength(3);
    });

    expect(maxConcurrentReads).toBe(1);
    expect(progressEvents).toEqual([
      { kind: "output", text: "line-1\nline-2" },
      { kind: "output", text: "line-3" },
      { kind: "output", text: "line-4" },
    ]);

    finishPrompt("Done");
    const receipt = await execPromise;
    expect(receipt.status).toBe("completed");

    const readsAfterExit = readCalls;
    await new Promise((r) => setTimeout(r, 60));
    expect(readCalls).toBe(readsAfterExit);
  });

  it("HeadlessWorker emits output progress chunks from live process stdout", async () => {
    const worker = new HeadlessWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
    });
    const { ctx, progressEvents } = makeCtx({ taskId: "headless-prog-1" });

    const receipt = await worker.execute(
      {
        taskId: "headless-prog-1",
        workerKind: "headless",
        goal: "Stream stdout",
        cwd: os.tmpdir(),
        instructions: "stream stdout",
        metadata: {
          command: process.execPath,
          args: [
            "-e",
            "process.stdout.write('chunk-1\\n'); setTimeout(() => process.stdout.write('tail-no-newline'), 20);",
          ],
        },
      },
      ctx,
    );

    expect(receipt.status).toBe("completed");
    expect(progressEvents.every((e) => e.kind === "output")).toBe(true);
    const combined = progressEvents.map((e) => e.text).join("\n");
    expect(combined).toContain("chunk-1");
    expect(combined).toContain("tail-no-newline");
  });
});

describe("PiWorker P0-3 submit_result & P0-4 self-termination guard", () => {
  it("evaluatePiBashToolCall unconditionally blocks daemon self-termination commands", async () => {
    const dangerousCommands = [`kill ${process.pid}`, "pkill -f dist/daemon.js", "killall node"];
    const alwaysApprove = vi.fn(async () => true);

    for (const cmd of dangerousCommands) {
      const noCallback = await evaluatePiBashToolCall(cmd);
      expect(noCallback?.block).toBe(true);
      expect(noCallback?.reason).toMatch(/self-termination/i);

      const withAlwaysApprove = await evaluatePiBashToolCall(cmd, alwaysApprove);
      expect(withAlwaysApprove?.block).toBe(true);
      expect(withAlwaysApprove?.reason).toMatch(/self-termination/i);
    }

    expect(alwaysApprove).not.toHaveBeenCalled();

    expect(await evaluatePiBashToolCall("echo hello")).toBeUndefined();
    expect(await evaluatePiBashToolCall("echo hello", alwaysApprove)).toBeUndefined();
    expect(alwaysApprove).toHaveBeenCalledTimes(1);

    const denyResult = await evaluatePiBashToolCall("rm -rf /tmp/demo", async () => false);
    expect(denyResult).toEqual({
      block: true,
      reason: "Command blocked by user approval policy",
    });
  });

  it("PiWorker.execute uses submit_result for failed status instead of blindly completing", async () => {
    const worker = new PiWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      sessionRunner: async (input) => {
        expect(input.systemPromptGuidance).toContain("submit_result");
        const submitTool = input.customTools?.find((t) => t.name === "submit_result");
        expect(submitTool).toBeDefined();
        const res = await submitTool?.execute(
          "tc-submit-1",
          {
            status: "failed",
            summary: "Tests failed in login flow",
            verificationPassed: false,
            verificationEvidence: "vitest: 1 failed (login.test.ts)",
            nextActions: ["Fix null guard in login.ts"],
          },
          undefined,
          undefined,
          {} as never,
        );
        expect(res?.details).toEqual({
          accepted: true,
          status: "failed",
          verificationPassed: false,
        });
        expect(input.getSubmittedResult?.()?.status).toBe("failed");
        return {
          ok: true,
          summary: "Runner returned ok:true",
          outputText: "finished",
          verificationEvidence: "should be overridden",
        };
      },
    });

    const { ctx } = makeCtx({ taskId: "pi-submit-fail-1", worktreePath: os.tmpdir() });
    const receipt = await worker.execute(
      {
        taskId: "pi-submit-fail-1",
        workerKind: "pi",
        goal: "Fix login flow",
        instructions: "Run tests and submit result",
      },
      ctx,
    );

    expect(receipt.status).toBe("failed");
    expect(receipt.summary).toBe("Tests failed in login flow");
    expect(receipt.verification).toEqual({
      passed: false,
      evidence: "vitest: 1 failed (login.test.ts)",
    });
    expect(receipt.nextActions).toEqual(["Fix null guard in login.ts"]);
  });

  it("PiWorker.execute merges submitted artifacts before fileTrails artifacts and applies nextActions", async () => {
    const exec: ExecFn = async (_cmd, args) => {
      if (args[0] === "rev-parse") return { exitCode: 0, stdout: "true\n", stderr: "" };
      if (args[0] === "status") return { exitCode: 0, stdout: " M src/a.ts\n", stderr: "" };
      if (args[0] === "diff" && args[1] === "--stat") {
        return { exitCode: 0, stdout: " src/a.ts | 2 +-\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const worker = new PiWorker({
      exec,
      sessionRunner: async (input) => {
        const submitTool = input.customTools?.find((t) => t.name === "submit_result");
        await submitTool?.execute(
          "tc-submit-2",
          {
            status: "completed",
            summary: "Published build report",
            verificationPassed: true,
            verificationEvidence: "vitest: 10 passed",
            artifacts: [
              {
                kind: "url",
                location: "https://example.com/report",
                description: "Build verification report",
              },
            ],
            nextActions: ["Open PR"],
          },
          undefined,
          undefined,
          {} as never,
        );
        return {
          ok: true,
          summary: "fallback summary",
          outputText: "ok",
        };
      },
    });

    const { ctx } = makeCtx({ taskId: "pi-submit-ok-1", worktreePath: os.tmpdir() });
    const receipt = await worker.execute(
      {
        taskId: "pi-submit-ok-1",
        workerKind: "pi",
        goal: "Ship report",
        instructions: "Build and submit result",
      },
      ctx,
    );

    expect(receipt.status).toBe("completed");
    expect(receipt.summary).toBe("Published build report");
    expect(receipt.verification).toEqual({
      passed: true,
      evidence: "vitest: 10 passed",
    });
    expect(receipt.artifacts).toEqual([
      {
        kind: "url",
        location: "https://example.com/report",
        description: "Build verification report",
      },
      {
        kind: "file",
        location: "src/a.ts",
        description: "modify: 2 +-",
      },
    ]);
    expect(receipt.nextActions).toEqual(["Open PR"]);
  });

  it("PiWorker.execute falls back to runOutput when submit_result is not called", async () => {
    const worker = new PiWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      sessionRunner: async (input) => {
        expect(input.getSubmittedResult?.()).toBeUndefined();
        return {
          ok: true,
          summary: "Legacy runner completed",
          outputText: "done",
          verificationEvidence: "legacy evidence",
          nextActions: ["Follow up"],
        };
      },
    });

    const { ctx } = makeCtx({ taskId: "pi-submit-fallback-1", worktreePath: os.tmpdir() });
    const receipt = await worker.execute(
      {
        taskId: "pi-submit-fallback-1",
        workerKind: "pi",
        goal: "Legacy task",
        instructions: "Complete without calling submit_result",
      },
      ctx,
    );

    expect(receipt.status).toBe("completed");
    expect(receipt.summary).toBe("Legacy runner completed");
    expect(receipt.verification).toEqual({ passed: true, evidence: "legacy evidence" });
    expect(receipt.nextActions).toEqual(["Follow up"]);
  });

  it("PiWorker.execute ignores submittedResult when ctx.signal is aborted", async () => {
    const controller = new AbortController();
    const worker = new PiWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      sessionRunner: async (input) => {
        const submitTool = input.customTools?.find((t) => t.name === "submit_result");
        await submitTool?.execute(
          "tc-submit-abort",
          {
            status: "completed",
            summary: "Claimed completed before abort",
            verificationPassed: true,
            verificationEvidence: "ok",
          },
          undefined,
          undefined,
          {} as never,
        );
        controller.abort(new Error("cancelled by user"));
        return {
          ok: false,
          summary: "Pi session aborted: cancelled by user",
          outputText: "",
          stderr: "cancelled by user",
          verificationEvidence: "cancelled by user",
        };
      },
    });

    const { ctx } = makeCtx({
      taskId: "pi-submit-abort-1",
      worktreePath: os.tmpdir(),
      signal: controller.signal,
    });
    const receipt = await worker.execute(
      {
        taskId: "pi-submit-abort-1",
        workerKind: "pi",
        goal: "Aborted task",
        instructions: "Abort mid-run",
      },
      ctx,
    );

    expect(receipt.status).toBe("failed");
    expect(receipt.summary).toContain("aborted");
    expect(receipt.verification.passed).toBe(false);
  });

  it("defaultPiSessionRunner enforces softRequestBudget via steer and sends submit_result reminder", async () => {
    let listener: ((event: unknown) => void) | undefined;
    const prompts: string[] = [];
    const steers: string[] = [];

    piMocks.stubResourceLoader = true;
    piMocks.createAgentSessionImpl = async () => ({
      session: {
        subscribe: (fn: (event: unknown) => void) => {
          listener = fn;
          return () => {};
        },
        steer: async (text: string) => {
          steers.push(text);
        },
        prompt: async (text: string) => {
          prompts.push(text);
          if (prompts.length === 1) {
            listener?.({ type: "turn_start" });
            listener?.({ type: "turn_start" });
            listener?.({ type: "turn_start" });
          }
        },
        getLastAssistantText: () => "Done after reminder",
        dispose: () => {},
      },
    });

    try {
      const worker = new PiWorker({
        exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
        softRequestBudget: 2,
        maxSubmitResultReminders: 1,
      });
      const { ctx } = makeCtx({ taskId: "pi-budget-1", worktreePath: os.tmpdir() });
      const receipt = await worker.execute(
        {
          taskId: "pi-budget-1",
          workerKind: "pi",
          goal: "Budget test",
          instructions: "Run multiple turns",
        },
        ctx,
      );

      expect(receipt.status).toBe("completed");
      expect(steers).toHaveLength(1);
      expect(steers[0]).toContain("Soft request budget reached (2/2 turns)");
      expect(steers[0]).toContain("submit_result");
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("submit_result");
    } finally {
      piMocks.createAgentSessionImpl = undefined;
      piMocks.stubResourceLoader = false;
    }
  });

  it("PiWorker forwards sessionDir to sessionRunner and preserves ledgerSessionId in receipt", async () => {
    const tmpSessionDir = path.join(os.tmpdir(), `pa-pi-sess-${Date.now()}`);
    let capturedSessionDir: string | undefined;
    const worker = new PiWorker({
      sessionDir: tmpSessionDir,
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      sessionRunner: async (input) => {
        capturedSessionDir = input.sessionDir;
        return {
          ok: true,
          summary: "Persisted session ok",
          outputText: "ok",
          ledgerSessionId: "sess-persisted-42",
        };
      },
    });

    const { ctx } = makeCtx({ taskId: "pi-session-dir-1", worktreePath: os.tmpdir() });
    const receipt = await worker.execute(
      {
        taskId: "pi-session-dir-1",
        workerKind: "pi",
        goal: "Persist session",
        instructions: "Run with sessionDir",
      },
      ctx,
    );

    expect(capturedSessionDir).toBe(tmpSessionDir);
    expect(receipt.ledgerSessionId).toBe("sess-persisted-42");
  });

  it("defaultPiSessionRunner creates sessionDir with SessionManager.create and extracts ledgerSessionId", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pa-pi-runner-sess-"));
    const sessionDir = path.join(tmpRoot, "nested", "sessions");
    const createSpy = vi.spyOn(SessionManager, "create");
    const inMemorySpy = vi.spyOn(SessionManager, "inMemory");
    piMocks.stubResourceLoader = true;

    try {
      piMocks.createAgentSessionImpl = async () => ({
        session: {
          sessionId: "sid-from-session",
          sessionFile: path.join(sessionDir, "file-fallback.jsonl"),
          subscribe: () => () => {},
          prompt: async () => {},
          getLastAssistantText: () => "Done",
          dispose: () => {},
        },
      });

      const workerWithDir = new PiWorker({
        sessionDir,
        exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
        maxSubmitResultReminders: 0,
      });
      const { ctx: ctx1 } = makeCtx({ taskId: "pi-sess-create-1", worktreePath: tmpRoot });
      const receipt1 = await workerWithDir.execute(
        {
          taskId: "pi-sess-create-1",
          workerKind: "pi",
          goal: "Persist",
          instructions: "Check session manager",
        },
        ctx1,
      );

      expect(fs.existsSync(sessionDir)).toBe(true);
      expect(createSpy).toHaveBeenCalledWith(tmpRoot, sessionDir);
      expect(inMemorySpy).not.toHaveBeenCalled();
      expect(receipt1.ledgerSessionId).toBe("sid-from-session");

      createSpy.mockClear();
      inMemorySpy.mockClear();
      piMocks.createAgentSessionImpl = async () => ({
        session: {
          sessionId: "",
          sessionFile: path.join(tmpRoot, "from-filename-99.jsonl"),
          subscribe: () => () => {},
          prompt: async () => {},
          getLastAssistantText: () => "Done",
          dispose: () => {},
        },
      });

      const workerInMem = new PiWorker({
        exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
        maxSubmitResultReminders: 0,
      });
      const { ctx: ctx2 } = makeCtx({ taskId: "pi-sess-inmem-1", worktreePath: tmpRoot });
      const receipt2 = await workerInMem.execute(
        {
          taskId: "pi-sess-inmem-1",
          workerKind: "pi",
          goal: "Ephemeral",
          instructions: "No sessionDir",
        },
        ctx2,
      );

      expect(inMemorySpy).toHaveBeenCalledTimes(1);
      expect(createSpy).not.toHaveBeenCalled();
      expect(receipt2.ledgerSessionId).toBe("from-filename-99");
    } finally {
      createSpy.mockRestore();
      inMemorySpy.mockRestore();
      piMocks.createAgentSessionImpl = undefined;
      piMocks.stubResourceLoader = false;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("CuaWorker", () => {
  it("loads bounded cua-driver guidance from skillDir and falls back cleanly when missing", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cua-skill-"));
    try {
      const missingDir = path.join(tmpDir, "does-not-exist");
      expect(loadCuaDriverGuidance(missingDir)).toBe(DEFAULT_CUA_GUIDANCE);
      expect(DEFAULT_CUA_GUIDANCE).toContain("snapshot");

      const skillMd = `---\nname: cua-driver\n---\n# Core\n${"S".repeat(5000)}`;
      const macosMd = `# macOS\n${"M".repeat(4000)}`;
      fs.writeFileSync(path.join(tmpDir, "SKILL.md"), skillMd, "utf8");
      fs.writeFileSync(path.join(tmpDir, "MACOS.md"), macosMd, "utf8");

      const loaded = loadCuaDriverGuidance(tmpDir);
      expect(loaded.length).toBeLessThanOrEqual(6000);
      expect(loaded).toContain("## SKILL.md");
      expect(loaded).toContain("## MACOS.md");
      expect(loaded).not.toContain("name: cua-driver");
      expect(loaded).toContain("submit_result");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("evaluateCuaBashToolCall blocks self-termination unconditionally, gates high-risk actions, and allows cua-driver snapshot", async () => {
    const selfTermNoCallback = await evaluateCuaBashToolCall("kill -9 $PPID");
    expect(selfTermNoCallback?.block).toBe(true);

    const alwaysApprove = vi.fn(async () => true);
    const selfTermWithApprove = await evaluateCuaBashToolCall("pkill -f daemon.js", alwaysApprove);
    expect(selfTermWithApprove?.block).toBe(true);
    expect(alwaysApprove).not.toHaveBeenCalled();

    const seenActions: Array<{ kind: string; summary: string; detail: string }> = [];
    const deny = async (action: { kind: string; summary: string; detail: string }) => {
      seenActions.push(action);
      return false;
    };

    const msgBlock = await evaluateCuaBashToolCall("echo 发微信 给张三", deny);
    expect(msgBlock?.block).toBe(true);
    expect(seenActions[0]?.kind).toBe("external_send");

    const payBlock = await evaluateCuaBashToolCall("cua-driver click checkout button", deny);
    expect(payBlock?.block).toBe(true);
    expect(seenActions[1]?.kind).toBe("external_send");

    const delBlock = await evaluateCuaBashToolCall("rm -rf ~/Documents/important", deny);
    expect(delBlock?.block).toBe(true);
    expect(seenActions[2]?.kind).toBe("bash");

    const msgApproved = await evaluateCuaBashToolCall(
      "send email to bob@example.com",
      alwaysApprove,
    );
    expect(msgApproved).toBeUndefined();
    expect(alwaysApprove).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "external_send",
        detail: "send email to bob@example.com",
      }),
    );

    const snapshotAllowed = await evaluateCuaBashToolCall("cua-driver snapshot --app Finder");
    expect(snapshotAllowed).toBeUndefined();
  });

  it("CuaWorker.execute uses workerKind=cua, forwards guidance/sessionDir/evaluator, requires no worktree, and respects submit_result", async () => {
    const tmpSkillDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cua-exec-"));
    const sessionDir = path.join(tmpSkillDir, "sessions");
    fs.writeFileSync(
      path.join(tmpSkillDir, "SKILL.md"),
      "Always call cua-driver snapshot before clicking.",
      "utf8",
    );

    try {
      let capturedInput: PiSessionRunInput | undefined;
      const worker = new CuaWorker({
        skillDir: tmpSkillDir,
        sessionDir,
        sessionRunner: async (input) => {
          capturedInput = input;
          const submitTool = input.customTools?.find((t) => t.name === "submit_result");
          await submitTool?.execute(
            "tc-cua-1",
            {
              status: "completed",
              summary: "Captured Finder snapshot",
              verificationPassed: true,
              verificationEvidence: "cua-driver snapshot returned window tree",
            },
            undefined,
            undefined,
            {} as never,
          );
          return {
            ok: true,
            summary: "fallback",
            outputText: "ok",
            ledgerSessionId: "cua-sess-7",
          };
        },
      });

      expect(worker.workerKind).toBe("cua");
      const { ctx } = makeCtx({ taskId: "cua-task-1" });
      const receipt = await worker.execute(
        {
          taskId: "cua-task-1",
          workerKind: "cua",
          goal: "Inspect Finder window",
          instructions: "Run cua-driver snapshot on Finder",
        },
        ctx,
      );

      expect(capturedInput?.systemPromptGuidance).toContain("cua-driver snapshot");
      expect(capturedInput?.sessionDir).toBe(sessionDir);
      expect(capturedInput?.bashToolEvaluator).toBe(evaluateCuaBashToolCall);
      expect(receipt.workerKind).toBe("cua");
      expect(receipt.status).toBe("completed");
      expect(receipt.summary).toBe("Captured Finder snapshot");
      expect(receipt.fileTrails).toEqual([]);
      expect(receipt.ledgerSessionId).toBe("cua-sess-7");
    } finally {
      fs.rmSync(tmpSkillDir, { recursive: true, force: true });
    }
  });

  it("CuaWorker.execute blocks high-risk goal/instructions when approval is denied", async () => {
    const sessionRunner = vi.fn();
    const worker = new CuaWorker({ sessionRunner });
    const { ctx, blocks, triggerResume } = makeCtx({ taskId: "cua-deny-1" });

    const execPromise = worker.execute(
      {
        taskId: "cua-deny-1",
        workerKind: "cua",
        goal: "帮我发微信给老板请假",
        instructions: "打开微信发送消息",
      },
      ctx,
    );

    await vi.waitFor(() => {
      expect(blocks.length).toBeGreaterThan(0);
    });
    expect(blocks[0]?.blockKind).toBe("approval_required");
    triggerResume({ approved: false });

    const receipt = await execPromise;
    expect(receipt.workerKind).toBe("cua");
    expect(receipt.status).toBe("failed");
    expect(sessionRunner).not.toHaveBeenCalled();
  });
});

describe("DreamingWorker obelisk sync", () => {
  it("calls obelisk.rebuildIndex (best-effort) and passes listSessionsAfter into memory.dream.run", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-dream-obelisk-"));
    const memory = new MemoryStore({
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir: path.join(tmpDir, "l0"),
    });
    try {
      const rebuildSpy = vi
        .spyOn(memory.obelisk, "rebuildIndex")
        .mockRejectedValue(new Error("obelisk unavailable"));
      const watermarkSpy = vi
        .spyOn(memory.dream, "getObeliskWatermark")
        .mockReturnValue("2026-12-18T00:00:00.000Z");
      const mockExternalSessions = [
        {
          id: "obelisk-ext-1",
          channel: "obelisk",
          summary: "External obelisk session",
          transcriptJsonl: '{"role":"user","text":"hello"}',
          createdAt: "2026-12-19T08:00:00.000Z",
        },
      ];
      const listSpy = vi
        .spyOn(memory.obelisk, "listSessionsAfter")
        .mockResolvedValue(mockExternalSessions);
      const runSpy = vi.spyOn(memory.dream, "run").mockResolvedValue({
        id: "dream-run-obelisk-1",
        runDate: "2026-12-19",
        triggerMode: "manual",
        status: "completed",
        startedAt: "2026-12-19T09:00:00.000Z",
        finishedAt: "2026-12-19T09:00:05.000Z",
        zoneBBytes: 120,
        diffSummary: "synced 1 obelisk session",
      });

      const worker = new DreamingWorker({
        memory,
        generator: async () => ({
          upsertSlots: [],
          deleteSlots: [],
          upsertTopics: [],
          archiveTopics: [],
          pruneNarrativeIds: [],
          l0Proposals: [],
        }),
      });
      const { ctx } = makeCtx({ taskId: "dream-obelisk-task-1" });
      const receipt = await worker.execute(
        {
          taskId: "dream-obelisk-task-1",
          workerKind: "dreaming",
          goal: "Nightly dream",
          instructions: "Consolidate memory including obelisk sessions",
        },
        ctx,
      );

      expect(rebuildSpy).toHaveBeenCalledTimes(1);
      expect(watermarkSpy).toHaveBeenCalledTimes(1);
      expect(listSpy).toHaveBeenCalledWith("2026-12-18T00:00:00.000Z");
      expect(runSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          externalSessions: mockExternalSessions,
        }),
      );
      expect(receipt.status).toBe("completed");
    } finally {
      memory.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("git fileTrails and worktree receipt summary", () => {
  async function runGit(cwd: string, args: string[]): Promise<string> {
    const res = await defaultExec("git", args, { cwd });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed (${res.exitCode}): ${res.stderr}`);
    }
    return res.stdout.trim();
  }

  async function initTempRepo(): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-wt-trails-"));
    await runGit(dir, ["init", "-b", "main"]);
    await runGit(dir, ["config", "user.name", "PA Test"]);
    await runGit(dir, ["config", "user.email", "pa-test@example.com"]);
    fs.writeFileSync(path.join(dir, "initial.ts"), "export const init = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "modify.ts"), "export const mod = 1;\n", "utf8");
    fs.writeFileSync(path.join(dir, "remove.ts"), "export const rem = 1;\n", "utf8");
    await runGit(dir, ["add", "."]);
    await runGit(dir, ["commit", "-m", "initial"]);
    await runGit(dir, ["checkout", "-b", "pa/task-wt"]);
    return dir;
  }

  it("collectGitFileTrails merges committed baseRef..HEAD and porcelain changes with deduplication", async () => {
    const repoDir = await initTempRepo();
    try {
      fs.writeFileSync(path.join(repoDir, "committed-new.ts"), "export const added = 1;\n", "utf8");
      fs.writeFileSync(path.join(repoDir, "modify.ts"), "export const mod = 2;\n", "utf8");
      fs.rmSync(path.join(repoDir, "remove.ts"));
      await runGit(repoDir, ["add", "-A"]);
      await runGit(repoDir, ["commit", "-m", "worker commit"]);

      const committedOnly = await collectGitFileTrails(repoDir, defaultExec, "main");
      expect(committedOnly).toEqual([
        expect.objectContaining({ path: "committed-new.ts", changeType: "create" }),
        expect.objectContaining({ path: "modify.ts", changeType: "modify" }),
        expect.objectContaining({ path: "remove.ts", changeType: "delete" }),
      ]);

      const cleanSummary = await collectGitWorktreeSummary(repoDir, defaultExec, {
        branch: "pa/task-wt",
        baseRef: "main",
      });
      expect(cleanSummary).toMatchObject({
        path: repoDir,
        branch: "pa/task-wt",
        baseRef: "main",
        dirty: false,
        aheadCount: 1,
      });
      expect(cleanSummary?.headSha).toMatch(/^[0-9a-f]{40}$/);

      // Mix uncommitted changes overlapping with committed-new.ts
      fs.writeFileSync(path.join(repoDir, "committed-new.ts"), "export const added = 2;\n", "utf8");
      fs.writeFileSync(path.join(repoDir, "initial.ts"), "export const init = 2;\n", "utf8");
      fs.writeFileSync(path.join(repoDir, "untracked.ts"), "export const extra = 1;\n", "utf8");

      const mixed = await collectGitFileTrails(repoDir, defaultExec, "main");
      const paths = mixed.map((t) => t.path);
      expect(new Set(paths).size).toBe(paths.length);
      expect(mixed.find((t) => t.path === "committed-new.ts")).toMatchObject({
        path: "committed-new.ts",
        changeType: "modify",
      });
      expect(mixed.find((t) => t.path === "modify.ts")).toMatchObject({
        path: "modify.ts",
        changeType: "modify",
      });
      expect(mixed.find((t) => t.path === "remove.ts")).toMatchObject({
        path: "remove.ts",
        changeType: "delete",
      });
      expect(mixed.find((t) => t.path === "initial.ts")).toMatchObject({
        path: "initial.ts",
        changeType: "modify",
      });
      expect(mixed.find((t) => t.path === "untracked.ts")).toMatchObject({
        path: "untracked.ts",
        changeType: "create",
        diffSummary: "untracked file",
      });

      const dirtySummary = await collectGitWorktreeSummary(repoDir, defaultExec, {
        baseRef: "main",
      });
      expect(dirtySummary).toMatchObject({
        path: repoDir,
        branch: "pa/task-wt",
        baseRef: "main",
        dirty: true,
        aheadCount: 1,
      });

      // Invalid baseRef falls back gracefully to porcelain status
      const fallbackTrails = await collectGitFileTrails(
        repoDir,
        defaultExec,
        "refs/heads/does-not-exist",
      );
      expect(fallbackTrails.map((t) => t.path).sort()).toEqual([
        "committed-new.ts",
        "initial.ts",
        "untracked.ts",
      ]);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("PiWorker populates committed fileTrails and worktree summary", async () => {
    const repoDir = await initTempRepo();
    try {
      const worker = new PiWorker({
        sessionRunner: async () => {
          fs.writeFileSync(path.join(repoDir, "pi-committed.ts"), "export const pi = 1;\n", "utf8");
          await runGit(repoDir, ["add", "pi-committed.ts"]);
          await runGit(repoDir, ["commit", "-m", "pi work"]);
          return {
            ok: true,
            summary: "Committed pi work",
            outputText: "Done",
            verificationEvidence: "git commit ok",
          };
        },
      });
      const { ctx } = makeCtx({
        taskId: "pi-wt-summary-1",
        worktreePath: repoDir,
        worktreeBranch: "pa/task-wt",
        worktreeBaseRef: "main",
      });
      const receipt = await worker.execute(
        {
          taskId: "pi-wt-summary-1",
          workerKind: "pi",
          goal: "Commit feature",
          instructions: "Write and commit pi-committed.ts",
        },
        ctx,
      );

      expect(receipt.fileTrails).toEqual([
        expect.objectContaining({ path: "pi-committed.ts", changeType: "create" }),
      ]);
      expect(receipt.worktree).toMatchObject({
        path: repoDir,
        branch: "pa/task-wt",
        baseRef: "main",
        dirty: false,
        aheadCount: 1,
      });
      expect(receipt.worktree?.headSha).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("HerdrAgentWorker sets git_branch artifact location to real branch name and fills worktree summary", async () => {
    const repoDir = await initTempRepo();
    try {
      const makeHerdr = (fileToWrite?: { name: string; content: string; commitMsg: string }) =>
        new HerdrAdapter({
          env: {},
          exec: async (_file, args) => {
            if (args[0] === "status") {
              return { stdout: JSON.stringify({ server: { running: true } }), stderr: "" };
            }
            if (args[0] === "workspace" && args[1] === "create") {
              return {
                stdout: JSON.stringify({ result: { root_pane: { pane_id: "w9:p1" } } }),
                stderr: "",
              };
            }
            if (args[0] === "agent" && args[1] === "prompt") {
              if (fileToWrite) {
                fs.writeFileSync(path.join(repoDir, fileToWrite.name), fileToWrite.content, "utf8");
                await runGit(repoDir, ["add", fileToWrite.name]);
                await runGit(repoDir, ["commit", "-m", fileToWrite.commitMsg]);
              }
              return { stdout: "done", stderr: "" };
            }
            return { stdout: "", stderr: "" };
          },
        });

      const worker = new HerdrAgentWorker({
        herdr: makeHerdr({
          name: "herdr-out.ts",
          content: "export const h = 1;\n",
          commitMsg: "herdr commit",
        }),
        progressPollMs: 0,
      });
      const explicitCtx = makeCtx({
        taskId: "herdr-wt-explicit",
        worktreePath: repoDir,
        worktreeBranch: "pa/explicit-branch",
        worktreeBaseRef: "main",
      }).ctx;
      const explicitReceipt = await worker.execute(
        {
          taskId: "herdr-wt-explicit",
          workerKind: "herdr",
          herdrAgent: "codex",
          goal: "Commit herdr change",
          instructions: "Add herdr-out.ts",
        },
        explicitCtx,
      );

      expect(explicitReceipt.artifacts).toContainEqual(
        expect.objectContaining({
          kind: "git_branch",
          location: "pa/explicit-branch",
        }),
      );
      expect(explicitReceipt.fileTrails).toEqual([
        expect.objectContaining({ path: "herdr-out.ts", changeType: "create" }),
      ]);
      expect(explicitReceipt.worktree).toMatchObject({
        path: repoDir,
        branch: "pa/explicit-branch",
        baseRef: "main",
        dirty: false,
        aheadCount: 1,
      });

      // Without ctx.worktreeBranch, falls back to git rev-parse --abbrev-ref HEAD
      const fallbackCtx = makeCtx({
        taskId: "herdr-wt-fallback",
        worktreePath: repoDir,
        worktreeBaseRef: "main",
      }).ctx;
      const fallbackReceipt = await new HerdrAgentWorker({
        herdr: makeHerdr({
          name: "herdr-out.ts",
          content: "export const h = 2;\n",
          commitMsg: "herdr fallback commit",
        }),
        progressPollMs: 0,
      }).execute(
        {
          taskId: "herdr-wt-fallback",
          workerKind: "herdr",
          herdrAgent: "codex",
          goal: "Commit herdr change",
          instructions: "Update herdr-out.ts",
        },
        fallbackCtx,
      );
      const branchArtifact = fallbackReceipt.artifacts.find((a) => a.kind === "git_branch");
      expect(branchArtifact?.location).toBe("pa/task-wt");
      expect(branchArtifact?.location).not.toBe(repoDir);
      expect(fallbackReceipt.worktree).toMatchObject({
        branch: "pa/task-wt",
        aheadCount: 2,
      });

      // Detached HEAD emits no bogus git_branch artifact pointing to worktreePath
      const headSha = await runGit(repoDir, ["rev-parse", "HEAD"]);
      await runGit(repoDir, ["checkout", headSha]);
      const detachedCtx = makeCtx({
        taskId: "herdr-wt-detached",
        worktreePath: repoDir,
        worktreeBaseRef: "main",
      }).ctx;
      const detachedReceipt = await new HerdrAgentWorker({
        herdr: makeHerdr(),
        progressPollMs: 0,
      }).execute(
        {
          taskId: "herdr-wt-detached",
          workerKind: "herdr",
          herdrAgent: "codex",
          goal: "Detached check",
          instructions: "Do nothing",
        },
        detachedCtx,
      );
      expect(detachedReceipt.artifacts.find((a) => a.kind === "git_branch")).toBeUndefined();
      expect(detachedReceipt.worktree?.branch).toBeUndefined();
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe("createSessionTelemetryCollector", () => {
  it("accumulates message_end usage, counts tool_execution_start, reads context usage, ignores invalid values, and disposes idempotently", () => {
    let listener: ((event: unknown) => void) | undefined;
    let unsubscribeCalls = 0;

    const session = {
      model: { id: "claude-sonnet-4" },
      thinkingLevel: "medium",
      getContextUsage: () => ({ tokens: 1200, contextWindow: 200_000 }),
      subscribe: (fn: (event: unknown) => void) => {
        listener = fn;
        return () => {
          unsubscribeCalls += 1;
        };
      },
    };

    const collector = createSessionTelemetryCollector(session);
    listener?.({
      type: "message_end",
      message: {
        usage: { input: 100, output: 40, cacheRead: 25, cost: { total: 0.01 } },
      },
    });
    listener?.({
      type: "message_end",
      message: {
        usage: { input: 250, output: 60, cacheRead: 15, cost: { total: 0.025 } },
      },
    });
    // Invalid values must be ignored
    listener?.({
      type: "message_end",
      message: {
        usage: {
          input: -5,
          output: Number.NaN,
          cacheRead: 12.5,
          cost: { total: Number.POSITIVE_INFINITY },
        },
      },
    });
    listener?.({
      type: "message_end",
      message: {
        usage: {
          input: "100",
          output: null,
          cacheRead: undefined,
          cost: { total: -0.1 },
        },
      },
    });
    listener?.({ type: "tool_execution_start", toolName: "bash" });
    listener?.({ type: "tool_execution_start", toolName: "read" });

    const startedAt = Date.now() - 120;
    const summary = TelemetrySummarySchema.parse(collector.finish(startedAt));

    expect(summary.durationMs).toBeGreaterThanOrEqual(100);
    expect(summary.model).toBe("claude-sonnet-4");
    expect(summary.thinkingLevel).toBe("medium");
    expect(summary.inputTokens).toBe(350);
    expect(summary.outputTokens).toBe(100);
    expect(summary.cacheReadTokens).toBe(40);
    expect(summary.contextTokens).toBe(1200);
    expect(summary.contextWindow).toBe(200_000);
    expect(summary.toolCalls).toBe(2);
    expect(summary.costUsd).toBeCloseTo(0.035, 8);
    expect(unsubscribeCalls).toBe(1);

    // Events after dispose/finish and repeated dispose calls are ignored
    listener?.({ type: "tool_execution_start", toolName: "edit" });
    collector.dispose();
    collector.dispose();
    const secondSummary = collector.finish(Date.now() + 5_000);
    expect(unsubscribeCalls).toBe(1);
    expect(secondSummary.toolCalls).toBe(2);
    expect(secondSummary.durationMs).toBe(0);
  });

  it("drops invalid context usage and works without subscribe", () => {
    const minimal = createSessionTelemetryCollector({
      model: { id: "   " },
      thinkingLevel: "",
      getContextUsage: () => ({ tokens: -10, contextWindow: 0 }),
    });
    const summary = TelemetrySummarySchema.parse(minimal.finish(Date.now() - 10));
    expect(summary).toEqual({ durationMs: expect.any(Number) });
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
    expect(summary.model).toBeUndefined();
    expect(summary.thinkingLevel).toBeUndefined();
    expect(summary.contextTokens).toBeUndefined();
    expect(summary.contextWindow).toBeUndefined();
    expect(summary.toolCalls).toBeUndefined();
    minimal.dispose();
  });
});

describe("P2 telemetry and screenshot artifact propagation", () => {
  it("defaultPiSessionRunner collects and disposes telemetry; PiWorker passes telemetry and screenshot artifacts on both paths", async () => {
    const listeners: Array<(event: unknown) => void> = [];
    let unsubCount = 0;
    let sessionDisposeCount = 0;

    piMocks.stubResourceLoader = true;
    piMocks.createAgentSessionImpl = async () => ({
      session: {
        sessionId: "sess-telemetry-pi",
        model: { id: "deepseek-flash" },
        thinkingLevel: "high",
        getContextUsage: () => ({ tokens: 800, contextWindow: 128_000 }),
        subscribe: (fn: (event: unknown) => void) => {
          listeners.push(fn);
          return () => {
            unsubCount += 1;
          };
        },
        prompt: async () => {
          for (const fn of listeners) {
            fn({
              type: "message_end",
              message: { usage: { input: 200, output: 50, cacheRead: 10, cost: { total: 0.005 } } },
            });
            fn({ type: "tool_execution_start", toolName: "bash" });
          }
        },
        getLastAssistantText: () => "done",
        dispose: () => {
          sessionDisposeCount += 1;
        },
      },
    });

    try {
      const out = await defaultPiSessionRunner({
        taskId: "pi-runner-tel",
        cwd: os.tmpdir(),
        prompt: "hi",
        systemPromptGuidance: "guide",
      });
      expect(out.ok).toBe(true);
      expect(out.telemetry).toMatchObject({
        model: "deepseek-flash",
        thinkingLevel: "high",
        inputTokens: 200,
        outputTokens: 50,
        cacheReadTokens: 10,
        contextTokens: 800,
        contextWindow: 128_000,
        toolCalls: 1,
      });
      expect(out.telemetry?.costUsd).toBeCloseTo(0.005, 8);
      expect(unsubCount).toBe(2); // progress subscription + telemetry collector
      expect(sessionDisposeCount).toBe(1);
    } finally {
      piMocks.createAgentSessionImpl = undefined;
      piMocks.stubResourceLoader = false;
    }

    const sampleTelemetry = {
      durationMs: 42,
      model: "deepseek-flash",
      inputTokens: 120,
      outputTokens: 30,
      toolCalls: 1,
    };
    const noGitExec: ExecFn = async () => ({ exitCode: 0, stdout: "false\n", stderr: "" });

    // submit_result path accepts screenshot artifact and forwards telemetry
    const submitWorker = new PiWorker({
      exec: noGitExec,
      sessionRunner: async (input) => {
        const submitTool = input.customTools?.find((t) => t.name === "submit_result");
        if (!submitTool) throw new Error("Missing submit_result tool");
        await submitTool.execute(
          "call-submit",
          {
            status: "completed",
            summary: "Captured screenshot",
            verificationPassed: true,
            verificationEvidence: "screenshot saved",
            artifacts: [
              {
                kind: "screenshot",
                location: "/tmp/pi-shot.png",
                description: "UI check screenshot",
              },
            ],
          },
          undefined,
          undefined,
          {} as never,
        );
        return {
          ok: true,
          summary: "Captured screenshot",
          outputText: "ok",
          telemetry: sampleTelemetry,
        };
      },
    });
    const submitReceipt = await submitWorker.execute(
      { taskId: "pi-submit-tel", workerKind: "pi", goal: "Check UI", instructions: "Take shot" },
      makeCtx({ taskId: "pi-submit-tel" }).ctx,
    );
    expect(submitReceipt.telemetry).toEqual(sampleTelemetry);
    expect(submitReceipt.artifacts).toContainEqual({
      kind: "screenshot",
      location: "/tmp/pi-shot.png",
      description: "UI check screenshot",
    });

    // fallback path forwards telemetry and screenshot artifact
    const fallbackWorker = new PiWorker({
      exec: noGitExec,
      sessionRunner: async () => ({
        ok: true,
        summary: "Fallback ok",
        outputText: "ok",
        artifacts: [
          {
            kind: "screenshot",
            location: "/tmp/pi-fallback.png",
            description: "Fallback screenshot",
          },
        ],
        telemetry: sampleTelemetry,
      }),
    });
    const fallbackReceipt = await fallbackWorker.execute(
      { taskId: "pi-fallback-tel", workerKind: "pi", goal: "Check UI", instructions: "Take shot" },
      makeCtx({ taskId: "pi-fallback-tel" }).ctx,
    );
    expect(fallbackReceipt.telemetry).toEqual(sampleTelemetry);
    expect(fallbackReceipt.artifacts).toContainEqual({
      kind: "screenshot",
      location: "/tmp/pi-fallback.png",
      description: "Fallback screenshot",
    });
  });

  it("CuaWorker documents screenshot artifacts in guidance and passes telemetry through on both paths", async () => {
    expect(DEFAULT_CUA_GUIDANCE).toContain('kind: "screenshot"');
    expect(DEFAULT_CUA_GUIDANCE).toContain("submit_result.artifacts");

    const skillDir = fs.mkdtempSync(path.join(os.tmpdir(), "cua-skill-guidance-"));
    try {
      fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# cua-driver\nUse snapshot first.\n");
      const loaded = loadCuaDriverGuidance(skillDir);
      expect(loaded).toContain('kind: "screenshot"');
      expect(loaded).toContain("submit_result.artifacts");
    } finally {
      fs.rmSync(skillDir, { recursive: true, force: true });
    }

    const telemetry = {
      durationMs: 88,
      model: "claude-sonnet-4",
      thinkingLevel: "low",
      inputTokens: 300,
      outputTokens: 70,
      toolCalls: 3,
    };

    const submitWorker = new CuaWorker({
      sessionRunner: async (input) => {
        const submitTool = input.customTools?.find((t) => t.name === "submit_result");
        if (!submitTool) throw new Error("Missing submit_result tool");
        await submitTool.execute(
          "call-cua-submit",
          {
            status: "completed",
            summary: "Verified window",
            verificationPassed: true,
            verificationEvidence: "screenshot attached",
            artifacts: [
              {
                kind: "screenshot",
                location: "/tmp/cua-window.png",
                description: "Desktop window screenshot",
              },
            ],
          },
          undefined,
          undefined,
          {} as never,
        );
        return { ok: true, summary: "Verified window", outputText: "ok", telemetry };
      },
    });
    const submitReceipt = await submitWorker.execute(
      { taskId: "cua-tel-1", workerKind: "cua", goal: "Check app", instructions: "Inspect UI" },
      makeCtx({ taskId: "cua-tel-1" }).ctx,
    );
    expect(submitReceipt.telemetry).toEqual(telemetry);
    expect(submitReceipt.artifacts).toContainEqual({
      kind: "screenshot",
      location: "/tmp/cua-window.png",
      description: "Desktop window screenshot",
    });

    const fallbackWorker = new CuaWorker({
      sessionRunner: async () => ({ ok: true, summary: "Done", outputText: "ok", telemetry }),
    });
    const fallbackReceipt = await fallbackWorker.execute(
      { taskId: "cua-tel-2", workerKind: "cua", goal: "Check app", instructions: "Inspect UI" },
      makeCtx({ taskId: "cua-tel-2" }).ctx,
    );
    expect(fallbackReceipt.telemetry).toEqual(telemetry);
  });

  it("defaultSednaAgentRunner collects telemetry when subscribe exists; SednaWorker passes telemetry and deduplicated existing screenshots (max 4)", async () => {
    const listeners: Array<(event: unknown) => void> = [];
    let unsubCount = 0;

    piMocks.createAgentSessionImpl = async () => ({
      session: {
        model: { id: "deepseek-flash" },
        thinkingLevel: "off",
        getContextUsage: () => ({ tokens: 500, contextWindow: 1_000_000 }),
        subscribe: (fn: (event: unknown) => void) => {
          listeners.push(fn);
          return () => {
            unsubCount += 1;
          };
        },
        prompt: async () => {
          for (const fn of listeners) {
            fn({
              type: "message_end",
              message: { usage: { input: 90, output: 20, cost: { total: 0.001 } } },
            });
            fn({ type: "tool_execution_start", toolName: "sedna_run" });
          }
        },
        getLastAssistantText: () => "observed page",
        dispose: () => {},
      },
    });

    try {
      const agentOut = await defaultSednaAgentRunner({
        taskId: "sedna-runner-tel",
        sessionId: "pa-sedna-tel",
        goal: "Check page",
        instructions: "Open page",
        skillGuide: "guide",
        tools: [],
      });
      expect(agentOut.ok).toBe(true);
      expect(agentOut.telemetry).toMatchObject({
        model: "deepseek-flash",
        thinkingLevel: "off",
        inputTokens: 90,
        outputTokens: 20,
        contextTokens: 500,
        contextWindow: 1_000_000,
        toolCalls: 1,
      });
      expect(unsubCount).toBe(1); // telemetry collector only (no onProgress callback passed)
    } finally {
      piMocks.createAgentSessionImpl = undefined;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sedna-shots-"));
    try {
      const shot1 = path.join(tmpDir, "s1.png");
      const shot2 = path.join(tmpDir, "s2.jpg");
      const shot3 = path.join(tmpDir, "s3.jpeg");
      const shot4 = path.join(tmpDir, "s4.webp");
      const shot5 = path.join(tmpDir, "s5.png");
      const nonImage = path.join(tmpDir, "notes.txt");
      const missingShot = path.join(tmpDir, "missing.png");
      for (const f of [shot1, shot2, shot3, shot4, shot5, nonImage]) {
        fs.writeFileSync(f, "data");
      }

      const telemetry = {
        durationMs: 64,
        model: "deepseek-flash",
        inputTokens: 150,
        outputTokens: 45,
        toolCalls: 2,
      };

      // Agentic mode: passes telemetry + deduplicated existing screenshots capped at 4
      const agenticWorker = new SednaWorker({
        agentRunner: async () => ({
          ok: true,
          summary: `Captured ${shot1} and ignored https://example.com${shot5}`,
          evidence: `Shots: ${shot1}, ${shot2}, ${shot3}, ${shot4}, ${shot5}, ${missingShot}, ${nonImage}`,
          artifacts: [
            { kind: "screenshot", location: shot1, description: "Primary page shot" },
            { kind: "screenshot", location: missingShot, description: "Does not exist" },
            { kind: "screenshot", location: nonImage, description: "Not an image" },
          ],
          telemetry,
        }),
      });
      const agenticReceipt = await agenticWorker.execute(
        {
          taskId: "sedna-agentic-shots",
          workerKind: "sedna",
          goal: "Capture shots",
          instructions: "Inspect site",
          metadata: { mode: "agentic" },
        },
        makeCtx({ taskId: "sedna-agentic-shots" }).ctx,
      );
      expect(agenticReceipt.telemetry).toEqual(telemetry);
      const agenticShots = agenticReceipt.artifacts.filter((a) => a.kind === "screenshot");
      expect(agenticShots).toHaveLength(4);
      expect(agenticShots.map((a) => a.location)).toEqual([shot1, shot2, shot3, shot4]);
      expect(agenticShots[0]?.description).toBe("Primary page shot");

      // Script mode: collects screenshots from structured runner value (including duplicates & URL guard)
      const scriptExec: ExecFn = async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          value: {
            screenshot: shot1,
            nested: { paths: [shot1, shot2, shot3, shot4, shot5, missingShot] },
            url: `https://example.com${shot5}`,
          },
          logs: [],
          duration_ms: 20,
        }),
        stderr: "",
      });
      const scriptWorker = new SednaWorker({
        runner: new SednaRunner({ binPath: "sedna", exec: scriptExec }),
      });
      const scriptReceipt = await scriptWorker.execute(
        {
          taskId: "sedna-script-shots",
          workerKind: "sedna",
          goal: "Capture shots",
          instructions: "await orbit.screenshot()",
          metadata: { mode: "script" },
        },
        makeCtx({ taskId: "sedna-script-shots" }).ctx,
      );
      const scriptShots = scriptReceipt.artifacts.filter((a) => a.kind === "screenshot");
      expect(scriptShots).toHaveLength(4);
      expect(scriptShots.map((a) => a.location)).toEqual([shot1, shot2, shot3, shot4]);

      // URL guard: URL ending in a real local image path must not be collected as a local screenshot
      const urlGuardWorker = new SednaWorker({
        agentRunner: async () => ({
          ok: true,
          summary: `See https://example.com${shot5}`,
          evidence: `Only remote URL https://example.com${shot5} and ${shot1}`,
        }),
      });
      const urlGuardReceipt = await urlGuardWorker.execute(
        {
          taskId: "sedna-url-guard",
          workerKind: "sedna",
          goal: "Verify URL guard",
          instructions: "Inspect site",
          metadata: { mode: "agentic" },
        },
        makeCtx({ taskId: "sedna-url-guard" }).ctx,
      );
      expect(urlGuardReceipt.artifacts.filter((a) => a.kind === "screenshot")).toEqual([
        {
          kind: "screenshot",
          location: shot1,
          description: `Screenshot: ${path.basename(shot1)}`,
        },
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
