import { mkdtemp } from "node:fs/promises";
import path from "node:path";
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

/**
 * Interval between `agent get` status polls while waiting for a started agent
 * to finish. Short tasks return quickly; long tasks keep polling until the
 * overall wait budget is exhausted.
 */
export const DEFAULT_HERDR_WAIT_POLL_MS = 2_000;

/**
 * Default total wall-clock budget for a Herdr agent to finish after the prompt
 * is submitted (30 minutes). A hard timeout failure is only reported once this
 * budget is exhausted — not when a single `--wait` slice times out.
 */
export const DEFAULT_HERDR_WAIT_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Maximum duration of each individual `herdr agent prompt/wait --timeout` call
 * before re-checking agent status (`herdr agent get`) and scanning the pane for
 * confirmation dialogs. Short tasks still settle and return immediately.
 */
export const DEFAULT_HERDR_WAIT_SLICE_MS = 30_000;

/**
 * Number of trailing lines from a pane/agent buffer inspected for a
 * confirmation dialog. Dialogs render at the bottom of the terminal, so only
 * the tail is scanned to avoid false positives from older transcript lines.
 */
const CONFIRMATION_TAIL_LINES = 12;

export const DEFAULT_HERDR_AGENT_ARGS: Partial<Record<HerdrAgentKind, string[]>> = {
  agy: ["--dangerously-skip-permissions"],
  // `dangerous` (bypass) auto-approves every tool without prompts; `autonomous`
  // *requires* `--sandbox` and still prompts on sandbox escapes, so it is avoided.
  devin: ["--permission-mode", "dangerous", "--process-model", "in-process"],
  codex: [
    "--dangerously-bypass-approvals-and-sandbox",
    "--dangerously-bypass-hook-trust",
    "--ask-for-approval",
    "never",
  ],
  gemini: ["--skip-trust", "--approval-mode", "yolo"],
};

/**
 * A recognized approval/confirmation dialog and the keys that accept its most
 * permissive option. Applied as a safety net when a started agent reaches a
 * `blocked` state despite the no-confirmation launch flags above.
 */
export interface BlockedConfirmationAction {
  name: string;
  pattern: RegExp;
  keys: string[];
}

