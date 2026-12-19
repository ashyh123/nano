import { type Static, Type } from "@mariozechner/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  getAgentDir,
  isToolCallEventType,
  SessionManager,
  type ToolDefinition,
} from "@mariozechner/pi-coding-agent";
import {
  type FileTrail,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerMessage,
  type WorkerTaskSpec,
} from "@pa/protocol";
import {
  type ApprovalAction,
  type ApprovalPolicyConfig,
  requestApprovalIfNeeded,
  type WorkerContext,
  type WorkerRunner,
} from "@pa/supervisor";
import { defaultExec, type ExecFn } from "./sedna-runner.js";

const MAX_OUTPUT_BUFFER_CHARS = 32_768;

const AskRouterParams = Type.Object({
  question: Type.String({
    description: "Concise question to ask the Router or user when clarification is needed.",
  }),
  choices: Type.Optional(
    Type.Array(Type.String(), {
      maxItems: 6,
      description: "Optional suggested answer choices (up to 6).",
    }),
  ),
});

export function createAskRouterTool(ctx: WorkerContext): ToolDefinition {
  const tool: ToolDefinition<typeof AskRouterParams> = {
    name: "ask_router",
    label: "Ask Router",
    description:
      "Ask the Router (or human operator) a question and wait for the answer before continuing.",
    parameters: AskRouterParams,
    async execute(_toolCallId, params: Static<typeof AskRouterParams>) {
      const answer = await ctx.askRouter(params.question, params.choices);
      return {
        content: [{ type: "text" as const, text: answer }],
        details: { answer },
      };
    },
  };
  return tool as unknown as ToolDefinition;
}

export function sliceTailLines(text: string, tailLines: number): string {
  if (!text || tailLines <= 0) {
    return "";
  }
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.slice(-tailLines).join("\n");
}

export const PA_LEDGER_GUIDANCE = [
  "Read-only L3 Ledger Query Guidance:",
  "When you need historical context, past file changes, or prior failure resolutions,",
  "you may run read-only `pa-ledger` and `obelisk` CLI commands via bash:",
  "  - pa-ledger search <query>",
  "  - pa-ledger drilldown <sessionId>",
  "  - pa-ledger trails [--path <p>] [--task <id>]",
  "  - pa-ledger failures <query>",
  '  - obelisk --search "<query>" --limit 5',
  "Do not mutate L0/L1/L2 memory stores directly; return a structured result.",
].join("\n");

export interface PiSessionRunInput {
  taskId: string;
  cwd: string;
  prompt: string;
  systemPromptGuidance: string;
  customTools?: ToolDefinition[];
  signal?: AbortSignal;
  onApprovalRequired?: (action: ApprovalAction) => Promise<boolean>;
  onSteeringSubscribe?: (handler: (msg: WorkerMessage) => Promise<void> | void) => void;
  onOutputChunk?: (chunk: string) => void;
}

export interface PiSessionRunOutput {
  ok: boolean;
  summary: string;
  outputText: string;
  stderr?: string;
  verificationEvidence?: string;
  ledgerSessionId?: string;
  artifacts?: Array<{
    kind: "file" | "git_branch" | "sedna_space" | "url" | "data";
    location: string;
    description: string;
  }>;
  nextActions?: string[];
}

export type PiSessionRunner = (input: PiSessionRunInput) => Promise<PiSessionRunOutput>;

export interface PiWorkerOptions {
  sessionRunner?: PiSessionRunner;
  exec?: ExecFn;
  customTools?: ToolDefinition[];
  approvalConfig?: ApprovalPolicyConfig;
}

function getAbortReasonMessage(signal: AbortSignal, fallback: string): string {
  if (signal.reason instanceof Error && signal.reason.message) {
    return signal.reason.message;
  }
  if (typeof signal.reason === "string" && signal.reason.length > 0) {
    return signal.reason;
  }
  return fallback;
}

