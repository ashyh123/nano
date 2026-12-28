import fs from "node:fs";
import path from "node:path";
import { type Static, Type } from "@mariozechner/pi-ai";
import {
  createAgentSession,
  createBashToolDefinition,
  DefaultResourceLoader,
  type ExtensionFactory,
  getAgentDir,
  isToolCallEventType,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@mariozechner/pi-coding-agent";
import {
  type FileTrail,
  type ProgressKind,
  type ReceiptWorktreeSummary,
  type TelemetrySummary,
  type WorkerArtifact,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerMessage,
  type WorkerTaskSpec,
} from "@pa/protocol";
import {
  type ApprovalAction,
  type ApprovalPolicyConfig,
  detectDaemonSelfTermination,
  requestApprovalIfNeeded,
  type WorkerContext,
  type WorkerRunner,
} from "@pa/supervisor";
import {
  applyLedgerEnv,
  createWorkerDataBoundary,
  expandToolPath,
  isPrivateDataPath,
  type WorkerDataBoundary,
} from "./data-boundary.js";
import { subscribeSessionProgress } from "./progress.js";
import { defaultExec, type ExecFn } from "./sedna-runner.js";
import { createSessionTelemetryCollector } from "./telemetry.js";
import { getAbortReasonMessage } from "./utils.js";
import {
  buildSanitizedWorkerEnv,
  checkSensitiveWritePath,
  resolveWorkerSandboxMode,
  wrapCommandWithSeatbelt,
} from "./worker-sandbox.js";

const MAX_OUTPUT_BUFFER_CHARS = 32_768;
const DEFAULT_MAX_SUBMIT_RESULT_REMINDERS = 1;
const DEFAULT_SOFT_REQUEST_BUDGET = 40;
const FILE_TOOL_NAMES = new Set<string>(["read", "write", "edit", "grep", "find", "ls"]);

export interface SubmittedPiResult {
  status: "completed" | "failed" | "blocked";
  summary: string;
  verificationPassed: boolean;
  verificationEvidence: string;
  artifacts?: WorkerArtifact[];
  nextActions?: string[];
}

const WorkerArtifactParams = Type.Object({
  kind: Type.Union([
    Type.Literal("file"),
    Type.Literal("git_branch"),
    Type.Literal("sedna_space"),
    Type.Literal("url"),
    Type.Literal("data"),
    Type.Literal("screenshot"),
  ]),
  location: Type.String({ minLength: 1, description: "Artifact path, branch, space, or URL." }),
  description: Type.String({ minLength: 1, description: "Concise description of the artifact." }),
});

const SubmitResultParams = Type.Object({
  status: Type.Union([Type.Literal("completed"), Type.Literal("failed"), Type.Literal("blocked")]),
  summary: Type.String({ minLength: 1, description: "Concise summary of the final outcome." }),
  verificationPassed: Type.Boolean({
    description: "Whether verification checks passed for this task.",
  }),
  verificationEvidence: Type.String({
    description: "Concrete evidence from commands, tests, or checks supporting the status.",
  }),
  artifacts: Type.Optional(
    Type.Array(WorkerArtifactParams, {
      description: "Optional structured artifacts produced by this task.",
    }),
  ),
  nextActions: Type.Optional(
    Type.Array(Type.String(), {
      description: "Optional recommended follow-up actions.",
    }),
  ),
});

export function createSubmitResultTool(
  onSubmit: (result: SubmittedPiResult) => void,
): ToolDefinition {
  const tool: ToolDefinition<typeof SubmitResultParams> = {
    name: "submit_result",
    label: "Submit Result",
    description:
      "Submit the final structured outcome for this task before finishing, including accurate status, summary, verificationPassed, and verificationEvidence.",
    parameters: SubmitResultParams,
    async execute(_toolCallId, params: Static<typeof SubmitResultParams>) {
      const result: SubmittedPiResult = {
        status: params.status,
        summary: params.summary,
        verificationPassed: params.verificationPassed,
        verificationEvidence: params.verificationEvidence,
        ...(params.artifacts ? { artifacts: params.artifacts } : {}),
        ...(params.nextActions ? { nextActions: params.nextActions } : {}),
      };
      onSubmit(result);
      const details = {
        accepted: true,
        status: result.status,
        verificationPassed: result.verificationPassed,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(details) }],
        details,
      };
    },
  };
  return tool as unknown as ToolDefinition;
}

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
  "Before finishing, call the `submit_result` tool with accurate `status`, `summary`, `verificationPassed`, and `verificationEvidence` (plus optional `artifacts` and `nextActions`).",
].join("\n");