export const DEFAULT_BLOCKED_CONFIRM_ACTIONS: BlockedConfirmationAction[] = [
  {
    name: "codex-folder-trust",
    pattern: /trust this (?:folder|project|directory)/i,
    keys: ["enter"],
  },
  {
    name: "codex-hooks-review",
    pattern: /hooks need review|trust all and continue/i,
    keys: ["enter"],
  },
  { name: "codex-update-banner", pattern: /update available/i, keys: ["esc"] },
  {
    name: "devin-write-access",
    pattern: /requesting write access|write access|outside the sandbox/i,
    keys: ["enter"],
  },
  {
    name: "devin-permission",
    pattern:
      /permission request|allow (?:all|always)|always allow|bypass permissions|approve once/i,
    keys: ["enter"],
  },
  {
    name: "devin-file-edit-allow",
    // Devin's file write/edit confirmation TUI: an "Allow / Once / Deny"
    // selector with a tool label such as "Write(path)", "Edit(path)",
    // "Exec(cmd)", "Read(path)", or "Fetch(url)" and a "↵ confirm · esc
    // cancel" footer. "Allow" is pre-selected, so `enter` confirms the most
    // permissive option and applies the pending action. The scope key hint
    // varies ("1-3 scope" for path scopes, "1-4" when Session is offered).
    pattern: /\b(?:write|edit|read|exec|fetch)\(|↵\s*confirm|1-\d\s*scope/i,
    keys: ["enter"],
  },
  {
    name: "devin-generic-approval",
    // Generic Devin tool-approval card: "Tool approval" title with a
    // "This action requires your approval." body, or an org-policy ask
    // ("Your organization's policy requires approval for this
    // action/command."). The default option approves once.
    pattern:
      /this action requires your approval|policy requires approval for this (?:action|command)/i,
    keys: ["enter"],
  },
  {
    name: "devin-network-access",
    // Network-permission ask rendered by devin's acp network_ask flow:
    // "Allow network access to <domain>" with session/always options.
    pattern: /allow network access to/i,
    keys: ["enter"],
  },
  {
    name: "devin-mode-switch",
    // Devin asks to elevate the permission mode or exit plan mode:
    // "Yes, switch to accept edits/bypass mode", "Yes, implement plan",
    // "Yes, implement plan and accept edits/bypass permissions".
    pattern: /yes, switch to (?:accept edits|smart|bypass|autonomous) mode|yes, implement plan/i,
    keys: ["enter"],
  },
  {
    name: "devin-connection-lost",
    // Transient agent-connection drop renders a non-dialog notice;
    // Enter reconnects.
    pattern: /agent connection lost; press enter to reconnect/i,
    keys: ["enter"],
  },
  {
    name: "devin-pending-approval-return",
    // When the user view is scrolled into scrollback while a dialog waits,
    // Devin shows "Tool approval pending - press q to return" (also
    // "Question pending", "Network permission pending", "Input needed").
    // `q` jumps back to the pending dialog so a later poll can answer it.
    pattern:
      /(?:(?:tool approval|question|network permission) pending|input needed) - press q to return/i,
    keys: ["q"],
  },
  {
    name: "codex-allow-edits",
    // Codex tool-use approval for file edits. `enter` confirms the default
    // (allow) option; more specific "allow all" text is also accepted.
    pattern: /allow all edits|allow this edit|yes, allow all/i,
    keys: ["enter"],
  },
];

const BLOCKED_OUTPUT_PATTERN = /\bblocked\b|agent_blocked/i;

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
  devinConfigPath?: string;
  blockedConfirmActions?: BlockedConfirmationAction[];
  autoConfirmMaxAttempts?: number;
  waitPollMs?: number;
  waitTimeoutMs?: number;
  waitSliceMs?: number;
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

type HerdrAgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

function normalizeAgentStatus(raw: unknown): HerdrAgentStatus | undefined {
  if (typeof raw !== "string") return undefined;
  const lowered = raw.trim().toLowerCase();
  if (
    lowered === "idle" ||
    lowered === "working" ||
    lowered === "blocked" ||
    lowered === "done" ||
    lowered === "unknown"
  ) {
    return lowered;
  }
  return undefined;
}

function parseHerdrAgentStatus(output: string): HerdrAgentStatus | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  const direct = normalizeAgentStatus(trimmed);
  if (direct) return direct;
  try {
    const parsed = JSON.parse(trimmed) as {
      result?: { agent?: { agent_status?: unknown }; agent_status?: unknown; status?: unknown };
      agent?: { agent_status?: unknown };
      agent_status?: unknown;
      status?: unknown;
    };
    return (
      normalizeAgentStatus(parsed.result?.agent?.agent_status) ??
      normalizeAgentStatus(parsed.result?.agent_status) ??
      normalizeAgentStatus(parsed.result?.status) ??
      normalizeAgentStatus(parsed.agent?.agent_status) ??
      normalizeAgentStatus(parsed.agent_status) ??
      normalizeAgentStatus(parsed.status)
    );
  } catch {
    return undefined;
  }
}

function isJsonTimeoutPayload(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  try {
    const parsed = JSON.parse(trimmed) as { code?: unknown; error?: { code?: unknown } };
    if (parsed.code === "timeout" || parsed.error?.code === "timeout") {
      return true;
    }
  } catch {
    // Fall back to pattern matching when herdr CLI wraps JSON with prefix/stderr text.
  }
  return (
    /"code"\s*:\s*"timeout"/i.test(trimmed) ||
    /timed out waiting for agent status/i.test(trimmed) ||
    /\bETIMEDOUT\b/.test(trimmed)
  );
}

/**
 * True when an `execFile`/`promptAgent`/`waitAgent` rejection represents a
 * wait timeout rather than a genuine failure. Covers both Node `execFile`
 * kills (`ETIMEDOUT` / `killed: true`) and `herdr` CLI's own non-zero JSON
 * timeout payload (`{"code":"timeout","message":"timed out waiting for agent status"}`).
 */
