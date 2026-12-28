import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  type HerdrAgentKind,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerKind,
  type WorkerTaskSpec,
} from "@pa/protocol";
import { TernAdapter, type WorkerContext, type WorkerRunner } from "@pa/supervisor";
import {
  applyLedgerEnv,
  createWorkerDataBoundary,
  type WorkerDataBoundary,
} from "./data-boundary.js";
import {
  type BlockedConfirmationAction,
  DEFAULT_BLOCKED_CONFIRM_ACTIONS,
} from "./herdr-agent-worker.js";
import {
  collectGitFileTrails,
  collectGitWorktreeSummary,
  getWorktreeContextFields,
  PA_LEDGER_GUIDANCE,
  sliceTailLines,
} from "./pi-worker.js";
import { defaultExec, type ExecFn } from "./sedna-runner.js";
import { resolveWaitTimeoutFromEnv, splitOutputLines } from "./utils.js";
import {
  buildSanitizedWorkerEnv,
  buildTernSeatbeltProfile,
  resolveTernSandboxMode,
  type WorkerSandboxMode,
  wrapCommandWithSeatbelt,
} from "./worker-sandbox.js";

/** Default total wall-clock wait budget for a Tern agent session (30 minutes). */
export const DEFAULT_TERN_WAIT_TIMEOUT_MS = 30 * 60 * 1000;

/** Default per-slice timeout (seconds) for `tern wait --until exit`. */
export const DEFAULT_TERN_WAIT_SLICE_SEC = 30;

/** Default interval (ms) for polling `tern capture` for progress and confirmation dialogs. */
export const DEFAULT_TERN_PROGRESS_POLL_MS = 2_000;

/** Default grace period (ms) between `SIGTERM` and `SIGKILL` when stopping a direct child process. */
export const DEFAULT_DIRECT_KILL_GRACE_MS = 3_000;

/** Execution mode for `TernAgentWorker`. */
export type TernExecutionMode = "auto" | "tern" | "direct";

const CONFIRMATION_TAIL_LINES = 12;
const FINAL_OUTPUT_TAIL_LINES = 40;
const MAX_SESSION_NAME_LENGTH = 40;
const MAX_DIRECT_OUTPUT_BYTES = 64 * 1024;
const DIRECT_PROGRESS_FLUSH_MS = 150;

export function sanitizeTernSessionName(taskId: string, kind: HerdrAgentKind): string {
  const cleaned = taskId
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/^-+/, "");
  const raw = `pa-tern-${kind}-${cleaned || "task"}`;
  return raw.slice(0, MAX_SESSION_NAME_LENGTH);
}

export function buildTernAgentCommand(
  kind: HerdrAgentKind,
  prompt: string,
  opts?: { devinConfigPath?: string; extraArgs?: string[] },
): string[] {
  const extraArgs = opts?.extraArgs ?? [];
  const devinConfigPath = opts?.devinConfigPath?.trim();

  switch (kind) {
    case "agy":
      return ["agy", "--dangerously-skip-permissions", ...extraArgs, "--print", prompt];
    case "codex":
      return [
        "codex",
        "exec",
        "--dangerously-bypass-approvals-and-sandbox",
        "--skip-git-repo-check",
        ...extraArgs,
        prompt,
      ];
    case "devin":
      return [
        "devin",
        "--permission-mode",
        "dangerous",
        "--process-model",
        "in-process",
        ...(devinConfigPath ? ["--config", path.resolve(devinConfigPath)] : []),
        ...extraArgs,
        "-p",
        prompt,
      ];
    case "gemini":
      return ["gemini", "--skip-trust", "--approval-mode", "yolo", ...extraArgs, "-p", prompt];
    case "pi":
      return ["pi", ...extraArgs, "-p", prompt];
  }
}

export interface TernAgentWorkerOptions {
  tern?: TernAdapter;
  kind?: WorkerKind;
  exec?: ExecFn;
  defaultAgent?: HerdrAgentKind;
  executionMode?: TernExecutionMode;
  spawnFn?: typeof spawn;
  directKillGraceMs?: number;
  progressPollMs?: number;
  waitTimeoutMs?: number;
  waitSliceSeconds?: number;
  disableTsp?: boolean;
  devinConfigPath?: string;
  blockedConfirmActions?: BlockedConfirmationAction[];
  autoConfirmMaxAttempts?: number;
  sandboxMode?: WorkerSandboxMode;
  l0Dir?: string;
  sandboxExecBin?: string;
  dataBoundary?: WorkerDataBoundary;
}