export type PiBashToolEvaluator = (
  command: string,
  onApprovalRequired?: PiSessionRunInput["onApprovalRequired"],
) => Promise<{ block: true; reason: string } | undefined>;

export interface PiSessionRunInput {
  taskId: string;
  cwd: string;
  prompt: string;
  systemPromptGuidance: string;
  sessionDir?: string;
  customTools?: ToolDefinition[];
  signal?: AbortSignal;
  bashToolEvaluator?: PiBashToolEvaluator;
  onApprovalRequired?: (action: ApprovalAction) => Promise<boolean>;
  onSteeringSubscribe?: (handler: (msg: WorkerMessage) => Promise<void> | void) => void;
  onOutputChunk?: (chunk: string) => void;
  onProgress?: (kind: ProgressKind, text: string) => void;
  maxSubmitResultReminders?: number;
  softRequestBudget?: number;
  dataBoundary?: WorkerDataBoundary;
  getSubmittedResult?: () => SubmittedPiResult | undefined;
  resumeSessionFile?: string;
  interruptedToolNotice?: string;
  onSessionFileReady?: (sessionFile: string) => void;
}

export async function evaluatePiBashToolCall(
  command: string,
  onApprovalRequired?: PiSessionRunInput["onApprovalRequired"],
): Promise<{ block: true; reason: string } | undefined> {
  const selfTerm = detectDaemonSelfTermination(command);
  if (selfTerm.blocked) {
    return {
      block: true,
      reason: selfTerm.reason ?? "Blocked self-termination of pa-daemon",
    };
  }
  if (onApprovalRequired) {
    const approved = await onApprovalRequired({
      kind: "bash",
      summary: "Execute bash command",
      detail: command,
    });
    if (!approved) {
      return { block: true, reason: "Command blocked by user approval policy" };
    }
  }
  return undefined;
}

export interface PiSessionRunOutput {
  ok: boolean;
  summary: string;
  outputText: string;
  stderr?: string;
  verificationEvidence?: string;
  ledgerSessionId?: string;
  artifacts?: WorkerArtifact[];
  nextActions?: string[];
  telemetry?: TelemetrySummary;
}

export type PiSessionRunner = (input: PiSessionRunInput) => Promise<PiSessionRunOutput>;

export interface PiWorkerOptions {
  sessionRunner?: PiSessionRunner;
  exec?: ExecFn;
  customTools?: ToolDefinition[];
  approvalConfig?: ApprovalPolicyConfig;
  sessionDir?: string;
  maxSubmitResultReminders?: number;
  softRequestBudget?: number;
  dataBoundary?: WorkerDataBoundary;
  onSessionFileReady?: (taskId: string, sessionFile: string) => void;
}

function extractLedgerSessionId(session: {
  sessionId?: string;
  sessionFile?: string;
}): string | undefined {
  if (typeof session.sessionId === "string" && session.sessionId.trim().length > 0) {
    return session.sessionId.trim();
  }
  if (typeof session.sessionFile === "string" && session.sessionFile.trim().length > 0) {
    const base = path.basename(session.sessionFile.trim(), ".jsonl");
    if (base.length > 0) {
      return base;
    }
  }
  return undefined;
}

function extractToolTargetPath(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) {
    return undefined;
  }
  if ("file_path" in input && typeof input.file_path === "string" && input.file_path.trim()) {
    return input.file_path;
  }
  if ("path" in input && typeof input.path === "string" && input.path.trim()) {
    return input.path;
  }
  return undefined;
}

