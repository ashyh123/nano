import { randomUUID } from "node:crypto";
import {
  type MemoryProvenance,
  MemoryProvenanceSchema,
  type MemoryWriteBudgetConfig,
  MemoryWriteBudgetConfigSchema,
  type TopicEntry,
  TopicEntrySchema,
  type TopicStatus,
} from "@pa/protocol";
import type Database from "better-sqlite3";
import { buildFtsQueryCandidates } from "./db.js";
import { fuseRrf, L1VectorStore, type VectorSearchHit } from "./l1-vector.js";
import { containsForbiddenPromptMarker } from "./system-prompt-budget.js";

const HALF_LIFE_DAYS = 10;
const MS_PER_DAY = 86_400_000;

export const DEFAULT_HYBRID_MIN_SIMILARITY = 0.62;
export const DEFAULT_HYBRID_SLOT_MIN_SIMILARITY = 0.65;
export const DEFAULT_HYBRID_RELATIVE_DROP = 0.08;
export const DEFAULT_NARRATIVE_DEDUP_THRESHOLD = 0.88;
export const DEFAULT_NARRATIVE_CONFLICT_THRESHOLD = 0.72;

export function filterByRelativeDrop<T extends { similarity: number }>(
  hits: T[],
  minSim: number,
  relativeDrop: number,
): T[] {
  if (hits.length === 0) {
    return [];
  }
  const topSim = Math.max(...hits.map((h) => h.similarity));
  const cutoff = Math.max(minSim, topSim - relativeDrop);
  return hits.filter((h) => h.similarity >= cutoff);
}

export type MemoryWriteBoundCode =
  | "SLOT_KEY_TOO_LARGE"
  | "SLOT_VALUE_TOO_LARGE"
  | "SLOT_COUNT_EXCEEDED"
  | "SLOT_TOTAL_BYTES_EXCEEDED"
  | "NARRATIVE_TOO_LARGE"
  | "NARRATIVE_TOO_MANY_TAGS"
  | "NARRATIVE_TAG_TOO_LARGE"
  | "INVALID_IMPORTANCE"
  | "FORBIDDEN_PROMPT_MARKER"
  | "WRITE_BUDGET_EXCEEDED";

export class MemoryWriteBoundError extends Error {
  readonly code: MemoryWriteBoundCode;
  readonly bytes?: number;
  readonly maxBytes?: number;

  constructor(
    code: MemoryWriteBoundCode,
    message: string,
    details?: { bytes?: number; maxBytes?: number },
  ) {
    super(message);
    this.name = "MemoryWriteBoundError";
    this.code = code;
    this.bytes = details?.bytes;
    this.maxBytes = details?.maxBytes;
  }
}

export function resolveWriteBudgetConfig(
  partial?: Partial<MemoryWriteBudgetConfig>,
): MemoryWriteBudgetConfig {
  return MemoryWriteBudgetConfigSchema.parse(partial ?? {});
}

export class WriteBudgetTracker {
  readonly maxOnlineWritesPerTurn: number;
  private used = 0;

  constructor(maxOnlineWritesPerTurn: number = 6) {
    if (!Number.isInteger(maxOnlineWritesPerTurn) || maxOnlineWritesPerTurn < 0) {
      throw new RangeError("maxOnlineWritesPerTurn must be a non-negative integer");
    }
    this.maxOnlineWritesPerTurn = maxOnlineWritesPerTurn;
  }

  resetTurn(): void {
    this.used = 0;
  }

  consume(n: number = 1): void {
    if (!Number.isInteger(n) || n < 0) {
      throw new RangeError("consume count must be a non-negative integer");
    }
    if (this.used + n > this.maxOnlineWritesPerTurn) {
      throw new MemoryWriteBoundError(
        "WRITE_BUDGET_EXCEEDED",
        `Online memory write budget exceeded (${this.used + n}/${this.maxOnlineWritesPerTurn} writes this turn)`,
        { bytes: this.used + n, maxBytes: this.maxOnlineWritesPerTurn },
      );
    }
    this.used += n;
  }

  count(): number {
    return this.used;
  }

  remaining(): number {
    return Math.max(0, this.maxOnlineWritesPerTurn - this.used);
  }
}

export interface SlotWriteCheckInput {
  key: string;
  value: string;
  existingKeyBytes?: number;
  existingValueBytes?: number;
  currentSlotCount: number;
  currentTotalBytes: number;
}

export class MemoryWriteGuard {
  readonly config: MemoryWriteBudgetConfig;

  constructor(config?: Partial<MemoryWriteBudgetConfig>) {
    this.config = resolveWriteBudgetConfig(config);
  }

