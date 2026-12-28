import { execFile, spawn } from "node:child_process";
import { type WorkerDoneReceipt, WorkerDoneReceiptSchema, type WorkerTaskSpec } from "@pa/protocol";
import {
  type ApprovalPolicyConfig,
  detectDaemonSelfTermination,
  requestApprovalIfNeeded,
  type WorkerContext,
  type WorkerRunner,
} from "@pa/supervisor";
import {
  applyLedgerEnv,
  createWorkerDataBoundary,
  type WorkerDataBoundary,
} from "./data-boundary.js";
import { DEFAULT_SPILL_THRESHOLD_BYTES, OutputCapture } from "./output-capture.js";
import { collectGitFileTrails } from "./pi-worker.js";
import { createProgressBuffer, OUTPUT_FLUSH_CHARS } from "./progress.js";
import { defaultExec, type ExecFn } from "./sedna-runner.js";
import {
  buildSanitizedWorkerEnv,
  resolveWorkerSandboxMode,
  wrapCommandWithSeatbelt,
} from "./worker-sandbox.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const SIGKILL_GRACE_MS = 3_000;
const EXEC_FILE_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const EVIDENCE_MAX_CHARS = 16_000;

export interface HeadlessWorkerOptions {
  exec?: ExecFn;
  approvalConfig?: ApprovalPolicyConfig;
  defaultTimeoutMs?: number;
  maxOutputChars?: number;
  spillThresholdBytes?: number;
  artifactDir?: string;
  dataBoundary?: WorkerDataBoundary;
}

interface ParsedCommandSpec {
  command: string;
  args?: string[];
}

interface CommandRunResult {
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
}

function parseCommandSpec(spec: WorkerTaskSpec): ParsedCommandSpec {
  const rawCommand = spec.metadata?.command;
  const command =
    typeof rawCommand === "string" && rawCommand.trim().length > 0
      ? rawCommand.trim()
      : spec.instructions.trim();

  const rawArgs = spec.metadata?.args;
  if (Array.isArray(rawArgs) && rawArgs.every((item): item is string => typeof item === "string")) {
    return { command, args: rawArgs };
  }
  return { command };
}

function formatApprovalDetail(spec: ParsedCommandSpec): string {
  if (spec.args && spec.args.length > 0) {
    return `${spec.command} ${spec.args.join(" ")}`;
  }
  return spec.command;
}

function runWithExecFile(
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    signal: AbortSignal;
    boundary: WorkerDataBoundary;
    onChunk: (chunk: string) => void;
    hasOutput: () => boolean;
  },
): Promise<CommandRunResult> {
  if (options.signal.aborted) {
    options.onChunk("Command aborted before execution.\n");
    return Promise.resolve({ exitCode: 130, timedOut: false, aborted: true });
  }

  return new Promise((resolve) => {
    const wrapped = wrapCommandWithSeatbelt(command, args, {
      workdir: options.cwd,
      mode: resolveWorkerSandboxMode(),
      boundary: options.boundary,
    });
    const child = execFile(
      wrapped.command,
      wrapped.args,
      {
        cwd: options.cwd,
        env: applyLedgerEnv(
          buildSanitizedWorkerEnv(process.env, { stripLlmKeys: true }),
          options.boundary,
        ),
        timeout: options.timeoutMs,
        signal: options.signal,
        maxBuffer: EXEC_FILE_MAX_BUFFER_BYTES,
      },
      (err, stdout, stderr) => {
        if (!options.hasOutput()) {
          if (stdout) options.onChunk(stdout);
          if (stderr) options.onChunk(stderr);
        }

        if (!err) {
          resolve({ exitCode: 0, timedOut: false, aborted: false });
          return;
        }

        const errWithMeta = err as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: NodeJS.Signals | null;
        };
        const aborted = options.signal.aborted || errWithMeta.code === "ABORT_ERR";
        const timedOut = !aborted && Boolean(errWithMeta.killed);
        const exitCode = aborted
          ? 130
          : timedOut
            ? 124
            : typeof errWithMeta.code === "number"
              ? errWithMeta.code
              : 1;

        if (!options.hasOutput() && err.message) {
          options.onChunk(`${err.message}\n`);
        } else if (timedOut) {
          options.onChunk(`\nCommand timed out after ${options.timeoutMs}ms.\n`);
        } else if (aborted) {
          options.onChunk("\nCommand aborted.\n");
        }

        resolve({ exitCode, timedOut, aborted });
      },
    );

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => options.onChunk(chunk));
    child.stderr?.on("data", (chunk: string) => options.onChunk(chunk));
  });
}

