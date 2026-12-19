import {
  AuthStorage,
  type ExtensionAPI,
  ModelRegistry,
  type ToolDefinition,
} from "@mariozechner/pi-coding-agent";
import { WorkerDoneReceiptSchema, type WorkerTaskSpec } from "@pa/protocol";
import { HerdrAdapter, type WorkerContext } from "@pa/supervisor";
import { describe, expect, it } from "vitest";
import {
  type ExecFn,
  HerdrAgentWorker,
  PA_LEDGER_GUIDANCE,
  type PiSessionRunInput,
  PiWorker,
  registerSednaDeepSeekModels,
  resolveSednaAgentModelConfig,
  SEDNA_DEEPSEEK_V41_FLASH_MODEL,
  SednaRunner,
  SednaWorker,
  sednaExtension,
} from "./index.js";

function makeCtx(overrides: Partial<WorkerContext> = {}): {
  ctx: WorkerContext;
  states: Array<{ phase: string; summary: string }>;
  blocks: Array<Record<string, unknown>>;
  triggerResume: (payload?: unknown) => void;
} {
  const states: Array<{ phase: string; summary: string }> = [];
  const blocks: Array<Record<string, unknown>> = [];
  let resolveResume: ((val: unknown) => void) | undefined;
  const resumePromise = new Promise<unknown>((resolve) => {
    resolveResume = resolve;
  });

  const controller = new AbortController();
  const ctx: WorkerContext = {
    taskId: "task-1",
    emitState: (phase, summary) => {
      states.push({ phase, summary });
    },
    emitBlock: (block) => {
      blocks.push(block as Record<string, unknown>);
    },
    waitForResume: () => resumePromise,
    signal: controller.signal,
    ...overrides,
  };

  return {
    ctx,
    states,
    blocks,
    triggerResume: (payload?: unknown) => {
      resolveResume?.(payload);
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
    expect(recordedArgs[1]!.join(" ")).toContain("orbit.waitForControl");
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

    const runTool = registered.get("sedna_run")!;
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