function diffTernOutput(previous: string, current: string): string {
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

function resolveExecutionModeFromEnv(): TernExecutionMode {
  const raw = process.env.PA_TERN_EXECUTION_MODE?.trim().toLowerCase();
  if (raw === "auto" || raw === "tern" || raw === "direct") {
    return raw;
  }
  return "auto";
}

function appendRollingTailBytes(current: string, chunk: string, maxBytes: number): string {
  const combined = current + chunk;
  const buf = Buffer.from(combined, "utf8");
  if (buf.length <= maxBytes) {
    return combined;
  }
  let start = buf.length - maxBytes;
  // Avoid starting in the middle of a multi-byte UTF-8 sequence.
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf8");
}

function mapConfirmationKeysToInput(keys: string[]): string {
  return keys
    .map((key) => {
      switch (key.toLowerCase()) {
        case "enter":
        case "return":
          return "\n";
        case "esc":
        case "escape":
          return "\x1b";
        case "tab":
          return "\t";
        case "space":
          return " ";
        case "up":
          return "\x1b[A";
        case "down":
          return "\x1b[B";
        case "right":
          return "\x1b[C";
        case "left":
          return "\x1b[D";
        default:
          return key;
      }
    })
    .join("");
}

function formatSpawnError(err: Error, executable: string): string {
  if ("code" in err && err.code === "ENOENT") {
    return `CLI "${executable}" not found in PATH`;
  }
  return err.message;
}

type AbortRaceResult<T> = { aborted: true } | { aborted: false; value: T };

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => void,
): Promise<AbortRaceResult<T>> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  if (signal.aborted) {
    onAbort();
    void promise.catch(() => {});
    return { aborted: true };
  }

  let abortListener: (() => void) | undefined;
  const abortPromise = new Promise<{ aborted: true }>((resolve) => {
    abortListener = () => {
      onAbort();
      void promise.catch(() => {});
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", abortListener, { once: true });
  });

  try {
    return await Promise.race([
      promise.then((value) => ({ aborted: false as const, value })),
      abortPromise,
    ]);
  } finally {
    if (abortListener) {
      signal.removeEventListener("abort", abortListener);
    }
  }
}

export class TernAgentWorker implements WorkerRunner {
  readonly kind: WorkerKind;
  private readonly tern: TernAdapter;
  private readonly exec: ExecFn;
  private readonly defaultAgent: HerdrAgentKind;
  private readonly executionMode: TernExecutionMode;
  private readonly spawnFn: typeof spawn;
  private readonly directKillGraceMs: number;
  private readonly progressPollMs: number;
  private readonly waitTimeoutMs: number;
  private readonly waitSliceSeconds: number;
  private readonly disableTsp: boolean;
  private readonly devinConfigPath?: string;
  private readonly blockedConfirmActions: BlockedConfirmationAction[];
  private readonly autoConfirmMaxAttempts: number;
  private readonly sandboxMode?: WorkerSandboxMode;
  private readonly l0Dir?: string;
  private readonly sandboxExecBin?: string;
  private readonly dataBoundary: WorkerDataBoundary;

  constructor(options: TernAgentWorkerOptions = {}) {
    this.tern = options.tern ?? new TernAdapter();
    this.kind = options.kind ?? "herdr";
    this.exec = options.exec ?? defaultExec;
    this.defaultAgent = options.defaultAgent ?? "agy";
    this.executionMode = options.executionMode ?? resolveExecutionModeFromEnv();
    this.spawnFn = options.spawnFn ?? spawn;
    this.directKillGraceMs = options.directKillGraceMs ?? DEFAULT_DIRECT_KILL_GRACE_MS;
    this.progressPollMs = options.progressPollMs ?? DEFAULT_TERN_PROGRESS_POLL_MS;
    this.waitTimeoutMs =
      options.waitTimeoutMs ??
      resolveWaitTimeoutFromEnv("PA_TERN_WAIT_TIMEOUT_MS", DEFAULT_TERN_WAIT_TIMEOUT_MS);
    this.waitSliceSeconds = options.waitSliceSeconds ?? DEFAULT_TERN_WAIT_SLICE_SEC;
    this.disableTsp = options.disableTsp ?? true;
    this.devinConfigPath = (options.devinConfigPath ?? process.env.PA_HERDR_DEVIN_CONFIG)?.trim();
    this.blockedConfirmActions = options.blockedConfirmActions ?? DEFAULT_BLOCKED_CONFIRM_ACTIONS;
    this.autoConfirmMaxAttempts = options.autoConfirmMaxAttempts ?? 3;
    this.sandboxMode = options.sandboxMode;
    this.l0Dir = options.l0Dir;
    this.sandboxExecBin = options.sandboxExecBin;
    this.dataBoundary = options.dataBoundary ?? createWorkerDataBoundary();
  }