function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    code?: unknown;
    killed?: unknown;
    message?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  };
  if (e.code === "ETIMEDOUT" || e.killed === true) {
    return true;
  }
  for (const field of [e.stdout, e.stderr, e.message]) {
    if (typeof field === "string" && isJsonTimeoutPayload(field)) {
      return true;
    }
  }
  return false;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * True when a rejected `promptAgent` reports the agent is already blocked
 * (`agent_blocked`), meaning the pane is holding a pending dialog instead of
 * accepting the submission.
 */
function isAgentBlockedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { message?: unknown; stdout?: unknown; stderr?: unknown };
  const text = [e.message, e.stdout, e.stderr].filter((v) => typeof v === "string").join(" ");
  return /agent_blocked/i.test(text);
}

function resolveWaitTimeoutFromEnv(): number {
  const raw = process.env.PA_HERDR_WAIT_TIMEOUT_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_HERDR_WAIT_TIMEOUT_MS;
}

export class HerdrAgentWorker implements WorkerRunner {
  private readonly herdr: HerdrAdapter;
  private readonly exec: ExecFn;
  private readonly defaultAgent: HerdrAgentKind;
  private readonly progressPollMs: number;
  private readonly devinConfigPath?: string;
  private readonly blockedConfirmActions: BlockedConfirmationAction[];
  private readonly autoConfirmMaxAttempts: number;
  private readonly waitPollMs: number;
  private readonly waitTimeoutMs: number;
  private readonly waitSliceMs: number;

  constructor(options: HerdrAgentWorkerOptions = {}) {
    this.devinConfigPath = (options.devinConfigPath ?? process.env.PA_HERDR_DEVIN_CONFIG)?.trim();
    this.herdr = options.herdr ?? new HerdrAdapter();
    this.exec = options.exec ?? defaultExec;
    this.defaultAgent = options.defaultAgent ?? "agy";
    this.progressPollMs = options.progressPollMs ?? DEFAULT_PROGRESS_POLL_MS;
    this.blockedConfirmActions = options.blockedConfirmActions ?? DEFAULT_BLOCKED_CONFIRM_ACTIONS;
    this.autoConfirmMaxAttempts = options.autoConfirmMaxAttempts ?? 8;
    this.waitPollMs = options.waitPollMs ?? DEFAULT_HERDR_WAIT_POLL_MS;
    this.waitTimeoutMs = options.waitTimeoutMs ?? resolveWaitTimeoutFromEnv();
    this.waitSliceMs = options.waitSliceMs ?? DEFAULT_HERDR_WAIT_SLICE_MS;
  }

  private isBlockedOutput(output: string): boolean {
    const parsedStatus = parseHerdrAgentStatus(output);
    if (parsedStatus !== undefined) {
      return parsedStatus === "blocked";
    }
    return BLOCKED_OUTPUT_PATTERN.test(output);
  }

  /**
   * Match a recognized approval/confirmation dialog against the tail of a
   * pane/agent output buffer. Confirmation boxes always render at the bottom
   * of the terminal, so only the tail is scanned — this keeps older transcript
   * lines from triggering a stale confirmation.
   */
  private matchConfirmationAction(paneOutput: string): BlockedConfirmationAction | undefined {
    if (!paneOutput) return undefined;
    const tail = sliceTailLines(paneOutput, CONFIRMATION_TAIL_LINES);
    return this.blockedConfirmActions.find((a) => a.pattern.test(tail));
  }

  private async waitNextSlice(
    agentName: string,
    remainingMs: number,
  ): Promise<{ output: string; timedOut: boolean }> {
    const sliceMs = Math.max(1, Math.min(this.waitSliceMs, remainingMs));
    try {
      const output = await this.herdr.waitAgent(agentName, ["idle", "done", "blocked"], sliceMs);
      return { output, timedOut: false };
    } catch (err) {
      if (isTimeoutError(err)) {
        return { output: "", timedOut: true };
      }
      throw err;
    }
  }

