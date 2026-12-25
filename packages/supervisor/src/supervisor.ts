import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  BatchDispatchSpecSchema,
  type BlockEvent,
  type DurableTaskRecord,
  type DurableTaskStatus,
  type DurableWaveRecord,
  type ExitEvent,
  type HerdrAgentKind,
  type HerdrOverflowReason,
  type ProgressEvent,
  type ProgressKind,
  type StateEvent,
  type WaveSettledEvent,
  type WaveStatus,
  type WaveWakeMode,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerInspectEvent,
  type WorkerInspectOutputMeta,
  type WorkerInspectQuery,
  WorkerInspectQuerySchema,
  type WorkerInspectResult,
  WorkerInspectResultSchema,
  type WorkerKind,
  type WorkerMessage,
  WorkerMessageSchema,
  type WorkerTaskSpec,
  WorkerTaskSpecSchema,
  type WorktreeMergeResult,
  type WorktreeMergeStrategy,
  WorktreeMergeStrategySchema,
  type WorktreeState,
  type WorktreeSummary,
} from "@pa/protocol";
import { DurableTaskStore, type UpsertTaskExtra } from "./durable-store.js";
import {
  branchExists,
  deleteWorktreeBranch,
  getGitHeadSha,
  getWorktreeStatus,
  inferManagedBranch,
  listGitWorktrees,
  mergeWorktreeBranch,
  type PruneOrphanWorktreesOptions,
  type PruneOrphanWorktreesResult,
  pruneOrphanWorktrees,
  type RemoveWorktreeOptions,
  safeRealpath,
} from "./git-worktree.js";
import type { HerdrAdapter, HerdrWorktreeResult } from "./herdr-adapter.js";
import {
  type CleanupArtifactsOptions,
  type CleanupArtifactsResult,
  cleanupExpiredArtifacts,
  DEFAULT_ARTIFACT_CLEANUP_INTERVAL_MS,
  DEFAULT_ARTIFACT_MAX_FILES,
  DEFAULT_ARTIFACT_RETENTION_MS,
  DEFAULT_INSPECT_TAIL_LINES,
  findWorkerOutputArtifactPath,
  hasExplicitDrilldownQuery,
  queryOutputFile,
  queryOutputText,
  resolveInspectMode,
  truncateUtf8Head,
  truncateUtf8Tail,
} from "./output-artifacts.js";
import { buildSessionId } from "./sedna-space.js";
import { SocketBusServer } from "./socket-bus.js";
import { TernAdapter } from "./tern-adapter.js";
import { UndoLedger } from "./undo-ledger.js";

export interface SupervisorLedger {
  appendFailure(input: {
    taskId?: string;
    workerKind: string;
    commandOrAction: string;
    exitCode: number;
    stderr: string;
    resolution?: string;
  }): unknown;
  appendFileTrail(input: {
    taskId?: string;
    sessionId?: string;
    filePath: string;
    changeType: string;
    diffSummary: string;
  }): unknown;
}

export interface WorkerInspectorOutput {
  text: string;
  meta?: WorkerInspectOutputMeta;
  truncated?: boolean;
}

export type WorkerInspectorFn = (
  tailLines: number,
  query?: WorkerInspectQuery,
) => Promise<string | WorkerInspectorOutput> | string | WorkerInspectorOutput;

export interface WorkerContext {
  taskId: string;
  emitState: (phase: StateEvent["phase"], summary: string) => void;
  emitBlock: (block: Omit<BlockEvent, "type" | "taskId" | "workerKind" | "timestamp">) => void;
  emitProgress: (kind: ProgressKind, text: string) => void;
  waitForResume: () => Promise<unknown>;
  askRouter: (question: string, choices?: string[]) => Promise<string>;
  onSteeringMessage: (handler: (msg: WorkerMessage) => Promise<void> | void) => void;
  registerInspector: (fn: WorkerInspectorFn) => void;
  signal: AbortSignal;
  artifactDir?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBaseRef?: string;
  sednaSessionId?: string;
  resolvedHerdrAgent?: HerdrAgentKind;
  herdrOverflowFrom?: HerdrAgentKind;
  herdrOverflowReason?: HerdrOverflowReason;
  upstreamReceipts?: Record<string, WorkerDoneReceipt>;
}

export interface WorkerRunner {
  execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt>;
}

export type TaskStatus = DurableTaskStatus;

export interface TaskRecord {
  taskId: string;
  idempotencyKey?: string;
  workerKind: WorkerKind;
  goal: string;
  status: TaskStatus;
  blockKind?: string;
  repoRoot?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBackend?: "herdr" | "git-worktree";
  worktreeWorkspaceId?: string;
  worktreeState?: WorktreeState;
  worktreeBaseRef?: string;
  worktreeMergedCommit?: string;
  sednaSessionId?: string;
  herdrAgent?: HerdrAgentKind;
  herdrOverflowFrom?: HerdrAgentKind;
  herdrOverflowReason?: HerdrOverflowReason;
  waveId?: string;
  wakeMode?: WaveWakeMode;
  waveIndex?: number;
  waveTotal?: number;
  attempt?: number;
  createdAt: string;
  updatedAt: string;
  receipt?: WorkerDoneReceipt;
  error?: string;
  blockReason?: string;
}

export interface ConcurrencyOptions {
  maxGlobal?: number;
  perWorkerKind?: Partial<Record<WorkerKind, number>>;
}

export interface HerdrPoolOptions {
  order?: HerdrAgentKind[];
  perAgentConcurrency?: Partial<Record<HerdrAgentKind, number>>;
  failureThreshold?: number;
  failureWindowMs?: number;
  cooldownMs?: number;
  isAgentHealthy?: (agent: HerdrAgentKind) => boolean;
}

export interface HerdrPoolAgentStatus {
  agent: HerdrAgentKind;
  active: number;
  limit: number;
  coolingDown: boolean;
  cooldownRemainingMs: number;
}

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

export interface DispatchBatchInput {
  waveId?: string;
  goal?: string;
  wakeMode?: WaveWakeMode;
  tasks: WorkerTaskSpec[];
}

export interface DispatchBatchResult {
  waveId: string;
  wakeMode: WaveWakeMode;
  taskIds: string[];
  records: TaskRecord[];
}

export interface CancelWaveResult {
  waveId: string;
  cancelledTaskIds: string[];
  status: WaveStatus;
}

export interface RecoverResult {
  recoveredBlocked: TaskRecord[];
  markedInterrupted: TaskRecord[];
  settledInterruptedWaves: DurableWaveRecord[];
}

export interface TaskSupervisorOptions {
  socketPath: string;
  ledger?: SupervisorLedger;
  herdr?: HerdrAdapter;
  tern?: TernAdapter;
  storePath?: string;
  durableStore?: DurableTaskStore;
  undoCheckpointRoot?: string;
  artifactDir?: string;
  artifactRetentionMs?: number;
  artifactMaxFiles?: number;
  artifactCleanupIntervalMs?: number;
  cleanupWorktreeOnExit?: boolean;
  worktreeAutoMerge?: boolean;
  worktreeMergeStrategy?: WorktreeMergeStrategy;
  concurrency?: ConcurrencyOptions;
  herdrPool?: HerdrPoolOptions;
  pendingVerifyTimeoutMs?: number;
  onRecoveredResume?: (record: TaskRecord, payload: unknown) => Promise<void> | void;
}

export interface MergeWorktreeOptions {
  strategy?: WorktreeMergeStrategy;
  cleanup?: boolean;
}

export interface DiscardWorktreeOptions {
  force?: boolean;
}

export interface CleanupWorktreeOptions {
  force?: boolean;
}

export interface DiscardWorktreeResult {
  taskId: string;
  ok: boolean;
  status: "discarded" | "already_discarded" | "already_merged" | "missing_worktree" | "error";
  message: string;
}

export interface DispatchOptions {
  idempotencyKey?: string;
}

interface InternalTaskState {
  record: TaskRecord;
  spec?: WorkerTaskSpec;
  controller: AbortController;
  resumeResolver?: (payload: unknown) => void;
  resumeRejecter?: (err: Error) => void;
  isRecoveredBlocked?: boolean;
  worktree?: HerdrWorktreeResult;
  resolvedHerdrAgent?: HerdrAgentKind;
  herdrOverflowFrom?: HerdrAgentKind;
  herdrOverflowReason?: HerdrOverflowReason;
  completionPromise?: Promise<TaskRecord>;
  completionResolver?: (record: TaskRecord) => void;
  events: WorkerInspectEvent[];
  messages: WorkerMessage[];
  steeringInbox: WorkerMessage[];
  steeringHandler?: (msg: WorkerMessage) => Promise<void> | void;
  inspector?: WorkerInspectorFn;
}

interface PendingQueueEntry {
  spec: WorkerTaskSpec;
  runner: WorkerRunner;
  state: InternalTaskState;
}

interface PendingResumeEntry {
  state: InternalTaskState;
  payload: unknown;
  resolve: (payload: unknown) => void;
  reject?: (err: Error) => void;
}

interface PendingVerifyEntry {
  waveId: string;
  timer: NodeJS.Timeout;
}

const DEFAULT_PENDING_VERIFY_TIMEOUT_MS = 5000;
const HERDR_RATE_LIMIT_RE = /429|rate[ -]?limit|quota|too many requests/i;
const ALL_HERDR_AGENTS: readonly HerdrAgentKind[] = ["agy", "codex", "devin", "gemini", "pi"];
const HERDR_POOL_ENV_KEYS: Readonly<Partial<Record<HerdrAgentKind, string>>> = {
  agy: "PA_HERDR_POOL_AGY",
  codex: "PA_HERDR_POOL_CODEX",
  devin: "PA_HERDR_POOL_DEVIN",
};

interface ResolvedHerdrPoolConfig {
  order: HerdrAgentKind[];
  perAgentConcurrency: Record<HerdrAgentKind, number>;
  failureThreshold: number;
  failureWindowMs: number;
  cooldownMs: number;
  isAgentHealthy?: (agent: HerdrAgentKind) => boolean;
}

interface HerdrAgentHealthState {
  failures: number[];
  cooldownUntil: number;
}

interface HerdrSlotSelection {
  agent: HerdrAgentKind;
  overflowFrom?: HerdrAgentKind;
  overflowReason?: HerdrOverflowReason;
}

const MAX_IN_MEMORY_HISTORY = 50;
const MAX_INSPECT_ITEMS = 10;
const MAX_INSPECT_OUTPUT_BYTES = 1536;
const MAX_INSPECT_TOTAL_BYTES = 2048;
const MAX_PROGRESS_TEXT_BYTES = 512;
const TERMINAL_TASK_STATUSES = new Set<TaskStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

function isApprovalDenied(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    "approved" in payload &&
    (payload as { approved?: unknown }).approved === false
  );
}

