import crypto from "node:crypto";
import path from "node:path";
import {
  type DurableWaveRecord,
  type ExitEvent,
  type HerdrAgentKind,
  type HerdrOverflowReason,
  type ProgressEvent,
  type ProgressKind,
  type StateEvent,
  type WaveStatus,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerInspectQuery,
  type WorkerInspectResult,
  type WorkerKind,
  type WorkerMessage,
  WorkerMessageSchema,
  type WorkerTaskSpec,
  WorkerTaskSpecSchema,
  type WorktreeMergeResult,
  type WorktreeMergeStrategy,
  type WorktreeState,
  type WorktreeSummary,
} from "@pa/protocol";
import { DurableTaskStore, type UpsertTaskExtra } from "./durable-store.js";
import {
  type PruneOrphanWorktreesOptions,
  type PruneOrphanWorktreesResult,
  type RemoveWorktreeOptions,
  safeRealpath,
} from "./git-worktree.js";
import type { HerdrWorktreeResult } from "./herdr-adapter.js";
import {
  type CleanupArtifactsOptions,
  type CleanupArtifactsResult,
  cleanupExpiredArtifacts,
  DEFAULT_ARTIFACT_CLEANUP_INTERVAL_MS,
  DEFAULT_ARTIFACT_MAX_FILES,
  DEFAULT_ARTIFACT_RETENTION_MS,
  DEFAULT_INSPECT_TAIL_LINES,
  findWorkerOutputArtifactPath,
  truncateUtf8Head,
} from "./output-artifacts.js";
import { buildSessionId } from "./sedna-space.js";
import { SocketBusServer } from "./socket-bus.js";
import {
  DEFAULT_PENDING_VERIFY_TIMEOUT_MS,
  DEFAULT_PER_WORKER_KIND_CONCURRENCY,
  durableRecordToTaskRecord,
  HERDR_RATE_LIMIT_RE,
  isApprovalDenied,
  MAX_IN_MEMORY_HISTORY,
  MAX_PROGRESS_TEXT_BYTES,
  parsePositiveInt,
  parseSpecJson,
  resolveDefaultMergeStrategy,
  resolveHerdrPoolConfig,
  resolveMaxGlobalConcurrency,
  resolvePerWorkerKindConcurrency,
  TERMINAL_TASK_STATUSES,
} from "./supervisor-config.js";
import { inspectTask } from "./supervisor-inspect.js";
import { recover } from "./supervisor-recovery.js";
import { runTask } from "./supervisor-run-task.js";
import type {
  CancelWaveResult,
  CleanupWorktreeOptions,
  DiscardWorktreeOptions,
  DiscardWorktreeResult,
  DispatchBatchInput,
  DispatchBatchResult,
  DispatchOptions,
  HerdrAgentHealthState,
  HerdrPoolAgentStatus,
  HerdrSlotSelection,
  InternalTaskState,
  MergeWorktreeOptions,
  PendingQueueEntry,
  PendingResumeEntry,
  PendingVerifyEntry,
  RecoverResult,
  ResolvedHerdrPoolConfig,
  ResolvedWorktreeInfo,
  SupervisorLedger,
  TaskRecord,
  TaskStatus,
  TaskSupervisorOptions,
  WorkerContext,
  WorkerRunner,
  WorktreeBackendAdapter,
} from "./supervisor-types.js";
import {
  ackTaskSettled,
  cancelWave,
  dispatchBatch,
  emitWaveSettledEvent,
  findActiveWaveIdForTask,
  hasPendingVerifyForWave,
  loadWave,
  markPendingVerify,
  maybeSettleWave,
} from "./supervisor-waves.js";
import {
  applyWorktreeStatePatch,
  cleanupWorktree,
  discardWorktree,
  finalizeCompletedWorktree,
  listWorktrees,
  maybeCleanupWorktreeOnExit,
  mergeWorktree,
  pruneWorktrees,
  resolveTaskWorktreeInfo,
} from "./supervisor-worktrees.js";
import { TernAdapter } from "./tern-adapter.js";
import { UndoLedger } from "./undo-ledger.js";