  assertSlotWrite(input: SlotWriteCheckInput): void {
    const keyBytes = Buffer.byteLength(input.key, "utf8");
    if (keyBytes > this.config.slotKeyMaxBytes) {
      throw new MemoryWriteBoundError(
        "SLOT_KEY_TOO_LARGE",
        `Slot key exceeds ${this.config.slotKeyMaxBytes} UTF-8 bytes (got ${keyBytes})`,
        { bytes: keyBytes, maxBytes: this.config.slotKeyMaxBytes },
      );
    }

    const valueBytes = Buffer.byteLength(input.value, "utf8");
    if (valueBytes > this.config.slotValueMaxBytes) {
      throw new MemoryWriteBoundError(
        "SLOT_VALUE_TOO_LARGE",
        `Slot "${input.key}" value exceeds ${this.config.slotValueMaxBytes} UTF-8 bytes (got ${valueBytes})`,
        { bytes: valueBytes, maxBytes: this.config.slotValueMaxBytes },
      );
    }

    if (containsForbiddenPromptMarker(input.key)) {
      throw new MemoryWriteBoundError(
        "FORBIDDEN_PROMPT_MARKER",
        `Forbidden prompt marker detected in slot key "${input.key}"`,
      );
    }

    if (containsForbiddenPromptMarker(input.value)) {
      throw new MemoryWriteBoundError(
        "FORBIDDEN_PROMPT_MARKER",
        `Forbidden prompt marker detected in slot "${input.key}" value`,
      );
    }

    const hasExisting =
      input.existingKeyBytes !== undefined && input.existingValueBytes !== undefined;
    if (!hasExisting && input.currentSlotCount + 1 > this.config.maxSlots) {
      throw new MemoryWriteBoundError(
        "SLOT_COUNT_EXCEEDED",
        `State slots cap reached (${this.config.maxSlots} max slots)`,
        { bytes: input.currentSlotCount + 1, maxBytes: this.config.maxSlots },
      );
    }

    const replacedBytes =
      input.existingKeyBytes !== undefined && input.existingValueBytes !== undefined
        ? input.existingKeyBytes + input.existingValueBytes
        : 0;
    const projectedTotalBytes = input.currentTotalBytes - replacedBytes + keyBytes + valueBytes;
    if (projectedTotalBytes > this.config.maxTotalSlotsBytes) {
      throw new MemoryWriteBoundError(
        "SLOT_TOTAL_BYTES_EXCEEDED",
        `Total state slots size exceeds ${this.config.maxTotalSlotsBytes} UTF-8 bytes (projected ${projectedTotalBytes})`,
        { bytes: projectedTotalBytes, maxBytes: this.config.maxTotalSlotsBytes },
      );
    }
  }

  assertNarrativeWrite(content: string, tags: readonly string[]): void {
    const contentBytes = Buffer.byteLength(content, "utf8");
    if (contentBytes > this.config.narrativeMaxBytes) {
      throw new MemoryWriteBoundError(
        "NARRATIVE_TOO_LARGE",
        `Narrative content exceeds ${this.config.narrativeMaxBytes} UTF-8 bytes (got ${contentBytes})`,
        { bytes: contentBytes, maxBytes: this.config.narrativeMaxBytes },
      );
    }

    if (containsForbiddenPromptMarker(content)) {
      throw new MemoryWriteBoundError(
        "FORBIDDEN_PROMPT_MARKER",
        "Forbidden prompt marker detected in narrative content",
      );
    }

    if (tags.length > this.config.maxNarrativeTags) {
      throw new MemoryWriteBoundError(
        "NARRATIVE_TOO_MANY_TAGS",
        `Narrative tag count exceeds ${this.config.maxNarrativeTags} (got ${tags.length})`,
        { bytes: tags.length, maxBytes: this.config.maxNarrativeTags },
      );
    }

    for (const tag of tags) {
      const tagBytes = Buffer.byteLength(tag, "utf8");
      if (tagBytes > this.config.narrativeTagMaxBytes) {
        throw new MemoryWriteBoundError(
          "NARRATIVE_TAG_TOO_LARGE",
          `Narrative tag exceeds ${this.config.narrativeTagMaxBytes} UTF-8 bytes (got ${tagBytes})`,
          { bytes: tagBytes, maxBytes: this.config.narrativeTagMaxBytes },
        );
      }
      if (containsForbiddenPromptMarker(tag)) {
        throw new MemoryWriteBoundError(
          "FORBIDDEN_PROMPT_MARKER",
          "Forbidden prompt marker detected in narrative tag",
        );
      }
    }
  }
}

export interface StateSlot {
  key: string;
  value: string;
  source: string | null;
  updatedAt: string;
  version: number;
}

interface StateSlotRow {
  key: string;
  value: string;
  source: string | null;
  updated_at: string;
  version: number;
}

function mapSlotRow(row: StateSlotRow): StateSlot {
  return {
    key: row.key,
    value: row.value,
    source: row.source,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, "\\$&");
}

export class StateSlots {
  readonly guard: MemoryWriteGuard;

  constructor(
    private readonly db: Database.Database,
    writeBudget?: Partial<MemoryWriteBudgetConfig>,
    private readonly vectorStore?: L1VectorStore,
  ) {
    this.guard = new MemoryWriteGuard(writeBudget);
  }

  getSlot(key: string): StateSlot | null {
    const row = this.db
      .prepare("SELECT key, value, source, updated_at, version FROM l1_state_slots WHERE key = ?")
      .get(key) as StateSlotRow | undefined;
    return row ? mapSlotRow(row) : null;
  }