  private wrapCommandForExecution(
    command: readonly string[],
    spec: WorkerTaskSpec,
    workdir: string,
  ): string[] {
    if (command.length === 0) {
      return [];
    }
    const mode = this.sandboxMode ?? resolveTernSandboxMode(process.env, this.sandboxExecBin);
    if (mode === "off") {
      return [...command];
    }
    // Tern sessions do not inherit this process's environment, so set the variable inline.
    const ledgerDb = applyLedgerEnv({}, this.dataBoundary).PA_MEMORY_DB;
    const [executable = "", ...args] = ledgerDb
      ? ["/usr/bin/env", `PA_MEMORY_DB=${ledgerDb}`, ...command]
      : command;
    const metadataL0Dir =
      typeof spec.metadata?.l0Dir === "string" && spec.metadata.l0Dir.trim().length > 0
        ? spec.metadata.l0Dir.trim()
        : undefined;
    const effectiveL0Dir = this.l0Dir ?? metadataL0Dir ?? process.env.PA_L0_DIR?.trim();
    const profile = buildTernSeatbeltProfile({
      worktreePath: workdir,
      tmpDir: os.tmpdir(),
      ...(spec.repoRoot ? { repoRoot: spec.repoRoot } : {}),
      ...(effectiveL0Dir ? { l0Dir: effectiveL0Dir } : {}),
      boundary: this.dataBoundary,
    });
    const wrapped = wrapCommandWithSeatbelt(executable, args, {
      workdir,
      mode,
      profile,
      sandboxExecBin: this.sandboxExecBin,
    });
    return [wrapped.command, ...wrapped.args];
  }

  private matchConfirmationAction(output: string): BlockedConfirmationAction | undefined {
    if (!output) return undefined;
    const tail = sliceTailLines(output, CONFIRMATION_TAIL_LINES);
    return this.blockedConfirmActions.find((action) => action.pattern.test(tail));
  }

  private async finalizeReceipt(params: {
    spec: WorkerTaskSpec;
    ctx: WorkerContext;
    agentKind: HerdrAgentKind;
    workdir: string;
    worktreePath?: string;
    worktreeBranch?: string;
    worktreeBaseRef?: string;
    herdrReceiptFields: {
      herdrAgent: HerdrAgentKind;
      herdrOverflowFrom?: HerdrAgentKind;
      herdrOverflowReason?: "busy" | "cooldown";
    };
    passed: boolean;
    summary: string;
    evidence: string;
    nextActions: string[];
  }): Promise<WorkerDoneReceipt> {
    const {
      spec,
      ctx,
      agentKind,
      workdir,
      worktreePath,
      worktreeBranch,
      worktreeBaseRef,
      herdrReceiptFields,
      passed,
      summary,
      evidence,
      nextActions,
    } = params;

    ctx.emitState("verifying", `Collecting git trails after ${agentKind} execution`);
    const fileTrails = await collectGitFileTrails(workdir, this.exec, worktreeBaseRef).catch(
      () => [],
    );
    const worktreeSummary = worktreePath
      ? await collectGitWorktreeSummary(worktreePath, this.exec, {
          branch: worktreeBranch,
          baseRef: worktreeBaseRef,
        }).catch(() => undefined)
      : undefined;
    const branchName = worktreePath
      ? worktreeSummary
        ? worktreeSummary.branch
        : worktreeBranch
      : undefined;

    return WorkerDoneReceiptSchema.parse({
      taskId: spec.taskId,
      workerKind: this.kind,
      status: passed ? "completed" : "failed",
      summary,
      artifacts: passed
        ? [
            ...(branchName
              ? [
                  {
                    kind: "git_branch" as const,
                    location: branchName,
                    description: `Isolated worktree for ${agentKind}`,
                  },
                ]
              : []),
          ]
        : [],
      verification: {
        passed,
        evidence,
      },
      fileTrails,
      ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
      ...herdrReceiptFields,
      nextActions: passed ? [] : nextActions,
    });
  }

