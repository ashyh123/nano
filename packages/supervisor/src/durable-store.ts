import { type Database, openSqliteDb } from "@pa/memory";
import {
  type DurableTaskRecord,
  DurableTaskRecordSchema,
  type DurableTaskStatus,
  type HerdrAgentKind,
  type WorkerDoneReceipt,
  type WorkerKind,
  type WorkerMessage,
  WorkerMessageSchema,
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
  sedna_session_id TEXT,
  spec_json TEXT,
  receipt_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_supervisor_tasks_status ON supervisor_tasks(status);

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
  sednaSessionId?: string;
  specJson?: string;
  receiptJson?: string;
  receipt?: WorkerDoneReceipt;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertTaskExtra {
  idempotencyKey?: string;
  herdrAgent?: HerdrAgentKind;
  blockKind?: string;
  specJson?: string;
  receiptJson?: string;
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
  sedna_session_id: string | null;
  spec_json: string | null;
  receipt_json: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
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

function rowToTask(row: TaskRow): DurableTaskRecord {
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
    sednaSessionId: row.sedna_session_id ?? undefined,
    specJson: row.spec_json ?? undefined,
    receiptJson: row.receipt_json ?? undefined,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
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

export class DurableTaskStore {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = openSqliteDb(dbPath, SUPERVISOR_SCHEMA_SQL);
  }

  upsertTask(record: DurableTaskInput, extra?: UpsertTaskExtra): DurableTaskRecord {
    const receiptJson =
      extra?.receiptJson ??
      record.receiptJson ??
      (record.receipt !== undefined ? JSON.stringify(record.receipt) : undefined);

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
          sedna_session_id,
          spec_json,
          receipt_json,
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
          @sednaSessionId,
          @specJson,
          @receiptJson,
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
          sedna_session_id = COALESCE(excluded.sedna_session_id, supervisor_tasks.sedna_session_id),
          spec_json = COALESCE(excluded.spec_json, supervisor_tasks.spec_json),
          receipt_json = COALESCE(excluded.receipt_json, supervisor_tasks.receipt_json),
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
        sednaSessionId: record.sednaSessionId ?? null,
        specJson: extra?.specJson ?? record.specJson ?? null,
        receiptJson: receiptJson ?? null,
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
         WHERE status IN ('queued', 'running', 'blocked')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as TaskRow[];
    return rows.map(rowToTask);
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

  close(): void {
    this.db.close();
  }
}