function runWithShellSpawn(
  command: string,
  options: {
    cwd: string;
    timeoutMs: number;
    signal: AbortSignal;
    boundary: WorkerDataBoundary;
    onChunk: (chunk: string) => void;
  },
): Promise<CommandRunResult> {
  if (options.signal.aborted) {
    options.onChunk("Command aborted before execution.\n");
    return Promise.resolve({ exitCode: 130, timedOut: false, aborted: true });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const mode = resolveWorkerSandboxMode();
    const env = applyLedgerEnv(
      buildSanitizedWorkerEnv(process.env, { stripLlmKeys: true }),
      options.boundary,
    );
    const wrapped =
      mode !== "off"
        ? wrapCommandWithSeatbelt("/bin/sh", ["-c", command], {
            workdir: options.cwd,
            mode,
            boundary: options.boundary,
          })
        : undefined;
    const child = wrapped?.sandboxed
      ? spawn(wrapped.command, wrapped.args, {
          cwd: options.cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn(command, {
          cwd: options.cwd,
          env,
          shell: true,
          stdio: ["ignore", "pipe", "pipe"],
        });

    const clearKillTimer = (): void => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const scheduleSigkill = (): void => {
      if (killTimer || settled) return;
      killTimer = setTimeout(() => {
        killTimer = undefined;
        if (!settled && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, SIGKILL_GRACE_MS);
      killTimer.unref();
    };

    const onAbort = (): void => {
      aborted = true;
      child.kill("SIGTERM");
      scheduleSigkill();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      scheduleSigkill();
    }, options.timeoutMs);

    const finalize = (result: CommandRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearKillTimer();
      options.signal.removeEventListener("abort", onAbort);
      resolve(result);
    };

    options.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => options.onChunk(chunk));
    child.stderr.on("data", (chunk: string) => options.onChunk(chunk));

    child.on("exit", () => {
      clearKillTimer();
    });

    child.on("error", (err) => {
      options.onChunk(`${err.message}\n`);
      finalize({ exitCode: 1, timedOut, aborted });
    });

    child.on("close", (code) => {
      if (timedOut) {
        options.onChunk(`\nCommand timed out after ${options.timeoutMs}ms.\n`);
        finalize({ exitCode: 124, timedOut: true, aborted: false });
        return;
      }
      if (aborted) {
        options.onChunk("\nCommand aborted.\n");
        finalize({ exitCode: 130, timedOut: false, aborted: true });
        return;
      }
      finalize({ exitCode: code ?? 1, timedOut: false, aborted: false });
    });
  });
}

export class HeadlessWorker implements WorkerRunner {
  readonly workerKind = "headless" as const;
  private readonly exec: ExecFn;
  private readonly approvalConfig?: ApprovalPolicyConfig;
  private readonly defaultTimeoutMs: number;
  private readonly spillThresholdBytes: number;
  private readonly artifactDir?: string;
  private readonly dataBoundary: WorkerDataBoundary;

  constructor(options: HeadlessWorkerOptions = {}) {
    this.exec = options.exec ?? defaultExec;
    this.approvalConfig = options.approvalConfig;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.spillThresholdBytes =
      options.spillThresholdBytes ?? options.maxOutputChars ?? DEFAULT_SPILL_THRESHOLD_BYTES;
    this.artifactDir = options.artifactDir;
    this.dataBoundary = options.dataBoundary ?? createWorkerDataBoundary();
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt> {
    const workdir = ctx.worktreePath ?? spec.cwd ?? process.cwd();
    const parsed = parseCommandSpec(spec);
    const timeoutMs = spec.timeoutMs ?? this.defaultTimeoutMs;

    const capture = new OutputCapture({
      taskId: spec.taskId,
      artifactDir: this.artifactDir ?? ctx.artifactDir,
      spillThresholdBytes: this.spillThresholdBytes,
    });
    const outputProgress = createProgressBuffer({
      kind: "output",
      emit: (kind, text) => ctx.emitProgress(kind, text),
      maxChars: OUTPUT_FLUSH_CHARS,
    });
    const appendOutput = (chunk: string): void => {
      if (!chunk) return;
      capture.append(chunk);
      outputProgress.push(chunk);
    };
    ctx.registerInspector((tailLines, query) => {
      if (query === undefined) {
        return capture.inspect({ tailLines }).text;
      }
      return capture.inspect(query);
    });

    if (!parsed.command) {
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "headless",
        status: "failed",
        summary: `Headless task missing command: ${spec.goal}`,
        artifacts: [],
        verification: {
          passed: false,
          evidence: "No command found in spec.metadata.command or spec.instructions",
        },
        fileTrails: [],
        nextActions: ["Provide a command in metadata.command or instructions."],
      });
    }

    const approvalDetail = formatApprovalDetail(parsed);
    const selfTerm = detectDaemonSelfTermination(approvalDetail);
    if (selfTerm.blocked) {
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "headless",
        status: "failed",
        summary: `Blocked self-termination of pa-daemon: ${spec.goal}`,
        artifacts: [],
        verification: {
          passed: false,
          evidence:
            selfTerm.reason ?? "Cannot kill or restart parent pa-daemon process from a worker.",
        },
        fileTrails: [],
        nextActions: [
          "Ask the user to restart pa-daemon externally instead of terminating the parent daemon from a worker.",
        ],
      });
    }

    ctx.emitState("starting", `Preparing headless command in ${workdir}`);

    const approval = await requestApprovalIfNeeded(
      ctx,
      {
        kind: "bash",
        summary: spec.goal,
        detail: approvalDetail,
      },
      this.approvalConfig,
    );
    if (!approval.approved) {
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "headless",
        status: "failed",
        summary: `Headless task denied by approval policy: ${spec.goal}`,
        artifacts: [],
        verification: {
          passed: false,
          evidence: "Action denied by user approval policy",
        },
        fileTrails: [],
        nextActions: ["Re-dispatch with explicit user approval if intended."],
      });
    }

    ctx.emitState("running", `Executing headless command for ${spec.taskId}`);
    let runResult: CommandRunResult;
    try {
      runResult = parsed.args
        ? await runWithExecFile(parsed.command, parsed.args, {
            cwd: workdir,
            timeoutMs,
            signal: ctx.signal,
            boundary: this.dataBoundary,
            onChunk: appendOutput,
            hasOutput: () => capture.hasOutput(),
          })
        : await runWithShellSpawn(parsed.command, {
            cwd: workdir,
            timeoutMs,
            signal: ctx.signal,
            boundary: this.dataBoundary,
            onChunk: appendOutput,
          });
    } finally {
      capture.close();
      outputProgress.flush();
      outputProgress.clearTimer();
    }

    ctx.emitState("verifying", `Collecting git file trails in ${workdir}`);
    const fileTrails = await collectGitFileTrails(workdir, this.exec);

    const passed = runResult.exitCode === 0;
    const summary = passed
      ? `Headless command completed (exit 0): ${spec.goal}`
      : runResult.timedOut
        ? `Headless command timed out after ${timeoutMs}ms: ${spec.goal}`
        : runResult.aborted
          ? `Headless command aborted: ${spec.goal}`
          : `Headless command failed (exit ${runResult.exitCode}): ${spec.goal}`;

    const captureMeta = capture.getMeta();
    const evidenceBudgetChars =
      !captureMeta.spilled && captureMeta.totalBytes <= DEFAULT_SPILL_THRESHOLD_BYTES
        ? captureMeta.totalChars
        : EVIDENCE_MAX_CHARS;
    const previewEvidence = capture.getPreview(evidenceBudgetChars).trimEnd();
    const evidence =
      previewEvidence ||
      (passed ? "Command exited with code 0" : `Command exited with code ${runResult.exitCode}`);

    const artifacts = fileTrails.map((trail) => ({
      kind: "file" as const,
      location: trail.path,
      description: `${trail.changeType}: ${trail.diffSummary}`,
    }));
    if (captureMeta.spilled && captureMeta.artifactPath) {
      artifacts.push({
        kind: "file" as const,
        location: captureMeta.artifactPath,
        description: capture.formatArtifactDescription(),
      });
    }

    return WorkerDoneReceiptSchema.parse({
      taskId: spec.taskId,
      workerKind: "headless",
      status: passed ? "completed" : "failed",
      summary,
      artifacts,
      verification: {
        passed,
        evidence,
      },
      fileTrails,
      nextActions: passed ? [] : ["Inspect headless command output and retry."],
    });
  }
}