export function createPiToolCallExtension(input: {
  cwd: string;
  bashToolEvaluator?: PiBashToolEvaluator;
  onApprovalRequired?: PiSessionRunInput["onApprovalRequired"];
  l0Dir?: string;
  dataBoundary?: WorkerDataBoundary;
}): ExtensionFactory {
  const evaluateBash = input.bashToolEvaluator ?? evaluatePiBashToolCall;
  return (pi) => {
    pi.on("tool_call", async (event) => {
      if (isToolCallEventType("bash", event)) {
        return await evaluateBash(event.input.command, input.onApprovalRequired);
      }
      // These tools run inside the daemon process, where the Seatbelt sandbox does not apply.
      const targetPath = FILE_TOOL_NAMES.has(event.toolName)
        ? extractToolTargetPath(event.input)
        : undefined;
      if (
        targetPath &&
        input.dataBoundary &&
        isPrivateDataPath(targetPath, input.dataBoundary, { workdir: input.cwd })
      ) {
        return { block: true, reason: `Blocked access to Nano's private data: ${targetPath}` };
      }
      if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
        if (targetPath) {
          const check = checkSensitiveWritePath(expandToolPath(targetPath), {
            workdir: input.cwd,
            ...(input.l0Dir ? { l0Dir: input.l0Dir } : {}),
          });
          if (check.blocked) {
            return {
              block: true,
              reason: check.reason ?? `Blocked sensitive write path: ${targetPath}`,
            };
          }
        }
        return undefined;
      }
      return undefined;
    });
  };
}

/** Pi's `bash` tool, run inside the worker sandbox and without Nano's secrets in its env. */
export function createSandboxedBashTool(cwd: string, boundary: WorkerDataBoundary): ToolDefinition {
  const settings = SettingsManager.create(cwd, getAgentDir());
  const shellPath = settings.getShellPath();
  const commandPrefix = settings.getShellCommandPrefix();
  const tool = createBashToolDefinition(cwd, {
    ...(shellPath ? { shellPath } : {}),
    ...(commandPrefix ? { commandPrefix } : {}),
    spawnHook: (context) => {
      const wrapped = wrapCommandWithSeatbelt(shellPath ?? "/bin/bash", ["-c", context.command], {
        workdir: context.cwd,
        mode: resolveWorkerSandboxMode(),
        boundary,
      });
      return {
        cwd: context.cwd,
        command: wrapped.sandboxed
          ? `exec ${[wrapped.command, ...wrapped.args].map(quoteShellArg).join(" ")}`
          : context.command,
        env: applyLedgerEnv(buildSanitizedWorkerEnv(context.env, { stripLlmKeys: true }), boundary),
      };
    },
  });
  return tool as unknown as ToolDefinition;
}

