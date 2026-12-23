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

/** Default total wall-clock wait budget for a Tern agent session (30 minutes). */
export const DEFAULT_TERN_WAIT_TIMEOUT_MS = 30 * 60 * 1000;

/** Default per-slice timeout (seconds) for `tern wait --until exit`. */
export const DEFAULT_TERN_WAIT_SLICE_SEC = 30;

/** Default interval (ms) for polling `tern capture` for progress and confirmation dialogs. */
export const DEFAULT_TERN_PROGRESS_POLL_MS = 2_000;

const CONFIRMATION_TAIL_LINES = 12;
const FINAL_OUTPUT_TAIL_LINES = 40;
const MAX_SESSION_NAME_LENGTH = 40;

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
  progressPollMs?: number;
  waitTimeoutMs?: number;
  waitSliceSeconds?: number;
  disableTsp?: boolean;
  devinConfigPath?: string;
  blockedConfirmActions?: BlockedConfirmationAction[];
  autoConfirmMaxAttempts?: number;
}

function splitOutputLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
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

function resolveWaitTimeoutFromEnv(): number {
  const raw = process.env.PA_TERN_WAIT_TIMEOUT_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_TERN_WAIT_TIMEOUT_MS;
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
  private readonly progressPollMs: number;
  private readonly waitTimeoutMs: number;
  private readonly waitSliceSeconds: number;
  private readonly disableTsp: boolean;
  private readonly devinConfigPath?: string;
  private readonly blockedConfirmActions: BlockedConfirmationAction[];
  private readonly autoConfirmMaxAttempts: number;

  constructor(options: TernAgentWorkerOptions = {}) {
    this.tern = options.tern ?? new TernAdapter();
    this.kind = options.kind ?? "herdr";
    this.exec = options.exec ?? defaultExec;
    this.defaultAgent = options.defaultAgent ?? "agy";
    this.progressPollMs = options.progressPollMs ?? DEFAULT_TERN_PROGRESS_POLL_MS;
    this.waitTimeoutMs = options.waitTimeoutMs ?? resolveWaitTimeoutFromEnv();
    this.waitSliceSeconds = options.waitSliceSeconds ?? DEFAULT_TERN_WAIT_SLICE_SEC;
    this.disableTsp = options.disableTsp ?? true;
    this.devinConfigPath = (options.devinConfigPath ?? process.env.PA_HERDR_DEVIN_CONFIG)?.trim();
    this.blockedConfirmActions = options.blockedConfirmActions ?? DEFAULT_BLOCKED_CONFIRM_ACTIONS;
    this.autoConfirmMaxAttempts = options.autoConfirmMaxAttempts ?? 3;
  }

  private matchConfirmationAction(output: string): BlockedConfirmationAction | undefined {
    if (!output) return undefined;
    const tail = sliceTailLines(output, CONFIRMATION_TAIL_LINES);
    return this.blockedConfirmActions.find((action) => action.pattern.test(tail));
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

    ctx.emitState("starting", `Checking Tern runtime for ${agentKind} (${workdir})`);

    const available = await this.tern.isAvailable();
    if (!available) {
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

    const promptParts = [PA_LEDGER_GUIDANCE, `Goal: ${spec.goal}`];
    if (spec.instructions && spec.instructions.trim().length > 0) {
      promptParts.push(`Instructions:\n${spec.instructions}`);
    }
    const promptText = promptParts.join("\n\n");
    const command = buildTernAgentCommand(agentKind, promptText, {
      devinConfigPath: this.devinConfigPath,
    });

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
      const created = await this.tern.newSession({
        name: sessionName,
        cwd: workdir,
        command,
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

    const tailOutput = sliceTailLines(capturedOutput || lastSnapshot, FINAL_OUTPUT_TAIL_LINES);
    const passed = !failureMessage && !aborted && !timedOut && exitCode === 0;

    if (passed) {
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: this.kind,
        status: "completed",
        summary: `${agentKind} (${sessionName}) completed: ${spec.goal}`,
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
            tailOutput.trim().slice(0, 500) ||
            `Tern ${agentKind} completed in session ${sessionName}`,
        },
        fileTrails,
        ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
        ...herdrReceiptFields,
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

    return WorkerDoneReceiptSchema.parse({
      taskId: spec.taskId,
      workerKind: this.kind,
      status: "failed",
      summary: `${agentKind} execution failed: ${reason}`,
      artifacts: [],
      verification: {
        passed: false,
        evidence,
      },
      fileTrails,
      ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
      ...herdrReceiptFields,
      nextActions: [`Check Tern session ${sessionName} and retry.`],
    });
  }
}
