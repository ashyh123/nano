import crypto from "node:crypto";
import { type Database, openSqliteDb } from "@pa/memory";
import {
  DEFAULT_RESTART_LIMIT,
  type DurableSignalRecord,
  DurableSignalRecordSchema,
  type DurableStepRecord,
  DurableStepRecordSchema,
  type DurableTaskRecord,
  DurableTaskRecordSchema,
  type DurableTaskStatus,
  type DurableTimerRecord,
  DurableTimerRecordSchema,
  type DurableWaveRecord,
  DurableWaveRecordSchema,
  type EffectLedgerRecord,
  EffectLedgerRecordSchema,
  type HerdrAgentKind,
  type TaskJoinPolicy,
  type TaskReplyBinding,
  TaskReplyBindingSchema,
  type ToolReplayPolicy,
  ToolReplayPolicySchema,
  type UndoTransactionRecord,
  UndoTransactionRecordSchema,
  type WaveStatus,
  type WaveWakeMode,
  type WorkerDoneReceipt,
  type WorkerKind,
  type WorkerMessage,
  WorkerMessageSchema,
  type WorktreeState,
} from "@pa/protocol";

const SUPERVISOR_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS supervisor_tasks (
  task_id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  worker_kind TEXT NOT NULL,
  herdr_agent TEXT,
  goal TEXT NOT NULL,
  status TEXT NOT NULL,
  block_kind TEXT,
  block_reason TEXT,
  worktree_path TEXT,
  worktree_branch TEXT,
  repo_root TEXT,
  worktree_backend TEXT,
  worktree_workspace_id TEXT,
  worktree_state TEXT,
  worktree_base_ref TEXT,
  worktree_merged_commit TEXT,
  sedna_session_id TEXT,
  wave_id TEXT,
  wake_mode TEXT,
  wave_index INTEGER,
  wave_total INTEGER,
  attempt INTEGER NOT NULL DEFAULT 1,
  spec_json TEXT,
  receipt_json TEXT,
  session_file TEXT,
  consecutive_crashes INTEGER NOT NULL DEFAULT 0,
  rework_attempts INTEGER NOT NULL DEFAULT 0,
  reply_binding_json TEXT,
  last_checkpoint_at TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_supervisor_tasks_status ON supervisor_tasks(status);

CREATE TABLE IF NOT EXISTS supervisor_waves (
  wave_id TEXT PRIMARY KEY,
  goal TEXT,
  wake_mode TEXT NOT NULL,
  total_count INTEGER NOT NULL,
  status TEXT NOT NULL,
  task_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  settled_at TEXT
);

CREATE TABLE IF NOT EXISTS supervisor_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_supervisor_events_task_id ON supervisor_events(task_id);

CREATE TABLE IF NOT EXISTS supervisor_messages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  mode TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_supervisor_messages_task ON supervisor_messages(task_id);

CREATE TABLE IF NOT EXISTS supervisor_task_edges (
  parent_task_id TEXT NOT NULL,
  child_task_id TEXT NOT NULL,
  wave_id TEXT,
  join_policy TEXT NOT NULL DEFAULT 'all_ok',
  PRIMARY KEY (parent_task_id, child_task_id)
);

CREATE INDEX IF NOT EXISTS idx_supervisor_task_edges_child ON supervisor_task_edges(child_task_id);

CREATE TABLE IF NOT EXISTS supervisor_undo_ledger (
  tx_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  target_path TEXT NOT NULL,
  snapshot_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  reverted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_supervisor_undo_ledger_task_created
  ON supervisor_undo_ledger(task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS durable_steps (
  task_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  status TEXT NOT NULL,
  replay_policy TEXT NOT NULL,
  output_json TEXT,
  error_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, step_key)
);

CREATE INDEX IF NOT EXISTS idx_durable_steps_task_status
  ON durable_steps(task_id, status);

CREATE TABLE IF NOT EXISTS durable_signals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  signal_name TEXT NOT NULL,
  payload_json TEXT,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_durable_signals_task_pending
  ON durable_signals(task_id, signal_name, consumed_at);

CREATE TABLE IF NOT EXISTS durable_timers (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  wake_at TEXT NOT NULL,
  reason TEXT NOT NULL,
  fired_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_durable_timers_due
  ON durable_timers(fired_at, wake_at);

CREATE TABLE IF NOT EXISTS effect_ledger (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  effect_fingerprint TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'committed',
  approval_nonce TEXT UNIQUE,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_effect_ledger_task
  ON effect_ledger(task_id);
`;

export interface DurableTaskInput {
  taskId: string;
  idempotencyKey?: string;
  workerKind: WorkerKind;
  herdrAgent?: HerdrAgentKind;
  goal: string;
  status: DurableTaskStatus;
  blockKind?: string;
  blockReason?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  repoRoot?: string;
  worktreeBackend?: "herdr" | "git" | "git-worktree";
  worktreeWorkspaceId?: string;
  worktreeState?: WorktreeState;
  worktreeBaseRef?: string;
  worktreeMergedCommit?: string;
  sednaSessionId?: string;
  waveId?: string;
  wakeMode?: WaveWakeMode;
  waveIndex?: number;
  waveTotal?: number;
  specJson?: string;
  receiptJson?: string;
  receipt?: WorkerDoneReceipt;
  sessionFile?: string;
  consecutiveCrashes?: number;
  reworkAttempts?: number;
  replyBindingJson?: string;
  lastCheckpointAt?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertTaskExtra {
  idempotencyKey?: string;
  herdrAgent?: HerdrAgentKind;
  blockKind?: string;
  repoRoot?: string;
  worktreeBackend?: "herdr" | "git" | "git-worktree";
  worktreeWorkspaceId?: string;
  worktreeState?: WorktreeState;
  worktreeBaseRef?: string;
  worktreeMergedCommit?: string;
  waveId?: string;
  wakeMode?: WaveWakeMode;
  waveIndex?: number;
  waveTotal?: number;
  specJson?: string;
  receiptJson?: string;
  sessionFile?: string;
  consecutiveCrashes?: number;
  reworkAttempts?: number;
  replyBindingJson?: string;
  lastCheckpointAt?: string;
}

export type MemoStepResult<T> =
  | { status: "executed"; value: T }
  | { status: "replayed"; value: T }
  | { status: "handoff_to_llm"; stepKey: string; priorError?: string };

export interface RecordEffectResult {
  committed: boolean;
  duplicate: boolean;
  reason?: "duplicate_effect" | "reused_nonce";
  record?: EffectLedgerRecord;
}

export interface RecordTaskCrashResult {
  consecutiveCrashes: number;
  parked: boolean;
  record?: DurableTaskRecord;
}

export interface WorktreeStatePatch {
  repoRoot?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBackend?: "herdr" | "git" | "git-worktree";
  worktreeWorkspaceId?: string;
  worktreeState?: WorktreeState;
  worktreeBaseRef?: string;
  worktreeMergedCommit?: string;
  receiptJson?: string;
  updatedAt?: string;
}

export interface SupervisorEventRecord {
  id: number;
  taskId: string;
  eventType: string;
  payload: unknown;
  payloadJson: string;
  createdAt: string;
}

interface TaskRow {
  task_id: string;
  idempotency_key: string | null;
  worker_kind: string;
  herdr_agent: string | null;
  goal: string;
  status: string;
  block_kind: string | null;
  block_reason: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  repo_root: string | null;
  worktree_backend: string | null;
  worktree_workspace_id: string | null;
  worktree_state: string | null;
  worktree_base_ref: string | null;
  worktree_merged_commit: string | null;
  sedna_session_id: string | null;
  wave_id: string | null;
  wake_mode: string | null;
  wave_index: number | null;
  wave_total: number | null;
  spec_json: string | null;
  receipt_json: string | null;
  session_file: string | null;
  consecutive_crashes: number | null;
  rework_attempts: number | null;
  reply_binding_json: string | null;
  last_checkpoint_at: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

interface StepRow {
  task_id: string;
  step_key: string;
  status: string;
  replay_policy: string;
  output_json: string | null;
  error_json: string | null;
  updated_at: string;
}

interface SignalRow {
  id: string;
  task_id: string;
  signal_name: string;
  payload_json: string | null;
  consumed_at: string | null;
  created_at: string;
}

interface TimerRow {
  id: string;
  task_id: string;
  wake_at: string;
  reason: string;
  fired_at: string | null;
  created_at: string;
}

interface EffectRow {
  id: string;
  task_id: string;
  effect_fingerprint: string;
  kind: string;
  status: string;
  approval_nonce: string | null;
  created_at: string;
}

interface WaveRow {
  wave_id: string;
  goal: string | null;
  wake_mode: string;
  total_count: number;
  status: string;
  task_ids_json: string;
  created_at: string;
  updated_at: string;
  settled_at: string | null;
}

interface EventRow {
  id: number;
  task_id: string;
  event_type: string;
  payload_json: string;
  created_at: string;
}

interface MessageRow {
  id: string;
  task_id: string;
  direction: string;
  mode: string;
  text: string;
  created_at: string;
}

interface UndoRow {
  tx_id: string;
  task_id: string;
  kind: string;
  target_path: string;
  snapshot_path: string;
  created_at: string;
  expires_at: string;
  reverted_at: string | null;
}

const TASK_MIGRATION_COLUMNS: ReadonlyArray<{ name: string; definition: string }> = [
  { name: "repo_root", definition: "TEXT" },
  { name: "worktree_backend", definition: "TEXT" },
  { name: "worktree_workspace_id", definition: "TEXT" },
  { name: "worktree_state", definition: "TEXT" },
  { name: "worktree_base_ref", definition: "TEXT" },
  { name: "worktree_merged_commit", definition: "TEXT" },
  { name: "wave_id", definition: "TEXT" },
  { name: "wake_mode", definition: "TEXT" },
  { name: "wave_index", definition: "INTEGER" },
  { name: "wave_total", definition: "INTEGER" },
  { name: "attempt", definition: "INTEGER NOT NULL DEFAULT 1" },
  { name: "session_file", definition: "TEXT" },
  { name: "consecutive_crashes", definition: "INTEGER NOT NULL DEFAULT 0" },
  { name: "rework_attempts", definition: "INTEGER NOT NULL DEFAULT 0" },
  { name: "reply_binding_json", definition: "TEXT" },
  { name: "last_checkpoint_at", definition: "TEXT" },
];

function normalizeWorktreeBackendForDb(
  backend?: "herdr" | "git" | "git-worktree" | string | null,
): "herdr" | "git" | null {
  if (backend === "herdr") {
    return "herdr";
  }
  if (backend === "git" || backend === "git-worktree") {
    return "git";
  }
  return null;
}

function rowToTask(row: TaskRow): DurableTaskRecord {
  const worktreeBackend = normalizeWorktreeBackendForDb(row.worktree_backend) ?? undefined;
  return DurableTaskRecordSchema.parse({
    taskId: row.task_id,
    idempotencyKey: row.idempotency_key ?? undefined,
    workerKind: row.worker_kind,
    herdrAgent: row.herdr_agent ?? undefined,
    goal: row.goal,
    status: row.status,
    blockKind: row.block_kind ?? undefined,
    blockReason: row.block_reason ?? undefined,
    worktreePath: row.worktree_path ?? undefined,
    worktreeBranch: row.worktree_branch ?? undefined,
    repoRoot: row.repo_root ?? undefined,
    worktreeBackend,
    worktreeWorkspaceId: row.worktree_workspace_id ?? undefined,
    worktreeState: row.worktree_state ?? undefined,
    worktreeBaseRef: row.worktree_base_ref ?? undefined,
    worktreeMergedCommit: row.worktree_merged_commit ?? undefined,
    sednaSessionId: row.sedna_session_id ?? undefined,
    waveId: row.wave_id ?? undefined,
    wakeMode: row.wake_mode ?? undefined,
    waveIndex: row.wave_index ?? undefined,
    waveTotal: row.wave_total ?? undefined,
    specJson: row.spec_json ?? undefined,
    receiptJson: row.receipt_json ?? undefined,
    sessionFile: row.session_file ?? undefined,
    consecutiveCrashes: row.consecutive_crashes ?? 0,
    reworkAttempts: row.rework_attempts ?? 0,
    replyBindingJson: row.reply_binding_json ?? undefined,
    lastCheckpointAt: row.last_checkpoint_at ?? undefined,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function rowToStep(row: StepRow): DurableStepRecord {
  return DurableStepRecordSchema.parse({
    taskId: row.task_id,
    stepKey: row.step_key,
    status: row.status,
    replayPolicy: row.replay_policy,
    outputJson: row.output_json ?? undefined,
    errorJson: row.error_json ?? undefined,
    updatedAt: row.updated_at,
  });
}

function rowToSignal(row: SignalRow): DurableSignalRecord {
  return DurableSignalRecordSchema.parse({
    id: row.id,
    taskId: row.task_id,
    signalName: row.signal_name,
    payloadJson: row.payload_json ?? undefined,
    consumedAt: row.consumed_at ?? undefined,
    createdAt: row.created_at,
  });
}

function rowToTimer(row: TimerRow): DurableTimerRecord {
  return DurableTimerRecordSchema.parse({
    id: row.id,
    taskId: row.task_id,
    wakeAt: row.wake_at,
    reason: row.reason,
    firedAt: row.fired_at ?? undefined,
    createdAt: row.created_at,
  });
}

function rowToEffect(row: EffectRow): EffectLedgerRecord {
  return EffectLedgerRecordSchema.parse({
    id: row.id,
    taskId: row.task_id,
    effectFingerprint: row.effect_fingerprint,
    kind: row.kind,
    status: row.status,
    approvalNonce: row.approval_nonce ?? undefined,
    createdAt: row.created_at,
  });
}

function formatStepErrorJson(err: unknown): string {
  if (err instanceof Error) {
    return JSON.stringify({ name: err.name, message: err.message });
  }
  return JSON.stringify({ message: String(err) });
}

function rowToWave(row: WaveRow): DurableWaveRecord {
  let taskIds: unknown = [];
  try {
    const parsed = JSON.parse(row.task_ids_json);
    taskIds = Array.isArray(parsed) ? parsed : [];
  } catch {
    taskIds = [];
  }
  return DurableWaveRecordSchema.parse({
    waveId: row.wave_id,
    goal: row.goal ?? undefined,
    wakeMode: row.wake_mode,
    totalCount: row.total_count,
    status: row.status,
    taskIds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at ?? undefined,
  });
}

function rowToEvent(row: EventRow): SupervisorEventRecord {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = row.payload_json;
  }
  return {
    id: row.id,
    taskId: row.task_id,
    eventType: row.event_type,
    payload,
    payloadJson: row.payload_json,
    createdAt: row.created_at,
  };
}

function rowToMessage(row: MessageRow): WorkerMessage {
  return WorkerMessageSchema.parse({
    id: row.id,
    taskId: row.task_id,
    direction: row.direction,
    mode: row.mode,
    text: row.text,
    createdAt: row.created_at,
  });
}

function rowToUndo(row: UndoRow): UndoTransactionRecord {
  return UndoTransactionRecordSchema.parse({
    txId: row.tx_id,
    taskId: row.task_id,
    kind: row.kind,
    targetPath: row.target_path,
    snapshotPath: row.snapshot_path,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revertedAt: row.reverted_at ?? undefined,
  });
}

export class DurableTaskStore {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = openSqliteDb(dbPath, SUPERVISOR_SCHEMA_SQL);
    this.ensureTaskColumns();
  }

  private ensureTaskColumns(): void {
    const columns = this.db.prepare(`PRAGMA table_info(supervisor_tasks)`).all() as Array<{
      name: string;
    }>;
    const existing = new Set(columns.map((c) => c.name));
    for (const col of TASK_MIGRATION_COLUMNS) {
      if (!existing.has(col.name)) {
        try {
          this.db.exec(`ALTER TABLE supervisor_tasks ADD COLUMN ${col.name} ${col.definition}`);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!/duplicate column name/i.test(message)) {
            throw err;
          }
        }
      }
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_supervisor_tasks_wave_id ON supervisor_tasks(wave_id)`,
    );
  }

  upsertTask(record: DurableTaskInput, extra?: UpsertTaskExtra): DurableTaskRecord {
    const receiptJson =
      extra?.receiptJson ??
      record.receiptJson ??
      (record.receipt !== undefined ? JSON.stringify(record.receipt) : undefined);
    const consecutiveCrashes = extra?.consecutiveCrashes ?? record.consecutiveCrashes;
    const reworkAttempts = extra?.reworkAttempts ?? record.reworkAttempts;

    this.db
      .prepare(
        `INSERT INTO supervisor_tasks (
          task_id,
          idempotency_key,
          worker_kind,
          herdr_agent,
          goal,
          status,
          block_kind,
          block_reason,
          worktree_path,
          worktree_branch,
          repo_root,
          worktree_backend,
          worktree_workspace_id,
          worktree_state,
          worktree_base_ref,
          worktree_merged_commit,
          sedna_session_id,
          wave_id,
          wake_mode,
          wave_index,
          wave_total,
          spec_json,
          receipt_json,
          session_file,
          consecutive_crashes,
          rework_attempts,
          reply_binding_json,
          last_checkpoint_at,
          error,
          created_at,
          updated_at
        ) VALUES (
          @taskId,
          @idempotencyKey,
          @workerKind,
          @herdrAgent,
          @goal,
          @status,
          @blockKind,
          @blockReason,
          @worktreePath,
          @worktreeBranch,
          @repoRoot,
          @worktreeBackend,
          @worktreeWorkspaceId,
          @worktreeState,
          @worktreeBaseRef,
          @worktreeMergedCommit,
          @sednaSessionId,
          @waveId,
          @wakeMode,
          @waveIndex,
          @waveTotal,
          @specJson,
          @receiptJson,
          @sessionFile,
          @consecutiveCrashes,
          @reworkAttempts,
          @replyBindingJson,
          @lastCheckpointAt,
          @error,
          @createdAt,
          @updatedAt
        )
        ON CONFLICT(task_id) DO UPDATE SET
          idempotency_key = COALESCE(excluded.idempotency_key, supervisor_tasks.idempotency_key),
          worker_kind = excluded.worker_kind,
          herdr_agent = COALESCE(excluded.herdr_agent, supervisor_tasks.herdr_agent),
          goal = excluded.goal,
          status = excluded.status,
          block_kind = excluded.block_kind,
          block_reason = excluded.block_reason,
          worktree_path = COALESCE(excluded.worktree_path, supervisor_tasks.worktree_path),
          worktree_branch = COALESCE(excluded.worktree_branch, supervisor_tasks.worktree_branch),
          repo_root = COALESCE(excluded.repo_root, supervisor_tasks.repo_root),
          worktree_backend = COALESCE(excluded.worktree_backend, supervisor_tasks.worktree_backend),
          worktree_workspace_id = COALESCE(excluded.worktree_workspace_id, supervisor_tasks.worktree_workspace_id),
          worktree_state = COALESCE(excluded.worktree_state, supervisor_tasks.worktree_state),
          worktree_base_ref = COALESCE(excluded.worktree_base_ref, supervisor_tasks.worktree_base_ref),
          worktree_merged_commit = COALESCE(excluded.worktree_merged_commit, supervisor_tasks.worktree_merged_commit),
          sedna_session_id = COALESCE(excluded.sedna_session_id, supervisor_tasks.sedna_session_id),
          wave_id = COALESCE(excluded.wave_id, supervisor_tasks.wave_id),
          wake_mode = COALESCE(excluded.wake_mode, supervisor_tasks.wake_mode),
          wave_index = COALESCE(excluded.wave_index, supervisor_tasks.wave_index),
          wave_total = COALESCE(excluded.wave_total, supervisor_tasks.wave_total),
          spec_json = COALESCE(excluded.spec_json, supervisor_tasks.spec_json),
          receipt_json = COALESCE(excluded.receipt_json, supervisor_tasks.receipt_json),
          session_file = COALESCE(excluded.session_file, supervisor_tasks.session_file),
          consecutive_crashes = CASE WHEN @hasConsecutiveCrashes THEN excluded.consecutive_crashes ELSE supervisor_tasks.consecutive_crashes END,
          rework_attempts = CASE WHEN @hasReworkAttempts THEN excluded.rework_attempts ELSE supervisor_tasks.rework_attempts END,
          reply_binding_json = COALESCE(excluded.reply_binding_json, supervisor_tasks.reply_binding_json),
          last_checkpoint_at = COALESCE(excluded.last_checkpoint_at, supervisor_tasks.last_checkpoint_at),
          error = excluded.error,
          updated_at = excluded.updated_at`,
      )
      .run({
        taskId: record.taskId,
        idempotencyKey: extra?.idempotencyKey ?? record.idempotencyKey ?? null,
        workerKind: record.workerKind,
        herdrAgent: extra?.herdrAgent ?? record.herdrAgent ?? null,
        goal: record.goal,
        status: record.status,
        blockKind: extra?.blockKind ?? record.blockKind ?? null,
        blockReason: record.blockReason ?? null,
        worktreePath: record.worktreePath ?? null,
        worktreeBranch: record.worktreeBranch ?? null,
        repoRoot: extra?.repoRoot ?? record.repoRoot ?? null,
        worktreeBackend: normalizeWorktreeBackendForDb(
          extra?.worktreeBackend ?? record.worktreeBackend,
        ),
        worktreeWorkspaceId: extra?.worktreeWorkspaceId ?? record.worktreeWorkspaceId ?? null,
        worktreeState: extra?.worktreeState ?? record.worktreeState ?? null,
        worktreeBaseRef: extra?.worktreeBaseRef ?? record.worktreeBaseRef ?? null,
        worktreeMergedCommit: extra?.worktreeMergedCommit ?? record.worktreeMergedCommit ?? null,
        sednaSessionId: record.sednaSessionId ?? null,
        waveId: extra?.waveId ?? record.waveId ?? null,
        wakeMode: extra?.wakeMode ?? record.wakeMode ?? null,
        waveIndex: extra?.waveIndex ?? record.waveIndex ?? null,
        waveTotal: extra?.waveTotal ?? record.waveTotal ?? null,
        specJson: extra?.specJson ?? record.specJson ?? null,
        receiptJson: receiptJson ?? null,
        sessionFile: extra?.sessionFile ?? record.sessionFile ?? null,
        consecutiveCrashes:
          consecutiveCrashes !== undefined ? Math.max(0, Math.floor(consecutiveCrashes)) : 0,
        hasConsecutiveCrashes: consecutiveCrashes !== undefined ? 1 : 0,
        reworkAttempts: reworkAttempts !== undefined ? Math.max(0, Math.floor(reworkAttempts)) : 0,
        hasReworkAttempts: reworkAttempts !== undefined ? 1 : 0,
        replyBindingJson: extra?.replyBindingJson ?? record.replyBindingJson ?? null,
        lastCheckpointAt: extra?.lastCheckpointAt ?? record.lastCheckpointAt ?? null,
        error: record.error ?? null,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      });

    const saved = this.getTask(record.taskId);
    if (!saved) {
      throw new Error(`Failed to load persisted task "${record.taskId}"`);
    }
    return saved;
  }

  updateWorktreeState(taskId: string, patch: WorktreeStatePatch): DurableTaskRecord | undefined {
    const existing = this.getTask(taskId);
    if (!existing) {
      return undefined;
    }

    const sets: string[] = [];
    const params: Record<string, string | null> = {
      taskId,
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    };

    if (patch.repoRoot !== undefined) {
      sets.push("repo_root = @repoRoot");
      params.repoRoot = patch.repoRoot;
    }
    if (patch.worktreePath !== undefined) {
      sets.push("worktree_path = @worktreePath");
      params.worktreePath = patch.worktreePath;
    }
    if (patch.worktreeBranch !== undefined) {
      sets.push("worktree_branch = @worktreeBranch");
      params.worktreeBranch = patch.worktreeBranch;
    }
    if (patch.worktreeBackend !== undefined) {
      sets.push("worktree_backend = @worktreeBackend");
      params.worktreeBackend = normalizeWorktreeBackendForDb(patch.worktreeBackend);
    }
    if (patch.worktreeWorkspaceId !== undefined) {
      sets.push("worktree_workspace_id = @worktreeWorkspaceId");
      params.worktreeWorkspaceId = patch.worktreeWorkspaceId;
    }
    if (patch.worktreeState !== undefined) {
      sets.push("worktree_state = @worktreeState");
      params.worktreeState = patch.worktreeState;
    }
    if (patch.worktreeBaseRef !== undefined) {
      sets.push("worktree_base_ref = @worktreeBaseRef");
      params.worktreeBaseRef = patch.worktreeBaseRef;
    }
    if (patch.worktreeMergedCommit !== undefined) {
      sets.push("worktree_merged_commit = @worktreeMergedCommit");
      params.worktreeMergedCommit = patch.worktreeMergedCommit;
    }
    if (patch.receiptJson !== undefined) {
      sets.push("receipt_json = @receiptJson");
      params.receiptJson = patch.receiptJson;
    }

    sets.push("updated_at = @updatedAt");

    this.db
      .prepare(`UPDATE supervisor_tasks SET ${sets.join(", ")} WHERE task_id = @taskId`)
      .run(params);

    return this.getTask(taskId);
  }

  listTasksWithWorktree(states?: WorktreeState[]): DurableTaskRecord[] {
    if (states && states.length === 0) {
      return [];
    }
    if (states && states.length > 0) {
      const placeholders = states.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM supervisor_tasks
           WHERE worktree_path IS NOT NULL
             AND worktree_state IN (${placeholders})
           ORDER BY updated_at DESC, rowid DESC`,
        )
        .all(...states) as TaskRow[];
      return rows.map(rowToTask);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM supervisor_tasks
         WHERE worktree_path IS NOT NULL
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all() as TaskRow[];
    return rows.map(rowToTask);
  }

  getTask(taskId: string): DurableTaskRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM supervisor_tasks WHERE task_id = ?`).get(taskId) as
      | TaskRow
      | undefined;
    return row ? rowToTask(row) : undefined;
  }

  getTaskByIdempotencyKey(key: string): DurableTaskRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM supervisor_tasks WHERE idempotency_key = ?`)
      .get(key) as TaskRow | undefined;
    return row ? rowToTask(row) : undefined;
  }

  listTasks(limit = 100): DurableTaskRecord[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const rows = this.db
      .prepare(`SELECT * FROM supervisor_tasks ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(safeLimit) as TaskRow[];
    return rows.map(rowToTask);
  }

  listActiveTasks(): DurableTaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM supervisor_tasks
         WHERE status IN ('queued', 'running', 'reviewing', 'blocked')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as TaskRow[];
    return rows.map(rowToTask);
  }

  upsertWave(record: DurableWaveRecord): DurableWaveRecord {
    const parsed = DurableWaveRecordSchema.parse(record);
    this.db
      .prepare(
        `INSERT INTO supervisor_waves (
          wave_id,
          goal,
          wake_mode,
          total_count,
          status,
          task_ids_json,
          created_at,
          updated_at,
          settled_at
        ) VALUES (
          @waveId,
          @goal,
          @wakeMode,
          @totalCount,
          @status,
          @taskIdsJson,
          @createdAt,
          @updatedAt,
          @settledAt
        )
        ON CONFLICT(wave_id) DO UPDATE SET
          goal = COALESCE(excluded.goal, supervisor_waves.goal),
          wake_mode = excluded.wake_mode,
          total_count = excluded.total_count,
          status = excluded.status,
          task_ids_json = excluded.task_ids_json,
          updated_at = excluded.updated_at,
          settled_at = COALESCE(excluded.settled_at, supervisor_waves.settled_at)`,
      )
      .run({
        waveId: parsed.waveId,
        goal: parsed.goal ?? null,
        wakeMode: parsed.wakeMode,
        totalCount: parsed.totalCount,
        status: parsed.status,
        taskIdsJson: JSON.stringify(parsed.taskIds),
        createdAt: parsed.createdAt,
        updatedAt: parsed.updatedAt,
        settledAt: parsed.settledAt ?? null,
      });

    const saved = this.getWave(parsed.waveId);
    if (!saved) {
      throw new Error(`Failed to load persisted wave "${parsed.waveId}"`);
    }
    return saved;
  }

  getWave(waveId: string): DurableWaveRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM supervisor_waves WHERE wave_id = ?`).get(waveId) as
      | WaveRow
      | undefined;
    return row ? rowToWave(row) : undefined;
  }

  listWaves(statuses?: WaveStatus[]): DurableWaveRecord[] {
    if (statuses && statuses.length === 0) {
      return [];
    }
    if (statuses && statuses.length > 0) {
      const placeholders = statuses.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM supervisor_waves
           WHERE status IN (${placeholders})
           ORDER BY updated_at DESC, rowid DESC`,
        )
        .all(...statuses) as WaveRow[];
      return rows.map(rowToWave);
    }
    const rows = this.db
      .prepare(`SELECT * FROM supervisor_waves ORDER BY updated_at DESC, rowid DESC`)
      .all() as WaveRow[];
    return rows.map(rowToWave);
  }

  updateWaveStatus(
    waveId: string,
    status: WaveStatus,
    opts?: { settledAt?: string; updatedAt?: string },
  ): DurableWaveRecord | undefined {
    const existing = this.getWave(waveId);
    if (!existing) {
      return undefined;
    }
    const updatedAt = opts?.updatedAt ?? new Date().toISOString();
    const settledAt = opts?.settledAt !== undefined ? opts.settledAt : (existing.settledAt ?? null);
    this.db
      .prepare(
        `UPDATE supervisor_waves
         SET status = ?, updated_at = ?, settled_at = ?
         WHERE wave_id = ?`,
      )
      .run(status, updatedAt, settledAt, waveId);
    return this.getWave(waveId);
  }

  replaceWaveTaskId(
    waveId: string,
    oldTaskId: string,
    newTaskId: string,
  ): DurableWaveRecord | undefined {
    const replaceTx = this.db.transaction(() => {
      const existing = this.getWave(waveId);
      if (!existing) {
        return undefined;
      }
      const idx = existing.taskIds.indexOf(oldTaskId);
      if (idx === -1) {
        return existing;
      }
      const nextTaskIds = [...existing.taskIds];
      nextTaskIds[idx] = newTaskId;
      const updatedAt = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE supervisor_waves
           SET task_ids_json = ?, updated_at = ?
           WHERE wave_id = ?`,
        )
        .run(JSON.stringify(nextTaskIds), updatedAt, waveId);
      return this.getWave(waveId);
    });
    return replaceTx();
  }

  appendEvent(taskId: string, eventType: string, payload: unknown): SupervisorEventRecord {
    const payloadJson = JSON.stringify(payload ?? null);
    const createdAt = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO supervisor_events (task_id, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(taskId, eventType, payloadJson, createdAt);

    return {
      id: Number(result.lastInsertRowid),
      taskId,
      eventType,
      payload: payload ?? null,
      payloadJson,
      createdAt,
    };
  }

  listEvents(taskId: string, limit = 200): SupervisorEventRecord[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const rows = this.db
      .prepare(
        `SELECT id, task_id, event_type, payload_json, created_at FROM (
           SELECT id, task_id, event_type, payload_json, created_at
           FROM supervisor_events
           WHERE task_id = ?
           ORDER BY id DESC
           LIMIT ?
         )
         ORDER BY id ASC`,
      )
      .all(taskId, safeLimit) as EventRow[];
    return rows.map(rowToEvent);
  }

  appendMessage(msg: WorkerMessage): WorkerMessage {
    const parsed = WorkerMessageSchema.parse(msg);
    this.db
      .prepare(
        `INSERT INTO supervisor_messages (id, task_id, direction, mode, text, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(parsed.id, parsed.taskId, parsed.direction, parsed.mode, parsed.text, parsed.createdAt);
    return parsed;
  }

  listMessages(taskId: string, limit = 200): WorkerMessage[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const rows = this.db
      .prepare(
        `SELECT id, task_id, direction, mode, text, created_at FROM (
           SELECT rowid AS _rid, id, task_id, direction, mode, text, created_at
           FROM supervisor_messages
           WHERE task_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         )
         ORDER BY created_at ASC, _rid ASC`,
      )
      .all(taskId, safeLimit) as MessageRow[];
    return rows.map(rowToMessage);
  }

  upsertTaskEdges(
    childTaskId: string,
    parentTaskIds: string[],
    opts?: { waveId?: string; joinPolicy?: TaskJoinPolicy },
  ): void {
    const uniqueParents = Array.from(
      new Set(parentTaskIds.map((id) => id.trim()).filter((id) => id.length > 0)),
    );
    const waveId = opts?.waveId ?? null;
    const joinPolicy = opts?.joinPolicy ?? "all_ok";
    const tx = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM supervisor_task_edges WHERE child_task_id = ?`).run(childTaskId);
      const insert = this.db.prepare(
        `INSERT INTO supervisor_task_edges (parent_task_id, child_task_id, wave_id, join_policy)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(parent_task_id, child_task_id) DO UPDATE SET
           wave_id = COALESCE(excluded.wave_id, supervisor_task_edges.wave_id),
           join_policy = excluded.join_policy`,
      );
      for (const parentTaskId of uniqueParents) {
        insert.run(parentTaskId, childTaskId, waveId, joinPolicy);
      }
    });
    tx();
  }

  getParentTaskIds(childTaskId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT parent_task_id
         FROM supervisor_task_edges
         WHERE child_task_id = ?
         ORDER BY rowid ASC`,
      )
      .all(childTaskId) as Array<{ parent_task_id: string }>;
    return rows.map((row) => row.parent_task_id);
  }

  updateTaskAttempt(taskId: string, attempt: number): void {
    const safeAttempt = Math.max(1, Math.floor(attempt));
    this.db
      .prepare(`UPDATE supervisor_tasks SET attempt = ?, updated_at = ? WHERE task_id = ?`)
      .run(safeAttempt, new Date().toISOString(), taskId);
  }

  getTaskAttempt(taskId: string): number | undefined {
    const row = this.db
      .prepare(`SELECT attempt FROM supervisor_tasks WHERE task_id = ?`)
      .get(taskId) as { attempt: number } | undefined;
    return row ? row.attempt : undefined;
  }

  insertUndoTransaction(record: UndoTransactionRecord): UndoTransactionRecord {
    const parsed = UndoTransactionRecordSchema.parse(record);
    this.db
      .prepare(
        `INSERT INTO supervisor_undo_ledger (
          tx_id,
          task_id,
          kind,
          target_path,
          snapshot_path,
          created_at,
          expires_at,
          reverted_at
        ) VALUES (
          @txId,
          @taskId,
          @kind,
          @targetPath,
          @snapshotPath,
          @createdAt,
          @expiresAt,
          @revertedAt
        )
        ON CONFLICT(tx_id) DO UPDATE SET
          task_id = excluded.task_id,
          kind = excluded.kind,
          target_path = excluded.target_path,
          snapshot_path = excluded.snapshot_path,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at,
          reverted_at = COALESCE(excluded.reverted_at, supervisor_undo_ledger.reverted_at)`,
      )
      .run({
        txId: parsed.txId,
        taskId: parsed.taskId,
        kind: parsed.kind,
        targetPath: parsed.targetPath,
        snapshotPath: parsed.snapshotPath,
        createdAt: parsed.createdAt,
        expiresAt: parsed.expiresAt,
        revertedAt: parsed.revertedAt ?? null,
      });
    return parsed;
  }

  listUndoByTask(taskId: string): UndoTransactionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT tx_id, task_id, kind, target_path, snapshot_path, created_at, expires_at, reverted_at
         FROM supervisor_undo_ledger
         WHERE task_id = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(taskId) as UndoRow[];
    return rows.map(rowToUndo);
  }

  listRecentUndo(limit = 20): UndoTransactionRecord[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const rows = this.db
      .prepare(
        `SELECT tx_id, task_id, kind, target_path, snapshot_path, created_at, expires_at, reverted_at
         FROM supervisor_undo_ledger
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(safeLimit) as UndoRow[];
    return rows.map(rowToUndo);
  }

  markUndoReverted(txId: string, revertedAt?: string): UndoTransactionRecord | undefined {
    const timestamp = revertedAt ?? new Date().toISOString();
    this.db
      .prepare(`UPDATE supervisor_undo_ledger SET reverted_at = ? WHERE tx_id = ?`)
      .run(timestamp, txId);
    const row = this.db
      .prepare(
        `SELECT tx_id, task_id, kind, target_path, snapshot_path, created_at, expires_at, reverted_at
         FROM supervisor_undo_ledger
         WHERE tx_id = ?`,
      )
      .get(txId) as UndoRow | undefined;
    return row ? rowToUndo(row) : undefined;
  }

  pruneExpiredUndo(nowIso?: string): UndoTransactionRecord[] {
    const cutoff = nowIso ?? new Date().toISOString();
    const pruneTx = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT tx_id, task_id, kind, target_path, snapshot_path, created_at, expires_at, reverted_at
           FROM supervisor_undo_ledger
           WHERE expires_at <= ?`,
        )
        .all(cutoff) as UndoRow[];
      if (rows.length > 0) {
        this.db.prepare(`DELETE FROM supervisor_undo_ledger WHERE expires_at <= ?`).run(cutoff);
      }
      return rows.map(rowToUndo);
    });
    return pruneTx();
  }

  async memoStep<T>(
    taskId: string,
    stepKey: string,
    policy: ToolReplayPolicy,
    fn: () => Promise<T> | T,
  ): Promise<MemoStepResult<T>> {
    const validatedPolicy = ToolReplayPolicySchema.parse(policy);
    const existing = this.db
      .prepare(`SELECT * FROM durable_steps WHERE task_id = ? AND step_key = ?`)
      .get(taskId, stepKey) as StepRow | undefined;

    if (existing) {
      if (existing.status === "completed") {
        const value = (
          existing.output_json !== null ? JSON.parse(existing.output_json) : undefined
        ) as T;
        return { status: "replayed", value };
      }
      if (
        (existing.status === "running" || existing.status === "interrupted") &&
        validatedPolicy !== "safe"
      ) {
        if (existing.status !== "interrupted") {
          this.db
            .prepare(
              `UPDATE durable_steps SET status = 'interrupted', updated_at = ?
               WHERE task_id = ? AND step_key = ?`,
            )
            .run(new Date().toISOString(), taskId, stepKey);
        }
        return {
          status: "handoff_to_llm",
          stepKey,
          ...(existing.error_json ? { priorError: existing.error_json } : {}),
        };
      }
    }

    const startIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO durable_steps (
          task_id,
          step_key,
          status,
          replay_policy,
          output_json,
          error_json,
          updated_at
        ) VALUES (?, ?, 'running', ?, NULL, NULL, ?)
        ON CONFLICT(task_id, step_key) DO UPDATE SET
          status = 'running',
          replay_policy = excluded.replay_policy,
          output_json = NULL,
          error_json = NULL,
          updated_at = excluded.updated_at`,
      )
      .run(taskId, stepKey, validatedPolicy, startIso);

    try {
      const value = await fn();
      const doneIso = new Date().toISOString();
      const outputJson = value === undefined ? "null" : JSON.stringify(value);
      const commitTx = this.db.transaction(() => {
        this.db
          .prepare(
            `UPDATE durable_steps
             SET status = 'completed', output_json = ?, error_json = NULL, updated_at = ?
             WHERE task_id = ? AND step_key = ?`,
          )
          .run(outputJson, doneIso, taskId, stepKey);
        this.db
          .prepare(
            `UPDATE supervisor_tasks
             SET last_checkpoint_at = ?, consecutive_crashes = 0, updated_at = ?
             WHERE task_id = ?`,
          )
          .run(doneIso, doneIso, taskId);
      });
      commitTx();
      return { status: "executed", value };
    } catch (err) {
      const failIso = new Date().toISOString();
      const errorJson = formatStepErrorJson(err);
      this.db
        .prepare(
          `UPDATE durable_steps
           SET status = 'failed', error_json = ?, updated_at = ?
           WHERE task_id = ? AND step_key = ?`,
        )
        .run(errorJson, failIso, taskId, stepKey);
      throw err;
    }
  }

  listInterruptedSteps(taskId: string): DurableStepRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM durable_steps
         WHERE task_id = ? AND status = 'interrupted'
         ORDER BY updated_at ASC, rowid ASC`,
      )
      .all(taskId) as StepRow[];
    return rows.map(rowToStep);
  }

  markRunningUnsafeStepsInterrupted(taskId: string): DurableStepRecord[] {
    const tx = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM durable_steps
           WHERE task_id = ? AND status = 'running' AND replay_policy != 'safe'
           ORDER BY updated_at ASC, rowid ASC`,
        )
        .all(taskId) as StepRow[];
      if (rows.length === 0) {
        return [];
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE durable_steps
           SET status = 'interrupted', updated_at = ?
           WHERE task_id = ? AND status = 'running' AND replay_policy != 'safe'`,
        )
        .run(now, taskId);
      return rows.map((row) => rowToStep({ ...row, status: "interrupted", updated_at: now }));
    });
    return tx();
  }

  recordEffect(
    taskId: string,
    effectFingerprint: string,
    kind: string,
    approvalNonce?: string,
  ): RecordEffectResult {
    const normalizedNonce =
      approvalNonce !== undefined && approvalNonce.length > 0 ? approvalNonce : null;

    const tx = this.db.transaction((): RecordEffectResult => {
      const existingByFp = this.db
        .prepare(`SELECT * FROM effect_ledger WHERE effect_fingerprint = ?`)
        .get(effectFingerprint) as EffectRow | undefined;
      if (existingByFp) {
        return {
          committed: false,
          duplicate: true,
          reason: "duplicate_effect",
          record: rowToEffect(existingByFp),
        };
      }

      if (normalizedNonce !== null) {
        const existingByNonce = this.db
          .prepare(`SELECT * FROM effect_ledger WHERE approval_nonce = ?`)
          .get(normalizedNonce) as EffectRow | undefined;
        if (existingByNonce) {
          return {
            committed: false,
            duplicate: true,
            reason: "reused_nonce",
            record: rowToEffect(existingByNonce),
          };
        }
      }

      const id = `eff-${crypto.randomUUID()}`;
      const createdAt = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO effect_ledger (
            id,
            task_id,
            effect_fingerprint,
            kind,
            status,
            approval_nonce,
            created_at
          ) VALUES (?, ?, ?, ?, 'committed', ?, ?)`,
        )
        .run(id, taskId, effectFingerprint, kind, normalizedNonce, createdAt);

      const record = rowToEffect({
        id,
        task_id: taskId,
        effect_fingerprint: effectFingerprint,
        kind,
        status: "committed",
        approval_nonce: normalizedNonce,
        created_at: createdAt,
      });
      return { committed: true, duplicate: false, record };
    });

    try {
      return tx();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/i.test(message)) {
        const byFp = this.db
          .prepare(`SELECT * FROM effect_ledger WHERE effect_fingerprint = ?`)
          .get(effectFingerprint) as EffectRow | undefined;
        if (byFp) {
          return {
            committed: false,
            duplicate: true,
            reason: "duplicate_effect",
            record: rowToEffect(byFp),
          };
        }
        if (normalizedNonce !== null) {
          const byNonce = this.db
            .prepare(`SELECT * FROM effect_ledger WHERE approval_nonce = ?`)
            .get(normalizedNonce) as EffectRow | undefined;
          if (byNonce) {
            return {
              committed: false,
              duplicate: true,
              reason: "reused_nonce",
              record: rowToEffect(byNonce),
            };
          }
        }
      }
      throw err;
    }
  }

  hasCommittedEffect(effectFingerprint: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM effect_ledger WHERE effect_fingerprint = ? AND status = 'committed' LIMIT 1`,
      )
      .get(effectFingerprint);
    return row !== undefined;
  }

  isApprovalNonceUsed(nonce: string): boolean {
    if (!nonce) {
      return false;
    }
    const row = this.db
      .prepare(`SELECT 1 FROM effect_ledger WHERE approval_nonce = ? LIMIT 1`)
      .get(nonce);
    return row !== undefined;
  }

  enqueueSignal(taskId: string, signalName: string, payload?: unknown): DurableSignalRecord {
    const id = `sig-${crypto.randomUUID()}`;
    const payloadJson = payload === undefined ? null : JSON.stringify(payload);
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO durable_signals (id, task_id, signal_name, payload_json, consumed_at, created_at)
         VALUES (?, ?, ?, ?, NULL, ?)`,
      )
      .run(id, taskId, signalName, payloadJson, createdAt);
    return rowToSignal({
      id,
      task_id: taskId,
      signal_name: signalName,
      payload_json: payloadJson,
      consumed_at: null,
      created_at: createdAt,
    });
  }

  consumeSignal(taskId: string, signalName: string): DurableSignalRecord | undefined {
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT * FROM durable_signals
           WHERE task_id = ? AND signal_name = ? AND consumed_at IS NULL
           ORDER BY created_at ASC, rowid ASC
           LIMIT 1`,
        )
        .get(taskId, signalName) as SignalRow | undefined;
      if (!row) {
        return undefined;
      }
      const consumedAt = new Date().toISOString();
      this.db
        .prepare(`UPDATE durable_signals SET consumed_at = ? WHERE id = ?`)
        .run(consumedAt, row.id);
      return rowToSignal({ ...row, consumed_at: consumedAt });
    });
    return tx();
  }

  listPendingSignals(taskId: string): DurableSignalRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM durable_signals
         WHERE task_id = ? AND consumed_at IS NULL
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(taskId) as SignalRow[];
    return rows.map(rowToSignal);
  }

  scheduleTimer(taskId: string, wakeAt: string, reason: string): DurableTimerRecord {
    const id = `tmr-${crypto.randomUUID()}`;
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO durable_timers (id, task_id, wake_at, reason, fired_at, created_at)
         VALUES (?, ?, ?, ?, NULL, ?)`,
      )
      .run(id, taskId, wakeAt, reason, createdAt);
    return rowToTimer({
      id,
      task_id: taskId,
      wake_at: wakeAt,
      reason,
      fired_at: null,
      created_at: createdAt,
    });
  }

  listDueTimers(nowIso?: string): DurableTimerRecord[] {
    const cutoff = nowIso ?? new Date().toISOString();
    const rows = this.db
      .prepare(
        `SELECT * FROM durable_timers
         WHERE fired_at IS NULL AND wake_at <= ?
         ORDER BY wake_at ASC, rowid ASC`,
      )
      .all(cutoff) as TimerRow[];
    return rows.map(rowToTimer);
  }

  markTimerFired(id: string): boolean {
    const firedAt = new Date().toISOString();
    const result = this.db
      .prepare(`UPDATE durable_timers SET fired_at = ? WHERE id = ? AND fired_at IS NULL`)
      .run(firedAt, id);
    return result.changes > 0;
  }

  updateTaskSessionFile(taskId: string, sessionFile: string): void {
    this.db
      .prepare(`UPDATE supervisor_tasks SET session_file = ?, updated_at = ? WHERE task_id = ?`)
      .run(sessionFile, new Date().toISOString(), taskId);
  }

  updateTaskReplyBinding(taskId: string, binding: TaskReplyBinding): void {
    const validated = TaskReplyBindingSchema.parse(binding);
    this.db
      .prepare(
        `UPDATE supervisor_tasks SET reply_binding_json = ?, updated_at = ? WHERE task_id = ?`,
      )
      .run(JSON.stringify(validated), new Date().toISOString(), taskId);
  }

  getTaskReplyBinding(taskId: string): TaskReplyBinding | undefined {
    const row = this.db
      .prepare(`SELECT reply_binding_json FROM supervisor_tasks WHERE task_id = ?`)
      .get(taskId) as { reply_binding_json: string | null } | undefined;
    if (!row?.reply_binding_json) {
      return undefined;
    }
    try {
      const parsed = TaskReplyBindingSchema.safeParse(JSON.parse(row.reply_binding_json));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  incrementReworkAttempts(taskId: string): number {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE supervisor_tasks
           SET rework_attempts = rework_attempts + 1, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(new Date().toISOString(), taskId);
      const row = this.db
        .prepare(`SELECT rework_attempts FROM supervisor_tasks WHERE task_id = ?`)
        .get(taskId) as { rework_attempts: number } | undefined;
      return row ? row.rework_attempts : 0;
    });
    return tx();
  }

  getReworkAttempts(taskId: string): number {
    const row = this.db
      .prepare(`SELECT rework_attempts FROM supervisor_tasks WHERE task_id = ?`)
      .get(taskId) as { rework_attempts: number } | undefined;
    return row ? row.rework_attempts : 0;
  }

  recordTaskCrash(taskId: string, maxCrashes = DEFAULT_RESTART_LIMIT): RecordTaskCrashResult {
    const safeMax = Math.max(1, Math.floor(maxCrashes));
    const tx = this.db.transaction((): RecordTaskCrashResult => {
      const existing = this.db
        .prepare(`SELECT task_id FROM supervisor_tasks WHERE task_id = ?`)
        .get(taskId);
      if (!existing) {
        return { consecutiveCrashes: 0, parked: false };
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE supervisor_tasks
           SET consecutive_crashes = consecutive_crashes + 1, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(now, taskId);

      const countRow = this.db
        .prepare(`SELECT consecutive_crashes FROM supervisor_tasks WHERE task_id = ?`)
        .get(taskId) as { consecutive_crashes: number };
      const count = countRow.consecutive_crashes;

      if (count >= safeMax) {
        const blockReason = `连续崩溃达到上限 (${count}/${safeMax})，已自动熔断等待处理`;
        this.db
          .prepare(
            `UPDATE supervisor_tasks
             SET status = 'blocked', block_kind = 'restart_limit', block_reason = ?, updated_at = ?
             WHERE task_id = ?`,
          )
          .run(blockReason, now, taskId);
        return {
          consecutiveCrashes: count,
          parked: true,
          record: this.getTask(taskId),
        };
      }

      return {
        consecutiveCrashes: count,
        parked: false,
        record: this.getTask(taskId),
      };
    });
    return tx();
  }

  resetRestartLimit(taskId: string): DurableTaskRecord | undefined {
    const existing = this.getTask(taskId);
    if (!existing) {
      return undefined;
    }
    this.db
      .prepare(
        `UPDATE supervisor_tasks
         SET consecutive_crashes = 0,
             block_kind = NULL,
             block_reason = NULL,
             status = 'interrupted',
             updated_at = ?
         WHERE task_id = ?`,
      )
      .run(new Date().toISOString(), taskId);
    return this.getTask(taskId);
  }

  close(): void {
    this.db.close();
  }
}