function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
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

  const dataBoundary = input.dataBoundary ?? createWorkerDataBoundary();
  const approvalExtension = createPiToolCallExtension({
    cwd: input.cwd,
    dataBoundary,
    bashToolEvaluator: input.bashToolEvaluator,
    onApprovalRequired: input.onApprovalRequired,
  });

  const resourceLoader = new DefaultResourceLoader({
    cwd: input.cwd,
    agentDir: getAgentDir(),
    extensionFactories: [approvalExtension],
  });
  await resourceLoader.reload();

  const resumeSessionFile = input.resumeSessionFile?.trim();
  let sessionManager: SessionManager;
  if (resumeSessionFile && fs.existsSync(resumeSessionFile)) {
    if (input.sessionDir) {
      fs.mkdirSync(input.sessionDir, { recursive: true });
    }
    sessionManager = SessionManager.open(resumeSessionFile, input.sessionDir);
  } else if (input.sessionDir) {
    fs.mkdirSync(input.sessionDir, { recursive: true });
    sessionManager = SessionManager.create(input.cwd, input.sessionDir);
  } else {
    sessionManager = SessionManager.inMemory();
  }
  if (typeof sessionManager.getSessionFile === "function") {
    const sessionFile = sessionManager.getSessionFile();
    if (typeof sessionFile === "string" && sessionFile.trim().length > 0) {
      input.onSessionFileReady?.(sessionFile);
    }
  }

  const startedAt = Date.now();
  const { session } = await createAgentSession({
    cwd: input.cwd,
    resourceLoader,
    sessionManager,
    customTools: [createSandboxedBashTool(input.cwd, dataBoundary), ...(input.customTools ?? [])],
  });
  const ledgerSessionId = extractLedgerSessionId(session);
  const telemetryCollector = createSessionTelemetryCollector(session);

  let disposed = false;
  let promptActive = false;
  const pendingFallbackPrompts: string[] = [];
  const softRequestBudget = input.softRequestBudget ?? DEFAULT_SOFT_REQUEST_BUDGET;
  const maxSubmitResultReminders =
    input.maxSubmitResultReminders ?? DEFAULT_MAX_SUBMIT_RESULT_REMINDERS;
  let assistantTurnCount = 0;
  let budgetWarned = false;
  const sessionWithSteering = session as typeof session & {
    steer?: (text: string) => Promise<void>;
    followUp?: (text: string) => Promise<void>;
  };

  const progressSubscription = subscribeSessionProgress(session, {
    onOutputChunk: input.onOutputChunk,
    onProgress: input.onProgress,
    onTurnStart: () => {
      if (disposed || budgetWarned || softRequestBudget <= 0) return;
      assistantTurnCount += 1;
      if (assistantTurnCount >= softRequestBudget && !input.getSubmittedResult?.()) {
        budgetWarned = true;
        const budgetMsg = `Soft request budget reached (${assistantTurnCount}/${softRequestBudget} turns). Please wrap up now and call \`submit_result\` with your current status, summary, verificationPassed, and verificationEvidence.`;
        if (typeof sessionWithSteering.steer === "function") {
          try {
            void Promise.resolve(sessionWithSteering.steer(budgetMsg)).catch(() => {
              if (!disposed) {
                pendingFallbackPrompts.push(budgetMsg);
              }
            });
          } catch {
            pendingFallbackPrompts.push(budgetMsg);
          }
        } else {
          pendingFallbackPrompts.push(budgetMsg);
        }
      }
    },
  });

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
        ...(ledgerSessionId ? { ledgerSessionId } : {}),
        telemetry: telemetryCollector.finish(startedAt),
      };
    }
    if (input.signal) {
      input.signal.addEventListener("abort", onAbort, { once: true });
      abortListenerAttached = true;
    }

    promptActive = true;
    input.onSteeringSubscribe?.(forwardSteering);
    const recoveryNotice = input.interruptedToolNotice?.trim();
    const effectivePrompt = recoveryNotice
      ? `[NanoDurable Recovery Notice]\nA non-safe tool call was interrupted before the previous crash:\n${recoveryNotice}\nYou MUST inspect the current state before acting and decide the safest recovery step rather than blindly repeating mutating actions.\n\n${input.prompt}`
      : input.prompt;
    const fullPrompt = `${input.systemPromptGuidance}\n\n${effectivePrompt}`;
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
    let reminderAttempts = 0;
    while (
      !disposed &&
      !input.signal?.aborted &&
      input.getSubmittedResult &&
      !input.getSubmittedResult() &&
      reminderAttempts < maxSubmitResultReminders
    ) {
      reminderAttempts += 1;
      await session.prompt(
        "Before finishing, please call the `submit_result` tool now with your accurate `status` (`completed` | `failed` | `blocked`), `summary`, `verificationPassed`, and `verificationEvidence`.",
      );
    }
    if (input.signal?.aborted) {
      const msg = getAbortReasonMessage(input.signal, "Pi session aborted");
      return {
        ok: false,
        summary: `Pi session aborted: ${msg}`,
        outputText: "",
        stderr: msg,
        verificationEvidence: msg,
        ...(ledgerSessionId ? { ledgerSessionId } : {}),
        telemetry: telemetryCollector.finish(startedAt),
      };
    }
    const outputText = session.getLastAssistantText() ?? "";
    return {
      ok: true,
      summary: outputText.slice(0, 240) || `Pi session completed for ${input.taskId}`,
      outputText,
      verificationEvidence: outputText || "Pi agent session completed without error",
      ...(ledgerSessionId ? { ledgerSessionId } : {}),
      telemetry: telemetryCollector.finish(startedAt),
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
        ...(ledgerSessionId ? { ledgerSessionId } : {}),
        telemetry: telemetryCollector.finish(startedAt),
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      summary: `Pi session failed: ${msg}`,
      outputText: "",
      stderr: msg,
      verificationEvidence: msg,
      ...(ledgerSessionId ? { ledgerSessionId } : {}),
      telemetry: telemetryCollector.finish(startedAt),
    };
  } finally {
    promptActive = false;
    disposed = true;
    if (abortListenerAttached && input.signal) {
      input.signal.removeEventListener("abort", onAbort);
    }
    progressSubscription.dispose();
    telemetryCollector.dispose();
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

export type WorktreeAwareContext = WorkerContext & {
  worktreeBranch?: string;
  worktreeBaseRef?: string;
};

const HEAD_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

export function getWorktreeContextFields(ctx: WorkerContext): {
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBaseRef?: string;
} {
  const worktreeCtx = ctx as WorktreeAwareContext;
  const worktreePath =
    typeof worktreeCtx.worktreePath === "string" && worktreeCtx.worktreePath.trim().length > 0
      ? worktreeCtx.worktreePath.trim()
      : undefined;
  const worktreeBranch =
    typeof worktreeCtx.worktreeBranch === "string" && worktreeCtx.worktreeBranch.trim().length > 0
      ? worktreeCtx.worktreeBranch.trim()
      : undefined;
  const worktreeBaseRef =
    typeof worktreeCtx.worktreeBaseRef === "string" && worktreeCtx.worktreeBaseRef.trim().length > 0
      ? worktreeCtx.worktreeBaseRef.trim()
      : undefined;
  return {
    ...(worktreePath ? { worktreePath } : {}),
    ...(worktreeBranch ? { worktreeBranch } : {}),
    ...(worktreeBaseRef ? { worktreeBaseRef } : {}),
  };
}

async function isInsideGitWorkTree(cwd: string, exec: ExecFn): Promise<boolean> {
  try {
    const inside = await exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd });
    return inside.exitCode === 0 && inside.stdout.trim() === "true";
  } catch {
    return false;
  }
}