export async function defaultPiSessionRunner(
  input: PiSessionRunInput,
): Promise<PiSessionRunOutput> {
  if (input.signal?.aborted) {
    const msg = getAbortReasonMessage(input.signal, "Pi session aborted");
    return {
      ok: false,
      summary: `Pi session aborted: ${msg}`,
      outputText: "",
      stderr: msg,
      verificationEvidence: msg,
    };
  }

  const approvalExtension: ExtensionFactory = (pi) => {
    pi.on("tool_call", async (event) => {
      if (isToolCallEventType("bash", event) && input.onApprovalRequired) {
        const command = event.input.command;
        const approved = await input.onApprovalRequired({
          kind: "bash",
          summary: `Execute bash command`,
          detail: command,
        });
        if (!approved) {
          return { block: true, reason: "Command blocked by user approval policy" };
        }
      }
      return undefined;
    });
  };

  const resourceLoader = new DefaultResourceLoader({
    cwd: input.cwd,
    agentDir: getAgentDir(),
    extensionFactories: [approvalExtension],
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd: input.cwd,
    resourceLoader,
    sessionManager: SessionManager.inMemory(),
    ...(input.customTools ? { customTools: input.customTools } : {}),
  });

  let disposed = false;
  let promptActive = false;
  const pendingFallbackPrompts: string[] = [];
  const sessionWithSteering = session as typeof session & {
    steer?: (text: string) => Promise<void>;
    followUp?: (text: string) => Promise<void>;
  };

  let unsubscribe: (() => void) | undefined;
  if (input.onOutputChunk && typeof session.subscribe === "function") {
    const emitChunk = input.onOutputChunk;
    unsubscribe = session.subscribe((event) => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        emitChunk(event.assistantMessageEvent.delta);
      } else if (event.type === "tool_execution_start") {
        emitChunk(`\n[tool:${event.toolName}]\n`);
      }
    });
  }

  const forwardSteering = async (msg: WorkerMessage): Promise<void> => {
    if (disposed) return;
    if (msg.mode === "steer") {
      if (typeof sessionWithSteering.steer === "function") {
        await sessionWithSteering.steer(msg.text);
      } else if (promptActive) {
        pendingFallbackPrompts.push(msg.text);
      } else {
        await session.prompt(msg.text);
      }
      return;
    }
    if (msg.mode === "followup") {
      if (typeof sessionWithSteering.followUp === "function") {
        await sessionWithSteering.followUp(msg.text);
      } else if (promptActive) {
        pendingFallbackPrompts.push(msg.text);
      } else {
        await session.prompt(msg.text);
      }
    }
  };

  let abortListenerAttached = false;
  const onAbort = (): void => {
    disposed = true;
    const maybeAbort = (session as { abort?: () => Promise<void> | void }).abort;
    if (typeof maybeAbort === "function") {
      try {
        void Promise.resolve(maybeAbort.call(session)).catch(() => {});
      } catch {
        // Best-effort abort during cancellation.
      }
    }
  };

  try {
    if (input.signal?.aborted) {
      const msg = getAbortReasonMessage(input.signal, "Pi session aborted");
      return {
        ok: false,
        summary: `Pi session aborted: ${msg}`,
        outputText: "",
        stderr: msg,
        verificationEvidence: msg,
      };
    }
    if (input.signal) {
      input.signal.addEventListener("abort", onAbort, { once: true });
      abortListenerAttached = true;
    }

    promptActive = true;
    input.onSteeringSubscribe?.(forwardSteering);
    const fullPrompt = `${input.systemPromptGuidance}\n\n${input.prompt}`;
    await session.prompt(fullPrompt);
    promptActive = false;
    while (pendingFallbackPrompts.length > 0 && !disposed) {
      if (input.signal?.aborted) {
        break;
      }
      const nextPrompt = pendingFallbackPrompts.shift();
      if (nextPrompt !== undefined) {
        await session.prompt(nextPrompt);
      }
    }
    if (input.signal?.aborted) {
      const msg = getAbortReasonMessage(input.signal, "Pi session aborted");
      return {
        ok: false,
        summary: `Pi session aborted: ${msg}`,
        outputText: "",
        stderr: msg,
        verificationEvidence: msg,
      };
    }
    const outputText = session.getLastAssistantText() ?? "";
    return {
      ok: true,
      summary: outputText.slice(0, 240) || `Pi session completed for ${input.taskId}`,
      outputText,
      verificationEvidence: outputText || "Pi agent session completed without error",
    };
  } catch (err) {
    if (input.signal?.aborted) {
      const msg = getAbortReasonMessage(input.signal, "Pi session aborted");
      return {
        ok: false,
        summary: `Pi session aborted: ${msg}`,
        outputText: "",
        stderr: msg,
        verificationEvidence: msg,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      summary: `Pi session failed: ${msg}`,
      outputText: "",
      stderr: msg,
      verificationEvidence: msg,
    };
  } finally {
    promptActive = false;
    disposed = true;
    if (abortListenerAttached && input.signal) {
      input.signal.removeEventListener("abort", onAbort);
    }
    unsubscribe?.();
    session.dispose();
  }
}

function parseDiffStatMap(diffStatStdout: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of diffStatStdout.split(/\r?\n/)) {
    const pipeIdx = line.indexOf("|");
    if (pipeIdx === -1) continue;
    const rawPath = line.slice(0, pipeIdx).trim();
    const stat = line.slice(pipeIdx + 1).trim();
    if (rawPath) {
      map.set(rawPath, stat);
    }
  }
  return map;
}

function mapPorcelainStatus(code: string): FileTrail["changeType"] {
  if (code === "??" || code.includes("A")) return "create";
  if (code.includes("D")) return "delete";
  return "modify";
}