export {
  type CancelWaveResult,
  type CleanupWorktreeOptions,
  type ConcurrencyOptions,
  type DiscardWorktreeOptions,
  type DiscardWorktreeResult,
  type DispatchBatchInput,
  type DispatchBatchResult,
  type DispatchOptions,
  type HerdrPoolAgentStatus,
  type HerdrPoolOptions,
  type MergeWorktreeOptions,
  type RecoverResult,
  type SupervisorLedger,
  type TaskRecord,
  type TaskStatus,
  type TaskSupervisorOptions,
  type WorkerContext,
  type WorkerInspectorFn,
  type WorkerInspectorOutput,
  type WorkerRunner,
} from "./supervisor-types.js";
export {
  DEFAULT_HERDR_POOL_CONCURRENCY,
  DEFAULT_HERDR_POOL_COOLDOWN_MS,
  DEFAULT_HERDR_POOL_FAILURE_THRESHOLD,
  DEFAULT_HERDR_POOL_FAILURE_WINDOW_MS,
  DEFAULT_HERDR_POOL_ORDER,
  DEFAULT_MAX_GLOBAL_CONCURRENCY,
  DEFAULT_PER_WORKER_KIND_CONCURRENCY,
} from "./supervisor-config.js";

export class TaskSupervisor {
  /** @internal */
  readonly bus: SocketBusServer;
  /** @internal */
  readonly ledger?: SupervisorLedger;
  private readonly worktreeAdapter: WorktreeBackendAdapter;
  /** @internal */
  readonly durableStore?: DurableTaskStore;
  private readonly ownsDurableStore: boolean;
  readonly undoLedger: UndoLedger;
  /** @internal */
  readonly artifactDir?: string;
  private readonly artifactRetentionMs: number;
  private readonly artifactMaxFiles: number;
  private readonly artifactCleanupIntervalMs: number;
  private artifactCleanupTimer?: NodeJS.Timeout;
  /** @internal */
  readonly cleanupWorktreeOnExit: boolean;
  /** @internal */
  readonly worktreeAutoMerge: boolean;
  /** @internal */
  readonly defaultMergeStrategy: WorktreeMergeStrategy;
  private readonly maxGlobalConcurrency: number;
  private readonly perWorkerKindConcurrency: Record<WorkerKind, number>;
  private readonly herdrPool: ResolvedHerdrPoolConfig;
  /** @internal */
  readonly pendingVerifyTimeoutMs: number;
  /** @internal */
  readonly onRecoveredResume?: (
    record: TaskRecord,
    payload: unknown,
  ) => Promise<void> | void;
  /** @internal */
  readonly runners = new Map<WorkerKind, WorkerRunner>();
  /** @internal */
  readonly tasks = new Map<string, InternalTaskState>();
  /** @internal */
  readonly waves = new Map<string, DurableWaveRecord>();
  private readonly pendingQueue: PendingQueueEntry[] = [];
  private readonly pendingResumeQueue: PendingResumeEntry[] = [];
  private readonly activeSlots = new Map<string, WorkerKind>();
  private readonly activeHerdrAgentSlots = new Map<string, HerdrAgentKind>();
  private readonly herdrAgentHealth = new Map<HerdrAgentKind, HerdrAgentHealthState>();
  private herdrPoolCooldownTimer?: NodeJS.Timeout;
  /** @internal */
  readonly pendingVerifyTimers = new Map<string, PendingVerifyEntry>();
  /** @internal */
  readonly cancellingWaves = new Set<string>();
  private readonly repoLocks = new Map<string, Promise<void>>();
  /** @internal */
  stopping = false;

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

  /** @internal */
  createWorktreeViaAdapter(
    repoRoot: string,
    taskId: string,
    baseBranch?: string,
  ): Promise<HerdrWorktreeResult> {
    if (this.worktreeAdapter.kind === "tern") {
      return this.worktreeAdapter.adapter.createWorktree(repoRoot, taskId, baseBranch);
    }
    return this.worktreeAdapter.adapter.createWorktree(repoRoot, taskId, baseBranch);
  }

