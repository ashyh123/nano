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

export const PA_LEDGER_GUIDANCE = [
  "Read-only L3 Ledger Query Guidance:",
  "When you need historical context, past file changes, or prior failure resolutions,",
  "you may run read-only `pa-ledger` CLI commands via bash:",
  "  - pa-ledger search <query>",
  "  - pa-ledger drilldown <sessionId>",
  "  - pa-ledger trails [--path <p>] [--task <id>]",
  "  - pa-ledger failures <query>",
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

export async function defaultPiSessionRunner(
  input: PiSessionRunInput,
): Promise<PiSessionRunOutput> {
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

  try {
    const fullPrompt = `${input.systemPromptGuidance}\n\n${input.prompt}`;
    await session.prompt(fullPrompt);
    const outputText = session.getLastAssistantText() ?? "";
    return {
      ok: true,
      summary: outputText.slice(0, 240) || `Pi session completed for ${input.taskId}`,
      outputText,
      verificationEvidence: outputText || "Pi agent session completed without error",
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      summary: `Pi session failed: ${msg}`,
      outputText: "",
      stderr: msg,
      verificationEvidence: msg,
    };
  } finally {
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
    const filePath = rawPath.includes(" -> ") ? rawPath.split(" -> ").pop()!.trim() : rawPath;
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
      customTools: this.customTools,
      signal: ctx.signal,
      onApprovalRequired: async (action) => {
        const res = await requestApprovalIfNeeded(ctx, action, this.approvalConfig);
        return res.approved;
      },
    });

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
