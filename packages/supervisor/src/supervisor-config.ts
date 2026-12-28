import path from "node:path";
import {
  type DurableTaskRecord,
  type HerdrAgentKind,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerKind,
  type WorkerTaskSpec,
  WorkerTaskSpecSchema,
  type WorktreeMergeStrategy,
  WorktreeMergeStrategySchema,
} from "@pa/protocol";
import type {
  HerdrPoolOptions,
  ResolvedHerdrPoolConfig,
  TaskRecord,
  TaskStatus,
} from "./supervisor-types.js";

export const DEFAULT_MAX_GLOBAL_CONCURRENCY = 4;

export const DEFAULT_PER_WORKER_KIND_CONCURRENCY: Readonly<Record<WorkerKind, number>> = {
  cua: 1,
  pi: 3,
  herdr: 3,
  headless: 4,
  ego: 2,
  sedna: 2,
  dreaming: 1,
};

export const DEFAULT_HERDR_POOL_ORDER: readonly HerdrAgentKind[] = ["agy", "codex", "devin"];

export const DEFAULT_HERDR_POOL_CONCURRENCY: Readonly<Partial<Record<HerdrAgentKind, number>>> = {
  agy: 2,
  codex: 2,
  devin: 1,
};

export const DEFAULT_HERDR_POOL_FAILURE_THRESHOLD = 2;

export const DEFAULT_HERDR_POOL_FAILURE_WINDOW_MS = 300_000;

export const DEFAULT_HERDR_POOL_COOLDOWN_MS = 60_000;

export const DEFAULT_PENDING_VERIFY_TIMEOUT_MS = 5000;

export const HERDR_RATE_LIMIT_RE = /429|rate[ -]?limit|quota|too many requests/i;

const ALL_HERDR_AGENTS: readonly HerdrAgentKind[] = ["agy", "codex", "devin", "gemini", "pi"];

const HERDR_POOL_ENV_KEYS: Readonly<Partial<Record<HerdrAgentKind, string>>> = {
  agy: "PA_HERDR_POOL_AGY",
  codex: "PA_HERDR_POOL_CODEX",
  devin: "PA_HERDR_POOL_DEVIN",
};

export const MAX_IN_MEMORY_HISTORY = 50;

export const MAX_INSPECT_ITEMS = 10;

export const MAX_INSPECT_OUTPUT_BYTES = 1536;

export const MAX_INSPECT_TOTAL_BYTES = 2048;

export const MAX_PROGRESS_TEXT_BYTES = 512;

export const TERMINAL_TASK_STATUSES = new Set<TaskStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export function isApprovalDenied(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    "approved" in payload &&
    (payload as { approved?: unknown }).approved === false
  );
}

export function summarizeEventPayload(eventType: string, payload: unknown): string {
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (typeof record.summary === "string" && record.summary.length > 0) {
      return record.summary;
    }
    if (typeof record.reason === "string" && record.reason.length > 0) {
      return record.reason;
    }
    if (typeof record.stderr === "string" && record.stderr.length > 0) {
      return record.stderr;
    }
    if (typeof record.exitCode === "number") {
      return `exitCode=${record.exitCode}`;
    }
    if (typeof record.phase === "string" && record.phase.length > 0) {
      return `phase=${record.phase}`;
    }
  }
  try {
    return JSON.stringify(payload ?? eventType);
  } catch {
    return eventType;
  }
}

export function extractAnswerText(payload: unknown): string {
  if (typeof payload === "string") {
    return payload;
  }
  if (payload && typeof payload === "object" && "answer" in payload) {
    return String((payload as { answer: unknown }).answer);
  }
  return JSON.stringify(payload ?? "");
}

export function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return undefined;
}

export function resolveMaxGlobalConcurrency(explicit?: number): number {
  const fromOpt = parsePositiveInt(explicit);
  if (fromOpt !== undefined) {
    return fromOpt;
  }
  const fromEnv = parsePositiveInt(process.env.PA_MAX_CONCURRENT_TASKS);
  if (fromEnv !== undefined) {
    return fromEnv;
  }
  return DEFAULT_MAX_GLOBAL_CONCURRENCY;
}

export function resolvePerWorkerKindConcurrency(
  overrides?: Partial<Record<WorkerKind, number>>,
): Record<WorkerKind, number> {
  const resolved: Record<WorkerKind, number> = { ...DEFAULT_PER_WORKER_KIND_CONCURRENCY };
  if (!overrides) {
    return resolved;
  }
  for (const key of Object.keys(DEFAULT_PER_WORKER_KIND_CONCURRENCY) as WorkerKind[]) {
    const parsed = parsePositiveInt(overrides[key]);
    if (parsed !== undefined) {
      resolved[key] = parsed;
    }
  }
  return resolved;
}

