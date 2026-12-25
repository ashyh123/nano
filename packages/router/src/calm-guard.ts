export interface CalmPolicy {
  stateDebounceMs: number;
  failureThreshold: number;
  failureWindowMs: number;
  cooldownMs: number;
  /** Optional daily USD spend budget (disabled when undefined or <= 0). */
  dailyBudgetUsd?: number;
  /** Max tool calls allowed per Router turn (default 20). */
  maxToolCallsPerTurn: number;
}

export const DEFAULT_MAX_TOOL_CALLS_PER_TURN = 20;

export const DEFAULT_CALM_POLICY: Readonly<CalmPolicy> = {
  stateDebounceMs: 3000,
  failureThreshold: 3,
  failureWindowMs: 300_000,
  cooldownMs: 60_000,
  maxToolCallsPerTurn: DEFAULT_MAX_TOOL_CALLS_PER_TURN,
};

export type BudgetStatus = "ok" | "soft_warn" | "exceeded";

export interface BudgetEvaluation {
  status: BudgetStatus;
  ratio: number;
  dailyBudgetUsd?: number;
}

export interface ToolCallLimitCheck {
  exceeded: boolean;
  limit: number;
}

export function parseDailyBudgetUsd(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.PA_DAILY_BUDGET_USD?.trim();
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

export function parseMaxToolCallsPerTurn(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PA_MAX_TOOL_CALLS_PER_TURN?.trim();
  if (!raw) {
    return DEFAULT_MAX_TOOL_CALLS_PER_TURN;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_MAX_TOOL_CALLS_PER_TURN;
  }
  return Math.max(1, Math.floor(parsed));
}

export interface BackgroundEventInput {
  kind: "dreaming" | "need_input_auto" | "heartbeat" | "cron";
  status?: string;
  pendingL0Proposals?: number;
  error?: string;
  quiet?: boolean;
}

export interface BackgroundEventDecision {
  surface: boolean;
  reason: string;
}

export interface CircuitCheckResult {
  open: boolean;
  failures: number;
  retryAfterMs: number;
  message?: string;
}

const TERMINAL_OR_ACTIONABLE_STATES: ReadonlySet<string> = new Set([
  "blocked",
  "failed",
  "completed",
  "cancelled",
  "interrupted",
]);

const MAX_SEEN_TASK_OUTCOMES = 1024;

interface WorkerFailureState {
  failureTimestamps: number[];
  openUntil: number;
}

export class CalmGuard {
  readonly policy: CalmPolicy;
  private readonly lastStateNotifyAt = new Map<string, number>();
  private readonly workerFailures = new Map<string, WorkerFailureState>();
  private readonly seenTaskOutcomes = new Set<string>();

  constructor(policy?: Partial<CalmPolicy>) {
    const rawDailyBudget =
      policy && "dailyBudgetUsd" in policy ? policy.dailyBudgetUsd : parseDailyBudgetUsd();
    const dailyBudgetUsd =
      rawDailyBudget !== undefined && Number.isFinite(rawDailyBudget) && rawDailyBudget > 0
        ? rawDailyBudget
        : undefined;
    const rawMaxToolCalls = policy?.maxToolCallsPerTurn ?? parseMaxToolCallsPerTurn();
    const maxToolCallsPerTurn =
      Number.isFinite(rawMaxToolCalls) && rawMaxToolCalls > 0
        ? Math.max(1, Math.floor(rawMaxToolCalls))
        : DEFAULT_MAX_TOOL_CALLS_PER_TURN;

    this.policy = {
      stateDebounceMs: policy?.stateDebounceMs ?? DEFAULT_CALM_POLICY.stateDebounceMs,
      failureThreshold: policy?.failureThreshold ?? DEFAULT_CALM_POLICY.failureThreshold,
      failureWindowMs: policy?.failureWindowMs ?? DEFAULT_CALM_POLICY.failureWindowMs,
      cooldownMs: policy?.cooldownMs ?? DEFAULT_CALM_POLICY.cooldownMs,
      ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
      maxToolCallsPerTurn,
    };
  }

  /**
   * Coalesces/suppresses intermediate state notifications for the same taskId
   * within `stateDebounceMs`. Terminal and actionable states always pass through.
   */
  shouldNotifyState(taskId: string, state: string, now: number = Date.now()): boolean {
    if (TERMINAL_OR_ACTIONABLE_STATES.has(state.toLowerCase())) {
      this.lastStateNotifyAt.delete(taskId);
      return true;
    }

    const lastAt = this.lastStateNotifyAt.get(taskId);
    if (lastAt !== undefined && now - lastAt < this.policy.stateDebounceMs) {
      return false;
    }

    this.lastStateNotifyAt.set(taskId, now);
    return true;
  }

  /**
   * Suppresses routine background completions while surfacing errors,
   * human-attention blocks, and pending L0 proposals.
   */
  shouldSurfaceBackgroundEvent(event: BackgroundEventInput): BackgroundEventDecision {
    const trimmedError = event.error?.trim();
    if (trimmedError && trimmedError.length > 0) {
      return {
        surface: true,
        reason: `${event.kind} reported error: ${trimmedError}`,
      };
    }

    const status = event.status?.toLowerCase();
    if (status === "failed" || status === "rejected" || status === "blocked") {
      return {
        surface: true,
        reason: `${event.kind} status requires attention (${event.status})`,
      };
    }

    const pendingProposals = event.pendingL0Proposals ?? 0;

    switch (event.kind) {
      case "dreaming":
        if (pendingProposals > 0) {
          return {
            surface: true,
            reason: `dreaming produced ${pendingProposals} pending L0 proposal(s)`,
          };
        }
        return {
          surface: false,
          reason: "routine dreaming completion with no errors or pending L0 proposals",
        };

      case "need_input_auto":
        return {
          surface: false,
          reason: "need_input auto-answered from L1 memory",
        };

      case "heartbeat":
        if (status && status !== "ok" && status !== "healthy" && status !== "completed") {
          return {
            surface: true,
            reason: `heartbeat requires attention (${event.status})`,
          };
        }
        return {
          surface: false,
          reason: "healthy heartbeat check",
        };

      case "cron":
        if (pendingProposals > 0) {
          return {
            surface: true,
            reason: `cron produced ${pendingProposals} pending L0 proposal(s)`,
          };
        }
        if (event.quiet) {
          return {
            surface: false,
            reason: "routine cron completion (quiet)",
          };
        }
        if (status === "completed") {
          return {
            surface: true,
            reason: "cron_completed",
          };
        }
        return {
          surface: false,
          reason: "routine cron completion",
        };
    }
  }

  /**
   * Tracks consecutive failures per workerKind within `failureWindowMs`.
   * Resets failure state when a task completes. When `taskId` is supplied,
   * duplicate terminal outcomes for the same `(workerKind, taskId, outcome)`
   * are ignored so a single task cannot be double-counted.
   */
  recordWorkerOutcome(
    workerKind: string,
    outcome: "completed" | "failed",
    now: number = Date.now(),
    taskId?: string,
  ): void {
    if (taskId) {
      const outcomeKey = `${workerKind}:${taskId}:${outcome}`;
      if (this.seenTaskOutcomes.has(outcomeKey)) {
        return;
      }
      this.seenTaskOutcomes.add(outcomeKey);
      if (this.seenTaskOutcomes.size > MAX_SEEN_TASK_OUTCOMES) {
        const oldest = this.seenTaskOutcomes.values().next().value;
        if (oldest !== undefined) {
          this.seenTaskOutcomes.delete(oldest);
        }
      }
    }

    if (outcome === "completed") {
      this.workerFailures.delete(workerKind);
      return;
    }

    const entry = this.workerFailures.get(workerKind) ?? {
      failureTimestamps: [],
      openUntil: 0,
    };

    if (entry.openUntil > 0 && entry.openUntil <= now) {
      entry.openUntil = 0;
      entry.failureTimestamps = [];
    }

    entry.failureTimestamps = entry.failureTimestamps.filter(
      (ts) => now - ts <= this.policy.failureWindowMs,
    );
    entry.failureTimestamps.push(now);

    if (entry.failureTimestamps.length >= this.policy.failureThreshold) {
      entry.openUntil = now + this.policy.cooldownMs;
    }

    this.workerFailures.set(workerKind, entry);
  }

  /**
   * Returns whether the circuit breaker for `workerKind` is currently open.
   */
  checkCircuit(workerKind: string, now: number = Date.now()): CircuitCheckResult {
    const entry = this.workerFailures.get(workerKind);
    if (!entry) {
      return { open: false, failures: 0, retryAfterMs: 0 };
    }

    entry.failureTimestamps = entry.failureTimestamps.filter(
      (ts) => now - ts <= this.policy.failureWindowMs,
    );

    if (entry.openUntil > now) {
      const retryAfterMs = entry.openUntil - now;
      const retrySec = Math.max(1, Math.ceil(retryAfterMs / 1000));
      const failures = entry.failureTimestamps.length;
      return {
        open: true,
        failures,
        retryAfterMs,
        message: `Worker "${workerKind}" paused after ${failures} recent failures. Retry in ${retrySec}s.`,
      };
    }

    if (entry.openUntil > 0 && entry.openUntil <= now) {
      entry.openUntil = 0;
      entry.failureTimestamps = [];
      this.workerFailures.delete(workerKind);
      return { open: false, failures: 0, retryAfterMs: 0 };
    }

    if (entry.failureTimestamps.length === 0) {
      this.workerFailures.delete(workerKind);
      return { open: false, failures: 0, retryAfterMs: 0 };
    }

    return {
      open: false,
      failures: entry.failureTimestamps.length,
      retryAfterMs: 0,
    };
  }

  /**
   * Evaluates today's USD spend against `policy.dailyBudgetUsd`.
   * Soft-warns at 80% and marks exceeded at 100%. Disabled when unset or <= 0.
   */
  evaluateBudget(todaySpendUsd: number): BudgetEvaluation {
    const dailyBudgetUsd = this.policy.dailyBudgetUsd;
    if (dailyBudgetUsd === undefined || dailyBudgetUsd <= 0) {
      return { status: "ok", ratio: 0 };
    }
    const spend = Number.isFinite(todaySpendUsd) ? Math.max(0, todaySpendUsd) : 0;
    const ratio = spend / dailyBudgetUsd;
    if (ratio >= 1) {
      return { status: "exceeded", ratio, dailyBudgetUsd };
    }
    if (ratio >= 0.8) {
      return { status: "soft_warn", ratio, dailyBudgetUsd };
    }
    return { status: "ok", ratio, dailyBudgetUsd };
  }

  /**
   * Checks whether `count` tool calls exceeds `policy.maxToolCallsPerTurn`.
   */
  checkToolCallLimit(count: number): ToolCallLimitCheck {
    const limit = this.policy.maxToolCallsPerTurn;
    return {
      exceeded: count > limit,
      limit,
    };
  }

  resetTask(taskId: string): void {
    this.lastStateNotifyAt.delete(taskId);
  }

  resetAll(): void {
    this.lastStateNotifyAt.clear();
    this.workerFailures.clear();
    this.seenTaskOutcomes.clear();
  }
}
