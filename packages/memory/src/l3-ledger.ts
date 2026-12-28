import { randomUUID } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import type { Database } from "./db.js";
import { buildFtsQueryCandidates, openMemoryDb } from "./db.js";

export interface L3Session {
  id: string;
  channel: string | null;
  transcriptJsonl: string;
  summary: string | null;
  createdAt: string;
}

export interface AppendSessionInput {
  id?: string;
  channel?: string;
  transcriptJsonl: string;
  summary?: string;
  createdAt?: string;
}

interface L3SessionRow {
  id: string;
  channel: string | null;
  transcript_jsonl: string;
  summary: string | null;
  created_at: string;
}

function mapSessionRow(row: L3SessionRow): L3Session {
  return {
    id: row.id,
    channel: row.channel,
    transcriptJsonl: row.transcript_jsonl,
    summary: row.summary,
    createdAt: row.created_at,
  };
}

export interface L3FileTrail {
  id: number;
  taskId: string | null;
  sessionId: string | null;
  filePath: string;
  changeType: string;
  diffSummary: string;
  createdAt: string;
}

export interface AppendFileTrailInput {
  taskId?: string;
  sessionId?: string;
  filePath: string;
  changeType: string;
  diffSummary: string;
  createdAt?: string;
}

export interface ListFileTrailsFilter {
  path?: string;
  taskId?: string;
  sessionId?: string;
  limit?: number;
}

interface L3FileTrailRow {
  id: number;
  task_id: string | null;
  session_id: string | null;
  file_path: string;
  change_type: string;
  diff_summary: string;
  created_at: string;
}

function mapFileTrailRow(row: L3FileTrailRow): L3FileTrail {
  return {
    id: row.id,
    taskId: row.task_id,
    sessionId: row.session_id,
    filePath: row.file_path,
    changeType: row.change_type,
    diffSummary: row.diff_summary,
    createdAt: row.created_at,
  };
}

export interface L3FailureEntry {
  id: number;
  taskId: string | null;
  workerKind: string;
  commandOrAction: string;
  exitCode: number;
  stderr: string;
  resolution: string | null;
  createdAt: string;
}

export interface AppendFailureInput {
  taskId?: string;
  workerKind: string;
  commandOrAction: string;
  exitCode: number;
  stderr: string;
  resolution?: string;
  createdAt?: string;
}

interface L3FailureRow {
  id: number;
  task_id: string | null;
  worker_kind: string;
  command_or_action: string;
  exit_code: number;
  stderr: string;
  resolution: string | null;
  created_at: string;
}

function mapFailureRow(row: L3FailureRow): L3FailureEntry {
  return {
    id: row.id,
    taskId: row.task_id,
    workerKind: row.worker_kind,
    commandOrAction: row.command_or_action,
    exitCode: row.exit_code,
    stderr: row.stderr,
    resolution: row.resolution,
    createdAt: row.created_at,
  };
}

export class L3Ledger {
  private workerCopy: { path: string; signature: string } | undefined;
  constructor(private readonly db: Database.Database) {}

  appendSession(input: AppendSessionInput): L3Session {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO l3_sessions (id, channel, transcript_jsonl, summary, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, input.channel ?? null, input.transcriptJsonl, input.summary ?? null, createdAt);

    return {
      id,
      channel: input.channel ?? null,
      transcriptJsonl: input.transcriptJsonl,
      summary: input.summary ?? null,
      createdAt,
    };
  }