export async function collectGitFileTrails(
  cwd: string,
  exec: ExecFn = defaultExec,
): Promise<FileTrail[]> {
  const inside = await exec("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
  });
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    return [];
  }

  const statusRes = await exec("git", ["status", "--porcelain"], { cwd });
  if (statusRes.exitCode !== 0 || !statusRes.stdout.trim()) {
    return [];
  }

  const diffStatRes = await exec("git", ["diff", "--stat"], { cwd });
  const cachedStatRes = await exec("git", ["diff", "--cached", "--stat"], {
    cwd,
  });
  const statMap = new Map<string, string>([
    ...parseDiffStatMap(diffStatRes.stdout),
    ...parseDiffStatMap(cachedStatRes.stdout),
  ]);

  const trails: FileTrail[] = [];
  for (const line of statusRes.stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const code = line.slice(0, 2);
    const rawPath = line.slice(3).trim();
    const filePath = rawPath.includes(" -> ")
      ? (rawPath.split(" -> ").pop() ?? "").trim()
      : rawPath;
    if (!filePath) continue;

    const changeType = mapPorcelainStatus(code);
    const diffSummary =
      statMap.get(filePath) ?? (code === "??" ? "untracked file" : `git status ${code.trim()}`);

    trails.push({
      path: filePath,
      changeType,
      diffSummary,
    });
  }

  return trails;
}

export class PiWorker implements WorkerRunner {
  readonly workerKind = "pi" as const;
  private readonly sessionRunner: PiSessionRunner;
  private readonly exec: ExecFn;
  private readonly customTools?: ToolDefinition[];
  private readonly approvalConfig?: ApprovalPolicyConfig;

  constructor(options: PiWorkerOptions = {}) {
    this.sessionRunner = options.sessionRunner ?? defaultPiSessionRunner;
    this.exec = options.exec ?? defaultExec;
    this.customTools = options.customTools;
    this.approvalConfig = options.approvalConfig;
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt> {
    const cwd = ctx.worktreePath ?? spec.cwd ?? process.cwd();
    ctx.emitState("starting", `Starting Pi worker in ${cwd}`);

    const preApproval = await requestApprovalIfNeeded(
      ctx,
      {
        kind: "bash",
        summary: spec.goal,
        detail: spec.instructions,
      },
      this.approvalConfig,
    );
    if (!preApproval.approved) {
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "pi",
        status: "failed",
        summary: `Pi task denied by approval policy: ${spec.goal}`,
        artifacts: [],
        verification: {
          passed: false,
          evidence: "Action denied by user approval policy",
        },
        fileTrails: [],
        nextActions: ["Re-dispatch with explicit user approval if intended."],
      });
    }

    let outputBuffer = "";
    const appendOutput = (chunk: string): void => {
      if (!chunk) return;
      outputBuffer += chunk;
      if (outputBuffer.length > MAX_OUTPUT_BUFFER_CHARS) {
        outputBuffer = outputBuffer.slice(-MAX_OUTPUT_BUFFER_CHARS);
      }
    };
    ctx.registerInspector((tailLines) => sliceTailLines(outputBuffer, tailLines));

    const customTools: ToolDefinition[] = [...(this.customTools ?? []), createAskRouterTool(ctx)];

    const prompt = [
      `Task ID: ${spec.taskId}`,
      `Goal: ${spec.goal}`,
      `Instructions:\n${spec.instructions}`,
    ].join("\n\n");

    ctx.emitState("running", `Executing Pi agent session for ${spec.taskId}`);
    const runOutput = await this.sessionRunner({
      taskId: spec.taskId,
      cwd,
      prompt,
      systemPromptGuidance: PA_LEDGER_GUIDANCE,
      customTools,
      signal: ctx.signal,
      onApprovalRequired: async (action) => {
        const res = await requestApprovalIfNeeded(ctx, action, this.approvalConfig);
        return res.approved;
      },
      onSteeringSubscribe: (handler) => ctx.onSteeringMessage(handler),
      onOutputChunk: appendOutput,
    });
    if (outputBuffer.length === 0 && runOutput.outputText) {
      appendOutput(runOutput.outputText);
    } else if (outputBuffer.length === 0 && runOutput.stderr) {
      appendOutput(runOutput.stderr);
    }

    ctx.emitState("verifying", `Collecting git file trails in ${cwd}`);
    const fileTrails = await collectGitFileTrails(cwd, this.exec);

    const artifacts = [
      ...(runOutput.artifacts ?? []),
      ...fileTrails.map((trail) => ({
        kind: "file" as const,
        location: trail.path,
        description: `${trail.changeType}: ${trail.diffSummary}`,
      })),
    ];

    return WorkerDoneReceiptSchema.parse({
      taskId: spec.taskId,
      workerKind: "pi",
      status: runOutput.ok ? "completed" : "failed",
      summary: runOutput.summary,
      artifacts,
      verification: {
        passed: runOutput.ok,
        evidence:
          runOutput.verificationEvidence ??
          (runOutput.ok
            ? runOutput.outputText || "Pi worker completed"
            : runOutput.stderr || "Pi worker failed"),
      },
      fileTrails,
      ...(runOutput.ledgerSessionId ? { ledgerSessionId: runOutput.ledgerSessionId } : {}),
      nextActions: runOutput.nextActions ?? (runOutput.ok ? [] : ["Inspect Pi worker output"]),
    });
  }
}