  setSlot(key: string, value: string, source?: string): StateSlot {
    const updatedAt = new Date().toISOString();
    const run = this.db.transaction(() => {
      const existingRow = this.db
        .prepare("SELECT key, value, source, updated_at, version FROM l1_state_slots WHERE key = ?")
        .get(key) as StateSlotRow | undefined;

      const allSizeRows = this.db.prepare("SELECT key, value FROM l1_state_slots").all() as Array<{
        key: string;
        value: string;
      }>;

      let currentTotalBytes = 0;
      for (const r of allSizeRows) {
        currentTotalBytes += Buffer.byteLength(r.key, "utf8") + Buffer.byteLength(r.value, "utf8");
      }

      this.guard.assertSlotWrite({
        key,
        value,
        existingKeyBytes: existingRow ? Buffer.byteLength(existingRow.key, "utf8") : undefined,
        existingValueBytes: existingRow ? Buffer.byteLength(existingRow.value, "utf8") : undefined,
        currentSlotCount: allSizeRows.length,
        currentTotalBytes,
      });

      const row = this.db
        .prepare(
          `INSERT INTO l1_state_slots (key, value, source, updated_at, version)
           VALUES (?, ?, ?, ?, 1)
           ON CONFLICT(key) DO UPDATE SET
             value = excluded.value,
             source = excluded.source,
             updated_at = excluded.updated_at,
             version = l1_state_slots.version + 1
           RETURNING key, value, source, updated_at, version`,
        )
        .get(key, value, source ?? null, updatedAt) as StateSlotRow;
      return mapSlotRow(row);
    });

    return run();
  }

  listSlots(prefix?: string): StateSlot[] {
    if (prefix !== undefined && prefix !== "") {
      const pattern = `${escapeLikePrefix(prefix)}%`;
      const rows = this.db
        .prepare(
          "SELECT key, value, source, updated_at, version FROM l1_state_slots WHERE key LIKE ? ESCAPE '\\' ORDER BY key ASC",
        )
        .all(pattern) as StateSlotRow[];
      return rows.map(mapSlotRow);
    }

    const rows = this.db
      .prepare(
        "SELECT key, value, source, updated_at, version FROM l1_state_slots ORDER BY key ASC",
      )
      .all() as StateSlotRow[];
    return rows.map(mapSlotRow);
  }

  deleteSlot(key: string): boolean {
    const result = this.db.prepare("DELETE FROM l1_state_slots WHERE key = ?").run(key);
    if (result.changes > 0) {
      this.vectorStore?.delete("slot", key);
      return true;
    }
    return false;
  }

