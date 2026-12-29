import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqlitePragmaOptions {
  simple?: boolean;
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

function isPlainParamObject(value: unknown): value is Record<string, SQLInputValue> {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function toPlainRow(row: unknown): unknown {
  if (row === undefined) {
    return undefined;
  }
  if (row !== null && typeof row === "object") {
    return { ...row };
  }
  return row;
}

function executeStatement<T>(
  params: unknown[],
  invokeNamed: (named: Record<string, SQLInputValue>) => T,
  invokePositional: (...args: SQLInputValue[]) => T,
): T {
  if (params.length === 1 && isPlainParamObject(params[0])) {
    return invokeNamed(params[0]);
  }
  if (params.length === 1 && Array.isArray(params[0])) {
    return invokePositional(...(params[0] as SQLInputValue[]));
  }
  return invokePositional(...(params as SQLInputValue[]));
}

function wrapStatement(stmt: StatementSync): SqliteStatement {
  return {
    run(...params: unknown[]): SqliteRunResult {
      const res = executeStatement(
        params,
        (named) => stmt.run(named),
        (...args) => stmt.run(...args),
      );
      return {
        changes: Number(res.changes),
        lastInsertRowid: res.lastInsertRowid,
      };
    },
    get(...params: unknown[]): unknown {
      const row = executeStatement(
        params,
        (named) => stmt.get(named),
        (...args) => stmt.get(...args),
      );
      return toPlainRow(row);
    },
    all(...params: unknown[]): unknown[] {
      const rows = executeStatement(
        params,
        (named) => stmt.all(named),
        (...args) => stmt.all(...args),
      );
      return rows.map((row) => toPlainRow(row));
    },
  };
}

/**
 * Lightweight `better-sqlite3`-compatible wrapper backed by Node 22's built-in `node:sqlite`.
 */
export class SqliteDatabase {
  private readonly raw: DatabaseSync;
  private _open = true;
  private txDepth = 0;
  private savepointSeq = 0;

  constructor(dbPath: string, options?: { readonly?: boolean }) {
    this.raw = new DatabaseSync(dbPath, {
      readOnly: Boolean(options?.readonly),
      allowBareNamedParameters: true,
    });
  }

  get open(): boolean {
    return this._open;
  }

  prepare(sql: string): SqliteStatement {
    return wrapStatement(this.raw.prepare(sql));
  }

  exec(sql: string): this {
    this.raw.exec(sql);
    return this;
  }

  pragma(pragmaStr: string, options?: SqlitePragmaOptions): unknown {
    const rows = this.raw.prepare(`PRAGMA ${pragmaStr}`).all() as Array<Record<string, unknown>>;
    if (options?.simple) {
      const first = rows[0];
      if (!first) {
        return undefined;
      }
      const firstKey = Object.keys(first)[0];
      return firstKey === undefined ? undefined : first[firstKey];
    }
    return rows.map((row) => ({ ...row }));
  }

  transaction<T extends (...args: unknown[]) => unknown>(fn: T): T {
    const wrapped = (...args: Parameters<T>): ReturnType<T> => {
      // Check `raw.isTransaction` in addition to `txDepth` so callers that open a raw
      // SAVEPOINT or BEGIN via `db.exec()` (e.g. shadow eval) nest safely instead of
      // failing with "cannot start a transaction within a transaction".
      if (this.txDepth === 0 && !this.raw.isTransaction) {
        this.raw.exec("BEGIN");
        this.txDepth = 1;
        try {
          const result = fn(...args);
          this.raw.exec("COMMIT");
          return result as ReturnType<T>;
        } catch (err) {
          try {
            this.raw.exec("ROLLBACK");
          } catch {
            // Preserve the original error if SQLite already rolled back.
          }
          throw err;
        } finally {
          this.txDepth = 0;
        }
      }

      const savepoint = `pa_tx_${++this.savepointSeq}`;
      this.raw.exec(`SAVEPOINT ${savepoint}`);
      this.txDepth += 1;
      try {
        const result = fn(...args);
        this.raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return result as ReturnType<T>;
      } catch (err) {
        try {
          this.raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } catch {
          // Preserve the original error if savepoint rollback fails.
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    };

    return wrapped as T;
  }

  close(): void {
    if (!this._open) {
      return;
    }
    this.raw.close();
    this._open = false;
  }
}

export type Database = SqliteDatabase;
export namespace Database {
  export type Database = SqliteDatabase;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS l1_state_slots (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  source TEXT,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS l1_narrative_stream (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  importance REAL NOT NULL DEFAULT 1.0,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS l1_narrative_fts USING fts5(
  content,
  tags,
  content='l1_narrative_stream',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS l1_narrative_ai AFTER INSERT ON l1_narrative_stream BEGIN
  INSERT INTO l1_narrative_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
END;

CREATE TRIGGER IF NOT EXISTS l1_narrative_ad AFTER DELETE ON l1_narrative_stream BEGIN
  INSERT INTO l1_narrative_fts(l1_narrative_fts, rowid, content, tags) VALUES ('delete', old.rowid, old.content, old.tags);
END;

CREATE TRIGGER IF NOT EXISTS l1_narrative_au AFTER UPDATE ON l1_narrative_stream BEGIN
  INSERT INTO l1_narrative_fts(l1_narrative_fts, rowid, content, tags) VALUES ('delete', old.rowid, old.content, old.tags);
  INSERT INTO l1_narrative_fts(rowid, content, tags) VALUES (new.rowid, new.content, new.tags);
END;

CREATE TABLE IF NOT EXISTS l2_rolling_recaps (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  session_key TEXT,
  recap_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS l3_sessions (
  id TEXT PRIMARY KEY,
  channel TEXT,
  transcript_jsonl TEXT NOT NULL,
  summary TEXT,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS l3_sessions_fts USING fts5(
  summary,
  transcript_jsonl,
  content='l3_sessions',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS l3_sessions_ai AFTER INSERT ON l3_sessions BEGIN
  INSERT INTO l3_sessions_fts(rowid, summary, transcript_jsonl)
  VALUES (new.rowid, COALESCE(new.summary, ''), new.transcript_jsonl);
END;

CREATE TRIGGER IF NOT EXISTS l3_sessions_ad AFTER DELETE ON l3_sessions BEGIN
  INSERT INTO l3_sessions_fts(l3_sessions_fts, rowid, summary, transcript_jsonl)
  VALUES ('delete', old.rowid, COALESCE(old.summary, ''), old.transcript_jsonl);
END;

CREATE TRIGGER IF NOT EXISTS l3_sessions_au AFTER UPDATE ON l3_sessions BEGIN
  INSERT INTO l3_sessions_fts(l3_sessions_fts, rowid, summary, transcript_jsonl)
  VALUES ('delete', old.rowid, COALESCE(old.summary, ''), old.transcript_jsonl);
  INSERT INTO l3_sessions_fts(rowid, summary, transcript_jsonl)
  VALUES (new.rowid, COALESCE(new.summary, ''), new.transcript_jsonl);
END;

CREATE TABLE IF NOT EXISTS l3_file_trails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  session_id TEXT,
  file_path TEXT NOT NULL,
  change_type TEXT NOT NULL,
  diff_summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_l3_file_trails_path ON l3_file_trails(file_path);
CREATE INDEX IF NOT EXISTS idx_l3_file_trails_task ON l3_file_trails(task_id);

CREATE TABLE IF NOT EXISTS l3_failure_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  worker_kind TEXT NOT NULL,
  command_or_action TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  stderr TEXT NOT NULL,
  resolution TEXT,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS l3_failure_fts USING fts5(
  command_or_action,
  stderr,
  resolution,
  content='l3_failure_ledger',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS l3_failure_ai AFTER INSERT ON l3_failure_ledger BEGIN
  INSERT INTO l3_failure_fts(rowid, command_or_action, stderr, resolution)
  VALUES (new.rowid, new.command_or_action, new.stderr, COALESCE(new.resolution, ''));
END;

CREATE TRIGGER IF NOT EXISTS l3_failure_ad AFTER DELETE ON l3_failure_ledger BEGIN
  INSERT INTO l3_failure_fts(l3_failure_fts, rowid, command_or_action, stderr, resolution)
  VALUES ('delete', old.rowid, old.command_or_action, old.stderr, COALESCE(old.resolution, ''));
END;

CREATE TRIGGER IF NOT EXISTS l3_failure_au AFTER UPDATE ON l3_failure_ledger BEGIN
  INSERT INTO l3_failure_fts(l3_failure_fts, rowid, command_or_action, stderr, resolution)
  VALUES ('delete', old.rowid, old.command_or_action, old.stderr, COALESCE(old.resolution, ''));
  INSERT INTO l3_failure_fts(rowid, command_or_action, stderr, resolution)
  VALUES (new.rowid, new.command_or_action, new.stderr, COALESCE(new.resolution, ''));
END;

CREATE TABLE IF NOT EXISTS l1_topic_index (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  synonyms_json TEXT NOT NULL DEFAULT '[]',
  ledger_refs_json TEXT NOT NULL DEFAULT '[]',
  weight REAL NOT NULL DEFAULT 1.0,
  status TEXT NOT NULL DEFAULT 'active',
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS l1_topic_fts USING fts5(
  title,
  summary,
  synonyms_json,
  content='l1_topic_index',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS l1_topic_ai AFTER INSERT ON l1_topic_index BEGIN
  INSERT INTO l1_topic_fts(rowid, title, summary, synonyms_json)
  VALUES (new.rowid, new.title, new.summary, new.synonyms_json);
END;

CREATE TRIGGER IF NOT EXISTS l1_topic_ad AFTER DELETE ON l1_topic_index BEGIN
  INSERT INTO l1_topic_fts(l1_topic_fts, rowid, title, summary, synonyms_json)
  VALUES ('delete', old.rowid, old.title, old.summary, old.synonyms_json);
END;

CREATE TRIGGER IF NOT EXISTS l1_topic_au AFTER UPDATE ON l1_topic_index BEGIN
  INSERT INTO l1_topic_fts(l1_topic_fts, rowid, title, summary, synonyms_json)
  VALUES ('delete', old.rowid, old.title, old.summary, old.synonyms_json);
  INSERT INTO l1_topic_fts(rowid, title, summary, synonyms_json)
  VALUES (new.rowid, new.title, new.summary, new.synonyms_json);
END;

CREATE TABLE IF NOT EXISTS dream_runs (
  id TEXT PRIMARY KEY,
  run_date TEXT NOT NULL,
  trigger_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  watermark_session_id TEXT,
  watermark_narrative_at TEXT,
  patch_json TEXT,
  diff_summary TEXT,
  snapshot_json TEXT,
  zone_b_bytes INTEGER,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_dream_runs_daily_scheduled
  ON dream_runs(run_date)
  WHERE trigger_mode = 'scheduled' AND status = 'completed';

CREATE TABLE IF NOT EXISTS l0_proposals (
  id TEXT PRIMARY KEY,
  target_file TEXT NOT NULL,
  rationale TEXT NOT NULL,
  proposed_addition TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  dream_run_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dream_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS routing_records (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  prompt_summary TEXT NOT NULL,
  route_type TEXT NOT NULL,
  worker_kind TEXT,
  task_id TEXT,
  reason TEXT NOT NULL,
  outcome TEXT NOT NULL,
  rework_count INTEGER NOT NULL DEFAULT 0,
  latency_ms REAL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  updated_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_routing_records_created_at
  ON routing_records(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_routing_records_task_id
  ON routing_records(task_id);

CREATE TABLE IF NOT EXISTS l1_embeddings (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  vector BLOB NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_l1_embeddings_type ON l1_embeddings(entity_type);

CREATE TABLE IF NOT EXISTS telemetry_spans (
  span_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  parent_span_id TEXT,
  operation TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  thinking_level TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  thinking_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  latency_ms REAL NOT NULL DEFAULT 0,
  prompt_prefix_sha256 TEXT,
  status TEXT NOT NULL,
  meta_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_spans_trace_created
  ON telemetry_spans(trace_id, created_at);

CREATE INDEX IF NOT EXISTS idx_telemetry_spans_created_op
  ON telemetry_spans(created_at DESC, operation);

CREATE TABLE IF NOT EXISTS l1_entities (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL UNIQUE,
  entity_type TEXT NOT NULL DEFAULT 'concept',
  aliases_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS l1_entities_fts USING fts5(
  name,
  aliases_json,
  summary,
  content='l1_entities',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS l1_entities_ai AFTER INSERT ON l1_entities BEGIN
  INSERT INTO l1_entities_fts(rowid, name, aliases_json, summary)
  VALUES (new.rowid, new.name, new.aliases_json, COALESCE(new.summary, ''));
END;

CREATE TRIGGER IF NOT EXISTS l1_entities_ad AFTER DELETE ON l1_entities BEGIN
  INSERT INTO l1_entities_fts(l1_entities_fts, rowid, name, aliases_json, summary)
  VALUES ('delete', old.rowid, old.name, old.aliases_json, COALESCE(old.summary, ''));
END;

CREATE TRIGGER IF NOT EXISTS l1_entities_au AFTER UPDATE ON l1_entities BEGIN
  INSERT INTO l1_entities_fts(l1_entities_fts, rowid, name, aliases_json, summary)
  VALUES ('delete', old.rowid, old.name, old.aliases_json, COALESCE(old.summary, ''));
  INSERT INTO l1_entities_fts(rowid, name, aliases_json, summary)
  VALUES (new.rowid, new.name, new.aliases_json, COALESCE(new.summary, ''));
END;

CREATE TABLE IF NOT EXISTS l1_edges (
  id TEXT PRIMARY KEY,
  src_id TEXT NOT NULL REFERENCES l1_entities(id) ON DELETE CASCADE,
  predicate TEXT NOT NULL,
  dst_id TEXT NOT NULL REFERENCES l1_entities(id) ON DELETE CASCADE,
  fact_text TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  ingested_at TEXT NOT NULL,
  superseded_by TEXT,
  confidence REAL NOT NULL DEFAULT 1.0,
  source_ref TEXT
);

CREATE INDEX IF NOT EXISTS idx_l1_edges_src_valid ON l1_edges(src_id, valid_to);
CREATE INDEX IF NOT EXISTS idx_l1_edges_dst_valid ON l1_edges(dst_id, valid_to);

CREATE VIRTUAL TABLE IF NOT EXISTS l1_edges_fts USING fts5(
  predicate,
  fact_text,
  content='l1_edges',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS l1_edges_ai AFTER INSERT ON l1_edges BEGIN
  INSERT INTO l1_edges_fts(rowid, predicate, fact_text)
  VALUES (new.rowid, new.predicate, new.fact_text);
END;

CREATE TRIGGER IF NOT EXISTS l1_edges_ad AFTER DELETE ON l1_edges BEGIN
  INSERT INTO l1_edges_fts(l1_edges_fts, rowid, predicate, fact_text)
  VALUES ('delete', old.rowid, old.predicate, old.fact_text);
END;

CREATE TRIGGER IF NOT EXISTS l1_edges_au AFTER UPDATE ON l1_edges BEGIN
  INSERT INTO l1_edges_fts(l1_edges_fts, rowid, predicate, fact_text)
  VALUES ('delete', old.rowid, old.predicate, old.fact_text);
  INSERT INTO l1_edges_fts(rowid, predicate, fact_text)
  VALUES (new.rowid, new.predicate, new.fact_text);
END;

CREATE TABLE IF NOT EXISTS eval_cases (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'candidate',
  signal_type TEXT NOT NULL,
  source_session_id TEXT,
  source_trace_id TEXT,
  input TEXT NOT NULL,
  expected TEXT,
  anti_pattern TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_eval_cases_status_cat
  ON eval_cases(status, category, created_at DESC);

CREATE TABLE IF NOT EXISTS eval_runs (
  id TEXT PRIMARY KEY,
  l1_recall_at_5 REAL NOT NULL,
  total INTEGER NOT NULL,
  passed INTEGER NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_eval_runs_created ON eval_runs(created_at DESC);

CREATE TABLE IF NOT EXISTS pa_digest_queue (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  urgency TEXT NOT NULL DEFAULT 'normal',
  score REAL NOT NULL DEFAULT 0,
  meta_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pa_digest_queue_status_score
  ON pa_digest_queue(status, score DESC, created_at ASC);

CREATE TABLE IF NOT EXISTS pa_attention_weights (
  source TEXT PRIMARY KEY,
  weight REAL NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS l2_recipes (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL DEFAULT 1,
  trigger_signature TEXT NOT NULL,
  worker_kinds_json TEXT NOT NULL DEFAULT '[]',
  preconditions_json TEXT NOT NULL DEFAULT '[]',
  steps_json TEXT NOT NULL DEFAULT '[]',
  pitfalls_json TEXT NOT NULL DEFAULT '[]',
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'candidate',
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_l2_recipes_status_updated
  ON l2_recipes(status, updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS l2_recipes_fts USING fts5(
  slug,
  trigger_signature,
  steps_json,
  pitfalls_json,
  content='l2_recipes',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS l2_recipes_ai AFTER INSERT ON l2_recipes BEGIN
  INSERT INTO l2_recipes_fts(rowid, slug, trigger_signature, steps_json, pitfalls_json)
  VALUES (new.rowid, new.slug, new.trigger_signature, new.steps_json, new.pitfalls_json);
END;

CREATE TRIGGER IF NOT EXISTS l2_recipes_ad AFTER DELETE ON l2_recipes BEGIN
  INSERT INTO l2_recipes_fts(l2_recipes_fts, rowid, slug, trigger_signature, steps_json, pitfalls_json)
  VALUES ('delete', old.rowid, old.slug, old.trigger_signature, old.steps_json, old.pitfalls_json);
END;

CREATE TRIGGER IF NOT EXISTS l2_recipes_au AFTER UPDATE ON l2_recipes BEGIN
  INSERT INTO l2_recipes_fts(l2_recipes_fts, rowid, slug, trigger_signature, steps_json, pitfalls_json)
  VALUES ('delete', old.rowid, old.slug, old.trigger_signature, old.steps_json, old.pitfalls_json);
  INSERT INTO l2_recipes_fts(rowid, slug, trigger_signature, steps_json, pitfalls_json)
  VALUES (new.rowid, new.slug, new.trigger_signature, new.steps_json, new.pitfalls_json);
END;

CREATE TABLE IF NOT EXISTS pa_staged_drafts (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  trigger_summary TEXT NOT NULL,
  title TEXT NOT NULL,
  preview TEXT NOT NULL,
  action_kind TEXT NOT NULL,
  action_payload_json TEXT NOT NULL DEFAULT '{}',
  autonomy_level TEXT NOT NULL DEFAULT 'assist',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pa_staged_drafts_status_created
  ON pa_staged_drafts(status, created_at DESC);

CREATE TABLE IF NOT EXISTS pa_activity_ledger (
  id TEXT PRIMARY KEY,
  trigger TEXT NOT NULL,
  decision TEXT NOT NULL,
  rationale TEXT NOT NULL,
  autonomy_level TEXT NOT NULL,
  artifacts_json TEXT,
  undo_task_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pa_activity_ledger_created
  ON pa_activity_ledger(created_at DESC);

CREATE TABLE IF NOT EXISTS pa_autonomy_settings (
  capability TEXT PRIMARY KEY,
  level TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crystallized_skills (
  slug TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  input_schema_json TEXT NOT NULL DEFAULT '{}',
  js_code TEXT NOT NULL,
  source_session_ids_json TEXT NOT NULL DEFAULT '[]',
  verified_replay_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  usage_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crystallized_skills_status_updated
  ON crystallized_skills(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS l3_vault_sources (
  id TEXT PRIMARY KEY,
  connector_kind TEXT NOT NULL,
  domain TEXT NOT NULL,
  default_privacy_tier TEXT NOT NULL DEFAULT 'local_only_sensitive',
  cursor_json TEXT,
  last_synced_at TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS l3_vault_items (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES l3_vault_sources(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  title TEXT NOT NULL,
  raw_text TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  source_uri TEXT,
  author TEXT,
  participants_json TEXT NOT NULL DEFAULT '[]',
  tags_json TEXT NOT NULL DEFAULT '[]',
  meta_json TEXT NOT NULL DEFAULT '{}',
  privacy_tier TEXT NOT NULL DEFAULT 'local_only_sensitive',
  occurred_at TEXT NOT NULL,
  ingested_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,
  deleted_at TEXT,
  UNIQUE (source_id, external_id)
);

CREATE INDEX IF NOT EXISTS idx_l3_vault_items_domain_tier_time
  ON l3_vault_items(domain, privacy_tier, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_l3_vault_items_source_time
  ON l3_vault_items(source_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_l3_vault_items_hash
  ON l3_vault_items(content_hash);
CREATE INDEX IF NOT EXISTS idx_l3_vault_items_expires
  ON l3_vault_items(expires_at);
-- Page capture rechecks tombstones before each request, redirect and write.
CREATE INDEX IF NOT EXISTS idx_l3_vault_deleted_uri
  ON l3_vault_items(source_uri) WHERE deleted_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS l3_vault_chunks (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES l3_vault_items(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  domain TEXT NOT NULL,
  privacy_tier TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  token_est INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (item_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_l3_vault_chunks_filter
  ON l3_vault_chunks(domain, privacy_tier, occurred_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS l3_vault_chunks_fts USING fts5(
  content,
  content='l3_vault_chunks',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS l3_vault_chunks_ai AFTER INSERT ON l3_vault_chunks BEGIN
  INSERT INTO l3_vault_chunks_fts(rowid, content)
  VALUES (new.rowid, new.content);
END;

CREATE TRIGGER IF NOT EXISTS l3_vault_chunks_ad AFTER DELETE ON l3_vault_chunks BEGIN
  INSERT INTO l3_vault_chunks_fts(l3_vault_chunks_fts, rowid, content)
  VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER IF NOT EXISTS l3_vault_chunks_au AFTER UPDATE ON l3_vault_chunks BEGIN
  INSERT INTO l3_vault_chunks_fts(l3_vault_chunks_fts, rowid, content)
  VALUES ('delete', old.rowid, old.content);
  INSERT INTO l3_vault_chunks_fts(rowid, content)
  VALUES (new.rowid, new.content);
END;

CREATE TABLE IF NOT EXISTS l3_vault_embeddings (
  chunk_id TEXT PRIMARY KEY REFERENCES l3_vault_chunks(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  quantization TEXT NOT NULL DEFAULT 'int8',
  content_hash TEXT NOT NULL,
  vector BLOB NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS forget_blocklist (
  id TEXT PRIMARY KEY,
  source_uri TEXT,
  external_key TEXT,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_forget_blocklist_uri
  ON forget_blocklist(source_uri) WHERE source_uri IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_forget_blocklist_ext
  ON forget_blocklist(external_key) WHERE external_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS pa_items (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'in_progress',
  workspace_path TEXT,
  context_md TEXT NOT NULL DEFAULT '',
  materials_json TEXT NOT NULL DEFAULT '[]',
  deliveries_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pa_items_status_updated
  ON pa_items(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS pa_runtime_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

function chmodIfPresent(target: string, mode: number): void {
  if (!existsSync(target)) {
    return;
  }
  try {
    chmodSync(target, mode);
  } catch {
    // Best effort: the path may be owned by another user or vanish concurrently.
  }
}

/** Creates `dir` when missing and restricts it to the current user (`0700`). */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodIfPresent(dir, 0o700);
}

/**
 * Open a general-purpose SQLite database with WAL mode and foreign keys enabled.
 * Creates parent directories when `dbPath` is not `":memory:"`, and executes `schemaSql` if provided.
 * Writable database files are restricted to the current user (`0600`).
 */
export function openSqliteDb(
  dbPath: string,
  schemaSql?: string,
  options?: { readonly?: boolean },
): SqliteDatabase {
  const readonly = options?.readonly ?? false;
  if (!readonly && dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }

  const db = new SqliteDatabase(dbPath, { readonly });
  if (!readonly && dbPath !== ":memory:") {
    // New WAL/SHM files inherit the database file's mode; tighten leftovers from older versions.
    for (const suffix of ["", "-wal", "-shm"]) {
      chmodIfPresent(`${dbPath}${suffix}`, 0o600);
    }
  }
  db.pragma("busy_timeout = 5000");
  if (!readonly) {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    if (schemaSql) {
      db.exec(schemaSql);
    }
  } else {
    db.pragma("foreign_keys = ON");
  }
  return db;
}

function migrateMemoryDb(db: SqliteDatabase): void {
  const columns = db.prepare("PRAGMA table_info(routing_records)").all() as Array<{ name: string }>;
  const hasUpdatedAt = columns.some((col) => col.name === "updated_at");
  if (!hasUpdatedAt) {
    db.exec("ALTER TABLE routing_records ADD COLUMN updated_at TEXT");
    db.exec(
      "UPDATE routing_records SET updated_at = COALESCE(completed_at, created_at) WHERE updated_at IS NULL",
    );
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_routing_records_updated_at ON routing_records(updated_at DESC)",
  );

  const recapColumns = db.prepare("PRAGMA table_info(l2_rolling_recaps)").all() as Array<{
    name: string;
  }>;
  const hasSessionKey = recapColumns.some((col) => col.name === "session_key");
  if (!hasSessionKey) {
    db.exec("ALTER TABLE l2_rolling_recaps ADD COLUMN session_key TEXT");
    db.exec("UPDATE l2_rolling_recaps SET session_key = session_id WHERE session_key IS NULL");
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_l2_recaps_session_key ON l2_rolling_recaps(session_key, created_at DESC)",
  );
}

/**
 * Open and initialize the SQLite memory database with WAL mode, foreign keys,
 * and all L1/L2/L3 tables + FTS5 indexes.
 */
export function openMemoryDb(dbPath: string, options?: { readonly?: boolean }): SqliteDatabase {
  const db = openSqliteDb(dbPath, SCHEMA_SQL, options);
  if (!options?.readonly) {
    migrateMemoryDb(db);
  }
  return db;
}

const TRIVIAL_ASCII_TOKEN_REGEX = /^[a-zA-Z0-9]$/;

function tokenizeFtsQuery(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*") {
    return [];
  }

  // Split on whitespace and strip quotes; keep only tokens with at least one letter or digit.
  const rawTokens = trimmed.replace(/"/g, " ").split(/\s+/);
  const safeTokens: string[] = [];

  for (const token of rawTokens) {
    // Extract contiguous letter/number/underscore segments so pure punctuation is dropped
    // and embedded punctuation like "foo:bar" or "a-b" becomes safe quoted phrase(s).
    const cleaned = token.replace(/[^\p{L}\p{N}_]+/gu, " ").trim();
    if (!cleaned) {
      continue;
    }
    for (const part of cleaned.split(/\s+/)) {
      if (part) {
        safeTokens.push(part);
      }
    }
  }

  return safeTokens;
}

/**
 * Sanitize an arbitrary user query into a safe SQLite FTS5 MATCH expression.
 * Wraps each token containing letters or digits in double quotes so colons,
 * hyphens, punctuation, boolean keywords, and CJK text never cause FTS5 syntax errors.
 * Returns "" when no searchable tokens remain (callers should fall back to recent scan).
 */
export function sanitizeFtsQuery(raw: string): string {
  return tokenizeFtsQuery(raw)
    .map((part) => `"${part}"`)
    .join(" ");
}

/**
 * Sanitize an arbitrary user query into a safe SQLite FTS5 OR MATCH expression.
 * Deduplicates tokens preserving order, filters trivial single-ASCII-char tokens
 * when at least one longer token exists, and caps at `maxTerms`.
 */
export function sanitizeFtsOrQuery(raw: string, maxTerms: number = 12): string {
  if (maxTerms <= 0) {
    return "";
  }
  const tokens = tokenizeFtsQuery(raw);
  if (tokens.length === 0) {
    return "";
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const token of tokens) {
    const key = token.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(token);
  }

  const hasLongerToken = unique.some((token) => !TRIVIAL_ASCII_TOKEN_REGEX.test(token));
  const filtered = hasLongerToken
    ? unique.filter((token) => !TRIVIAL_ASCII_TOKEN_REGEX.test(token))
    : unique;

  return filtered
    .slice(0, maxTerms)
    .map((part) => `"${part}"`)
    .join(" OR ");
}

/**
 * Build ordered FTS5 MATCH candidates: exact AND query first, then OR fallback
 * when the query contains more than one unique searchable token.
 */
export function buildFtsQueryCandidates(raw: string, maxTerms: number = 12): string[] {
  const tokens = tokenizeFtsQuery(raw);
  if (tokens.length === 0) {
    return [];
  }

  const andQuery = tokens.map((part) => `"${part}"`).join(" ");
  const uniqueCount = new Set(tokens.map((token) => token.toLowerCase())).size;
  if (uniqueCount <= 1) {
    return [andQuery];
  }

  const orQuery = sanitizeFtsOrQuery(raw, maxTerms);
  if (!orQuery || orQuery === andQuery) {
    return [andQuery];
  }
  return [andQuery, orQuery];
}