function summarizeEventPayload(eventType: string, payload: unknown): string {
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

function extractAnswerText(payload: unknown): string {
  if (typeof payload === "string") {
    return payload;
  }
  if (payload && typeof payload === "object" && "answer" in payload) {
    return String((payload as { answer: unknown }).answer);
  }
  return JSON.stringify(payload ?? "");
}

function parsePositiveInt(value: unknown): number | undefined {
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

function resolveMaxGlobalConcurrency(explicit?: number): number {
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

function resolvePerWorkerKindConcurrency(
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

function resolveHerdrPoolConfig(options?: HerdrPoolOptions): ResolvedHerdrPoolConfig {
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

function resolveDefaultMergeStrategy(explicit?: WorktreeMergeStrategy): WorktreeMergeStrategy {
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

function inferRepoRootFromWorktreePath(worktreePath?: string): string | undefined {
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

function parseSpecJson(specJson?: string): WorkerTaskSpec | undefined {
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

function durableRecordToTaskRecord(durable: DurableTaskRecord): TaskRecord {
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
    createdAt: durable.createdAt,
    updatedAt: durable.updatedAt,
    receipt,
    error: durable.error,
  };
}

interface ResolvedWorktreeInfo {
  taskId: string;
  goal: string;
  status: TaskStatus;
  repoRoot?: string;
  worktreePath?: string;
  branch?: string;
  workspaceId?: string;
  baseRef?: string;
  worktreeState?: WorktreeState;
  mergedCommit?: string;
  spec?: WorkerTaskSpec;
  receipt?: WorkerDoneReceipt;
  updatedAt: string;
}

type WorktreeBackendAdapter =
  { kind: "tern"; adapter: TernAdapter } | { kind: "herdr"; adapter: HerdrAdapter };

export class TaskSupervisor {
  private readonly bus: SocketBusServer;
  private readonly ledger?: SupervisorLedger;
  private readonly worktreeAdapter: WorktreeBackendAdapter;
  private readonly durableStore?: DurableTaskStore;
  private readonly ownsDurableStore: boolean;
  readonly undoLedger: UndoLedger;
  private readonly artifactDir?: string;
  private readonly artifactRetentionMs: number;
  private readonly artifactMaxFiles: number;
  private readonly artifactCleanupIntervalMs: number;
  private artifactCleanupTimer?: NodeJS.Timeout;
  private readonly cleanupWorktreeOnExit: boolean;
  private readonly worktreeAutoMerge: boolean;
  private readonly defaultMergeStrategy: WorktreeMergeStrategy;
  private readonly maxGlobalConcurrency: number;
  private readonly perWorkerKindConcurrency: Record<WorkerKind, number>;
  private readonly herdrPool: ResolvedHerdrPoolConfig;
  private readonly pendingVerifyTimeoutMs: number;
  private readonly onRecoveredResume?: (
    record: TaskRecord,
    payload: unknown,
  ) => Promise<void> | void;
  private readonly runners = new Map<WorkerKind, WorkerRunner>();
  private readonly tasks = new Map<string, InternalTaskState>();
  private readonly waves = new Map<string, DurableWaveRecord>();
  private readonly pendingQueue: PendingQueueEntry[] = [];
  private readonly pendingResumeQueue: PendingResumeEntry[] = [];
  private readonly activeSlots = new Map<string, WorkerKind>();
  private readonly activeHerdrAgentSlots = new Map<string, HerdrAgentKind>();
  private readonly herdrAgentHealth = new Map<HerdrAgentKind, HerdrAgentHealthState>();
  private herdrPoolCooldownTimer?: NodeJS.Timeout;
  private readonly pendingVerifyTimers = new Map<string, PendingVerifyEntry>();
  private readonly cancellingWaves = new Set<string>();
  private readonly repoLocks = new Map<string, Promise<void>>();
  private stopping = false;

  constructor(options: TaskSupervisorOptions) {
    this.bus = new SocketBusServer(options.socketPath);
    this.ledger = options.ledger;
    if (options.tern) {
      this.worktreeAdapter = { kind: "tern", adapter: options.tern };
    } else if (options.herdr) {
      this.worktreeAdapter = { kind: "herdr", adapter: options.herdr };
    } else {
      this.worktreeAdapter = { kind: "tern", adapter: new TernAdapter() };
    }
    if (options.durableStore) {
      this.durableStore = options.durableStore;
      this.ownsDurableStore = false;
    } else if (options.storePath) {
      this.durableStore = new DurableTaskStore(options.storePath);
      this.ownsDurableStore = true;
    } else {
      this.durableStore = undefined;
      this.ownsDurableStore = false;
    }
    this.undoLedger = new UndoLedger({
      store: this.durableStore,
      checkpointRoot: options.undoCheckpointRoot,
    });
    this.cleanupWorktreeOnExit = options.cleanupWorktreeOnExit ?? false;
    this.artifactDir =
      options.artifactDir ??
      process.env.PA_ARTIFACTS_DIR?.trim() ??
      (options.storePath ? path.join(path.dirname(options.storePath), "artifacts") : undefined);
    this.artifactRetentionMs =
      parsePositiveInt(options.artifactRetentionMs) ??
      parsePositiveInt(process.env.PA_ARTIFACT_TTL_MS) ??
      DEFAULT_ARTIFACT_RETENTION_MS;
    this.artifactMaxFiles =
      parsePositiveInt(options.artifactMaxFiles) ?? DEFAULT_ARTIFACT_MAX_FILES;
    this.artifactCleanupIntervalMs =
      parsePositiveInt(options.artifactCleanupIntervalMs) ?? DEFAULT_ARTIFACT_CLEANUP_INTERVAL_MS;
    this.worktreeAutoMerge =
      options.worktreeAutoMerge ?? process.env.PA_WORKTREE_AUTO_MERGE === "1";
    this.defaultMergeStrategy = resolveDefaultMergeStrategy(options.worktreeMergeStrategy);
    this.maxGlobalConcurrency = resolveMaxGlobalConcurrency(options.concurrency?.maxGlobal);
    this.herdrPool = resolveHerdrPoolConfig(options.herdrPool);
    this.perWorkerKindConcurrency = resolvePerWorkerKindConcurrency(
      options.concurrency?.perWorkerKind,
    );
    if (parsePositiveInt(options.concurrency?.perWorkerKind?.herdr) === undefined) {
      const poolLimitSum = this.herdrPool.order.reduce(
        (sum, agent) => sum + this.getHerdrAgentLimit(agent),
        0,
      );
      this.perWorkerKindConcurrency.herdr = Math.max(
        DEFAULT_PER_WORKER_KIND_CONCURRENCY.herdr,
        poolLimitSum,
      );
    }
    this.pendingVerifyTimeoutMs =
      parsePositiveInt(options.pendingVerifyTimeoutMs) ?? DEFAULT_PENDING_VERIFY_TIMEOUT_MS;
    this.onRecoveredResume = options.onRecoveredResume;
  }

  get socketPath(): string {
    return this.bus.path;
  }

  async start(): Promise<void> {
    await this.bus.start();
    if (this.artifactDir) {
      this.cleanupArtifacts();
      if (!this.artifactCleanupTimer && this.artifactCleanupIntervalMs > 0) {
        this.artifactCleanupTimer = setInterval(() => {
          if (!this.stopping) {
            this.cleanupArtifacts();
          }
        }, this.artifactCleanupIntervalMs);
        this.artifactCleanupTimer.unref();
      }
    }
  }

  cleanupArtifacts(overrides?: Partial<CleanupArtifactsOptions>): CleanupArtifactsResult {
    const dir = overrides?.artifactDir ?? this.artifactDir;
    if (!dir) {
      return { scanned: 0, deleted: 0, skipped: 0, deletedPaths: [], errors: [] };
    }
    const excludePaths = new Set<string>(overrides?.excludePaths ?? []);
    for (const state of this.tasks.values()) {
      if (!TERMINAL_TASK_STATUSES.has(state.record.status)) {
        const artifactPath = findWorkerOutputArtifactPath(state.record.receipt);
        if (artifactPath) {
          excludePaths.add(artifactPath);
        }
      }
    }
    return cleanupExpiredArtifacts({
      artifactDir: dir,
      maxAgeMs: overrides?.maxAgeMs ?? this.artifactRetentionMs,
      maxFiles: overrides?.maxFiles ?? this.artifactMaxFiles,
      nowMs: overrides?.nowMs,
      excludePaths,
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearHerdrCooldownTimer();
    if (this.artifactCleanupTimer) {
      clearInterval(this.artifactCleanupTimer);
      this.artifactCleanupTimer = undefined;
    }
    for (const entry of this.pendingVerifyTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingVerifyTimers.clear();

    const queued = this.pendingQueue.splice(0, this.pendingQueue.length);
    for (const entry of queued) {
      entry.state.controller.abort(new Error("Supervisor stopping"));
      entry.state.completionResolver?.({ ...entry.state.record });
    }

    const queuedResumes = this.pendingResumeQueue.splice(0, this.pendingResumeQueue.length);
    for (const entry of queuedResumes) {
      entry.state.controller.abort(new Error("Supervisor stopping"));
      entry.state.resumeResolver = undefined;
      entry.state.resumeRejecter = undefined;
      entry.reject?.(new Error("Supervisor stopping"));
    }

    for (const state of this.tasks.values()) {
      if (
        state.record.status === "queued" ||
        state.record.status === "running" ||
        state.record.status === "blocked"
      ) {
        state.controller.abort(new Error("Supervisor stopping"));
        state.resumeRejecter?.(new Error("Supervisor stopping"));
      }
    }
    await this.bus.close();
    if (this.ownsDurableStore && this.durableStore) {
      this.durableStore.close();
    }
  }

  registerRunner(workerKind: WorkerKind, runner: WorkerRunner): this {
    this.runners.set(workerKind, runner);
    return this;
  }

  private createWorktreeViaAdapter(
    repoRoot: string,
    taskId: string,
    baseBranch?: string,
  ): Promise<HerdrWorktreeResult> {
    if (this.worktreeAdapter.kind === "tern") {
      return this.worktreeAdapter.adapter.createWorktree(repoRoot, taskId, baseBranch);
    }
    return this.worktreeAdapter.adapter.createWorktree(repoRoot, taskId, baseBranch);
  }

  private removeWorktreeViaAdapter(
    repoRoot: string,
    worktreePath: string,
    workspaceId?: string,
    options?: RemoveWorktreeOptions,
  ): Promise<void> {
    if (this.worktreeAdapter.kind === "tern") {
      return this.worktreeAdapter.adapter.removeWorktree(repoRoot, worktreePath, options);
    }
    return this.worktreeAdapter.adapter.removeWorktree(
      repoRoot,
      worktreePath,
      workspaceId,
      options,
    );
  }

  private async withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
    const key = safeRealpath(path.resolve(repoRoot));
    const prev = this.repoLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => gate);
    this.repoLocks.set(key, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.repoLocks.get(key) === chain) {
        this.repoLocks.delete(key);
      }
    }
  }

  private resolveTaskWorktreeInfo(taskId: string): ResolvedWorktreeInfo | undefined {
    const state = this.tasks.get(taskId);
    const persisted = this.durableStore?.getTask(taskId);
    const persistedRecord = persisted ? durableRecordToTaskRecord(persisted) : undefined;
    const spec = state?.spec ?? parseSpecJson(persisted?.specJson);
    const record = state?.record ?? persistedRecord;
    if (!record) {
      return undefined;
    }

    const worktreePath =
      state?.worktree?.worktreePath ?? record.worktreePath ?? persistedRecord?.worktreePath;
    const repoRoot =
      state?.worktree?.repoRoot ??
      record.repoRoot ??
      persistedRecord?.repoRoot ??
      spec?.repoRoot ??
      inferRepoRootFromWorktreePath(worktreePath);
    const branch =
      state?.worktree?.branch ??
      record.worktreeBranch ??
      persistedRecord?.worktreeBranch ??
      (repoRoot && worktreePath ? inferManagedBranch(repoRoot, worktreePath) : undefined);

    return {
      taskId: record.taskId,
      goal: record.goal,
      status: record.status,
      repoRoot,
      worktreePath,
      branch,
      workspaceId:
        state?.worktree?.workspaceId ??
        record.worktreeWorkspaceId ??
        persistedRecord?.worktreeWorkspaceId,
      baseRef: record.worktreeBaseRef ?? persistedRecord?.worktreeBaseRef,
      worktreeState: record.worktreeState ?? persistedRecord?.worktreeState,
      mergedCommit: record.worktreeMergedCommit ?? persistedRecord?.worktreeMergedCommit,
      spec,
      receipt: record.receipt ?? persistedRecord?.receipt,
      updatedAt: record.updatedAt,
    };
  }

  private applyWorktreeStatePatch(
    taskId: string,
    patch: {
      worktreeState?: WorktreeState;
      worktreeMergedCommit?: string;
      clearLiveWorktree?: boolean;
      receiptState?: WorktreeState;
    },
  ): void {
    const state = this.tasks.get(taskId);
    const now = new Date().toISOString();
    let updatedReceiptJson: string | undefined;

    if (state) {
      if (patch.clearLiveWorktree) {
        state.worktree = undefined;
      }
      if (patch.worktreeState !== undefined) {
        state.record.worktreeState = patch.worktreeState;
      }
      if (patch.worktreeMergedCommit !== undefined) {
        state.record.worktreeMergedCommit = patch.worktreeMergedCommit;
      }
      if (patch.receiptState && state.record.receipt?.worktree) {
        state.record.receipt = {
          ...state.record.receipt,
          worktree: {
            ...state.record.receipt.worktree,
            state: patch.receiptState,
          },
        };
        updatedReceiptJson = JSON.stringify(state.record.receipt);
      }
      state.record.updatedAt = now;
    }

    if (!updatedReceiptJson && patch.receiptState && this.durableStore) {
      const persisted = this.durableStore.getTask(taskId);
      if (persisted?.receiptJson) {
        try {
          const parsed = WorkerDoneReceiptSchema.safeParse(JSON.parse(persisted.receiptJson));
          if (parsed.success && parsed.data.worktree) {
            updatedReceiptJson = JSON.stringify({
              ...parsed.data,
              worktree: {
                ...parsed.data.worktree,
                state: patch.receiptState,
              },
            });
          }
        } catch {
          // Ignore malformed persisted receipt JSON.
        }
      }
    }

    this.durableStore?.updateWorktreeState(taskId, {
      worktreeState: patch.worktreeState,
      worktreeMergedCommit: patch.worktreeMergedCommit,
      receiptJson: updatedReceiptJson,
      updatedAt: now,
    });
  }

  getTask(taskId: string): TaskRecord | undefined {
    const state = this.tasks.get(taskId);
    if (state) {
      return { ...state.record };
    }
    const persisted = this.durableStore?.getTask(taskId);
    return persisted ? durableRecordToTaskRecord(persisted) : undefined;
  }

  getTaskSpec(taskId: string): WorkerTaskSpec | undefined {
    const inMemory = this.tasks.get(taskId)?.spec;
    if (inMemory) {
      return { ...inMemory };
    }
    return parseSpecJson(this.durableStore?.getTask(taskId)?.specJson);
  }

  listTasks(): TaskRecord[] {
    const merged = new Map<string, TaskRecord>();
    if (this.durableStore) {
      for (const persisted of this.durableStore.listTasks()) {
        merged.set(persisted.taskId, durableRecordToTaskRecord(persisted));
      }
    }
    for (const [taskId, state] of this.tasks.entries()) {
      merged.set(taskId, { ...state.record });
    }
    return Array.from(merged.values());
  }

  async cleanupWorktree(taskId: string, opts: CleanupWorktreeOptions = {}): Promise<boolean> {
    const initial = this.resolveTaskWorktreeInfo(taskId);
    if (!initial?.repoRoot || !initial.worktreePath) {
      return false;
    }

    return this.withRepoLock(initial.repoRoot, async () => {
      const info = this.resolveTaskWorktreeInfo(taskId);
      if (!info?.repoRoot || !info.worktreePath) {
        return false;
      }
      if (
        !opts.force &&
        (info.worktreeState === "pending_merge" || info.worktreeState === "conflict")
      ) {
        return false;
      }
      const hasLiveWorktree = Boolean(this.tasks.get(taskId)?.worktree);
      const existsOnDisk = fs.existsSync(info.worktreePath);
      if (!hasLiveWorktree && !existsOnDisk) {
        return false;
      }

      await this.removeWorktreeViaAdapter(info.repoRoot, info.worktreePath, info.workspaceId, {
        force: true,
        deleteBranch: true,
        branch: info.branch,
      });

      const nextState: WorktreeState | undefined =
        info.worktreeState === "merged" || info.worktreeState === "discarded"
          ? info.worktreeState
          : "cleaned";
      this.applyWorktreeStatePatch(taskId, {
        worktreeState: nextState,
        clearLiveWorktree: true,
        receiptState: nextState,
      });
      return true;
    });
  }

  async mergeWorktree(
    taskId: string,
    opts: MergeWorktreeOptions = {},
  ): Promise<WorktreeMergeResult> {
    const initial = this.resolveTaskWorktreeInfo(taskId);
    if (!initial?.repoRoot || (!initial.worktreePath && !initial.branch)) {
      return {
        taskId,
        ok: false,
        status: "missing_worktree",
        conflictedFiles: [],
        cleaned: false,
        message: `Task "${taskId}" has no worktree to merge`,
      };
    }

    return this.withRepoLock(initial.repoRoot, async () => {
      const info = this.resolveTaskWorktreeInfo(taskId);
      if (!info?.repoRoot || (!info.worktreePath && !info.branch)) {
        return {
          taskId,
          ok: false,
          status: "missing_worktree",
          conflictedFiles: [],
          cleaned: false,
          message: `Task "${taskId}" has no worktree to merge`,
        };
      }

      if (info.worktreeState === "merged") {
        return {
          taskId,
          ok: true,
          status: "merged",
          repoRoot: info.repoRoot,
          worktreePath: info.worktreePath,
          branch: info.branch,
          commitSha: info.mergedCommit,
          conflictedFiles: [],
          cleaned: !info.worktreePath || !fs.existsSync(info.worktreePath),
          message: `Worktree for task "${taskId}" was already merged`,
        };
      }

      if (info.worktreeState === "discarded") {
        return {
          taskId,
          ok: false,
          status: "missing_worktree",
          repoRoot: info.repoRoot,
          worktreePath: info.worktreePath,
          branch: info.branch,
          conflictedFiles: [],
          cleaned: true,
          message: `Worktree for task "${taskId}" was already discarded`,
        };
      }

      const branch =
        info.branch ??
        (info.worktreePath ? inferManagedBranch(info.repoRoot, info.worktreePath) : undefined);
      if (!branch) {
        return {
          taskId,
          ok: false,
          status: "missing_worktree",
          repoRoot: info.repoRoot,
          worktreePath: info.worktreePath,
          conflictedFiles: [],
          cleaned: false,
          message: `Task "${taskId}" has no worktree branch to merge`,
        };
      }

      const wtExists = info.worktreePath ? fs.existsSync(info.worktreePath) : false;
      const brExists = await branchExists(info.repoRoot, branch);
      if (!wtExists && !brExists) {
        return {
          taskId,
          ok: false,
          status: "missing_worktree",
          repoRoot: info.repoRoot,
          worktreePath: info.worktreePath,
          branch,
          conflictedFiles: [],
          cleaned: false,
          message: `Worktree and branch "${branch}" for task "${taskId}" are missing`,
        };
      }

      const strategy = opts.strategy ?? info.spec?.mergeStrategy ?? this.defaultMergeStrategy;
      const mergeResult = await mergeWorktreeBranch({
        repoRoot: info.repoRoot,
        worktreePath: info.worktreePath,
        branch,
        baseRef: info.baseRef,
        taskId,
        goal: info.goal,
        strategy,
      });

      const shouldCleanup = opts.cleanup !== false;
      let cleaned = false;

      if (mergeResult.status === "merged") {
        if (shouldCleanup) {
          try {
            if (info.worktreePath && fs.existsSync(info.worktreePath)) {
              await this.removeWorktreeViaAdapter(
                info.repoRoot,
                info.worktreePath,
                info.workspaceId,
                {
                  force: true,
                  deleteBranch: true,
                  branch,
                },
              );
            } else {
              await deleteWorktreeBranch(info.repoRoot, info.worktreePath ?? "", branch);
            }
            cleaned = true;
          } catch {
            cleaned = false;
          }
        }
        this.applyWorktreeStatePatch(taskId, {
          worktreeState: "merged",
          worktreeMergedCommit: mergeResult.commitSha,
          clearLiveWorktree: cleaned,
          receiptState: "merged",
        });
      } else if (mergeResult.status === "no_changes") {
        if (shouldCleanup) {
          try {
            if (info.worktreePath && fs.existsSync(info.worktreePath)) {
              await this.removeWorktreeViaAdapter(
                info.repoRoot,
                info.worktreePath,
                info.workspaceId,
                {
                  force: true,
                  deleteBranch: true,
                  branch,
                },
              );
            } else {
              await deleteWorktreeBranch(info.repoRoot, info.worktreePath ?? "", branch);
            }
            cleaned = true;
          } catch {
            cleaned = false;
          }
        }
        if (cleaned) {
          this.applyWorktreeStatePatch(taskId, {
            worktreeState: "cleaned",
            clearLiveWorktree: true,
            receiptState: "cleaned",
          });
        }
      } else if (mergeResult.status === "conflict") {
        this.applyWorktreeStatePatch(taskId, {
          worktreeState: "conflict",
          receiptState: "conflict",
        });
      } else if (mergeResult.status === "dirty_main_repo") {
        this.applyWorktreeStatePatch(taskId, {
          worktreeState: "pending_merge",
          receiptState: "pending_merge",
        });
      }

      return { ...mergeResult, cleaned };
    });
  }

  async discardWorktree(
    taskId: string,
    opts: DiscardWorktreeOptions = {},
  ): Promise<DiscardWorktreeResult> {
    const initial = this.resolveTaskWorktreeInfo(taskId);
    if (!initial) {
      return {
        taskId,
        ok: false,
        status: "missing_worktree",
        message: `Unknown task "${taskId}"`,
      };
    }
    if (!initial.repoRoot) {
      if (initial.worktreeState === "discarded") {
        return {
          taskId,
          ok: true,
          status: "already_discarded",
          message: `Worktree for task "${taskId}" was already discarded`,
        };
      }
      if (initial.worktreeState === "merged") {
        return {
          taskId,
          ok: false,
          status: "already_merged",
          message: `Worktree for task "${taskId}" was already merged`,
        };
      }
      return {
        taskId,
        ok: false,
        status: "missing_worktree",
        message: `Task "${taskId}" has no worktree repository root`,
      };
    }

    return this.withRepoLock(initial.repoRoot, async () => {
      const info = this.resolveTaskWorktreeInfo(taskId);
      if (!info?.repoRoot) {
        return {
          taskId,
          ok: false,
          status: "missing_worktree",
          message: `Task "${taskId}" has no worktree`,
        };
      }

      if (info.worktreeState === "discarded") {
        return {
          taskId,
          ok: true,
          status: "already_discarded",
          message: `Worktree for task "${taskId}" was already discarded`,
        };
      }

      if (info.worktreeState === "merged" && !opts.force) {
        return {
          taskId,
          ok: false,
          status: "already_merged",
          message: `Worktree for task "${taskId}" was already merged`,
        };
      }

      const branch =
        info.branch ??
        (info.worktreePath ? inferManagedBranch(info.repoRoot, info.worktreePath) : undefined);
      const wtExists = info.worktreePath ? fs.existsSync(info.worktreePath) : false;
      const brExists = branch ? await branchExists(info.repoRoot, branch) : false;
      if (!wtExists && !brExists) {
        const shouldConverge =
          opts.force === true ||
          info.worktreeState === "active" ||
          info.worktreeState === "pending_merge" ||
          info.worktreeState === "conflict";
        if (shouldConverge) {
          this.applyWorktreeStatePatch(taskId, {
            worktreeState: "discarded",
            clearLiveWorktree: true,
            receiptState: "discarded",
          });
          return {
            taskId,
            ok: true,
            status: "discarded",
            message: `Worktree and branch for task "${taskId}" are already gone; marked as discarded`,
          };
        }
        return {
          taskId,
          ok: false,
          status: "missing_worktree",
          message: `Worktree for task "${taskId}" does not exist`,
        };
      }

      try {
        if (info.worktreePath && wtExists) {
          await this.removeWorktreeViaAdapter(info.repoRoot, info.worktreePath, info.workspaceId, {
            force: true,
            deleteBranch: true,
            branch,
          });
        } else if (branch) {
          await deleteWorktreeBranch(info.repoRoot, info.worktreePath ?? "", branch);
        }

        this.applyWorktreeStatePatch(taskId, {
          worktreeState: "discarded",
          clearLiveWorktree: true,
          receiptState: "discarded",
        });

        return {
          taskId,
          ok: true,
          status: "discarded",
          message: `Discarded worktree for task "${taskId}"`,
        };
      } catch (err) {
        return {
          taskId,
          ok: false,
          status: "error",
          message: `Failed to discard worktree: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    });
  }

  async listWorktrees(repoRoot?: string): Promise<WorktreeSummary[]> {
    const taskByPath = new Map<string, TaskRecord>();
    const roots = new Set<string>();
    const normalizedFilter = repoRoot ? safeRealpath(path.resolve(repoRoot)) : undefined;

    if (normalizedFilter) {
      roots.add(path.resolve(repoRoot as string));
    }

    const collectTask = (rec: TaskRecord) => {
      if (!rec.worktreePath) {
        return;
      }
      const inferredRoot = rec.repoRoot ?? inferRepoRootFromWorktreePath(rec.worktreePath);
      if (normalizedFilter && inferredRoot) {
        if (safeRealpath(path.resolve(inferredRoot)) !== normalizedFilter) {
          return;
        }
      } else if (normalizedFilter && !inferredRoot) {
        return;
      }
      if (!normalizedFilter && inferredRoot) {
        roots.add(path.resolve(inferredRoot));
      }
      taskByPath.set(safeRealpath(rec.worktreePath), rec);
    };

    if (this.durableStore) {
      for (const persisted of this.durableStore.listTasksWithWorktree()) {
        collectTask(durableRecordToTaskRecord(persisted));
      }
    }
    for (const state of this.tasks.values()) {
      collectTask(state.record);
    }

    const summaries: WorktreeSummary[] = [];
    const seenPaths = new Set<string>();

    for (const root of roots) {
      if (!fs.existsSync(root)) {
        continue;
      }
      let mainHead: string | undefined;
      let entries: Awaited<ReturnType<typeof listGitWorktrees>> = [];
      try {
        mainHead = await getGitHeadSha(root);
        entries = await listGitWorktrees(root);
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.managed) {
          continue;
        }
        const realKey = safeRealpath(entry.worktreePath);
        seenPaths.add(realKey);
        const matched = taskByPath.get(realKey);
        let dirty = false;
        let aheadCount = 0;
        let changedFilesCount = 0;
        if (fs.existsSync(entry.worktreePath)) {
          try {
            const st = await getWorktreeStatus(
              entry.worktreePath,
              matched?.worktreeBaseRef ?? mainHead,
            );
            dirty = st.dirty;
            aheadCount = st.aheadCount;
            changedFilesCount = st.changedFilesCount;
          } catch {
            // Leave counts at zero if worktree metadata is unreadable.
          }
        }
        summaries.push({
          taskId: matched?.taskId,
          repoRoot: root,
          worktreePath: entry.worktreePath,
          branch: entry.branch ?? matched?.worktreeBranch,
          state: matched?.worktreeState ?? "orphan",
          dirty,
          aheadCount,
          changedFilesCount,
          updatedAt: matched?.updatedAt,
        });
      }
    }

    for (const [realKey, rec] of taskByPath.entries()) {
      if (seenPaths.has(realKey)) {
        continue;
      }
      if (
        rec.worktreeState === "pending_merge" ||
        rec.worktreeState === "conflict" ||
        rec.worktreeState === "active"
      ) {
        const inferredRoot = rec.repoRoot ?? inferRepoRootFromWorktreePath(rec.worktreePath) ?? "";
        summaries.push({
          taskId: rec.taskId,
          repoRoot: inferredRoot,
          worktreePath: rec.worktreePath ?? "",
          branch: rec.worktreeBranch,
          state: rec.worktreeState,
          dirty: false,
          aheadCount: 0,
          changedFilesCount: 0,
          updatedAt: rec.updatedAt,
        });
      }
    }

    summaries.sort((a, b) => {
      if (a.updatedAt && b.updatedAt) {
        return b.updatedAt.localeCompare(a.updatedAt);
      }
      if (a.updatedAt) return -1;
      if (b.updatedAt) return 1;
      return a.worktreePath.localeCompare(b.worktreePath);
    });

    return summaries;
  }

  async pruneWorktrees(
    repoRoot: string,
    opts: PruneOrphanWorktreesOptions = {},
  ): Promise<PruneOrphanWorktreesResult> {
    return this.withRepoLock(repoRoot, async () => {
      const protectedPaths = new Set<string>();
      const consider = (rec: TaskRecord) => {
        if (!rec.worktreePath) {
          return;
        }
        const isActiveTask =
          rec.status === "queued" || rec.status === "running" || rec.status === "blocked";
        const isProtectedWorktree =
          rec.worktreeState === "pending_merge" || rec.worktreeState === "conflict";
        if (isActiveTask || isProtectedWorktree) {
          protectedPaths.add(rec.worktreePath);
        }
      };

      if (this.durableStore) {
        for (const persisted of this.durableStore.listTasksWithWorktree()) {
          consider(durableRecordToTaskRecord(persisted));
        }
      }
      for (const state of this.tasks.values()) {
        consider(state.record);
      }

      return pruneOrphanWorktrees(repoRoot, protectedPaths, opts);
    });
  }

  async waitForTask(taskId: string): Promise<TaskRecord> {
    const state = this.tasks.get(taskId);
    if (!state) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    if (state.completionPromise) {
      return state.completionPromise;
    }
    return { ...state.record };
  }

  recover(): RecoverResult {
    if (!this.durableStore) {
      return { recoveredBlocked: [], markedInterrupted: [], settledInterruptedWaves: [] };
    }

    const recoveredBlocked: TaskRecord[] = [];
    const markedInterrupted: TaskRecord[] = [];
    const active = this.durableStore.listActiveTasks();

    for (const durable of active) {
      const existing = this.tasks.get(durable.taskId);
      if (existing && !existing.isRecoveredBlocked && existing.completionPromise) {
        continue;
      }

      if (durable.status === "blocked") {
        const record = durableRecordToTaskRecord(durable);
        const controller = new AbortController();
        const state: InternalTaskState = {
          record,
          controller,
          isRecoveredBlocked: true,
          events: [],
          messages: [],
          steeringInbox: [],
        };

        state.completionPromise = new Promise<TaskRecord>((resolveCompletion) => {
          state.resumeResolver = (payload: unknown) => {
            const resumedAt = Date.now();
            void (async () => {
              try {
                if (this.onRecoveredResume) {
                  await this.onRecoveredResume({ ...state.record }, payload);
                } else if (isApprovalDenied(payload)) {
                  const message = "Approval denied";
                  state.record.status = "cancelled";
                  state.record.error = message;
                  state.record.blockKind = undefined;
                  state.record.blockReason = undefined;
                  state.record.updatedAt = new Date().toISOString();
                  this.persistTask(state.record);
                  this.emitExitEvent({
                    type: "exit",
                    taskId: state.record.taskId,
                    workerKind: state.record.workerKind,
                    exitCode: 1,
                    stderr: message,
                    durationMs: Math.max(0, Date.now() - resumedAt),
                    ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
                    timestamp: state.record.updatedAt,
                  });
                  if (state.record.waveId) {
                    this.maybeSettleWave(state.record.waveId);
                  }
                  resolveCompletion({ ...state.record });
                  return;
                }
                state.record.status = "completed";
                state.record.updatedAt = new Date().toISOString();
                this.persistTask(state.record);
                this.emitExitEvent({
                  type: "exit",
                  taskId: state.record.taskId,
                  workerKind: state.record.workerKind,
                  exitCode: 0,
                  durationMs: Math.max(0, Date.now() - resumedAt),
                  ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
                  timestamp: state.record.updatedAt,
                });
                if (state.record.waveId) {
                  this.maybeSettleWave(state.record.waveId);
                }
                resolveCompletion({ ...state.record });
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                const cancelled = state.controller.signal.aborted;
                if (this.ledger && !cancelled) {
                  this.ledger.appendFailure({
                    taskId: state.record.taskId,
                    workerKind: state.record.workerKind,
                    commandOrAction: state.record.goal,
                    exitCode: 1,
                    stderr: message,
                  });
                }
                state.record.status = cancelled ? "cancelled" : "failed";
                state.record.error = message;
                state.record.updatedAt = new Date().toISOString();
                this.persistTask(state.record);
                this.emitExitEvent({
                  type: "exit",
                  taskId: state.record.taskId,
                  workerKind: state.record.workerKind,
                  exitCode: 1,
                  stderr: message,
                  durationMs: Math.max(0, Date.now() - resumedAt),
                  ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
                  timestamp: state.record.updatedAt,
                });
                if (state.record.waveId) {
                  this.maybeSettleWave(state.record.waveId);
                }
                resolveCompletion({ ...state.record });
              }
            })();
          };

          state.resumeRejecter = (err: Error) => {
            if (this.stopping) {
              // Preserve persisted "blocked" status across graceful shutdown.
              resolveCompletion({ ...state.record });
              return;
            }
            const message = err.message || "Cancelled by supervisor";
            state.record.status = "cancelled";
            state.record.error = message;
            state.record.blockKind = undefined;
            state.record.blockReason = undefined;
            state.record.updatedAt = new Date().toISOString();
            this.persistTask(state.record);
            this.emitExitEvent({
              type: "exit",
              taskId: state.record.taskId,
              workerKind: state.record.workerKind,
              exitCode: 1,
              stderr: message,
              durationMs: 0,
              ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
              timestamp: state.record.updatedAt,
            });
            if (state.record.waveId) {
              this.maybeSettleWave(state.record.waveId);
            }
            resolveCompletion({ ...state.record });
          };
        });

        this.tasks.set(record.taskId, state);
        recoveredBlocked.push({ ...record });
      } else {
        const record = durableRecordToTaskRecord(durable);
        record.status = "interrupted";
        record.error = "Process interrupted before completion";
        record.updatedAt = new Date().toISOString();

        this.tasks.set(record.taskId, {
          record,
          controller: new AbortController(),
          events: [],
          messages: [],
          steeringInbox: [],
        });
        this.persistTask(record);
        this.ledger?.appendFailure({
          taskId: record.taskId,
          workerKind: record.workerKind,
          commandOrAction: record.goal,
          exitCode: 1,
          stderr: record.error,
        });
        markedInterrupted.push({ ...record });
      }
    }

    const settledInterruptedWaves: DurableWaveRecord[] = [];
    for (const activeWave of this.durableStore.listWaves(["active"])) {
      this.waves.set(activeWave.waveId, { ...activeWave, taskIds: [...activeWave.taskIds] });
      const settled = this.maybeSettleWave(activeWave.waveId);
      if (settled) {
        settledInterruptedWaves.push(settled);
      }
    }

    return { recoveredBlocked, markedInterrupted, settledInterruptedWaves };
  }

  getWave(waveId: string): DurableWaveRecord | undefined {
    const inMemory = this.waves.get(waveId);
    if (inMemory) {
      return { ...inMemory, taskIds: [...inMemory.taskIds] };
    }
    const persisted = this.durableStore?.getWave(waveId);
    return persisted ? { ...persisted, taskIds: [...persisted.taskIds] } : undefined;
  }

  listWaves(statuses?: WaveStatus[]): DurableWaveRecord[] {
    if (statuses && statuses.length === 0) {
      return [];
    }
    const allowed = statuses ? new Set(statuses) : undefined;
    const merged = new Map<string, DurableWaveRecord>();
    if (this.durableStore) {
      for (const persisted of this.durableStore.listWaves(statuses)) {
        merged.set(persisted.waveId, { ...persisted, taskIds: [...persisted.taskIds] });
      }
    }
    for (const [waveId, wave] of this.waves.entries()) {
      if (allowed && !allowed.has(wave.status)) {
        merged.delete(waveId);
        continue;
      }
      merged.set(waveId, { ...wave, taskIds: [...wave.taskIds] });
    }
    return Array.from(merged.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async dispatchBatch(input: DispatchBatchInput): Promise<DispatchBatchResult> {
    const parsed = BatchDispatchSpecSchema.parse({
      waveId: input.waveId,
      goal: input.goal,
      wakeMode: input.wakeMode ?? "all",
      tasks: input.tasks,
    });
    const waveId = parsed.waveId ?? `wave-${crypto.randomUUID().slice(0, 8)}`;
    const wakeMode = parsed.wakeMode;

    if (this.waves.has(waveId) || this.durableStore?.getWave(waveId)) {
      throw new Error(`Wave "${waveId}" already exists`);
    }

    const seenTaskIds = new Set<string>();
    const seenIdempotencyKeys = new Set<string>();
    for (const task of parsed.tasks) {
      if (seenTaskIds.has(task.taskId)) {
        throw new Error(`Duplicate taskId "${task.taskId}" in wave "${waveId}"`);
      }
      seenTaskIds.add(task.taskId);

      if (!this.runners.has(task.workerKind)) {
        throw new Error(`No runner registered for workerKind "${task.workerKind}"`);
      }

      const existing = this.tasks.get(task.taskId);
      if (
        existing &&
        (existing.record.status === "queued" ||
          existing.record.status === "running" ||
          existing.record.status === "blocked")
      ) {
        throw new Error(`Task "${task.taskId}" is already active`);
      }

      const metadataKey =
        typeof task.metadata?.idempotencyKey === "string" &&
        task.metadata.idempotencyKey.trim().length > 0
          ? task.metadata.idempotencyKey.trim()
          : undefined;
      if (metadataKey) {
        if (seenIdempotencyKeys.has(metadataKey)) {
          throw new Error(`Duplicate idempotencyKey "${metadataKey}" in wave "${waveId}"`);
        }
        seenIdempotencyKeys.add(metadataKey);
        if (this.durableStore) {
          const persisted = this.durableStore.getTaskByIdempotencyKey(metadataKey);
          if (persisted) {
            throw new Error(
              `Cannot reuse idempotencyKey "${metadataKey}" in wave "${waveId}" (already used by task "${persisted.taskId}" with status "${persisted.status}")`,
            );
          }
        }
      }
    }

    const now = new Date().toISOString();
    const taskIds = parsed.tasks.map((t) => t.taskId);
    const waveRecord: DurableWaveRecord = {
      waveId,
      goal: parsed.goal,
      wakeMode,
      totalCount: parsed.tasks.length,
      status: "active",
      taskIds,
      createdAt: now,
      updatedAt: now,
    };
    this.waves.set(waveId, { ...waveRecord, taskIds: [...taskIds] });
    this.durableStore?.upsertWave(waveRecord);

    const records: TaskRecord[] = [];
    for (let i = 0; i < parsed.tasks.length; i += 1) {
      const task = parsed.tasks[i];
      if (!task) {
        continue;
      }
      const record = await this.dispatch({
        ...task,
        waveId,
        wakeMode,
        waveIndex: i,
        waveTotal: parsed.tasks.length,
      });
      records.push(record);
    }

    return {
      waveId,
      wakeMode,
      taskIds,
      records,
    };
  }

  cancelWave(waveId: string, reason = "Wave cancelled by supervisor"): CancelWaveResult {
    const wave = this.loadWave(waveId);
    if (!wave) {
      throw new Error(`Unknown waveId: ${waveId}`);
    }
    if (wave.status !== "active") {
      return { waveId, cancelledTaskIds: [], status: wave.status };
    }

    for (const [taskId, entry] of Array.from(this.pendingVerifyTimers.entries())) {
      if (entry.waveId === waveId) {
        clearTimeout(entry.timer);
        this.pendingVerifyTimers.delete(taskId);
      }
    }

    this.cancellingWaves.add(waveId);
    const cancelledTaskIds: string[] = [];
    const cancelledIdSet = new Set<string>();
    try {
      for (const taskId of wave.taskIds) {
        const status = this.getTaskStatus(taskId);
        if (status === "queued" || status === "running" || status === "blocked") {
          cancelledTaskIds.push(taskId);
          cancelledIdSet.add(taskId);
          this.cancelTask(taskId, reason);
        }
      }
    } finally {
      this.cancellingWaves.delete(waveId);
    }

    let completedCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    let interruptedCount = 0;
    for (const taskId of wave.taskIds) {
      const status = this.getTaskStatus(taskId);
      if (cancelledIdSet.has(taskId) || status === "cancelled") {
        cancelledCount += 1;
      } else if (status === "completed") {
        completedCount += 1;
      } else if (status === "failed") {
        failedCount += 1;
      } else if (status === "interrupted") {
        interruptedCount += 1;
      }
    }

    const now = new Date().toISOString();
    wave.status = "cancelled";
    wave.updatedAt = now;
    wave.settledAt = now;
    this.waves.set(waveId, { ...wave, taskIds: [...wave.taskIds] });
    this.durableStore?.updateWaveStatus(waveId, "cancelled", { settledAt: now, updatedAt: now });
    this.emitWaveSettledEvent(wave, {
      completedCount,
      failedCount,
      cancelledCount,
      interruptedCount,
      timestamp: now,
    });

    return {
      waveId,
      cancelledTaskIds,
      status: "cancelled",
    };
  }

  ackTaskSettled(
    oldTaskId: string,
    opts?: { replacedByTaskId?: string },
  ): DurableWaveRecord | undefined {
    const pending = this.pendingVerifyTimers.get(oldTaskId);
    let waveId = pending?.waveId;
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingVerifyTimers.delete(oldTaskId);
    }

    if (!waveId) {
      waveId = this.findActiveWaveIdForTask(oldTaskId);
    }
    if (!waveId) {
      return undefined;
    }

    if (opts?.replacedByTaskId) {
      const wave = this.loadWave(waveId);
      if (wave?.status !== "active") {
        return wave ? { ...wave, taskIds: [...wave.taskIds] } : undefined;
      }
      const idx = wave.taskIds.indexOf(oldTaskId);
      if (idx !== -1) {
        const nextTaskIds = [...wave.taskIds];
        nextTaskIds[idx] = opts.replacedByTaskId;
        const updatedAt = new Date().toISOString();
        const updatedWave: DurableWaveRecord = {
          ...wave,
          taskIds: nextTaskIds,
          updatedAt,
        };
        this.waves.set(waveId, updatedWave);
        this.durableStore?.replaceWaveTaskId(waveId, oldTaskId, opts.replacedByTaskId);
        return (
          this.maybeSettleWave(waveId) ?? { ...updatedWave, taskIds: [...updatedWave.taskIds] }
        );
      }
      return this.maybeSettleWave(waveId) ?? { ...wave, taskIds: [...wave.taskIds] };
    }

    return this.maybeSettleWave(waveId) ?? this.getWave(waveId);
  }

  async dispatch(rawSpec: WorkerTaskSpec, options?: DispatchOptions): Promise<TaskRecord> {
    const spec = WorkerTaskSpecSchema.parse(rawSpec);
    const metadataKey =
      typeof spec.metadata?.idempotencyKey === "string" &&
      spec.metadata.idempotencyKey.trim().length > 0
        ? spec.metadata.idempotencyKey.trim()
        : undefined;
    const idempotencyKey = options?.idempotencyKey?.trim() || metadataKey || undefined;

    if (this.durableStore && idempotencyKey) {
      const persisted = this.durableStore.getTaskByIdempotencyKey(idempotencyKey);
      if (persisted) {
        return durableRecordToTaskRecord(persisted);
      }
    }

    const runner = this.runners.get(spec.workerKind);
    if (!runner) {
      throw new Error(`No runner registered for workerKind "${spec.workerKind}"`);
    }

    const existing = this.tasks.get(spec.taskId);
    if (
      existing &&
      (existing.record.status === "queued" ||
        existing.record.status === "running" ||
        existing.record.status === "blocked")
    ) {
      throw new Error(`Task "${spec.taskId}" is already active`);
    }

    const sednaSessionId =
      spec.workerKind === "sedna" || spec.workerKind === "ego"
        ? (spec.sednaSessionId ?? buildSessionId(spec.taskId))
        : spec.sednaSessionId;

    const now = new Date().toISOString();
    const record: TaskRecord = {
      taskId: spec.taskId,
      idempotencyKey,
      workerKind: spec.workerKind,
      goal: spec.goal,
      status: "queued",
      repoRoot: spec.repoRoot,
      sednaSessionId,
      waveId: spec.waveId,
      wakeMode: spec.wakeMode,
      waveIndex: spec.waveIndex,
      waveTotal: spec.waveTotal,
      attempt: 1,
      createdAt: now,
      updatedAt: now,
    };

    const controller = new AbortController();
    const state: InternalTaskState = {
      record,
      spec,
      controller,
      events: [],
      messages: [],
      steeringInbox: [],
    };
    state.completionPromise = new Promise<TaskRecord>((resolve) => {
      state.completionResolver = resolve;
    });
    this.tasks.set(spec.taskId, state);
    this.persistTask(record, {
      idempotencyKey,
      herdrAgent: spec.herdrAgent && spec.herdrAgent !== "auto" ? spec.herdrAgent : undefined,
      repoRoot: spec.repoRoot,
      waveId: spec.waveId,
      wakeMode: spec.wakeMode,
      waveIndex: spec.waveIndex,
      waveTotal: spec.waveTotal,
      specJson: JSON.stringify(spec),
    });
    this.durableStore?.updateTaskAttempt(spec.taskId, 1);
    if (spec.dependsOn && spec.dependsOn.length > 0) {
      this.durableStore?.upsertTaskEdges(spec.taskId, spec.dependsOn, {
        waveId: spec.waveId,
        joinPolicy: spec.joinPolicy ?? "all_ok",
      });
    }

    this.emitStateEvent(spec.taskId, spec.workerKind, "queued", `Queued ${spec.workerKind} task`);

    this.pendingQueue.push({ spec, runner, state });
    this.drainQueue();
    return { ...state.record };
  }

  getHerdrPoolStatus(): HerdrPoolAgentStatus[] {
    const now = Date.now();
    return this.herdrPool.order.map((agent) => {
      const cooldownRemainingMs = this.getHerdrCooldownRemainingMs(agent, now);
      return {
        agent,
        active: this.countActiveHerdrSlotsForAgent(agent),
        limit: this.getHerdrAgentLimit(agent),
        coolingDown: cooldownRemainingMs > 0,
        cooldownRemainingMs,
      };
    });
  }

  private getHerdrAgentLimit(agent: HerdrAgentKind): number {
    return this.herdrPool.perAgentConcurrency[agent] ?? 1;
  }

  private countActiveHerdrSlotsForAgent(agent: HerdrAgentKind): number {
    let count = 0;
    for (const activeAgent of this.activeHerdrAgentSlots.values()) {
      if (activeAgent === agent) {
        count += 1;
      }
    }
    return count;
  }

  private getHerdrAgentHealth(agent: HerdrAgentKind): HerdrAgentHealthState {
    let state = this.herdrAgentHealth.get(agent);
    if (!state) {
      state = { failures: [], cooldownUntil: 0 };
      this.herdrAgentHealth.set(agent, state);
    }
    return state;
  }

  private isHerdrAgentCoolingDown(agent: HerdrAgentKind, now = Date.now()): boolean {
    const health = this.getHerdrAgentHealth(agent);
    if (health.cooldownUntil > now) {
      return true;
    }
    if (health.cooldownUntil > 0) {
      health.cooldownUntil = 0;
      const cutoff = now - this.herdrPool.failureWindowMs;
      health.failures = health.failures.filter((ts) => ts >= cutoff);
    }
    return false;
  }

  private getHerdrCooldownRemainingMs(agent: HerdrAgentKind, now = Date.now()): number {
    if (!this.isHerdrAgentCoolingDown(agent, now)) {
      return 0;
    }
    return Math.max(0, this.getHerdrAgentHealth(agent).cooldownUntil - now);
  }

  private isHerdrAgentHealthy(agent: HerdrAgentKind, now = Date.now()): boolean {
    if (this.isHerdrAgentCoolingDown(agent, now)) {
      return false;
    }
    if (this.herdrPool.isAgentHealthy) {
      return this.herdrPool.isAgentHealthy(agent);
    }
    return true;
  }

  private recordHerdrAgentSuccess(agent: HerdrAgentKind): void {
    const health = this.getHerdrAgentHealth(agent);
    health.failures = [];
    health.cooldownUntil = 0;
  }

  private recordHerdrAgentFailure(
    agent: HerdrAgentKind,
    errorText: string,
    now = Date.now(),
  ): void {
    const health = this.getHerdrAgentHealth(agent);
    if (HERDR_RATE_LIMIT_RE.test(errorText)) {
      health.failures = [now];
      health.cooldownUntil = now + this.herdrPool.cooldownMs;
      return;
    }
    const cutoff = now - this.herdrPool.failureWindowMs;
    health.failures = health.failures.filter((ts) => ts >= cutoff);
    health.failures.push(now);
    if (health.failures.length >= this.herdrPool.failureThreshold) {
      health.cooldownUntil = now + this.herdrPool.cooldownMs;
    }
  }

  private selectHerdrSlot(spec: WorkerTaskSpec, now = Date.now()): HerdrSlotSelection | undefined {
    if (spec.herdrAgent && spec.herdrAgent !== "auto") {
      const explicitAgent = spec.herdrAgent;
      if (
        this.countActiveHerdrSlotsForAgent(explicitAgent) < this.getHerdrAgentLimit(explicitAgent)
      ) {
        return { agent: explicitAgent };
      }
      return undefined;
    }

    const primary = this.herdrPool.order[0];
    for (const agent of this.herdrPool.order) {
      if (!this.isHerdrAgentHealthy(agent, now)) {
        continue;
      }
      if (this.countActiveHerdrSlotsForAgent(agent) >= this.getHerdrAgentLimit(agent)) {
        continue;
      }
      if (primary && agent !== primary) {
        return {
          agent,
          overflowFrom: primary,
          overflowReason: this.isHerdrAgentCoolingDown(primary, now) ? "cooldown" : "busy",
        };
      }
      return { agent };
    }
    return undefined;
  }

  private clearHerdrCooldownTimer(): void {
    if (this.herdrPoolCooldownTimer) {
      clearTimeout(this.herdrPoolCooldownTimer);
      this.herdrPoolCooldownTimer = undefined;
    }
  }

  private scheduleHerdrCooldownTimerIfNeeded(): void {
    if (this.stopping || this.activeSlots.size >= this.maxGlobalConcurrency) {
      this.clearHerdrCooldownTimer();
      return;
    }

    const hasWaitingAutoHerdr = this.pendingQueue.some(
      (entry) =>
        entry.spec.workerKind === "herdr" &&
        (entry.spec.herdrAgent === undefined || entry.spec.herdrAgent === "auto"),
    );
    if (!hasWaitingAutoHerdr) {
      this.clearHerdrCooldownTimer();
      return;
    }

    const now = Date.now();
    let earliestUntil = Number.POSITIVE_INFINITY;
    for (const agent of this.herdrPool.order) {
      if (this.countActiveHerdrSlotsForAgent(agent) > 0) {
        this.clearHerdrCooldownTimer();
        return;
      }
      if (!this.isHerdrAgentCoolingDown(agent, now)) {
        this.clearHerdrCooldownTimer();
        return;
      }
      const until = this.getHerdrAgentHealth(agent).cooldownUntil;
      if (until < earliestUntil) {
        earliestUntil = until;
      }
    }

    if (!Number.isFinite(earliestUntil)) {
      this.clearHerdrCooldownTimer();
      return;
    }

    const delayMs = Math.max(1, earliestUntil - now);
    this.clearHerdrCooldownTimer();
    const timer = setTimeout(() => {
      if (this.herdrPoolCooldownTimer !== timer) {
        return;
      }
      this.herdrPoolCooldownTimer = undefined;
      this.drainQueue();
    }, delayMs);
    timer.unref?.();
    this.herdrPoolCooldownTimer = timer;
  }

  private canReacquireSlotForResume(state: InternalTaskState): boolean {
    if (!this.canAcquireSlot(state.record.workerKind)) {
      return false;
    }
    if (state.record.workerKind === "herdr" && state.resolvedHerdrAgent) {
      return (
        this.countActiveHerdrSlotsForAgent(state.resolvedHerdrAgent) <
        this.getHerdrAgentLimit(state.resolvedHerdrAgent)
      );
    }
    return true;
  }

  private countActiveSlotsForKind(workerKind: WorkerKind): number {
    let count = 0;
    for (const activeKind of this.activeSlots.values()) {
      if (activeKind === workerKind) {
        count += 1;
      }
    }
    return count;
  }

  private canAcquireSlot(workerKind: WorkerKind): boolean {
    if (this.activeSlots.size >= this.maxGlobalConcurrency) {
      return false;
    }
    const kindLimit = this.perWorkerKindConcurrency[workerKind];
    return this.countActiveSlotsForKind(workerKind) < kindLimit;
  }

  private acquireSlot(taskId: string, workerKind: WorkerKind, herdrAgent?: HerdrAgentKind): void {
    this.activeSlots.set(taskId, workerKind);
    if (workerKind === "herdr" && herdrAgent) {
      this.activeHerdrAgentSlots.set(taskId, herdrAgent);
    }
  }

  private releaseSlot(taskId: string): void {
    this.activeSlots.delete(taskId);
    this.activeHerdrAgentSlots.delete(taskId);
  }

  private evaluateDependencies(
    spec: WorkerTaskSpec,
  ):
    | { state: "ready"; upstreamReceipts: Record<string, WorkerDoneReceipt> }
    | { state: "waiting" }
    | { state: "failed"; failedParentIds: string[]; reason: string } {
    if (!spec.dependsOn || spec.dependsOn.length === 0) {
      return { state: "ready", upstreamReceipts: {} };
    }
    const parentIds = Array.from(new Set(spec.dependsOn));
    const joinPolicy = spec.joinPolicy ?? "all_ok";
    const upstreamReceipts: Record<string, WorkerDoneReceipt> = {};
    const failedParentIds: string[] = [];
    let completedCount = 0;
    let waitingCount = 0;

    for (const parentId of parentIds) {
      const status = this.getTaskStatus(parentId);
      const receipt = this.getTaskReceipt(parentId);
      if (receipt) {
        upstreamReceipts[parentId] = receipt;
      }
      if (status === "completed") {
        completedCount += 1;
      } else if (status === "failed" || status === "cancelled" || status === "interrupted") {
        failedParentIds.push(parentId);
      } else {
        waitingCount += 1;
      }
    }

    if (joinPolicy === "all_ok") {
      if (failedParentIds.length > 0) {
        return {
          state: "failed",
          failedParentIds,
          reason: `upstream_dependency_failed: ${failedParentIds.join(", ")}`,
        };
      }
      if (waitingCount > 0) {
        return { state: "waiting" };
      }
      return { state: "ready", upstreamReceipts };
    }

    if (joinPolicy === "any_ok") {
      if (completedCount > 0) {
        return { state: "ready", upstreamReceipts };
      }
      if (failedParentIds.length === parentIds.length) {
        return {
          state: "failed",
          failedParentIds,
          reason: `upstream_dependency_failed: ${failedParentIds.join(", ")}`,
        };
      }
      return { state: "waiting" };
    }

    // all_settled
    if (waitingCount > 0) {
      return { state: "waiting" };
    }
    return { state: "ready", upstreamReceipts };
  }

  private getTaskReceipt(taskId: string): WorkerDoneReceipt | undefined {
    const inMemory = this.tasks.get(taskId)?.record.receipt;
    if (inMemory) {
      return inMemory;
    }
    const persisted = this.durableStore?.getTask(taskId);
    if (!persisted?.receiptJson) {
      return undefined;
    }
    try {
      const parsed = WorkerDoneReceiptSchema.safeParse(JSON.parse(persisted.receiptJson));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  private failTaskUpstreamDependency(entry: PendingQueueEntry, reason: string): void {
    const { state, spec } = entry;
    const now = new Date().toISOString();
    state.record.status = "failed";
    state.record.error = reason;
    state.record.blockKind = undefined;
    state.record.blockReason = undefined;
    state.record.updatedAt = now;
    this.persistTask(state.record);
    this.ledger?.appendFailure({
      taskId: spec.taskId,
      workerKind: spec.workerKind,
      commandOrAction: spec.goal,
      exitCode: 1,
      stderr: reason,
    });
    this.emitExitEvent({
      type: "exit",
      taskId: spec.taskId,
      workerKind: spec.workerKind,
      exitCode: 1,
      stderr: reason,
      durationMs: 0,
      ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
      timestamp: now,
    });
    state.completionResolver?.({ ...state.record });
    if (state.record.waveId) {
      this.maybeSettleWave(state.record.waveId);
    }
  }

  private sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private drainQueue(): void {
    if (this.stopping) {
      return;
    }

    let resumeIdx = 0;
    while (resumeIdx < this.pendingResumeQueue.length) {
      if (this.activeSlots.size >= this.maxGlobalConcurrency) {
        break;
      }
      const entry = this.pendingResumeQueue[resumeIdx];
      if (!entry) {
        resumeIdx += 1;
        continue;
      }
      if (!this.canReacquireSlotForResume(entry.state)) {
        resumeIdx += 1;
        continue;
      }
      this.pendingResumeQueue.splice(resumeIdx, 1);
      if (entry.state.controller.signal.aborted) {
        entry.state.resumeResolver = undefined;
        entry.state.resumeRejecter = undefined;
        const reason =
          entry.state.controller.signal.reason instanceof Error
            ? entry.state.controller.signal.reason
            : new Error("Task aborted");
        entry.reject?.(reason);
        continue;
      }
      this.acquireSlot(
        entry.state.record.taskId,
        entry.state.record.workerKind,
        entry.state.resolvedHerdrAgent,
      );
      this.completeResume(entry.state, entry.payload, entry.resolve);
    }

    let cascaded = false;
    do {
      cascaded = false;
      for (let i = 0; i < this.pendingQueue.length; ) {
        const entry = this.pendingQueue[i];
        if (!entry) {
          i += 1;
          continue;
        }
        const dep = this.evaluateDependencies(entry.spec);
        if (dep.state === "failed") {
          this.pendingQueue.splice(i, 1);
          this.failTaskUpstreamDependency(entry, dep.reason);
          cascaded = true;
          continue;
        }
        i += 1;
      }
    } while (cascaded);

    let idx = 0;
    while (idx < this.pendingQueue.length) {
      if (this.activeSlots.size >= this.maxGlobalConcurrency) {
        break;
      }
      const entry = this.pendingQueue[idx];
      if (!entry) {
        idx += 1;
        continue;
      }
      const dep = this.evaluateDependencies(entry.spec);
      if (dep.state === "failed") {
        this.pendingQueue.splice(idx, 1);
        this.failTaskUpstreamDependency(entry, dep.reason);
        continue;
      }
      if (dep.state === "waiting") {
        idx += 1;
        continue;
      }
      if (!this.canAcquireSlot(entry.spec.workerKind)) {
        idx += 1;
        continue;
      }
      if (entry.spec.workerKind === "herdr") {
        const selection = this.selectHerdrSlot(entry.spec);
        if (!selection) {
          idx += 1;
          continue;
        }
        this.pendingQueue.splice(idx, 1);
        entry.state.resolvedHerdrAgent = selection.agent;
        entry.state.herdrOverflowFrom = selection.overflowFrom;
        entry.state.herdrOverflowReason = selection.overflowReason;
        entry.state.record.herdrAgent = selection.agent;
        if (selection.overflowFrom) {
          entry.state.record.herdrOverflowFrom = selection.overflowFrom;
        }
        if (selection.overflowReason) {
          entry.state.record.herdrOverflowReason = selection.overflowReason;
        }
        this.acquireSlot(entry.state.record.taskId, entry.spec.workerKind, selection.agent);
      } else {
        this.pendingQueue.splice(idx, 1);
        this.acquireSlot(entry.state.record.taskId, entry.spec.workerKind);
      }
      void this.runTask(entry.spec, entry.runner, entry.state, dep.upstreamReceipts);
    }

    this.scheduleHerdrCooldownTimerIfNeeded();
  }

  private loadWave(waveId: string): DurableWaveRecord | undefined {
    const inMemory = this.waves.get(waveId);
    if (inMemory) {
      return inMemory;
    }
    const persisted = this.durableStore?.getWave(waveId);
    if (persisted) {
      const copy: DurableWaveRecord = { ...persisted, taskIds: [...persisted.taskIds] };
      this.waves.set(waveId, copy);
      return copy;
    }
    return undefined;
  }

  private findActiveWaveIdForTask(taskId: string): string | undefined {
    const taskWaveId = this.tasks.get(taskId)?.record.waveId;
    if (taskWaveId) {
      const wave = this.loadWave(taskWaveId);
      if (wave && wave.status === "active") {
        return wave.waveId;
      }
    }
    for (const wave of this.waves.values()) {
      if (wave.status === "active" && wave.taskIds.includes(taskId)) {
        return wave.waveId;
      }
    }
    if (this.durableStore) {
      for (const wave of this.durableStore.listWaves(["active"])) {
        if (wave.taskIds.includes(taskId)) {
          this.waves.set(wave.waveId, { ...wave, taskIds: [...wave.taskIds] });
          return wave.waveId;
        }
      }
    }
    return undefined;
  }

  private getTaskStatus(taskId: string): TaskStatus | undefined {
    const inMemory = this.tasks.get(taskId)?.record.status;
    if (inMemory) {
      return inMemory;
    }
    return this.durableStore?.getTask(taskId)?.status;
  }

  private markPendingVerify(taskId: string, waveId: string): void {
    const existing = this.pendingVerifyTimers.get(taskId);
    if (existing) {
      clearTimeout(existing.timer);
    }
    const timer = setTimeout(() => {
      const current = this.pendingVerifyTimers.get(taskId);
      if (!current || current.timer !== timer) {
        return;
      }
      this.pendingVerifyTimers.delete(taskId);
      this.maybeSettleWave(waveId);
    }, this.pendingVerifyTimeoutMs);
    timer.unref?.();
    this.pendingVerifyTimers.set(taskId, { waveId, timer });
  }

  private hasPendingVerifyForWave(waveId: string): boolean {
    for (const entry of this.pendingVerifyTimers.values()) {
      if (entry.waveId === waveId) {
        return true;
      }
    }
    return false;
  }

  private maybeSettleWave(waveId: string): DurableWaveRecord | undefined {
    if (this.cancellingWaves.has(waveId)) {
      return undefined;
    }
    const wave = this.loadWave(waveId);
    if (wave?.status !== "active") {
      return undefined;
    }
    if (this.hasPendingVerifyForWave(waveId)) {
      return undefined;
    }

    let completedCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;
    let interruptedCount = 0;
    for (const taskId of wave.taskIds) {
      const record = this.getTask(taskId);
      if (!record || !TERMINAL_TASK_STATUSES.has(record.status)) {
        return undefined;
      }
      if (record.status === "completed" && record.receipt?.verification?.passed === false) {
        failedCount += 1;
      } else if (record.status === "completed") {
        completedCount += 1;
      } else if (record.status === "failed") {
        failedCount += 1;
      } else if (record.status === "cancelled") {
        cancelledCount += 1;
      } else if (record.status === "interrupted") {
        interruptedCount += 1;
      }
    }

    const total = wave.taskIds.length;
    let nextStatus: WaveStatus;
    if (total > 0 && completedCount === total) {
      nextStatus = "completed";
    } else if (total > 0 && cancelledCount === total) {
      nextStatus = "cancelled";
    } else if (interruptedCount > 0 && failedCount === 0) {
      nextStatus = "interrupted";
    } else {
      nextStatus = "partial_failed";
    }

    const now = new Date().toISOString();
    wave.status = nextStatus;
    wave.updatedAt = now;
    wave.settledAt = now;
    this.waves.set(waveId, { ...wave, taskIds: [...wave.taskIds] });
    this.durableStore?.updateWaveStatus(waveId, nextStatus, { settledAt: now, updatedAt: now });
    this.emitWaveSettledEvent(wave, {
      completedCount,
      failedCount,
      cancelledCount,
      interruptedCount,
      timestamp: now,
    });
    return { ...wave, taskIds: [...wave.taskIds] };
  }

  private emitWaveSettledEvent(
    wave: DurableWaveRecord,
    counts: {
      completedCount: number;
      failedCount: number;
      cancelledCount: number;
      interruptedCount: number;
      timestamp: string;
    },
  ): void {
    const startMs = Date.parse(wave.createdAt);
    const endMs = Date.parse(counts.timestamp);
    const durationMs =
      Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
    const event: WaveSettledEvent = {
      type: "wave_settled",
      waveId: wave.waveId,
      wakeMode: wave.wakeMode,
      status: wave.status,
      ...(wave.goal !== undefined ? { goal: wave.goal } : {}),
      taskIds: [...wave.taskIds],
      completedCount: counts.completedCount,
      failedCount: counts.failedCount,
      cancelledCount: counts.cancelledCount,
      interruptedCount: counts.interruptedCount,
      durationMs,
      timestamp: counts.timestamp,
    };
    this.bus.emit(event);
  }

  resumeTask(taskId: string, payload?: unknown): void {
    const state = this.tasks.get(taskId);
    if (!state) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    if (state.record.status !== "blocked" || !state.resumeResolver) {
      throw new Error(`Task "${taskId}" is not blocked (status=${state.record.status})`);
    }

    const resolve = state.resumeResolver;
    const reject = state.resumeRejecter;
    state.resumeResolver = undefined;
    state.resumeRejecter = undefined;
    if (state.isRecoveredBlocked && !this.onRecoveredResume && isApprovalDenied(payload)) {
      resolve(payload);
      return;
    }
    if (!state.isRecoveredBlocked && state.record.workerKind !== "cua") {
      if (!this.activeSlots.has(taskId)) {
        if (!this.canReacquireSlotForResume(state)) {
          state.record.status = "queued";
          state.record.blockKind = undefined;
          state.record.blockReason = undefined;
          state.record.updatedAt = new Date().toISOString();
          this.persistTask(state.record);
          const slotLabel =
            state.record.workerKind === "herdr" && state.resolvedHerdrAgent
              ? `herdr:${state.resolvedHerdrAgent}`
              : state.record.workerKind;
          this.emitStateEvent(
            taskId,
            state.record.workerKind,
            "queued",
            `Queued resume for task ${taskId} waiting for ${slotLabel} slot`,
          );
          this.pendingResumeQueue.push({ state, payload, resolve, reject });
          return;
        }
        this.acquireSlot(taskId, state.record.workerKind, state.resolvedHerdrAgent);
      }
    }
    this.completeResume(state, payload, resolve);
  }

  private completeResume(
    state: InternalTaskState,
    payload: unknown,
    resolve: (payload: unknown) => void,
  ): void {
    state.record.status = "running";
    state.record.blockKind = undefined;
    state.record.blockReason = undefined;
    state.record.updatedAt = new Date().toISOString();
    this.persistTask(state.record);

    this.emitStateEvent(
      state.record.taskId,
      state.record.workerKind,
      "resumed",
      `Resumed task ${state.record.taskId}`,
    );
    resolve(payload);
  }

  cancelTask(taskId: string, reason = "Cancelled by supervisor"): void {
    const state = this.tasks.get(taskId);
    if (!state) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    state.controller.abort(new Error(reason));

    const queueIdx = this.pendingQueue.findIndex((item) => item.state.record.taskId === taskId);
    if (queueIdx !== -1) {
      this.pendingQueue.splice(queueIdx, 1);
      const now = new Date().toISOString();
      state.record.status = "cancelled";
      state.record.error = reason;
      state.record.blockKind = undefined;
      state.record.blockReason = undefined;
      state.record.updatedAt = now;
      this.persistTask(state.record);
      this.emitExitEvent({
        type: "exit",
        taskId: state.record.taskId,
        workerKind: state.record.workerKind,
        exitCode: 1,
        stderr: reason,
        durationMs: 0,
        ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
        timestamp: now,
      });
      state.completionResolver?.({ ...state.record });
      if (state.record.waveId) {
        this.maybeSettleWave(state.record.waveId);
      }
      this.drainQueue();
      return;
    }

    const resumeIdx = this.pendingResumeQueue.findIndex(
      (item) => item.state.record.taskId === taskId,
    );
    if (resumeIdx !== -1) {
      const [entry] = this.pendingResumeQueue.splice(resumeIdx, 1);
      if (entry) {
        entry.state.resumeResolver = undefined;
        entry.state.resumeRejecter = undefined;
        entry.reject?.(new Error(reason));
      }
      return;
    }

    if (state.resumeRejecter) {
      const reject = state.resumeRejecter;
      state.resumeResolver = undefined;
      state.resumeRejecter = undefined;
      reject(new Error(reason));
    }
  }

  async sendMessage(
    taskId: string,
    text: string,
    mode: "steer" | "followup" = "steer",
  ): Promise<WorkerMessage> {
    const state = this.tasks.get(taskId);
    if (!state) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    if (TERMINAL_TASK_STATUSES.has(state.record.status)) {
      throw new Error(
        `Cannot send message to terminal task ${taskId} (status: ${state.record.status})`,
      );
    }
    if (text.length === 0) {
      throw new Error("Message text must not be empty");
    }

    const msg = this.recordMessage(state, "router_to_worker", mode, text);
    this.emitStateEvent(
      taskId,
      state.record.workerKind,
      "running",
      `Router sent ${mode} message to worker`,
    );

    if (state.record.status === "blocked" && state.record.blockKind === "need_input") {
      this.resumeTask(taskId, { answer: text });
    } else if (
      state.record.status === "running" ||
      state.record.status === "queued" ||
      state.record.status === "blocked"
    ) {
      if (state.steeringHandler) {
        try {
          await state.steeringHandler(msg);
        } catch {
          // Keep message persisted even if the live handler throws.
        }
      } else {
        state.steeringInbox.push(msg);
      }
    }

    return msg;
  }

  async inspectTask(
    taskId: string,
    tailLinesOrQuery: number | WorkerInspectQuery = DEFAULT_INSPECT_TAIL_LINES,
  ): Promise<WorkerInspectResult> {
    const state = this.tasks.get(taskId);
    const persisted = !state ? this.durableStore?.getTask(taskId) : undefined;
    const record = state?.record ?? (persisted ? durableRecordToTaskRecord(persisted) : undefined);
    if (!record) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }

    const query: WorkerInspectQuery =
      typeof tailLinesOrQuery === "number"
        ? { tailLines: Math.max(1, Math.floor(tailLinesOrQuery)) }
        : WorkerInspectQuerySchema.parse(tailLinesOrQuery);
    const safeTailLines = Math.max(1, Math.floor(query.tailLines ?? DEFAULT_INSPECT_TAIL_LINES));
    const mode = resolveInspectMode(query);
    const explicitDrilldown = hasExplicitDrilldownQuery(query);
    const capOutput = (text: string, maxBytes: number) =>
      mode === "tail" ? truncateUtf8Tail(text, maxBytes) : truncateUtf8Head(text, maxBytes);

    const recentEvents: WorkerInspectEvent[] = this.durableStore
      ? this.durableStore
          .listEvents(taskId, 200)
          .slice(-MAX_INSPECT_ITEMS)
          .map((ev) => ({
            eventType: ev.eventType,
            summary: summarizeEventPayload(ev.eventType, ev.payload),
            createdAt: ev.createdAt,
          }))
      : (state?.events ?? []).slice(-MAX_INSPECT_ITEMS).map((ev) => ({ ...ev }));

    const recentMessages: WorkerMessage[] = this.durableStore
      ? this.durableStore.listMessages(taskId, MAX_INSPECT_ITEMS)
      : (state?.messages ?? []).slice(-MAX_INSPECT_ITEMS).map((msg) => ({ ...msg }));

    let outputTail: string | undefined;
    let outputMeta: WorkerInspectOutputMeta | undefined;
    let truncated = false;

    const receiptArtifactPath = findWorkerOutputArtifactPath(record.receipt);

    if (state?.inspector) {
      try {
        const raw = await state.inspector(safeTailLines, query);
        if (raw && typeof raw === "object" && "text" in raw && typeof raw.text === "string") {
          outputTail = raw.text;
          outputMeta = raw.meta;
          if (raw.truncated) {
            truncated = true;
          }
          const capped = capOutput(outputTail, MAX_INSPECT_OUTPUT_BYTES);
          outputTail = capped.value;
          if (capped.truncated) {
            truncated = true;
          }
        } else {
          const text = typeof raw === "string" ? raw : String(raw ?? "");
          if (explicitDrilldown) {
            const fromArtifact = receiptArtifactPath
              ? queryOutputFile(receiptArtifactPath, query, MAX_INSPECT_OUTPUT_BYTES)
              : null;
            if (fromArtifact) {
              outputTail = fromArtifact.text;
              outputMeta = fromArtifact.meta;
              truncated = fromArtifact.truncated;
            } else {
              const queried = queryOutputText(text, query, MAX_INSPECT_OUTPUT_BYTES);
              outputTail = queried.text;
              outputMeta = queried.meta;
              truncated = queried.truncated;
            }
          } else {
            const capped = capOutput(text, MAX_INSPECT_OUTPUT_BYTES);
            outputTail = capped.value;
            if (capped.truncated) {
              truncated = true;
            }
          }
        }
      } catch (err) {
        outputTail = `[inspector error: ${err instanceof Error ? err.message : String(err)}]`;
        const capped = capOutput(outputTail, MAX_INSPECT_OUTPUT_BYTES);
        outputTail = capped.value;
        if (capped.truncated) {
          truncated = true;
        }
      }
    }

    if (outputTail === undefined && receiptArtifactPath) {
      const fromArtifact = queryOutputFile(receiptArtifactPath, query, MAX_INSPECT_OUTPUT_BYTES);
      if (fromArtifact) {
        outputTail = fromArtifact.text;
        outputMeta = fromArtifact.meta;
        truncated = fromArtifact.truncated;
      }
    }

    if (outputTail === undefined || (!explicitDrilldown && outputTail.trim().length === 0)) {
      const fallbackParts: string[] = [];
      if (record.receipt) {
        fallbackParts.push(record.receipt.summary);
        const evidence = record.receipt.verification.evidence.trim();
        if (evidence.length > 0 && evidence !== record.receipt.summary.trim()) {
          fallbackParts.push(`Evidence: ${evidence}`);
        }
      } else if (record.error && record.error.trim().length > 0) {
        fallbackParts.push(`Error: ${record.error.trim()}`);
      }
      if (fallbackParts.length > 0) {
        const joinedFallback = fallbackParts.join("\n");
        if (explicitDrilldown) {
          const queried = queryOutputText(joinedFallback, query, MAX_INSPECT_OUTPUT_BYTES);
          outputTail = queried.text;
          outputMeta = queried.meta;
          if (queried.truncated) {
            truncated = true;
          }
        } else {
          const capped = capOutput(joinedFallback, MAX_INSPECT_OUTPUT_BYTES);
          outputTail = capped.value;
          if (capped.truncated) {
            truncated = true;
          }
        }
      }
    }

    const result: WorkerInspectResult = {
      taskId: record.taskId,
      workerKind: record.workerKind,
      status: record.status,
      goal: record.goal,
      blockKind: record.blockKind,
      blockReason: record.blockReason,
      recentEvents,
      recentMessages,
      outputTail,
      ...(outputMeta ? { outputMeta } : {}),
      truncated,
    };

    while (Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_INSPECT_TOTAL_BYTES) {
      result.truncated = true;
      if (result.recentMessages.length > 0) {
        result.recentMessages.shift();
      } else if (result.recentEvents.length > 0) {
        result.recentEvents.shift();
      } else if (result.outputMeta?.artifactPath) {
        result.outputMeta = { ...result.outputMeta, artifactPath: undefined };
      } else if (result.outputTail !== undefined && result.outputTail.length > 0) {
        const currentBytes = Buffer.byteLength(result.outputTail, "utf8");
        const nextBytes = Math.max(0, Math.floor(currentBytes / 2) - 1);
        const trimmed = capOutput(result.outputTail, nextBytes);
        result.outputTail = trimmed.value.length > 0 ? trimmed.value : undefined;
      } else if (result.outputMeta !== undefined) {
        result.outputMeta = undefined;
      } else if (result.blockReason && result.blockReason.length > 16) {
        const currentBytes = Buffer.byteLength(result.blockReason, "utf8");
        const nextBytes = Math.max(16, Math.floor(currentBytes / 2));
        result.blockReason = truncateUtf8Head(result.blockReason, nextBytes).value;
      } else if (result.goal.length > 16) {
        const currentBytes = Buffer.byteLength(result.goal, "utf8");
        const nextBytes = Math.max(16, Math.floor(currentBytes / 2));
        result.goal = truncateUtf8Head(result.goal, nextBytes).value;
      } else {
        break;
      }
    }

    return WorkerInspectResultSchema.parse(result);
  }

  private async runTask(
    spec: WorkerTaskSpec,
    runner: WorkerRunner,
    state: InternalTaskState,
    upstreamReceipts?: Record<string, WorkerDoneReceipt>,
  ): Promise<TaskRecord> {
    const startedAt = Date.now();
    let attempt = 1;
    state.record.attempt = attempt;
    state.record.status = "running";
    state.record.updatedAt = new Date().toISOString();
    this.persistTask(state.record, {
      ...(state.resolvedHerdrAgent ? { herdrAgent: state.resolvedHerdrAgent } : {}),
    });
    this.emitStateEvent(spec.taskId, spec.workerKind, "starting", `Starting ${spec.goal}`);

    const ctx: WorkerContext = {
      taskId: spec.taskId,
      emitState: (phase, summary) => {
        if (state.record.status !== "blocked") {
          state.record.status = "running";
        }
        state.record.updatedAt = new Date().toISOString();
        this.persistTask(state.record);
        this.emitStateEvent(spec.taskId, spec.workerKind, phase, summary);
      },
      emitBlock: (block) => {
        state.record.status = "blocked";
        state.record.blockKind = block.blockKind;
        state.record.blockReason = block.reason;
        state.record.updatedAt = new Date().toISOString();
        this.persistTask(state.record, { blockKind: block.blockKind });
        const event: BlockEvent = {
          type: "block",
          taskId: spec.taskId,
          workerKind: spec.workerKind,
          ...block,
          ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
          timestamp: state.record.updatedAt,
        };
        this.bus.emit(event);
        this.durableStore?.appendEvent(event.taskId, event.type, event);
        this.pushInspectEvent(event.taskId, event.type, block.reason, event.timestamp);
        if (spec.workerKind !== "cua") {
          this.releaseSlot(spec.taskId);
          this.drainQueue();
        }
      },
      emitProgress: (kind, text) => {
        this.emitProgressEvent(spec.taskId, spec.workerKind, kind, text);
      },
      waitForResume: () => {
        if (state.controller.signal.aborted) {
          return Promise.reject(
            state.controller.signal.reason instanceof Error
              ? state.controller.signal.reason
              : new Error("Task aborted"),
          );
        }
        return new Promise((resolve, reject) => {
          state.resumeResolver = resolve;
          state.resumeRejecter = reject;
        });
      },
      askRouter: async (question, choices) => {
        this.recordMessage(state, "worker_to_router", "question", question);
        const normalizedChoices = choices
          ?.map((c) => c.trim())
          .filter((c) => c.length > 0)
          .slice(0, 6);
        ctx.emitBlock({
          blockKind: "need_input",
          reason: question,
          choices:
            normalizedChoices && normalizedChoices.length > 0 ? normalizedChoices : undefined,
          resumeHint: "Answer via /resume <taskId> <answer> or Router auto-answer",
        });
        const payload = await ctx.waitForResume();
        const answer = extractAnswerText(payload);
        this.recordMessage(
          state,
          "router_to_worker",
          "answer",
          answer.length > 0 ? answer : "(empty)",
        );
        return answer;
      },
      onSteeringMessage: (handler) => {
        state.steeringHandler = handler;
        if (state.steeringInbox.length === 0) {
          return;
        }
        const pending = state.steeringInbox.splice(0, state.steeringInbox.length);
        let chain: Promise<void> | undefined;
        for (const msg of pending) {
          const invoke = () => {
            try {
              const res = handler(msg);
              if (res && typeof (res as Promise<void>).then === "function") {
                return (res as Promise<void>).catch(() => {
                  // Ignore handler error to keep draining queued messages in order.
                });
              }
            } catch {
              // Ignore sync handler error to keep draining queued messages in order.
            }
            return undefined;
          };
          if (chain) {
            chain = chain.then(() => invoke());
          } else {
            chain = invoke();
          }
        }
      },
      registerInspector: (fn) => {
        state.inspector = fn;
      },
      signal: state.controller.signal,
      ...(this.artifactDir ? { artifactDir: this.artifactDir } : {}),
      worktreePath: state.record.worktreePath,
      worktreeBranch: state.record.worktreeBranch,
      worktreeBaseRef: state.record.worktreeBaseRef,
      sednaSessionId: state.record.sednaSessionId,
      ...(state.resolvedHerdrAgent ? { resolvedHerdrAgent: state.resolvedHerdrAgent } : {}),
      ...(state.herdrOverflowFrom ? { herdrOverflowFrom: state.herdrOverflowFrom } : {}),
      ...(state.herdrOverflowReason ? { herdrOverflowReason: state.herdrOverflowReason } : {}),
      ...(upstreamReceipts && Object.keys(upstreamReceipts).length > 0 ? { upstreamReceipts } : {}),
    };

    try {
      if ((spec.workerKind === "pi" || spec.workerKind === "herdr") && spec.repoRoot) {
        const worktree = await this.createWorktreeViaAdapter(
          spec.repoRoot,
          spec.taskId,
          spec.branchBase,
        );
        const worktreeBaseRef = await getGitHeadSha(worktree.repoRoot);
        state.worktree = worktree;
        state.record.repoRoot = worktree.repoRoot;
        state.record.worktreePath = worktree.worktreePath;
        state.record.worktreeBranch = worktree.branch;
        state.record.worktreeBackend = worktree.backend;
        state.record.worktreeWorkspaceId = worktree.workspaceId;
        state.record.worktreeState = "active";
        state.record.worktreeBaseRef = worktreeBaseRef;
        state.record.updatedAt = new Date().toISOString();
        ctx.worktreePath = worktree.worktreePath;
        ctx.worktreeBranch = worktree.branch;
        ctx.worktreeBaseRef = worktreeBaseRef;
        this.persistTask(state.record);
        if (state.controller.signal.aborted) {
          throw state.controller.signal.reason instanceof Error
            ? state.controller.signal.reason
            : new Error("Task aborted");
        }
      }

      const maxAttempts = spec.retryPolicy?.maxAttempts ?? 1;
      const backoffMs = spec.retryPolicy?.backoffMs ?? 0;
      const escalateAgent = spec.retryPolicy?.escalateAgent;
      const verifierGate = spec.verifierGate;
      const verifierRunner = verifierGate ? this.runners.get(verifierGate.kind) : undefined;
      const maxFixCycles = verifierGate?.maxFixCycles ?? 1;

      let retryAttemptsUsed = 0;
      let fixCyclesUsed = 0;
      let currentSpec: WorkerTaskSpec = spec;
      let receipt: WorkerDoneReceipt | undefined;

      const buildFinalReceipt = (rawReceipt: WorkerDoneReceipt): WorkerDoneReceipt => {
        const parsedReceipt = WorkerDoneReceiptSchema.parse(rawReceipt);
        const herdrMeta = this.getHerdrEventMeta(spec.taskId);
        return {
          ...parsedReceipt,
          ...(parsedReceipt.herdrAgent === undefined && herdrMeta.herdrAgent !== undefined
            ? { herdrAgent: herdrMeta.herdrAgent }
            : {}),
          ...(parsedReceipt.herdrOverflowFrom === undefined &&
          herdrMeta.herdrOverflowFrom !== undefined
            ? { herdrOverflowFrom: herdrMeta.herdrOverflowFrom }
            : {}),
          ...(parsedReceipt.herdrOverflowReason === undefined &&
          herdrMeta.herdrOverflowReason !== undefined
            ? { herdrOverflowReason: herdrMeta.herdrOverflowReason }
            : {}),
        };
      };

      const applyRetryEscalation = (failureText: string) => {
        if (escalateAgent) {
          if (spec.workerKind === "herdr" && state.resolvedHerdrAgent) {
            this.recordHerdrAgentFailure(state.resolvedHerdrAgent, failureText);
          }
          currentSpec = { ...currentSpec, herdrAgent: escalateAgent };
          ctx.resolvedHerdrAgent = escalateAgent;
          state.resolvedHerdrAgent = escalateAgent;
          state.record.herdrAgent = escalateAgent;
          this.persistTask(state.record, { herdrAgent: escalateAgent });
        }
      };

      while (true) {
        let candidateReceipt: WorkerDoneReceipt;
        try {
          const rawReceipt = await runner.execute(currentSpec, ctx);
          candidateReceipt = buildFinalReceipt(rawReceipt);
        } catch (err) {
          if (state.controller.signal.aborted || retryAttemptsUsed + 1 >= maxAttempts) {
            throw err;
          }
          const message = err instanceof Error ? err.message : String(err);
          retryAttemptsUsed += 1;
          attempt += 1;
          state.record.attempt = attempt;
          this.durableStore?.updateTaskAttempt(spec.taskId, attempt);
          applyRetryEscalation(message);
          this.emitStateEvent(
            spec.taskId,
            spec.workerKind,
            "running",
            `Retrying task ${spec.taskId} (attempt ${attempt}/${maxAttempts}): ${message}`,
          );
          if (backoffMs > 0) {
            await this.sleepWithAbort(backoffMs, state.controller.signal);
            if (state.controller.signal.aborted) {
              throw state.controller.signal.reason instanceof Error
                ? state.controller.signal.reason
                : new Error("Task aborted");
            }
          }
          continue;
        }

        if (candidateReceipt.status === "failed") {
          if (!state.controller.signal.aborted && retryAttemptsUsed + 1 < maxAttempts) {
            const failureText = candidateReceipt.verification.evidence || candidateReceipt.summary;
            retryAttemptsUsed += 1;
            attempt += 1;
            state.record.attempt = attempt;
            this.durableStore?.updateTaskAttempt(spec.taskId, attempt);
            applyRetryEscalation(failureText);
            this.emitStateEvent(
              spec.taskId,
              spec.workerKind,
              "running",
              `Retrying task ${spec.taskId} (attempt ${attempt}/${maxAttempts}): ${failureText}`,
            );
            if (backoffMs > 0) {
              await this.sleepWithAbort(backoffMs, state.controller.signal);
              if (state.controller.signal.aborted) {
                throw state.controller.signal.reason instanceof Error
                  ? state.controller.signal.reason
                  : new Error("Task aborted");
              }
            }
            continue;
          }
          receipt = candidateReceipt;
          break;
        }

        if (candidateReceipt.status === "completed" && verifierGate && verifierRunner) {
          this.emitStateEvent(
            spec.taskId,
            spec.workerKind,
            "verifying",
            `Running ${verifierGate.kind} verifier gate (attempt ${attempt})`,
          );
          const verifierSpec: WorkerTaskSpec = {
            taskId: `${spec.taskId}-verify-${attempt}`,
            workerKind: verifierGate.kind,
            goal: `Verify task ${spec.taskId}: ${spec.goal}`,
            instructions: verifierGate.commandOrPrompt,
            cwd: ctx.worktreePath ?? spec.cwd,
            ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
            ...(spec.metadata ? { metadata: spec.metadata } : {}),
          };
          const verifierCtx: WorkerContext = {
            taskId: verifierSpec.taskId,
            emitState: (phase, summary) => {
              this.emitStateEvent(spec.taskId, spec.workerKind, phase, summary);
            },
            emitBlock: () => {
              // Verifier runs inline under the parent task slot.
            },
            emitProgress: (kind, text) => {
              this.emitProgressEvent(spec.taskId, spec.workerKind, kind, text);
            },
            waitForResume: () => Promise.resolve(undefined),
            askRouter: () => Promise.resolve(""),
            onSteeringMessage: () => {},
            registerInspector: () => {},
            signal: state.controller.signal,
            ...(this.artifactDir ? { artifactDir: this.artifactDir } : {}),
            worktreePath: ctx.worktreePath,
            worktreeBranch: ctx.worktreeBranch,
            worktreeBaseRef: ctx.worktreeBaseRef,
            sednaSessionId: ctx.sednaSessionId,
            ...(ctx.upstreamReceipts ? { upstreamReceipts: ctx.upstreamReceipts } : {}),
          };

          let verifierPassed = false;
          let verifierEvidence = "";
          try {
            const rawVerifierReceipt = await verifierRunner.execute(verifierSpec, verifierCtx);
            const parsedVerifier = WorkerDoneReceiptSchema.parse(rawVerifierReceipt);
            verifierPassed =
              parsedVerifier.status === "completed" && parsedVerifier.verification.passed !== false;
            verifierEvidence = parsedVerifier.verification.evidence || parsedVerifier.summary;
          } catch (err) {
            verifierPassed = false;
            verifierEvidence = err instanceof Error ? err.message : String(err);
          }

          if (verifierPassed) {
            receipt = candidateReceipt;
            break;
          }

          if (state.controller.signal.aborted) {
            throw state.controller.signal.reason instanceof Error
              ? state.controller.signal.reason
              : new Error("Task aborted");
          }

          if (fixCyclesUsed < maxFixCycles) {
            fixCyclesUsed += 1;
            attempt += 1;
            state.record.attempt = attempt;
            this.durableStore?.updateTaskAttempt(spec.taskId, attempt);
            currentSpec = {
              ...currentSpec,
              instructions: `${currentSpec.instructions}\n\n[Verifier Failure — Fix Cycle ${fixCyclesUsed}/${maxFixCycles}]\n${verifierEvidence}\nPlease fix the issues above and re-run.`,
            };
            this.emitStateEvent(
              spec.taskId,
              spec.workerKind,
              "running",
              `Verifier failed; starting fix cycle ${fixCyclesUsed}/${maxFixCycles} (attempt ${attempt})`,
            );
            continue;
          }

          receipt = {
            ...candidateReceipt,
            status: "failed",
            verification: {
              passed: false,
              evidence: verifierEvidence || "Verifier gate failed",
            },
          };
          break;
        }

        receipt = candidateReceipt;
        break;
      }

      const exitCode = receipt.status === "failed" ? 1 : 0;

      if (spec.workerKind === "herdr" && state.resolvedHerdrAgent) {
        if (receipt.status === "failed") {
          this.recordHerdrAgentFailure(
            state.resolvedHerdrAgent,
            receipt.verification.evidence || receipt.summary,
          );
        } else if (receipt.status === "completed") {
          this.recordHerdrAgentSuccess(state.resolvedHerdrAgent);
        }
      }

      if (this.ledger) {
        for (const trail of receipt.fileTrails) {
          this.ledger.appendFileTrail({
            taskId: spec.taskId,
            sessionId: receipt.ledgerSessionId,
            filePath: trail.path,
            changeType: trail.changeType,
            diffSummary: trail.diffSummary,
          });
        }
        if (exitCode !== 0) {
          this.ledger.appendFailure({
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            commandOrAction: spec.goal,
            exitCode,
            stderr: receipt.verification.evidence || receipt.summary,
          });
        }
      }

      state.record.receipt = receipt;
      state.record.status = exitCode === 0 ? "completed" : "failed";
      state.record.blockKind = undefined;
      state.record.blockReason = undefined;
      state.record.updatedAt = new Date().toISOString();
      this.persistTask(state.record, { receiptJson: JSON.stringify(receipt) });

      let finalReceipt = receipt;
      if (
        state.record.status === "completed" &&
        receipt.status === "completed" &&
        receipt.verification.passed &&
        state.record.worktreePath &&
        fs.existsSync(state.record.worktreePath)
      ) {
        finalReceipt = await this.finalizeCompletedWorktree(spec, state, receipt);
      } else if (state.record.status === "completed") {
        await this.maybeCleanupWorktreeOnExit(spec.taskId);
      }

      if (state.record.waveId && receipt.status === "completed" && !receipt.verification.passed) {
        const wave = this.loadWave(state.record.waveId);
        if (wave && wave.status === "active" && wave.wakeMode === "all") {
          this.markPendingVerify(spec.taskId, state.record.waveId);
        }
      }

      this.emitExitEvent({
        type: "exit",
        taskId: spec.taskId,
        workerKind: spec.workerKind,
        exitCode,
        receipt: finalReceipt,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
        timestamp: state.record.updatedAt,
      });

      return { ...state.record };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const cancelled = state.controller.signal.aborted;

      if (!cancelled && spec.workerKind === "herdr" && state.resolvedHerdrAgent) {
        this.recordHerdrAgentFailure(state.resolvedHerdrAgent, message);
      }

      if (this.ledger && !cancelled) {
        this.ledger.appendFailure({
          taskId: spec.taskId,
          workerKind: spec.workerKind,
          commandOrAction: spec.goal,
          exitCode: 1,
          stderr: message,
        });
      }

      state.record.status = cancelled ? "cancelled" : "failed";
      state.record.error = message;
      state.record.blockKind = undefined;
      state.record.blockReason = undefined;
      state.record.updatedAt = new Date().toISOString();
      this.persistTask(state.record);

      if (cancelled) {
        await this.maybeCleanupWorktreeOnExit(spec.taskId);
      }

      this.emitExitEvent({
        type: "exit",
        taskId: spec.taskId,
        workerKind: spec.workerKind,
        exitCode: 1,
        stderr: message,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
        timestamp: state.record.updatedAt,
      });

      return { ...state.record };
    } finally {
      this.releaseSlot(spec.taskId);
      state.completionResolver?.({ ...state.record });
      if (state.record.waveId) {
        this.maybeSettleWave(state.record.waveId);
      }
      this.drainQueue();
    }
  }

  private async finalizeCompletedWorktree(
    spec: WorkerTaskSpec,
    state: InternalTaskState,
    receipt: WorkerDoneReceipt,
  ): Promise<WorkerDoneReceipt> {
    const worktreePath = state.record.worktreePath;
    if (!worktreePath) {
      return receipt;
    }

    let wtStatus: Awaited<ReturnType<typeof getWorktreeStatus>>;
    try {
      wtStatus = await getWorktreeStatus(worktreePath, state.record.worktreeBaseRef);
    } catch {
      return receipt;
    }

    let updatedReceipt: WorkerDoneReceipt = {
      ...receipt,
      worktree: receipt.worktree ?? {
        path: worktreePath,
        branch: state.record.worktreeBranch,
        baseRef: state.record.worktreeBaseRef,
        headSha: wtStatus.headSha,
        dirty: wtStatus.dirty,
        aheadCount: wtStatus.aheadCount,
        state: state.record.worktreeState ?? "active",
      },
    };

    const setReceiptWorktreeState = (nextState: WorktreeState) => {
      updatedReceipt = {
        ...updatedReceipt,
        worktree: updatedReceipt.worktree
          ? { ...updatedReceipt.worktree, state: nextState }
          : undefined,
      };
      state.record.receipt = updatedReceipt;
    };

    if (!wtStatus.dirty && wtStatus.aheadCount === 0) {
      try {
        await this.cleanupWorktree(spec.taskId, { force: true });
        state.record.worktreeState = "cleaned";
        setReceiptWorktreeState("cleaned");
      } catch {
        // Ignore cleanup errors on task exit; keep existing state.
      }
      state.record.updatedAt = new Date().toISOString();
      this.persistTask(state.record, { receiptJson: JSON.stringify(updatedReceipt) });
      return updatedReceipt;
    }

    const shouldAutoMerge = spec.autoMerge ?? this.worktreeAutoMerge;
    if (shouldAutoMerge) {
      const strategy = spec.mergeStrategy ?? this.defaultMergeStrategy;
      const mergeRes = await this.mergeWorktree(spec.taskId, { strategy });
      let nextState: WorktreeState = "pending_merge";
      if (mergeRes.status === "merged") {
        nextState = "merged";
        state.record.worktreeMergedCommit = mergeRes.commitSha;
      } else if (mergeRes.status === "no_changes") {
        nextState = mergeRes.cleaned ? "cleaned" : "pending_merge";
      } else if (mergeRes.status === "conflict") {
        nextState = "conflict";
      } else if (mergeRes.status === "dirty_main_repo") {
        nextState = "pending_merge";
      }
      state.record.worktreeState = nextState;
      setReceiptWorktreeState(nextState);
      state.record.updatedAt = new Date().toISOString();
      this.persistTask(state.record, { receiptJson: JSON.stringify(updatedReceipt) });
      return updatedReceipt;
    }

    state.record.worktreeState = "pending_merge";
    setReceiptWorktreeState("pending_merge");
    state.record.updatedAt = new Date().toISOString();
    this.persistTask(state.record, { receiptJson: JSON.stringify(updatedReceipt) });
    return updatedReceipt;
  }

  private async maybeCleanupWorktreeOnExit(taskId: string): Promise<void> {
    if (!this.cleanupWorktreeOnExit) {
      return;
    }
    try {
      await this.cleanupWorktree(taskId);
    } catch {
      // Ignore worktree cleanup errors on task exit.
    }
  }

  private persistTask(record: TaskRecord, extra?: UpsertTaskExtra): void {
    this.durableStore?.upsertTask(record, extra);
  }

  private getHerdrEventMeta(taskId: string): {
    herdrAgent?: HerdrAgentKind;
    herdrOverflowFrom?: HerdrAgentKind;
    herdrOverflowReason?: HerdrOverflowReason;
  } {
    const state = this.tasks.get(taskId);
    if (state?.record.workerKind !== "herdr") {
      return {};
    }
    const meta: {
      herdrAgent?: HerdrAgentKind;
      herdrOverflowFrom?: HerdrAgentKind;
      herdrOverflowReason?: HerdrOverflowReason;
    } = {};
    if (state.resolvedHerdrAgent) {
      meta.herdrAgent = state.resolvedHerdrAgent;
    }
    if (state.herdrOverflowFrom) {
      meta.herdrOverflowFrom = state.herdrOverflowFrom;
    }
    if (state.herdrOverflowReason) {
      meta.herdrOverflowReason = state.herdrOverflowReason;
    }
    return meta;
  }

  private emitExitEvent(event: ExitEvent): void {
    const waveId = event.waveId ?? this.tasks.get(event.taskId)?.record.waveId;
    const herdrMeta = this.getHerdrEventMeta(event.taskId);
    const enriched: ExitEvent = {
      ...event,
      ...(waveId && !event.waveId ? { waveId } : {}),
      ...(event.herdrAgent === undefined && herdrMeta.herdrAgent !== undefined
        ? { herdrAgent: herdrMeta.herdrAgent }
        : {}),
      ...(event.herdrOverflowFrom === undefined && herdrMeta.herdrOverflowFrom !== undefined
        ? { herdrOverflowFrom: herdrMeta.herdrOverflowFrom }
        : {}),
      ...(event.herdrOverflowReason === undefined && herdrMeta.herdrOverflowReason !== undefined
        ? { herdrOverflowReason: herdrMeta.herdrOverflowReason }
        : {}),
    };
    this.bus.emit(enriched);
    this.durableStore?.appendEvent(enriched.taskId, enriched.type, enriched);
    this.pushInspectEvent(
      enriched.taskId,
      enriched.type,
      enriched.stderr
        ? `exit=${enriched.exitCode}: ${enriched.stderr}`
        : `exit=${enriched.exitCode}`,
      enriched.timestamp,
    );
  }

  private emitProgressEvent(
    taskId: string,
    workerKind: WorkerKind,
    kind: ProgressKind,
    text: string,
  ): void {
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return;
    }
    const truncated = truncateUtf8Head(trimmed, MAX_PROGRESS_TEXT_BYTES).value;
    if (truncated.length === 0) {
      return;
    }
    const waveId = this.tasks.get(taskId)?.record.waveId;
    const herdrMeta = this.getHerdrEventMeta(taskId);
    const event: ProgressEvent = {
      type: "progress",
      taskId,
      workerKind,
      kind,
      text: truncated,
      ...(waveId ? { waveId } : {}),
      ...herdrMeta,
      timestamp: new Date().toISOString(),
    };
    this.bus.emit(event);
  }

  /**
   * Transitions a task into Bunny-style `reviewing` status while the Router verifies
   * the worker's receipt against the goal before surfacing completion to the user.
   */
  markTaskReviewing(taskId: string, summary: string = "Reviewing worker receipt"): boolean {
    const state = this.tasks.get(taskId);
    if (!state) {
      return false;
    }
    state.record.status = "reviewing";
    state.record.updatedAt = new Date().toISOString();
    this.persistTask(state.record);
    this.emitStateEvent(taskId, state.record.workerKind, "reviewing", summary);
    return true;
  }

  /**
   * Finalizes a task out of `reviewing` into `completed` or `failed`.
   */
  finishTaskReview(
    taskId: string,
    outcome: "completed" | "failed",
    summary: string = outcome === "completed" ? "Review approved" : "Review rejected",
  ): boolean {
    const state = this.tasks.get(taskId);
    if (!state) {
      return false;
    }
    state.record.status = outcome;
    state.record.updatedAt = new Date().toISOString();
    if (outcome === "failed") {
      state.record.error = summary;
    }
    this.persistTask(state.record);
    this.pushInspectEvent(taskId, "state", summary, state.record.updatedAt);
    return true;
  }

  private emitStateEvent(
    taskId: string,
    workerKind: WorkerKind,
    phase: StateEvent["phase"],
    summary: string,
  ): void {
    const waveId = this.tasks.get(taskId)?.record.waveId;
    const herdrMeta = this.getHerdrEventMeta(taskId);
    const event: StateEvent = {
      type: "state",
      taskId,
      workerKind,
      phase,
      summary,
      ...(waveId ? { waveId } : {}),
      ...herdrMeta,
      timestamp: new Date().toISOString(),
    };
    this.bus.emit(event);
    this.durableStore?.appendEvent(event.taskId, event.type, event);
    this.pushInspectEvent(taskId, event.type, summary, event.timestamp);
  }

  private pushInspectEvent(
    taskId: string,
    eventType: string,
    summary: string,
    createdAt: string,
  ): void {
    const state = this.tasks.get(taskId);
    if (!state) {
      return;
    }
    state.events.push({ eventType, summary, createdAt });
    if (state.events.length > MAX_IN_MEMORY_HISTORY) {
      state.events.splice(0, state.events.length - MAX_IN_MEMORY_HISTORY);
    }
  }

  private recordMessage(
    state: InternalTaskState,
    direction: WorkerMessage["direction"],
    mode: WorkerMessage["mode"],
    text: string,
  ): WorkerMessage {
    const msg = WorkerMessageSchema.parse({
      id: `msg-${crypto.randomUUID()}`,
      taskId: state.record.taskId,
      direction,
      mode,
      text,
      createdAt: new Date().toISOString(),
    });
    this.durableStore?.appendMessage(msg);
    state.messages.push(msg);
    if (state.messages.length > MAX_IN_MEMORY_HISTORY) {
      state.messages.splice(0, state.messages.length - MAX_IN_MEMORY_HISTORY);
    }
    return msg;
  }
}
