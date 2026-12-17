import { type WorkerDoneReceipt, WorkerDoneReceiptSchema, type WorkerTaskSpec } from "@pa/protocol";
import type { WorkerContext, WorkerRunner } from "@pa/supervisor";
import { type SednaHandoffPayload, SednaRunner, type SednaRunResult } from "./sedna-runner.js";

export interface SednaWorkerOptions {
  runner?: SednaRunner;
  scriptBuilder?: (spec: WorkerTaskSpec) => string;
  verifyScriptBuilder?: (
    spec: WorkerTaskSpec,
    resumePayload: unknown,
    handOff: SednaHandoffPayload,
  ) => string;
}

function defaultVerifyScript(): string {
  return [
    `(async () => {`,
    `  if (typeof orbit !== "undefined" && typeof orbit.waitForControl === "function") {`,
    `    await orbit.waitForControl({ timeoutMs: 30000 });`,
    `  }`,
    `  return { resumed: true, verified: true };`,
    `})()`,
  ].join("\n");
}

function summarizeRunResult(result: SednaRunResult): string {
  if (result.value !== undefined) {
    return typeof result.value === "string" ? result.value : JSON.stringify(result.value);
  }
  if (result.stdout.trim().length > 0) {
    return result.stdout.trim();
  }
  return result.stderr.trim() || `exitCode=${result.exitCode}`;
}

export class SednaWorker implements WorkerRunner {
  readonly workerKind = "sedna" as const;
  private readonly runner: SednaRunner;
  private readonly scriptBuilder?: (spec: WorkerTaskSpec) => string;
  private readonly verifyScriptBuilder?: (
    spec: WorkerTaskSpec,
    resumePayload: unknown,
    handOff: SednaHandoffPayload,
  ) => string;

  constructor(options: SednaWorkerOptions = {}) {
    this.runner = options.runner ?? new SednaRunner();
    this.scriptBuilder = options.scriptBuilder;
    this.verifyScriptBuilder = options.verifyScriptBuilder;
  }

  private buildScript(spec: WorkerTaskSpec): string {
    const fromMeta = spec.metadata?.sednaScript;
    if (typeof fromMeta === "string" && fromMeta.trim().length > 0) {
      return fromMeta;
    }
    if (this.scriptBuilder) {
      return this.scriptBuilder(spec);
    }
    return spec.instructions;
  }

  private buildVerifyScript(
    spec: WorkerTaskSpec,
    resumePayload: unknown,
    handOff: SednaHandoffPayload,
  ): string {
    const fromMeta = spec.metadata?.verifyScript;
    if (typeof fromMeta === "string" && fromMeta.trim().length > 0) {
      return fromMeta;
    }
    if (this.verifyScriptBuilder) {
      return this.verifyScriptBuilder(spec, resumePayload, handOff);
    }
    return defaultVerifyScript();
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt> {
    const sessionId = ctx.sednaSessionId ?? spec.sednaSessionId ?? `pa-${spec.taskId}`;

    ctx.emitState("starting", `Initializing Sedna session ${sessionId}`);

    const script = this.buildScript(spec);
    ctx.emitState("running", `Executing Sedna workflow in session ${sessionId}`);

    const initial = await this.runner.run(sessionId, script, {
      timeoutMs: spec.timeoutMs,
      signal: ctx.signal,
    });

    if (initial.handOff) {
      const spaceId = initial.handOff.spaceId ?? spec.sednaSpace;
      ctx.emitBlock({
        blockKind: "sedna_handoff",
        reason: initial.handOff.reason,
        ...(spaceId !== undefined ? { spaceId } : {}),
        ...(initial.handOff.tabId !== undefined ? { tabId: initial.handOff.tabId } : {}),
        resumeHint: initial.handOff.resumeHint,
      });

      const resumePayload = await ctx.waitForResume();
      ctx.emitState("resumed", `Resumed Sedna session ${sessionId} after human handoff`);
      ctx.emitState("verifying", `Running orbit.waitForControl verification in ${sessionId}`);

      const verifyScript = this.buildVerifyScript(spec, resumePayload, initial.handOff);
      const followUp = await this.runner.run(sessionId, verifyScript, {
        timeoutMs: spec.timeoutMs,
        signal: ctx.signal,
      });

      const evidence = summarizeRunResult(followUp);
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "sedna",
        status: followUp.ok ? "completed" : "failed",
        summary: followUp.ok
          ? `Sedna task completed after handoff in session ${sessionId}`
          : `Sedna follow-up verification failed in session ${sessionId}: ${evidence}`,
        artifacts: [
          {
            kind: "sedna_space",
            location: spaceId ?? sessionId,
            description: `Sedna isolated session ${sessionId}`,
          },
        ],
        verification: {
          passed: followUp.ok,
          evidence,
        },
        fileTrails: [],
        nextActions: followUp.ok ? [] : ["Inspect Sedna session logs and retry verification"],
      });
    }

    const evidence = summarizeRunResult(initial);
    return WorkerDoneReceiptSchema.parse({
      taskId: spec.taskId,
      workerKind: "sedna",
      status: initial.ok ? "completed" : "failed",
      summary: initial.ok
        ? `Sedna task completed in session ${sessionId}`
        : `Sedna task failed in session ${sessionId}: ${evidence}`,
      artifacts: [
        {
          kind: "sedna_space",
          location: spec.sednaSpace ?? sessionId,
          description: `Sedna isolated session ${sessionId}`,
        },
      ],
      verification: {
        passed: initial.ok,
        evidence,
      },
      fileTrails: [],
      nextActions: initial.ok ? [] : ["Check Sedna status and stderr"],
    });
  }
}