  replaceAllSlots(slots: StateSlot[]): void {
    const run = this.db.transaction(() => {
      this.db.prepare("DELETE FROM l1_state_slots").run();
      this.vectorStore?.clearByType("slot");
      const insert = this.db.prepare(
        `INSERT INTO l1_state_slots (key, value, source, updated_at, version)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const slot of slots) {
        insert.run(slot.key, slot.value, slot.source, slot.updatedAt, slot.version);
      }
    });
    run();
  }
}

export interface NarrativeEntry {
  id: string;
  content: string;
  tags: string[];
  importance: number;
  createdAt: string;
}

export interface NarrativeRecallResult extends NarrativeEntry {
  score: number;
}

interface NarrativeRow {
  id: string;
  content: string;
  tags: string;
  importance: number;
  created_at: string;
  rank?: number;
}

function parseTags(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function computeHalfLifeDecay(createdAtIso: string, now: Date = new Date()): number {
  const createdMs = Date.parse(createdAtIso);
  if (Number.isNaN(createdMs)) {
    return 1;
  }
  const ageDays = Math.max(0, (now.getTime() - createdMs) / MS_PER_DAY);
  return 0.5 ** (ageDays / HALF_LIFE_DAYS);
}

export class NarrativeStream {
  readonly guard: MemoryWriteGuard;

  constructor(
    private readonly db: Database.Database,
    writeBudget?: Partial<MemoryWriteBudgetConfig>,
    private readonly vectorStore?: L1VectorStore,
  ) {
    this.guard = new MemoryWriteGuard(writeBudget);
  }

  append(
    content: string,
    tags: string[] = [],
    importance: number = 1.0,
    createdAt: string = new Date().toISOString(),
  ): NarrativeEntry {
    if (!Number.isFinite(importance) || importance < 0) {
      throw new MemoryWriteBoundError(
        "INVALID_IMPORTANCE",
        `Narrative importance must be a finite non-negative number (got ${importance})`,
      );
    }
    this.guard.assertNarrativeWrite(content, tags);

    const id = randomUUID();
    const tagsJson = JSON.stringify(tags);
    const maxNarratives = this.guard.config.maxNarratives;

    const run = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO l1_narrative_stream (id, content, tags, importance, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, content, tagsJson, importance, createdAt);

      const countRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM l1_narrative_stream").get() as {
        cnt: number;
      };

      const excess = countRow.cnt - maxNarratives;
      if (excess > 0) {
        const toEvict = this.db
          .prepare(
            `SELECT id FROM l1_narrative_stream
             WHERE id != ?
             ORDER BY importance ASC, created_at ASC, rowid ASC
             LIMIT ?`,
          )
          .all(id, excess) as Array<{ id: string }>;
        if (toEvict.length > 0) {
          const evictedIds = toEvict.map((row) => row.id);
          const placeholders = evictedIds.map(() => "?").join(", ");
          this.db
            .prepare(`DELETE FROM l1_narrative_stream WHERE id IN (${placeholders})`)
            .run(...evictedIds);
          this.vectorStore?.deleteMany("narrative", evictedIds);
        }
      }
    });

    run();

    return {
      id,
      content,
      tags: [...tags],
      importance,
      createdAt,
    };
  }

  updateById(
    id: string,
    content: string,
    tags: string[],
    importance: number,
    createdAt: string = new Date().toISOString(),
  ): NarrativeEntry | null {
    if (!Number.isFinite(importance) || importance < 0) {
      throw new MemoryWriteBoundError(
        "INVALID_IMPORTANCE",
        `Narrative importance must be a finite non-negative number (got ${importance})`,
      );
    }
    this.guard.assertNarrativeWrite(content, tags);

    const tagsJson = JSON.stringify(tags);
    const result = this.db
      .prepare(
        `UPDATE l1_narrative_stream
         SET content = ?, tags = ?, importance = ?, created_at = ?
         WHERE id = ?`,
      )
      .run(content, tagsJson, importance, createdAt, id);
    if (result.changes === 0) {
      return null;
    }

    return {
      id,
      content,
      tags: [...tags],
      importance,
      createdAt,
    };
  }

  recall(query: string, limit: number = 10, now: Date = new Date()): NarrativeRecallResult[] {
    const safeLimit = Math.max(1, limit);
    const candidateLimit = Math.max(safeLimit * 3, 50);
    const ftsCandidates = buildFtsQueryCandidates(query);

    const scoreRow = (row: NarrativeRow): NarrativeRecallResult => {
      const decay = computeHalfLifeDecay(row.created_at, now);
      const textRelevance = row.rank !== undefined ? 1 + Math.max(0, -row.rank) : 1;
      const score = textRelevance * row.importance * decay;
      return {
        id: row.id,
        content: row.content,
        tags: parseTags(row.tags),
        importance: row.importance,
        createdAt: row.created_at,
        score,
      };
    };

    if (ftsCandidates.length > 0) {
      const stmt = this.db.prepare(
        `SELECT n.id, n.content, n.tags, n.importance, n.created_at, bm25(l1_narrative_fts) AS rank
         FROM l1_narrative_fts
         JOIN l1_narrative_stream n ON n.rowid = l1_narrative_fts.rowid
         WHERE l1_narrative_fts MATCH ?
         ORDER BY rank ASC
         LIMIT ?`,
      );
      const results: NarrativeRecallResult[] = [];
      const seenIds = new Set<string>();

      for (const candidate of ftsCandidates) {
        const rows = stmt.all(candidate, candidateLimit) as NarrativeRow[];
        const tierScored: NarrativeRecallResult[] = [];
        for (const row of rows) {
          if (seenIds.has(row.id)) {
            continue;
          }
          seenIds.add(row.id);
          tierScored.push(scoreRow(row));
        }
        tierScored.sort((a, b) => b.score - a.score);
        results.push(...tierScored);
        if (results.length >= safeLimit) {
          break;
        }
      }

      return results.slice(0, safeLimit);
    }

    const rows = this.db
      .prepare(
        `SELECT id, content, tags, importance, created_at
         FROM l1_narrative_stream
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(candidateLimit) as NarrativeRow[];

    const scored = rows.map(scoreRow);
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, safeLimit);
  }

  listRecent(limit: number = 50): NarrativeEntry[] {
    const safeLimit = Math.max(1, limit);
    const rows = this.db
      .prepare(
        `SELECT id, content, tags, importance, created_at
         FROM l1_narrative_stream
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(safeLimit) as NarrativeRow[];
    return rows.map((row) => ({
      id: row.id,
      content: row.content,
      tags: parseTags(row.tags),
      importance: row.importance,
      createdAt: row.created_at,
    }));
  }

  listSince(afterIso?: string, limit: number = 100): NarrativeEntry[] {
    const safeLimit = Math.max(1, limit);
    const rows = afterIso
      ? (this.db
          .prepare(
            `SELECT id, content, tags, importance, created_at
             FROM l1_narrative_stream
             WHERE created_at > ?
             ORDER BY created_at ASC, rowid ASC
             LIMIT ?`,
          )
          .all(afterIso, safeLimit) as NarrativeRow[])
      : (this.db
          .prepare(
            `SELECT id, content, tags, importance, created_at
             FROM l1_narrative_stream
             ORDER BY created_at ASC, rowid ASC
             LIMIT ?`,
          )
          .all(safeLimit) as NarrativeRow[]);
    return rows.map((row) => ({
      id: row.id,
      content: row.content,
      tags: parseTags(row.tags),
      importance: row.importance,
      createdAt: row.created_at,
    }));
  }

  getByIds(ids: string[]): NarrativeEntry[] {
    if (ids.length === 0) {
      return [];
    }
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, content, tags, importance, created_at
         FROM l1_narrative_stream
         WHERE id IN (${placeholders})`,
      )
      .all(...ids) as NarrativeRow[];
    return rows.map((row) => ({
      id: row.id,
      content: row.content,
      tags: parseTags(row.tags),
      importance: row.importance,
      createdAt: row.created_at,
    }));
  }

  deleteByIds(ids: string[]): number {
    if (ids.length === 0) {
      return 0;
    }
    const placeholders = ids.map(() => "?").join(", ");
    const result = this.db
      .prepare(`DELETE FROM l1_narrative_stream WHERE id IN (${placeholders})`)
      .run(...ids);
    if (result.changes > 0) {
      this.vectorStore?.deleteMany("narrative", ids);
    }
    return result.changes;
  }

  replaceAllNarratives(entries: NarrativeEntry[]): void {
    const run = this.db.transaction(() => {
      this.db.prepare("DELETE FROM l1_narrative_stream").run();
      this.vectorStore?.clearByType("narrative");
      const insert = this.db.prepare(
        `INSERT INTO l1_narrative_stream (id, content, tags, importance, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const entry of entries) {
        insert.run(
          entry.id,
          entry.content,
          JSON.stringify(entry.tags),
          entry.importance,
          entry.createdAt,
        );
      }
    });
    run();
  }
}

export interface UpsertTopicInput {
  slug: string;
  title: string;
  summary: string;
  synonyms?: string[];
  ledgerRefs?: string[];
  weight?: number;
  status?: TopicStatus;
  now?: string;
}

interface TopicRow {
  id: string;
  slug: string;
  title: string;
  summary: string;
  synonyms_json: string;
  ledger_refs_json: string;
  weight: number;
  status: string;
  updated_at: string;
  created_at: string;
}

function mapTopicRow(row: TopicRow): TopicEntry {
  return TopicEntrySchema.parse({
    id: row.id,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    synonyms: parseTags(row.synonyms_json),
    ledgerRefs: parseTags(row.ledger_refs_json),
    weight: row.weight,
    status: row.status,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
  });
}

export class TopicIndex {
  constructor(
    private readonly db: Database.Database,
    private readonly vectorStore?: L1VectorStore,
  ) {}

  upsertTopic(input: UpsertTopicInput): TopicEntry {
    const fieldsToCheck: ReadonlyArray<[string, string]> = [
      ["slug", input.slug],
      ["title", input.title],
      ["summary", input.summary],
      ...(input.synonyms ?? []).map((s): [string, string] => ["synonym", s]),
    ];
    for (const [field, value] of fieldsToCheck) {
      if (containsForbiddenPromptMarker(value)) {
        throw new MemoryWriteBoundError(
          "FORBIDDEN_PROMPT_MARKER",
          `Forbidden prompt marker detected in topic "${input.slug}" ${field}`,
        );
      }
    }

    const existing = this.getBySlug(input.slug);
    const nowIso = input.now ?? new Date().toISOString();
    const entry = TopicEntrySchema.parse({
      id: existing?.id ?? randomUUID(),
      slug: input.slug,
      title: input.title,
      summary: input.summary,
      synonyms: input.synonyms ?? [],
      ledgerRefs: input.ledgerRefs ?? [],
      weight: input.weight ?? 1.0,
      status: input.status ?? "active",
      updatedAt: nowIso,
      createdAt: existing?.createdAt ?? nowIso,
    });

    this.db
      .prepare(
        `INSERT INTO l1_topic_index (
           id, slug, title, summary, synonyms_json, ledger_refs_json,
           weight, status, updated_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           title = excluded.title,
           summary = excluded.summary,
           synonyms_json = excluded.synonyms_json,
           ledger_refs_json = excluded.ledger_refs_json,
           weight = excluded.weight,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        entry.id,
        entry.slug,
        entry.title,
        entry.summary,
        JSON.stringify(entry.synonyms),
        JSON.stringify(entry.ledgerRefs),
        entry.weight,
        entry.status,
        entry.updatedAt,
        entry.createdAt,
      );

    return entry;
  }

  archiveTopic(slug: string): boolean {
    const existing = this.db.prepare("SELECT id FROM l1_topic_index WHERE slug = ?").get(slug) as
      | { id: string }
      | undefined;
    const updatedAt = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE l1_topic_index
         SET status = 'archived', updated_at = ?
         WHERE slug = ? AND status != 'archived'`,
      )
      .run(updatedAt, slug);
    if (result.changes > 0) {
      if (existing) {
        this.vectorStore?.delete("topic", existing.id);
      }
      return true;
    }
    return false;
  }

  getActiveByIds(ids: string[]): TopicEntry[] {
    if (ids.length === 0) {
      return [];
    }
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, slug, title, summary, synonyms_json, ledger_refs_json,
                weight, status, updated_at, created_at
         FROM l1_topic_index
         WHERE status = 'active' AND id IN (${placeholders})`,
      )
      .all(...ids) as TopicRow[];
    return rows.map(mapTopicRow);
  }

  getBySlug(slug: string): TopicEntry | null {
    const row = this.db
      .prepare(
        `SELECT id, slug, title, summary, synonyms_json, ledger_refs_json,
                weight, status, updated_at, created_at
         FROM l1_topic_index
         WHERE slug = ?`,
      )
      .get(slug) as TopicRow | undefined;
    return row ? mapTopicRow(row) : null;
  }

  listActive(limit: number = 100): TopicEntry[] {
    const safeLimit = Math.max(1, limit);
    const rows = this.db
      .prepare(
        `SELECT id, slug, title, summary, synonyms_json, ledger_refs_json,
                weight, status, updated_at, created_at
         FROM l1_topic_index
         WHERE status = 'active'
         ORDER BY weight DESC, updated_at DESC, slug ASC
         LIMIT ?`,
      )
      .all(safeLimit) as TopicRow[];
    return rows.map(mapTopicRow);
  }

  listAll(limit: number = 200): TopicEntry[] {
    const safeLimit = Math.max(1, limit);
    const rows = this.db
      .prepare(
        `SELECT id, slug, title, summary, synonyms_json, ledger_refs_json,
                weight, status, updated_at, created_at
         FROM l1_topic_index
         ORDER BY status ASC, weight DESC, updated_at DESC, slug ASC
         LIMIT ?`,
      )
      .all(safeLimit) as TopicRow[];
    return rows.map(mapTopicRow);
  }

  search(query: string, limit: number = 10): TopicEntry[] {
    const safeLimit = Math.max(1, limit);
    const ftsCandidates = buildFtsQueryCandidates(query);
    if (ftsCandidates.length === 0) {
      return this.listActive(safeLimit);
    }

    const stmt = this.db.prepare(
      `SELECT t.id, t.slug, t.title, t.summary, t.synonyms_json, t.ledger_refs_json,
              t.weight, t.status, t.updated_at, t.created_at
       FROM l1_topic_fts
       JOIN l1_topic_index t ON t.rowid = l1_topic_fts.rowid
       WHERE l1_topic_fts MATCH ? AND t.status = 'active'
       ORDER BY bm25(l1_topic_fts) ASC, t.weight DESC, t.updated_at DESC
       LIMIT ?`,
    );

    const results: TopicEntry[] = [];
    const seenIds = new Set<string>();
    for (const candidate of ftsCandidates) {
      const rows = stmt.all(candidate, safeLimit) as TopicRow[];
      for (const row of rows) {
        if (seenIds.has(row.id)) {
          continue;
        }
        seenIds.add(row.id);
        results.push(mapTopicRow(row));
        if (results.length >= safeLimit) {
          return results;
        }
      }
    }
    return results;
  }

  replaceAllTopics(topics: TopicEntry[]): void {
    const run = this.db.transaction(() => {
      this.db.prepare("DELETE FROM l1_topic_index").run();
      this.vectorStore?.clearByType("topic");
      const insert = this.db.prepare(
        `INSERT INTO l1_topic_index (
           id, slug, title, summary, synonyms_json, ledger_refs_json,
           weight, status, updated_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const topic of topics) {
        const validated = TopicEntrySchema.parse(topic);
        insert.run(
          validated.id,
          validated.slug,
          validated.title,
          validated.summary,
          JSON.stringify(validated.synonyms),
          JSON.stringify(validated.ledgerRefs),
          validated.weight,
          validated.status,
          validated.updatedAt,
          validated.createdAt,
        );
      }
    });
    run();
  }
}

export interface NarrativeConflictCandidate {
  id: string;
  content: string;
  tags: string[];
  similarity: number;
}

export interface SmartNarrativeWriteResult {
  action: "created" | "merged_duplicate";
  entry: NarrativeEntry;
  mergedFromId?: string;
  similarity?: number;
  potentialConflicts: NarrativeConflictCandidate[];
}

export interface UnifiedRecallOptions {
  limit?: number;
  slotPrefix?: string;
  now?: Date;
  minSimilarity?: number;
  slotMinSimilarity?: number;
  relativeDrop?: number;
}

export interface UnifiedRecallResult {
  slots: StateSlot[];
  narratives: NarrativeRecallResult[];
  topics: TopicEntry[];
  provenance: MemoryProvenance[];
  retrievalMode?: "hybrid" | "fts_only";
}

function buildProvenance(
  slots: StateSlot[],
  topics: TopicEntry[],
  narratives: NarrativeRecallResult[],
): MemoryProvenance[] {
  return [
    ...slots.map((slot) =>
      MemoryProvenanceSchema.parse({
        layer: "L1_SLOT",
        refId: slot.key,
        label: `${slot.key}=${slot.value}`,
        timestamp: slot.updatedAt,
      }),
    ),
    ...topics.map((topic) =>
      MemoryProvenanceSchema.parse({
        layer: "L1_TOPIC",
        refId: topic.slug,
        label: `${topic.title}: ${topic.summary}`.slice(0, 80),
        score: topic.weight,
        timestamp: topic.updatedAt,
      }),
    ),
    ...narratives.map((n) =>
      MemoryProvenanceSchema.parse({
        layer: "L1_NARRATIVE",
        refId: n.id,
        label: n.content.slice(0, 80),
        score: n.score,
        timestamp: n.createdAt,
      }),
    ),
  ];
}

export class L1RightBrain {
  readonly slots: StateSlots;
  readonly narratives: NarrativeStream;
  readonly topics: TopicIndex;
  readonly writeBudget: MemoryWriteBudgetConfig;
  readonly vectors: L1VectorStore;

  constructor(
    readonly db: Database.Database,
    writeBudget?: Partial<MemoryWriteBudgetConfig>,
    vectorStore?: L1VectorStore,
  ) {
    this.writeBudget = resolveWriteBudgetConfig(writeBudget);
    this.vectors = vectorStore ?? new L1VectorStore(db, null);
    this.slots = new StateSlots(db, this.writeBudget, this.vectors);
    this.narratives = new NarrativeStream(db, this.writeBudget, this.vectors);
    this.topics = new TopicIndex(db, this.vectors);
  }

  recall(query: string, opts?: UnifiedRecallOptions): UnifiedRecallResult {
    const limit = opts?.limit ?? 10;
    const allSlots = this.slots.listSlots(opts?.slotPrefix);

    let matchedSlots: StateSlot[];
    const trimmedQuery = query.trim();
    if (opts?.slotPrefix !== undefined || !trimmedQuery || trimmedQuery === "*") {
      matchedSlots = allSlots;
    } else {
      const terms = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
      matchedSlots = allSlots.filter((slot) => {
        const hay = `${slot.key} ${slot.value}`.toLowerCase();
        return terms.some((t) => hay.includes(t));
      });
    }

    const narratives = this.narratives.recall(query, limit, opts?.now);
    const topics = this.topics.search(query, limit);
    const provenance = buildProvenance(matchedSlots, topics, narratives);

    return {
      slots: matchedSlots,
      narratives,
      topics,
      provenance,
    };
  }

  async recallHybrid(query: string, opts?: UnifiedRecallOptions): Promise<UnifiedRecallResult> {
    const ftsResult = this.recall(query, opts);
    const trimmedQuery = query.trim();
    if (!this.vectors.hasProvider || !trimmedQuery || trimmedQuery === "*") {
      return {
        ...ftsResult,
        retrievalMode: "fts_only",
      };
    }

    const limit = Math.max(1, opts?.limit ?? 10);
    const minSimilarity = opts?.minSimilarity ?? DEFAULT_HYBRID_MIN_SIMILARITY;
    const slotMinSimilarity = opts?.slotMinSimilarity ?? DEFAULT_HYBRID_SLOT_MIN_SIMILARITY;
    const relativeDrop = opts?.relativeDrop ?? DEFAULT_HYBRID_RELATIVE_DROP;

    let vecHits: VectorSearchHit[];
    try {
      vecHits = await this.vectors.search(trimmedQuery, {
        entityTypes: ["narrative", "topic", "slot"],
        limit: Math.max(limit * 3, 20),
        minSimilarity: Math.min(minSimilarity, slotMinSimilarity),
      });
    } catch {
      return {
        ...ftsResult,
        retrievalMode: "fts_only",
      };
    }

    const narrativeVecHits = filterByRelativeDrop(
      vecHits
        .filter((h) => h.entityType === "narrative")
        .map((h) => ({ id: h.entityId, similarity: h.similarity })),
      minSimilarity,
      relativeDrop,
    );
    const topicVecHits = filterByRelativeDrop(
      vecHits
        .filter((h) => h.entityType === "topic")
        .map((h) => ({ id: h.entityId, similarity: h.similarity })),
      minSimilarity,
      relativeDrop,
    );
    const slotVecHits = filterByRelativeDrop(
      vecHits
        .filter((h) => h.entityType === "slot")
        .map((h) => ({ id: h.entityId, similarity: h.similarity })),
      slotMinSimilarity,
      relativeDrop,
    );

    // Merge slots respecting slotPrefix
    const slotByKey = new Map<string, StateSlot>();
    for (const s of ftsResult.slots) {
      slotByKey.set(s.key, s);
    }
    for (const hit of slotVecHits) {
      if (slotByKey.has(hit.id)) {
        continue;
      }
      if (opts?.slotPrefix !== undefined && !hit.id.startsWith(opts.slotPrefix)) {
        continue;
      }
      const slot = this.slots.getSlot(hit.id);
      if (slot) {
        slotByKey.set(slot.key, slot);
      }
    }
    const slotRrf = fuseRrf(
      ftsResult.slots.map((s) => ({ id: s.key })),
      slotVecHits.filter((h) => slotByKey.has(h.id)),
    );
    const mergedSlots = Array.from(slotByKey.values()).sort(
      (a, b) => (slotRrf.get(b.key) ?? 0) - (slotRrf.get(a.key) ?? 0),
    );

    // Merge active topics
    const topicById = new Map<string, TopicEntry>();
    for (const t of ftsResult.topics) {
      topicById.set(t.id, t);
    }
    const missingTopicIds = topicVecHits.map((h) => h.id).filter((id) => !topicById.has(id));
    for (const t of this.topics.getActiveByIds(missingTopicIds)) {
      topicById.set(t.id, t);
    }
    const topicRrf = fuseRrf(
      ftsResult.topics,
      topicVecHits.filter((h) => topicById.has(h.id)),
    );
    const mergedTopics = Array.from(topicById.values())
      .sort((a, b) => (topicRrf.get(b.id) ?? 0) - (topicRrf.get(a.id) ?? 0))
      .slice(0, limit);

    // Merge narratives with mild half-life decay
    const narrativeById = new Map<string, NarrativeEntry>();
    for (const n of ftsResult.narratives) {
      narrativeById.set(n.id, n);
    }
    const missingNarrativeIds = narrativeVecHits
      .map((h) => h.id)
      .filter((id) => !narrativeById.has(id));
    for (const n of this.narratives.getByIds(missingNarrativeIds)) {
      narrativeById.set(n.id, n);
    }
    const narrativeRrf = fuseRrf(
      ftsResult.narratives,
      narrativeVecHits.filter((h) => narrativeById.has(h.id)),
    );
    const mergedNarratives: NarrativeRecallResult[] = Array.from(narrativeById.values())
      .map((n) => {
        const rrfScore = narrativeRrf.get(n.id) ?? 0;
        const decay = computeHalfLifeDecay(n.createdAt, opts?.now);
        const score = rrfScore * (0.5 + 0.5 * decay);
        return {
          ...n,
          score,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const provenance = buildProvenance(mergedSlots, mergedTopics, mergedNarratives);
    return {
      slots: mergedSlots,
      narratives: mergedNarratives,
      topics: mergedTopics,
      provenance,
      retrievalMode: "hybrid",
    };
  }

  async appendNarrativeSmart(
    content: string,
    tags: string[] = [],
    importance: number = 1.0,
    options?: { dedupThreshold?: number; conflictThreshold?: number },
  ): Promise<SmartNarrativeWriteResult> {
    if (!Number.isFinite(importance) || importance < 0) {
      throw new MemoryWriteBoundError(
        "INVALID_IMPORTANCE",
        `Narrative importance must be a finite non-negative number (got ${importance})`,
      );
    }
    this.narratives.guard.assertNarrativeWrite(content, tags);

    const dedupThreshold = options?.dedupThreshold ?? DEFAULT_NARRATIVE_DEDUP_THRESHOLD;
    const conflictThreshold = options?.conflictThreshold ?? DEFAULT_NARRATIVE_CONFLICT_THRESHOLD;

    let vecHits: VectorSearchHit[] = [];
    if (this.vectors.hasProvider) {
      try {
        vecHits = await this.vectors.search(content, {
          entityTypes: ["narrative"],
          limit: 3,
          minSimilarity: conflictThreshold,
        });
      } catch {
        vecHits = [];
      }
    }

    const topHit = vecHits[0];
    if (topHit && topHit.similarity >= dedupThreshold) {
      const existing = this.narratives.getByIds([topHit.entityId])[0];
      if (existing) {
        const mergedTags = Array.from(new Set([...existing.tags, ...tags])).slice(
          0,
          this.writeBudget.maxNarrativeTags,
        );
        const mergedImportance = Math.max(existing.importance, importance);
        const updated = this.narratives.updateById(
          existing.id,
          content,
          mergedTags,
          mergedImportance,
        );
        if (updated) {
          await this.indexNarrative(updated).catch(() => {});
          return {
            action: "merged_duplicate",
            entry: updated,
            mergedFromId: existing.id,
            similarity: topHit.similarity,
            potentialConflicts: [],
          };
        }
      }
    }

    const conflictHits = vecHits.filter(
      (h) => h.similarity >= conflictThreshold && h.similarity < dedupThreshold,
    );
    const conflictEntries = this.narratives.getByIds(conflictHits.map((h) => h.entityId));
    const entryById = new Map(conflictEntries.map((e) => [e.id, e]));
    const potentialConflicts: NarrativeConflictCandidate[] = [];
    for (const hit of conflictHits) {
      const existing = entryById.get(hit.entityId);
      if (!existing) {
        continue;
      }
      potentialConflicts.push({
        id: existing.id,
        content: existing.content,
        tags: existing.tags,
        similarity: hit.similarity,
      });
    }

    const entry = this.narratives.append(content, tags, importance);
    void this.indexNarrative(entry).catch(() => {});
    return {
      action: "created",
      entry,
      potentialConflicts,
    };
  }

  indexSlot(slot: StateSlot): Promise<boolean> {
    return this.vectors.upsert("slot", slot.key, `${slot.key}: ${slot.value}`);
  }

  indexNarrative(entry: NarrativeEntry): Promise<boolean> {
    const tagSuffix = entry.tags.length > 0 ? ` [${entry.tags.join(", ")}]` : "";
    return this.vectors.upsert("narrative", entry.id, `${entry.content}${tagSuffix}`);
  }

  indexTopic(entry: TopicEntry): Promise<boolean> {
    if (entry.status !== "active") {
      this.vectors.delete("topic", entry.id);
      return Promise.resolve(false);
    }
    const synSuffix = entry.synonyms.length > 0 ? ` (${entry.synonyms.join(", ")})` : "";
    return this.vectors.upsert("topic", entry.id, `${entry.title}: ${entry.summary}${synSuffix}`);
  }

  async backfillEmbeddings(
    limit: number = 200,
  ): Promise<{ slots: number; topics: number; narratives: number }> {
    const result = { slots: 0, topics: 0, narratives: 0 };
    if (!this.vectors.hasProvider || limit <= 0) {
      return result;
    }

    const candidates: Array<{
      entityType: "slot" | "topic" | "narrative";
      entityId: string;
      text: string;
    }> = [];

    for (const slot of this.slots.listSlots()) {
      candidates.push({
        entityType: "slot",
        entityId: slot.key,
        text: `${slot.key}: ${slot.value}`,
      });
    }

    for (const topic of this.topics.listActive(Math.max(limit, 100))) {
      const synSuffix = topic.synonyms.length > 0 ? ` (${topic.synonyms.join(", ")})` : "";
      candidates.push({
        entityType: "topic",
        entityId: topic.id,
        text: `${topic.title}: ${topic.summary}${synSuffix}`,
      });
    }

    for (const entry of this.narratives.listRecent(Math.max(limit, 200))) {
      const tagSuffix = entry.tags.length > 0 ? ` [${entry.tags.join(", ")}]` : "";
      candidates.push({
        entityType: "narrative",
        entityId: entry.id,
        text: `${entry.content}${tagSuffix}`,
      });
    }

    const updated = await this.vectors.upsertMany(candidates, { limit });
    for (const item of updated) {
      if (item.entityType === "slot") {
        result.slots += 1;
      } else if (item.entityType === "topic") {
        result.topics += 1;
      } else {
        result.narratives += 1;
      }
    }

    return result;
  }
}
