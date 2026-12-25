import { randomUUID } from "node:crypto";
import {
  type DigestItem,
  DigestItemSchema,
  type DigestUrgency,
  DigestUrgencySchema,
} from "@pa/protocol";
import type Database from "better-sqlite3";

export const ATTENTION_WEIGHT_DEFAULT = 1.0;
export const ATTENTION_WEIGHT_MIN = 0.2;
export const ATTENTION_WEIGHT_MAX = 2.0;

export interface EnqueueDigestItemInput {
  source: string;
  title: string;
  body: string;
  urgency?: DigestUrgency;
  score?: number;
  metaJson?: string;
  now?: string;
}

interface DigestRow {
  id: string;
  source: string;
  title: string;
  body: string;
  urgency: string;
  score: number;
  meta_json: string | null;
  status: string;
  created_at: string;
  delivered_at: string | null;
}

function mapDigestRow(row: DigestRow): DigestItem {
  return DigestItemSchema.parse({
    id: row.id,
    source: row.source,
    title: row.title,
    body: row.body,
    urgency: row.urgency,
    score: row.score,
    metaJson: row.meta_json ?? undefined,
    status: row.status,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at ?? undefined,
  });
}

function clampWeight(weight: number): number {
  return Math.min(ATTENTION_WEIGHT_MAX, Math.max(ATTENTION_WEIGHT_MIN, weight));
}

/**
 * Attention-weighted digest queue backed by `pa_digest_queue` and `pa_attention_weights`.
 */
export class DigestQueue {
  constructor(private readonly db: Database.Database) {}

  enqueue(input: EnqueueDigestItemInput): DigestItem {
    const now = input.now ?? new Date().toISOString();
    const item = DigestItemSchema.parse({
      id: `dig_${randomUUID()}`,
      source: input.source,
      title: input.title,
      body: input.body,
      urgency: DigestUrgencySchema.parse(input.urgency ?? "normal"),
      score: input.score ?? 0,
      metaJson: input.metaJson,
      status: "pending",
      createdAt: now,
    });

    this.db
      .prepare(
        `INSERT INTO pa_digest_queue (
           id, source, title, body, urgency, score, meta_json, status, created_at, delivered_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        item.id,
        item.source,
        item.title,
        item.body,
        item.urgency,
        item.score,
        item.metaJson ?? null,
        item.status,
        item.createdAt,
      );

    return item;
  }

  listPending(limit = 50): DigestItem[] {
    const rows = this.db
      .prepare(
        `SELECT id, source, title, body, urgency, score, meta_json, status, created_at, delivered_at
         FROM pa_digest_queue
         WHERE status = 'pending'
         ORDER BY score DESC, created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(Math.max(1, limit)) as DigestRow[];
    return rows.map(mapDigestRow);
  }

  flushPending(now: string = new Date().toISOString()): DigestItem[] {
    const tx = this.db.transaction((): DigestItem[] => {
      const rows = this.db
        .prepare(
          `SELECT id, source, title, body, urgency, score, meta_json, status, created_at, delivered_at
           FROM pa_digest_queue
           WHERE status = 'pending'
           ORDER BY score DESC, created_at ASC, rowid ASC`,
        )
        .all() as DigestRow[];

      if (rows.length === 0) {
        return [];
      }

      const markStmt = this.db.prepare(
        "UPDATE pa_digest_queue SET status = 'delivered', delivered_at = ? WHERE id = ?",
      );
      const flushed: DigestItem[] = [];
      for (const row of rows) {
        markStmt.run(now, row.id);
        flushed.push(
          mapDigestRow({
            ...row,
            status: "delivered",
            delivered_at: now,
          }),
        );
      }
      return flushed;
    });

    return tx();
  }

  getSourceWeight(source: string): number {
    const row = this.db
      .prepare("SELECT weight FROM pa_attention_weights WHERE source = ?")
      .get(source) as { weight: number } | undefined;
    return row ? row.weight : ATTENTION_WEIGHT_DEFAULT;
  }

  adjustSourceWeight(
    source: string,
    delta: number,
    now: string = new Date().toISOString(),
  ): number {
    const current = this.getSourceWeight(source);
    const next = clampWeight(current + delta);
    this.db
      .prepare(
        `INSERT INTO pa_attention_weights (source, weight, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(source) DO UPDATE SET weight = excluded.weight, updated_at = excluded.updated_at`,
      )
      .run(source, next, now);
    return next;
  }
}