  searchSessions(query: string, limit: number = 20): L3Session[] {
    const safeLimit = Math.max(1, limit);
    const ftsCandidates = buildFtsQueryCandidates(query);

    if (ftsCandidates.length > 0) {
      const stmt = this.db.prepare(
        `SELECT s.id, s.channel, s.transcript_jsonl, s.summary, s.created_at
         FROM l3_sessions_fts
         JOIN l3_sessions s ON s.rowid = l3_sessions_fts.rowid
         WHERE l3_sessions_fts MATCH ?
         ORDER BY bm25(l3_sessions_fts) ASC, s.created_at DESC
         LIMIT ?`,
      );
      const results: L3Session[] = [];
      const seenIds = new Set<string>();
      for (const candidate of ftsCandidates) {
        const rows = stmt.all(candidate, safeLimit) as L3SessionRow[];
        for (const row of rows) {
          if (seenIds.has(row.id)) {
            continue;
          }
          seenIds.add(row.id);
          results.push(mapSessionRow(row));
          if (results.length >= safeLimit) {
            return results;
          }
        }
      }
      return results;
    }

    const rows = this.db
      .prepare(
        `SELECT id, channel, transcript_jsonl, summary, created_at
         FROM l3_sessions
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(safeLimit) as L3SessionRow[];
    return rows.map(mapSessionRow);
  }

  drilldown(sessionId: string): L3Session | null {
    const row = this.db
      .prepare(
        `SELECT id, channel, transcript_jsonl, summary, created_at
         FROM l3_sessions
         WHERE id = ?`,
      )
      .get(sessionId) as L3SessionRow | undefined;
    return row ? mapSessionRow(row) : null;
  }

  appendFileTrail(input: AppendFileTrailInput): L3FileTrail {
    const createdAt = input.createdAt ?? new Date().toISOString();
    const row = this.db
      .prepare(
        `INSERT INTO l3_file_trails (task_id, session_id, file_path, change_type, diff_summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING id, task_id, session_id, file_path, change_type, diff_summary, created_at`,
      )
      .get(
        input.taskId ?? null,
        input.sessionId ?? null,
        input.filePath,
        input.changeType,
        input.diffSummary,
        createdAt,
      ) as L3FileTrailRow;
    return mapFileTrailRow(row);
  }

  listFileTrails(filter?: ListFileTrailsFilter): L3FileTrail[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.path) {
      clauses.push("file_path LIKE ? ESCAPE '\\'");
      const escaped = filter.path.replace(/[\\%_]/g, "\\$&");
      params.push(`%${escaped}%`);
    }
    if (filter?.taskId) {
      clauses.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter?.sessionId) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const safeLimit = Math.max(1, filter?.limit ?? 50);
    params.push(safeLimit);

    const rows = this.db
      .prepare(
        `SELECT id, task_id, session_id, file_path, change_type, diff_summary, created_at
         FROM l3_file_trails
         ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...params) as L3FileTrailRow[];
    return rows.map(mapFileTrailRow);
  }

  appendFailure(input: AppendFailureInput): L3FailureEntry {
    const createdAt = input.createdAt ?? new Date().toISOString();
    const row = this.db
      .prepare(
        `INSERT INTO l3_failure_ledger (task_id, worker_kind, command_or_action, exit_code, stderr, resolution, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         RETURNING id, task_id, worker_kind, command_or_action, exit_code, stderr, resolution, created_at`,
      )
      .get(
        input.taskId ?? null,
        input.workerKind,
        input.commandOrAction,
        input.exitCode,
        input.stderr,
        input.resolution ?? null,
        createdAt,
      ) as L3FailureRow;
    return mapFailureRow(row);
  }

  searchFailures(query: string, limit: number = 20): L3FailureEntry[] {
    const safeLimit = Math.max(1, limit);
    const ftsCandidates = buildFtsQueryCandidates(query);

    if (ftsCandidates.length > 0) {
      const stmt = this.db.prepare(
        `SELECT f.id, f.task_id, f.worker_kind, f.command_or_action, f.exit_code, f.stderr, f.resolution, f.created_at
         FROM l3_failure_fts
         JOIN l3_failure_ledger f ON f.rowid = l3_failure_fts.rowid
         WHERE l3_failure_fts MATCH ?
         ORDER BY bm25(l3_failure_fts) ASC, f.created_at DESC
         LIMIT ?`,
      );
      const results: L3FailureEntry[] = [];
      const seenIds = new Set<number>();
      for (const candidate of ftsCandidates) {
        const rows = stmt.all(candidate, safeLimit) as L3FailureRow[];
        for (const row of rows) {
          if (seenIds.has(row.id)) {
            continue;
          }
          seenIds.add(row.id);
          results.push(mapFailureRow(row));
          if (results.length >= safeLimit) {
            return results;
          }
        }
      }
      return results;
    }

    const rows = this.db
      .prepare(
        `SELECT id, task_id, worker_kind, command_or_action, exit_code, stderr, resolution, created_at
         FROM l3_failure_ledger
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(safeLimit) as L3FailureRow[];
    return rows.map(mapFailureRow);
  }

  /**
   * Writes a database holding only the L3 ledger tables, so sandboxed workers can use
   * `pa-ledger` without access to the vault. Skips the copy while the ledger is unchanged.
   */
  exportWorkerCopy(destPath: string): string {
    const signature = JSON.stringify(
      this.db
        .prepare(
          `SELECT (SELECT COUNT(*) || ':' || COALESCE(MAX(rowid), 0) FROM l3_sessions) AS sessions,
                  (SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) FROM l3_file_trails) AS trails,
                  (SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) || ':' || COUNT(resolution)
                     FROM l3_failure_ledger) AS failures`,
        )
        .get(),
    );
    if (this.workerCopy?.path === destPath && this.workerCopy.signature === signature) {
      return destPath;
    }

    const tmpPath = `${destPath}.${randomUUID()}.tmp`;
    try {
      const copy = openMemoryDb(tmpPath);
      try {
        copy.transaction(() => {
          for (const table of ["l3_sessions", "l3_file_trails", "l3_failure_ledger"]) {
            const rows = this.db.prepare(`SELECT * FROM ${table}`).all() as Array<
              Record<string, unknown>
            >;
            const columns = Object.keys(rows[0] ?? {});
            if (columns.length === 0) continue;
            const placeholders = columns.map(() => "?").join(", ");
            const insert = copy.prepare(
              `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`,
            );
            for (const row of rows) insert.run(...columns.map((column) => row[column]));
          }
        })();
        // Read-only clients cannot create the shared-memory file that WAL mode needs.
        copy.pragma("journal_mode = DELETE");
      } finally {
        copy.close();
      }
      renameSync(tmpPath, destPath);
    } finally {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${tmpPath}${suffix}`, { force: true });
    }
    this.workerCopy = { path: destPath, signature };
    return destPath;
  }
}
