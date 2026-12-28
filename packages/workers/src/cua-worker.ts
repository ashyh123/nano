import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import { type WorkerDoneReceipt, WorkerDoneReceiptSchema, type WorkerTaskSpec } from "@pa/protocol";
import {
  type ApprovalPolicyConfig,
  detectDaemonSelfTermination,
  requestApprovalIfNeeded,
  type WorkerContext,
  type WorkerRunner,
} from "@pa/supervisor";
import type { WorkerDataBoundary } from "./data-boundary.js";
import {
  createAskRouterTool,
  createSubmitResultTool,
  defaultPiSessionRunner,
  evaluatePiBashToolCall,
  type PiSessionRunInput,
  type PiSessionRunner,
  type SubmittedPiResult,
  sliceTailLines,
} from "./pi-worker.js";
import { defaultExec, type ExecFn } from "./sedna-runner.js";

const MAX_OUTPUT_BUFFER_CHARS = 32_768;
const MAX_CUA_GUIDANCE_CHARS = 6_000;
const MAX_SKILL_MD_CHARS = 3_400;
const MAX_MACOS_MD_CHARS = 2_000;

export const DEFAULT_CUA_SKILL_DIR = path.join(os.homedir(), ".agents", "skills", "cua-driver");

export const DEFAULT_CUA_GUIDANCE = [
  "CUA Desktop Automation Guidance (cua-driver):",
  "1. Always follow the snapshot-before-action invariant: capture a fresh accessibility tree snapshot (`cua-driver snapshot`) before acting on any native GUI control.",
  "2. Act through snapshot-bound element tokens, native menu paths, exact window geometry, or pixel coordinates only after inspecting the current snapshot, and verify the postcondition from fresh state.",
  "3. On macOS, avoid focus-stealing commands (`open`, `osascript`, `cliclick`) when `cua-driver` provides the typed/background route.",
  "4. Safety: never terminate `pa-daemon`, and obtain explicit user approval before external messaging, payments/checkout, or destructive deletions.",
  "5. Before finishing, call `submit_result` with accurate `status`, `summary`, `verificationPassed`, and `verificationEvidence`.",
  '6. If screenshots should be shown to the user, include their local absolute paths in `submit_result.artifacts` with `kind: "screenshot"`.',
].join("\n");

const CUA_GUIDANCE_HEADER = "CUA Desktop Automation Guidance (loaded from cua-driver skill):";
const CUA_GUIDANCE_FOOTER = [
  "Safety & Completion:",
  "- Follow the snapshot-before-action invariant and verify every GUI action from fresh state.",
  "- Never terminate `pa-daemon`; require approval for external messaging, payments/checkout, or destructive deletions.",
  "- Before finishing, call `submit_result` with accurate `status`, `summary`, `verificationPassed`, and `verificationEvidence`.",
  '- If screenshots should be shown to the user, include their local absolute paths in `submit_result.artifacts` with `kind: "screenshot"`.',
].join("\n");

interface CuaHighRiskMatch {
  kind: "external_send" | "bash";
  summary: string;
  reason: string;
}

const CUA_HIGH_RISK_RULES: Array<{
  pattern: RegExp;
  kind: "external_send" | "bash";
  summary: string;
  reason: string;
}> = [
  {
    pattern:
      /(发送消息|发微信|发飞书|发邮件|发送邮件|群发|\bsend\s+(?:message|email|tweet|post)\b)/i,
    kind: "external_send",
    summary: "CUA external messaging action",
    reason: "External messaging action requires approval",
  },
  {
    pattern: /(支付|付款|转账|提交订单|\b(?:checkout|payment|submit\s+payment)\b)/i,
    kind: "external_send",
    summary: "CUA payment or checkout action",
    reason: "Payment or checkout action requires approval",
  },
  {
    pattern:
      /(\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\b|删除文件|删除账号|注销账号|\bdelete\s+account\b)/i,
    kind: "bash",
    summary: "CUA destructive delete action",
    reason: "Destructive delete action requires approval",
  },
];