async function readGitBranchName(
  cwd: string,
  exec: ExecFn,
  preferredBranch?: string,
): Promise<string | undefined> {
  const trimmedPreferred = preferredBranch?.trim();
  if (trimmedPreferred) {
    return trimmedPreferred;
  }
  try {
    const res = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
    if (res.exitCode !== 0) {
      return undefined;
    }
    const branch = res.stdout.trim();
    if (!branch || branch === "HEAD") {
      return undefined;
    }
    return branch;
  } catch {
    return undefined;
  }
}

function mapNameStatusCode(statusToken: string): FileTrail["changeType"] {
  const code = statusToken[0] ?? "";
  if (code === "A") return "create";
  if (code === "D") return "delete";
  return "modify";
}

function parseNameStatusLines(
  stdout: string,
  statMap: Map<string, string>,
  baseRef: string,
): FileTrail[] {
  const trails: FileTrail[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 2) continue;
    const statusToken = parts[0]?.trim() ?? "";
    const filePath = (parts.length >= 3 ? parts[parts.length - 1] : parts[1])?.trim() ?? "";
    if (!statusToken || !filePath) continue;
    const changeType = mapNameStatusCode(statusToken);
    const diffSummary = statMap.get(filePath) ?? `git diff ${statusToken} (${baseRef}..HEAD)`;
    trails.push({
      path: filePath,
      changeType,
      diffSummary,
    });
  }
  return trails;
}

export async function collectGitFileTrails(
  cwd: string,
  exec: ExecFn = defaultExec,
  baseRef?: string,
): Promise<FileTrail[]> {
  if (!(await isInsideGitWorkTree(cwd, exec))) {
    return [];
  }

  const trailMap = new Map<string, FileTrail>();
  const normalizedBaseRef = baseRef?.trim() || undefined;

  if (normalizedBaseRef) {
    try {
      const committedRes = await exec(
        "git",
        ["diff", "--name-status", `${normalizedBaseRef}..HEAD`],
        { cwd },
      );
      if (committedRes.exitCode === 0 && committedRes.stdout.trim()) {
        let committedStatMap = new Map<string, string>();
        try {
          const committedStatRes = await exec(
            "git",
            ["diff", "--stat", `${normalizedBaseRef}..HEAD`],
            { cwd },
          );
          if (committedStatRes.exitCode === 0 && committedStatRes.stdout) {
            committedStatMap = parseDiffStatMap(committedStatRes.stdout);
          }
        } catch {
          // Best-effort diff stat for committed changes.
        }
        for (const trail of parseNameStatusLines(
          committedRes.stdout,
          committedStatMap,
          normalizedBaseRef,
        )) {
          trailMap.set(trail.path, trail);
        }
      }
    } catch {
      // Best-effort committed diff; fall back to porcelain status.
    }
  }

  try {
    const statusRes = await exec("git", ["status", "--porcelain"], { cwd });
    if (statusRes.exitCode === 0 && statusRes.stdout.trim()) {
      const diffStatRes = await exec("git", ["diff", "--stat"], { cwd });
      const cachedStatRes = await exec("git", ["diff", "--cached", "--stat"], { cwd });
      const statMap = new Map<string, string>([
        ...parseDiffStatMap(diffStatRes.stdout),
        ...parseDiffStatMap(cachedStatRes.stdout),
      ]);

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

        trailMap.set(filePath, {
          path: filePath,
          changeType,
          diffSummary,
        });
      }
    }
  } catch {
    // Best-effort porcelain status.
  }

  return [...trailMap.values()];
}

