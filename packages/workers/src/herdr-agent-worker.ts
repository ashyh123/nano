import {
  type HerdrAgentKind,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerTaskSpec,
} from "@pa/protocol";
import { HerdrAdapter, type WorkerContext, type WorkerRunner } from "@pa/supervisor";
import {
  collectGitFileTrails,
  collectGitWorktreeSummary,
  getWorktreeContextFields,
  PA_LEDGER_GUIDANCE,
  sliceTailLines,
} from "./pi-worker.js";
import { defaultExec, type ExecFn } from "./sedna-runner.js";

const DEFAULT_PROGRESS_POLL_MS = 2_000;

export const DEFAULT_HERDR_AGENT_ARGS: Partial<Record<HerdrAgentKind, string[]>> = {
  agy: ["--dangerously-skip-permissions"],
  devin: ["--permission-mode", "autonomous", "--sandbox"],
  codex: ["--ask-for-approval", "never", "--sandbox", "workspace-write"],
  gemini: ["--skip-trust", "--approval-mode", "yolo"],
};

type HerdrContextExt = WorkerContext & {
  resolvedHerdrAgent?: HerdrAgentKind;
  herdrOverflowFrom?: HerdrAgentKind;
  herdrOverflowReason?: "busy" | "cooldown";
};

export interface HerdrAgentWorkerOptions {
  herdr?: HerdrAdapter;
  exec?: ExecFn;
  defaultAgent?: HerdrAgentKind;
  progressPollMs?: number;
}

function splitOutputLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function diffHerdrOutput(previous: string, current: string): string {
  if (!current || current === previous) {
    return "";
  }
  if (!previous) {
    return current.trim();
  }
  if (current.startsWith(previous)) {
    return current.slice(previous.length).trim();
  }
  const prevLines = splitOutputLines(previous);
  const currLines = splitOutputLines(current);
  const maxOverlap = Math.min(prevLines.length, currLines.length);
  for (let overlap = maxOverlap; overlap > 0; overlap--) {
    let matched = true;
    for (let i = 0; i < overlap; i++) {
      if (prevLines[prevLines.length - overlap + i] !== currLines[i]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return currLines.slice(overlap).join("\n").trim();
    }
  }
  return current.trim();
}

function sanitizeAgentName(taskId: string, kind: HerdrAgentKind): string {
  const cleaned = taskId
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/^-+/, "");
  const raw = `pa-${kind}-${cleaned || "task"}`;
  return raw.slice(0, 32);
}

export class HerdrAgentWorker implements WorkerRunner {
  private readonly herdr: HerdrAdapter;
  private readonly exec: ExecFn;
  private readonly defaultAgent: HerdrAgentKind;
  private readonly progressPollMs: number;

  constructor(options: HerdrAgentWorkerOptions = {}) {
    this.herdr = options.herdr ?? new HerdrAdapter();
    this.exec = options.exec ?? defaultExec;
    this.defaultAgent = options.defaultAgent ?? "agy";
    this.progressPollMs = options.progressPollMs ?? DEFAULT_PROGRESS_POLL_MS;
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt> {
    const ctxExt: HerdrContextExt = ctx;
    const agentKind: HerdrAgentKind =
      ctxExt.resolvedHerdrAgent ??
      (spec.herdrAgent && spec.herdrAgent !== "auto" ? spec.herdrAgent : this.defaultAgent);
    const herdrReceiptFields = {
      herdrAgent: agentKind,
      ...(ctxExt.herdrOverflowFrom ? { herdrOverflowFrom: ctxExt.herdrOverflowFrom } : {}),
      ...(ctxExt.herdrOverflowReason ? { herdrOverflowReason: ctxExt.herdrOverflowReason } : {}),
    };
    const { worktreePath, worktreeBranch, worktreeBaseRef } = getWorktreeContextFields(ctx);
    const workdir = worktreePath ?? spec.cwd ?? process.cwd();
    const agentName = sanitizeAgentName(spec.taskId, agentKind);

    ctx.emitState("starting", `Checking Herdr runtime for ${agentKind} (${workdir})`);

    const available = await this.herdr.isAvailable();
    if (!available) {
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "herdr",
        status: "failed",
        summary: `Herdr server is not running for ${agentKind}`,
        artifacts: [],
        verification: {
          passed: false,
          evidence:
            "HerdrAdapter.isAvailable() returned false. Start the headless server via `herdr server` (or launch `herdr`).",
        },
        fileTrails: [],
        ...herdrReceiptFields,
        nextActions: [`Start Herdr via \`herdr server\`, then retry dispatching \`${agentKind}\`.`],
      });
    }