  private async executeDirect(params: {
    spec: WorkerTaskSpec;
    ctx: WorkerContext;
    agentKind: HerdrAgentKind;
    workdir: string;
    command: string[];
    worktreePath?: string;
    worktreeBranch?: string;
    worktreeBaseRef?: string;
    herdrReceiptFields: {
      herdrAgent: HerdrAgentKind;
      herdrOverflowFrom?: HerdrAgentKind;
      herdrOverflowReason?: "busy" | "cooldown";
    };
  }): Promise<WorkerDoneReceipt> {
    const {
      spec,
      ctx,
      agentKind,
      workdir,
      command,
      worktreePath,
      worktreeBranch,
      worktreeBaseRef,
      herdrReceiptFields,
    } = params;
    const wrappedCommand = this.wrapCommandForExecution(command, spec, workdir);
    const [executable = agentKind, ...args] = wrappedCommand;

    let capturedOutput = "";
    let pendingProgress = "";
    let confirmAttempts = 0;
    const autoConfirmed: string[] = [];
    let active = false;
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let terminationStarted = false;
    let exitCode: number | undefined;
    let exitSignal: NodeJS.Signals | undefined;
    let failureMessage: string | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let killGraceTimer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    let child: ReturnType<typeof spawn> | undefined;

    const flushProgress = (): void => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (pendingProgress.length > 0) {
        const batch = pendingProgress;
        pendingProgress = "";
        ctx.emitProgress("output", batch);
      }
    };

    const scheduleProgress = (chunk: string): void => {
      if (!chunk) return;
      pendingProgress += chunk;
      if (flushTimer === undefined) {
        flushTimer = setTimeout(flushProgress, DIRECT_PROGRESS_FLUSH_MS);
        flushTimer.unref?.();
      }
    };