export function resolveHerdrPoolConfig(options?: HerdrPoolOptions): ResolvedHerdrPoolConfig {
  const order =
    options?.order && options.order.length > 0
      ? Array.from(new Set(options.order))
      : [...DEFAULT_HERDR_POOL_ORDER];

  const perAgentConcurrency: Record<HerdrAgentKind, number> = {
    agy: DEFAULT_HERDR_POOL_CONCURRENCY.agy ?? 2,
    codex: DEFAULT_HERDR_POOL_CONCURRENCY.codex ?? 2,
    devin: DEFAULT_HERDR_POOL_CONCURRENCY.devin ?? 1,
    gemini: DEFAULT_HERDR_POOL_CONCURRENCY.gemini ?? 1,
    pi: DEFAULT_HERDR_POOL_CONCURRENCY.pi ?? 1,
  };

  for (const agent of ALL_HERDR_AGENTS) {
    const envKey = HERDR_POOL_ENV_KEYS[agent];
    const fromEnv = envKey ? parsePositiveInt(process.env[envKey]) : undefined;
    const fromOpt = parsePositiveInt(options?.perAgentConcurrency?.[agent]);
    if (fromOpt !== undefined) {
      perAgentConcurrency[agent] = fromOpt;
    } else if (fromEnv !== undefined) {
      perAgentConcurrency[agent] = fromEnv;
    }
  }

  return {
    order,
    perAgentConcurrency,
    failureThreshold:
      parsePositiveInt(options?.failureThreshold) ?? DEFAULT_HERDR_POOL_FAILURE_THRESHOLD,
    failureWindowMs:
      parsePositiveInt(options?.failureWindowMs) ?? DEFAULT_HERDR_POOL_FAILURE_WINDOW_MS,
    cooldownMs: parsePositiveInt(options?.cooldownMs) ?? DEFAULT_HERDR_POOL_COOLDOWN_MS,
    isAgentHealthy: options?.isAgentHealthy,
  };
}

export function resolveDefaultMergeStrategy(explicit?: WorktreeMergeStrategy): WorktreeMergeStrategy {
  if (explicit) {
    return explicit;
  }
  const envVal = process.env.PA_WORKTREE_MERGE_STRATEGY?.trim();
  if (envVal) {
    const parsed = WorktreeMergeStrategySchema.safeParse(envVal);
    if (parsed.success) {
      return parsed.data;
    }
  }
  return "squash";
}

export function inferRepoRootFromWorktreePath(worktreePath?: string): string | undefined {
  if (!worktreePath) {
    return undefined;
  }
  const resolved = path.resolve(worktreePath);
  const parent = path.dirname(resolved);
  if (path.basename(parent) === ".pa-worktrees") {
    return path.dirname(parent);
  }
  return undefined;
}

export function parseSpecJson(specJson?: string): WorkerTaskSpec | undefined {
  if (!specJson) {
    return undefined;
  }
  try {
    const parsed = WorkerTaskSpecSchema.safeParse(JSON.parse(specJson));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function durableRecordToTaskRecord(durable: DurableTaskRecord): TaskRecord {
  let receipt: WorkerDoneReceipt | undefined;
  if (durable.receiptJson) {
    try {
      const parsed = WorkerDoneReceiptSchema.safeParse(JSON.parse(durable.receiptJson));
      if (parsed.success) {
        receipt = parsed.data;
      }
    } catch {
      receipt = undefined;
    }
  }
  const worktreeBackend =
    durable.worktreeBackend === "herdr"
      ? "herdr"
      : durable.worktreeBackend === "git"
        ? "git-worktree"
        : undefined;
  return {
    taskId: durable.taskId,
    idempotencyKey: durable.idempotencyKey,
    workerKind: durable.workerKind,
    goal: durable.goal,
    status: durable.status,
    blockKind: durable.blockKind,
    blockReason: durable.blockReason,
    repoRoot: durable.repoRoot,
    worktreePath: durable.worktreePath,
    worktreeBranch: durable.worktreeBranch,
    worktreeBackend,
    worktreeWorkspaceId: durable.worktreeWorkspaceId,
    worktreeState: durable.worktreeState,
    worktreeBaseRef: durable.worktreeBaseRef,
    worktreeMergedCommit: durable.worktreeMergedCommit,
    sednaSessionId: durable.sednaSessionId,
    ...(durable.herdrAgent ? { herdrAgent: durable.herdrAgent } : {}),
    waveId: durable.waveId,
    wakeMode: durable.wakeMode,
    waveIndex: durable.waveIndex,
    waveTotal: durable.waveTotal,
    sessionFile: durable.sessionFile,
    consecutiveCrashes: durable.consecutiveCrashes,
    reworkAttempts: durable.reworkAttempts,
    replyBindingJson: durable.replyBindingJson,
    lastCheckpointAt: durable.lastCheckpointAt,
    createdAt: durable.createdAt,
    updatedAt: durable.updatedAt,
    receipt,
    error: durable.error,
  };
}
