import { randomUUID } from "node:crypto";
import {
  type MemoryProvenance,
  MemoryProvenanceSchema,
  type TopicEntry,
  TopicEntrySchema,
  type TopicStatus,
} from "@pa/protocol";
import type Database from "better-sqlite3";
import { sanitizeFtsQuery } from "./db.js";

const HALF_LIFE_DAYS = 10;
const MS_PER_DAY = 86_400_000;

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
  constructor(private readonly db: Database.Database) {}

  getSlot(key: string): StateSlot | null {
    const row = this.db
      .prepare("SELECT key, value, source, updated_at, version FROM l1_state_slots WHERE key = ?")
      .get(key) as StateSlotRow | undefined;
    return row ? mapSlotRow(row) : null;
  }

  setSlot(key: string, value: string, source?: string): StateSlot {
    const updatedAt = new Date().toISOString();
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
    return result.changes > 0;
  }

  replaceAllSlots(slots: StateSlot[]): void {
    const run = this.db.transaction(() => {
      this.db.prepare("DELETE FROM l1_state_slots").run();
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
  constructor(private readonly db: Database.Database) {}

  append(
    content: string,
    tags: string[] = [],
    importance: number = 1.0,
    createdAt: string = new Date().toISOString(),
  ): NarrativeEntry {
    const id = randomUUID();
    const tagsJson = JSON.stringify(tags);
    this.db
      .prepare(
        `INSERT INTO l1_narrative_stream (id, content, tags, importance, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, content, tagsJson, importance, createdAt);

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
    const ftsQuery = sanitizeFtsQuery(query);

    let rows: NarrativeRow[];
    if (ftsQuery) {
      rows = this.db
        .prepare(
          `SELECT n.id, n.content, n.tags, n.importance, n.created_at, bm25(l1_narrative_fts) AS rank
           FROM l1_narrative_fts
           JOIN l1_narrative_stream n ON n.rowid = l1_narrative_fts.rowid
           WHERE l1_narrative_fts MATCH ?
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(ftsQuery, candidateLimit) as NarrativeRow[];
    } else {
      rows = this.db
        .prepare(
          `SELECT id, content, tags, importance, created_at
           FROM l1_narrative_stream
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(candidateLimit) as NarrativeRow[];
    }

    const scored: NarrativeRecallResult[] = rows.map((row) => {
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
    });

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

  deleteByIds(ids: string[]): number {
    if (ids.length === 0) {
      return 0;
    }
    const placeholders = ids.map(() => "?").join(", ");
    const result = this.db
      .prepare(`DELETE FROM l1_narrative_stream WHERE id IN (${placeholders})`)
      .run(...ids);
    return result.changes;
  }

  replaceAllNarratives(entries: NarrativeEntry[]): void {
    const run = this.db.transaction(() => {
      this.db.prepare("DELETE FROM l1_narrative_stream").run();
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
  constructor(private readonly db: Database.Database) {}

  upsertTopic(input: UpsertTopicInput): TopicEntry {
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
    const updatedAt = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE l1_topic_index
         SET status = 'archived', updated_at = ?
         WHERE slug = ? AND status != 'archived'`,
      )
      .run(updatedAt, slug);
    return result.changes > 0;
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
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) {
      return this.listActive(safeLimit);
    }

    const rows = this.db
      .prepare(
        `SELECT t.id, t.slug, t.title, t.summary, t.synonyms_json, t.ledger_refs_json,
                t.weight, t.status, t.updated_at, t.created_at
         FROM l1_topic_fts
         JOIN l1_topic_index t ON t.rowid = l1_topic_fts.rowid
         WHERE l1_topic_fts MATCH ? AND t.status = 'active'
         ORDER BY bm25(l1_topic_fts) ASC, t.weight DESC, t.updated_at DESC
         LIMIT ?`,
      )
      .all(ftsQuery, safeLimit) as TopicRow[];
    return rows.map(mapTopicRow);
  }

  replaceAllTopics(topics: TopicEntry[]): void {
    const run = this.db.transaction(() => {
      this.db.prepare("DELETE FROM l1_topic_index").run();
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

export interface VectorUpsertInput {
  id: string;
  content: string;
  tags?: string[];
  createdAt: string;
}

export interface VectorSearchResult {
  id: string;
  score: number;
  content?: string;
}

export interface SemanticVectorAdapter {
  upsert(item: VectorUpsertInput): Promise<void> | void;
  searchWithReconciliation(
    query: string,
    limit?: number,
  ): Promise<VectorSearchResult[]> | VectorSearchResult[];
}

export class NoopSemanticVectorAdapter implements SemanticVectorAdapter {
  upsert(_item: VectorUpsertInput): void {
    // Phase 2 1024d semantic vector expansion hook
  }

  searchWithReconciliation(_query: string, _limit?: number): VectorSearchResult[] {
    return [];
  }
}

export interface UnifiedRecallOptions {
  limit?: number;
  slotPrefix?: string;
  now?: Date;
}

export interface UnifiedRecallResult {
  slots: StateSlot[];
  narratives: NarrativeRecallResult[];
  topics: TopicEntry[];
  provenance: MemoryProvenance[];
}

export class L1RightBrain {
  readonly slots: StateSlots;
  readonly narratives: NarrativeStream;
  readonly topics: TopicIndex;
  readonly vectorAdapter: SemanticVectorAdapter;

  constructor(
    db: Database.Database,
    vectorAdapter: SemanticVectorAdapter = new NoopSemanticVectorAdapter(),
  ) {
    this.slots = new StateSlots(db);
    this.narratives = new NarrativeStream(db);
    this.topics = new TopicIndex(db);
    this.vectorAdapter = vectorAdapter;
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

    const provenance: MemoryProvenance[] = [
      ...matchedSlots.map((slot) =>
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

    return {
      slots: matchedSlots,
      narratives,
      topics,
      provenance,
    };
  }
}