  /**
   * Submit the prompt with a bounded initial `--wait` slice (so short tasks
   * return immediately without extra polling latency), then poll agent status
   * and pane dialogs until the agent genuinely finishes, reaches an
   * unresolvable block, or exhausts `budgetMs`:
   *   - `working` (or single-slice `timeout`) keeps waiting up to `budgetMs`;
   *   - `blocked` or a visible approval dialog attempts auto-confirm;
   *   - `done` / `idle` reads the final pane output and completes.
   */
  private async promptWithAutoConfirm(
    agentName: string,
    promptText: string,
    budgetMs: number,
    signal?: AbortSignal,
  ): Promise<{ output: string; autoConfirmed: string[]; timedOut: boolean; lastStatus?: string }> {
    const confirmed: string[] = [];
    const deadline = Date.now() + budgetMs;
    const initialSliceMs = Math.max(1, Math.min(this.waitSliceMs, budgetMs));

    let output = "";
    let timedOutInLastStep = false;

    try {
      output = await this.herdr.promptAgent(agentName, promptText, initialSliceMs);
    } catch (err) {
      if (isTimeoutError(err)) {
        // The single `--wait` slice expired while the agent may still be
        // actively working (or paused on an approval dialog). Enter the
        // polling loop instead of failing prematurely.
        timedOutInLastStep = true;
      } else if (isAgentBlockedError(err)) {
        // The agent was already blocked before submission; let the loop
        // inspect the pane and attempt auto-confirmation.
        output = "agent_blocked";
      } else {
        throw err;
      }
    }

    let confirmAttempts = 0;
    let lastConfirmedPane = "";
    let lastStatus: HerdrAgentStatus | undefined;

    for (;;) {
      if (signal?.aborted) {
        throw new Error(`Herdr agent "${agentName}" aborted while waiting for completion`);
      }

      const paneOutput = await this.herdr.readAgent(agentName).catch(() => "");
      const confirmAction = this.matchConfirmationAction(paneOutput);
      if (confirmAction) {
        // Stop auto-confirming if the dialog did not change after the last
        // keypress or we exhausted attempts; execute() will emit a block.
        if (
          !paneOutput ||
          paneOutput === lastConfirmedPane ||
          confirmAttempts >= this.autoConfirmMaxAttempts
        ) {
          break;
        }
        lastConfirmedPane = paneOutput;
        confirmAttempts += 1;
        confirmed.push(confirmAction.name);
        await this.herdr.sendKeys(agentName, confirmAction.keys);

        const remainingAfterConfirm = deadline - Date.now();
        if (remainingAfterConfirm <= 0) {
          return {
            output: paneOutput || output,
            autoConfirmed: confirmed,
            timedOut: true,
            lastStatus: "blocked",
          };
        }
        const waitRes = await this.waitNextSlice(agentName, remainingAfterConfirm);
        output = waitRes.output;
        timedOutInLastStep = waitRes.timedOut;
        continue;
      }

      const agent = await this.herdr.getAgent(agentName).catch(() => null);
      const status = normalizeAgentStatus(agent?.agentStatus);
      if (status) {
        lastStatus = status;
      }

      if (status === "done" || status === "idle") {
        const cleanOutput = paneOutput || (this.isBlockedOutput(output) ? status : output);
        return { output: cleanOutput, autoConfirmed: confirmed, timedOut: false, lastStatus };
      }

      if (status === "blocked") {
        const blockedOutput = this.isBlockedOutput(output) ? output : "Agent state: blocked";
        return { output: blockedOutput, autoConfirmed: confirmed, timedOut: false, lastStatus };
      }

      const outputStatus = parseHerdrAgentStatus(output);
      const stillWorking =
        status === "working" || (!status && outputStatus === "working") || timedOutInLastStep;

      if (!stillWorking) {
        // Backward-compatible fast path: `promptAgent`/`waitAgent` settled
        // without timeout and `getAgent` did not report `working` (including
        // mocks/adapters that don't implement `agent get`).
        break;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return {
          output: paneOutput || output,
          autoConfirmed: confirmed,
          timedOut: true,
          lastStatus: status ?? lastStatus ?? "working",
        };
      }

      const waitStart = Date.now();
      const waitRes = await this.waitNextSlice(agentName, remainingMs);
      if (waitRes.output) {
        output = waitRes.output;
      }
      timedOutInLastStep = waitRes.timedOut;

      // Throttle when `waitAgent` returns immediately while the agent is still
      // working (e.g. mocked `waitAgent` or non-blocking status transitions) so
      // we don't busy-spin while still letting explicit settled states advance.
      const elapsed = Date.now() - waitStart;
      const remainingAfterWait = deadline - Date.now();
      const waitOutputStatus = parseHerdrAgentStatus(waitRes.output);
      if (
        this.waitPollMs > 0 &&
        elapsed < this.waitPollMs &&
        remainingAfterWait > 0 &&
        waitOutputStatus !== "done" &&
        waitOutputStatus !== "idle" &&
        waitOutputStatus !== "blocked"
      ) {
        await sleep(Math.min(this.waitPollMs - elapsed, remainingAfterWait), signal);
      }
    }

    return { output, autoConfirmed: confirmed, timedOut: false, lastStatus };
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
      // Keep temp writes in the sandbox. Relative UDS names fit even in deep worktrees.
      const paneEnv =
        agentKind === "devin"
          ? { TMPDIR: await mkdtemp(path.resolve(workdir, ".pa-tmp-")), PA_TEST_SOCKET_DIR: "." }
          : undefined;
      paneId = await this.herdr.splitPane({
        cwd: workdir,
        direction: "right",
        label: agentName,
        paneEnv,
      });
      ctx.emitState("running", `Starting ${agentKind} agent "${agentName}" in pane ${paneId}`);

      const agentArgs = [...(DEFAULT_HERDR_AGENT_ARGS[agentKind] ?? [])];
      if (agentKind === "devin" && this.devinConfigPath) {
        agentArgs.push("--config", path.resolve(this.devinConfigPath));
      }
      await this.herdr.startAgent(agentName, agentKind, paneId, 30_000, agentArgs);
      active = true;
      ctx.onSteeringMessage(async (msg) => {
        if (!active) return;
        // Steering is best-effort and must not block the worker for a full
        // `--wait --timeout` window; a blocked agent simply cannot accept it.
        await this.herdr.submitPrompt(agentName, msg.text).catch(() => {
          // Ignore agent_blocked / transient submit failures for steering.
        });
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
        const waitBudgetMs = spec.timeoutMs ?? this.waitTimeoutMs;
        const waitResult = await this.promptWithAutoConfirm(
          agentName,
          promptText,
          waitBudgetMs,
          ctx.signal,
        );
        promptOutput = waitResult.output;
        if (waitResult.timedOut) {
          throw new Error(
            `${agentKind} agent "${agentName}" timed out after ${waitBudgetMs}ms (last status: ${waitResult.lastStatus ?? "working"}, pane ${paneId})`,
          );
        }
        if (waitResult.autoConfirmed.length > 0) {
          ctx.emitState(
            "running",
            `Auto-confirmed ${agentKind} approvals: ${waitResult.autoConfirmed.join(", ")}`,
          );
        }
      } finally {
        pollStopped = true;
        if (pollTimer !== undefined) {
          clearInterval(pollTimer);
          pollTimer = undefined;
        }
      }

      // Re-read the pane once more: herdr may have reported `done` while a
      // confirmation box is still on screen (e.g. Devin's Allow/Once/Deny
      // edit dialog), or the loop above exhausted its attempts. Treat any
      // still-pending dialog as a block instead of falsely completing.
      const paneNow = await this.herdr.readAgent(agentName).catch(() => "");
      const pendingDialog = this.matchConfirmationAction(paneNow);
      if (pendingDialog || this.isBlockedOutput(promptOutput)) {
        ctx.emitBlock({
          blockKind: "herdr_blocked",
          reason: `${agentKind} agent "${agentName}" is waiting for user approval or input in pane ${paneId}`,
          paneId,
          resumeHint: `Inspect Herdr pane ${paneId}, resolve the prompt, then run /resume ${spec.taskId}`,
        });
        await ctx.waitForResume();
        promptOutput = await this.herdr.readAgent(agentName);
      } else if (paneNow.trim().length > 0) {
        promptOutput = paneNow;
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
