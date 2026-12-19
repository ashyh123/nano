import {
  type HerdrAgentKind,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerTaskSpec,
} from "@pa/protocol";
import { HerdrAdapter, type WorkerContext, type WorkerRunner } from "@pa/supervisor";
import { collectGitFileTrails, PA_LEDGER_GUIDANCE, sliceTailLines } from "./pi-worker.js";
import { defaultExec, type ExecFn } from "./sedna-runner.js";

export interface HerdrAgentWorkerOptions {
  herdr?: HerdrAdapter;
  exec?: ExecFn;
  defaultAgent?: HerdrAgentKind;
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

  constructor(options: HerdrAgentWorkerOptions = {}) {
    this.herdr = options.herdr ?? new HerdrAdapter();
    this.exec = options.exec ?? defaultExec;
    this.defaultAgent = options.defaultAgent ?? "codex";
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt> {
    const agentKind: HerdrAgentKind = spec.herdrAgent ?? this.defaultAgent;
    const workdir = ctx.worktreePath ?? spec.cwd ?? process.cwd();
    const agentName = sanitizeAgentName(spec.taskId, agentKind);

    ctx.emitState("starting", `Checking Herdr runtime for ${agentKind} (${workdir})`);

    const available = await this.herdr.isAvailable();
    if (!available) {
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "herdr",
        status: "failed",
        summary: `Herdr runtime is not active (requires running inside a Herdr pane with HERDR_ENV=1) for ${agentKind}`,
        artifacts: [],
        verification: {
          passed: false,
          evidence:
            "HerdrAdapter.isAvailable() returned false. Launch `herdr` and run inside a Herdr pane.",
        },
        fileTrails: [],
        nextActions: [
          `Start a Herdr session via \`herdr\`, then dispatch \`${agentKind}\` from inside it.`,
        ],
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
      paneId = await this.herdr.splitPane({ cwd: workdir, direction: "right" });
      ctx.emitState("running", `Starting ${agentKind} agent "${agentName}" in pane ${paneId}`);

      await this.herdr.startAgent(agentName, agentKind, paneId);
      active = true;
      ctx.onSteeringMessage(async (msg) => {
        if (!active) return;
        await this.herdr.promptAgent(agentName, msg.text);
      });
      const promptText = `${PA_LEDGER_GUIDANCE}\n\nGoal: ${spec.goal}\n\nInstructions:\n${spec.instructions}`;

      let promptOutput = await this.herdr.promptAgent(
        agentName,
        promptText,
        spec.timeoutMs ?? 120_000,
      );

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
      const fileTrails = await collectGitFileTrails(workdir, this.exec);

      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "herdr",
        status: "completed",
        summary: `${agentKind} (${agentName}) completed: ${spec.goal}`,
        artifacts: [
          ...(ctx.worktreePath
            ? [
                {
                  kind: "git_branch" as const,
                  location: ctx.worktreePath,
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
        nextActions: [],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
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
        fileTrails: await collectGitFileTrails(workdir, this.exec),
        nextActions: [`Check Herdr pane ${paneId || "(unallocated)"} and retry.`],
      });
    } finally {
      active = false;
    }
  }
}
