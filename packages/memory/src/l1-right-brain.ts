import { randomUUID } from "node:crypto";
import { type MemoryProvenance, MemoryProvenanceSchema } from "@pa/protocol";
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
  provenance: MemoryProvenance[];
}

export class L1RightBrain {
  readonly slots: StateSlots;
  readonly narratives: NarrativeStream;
  readonly vectorAdapter: SemanticVectorAdapter;

  constructor(
    db: Database.Database,
    vectorAdapter: SemanticVectorAdapter = new NoopSemanticVectorAdapter(),
  ) {
    this.slots = new StateSlots(db);
    this.narratives = new NarrativeStream(db);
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

    const provenance: MemoryProvenance[] = [
      ...matchedSlots.map((slot) =>
        MemoryProvenanceSchema.parse({
          layer: "L1_SLOT",
          refId: slot.key,
          label: `${slot.key}=${slot.value}`,
          timestamp: slot.updatedAt,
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
      provenance,
    };
  }
}