  /** @internal */
  removeWorktreeViaAdapter(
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

  /** @internal */
  async withRepoLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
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

  /** @internal */
  resolveTaskWorktreeInfo(taskId: string): ResolvedWorktreeInfo | undefined {
    return resolveTaskWorktreeInfo(this, taskId);
  }

  /** @internal */
  applyWorktreeStatePatch(
    taskId: string,
    patch: {
      worktreeState?: WorktreeState;
      worktreeMergedCommit?: string;
      clearLiveWorktree?: boolean;
      receiptState?: WorktreeState;
    },
  ): void {
    return applyWorktreeStatePatch(this, taskId, patch);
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

  cleanupWorktree(taskId: string, opts: CleanupWorktreeOptions = {}): Promise<boolean> {
    return cleanupWorktree(this, taskId, opts);
  }

  mergeWorktree(
    taskId: string,
    opts: MergeWorktreeOptions = {},
  ): Promise<WorktreeMergeResult> {
    return mergeWorktree(this, taskId, opts);
  }

  discardWorktree(
    taskId: string,
    opts: DiscardWorktreeOptions = {},
  ): Promise<DiscardWorktreeResult> {
    return discardWorktree(this, taskId, opts);
  }

  listWorktrees(repoRoot?: string): Promise<WorktreeSummary[]> {
    return listWorktrees(this, repoRoot);
  }

  pruneWorktrees(
    repoRoot: string,
    opts: PruneOrphanWorktreesOptions = {},
  ): Promise<PruneOrphanWorktreesResult> {
    return pruneWorktrees(this, repoRoot, opts);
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
    return recover(this);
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

  dispatchBatch(input: DispatchBatchInput): Promise<DispatchBatchResult> {
    return dispatchBatch(this, input);
  }

  cancelWave(waveId: string, reason = "Wave cancelled by supervisor"): CancelWaveResult {
    return cancelWave(this, waveId, reason);
  }

  ackTaskSettled(
    oldTaskId: string,
    opts?: { replacedByTaskId?: string },
  ): DurableWaveRecord | undefined {
    return ackTaskSettled(this, oldTaskId, opts);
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

  /** @internal */
  recordHerdrAgentSuccess(agent: HerdrAgentKind): void {
    const health = this.getHerdrAgentHealth(agent);
    health.failures = [];
    health.cooldownUntil = 0;
  }

  /** @internal */
  recordHerdrAgentFailure(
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

  /** @internal */
  releaseSlot(taskId: string): void {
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

  /** @internal */
  sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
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

  /** @internal */
  drainQueue(): void {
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

  /** @internal */
  loadWave(waveId: string): DurableWaveRecord | undefined {
    return loadWave(this, waveId);
  }

  /** @internal */
  findActiveWaveIdForTask(taskId: string): string | undefined {
    return findActiveWaveIdForTask(this, taskId);
  }

  /** @internal */
  getTaskStatus(taskId: string): TaskStatus | undefined {
    const inMemory = this.tasks.get(taskId)?.record.status;
    if (inMemory) {
      return inMemory;
    }
    return this.durableStore?.getTask(taskId)?.status;
  }

  /** @internal */
  markPendingVerify(taskId: string, waveId: string): void {
    return markPendingVerify(this, taskId, waveId);
  }

  /** @internal */
  hasPendingVerifyForWave(waveId: string): boolean {
    return hasPendingVerifyForWave(this, waveId);
  }

  /** @internal */
  maybeSettleWave(waveId: string): DurableWaveRecord | undefined {
    return maybeSettleWave(this, waveId);
  }

  /** @internal */
  emitWaveSettledEvent(
    wave: DurableWaveRecord,
    counts: {
      completedCount: number;
      failedCount: number;
      cancelledCount: number;
      interruptedCount: number;
      timestamp: string;
    },
  ): void {
    return emitWaveSettledEvent(this, wave, counts);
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

  inspectTask(
    taskId: string,
    tailLinesOrQuery: number | WorkerInspectQuery = DEFAULT_INSPECT_TAIL_LINES,
  ): Promise<WorkerInspectResult> {
    return inspectTask(this, taskId, tailLinesOrQuery);
  }

  private runTask(
    spec: WorkerTaskSpec,
    runner: WorkerRunner,
    state: InternalTaskState,
    upstreamReceipts?: Record<string, WorkerDoneReceipt>,
  ): Promise<TaskRecord> {
    return runTask(this, spec, runner, state, upstreamReceipts);
  }

  /** @internal */
  finalizeCompletedWorktree(
    spec: WorkerTaskSpec,
    state: InternalTaskState,
    receipt: WorkerDoneReceipt,
  ): Promise<WorkerDoneReceipt> {
    return finalizeCompletedWorktree(this, spec, state, receipt);
  }

  /** @internal */
  maybeCleanupWorktreeOnExit(taskId: string): Promise<void> {
    return maybeCleanupWorktreeOnExit(this, taskId);
  }

  /** @internal */
  persistTask(record: TaskRecord, extra?: UpsertTaskExtra): void {
    this.durableStore?.upsertTask(record, extra);
  }

  /** @internal */
  getHerdrEventMeta(taskId: string): {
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

  /** @internal */
  emitExitEvent(event: ExitEvent): void {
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

  /** @internal */
  emitProgressEvent(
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

  /** @internal */
  emitStateEvent(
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

  /** @internal */
  pushInspectEvent(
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

  /** @internal */
  recordMessage(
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