export async function collectGitWorktreeSummary(
  worktreePath: string,
  exec: ExecFn = defaultExec,
  options: { branch?: string; baseRef?: string } = {},
): Promise<ReceiptWorktreeSummary | undefined> {
  if (!(await isInsideGitWorkTree(worktreePath, exec))) {
    return undefined;
  }

  try {
    const branch = await readGitBranchName(worktreePath, exec, options.branch);
    const baseRef = options.baseRef?.trim() || undefined;

    let headSha: string | undefined;
    try {
      const headRes = await exec("git", ["rev-parse", "HEAD"], { cwd: worktreePath });
      const candidate = headRes.stdout.trim();
      if (headRes.exitCode === 0 && HEAD_SHA_PATTERN.test(candidate)) {
        headSha = candidate;
      }
    } catch {
      // Best-effort HEAD SHA.
    }

    let dirty = false;
    try {
      const statusRes = await exec("git", ["status", "--porcelain"], { cwd: worktreePath });
      if (statusRes.exitCode === 0) {
        dirty = statusRes.stdout.trim().length > 0;
      }
    } catch {
      // Best-effort dirty check.
    }

    let aheadCount = 0;
    if (baseRef) {
      try {
        const aheadRes = await exec("git", ["rev-list", "--count", `${baseRef}..HEAD`], {
          cwd: worktreePath,
        });
        if (aheadRes.exitCode === 0) {
          const parsed = Number.parseInt(aheadRes.stdout.trim(), 10);
          if (Number.isInteger(parsed) && parsed >= 0) {
            aheadCount = parsed;
          }
        }
      } catch {
        // Best-effort ahead count.
      }
    }

    return {
      path: worktreePath,
      ...(branch ? { branch } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(headSha ? { headSha } : {}),
      dirty,
      aheadCount,
    };
  } catch {
    return undefined;
  }
}

export class PiWorker implements WorkerRunner {
  readonly workerKind = "pi" as const;
  private readonly sessionRunner: PiSessionRunner;
  private readonly exec: ExecFn;
  private readonly customTools?: ToolDefinition[];
  private readonly approvalConfig?: ApprovalPolicyConfig;
  private readonly sessionDir?: string;
  private readonly maxSubmitResultReminders?: number;
  private readonly softRequestBudget?: number;
  private readonly dataBoundary?: WorkerDataBoundary;
  private readonly onSessionFileReady?: (taskId: string, sessionFile: string) => void;

  constructor(options: PiWorkerOptions = {}) {
    this.sessionRunner = options.sessionRunner ?? defaultPiSessionRunner;
    this.exec = options.exec ?? defaultExec;
    this.customTools = options.customTools;
    this.approvalConfig = options.approvalConfig;
    this.sessionDir = options.sessionDir;
    this.maxSubmitResultReminders = options.maxSubmitResultReminders;
    this.softRequestBudget = options.softRequestBudget;
    this.dataBoundary = options.dataBoundary;
    this.onSessionFileReady = options.onSessionFileReady;
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt> {
    const { worktreePath, worktreeBranch, worktreeBaseRef } = getWorktreeContextFields(ctx);
    const cwd = worktreePath ?? spec.cwd ?? process.cwd();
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

    let submittedResult: SubmittedPiResult | undefined;
    const customTools: ToolDefinition[] = [
      ...(this.customTools ?? []),
      createAskRouterTool(ctx),
      createSubmitResultTool((res) => {
        submittedResult = res;
      }),
    ];

    const prompt = [
      `Task ID: ${spec.taskId}`,
      `Goal: ${spec.goal}`,
      `Instructions:\n${spec.instructions}`,
    ].join("\n\n");

    const resumeSessionFile =
      typeof spec.metadata?.resumeSessionFile === "string" &&
      spec.metadata.resumeSessionFile.trim().length > 0
        ? spec.metadata.resumeSessionFile.trim()
        : undefined;
    const interruptedToolNotice =
      typeof spec.metadata?.interruptedToolNotice === "string" &&
      spec.metadata.interruptedToolNotice.trim().length > 0
        ? spec.metadata.interruptedToolNotice.trim()
        : undefined;

    ctx.emitState("running", `Executing Pi agent session for ${spec.taskId}`);
    const runOutput = await this.sessionRunner({
      taskId: spec.taskId,
      cwd,
      prompt,
      systemPromptGuidance: PA_LEDGER_GUIDANCE,
      ...(this.sessionDir ? { sessionDir: this.sessionDir } : {}),
      customTools,
      ...(this.dataBoundary ? { dataBoundary: this.dataBoundary } : {}),
      ...(resumeSessionFile ? { resumeSessionFile } : {}),
      ...(interruptedToolNotice ? { interruptedToolNotice } : {}),
      ...(this.onSessionFileReady
        ? {
            onSessionFileReady: (sessionFile: string) => {
              this.onSessionFileReady?.(spec.taskId, sessionFile);
            },
          }
        : {}),
      signal: ctx.signal,
      onApprovalRequired: async (action) => {
        const res = await requestApprovalIfNeeded(ctx, action, this.approvalConfig);
        return res.approved;
      },
      onSteeringSubscribe: (handler) => ctx.onSteeringMessage(handler),
      onOutputChunk: appendOutput,
      onProgress: (kind, text) => ctx.emitProgress(kind, text),
      getSubmittedResult: () => submittedResult,
      ...(this.maxSubmitResultReminders !== undefined
        ? { maxSubmitResultReminders: this.maxSubmitResultReminders }
        : {}),
      ...(this.softRequestBudget !== undefined
        ? { softRequestBudget: this.softRequestBudget }
        : {}),
    });
    if (outputBuffer.length === 0 && runOutput.outputText) {
      appendOutput(runOutput.outputText);
    } else if (outputBuffer.length === 0 && runOutput.stderr) {
      appendOutput(runOutput.stderr);
    }

    ctx.emitState("verifying", `Collecting git file trails in ${cwd}`);
    const fileTrails = await collectGitFileTrails(cwd, this.exec, worktreeBaseRef);
    const worktreeSummary = worktreePath
      ? await collectGitWorktreeSummary(worktreePath, this.exec, {
          branch: worktreeBranch,
          baseRef: worktreeBaseRef,
        })
      : undefined;

    const fileTrailArtifacts = fileTrails.map((trail) => ({
      kind: "file" as const,
      location: trail.path,
      description: `${trail.changeType}: ${trail.diffSummary}`,
    }));

    const effectiveSubmitted = !ctx.signal.aborted ? submittedResult : undefined;
    if (effectiveSubmitted) {
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "pi",
        status: effectiveSubmitted.status,
        summary: effectiveSubmitted.summary,
        artifacts: [...(effectiveSubmitted.artifacts ?? []), ...fileTrailArtifacts],
        verification: {
          passed: effectiveSubmitted.verificationPassed,
          evidence: effectiveSubmitted.verificationEvidence,
        },
        fileTrails,
        ...(runOutput.ledgerSessionId ? { ledgerSessionId: runOutput.ledgerSessionId } : {}),
        ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
        ...(runOutput.telemetry ? { telemetry: runOutput.telemetry } : {}),
        nextActions: effectiveSubmitted.nextActions ?? runOutput.nextActions ?? [],
      });
    }

    const artifacts = [...(runOutput.artifacts ?? []), ...fileTrailArtifacts];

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
      ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
      ...(runOutput.telemetry ? { telemetry: runOutput.telemetry } : {}),
      nextActions: runOutput.nextActions ?? (runOutput.ok ? [] : ["Inspect Pi worker output"]),
    });
  }
}