    const terminateChild = (): void => {
      if (terminationStarted || settled || !child) {
        return;
      }
      terminationStarted = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Best-effort SIGTERM.
      }
      killGraceTimer = setTimeout(() => {
        if (!settled && child) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Best-effort SIGKILL.
          }
        }
      }, this.directKillGraceMs);
      killGraceTimer.unref?.();
    };

    ctx.registerInspector(async (tailLines) => sliceTailLines(capturedOutput, tailLines));

    if (ctx.signal?.aborted) {
      aborted = true;
      failureMessage = `${agentKind} direct process aborted`;
    } else {
      try {
        const spawned = this.spawnFn(executable, args, {
          cwd: workdir,
          env: applyLedgerEnv(
            buildSanitizedWorkerEnv(process.env, { stripLlmKeys: false }),
            this.dataBoundary,
          ),
          stdio: ["pipe", "pipe", "pipe"],
        });
        child = spawned;
        active = true;

        // Avoid crashing on EPIPE when the child closes stdin before a steering write completes.
        spawned.stdin?.on("error", () => {});

        ctx.onSteeringMessage(async (msg) => {
          if (!active || !spawned.stdin?.writable || spawned.stdin.destroyed) {
            return;
          }
          try {
            spawned.stdin.write(`${msg.text}\n`);
          } catch {
            // Best-effort live steering.
          }
        });

        const handleChunk = (rawChunk: Buffer | string): void => {
          const chunk = typeof rawChunk === "string" ? rawChunk : rawChunk.toString("utf8");
          if (!chunk) return;
          capturedOutput = appendRollingTailBytes(capturedOutput, chunk, MAX_DIRECT_OUTPUT_BYTES);
          scheduleProgress(chunk);

          if (confirmAttempts < this.autoConfirmMaxAttempts && spawned.stdin?.writable) {
            const action = this.matchConfirmationAction(
              sliceTailLines(capturedOutput, CONFIRMATION_TAIL_LINES),
            );
            if (action) {
              confirmAttempts += 1;
              autoConfirmed.push(action.name);
              try {
                spawned.stdin.write(mapConfirmationKeysToInput(action.keys));
              } catch {
                // Best-effort auto-confirmation.
              }
            }
          }
        };

        await new Promise<void>((resolve) => {
          const finish = (): void => {
            if (settled) return;
            settled = true;
            resolve();
          };

          spawned.stdout?.on("data", handleChunk);
          spawned.stderr?.on("data", handleChunk);
          spawned.stdout?.on("error", () => {});
          spawned.stderr?.on("error", () => {});

          spawned.on("error", (err) => {
            if (!failureMessage) {
              failureMessage = formatSpawnError(err, executable);
            }
            finish();
          });

          spawned.on("close", (code, signal) => {
            exitCode = code ?? undefined;
            exitSignal = signal ?? undefined;
            finish();
          });

          const waitBudgetMs = spec.timeoutMs ?? this.waitTimeoutMs;
          timeoutTimer = setTimeout(() => {
            if (settled) return;
            timedOut = true;
            failureMessage = `${agentKind} direct process timed out after ${waitBudgetMs}ms`;
            terminateChild();
          }, waitBudgetMs);
          timeoutTimer.unref?.();

          if (ctx.signal) {
            abortListener = () => {
              if (settled) return;
              aborted = true;
              failureMessage = `${agentKind} direct process aborted`;
              terminateChild();
            };
            ctx.signal.addEventListener("abort", abortListener, { once: true });
            if (ctx.signal.aborted) {
              abortListener();
            }
          }
        });

        if (autoConfirmed.length > 0 && !aborted && !timedOut) {
          ctx.emitState(
            "running",
            `Auto-confirmed ${agentKind} approvals: ${autoConfirmed.join(", ")}`,
          );
        }
      } catch (err) {
        failureMessage = err instanceof Error ? formatSpawnError(err, executable) : String(err);
      } finally {
        active = false;
        settled = true;
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (killGraceTimer !== undefined) {
          clearTimeout(killGraceTimer);
          killGraceTimer = undefined;
        }
        if (abortListener && ctx.signal) {
          ctx.signal.removeEventListener("abort", abortListener);
          abortListener = undefined;
        }
        flushProgress();
      }
    }

    const tailOutput = sliceTailLines(capturedOutput, FINAL_OUTPUT_TAIL_LINES);
    const passed = !failureMessage && !aborted && !timedOut && exitCode === 0;

    if (passed) {
      return this.finalizeReceipt({
        spec,
        ctx,
        agentKind,
        workdir,
        worktreePath,
        worktreeBranch,
        worktreeBaseRef,
        herdrReceiptFields,
        passed: true,
        summary: `${agentKind} (direct spawn) completed: ${spec.goal}`,
        evidence: tailOutput.trim().slice(0, 500) || `Direct spawn ${agentKind} completed`,
        nextActions: [],
      });
    }

    const reason =
      failureMessage ??
      (aborted
        ? `${agentKind} direct process aborted`
        : timedOut
          ? `${agentKind} direct process timed out`
          : `${agentKind} direct process exited with ${exitSignal ? `signal ${exitSignal}` : `status ${exitCode ?? "unknown"}`}`);
    const evidence = [reason, tailOutput.trim()].filter(Boolean).join("\n").slice(0, 1_000);

    return this.finalizeReceipt({
      spec,
      ctx,
      agentKind,
      workdir,
      worktreePath,
      worktreeBranch,
      worktreeBaseRef,
      herdrReceiptFields,
      passed: false,
      summary: `${agentKind} direct spawn failed: ${reason}`,
      evidence,
      nextActions: [
        reason.includes("not found in PATH")
          ? `Install "${executable}" or ensure it is in PATH, then retry.`
          : `Check ${agentKind} direct spawn output and retry.`,
      ],
    });
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt> {
    const agentKind: HerdrAgentKind =
      ctx.resolvedHerdrAgent ??
      (spec.herdrAgent && spec.herdrAgent !== "auto" ? spec.herdrAgent : this.defaultAgent);
    const herdrReceiptFields = {
      herdrAgent: agentKind,
      ...(ctx.herdrOverflowFrom ? { herdrOverflowFrom: ctx.herdrOverflowFrom } : {}),
      ...(ctx.herdrOverflowReason ? { herdrOverflowReason: ctx.herdrOverflowReason } : {}),
    };
    const { worktreePath, worktreeBranch, worktreeBaseRef } = getWorktreeContextFields(ctx);
    const workdir = worktreePath ?? spec.cwd ?? process.cwd();
    const sessionName = sanitizeTernSessionName(spec.taskId, agentKind);

    const promptParts = [PA_LEDGER_GUIDANCE, `Goal: ${spec.goal}`];
    if (spec.instructions && spec.instructions.trim().length > 0) {
      promptParts.push(`Instructions:\n${spec.instructions}`);
    }
    const promptText = promptParts.join("\n\n");
    const command = buildTernAgentCommand(agentKind, promptText, {
      devinConfigPath: this.devinConfigPath,
    });

    if (this.executionMode === "direct") {
      ctx.emitState("running", `Running ${agentKind} directly via event-driven spawn (${workdir})`);
      return this.executeDirect({
        spec,
        ctx,
        agentKind,
        workdir,
        command,
        worktreePath,
        worktreeBranch,
        worktreeBaseRef,
        herdrReceiptFields,
      });
    }

    ctx.emitState("starting", `Checking Tern runtime for ${agentKind} (${workdir})`);

    const available = await this.tern.isAvailable();
    if (!available) {
      if (this.executionMode === "tern") {
        return WorkerDoneReceiptSchema.parse({
          taskId: spec.taskId,
          workerKind: this.kind,
          status: "failed",
          summary: `Tern daemon is not running for ${agentKind}`,
          artifacts: [],
          verification: {
            passed: false,
            evidence:
              "TernAdapter.isAvailable() returned false. Start the Tern daemon via `tern daemon --login` (or launch Tern.app).",
          },
          fileTrails: [],
          ...herdrReceiptFields,
          nextActions: [
            `Start Tern via \`tern daemon --login\`, then retry dispatching \`${agentKind}\`.`,
          ],
        });
      }

      ctx.emitState(
        "running",
        `Tern unavailable; running ${agentKind} directly via event-driven spawn (${workdir})`,
      );
      return this.executeDirect({
        spec,
        ctx,
        agentKind,
        workdir,
        command,
        worktreePath,
        worktreeBranch,
        worktreeBaseRef,
        herdrReceiptFields,
      });
    }

    let sessionId = "";
    let blockId = "";
    let sessionKilled = false;
    let active = false;
    let capturedOutput = "";
    let lastSnapshot = "";
    let confirmAttempts = 0;
    const autoConfirmed: string[] = [];

    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let polling = false;
    let pollStopped = false;

    let exitCode: number | undefined;
    let aborted = false;
    let timedOut = false;
    let failureMessage: string | undefined;

    const killSessionOnce = (): Promise<void> => {
      if (!sessionId || sessionKilled) {
        return Promise.resolve();
      }
      sessionKilled = true;
      return this.tern.killSession(sessionId).catch(() => {
        // Best-effort session cleanup.
      });
    };

    ctx.registerInspector(async (tailLines) => {
      if (!blockId) return "";
      const output = await this.tern.capture(blockId, { scrollback: true, surfaces: true });
      return sliceTailLines(output, tailLines);
    });

    try {
      const ternCommand = this.wrapCommandForExecution(command, spec, workdir);
      const created = await this.tern.newSession({
        name: sessionName,
        cwd: workdir,
        command: ternCommand,
        keepOpen: true,
        disableTsp: this.disableTsp,
      });
      sessionId = created.sessionId;
      blockId = created.blockId;
      active = true;

      ctx.emitState(
        "running",
        `Started ${agentKind} session "${sessionName}" (session ${sessionId}, block ${blockId})`,
      );

      ctx.onSteeringMessage(async (msg) => {
        if (!active || !blockId) return;
        try {
          await this.tern.sendPaste(blockId, msg.text);
          await this.tern.sendKeys(blockId, ["Enter"]);
        } catch {
          // Best-effort live steering.
        }
      });

      if (this.progressPollMs > 0) {
        const pollOnce = (): void => {
          if (polling || pollStopped || !blockId) return;
          polling = true;
          void this.tern
            .capture(blockId, { scrollback: true, surfaces: true })
            .then(async (snapshot) => {
              if (pollStopped || !snapshot) return;
              const delta = diffTernOutput(lastSnapshot, snapshot);
              lastSnapshot = snapshot;
              if (delta.length > 0) {
                ctx.emitProgress("output", delta);
              }
              if (confirmAttempts < this.autoConfirmMaxAttempts) {
                const action = this.matchConfirmationAction(snapshot);
                if (action && !pollStopped) {
                  confirmAttempts += 1;
                  autoConfirmed.push(action.name);
                  await this.tern.sendKeys(blockId, action.keys).catch(() => {
                    // Best-effort auto-confirmation.
                  });
                }
              }
            })
            .catch(() => {
              // Best-effort progress polling.
            })
            .finally(() => {
              polling = false;
            });
        };
        pollTimer = setInterval(pollOnce, this.progressPollMs);
        pollTimer.unref?.();
      }

      const waitBudgetMs = spec.timeoutMs ?? this.waitTimeoutMs;
      const deadline = Date.now() + waitBudgetMs;

      for (;;) {
        if (ctx.signal?.aborted) {
          aborted = true;
          failureMessage = `${agentKind} session "${sessionName}" aborted`;
          void killSessionOnce();
          break;
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          timedOut = true;
          failureMessage = `${agentKind} session "${sessionName}" timed out after ${waitBudgetMs}ms`;
          break;
        }

        const sliceSec = Math.max(
          1,
          Math.min(this.waitSliceSeconds, Math.ceil(remainingMs / 1000)),
        );
        const waitOutcome = await raceWithAbort(
          this.tern.wait(blockId, { until: "exit", timeoutSeconds: sliceSec }),
          ctx.signal,
          () => {
            void killSessionOnce();
          },
        );

        if (waitOutcome.aborted) {
          aborted = true;
          failureMessage = `${agentKind} session "${sessionName}" aborted`;
          break;
        }

        if (!waitOutcome.value.timedOut) {
          exitCode = waitOutcome.value.status ?? 0;
          break;
        }
      }

      if (autoConfirmed.length > 0 && !aborted && !timedOut) {
        ctx.emitState(
          "running",
          `Auto-confirmed ${agentKind} approvals: ${autoConfirmed.join(", ")}`,
        );
      }
    } catch (err) {
      failureMessage = err instanceof Error ? err.message : String(err);
    } finally {
      active = false;
      pollStopped = true;
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (blockId && !aborted) {
        const finalCapture = await this.tern
          .capture(blockId, { scrollback: true, surfaces: true })
          .catch(() => "");
        if (finalCapture) {
          capturedOutput = finalCapture;
        }
      }
      await killSessionOnce();
    }

    const tailOutput = sliceTailLines(capturedOutput || lastSnapshot, FINAL_OUTPUT_TAIL_LINES);
    const passed = !failureMessage && !aborted && !timedOut && exitCode === 0;

    if (passed) {
      return this.finalizeReceipt({
        spec,
        ctx,
        agentKind,
        workdir,
        worktreePath,
        worktreeBranch,
        worktreeBaseRef,
        herdrReceiptFields,
        passed: true,
        summary: `${agentKind} (${sessionName}) completed: ${spec.goal}`,
        evidence:
          tailOutput.trim().slice(0, 500) ||
          `Tern ${agentKind} completed in session ${sessionName}`,
        nextActions: [],
      });
    }

    const reason =
      failureMessage ??
      (aborted
        ? `${agentKind} session "${sessionName}" aborted`
        : timedOut
          ? `${agentKind} session "${sessionName}" timed out`
          : `${agentKind} session "${sessionName}" exited with status ${exitCode ?? "unknown"}`);
    const evidence = [reason, tailOutput.trim()].filter(Boolean).join("\n").slice(0, 1_000);

    return this.finalizeReceipt({
      spec,
      ctx,
      agentKind,
      workdir,
      worktreePath,
      worktreeBranch,
      worktreeBaseRef,
      herdrReceiptFields,
      passed: false,
      summary: `${agentKind} execution failed: ${reason}`,
      evidence,
      nextActions: [`Check Tern session ${sessionName} and retry.`],
    });
  }
}