function detectCuaHighRiskAction(text: string): CuaHighRiskMatch | undefined {
  for (const rule of CUA_HIGH_RISK_RULES) {
    if (rule.pattern.test(text)) {
      return {
        kind: rule.kind,
        summary: rule.summary,
        reason: rule.reason,
      };
    }
  }
  return undefined;
}

function stripYamlFrontmatter(markdown: string): string {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  if (!match) {
    return markdown.trim();
  }
  return markdown.slice(match[0].length).trim();
}

function readSkillFileExcerpt(filePath: string, maxChars: number): string | undefined {
  if (maxChars <= 0) {
    return undefined;
  }
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const cleaned = stripYamlFrontmatter(raw);
    if (!cleaned) {
      return undefined;
    }
    if (cleaned.length <= maxChars) {
      return cleaned;
    }
    return `${cleaned.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
  } catch {
    return undefined;
  }
}

export function loadCuaDriverGuidance(skillDir: string = DEFAULT_CUA_SKILL_DIR): string {
  const skillExcerpt = readSkillFileExcerpt(path.join(skillDir, "SKILL.md"), MAX_SKILL_MD_CHARS);
  const macosExcerpt = readSkillFileExcerpt(path.join(skillDir, "MACOS.md"), MAX_MACOS_MD_CHARS);

  if (!skillExcerpt && !macosExcerpt) {
    return DEFAULT_CUA_GUIDANCE;
  }

  const sections: string[] = [CUA_GUIDANCE_HEADER];
  if (skillExcerpt) {
    sections.push(`## SKILL.md\n${skillExcerpt}`);
  }
  if (macosExcerpt) {
    sections.push(`## MACOS.md\n${macosExcerpt}`);
  }
  sections.push(CUA_GUIDANCE_FOOTER);

  const combined = sections.join("\n\n");
  if (combined.length <= MAX_CUA_GUIDANCE_CHARS) {
    return combined;
  }

  const reserve = CUA_GUIDANCE_HEADER.length + CUA_GUIDANCE_FOOTER.length + 4;
  const availableForBody = Math.max(0, MAX_CUA_GUIDANCE_CHARS - reserve);
  const body = sections.slice(1, -1).join("\n\n");
  const truncatedBody =
    body.length <= availableForBody
      ? body
      : `${body.slice(0, Math.max(0, availableForBody - 3)).trimEnd()}...`;

  return [CUA_GUIDANCE_HEADER, truncatedBody, CUA_GUIDANCE_FOOTER]
    .filter((part) => part.length > 0)
    .join("\n\n")
    .slice(0, MAX_CUA_GUIDANCE_CHARS);
}

export async function evaluateCuaBashToolCall(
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

  const highRisk = detectCuaHighRiskAction(command);
  if (highRisk) {
    if (onApprovalRequired) {
      const approved = await onApprovalRequired({
        kind: highRisk.kind,
        summary: highRisk.summary,
        detail: command,
      });
      if (!approved) {
        return {
          block: true,
          reason: `${highRisk.reason} (denied by user approval policy)`,
        };
      }
    }
    return undefined;
  }

  return await evaluatePiBashToolCall(command, onApprovalRequired);
}

export interface CuaWorkerOptions {
  sessionRunner?: PiSessionRunner;
  exec?: ExecFn;
  customTools?: ToolDefinition[];
  approvalConfig?: ApprovalPolicyConfig;
  skillDir?: string;
  sessionDir?: string;
  maxSubmitResultReminders?: number;
  softRequestBudget?: number;
  dataBoundary?: WorkerDataBoundary;
}

export class CuaWorker implements WorkerRunner {
  readonly workerKind = "cua" as const;
  private readonly sessionRunner: PiSessionRunner;
  readonly exec: ExecFn;
  private readonly customTools?: ToolDefinition[];
  private readonly approvalConfig?: ApprovalPolicyConfig;
  private readonly skillDir: string;
  private readonly sessionDir?: string;
  private readonly maxSubmitResultReminders?: number;
  private readonly softRequestBudget?: number;
  private readonly dataBoundary?: WorkerDataBoundary;