    let paneId = "";
    let active = false;
    ctx.registerInspector(async (tailLines) => {
      if (!paneId) return "";
      const output = await this.herdr.readAgent(agentName);
      return sliceTailLines(output, tailLines);
    });
    try {
      paneId = await this.herdr.splitPane({ cwd: workdir, direction: "right", label: agentName });
      ctx.emitState("running", `Starting ${agentKind} agent "${agentName}" in pane ${paneId}`);

      const agentArgs = DEFAULT_HERDR_AGENT_ARGS[agentKind];
      await this.herdr.startAgent(agentName, agentKind, paneId, 30_000, agentArgs);
      active = true;
      ctx.onSteeringMessage(async (msg) => {
        if (!active) return;
        await this.herdr.promptAgent(agentName, msg.text);
      });
      const promptText = `${PA_LEDGER_GUIDANCE}\n\nGoal: ${spec.goal}\n\nInstructions:\n${spec.instructions}`;

      let promptOutput: string;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let polling = false;
      let pollStopped = false;
      let lastSnapshot = "";
      if (this.progressPollMs > 0) {
        pollTimer = setInterval(() => {
          if (polling || pollStopped) return;
          polling = true;
          void this.herdr
            .readAgent(agentName)
            .then((snapshot) => {
              if (pollStopped || !snapshot) return;
              const delta = diffHerdrOutput(lastSnapshot, snapshot);
              lastSnapshot = snapshot;
              if (delta.length > 0) {
                ctx.emitProgress("output", delta);
              }
            })
            .catch(() => {
              // Best-effort live progress polling.
            })
            .finally(() => {
              polling = false;
            });
        }, this.progressPollMs);
        pollTimer.unref?.();
      }
      try {
        promptOutput = await this.herdr.promptAgent(
          agentName,
          promptText,
          spec.timeoutMs ?? 120_000,
        );
      } finally {
        pollStopped = true;
        if (pollTimer !== undefined) {
          clearInterval(pollTimer);
          pollTimer = undefined;
        }
      }

      if (/\bblocked\b/i.test(promptOutput)) {
        ctx.emitBlock({
          blockKind: "herdr_blocked",
          reason: `${agentKind} agent "${agentName}" is waiting for user approval or input in pane ${paneId}`,
          paneId,
          resumeHint: `Inspect Herdr pane ${paneId}, resolve the prompt, then run /resume ${spec.taskId}`,
        });
        await ctx.waitForResume();
        promptOutput = await this.herdr.readAgent(agentName);
      } else {
        const readOut = await this.herdr.readAgent(agentName).catch(() => "");
        if (readOut.trim().length > 0) {
          promptOutput = readOut;
        }
      }

      ctx.emitState("verifying", `Collecting git trails after ${agentKind} execution`);
      const fileTrails = await collectGitFileTrails(workdir, this.exec, worktreeBaseRef);
      const worktreeSummary = worktreePath
        ? await collectGitWorktreeSummary(worktreePath, this.exec, {
            branch: worktreeBranch,
            baseRef: worktreeBaseRef,
          })
        : undefined;
      const branchName = worktreePath
        ? worktreeSummary
          ? worktreeSummary.branch
          : worktreeBranch
        : undefined;

      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "herdr",
        status: "completed",
        summary: `${agentKind} (${agentName}) completed: ${spec.goal}`,
        artifacts: [
          ...(branchName
            ? [
                {
                  kind: "git_branch" as const,
                  location: branchName,
                  description: `Isolated worktree for ${agentKind}`,
                },
              ]
            : []),
        ],
        verification: {
          passed: true,
          evidence:
            promptOutput.trim().slice(0, 500) || `Herdr ${agentKind} completed in pane ${paneId}`,
        },
        fileTrails,
        ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
        ...herdrReceiptFields,
        nextActions: [],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const fileTrails = await collectGitFileTrails(workdir, this.exec, worktreeBaseRef);
      const worktreeSummary = worktreePath
        ? await collectGitWorktreeSummary(worktreePath, this.exec, {
            branch: worktreeBranch,
            baseRef: worktreeBaseRef,
          })
        : undefined;
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "herdr",
        status: "failed",
        summary: `${agentKind} execution failed: ${msg}`,
        artifacts: [],
        verification: {
          passed: false,
          evidence: msg,
        },
        fileTrails,
        ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
        ...herdrReceiptFields,
        nextActions: [`Check Herdr pane ${paneId || "(unallocated)"} and retry.`],
      });
    } finally {
      active = false;
    }
  }
}
