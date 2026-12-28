import type {
  BlockEvent,
  DurableTaskStatus,
  DurableWaveRecord,
  HerdrAgentKind,
  HerdrOverflowReason,
  ProgressKind,
  StateEvent,
  WaveStatus,
  WaveWakeMode,
  WorkerDoneReceipt,
  WorkerInspectEvent,
  WorkerInspectOutputMeta,
  WorkerInspectQuery,
  WorkerKind,
  WorkerMessage,
  WorkerTaskSpec,
  WorktreeMergeStrategy,
  WorktreeState,
} from "@pa/protocol";
import { DurableTaskStore } from "./durable-store.js";
import type { HerdrAdapter, HerdrWorktreeResult } from "./herdr-adapter.js";
import { TernAdapter } from "./tern-adapter.js";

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
  sessionFile?: string;
  consecutiveCrashes?: number;
  reworkAttempts?: number;
  replyBindingJson?: string;
  lastCheckpointAt?: string;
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
  recoveredReviewing?: TaskRecord[];
  parkedRestartLimit?: TaskRecord[];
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

export interface InternalTaskState {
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

export interface PendingQueueEntry {
  spec: WorkerTaskSpec;
  runner: WorkerRunner;
  state: InternalTaskState;
}

export interface PendingResumeEntry {
  state: InternalTaskState;
  payload: unknown;
  resolve: (payload: unknown) => void;
  reject?: (err: Error) => void;
}

export interface PendingVerifyEntry {
  waveId: string;
  timer: NodeJS.Timeout;
}

export interface ResolvedHerdrPoolConfig {
  order: HerdrAgentKind[];
  perAgentConcurrency: Record<HerdrAgentKind, number>;
  failureThreshold: number;
  failureWindowMs: number;
  cooldownMs: number;
  isAgentHealthy?: (agent: HerdrAgentKind) => boolean;
}

export interface HerdrAgentHealthState {
  failures: number[];
  cooldownUntil: number;
}

export interface HerdrSlotSelection {
  agent: HerdrAgentKind;
  overflowFrom?: HerdrAgentKind;
  overflowReason?: HerdrOverflowReason;
}

export interface ResolvedWorktreeInfo {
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

export type WorktreeBackendAdapter =
  { kind: "tern"; adapter: TernAdapter } | { kind: "herdr"; adapter: HerdrAdapter };