  constructor(options: CuaWorkerOptions = {}) {
    this.sessionRunner = options.sessionRunner ?? defaultPiSessionRunner;
    this.exec = options.exec ?? defaultExec;
    this.customTools = options.customTools;
    this.approvalConfig = options.approvalConfig;
    this.skillDir = options.skillDir ?? DEFAULT_CUA_SKILL_DIR;
    this.sessionDir = options.sessionDir;
    this.maxSubmitResultReminders = options.maxSubmitResultReminders;
    this.softRequestBudget = options.softRequestBudget;
    this.dataBoundary = options.dataBoundary;
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt> {
    const cwd = spec.cwd ?? ctx.worktreePath ?? process.cwd();
    ctx.emitState("starting", `Starting CUA worker in ${cwd}`);

    const preRisk = detectCuaHighRiskAction(`${spec.goal}\n${spec.instructions}`);
    const preApproval = await requestApprovalIfNeeded(
      ctx,
      {
        kind: preRisk?.kind ?? "bash",
        summary: preRisk ? `${preRisk.summary}: ${spec.goal}` : spec.goal,
        detail: spec.instructions,
      },
      this.approvalConfig,
    );
    if (!preApproval.approved) {
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "cua",
        status: "failed",
        summary: `CUA task denied by approval policy: ${spec.goal}`,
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

    const systemPromptGuidance = loadCuaDriverGuidance(this.skillDir);
    const prompt = [
      `Task ID: ${spec.taskId}`,
      `Goal: ${spec.goal}`,
      `Instructions:\n${spec.instructions}`,
    ].join("\n\n");

    ctx.emitState("running", `Executing CUA agent session for ${spec.taskId}`);
    const runOutput = await this.sessionRunner({
      taskId: spec.taskId,
      cwd,
      prompt,
      systemPromptGuidance,
      ...(this.sessionDir ? { sessionDir: this.sessionDir } : {}),
      customTools,
      ...(this.dataBoundary ? { dataBoundary: this.dataBoundary } : {}),
      signal: ctx.signal,
      bashToolEvaluator: evaluateCuaBashToolCall,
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

    ctx.emitState("verifying", `Finalizing CUA task ${spec.taskId}`);

    const effectiveSubmitted = !ctx.signal.aborted ? submittedResult : undefined;
    if (effectiveSubmitted) {
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "cua",
        status: effectiveSubmitted.status,
        summary: effectiveSubmitted.summary,
        artifacts: effectiveSubmitted.artifacts ?? [],
        verification: {
          passed: effectiveSubmitted.verificationPassed,
          evidence: effectiveSubmitted.verificationEvidence,
        },
        fileTrails: [],
        ...(runOutput.ledgerSessionId ? { ledgerSessionId: runOutput.ledgerSessionId } : {}),
        ...(runOutput.telemetry ? { telemetry: runOutput.telemetry } : {}),
        nextActions: effectiveSubmitted.nextActions ?? runOutput.nextActions ?? [],
      });
    }

    return WorkerDoneReceiptSchema.parse({
      taskId: spec.taskId,
      workerKind: "cua",
      status: runOutput.ok ? "completed" : "failed",
      summary: runOutput.summary,
      artifacts: runOutput.artifacts ?? [],
      verification: {
        passed: runOutput.ok,
        evidence:
          runOutput.verificationEvidence ??
          (runOutput.ok
            ? runOutput.outputText || "CUA worker completed"
            : runOutput.stderr || "CUA worker failed"),
      },
      fileTrails: [],
      ...(runOutput.ledgerSessionId ? { ledgerSessionId: runOutput.ledgerSessionId } : {}),
      ...(runOutput.telemetry ? { telemetry: runOutput.telemetry } : {}),
      nextActions: runOutput.nextActions ?? (runOutput.ok ? [] : ["Inspect CUA worker output"]),
    });
  }
}
