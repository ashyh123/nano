import { createHash, randomUUID } from "node:crypto";
import {
  isPrivacyTierAllowed,
  PRIVACY_TIER_RANK,
  type PrivacyTier,
  type VaultDomain,
  type VaultItem,
  type VaultItemInput,
  VaultItemInputSchema,
  type VaultSearchFilter,
  type VaultSearchHit,
  type VaultSource,
  type VaultStats,
} from "@pa/protocol";
import type { SqliteDatabase } from "./db.js";
import type { EmbeddingProvider } from "./l1-vector.js";
import { truncateUtf8 } from "./system-prompt-budget.js";

const DEFAULT_CHUNK_CHARS = 800;
const DEFAULT_CHUNK_OVERLAP = 80;
const STAGE1_CANDIDATE_LIMIT = 200;
const RRF_K = 60;

export interface L3PersonalVaultOptions {
  cloudEmbeddingProvider?: EmbeddingProvider | null;
  localEmbeddingProvider?: EmbeddingProvider | null;
  chunkChars?: number;
  chunkOverlap?: number;
}

export interface VaultIngestResult {
  status: "inserted" | "updated" | "unchanged" | "skipped_blocked";
  itemId?: string;
  chunkCount: number;
  embeddedCount: number;
  reason?: string;
}

export interface VaultSearchResult {
  hits: VaultSearchHit[];
  redactedLocalOnlyCount: number;
  usedVectorRerank: boolean;
  usedFallbackLike: boolean;
}

export interface VaultItemHighlight {
  id: string;
  domain: VaultDomain;
  title: string;
  excerpt: string;
  privacyTier: PrivacyTier;
  occurredAt: string;
}

export type VaultReadResult =
  | {
      found: true;
      blocked: false;
      item: Omit<VaultItem, "rawText">;
      content: string;
      offset: number;
      totalBytes: number;
      truncated: boolean;
    }
  | {
      found: true;
      blocked: true;
      itemId: string;
      privacyTier: PrivacyTier;
      reason: string;
    }
  | {
      found: false;
      blocked: false;
    };

export interface VaultForgetCounts {
  items: number;
  chunks: number;
  embeddings: number;
  blockedAdded: number;
}

interface SourceRow {
  id: string;
  connector_kind: string;
  domain: string;
  default_privacy_tier: string;
  cursor_json: string | null;
  last_synced_at: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

interface ItemRow {
  id: string;
  source_id: string;
  external_id: string;
  domain: string;
  title: string;
  raw_text: string;
  content_hash: string;
  source_uri: string | null;
  author: string | null;
  participants_json: string;
  tags_json: string;
  meta_json: string;
  privacy_tier: string;
  occurred_at: string;
  ingested_at: string;
  updated_at: string;
  expires_at: string | null;
  deleted_at: string | null;
}

interface CandidateChunkRow {
  chunk_id: string;
  item_id: string;
  source_id: string;
  domain: string;
  title: string;
  content: string;
  source_uri: string | null;
  author: string | null;
  privacy_tier: string;
  occurred_at: string;
  bm25_rank: number;
}

interface EmbeddingRow {
  chunk_id: string;
  model: string;
  dims: number;
  quantization: string;
  vector: Uint8Array;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeForHash(title: string, rawText: string): string {
  return `${title.trim()}\n${rawText.replace(/\r\n/g, "\n").trim()}`;
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseRecord(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function allowedTiersUpTo(maxTier: PrivacyTier): PrivacyTier[] {
  const maxRank = PRIVACY_TIER_RANK[maxTier];
  const tiers: PrivacyTier[] = ["public", "personal_cloud_ok", "local_only_sensitive"];
  return tiers.filter((t) => PRIVACY_TIER_RANK[t] <= maxRank);
}

/**
 * L2-normalizes a float vector and scalar-quantizes each component to signed int8 (-127..127).
 */
export function quantizeToInt8(vec: ArrayLike<number>): Int8Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i] ?? 0;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  const out = new Int8Array(vec.length);
  if (norm === 0 || !Number.isFinite(norm)) {
    return out;
  }
  for (let i = 0; i < vec.length; i += 1) {
    const scaled = Math.round(((vec[i] ?? 0) / norm) * 127);
    out[i] = Math.max(-127, Math.min(127, scaled));
  }
  return out;
}

/**
 * Fast dot product between two unit-norm int8-quantized vectors.
 * Returns similarity scaled roughly to [-1, 1].
 */
export function int8DotProduct(a: Int8Array, b: Int8Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return sum / (127 * 127);
}

function blobToInt8View(buf: Uint8Array): Int8Array {
  return new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function chunkText(text: string, maxChars: number, overlapChars: number): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return [""];
  }
  if (normalized.length <= maxChars) {
    return [normalized];
  }
  const chunks: string[] = [];
  const step = Math.max(1, maxChars - overlapChars);
  let start = 0;
  while (start < normalized.length) {
    const end = Math.min(normalized.length, start + maxChars);
    chunks.push(normalized.slice(start, end));
    if (end >= normalized.length) {
      break;
    }
    start += step;
  }
  return chunks;
}

function escapeTrigramPhrase(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function extractTrigramTokens(query: string): string[] {
  const cleaned = query
    .trim()
    .replace(/[^\p{L}\p{N}_]+/gu, " ")
    .trim();
  if (!cleaned) {
    return [];
  }
  const parts = cleaned.split(/\s+/).filter((p) => p.length >= 3);
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      unique.push(part);
    }
    if (unique.length >= 12) {
      break;
    }
  }
  return unique;
}

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function rowToSource(row: SourceRow): VaultSource {
  return {
    id: row.id,
    connectorKind: row.connector_kind,
    domain: row.domain as VaultDomain,
    defaultPrivacyTier: row.default_privacy_tier as PrivacyTier,
    cursorJson: row.cursor_json ?? undefined,
    lastSyncedAt: row.last_synced_at ?? undefined,
    status: row.status as VaultSource["status"],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToItemWithoutText(row: ItemRow): Omit<VaultItem, "rawText"> {
  return {
    id: row.id,
    sourceId: row.source_id,
    externalId: row.external_id,
    domain: row.domain as VaultDomain,
    title: row.title,
    contentHash: row.content_hash,
    sourceUri: row.source_uri ?? undefined,
    author: row.author ?? undefined,
    participants: parseStringArray(row.participants_json),
    tags: parseStringArray(row.tags_json),
    meta: parseRecord(row.meta_json),
    privacyTier: row.privacy_tier as PrivacyTier,
    occurredAt: row.occurred_at,
    ingestedAt: row.ingested_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at ?? undefined,
    deletedAt: row.deleted_at ?? undefined,
  };
}

/**
 * Cold L3 Personal Vault with zero native dependencies:
 * - Content-hash idempotent ingest + incremental sync watermarks
 * - SQLite FTS5 `trigram` tokenizer (great for CJK + English substrings) + `<3` char LIKE fallback
 * - Two-stage retrieval: FTS5/metadata pre-filter (<=200) -> int8 quantized dot-product rerank
 * - Strict dual-track privacy: `local_only_sensitive` items NEVER touch `cloudEmbeddingProvider`
 */
export class L3PersonalVault {
  private readonly cloudEmbeddingProvider: EmbeddingProvider | null;
  private readonly localEmbeddingProvider: EmbeddingProvider | null;
  private readonly chunkChars: number;
  private readonly chunkOverlap: number;

  constructor(
    readonly db: SqliteDatabase,
    options?: L3PersonalVaultOptions,
  ) {
    this.cloudEmbeddingProvider = options?.cloudEmbeddingProvider ?? null;
    this.localEmbeddingProvider = options?.localEmbeddingProvider ?? null;
    this.chunkChars = options?.chunkChars ?? DEFAULT_CHUNK_CHARS;
    this.chunkOverlap = options?.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP;
  }

  upsertSource(spec: {
    id: string;
    connectorKind: string;
    domain: VaultDomain;
    defaultPrivacyTier?: PrivacyTier;
    cursorJson?: string;
    lastSyncedAt?: string;
    status?: "active" | "paused" | "error";
  }): VaultSource {
    const now = new Date().toISOString();
    const defaultPrivacyTier = spec.defaultPrivacyTier ?? "local_only_sensitive";
    const status = spec.status ?? "active";
    this.db
      .prepare(
        `INSERT INTO l3_vault_sources
           (id, connector_kind, domain, default_privacy_tier, cursor_json, last_synced_at, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           connector_kind = excluded.connector_kind,
           domain = excluded.domain,
           default_privacy_tier = excluded.default_privacy_tier,
           cursor_json = COALESCE(excluded.cursor_json, l3_vault_sources.cursor_json),
           last_synced_at = COALESCE(excluded.last_synced_at, l3_vault_sources.last_synced_at),
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        spec.id,
        spec.connectorKind,
        spec.domain,
        defaultPrivacyTier,
        spec.cursorJson ?? null,
        spec.lastSyncedAt ?? null,
        status,
        now,
        now,
      );
    return this.getSource(spec.id) as VaultSource;
  }

  getSource(id: string): VaultSource | undefined {
    const row = this.db
      .prepare(
        `SELECT id, connector_kind, domain, default_privacy_tier, cursor_json,
                last_synced_at, status, created_at, updated_at
         FROM l3_vault_sources WHERE id = ?`,
      )
      .get(id) as SourceRow | undefined;
    return row ? rowToSource(row) : undefined;
  }

  listSources(): VaultSource[] {
    const rows = this.db
      .prepare(
        `SELECT id, connector_kind, domain, default_privacy_tier, cursor_json,
                last_synced_at, status, created_at, updated_at
         FROM l3_vault_sources
         ORDER BY updated_at DESC, id ASC`,
      )
      .all() as SourceRow[];
    return rows.map(rowToSource);
  }

  updateSourceCursor(id: string, cursorJson: string, syncedAt?: string): void {
    const now = syncedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE l3_vault_sources
         SET cursor_json = ?, last_synced_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(cursorJson, now, now, id);
  }

  isBlocked(sourceUri?: string, externalKey?: string): boolean {
    if (sourceUri) {
      const hit = this.db
        .prepare("SELECT 1 AS hit FROM forget_blocklist WHERE source_uri = ? LIMIT 1")
        .get(sourceUri) as { hit: number } | undefined;
      if (hit) {
        return true;
      }
    }
    if (externalKey) {
      const hit = this.db
        .prepare("SELECT 1 AS hit FROM forget_blocklist WHERE external_key = ? LIMIT 1")
        .get(externalKey) as { hit: number } | undefined;
      if (hit) {
        return true;
      }
    }
    return false;
  }

  private resolveEmbeddingProviderForTier(tier: PrivacyTier): EmbeddingProvider | null {
    if (tier === "never_ingest") {
      return null;
    }
    if (tier === "local_only_sensitive") {
      // Strictly local only — never fall back to cloud embedding provider.
      return this.localEmbeddingProvider;
    }
    return this.localEmbeddingProvider ?? this.cloudEmbeddingProvider;
  }

  private resolveQueryEmbeddingProvider(maxPrivacyTier: PrivacyTier): EmbeddingProvider | null {
    if (maxPrivacyTier === "local_only_sensitive") {
      return this.localEmbeddingProvider;
    }
    return this.localEmbeddingProvider ?? this.cloudEmbeddingProvider;
  }

  async ingestItem(rawInput: VaultItemInput): Promise<VaultIngestResult> {
    const input = VaultItemInputSchema.parse(rawInput);

    if (input.privacyTier === "never_ingest") {
      return {
        status: "skipped_blocked",
        chunkCount: 0,
        embeddedCount: 0,
        reason: "privacy_tier_never_ingest",
      };
    }

    const externalKey = `${input.sourceId}:${input.externalId}`;
    if (this.isBlocked(input.sourceUri, externalKey)) {
      return {
        status: "skipped_blocked",
        chunkCount: 0,
        embeddedCount: 0,
        reason: "forget_blocklist",
      };
    }

    const now = new Date().toISOString();
    const occurredAt = input.occurredAt ?? now;
    const normalizedTitle = input.title.trim();
    const contentHash = sha256Hex(normalizeForHash(normalizedTitle, input.rawText));

    const existing = this.db
      .prepare(
        `SELECT id, content_hash, deleted_at
         FROM l3_vault_items
         WHERE source_id = ? AND external_id = ?`,
      )
      .get(input.sourceId, input.externalId) as
      | { id: string; content_hash: string; deleted_at: string | null }
      | undefined;

    if (existing && existing.content_hash === contentHash && existing.deleted_at === null) {
      return {
        status: "unchanged",
        itemId: existing.id,
        chunkCount: 0,
        embeddedCount: 0,
      };
    }

    const textForChunking = normalizedTitle
      ? `${normalizedTitle}\n${input.rawText}`
      : input.rawText;
    const chunkTexts = chunkText(textForChunking, this.chunkChars, this.chunkOverlap);
    const itemId = existing?.id ?? `vitem_${randomUUID()}`;
    const isUpdate = Boolean(existing);

    const chunksToWrite = chunkTexts.map((content, idx) => ({
      id: `vchk_${randomUUID()}`,
      chunkIndex: idx,
      content,
      contentHash: sha256Hex(content),
      tokenEst: Math.ceil(Buffer.byteLength(content, "utf8") / 3),
    }));

    const writeTx = this.db.transaction(() => {
      if (!this.getSource(input.sourceId)) {
        this.upsertSource({
          id: input.sourceId,
          connectorKind: input.connectorKind ?? "manual",
          domain: input.domain,
          defaultPrivacyTier: input.privacyTier,
        });
      }

      if (isUpdate) {
        this.db.prepare("DELETE FROM l3_vault_chunks WHERE item_id = ?").run(itemId);
        this.db
          .prepare(
            `UPDATE l3_vault_items
             SET domain = ?, title = ?, raw_text = ?, content_hash = ?, source_uri = ?,
                 author = ?, participants_json = ?, tags_json = ?, meta_json = ?,
                 privacy_tier = ?, occurred_at = ?, updated_at = ?, expires_at = ?, deleted_at = NULL
             WHERE id = ?`,
          )
          .run(
            input.domain,
            normalizedTitle,
            input.rawText,
            contentHash,
            input.sourceUri ?? null,
            input.author ?? null,
            JSON.stringify(input.participants),
            JSON.stringify(input.tags),
            JSON.stringify(input.meta),
            input.privacyTier,
            occurredAt,
            now,
            input.expiresAt ?? null,
            itemId,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO l3_vault_items
               (id, source_id, external_id, domain, title, raw_text, content_hash, source_uri,
                author, participants_json, tags_json, meta_json, privacy_tier,
                occurred_at, ingested_at, updated_at, expires_at, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            itemId,
            input.sourceId,
            input.externalId,
            input.domain,
            normalizedTitle,
            input.rawText,
            contentHash,
            input.sourceUri ?? null,
            input.author ?? null,
            JSON.stringify(input.participants),
            JSON.stringify(input.tags),
            JSON.stringify(input.meta),
            input.privacyTier,
            occurredAt,
            now,
            now,
            input.expiresAt ?? null,
          );
      }

      const insertChunk = this.db.prepare(
        `INSERT INTO l3_vault_chunks
           (id, item_id, chunk_index, domain, privacy_tier, occurred_at, content, content_hash, token_est, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const chunk of chunksToWrite) {
        insertChunk.run(
          chunk.id,
          itemId,
          chunk.chunkIndex,
          input.domain,
          input.privacyTier,
          occurredAt,
          chunk.content,
          chunk.contentHash,
          chunk.tokenEst,
          now,
        );
      }
    });
    writeTx();

    let embeddedCount = 0;
    const provider = this.resolveEmbeddingProviderForTier(input.privacyTier);
    if (provider && chunksToWrite.length > 0) {
      try {
        const texts = chunksToWrite.map((c) => c.content);
        const vectors = provider.embedBatch
          ? await provider.embedBatch(texts)
          : await Promise.all(texts.map((t) => provider.embed(t)));
        const insertVec = this.db.prepare(
          `INSERT OR REPLACE INTO l3_vault_embeddings
             (chunk_id, model, dims, quantization, content_hash, vector, updated_at)
           VALUES (?, ?, ?, 'int8', ?, ?, ?)`,
        );
        const vecTx = this.db.transaction(() => {
          for (let i = 0; i < chunksToWrite.length; i += 1) {
            const vec = vectors[i];
            const chunk = chunksToWrite[i];
            if (!vec || !chunk || vec.length === 0) {
              continue;
            }
            const q = quantizeToInt8(vec);
            const buf = Buffer.from(q.buffer, q.byteOffset, q.byteLength);
            insertVec.run(chunk.id, provider.model, q.length, chunk.contentHash, buf, now);
            embeddedCount += 1;
          }
        });
        vecTx();
      } catch {
        // Non-fatal: FTS5 trigram index remains intact even if embedding fails.
      }
    }

    return {
      status: isUpdate ? "updated" : "inserted",
      itemId,
      chunkCount: chunksToWrite.length,
      embeddedCount,
    };
  }

  private runStage1Query(
    query: string,
    tiers: PrivacyTier[],
    filter: Partial<VaultSearchFilter>,
    limit: number,
  ): { rows: CandidateChunkRow[]; usedFallbackLike: boolean } {
    if (tiers.length === 0) {
      return { rows: [], usedFallbackLike: false };
    }
    const where: string[] = ["i.deleted_at IS NULL"];
    const params: unknown[] = [];

    const tierPlaceholders = tiers.map(() => "?").join(", ");
    where.push(`c.privacy_tier IN (${tierPlaceholders})`);
    params.push(...tiers);

    if (filter.domain) {
      where.push("c.domain = ?");
      params.push(filter.domain);
    }
    if (filter.sourceId) {
      where.push("i.source_id = ?");
      params.push(filter.sourceId);
    }
    if (filter.since) {
      where.push("c.occurred_at >= ?");
      params.push(filter.since);
    }
    if (filter.until) {
      where.push("c.occurred_at <= ?");
      params.push(filter.until);
    }

    const trigramTokens = extractTrigramTokens(query);
    if (trigramTokens.length > 0) {
      const ftsExpr = trigramTokens.map(escapeTrigramPhrase).join(" OR ");
      const sql = `
        SELECT c.id AS chunk_id, c.item_id, i.source_id, c.domain, i.title, c.content,
               i.source_uri, i.author, c.privacy_tier, c.occurred_at,
               bm25(l3_vault_chunks_fts) AS bm25_rank
        FROM l3_vault_chunks_fts
        JOIN l3_vault_chunks c ON c.rowid = l3_vault_chunks_fts.rowid
        JOIN l3_vault_items i ON i.id = c.item_id
        WHERE l3_vault_chunks_fts MATCH ? AND ${where.join(" AND ")}
        ORDER BY bm25_rank ASC, c.occurred_at DESC
        LIMIT ?
      `;
      const rows = this.db.prepare(sql).all(ftsExpr, ...params, limit) as CandidateChunkRow[];
      if (rows.length > 0) {
        return { rows, usedFallbackLike: false };
      }
    }

    // Fallback for short (<3 char) queries (SQLite trigram requires >=3 chars) or zero trigram hits
    const needle = query.trim();
    if (!needle) {
      return { rows: [], usedFallbackLike: true };
    }
    const likeTerm = `%${escapeLike(needle)}%`;
    const sql = `
      SELECT c.id AS chunk_id, c.item_id, i.source_id, c.domain, i.title, c.content,
             i.source_uri, i.author, c.privacy_tier, c.occurred_at,
             0 AS bm25_rank
      FROM l3_vault_chunks c
      JOIN l3_vault_items i ON i.id = c.item_id
      WHERE (c.content LIKE ? ESCAPE '\\' OR i.title LIKE ? ESCAPE '\\')
        AND ${where.join(" AND ")}
      ORDER BY c.occurred_at DESC
      LIMIT ?
    `;
    const rows = this.db
      .prepare(sql)
      .all(likeTerm, likeTerm, ...params, limit) as CandidateChunkRow[];
    return { rows, usedFallbackLike: true };
  }

  /**
   * Synchronous FTS5-only search (used by PredictivePrefetcher under 40ms budget).
   */
  searchFtsSync(query: string, filter?: Partial<VaultSearchFilter>): VaultSearchHit[] {
    const maxTier: PrivacyTier = filter?.maxPrivacyTier ?? "personal_cloud_ok";
    const limit = Math.min(50, Math.max(1, filter?.limit ?? 5));
    const tiers = allowedTiersUpTo(maxTier);
    const { rows } = this.runStage1Query(query, tiers, filter ?? {}, limit);
    return rows.map((row) => ({
      chunkId: row.chunk_id,
      itemId: row.item_id,
      sourceId: row.source_id,
      domain: row.domain as VaultDomain,
      title: row.title,
      snippet: truncateUtf8(row.content.replace(/\s+/g, " ").trim(), 240),
      sourceUri: row.source_uri ?? undefined,
      author: row.author ?? undefined,
      privacyTier: row.privacy_tier as PrivacyTier,
      occurredAt: row.occurred_at,
      score: Math.max(0.01, 1 + Math.max(0, -row.bm25_rank)),
    }));
  }

  async search(query: string, filter?: Partial<VaultSearchFilter>): Promise<VaultSearchResult> {
    const maxTier: PrivacyTier = filter?.maxPrivacyTier ?? "personal_cloud_ok";
    const limit = Math.min(50, Math.max(1, filter?.limit ?? 10));
    const allowedTiers = allowedTiersUpTo(maxTier);

    const { rows: candidates, usedFallbackLike } = this.runStage1Query(
      query,
      allowedTiers,
      filter ?? {},
      STAGE1_CANDIDATE_LIMIT,
    );

    let redactedLocalOnlyCount = 0;
    if (PRIVACY_TIER_RANK[maxTier] < PRIVACY_TIER_RANK.local_only_sensitive) {
      const hidden = this.runStage1Query(query, ["local_only_sensitive"], filter ?? {}, 50);
      redactedLocalOnlyCount = hidden.rows.length;
    }

    if (candidates.length === 0) {
      return {
        hits: [],
        redactedLocalOnlyCount,
        usedVectorRerank: false,
        usedFallbackLike,
      };
    }

    let usedVectorRerank = false;
    const vectorScores = new Map<string, number>();

    const queryProvider = this.resolveQueryEmbeddingProvider(maxTier);
    if (queryProvider) {
      try {
        const chunkIds = candidates.map((c) => c.chunk_id);
        const placeholders = chunkIds.map(() => "?").join(", ");
        const embRows = this.db
          .prepare(
            `SELECT chunk_id, model, dims, quantization, vector
             FROM l3_vault_embeddings
             WHERE chunk_id IN (${placeholders}) AND model = ?`,
          )
          .all(...chunkIds, queryProvider.model) as EmbeddingRow[];

        if (embRows.length > 0) {
          const queryVec = await queryProvider.embed(query);
          const qInt8 = quantizeToInt8(queryVec);
          for (const emb of embRows) {
            if (emb.quantization === "int8" && emb.vector.byteLength === qInt8.byteLength) {
              vectorScores.set(emb.chunk_id, int8DotProduct(qInt8, blobToInt8View(emb.vector)));
            }
          }
          usedVectorRerank = vectorScores.size > 0;
        }
      } catch {
        // Non-fatal: fall back to FTS5 rank order.
      }
    }

    const ftsRankMap = new Map<string, number>();
    candidates.forEach((c, idx) => {
      ftsRankMap.set(c.chunk_id, idx + 1);
    });

    const vecRankMap = new Map<string, number>();
    if (usedVectorRerank) {
      const rankedVec = [...vectorScores.entries()].sort((a, b) => b[1] - a[1]);
      rankedVec.forEach(([chunkId], idx) => {
        vecRankMap.set(chunkId, idx + 1);
      });
    }

    const merged = candidates
      .map((row) => {
        const ftsRank = ftsRankMap.get(row.chunk_id) ?? STAGE1_CANDIDATE_LIMIT;
        const vecRank = vecRankMap.get(row.chunk_id);
        const rrfScore =
          1 / (RRF_K + ftsRank) + (vecRank !== undefined ? 1 / (RRF_K + vecRank) : 0);
        return {
          row,
          score: Math.round(rrfScore * 10000) / 10000,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return {
      hits: merged.map(({ row, score }) => ({
        chunkId: row.chunk_id,
        itemId: row.item_id,
        sourceId: row.source_id,
        domain: row.domain as VaultDomain,
        title: row.title,
        snippet: truncateUtf8(row.content.replace(/\s+/g, " ").trim(), 320),
        sourceUri: row.source_uri ?? undefined,
        author: row.author ?? undefined,
        privacyTier: row.privacy_tier as PrivacyTier,
        occurredAt: row.occurred_at,
        score,
      })),
      redactedLocalOnlyCount,
      usedVectorRerank,
      usedFallbackLike,
    };
  }

  readItem(
    itemId: string,
    options?: { offset?: number; maxBytes?: number; maxPrivacyTier?: PrivacyTier },
  ): VaultReadResult {
    const row = this.db
      .prepare(
        `SELECT id, source_id, external_id, domain, title, raw_text, content_hash, source_uri,
                author, participants_json, tags_json, meta_json, privacy_tier,
                occurred_at, ingested_at, updated_at, expires_at, deleted_at
         FROM l3_vault_items
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(itemId) as ItemRow | undefined;

    if (!row) {
      return { found: false, blocked: false };
    }

    const maxTier = options?.maxPrivacyTier ?? "personal_cloud_ok";
    const tier = row.privacy_tier as PrivacyTier;
    if (!isPrivacyTierAllowed(tier, maxTier)) {
      return {
        found: true,
        blocked: true,
        itemId: row.id,
        privacyTier: tier,
        reason: `Item privacyTier="${tier}" exceeds allowed max="${maxTier}"`,
      };
    }

    const fullBuf = Buffer.from(row.raw_text, "utf8");
    const offset = Math.max(0, options?.offset ?? 0);
    const maxBytes = Math.min(32_768, Math.max(64, options?.maxBytes ?? 4_096));
    const slice = fullBuf.subarray(offset, offset + maxBytes);
    return {
      found: true,
      blocked: false,
      item: rowToItemWithoutText(row),
      content: slice.toString("utf8"),
      offset,
      totalBytes: fullBuf.byteLength,
      truncated: offset + maxBytes < fullBuf.byteLength,
    };
  }

  /**
   * Lists recent non-deleted, non-expired items strictly bounded by `maxPrivacyTier`
   * (defaults to `personal_cloud_ok`, excluding `local_only_sensitive` and `never_ingest`).
   */
  listRecentHighlights(options?: {
    maxPrivacyTier?: PrivacyTier;
    limit?: number;
    excerptMaxBytes?: number;
    now?: Date;
  }): VaultItemHighlight[] {
    const maxTier: PrivacyTier = options?.maxPrivacyTier ?? "personal_cloud_ok";
    const limit = Math.min(50, Math.max(1, options?.limit ?? 10));
    const excerptMaxBytes = Math.min(1000, Math.max(32, options?.excerptMaxBytes ?? 300));
    const nowIso = (options?.now ?? new Date()).toISOString();
    const allowedTiers = allowedTiersUpTo(maxTier);
    if (allowedTiers.length === 0) {
      return [];
    }

    const tierPlaceholders = allowedTiers.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, domain, title, raw_text, privacy_tier, occurred_at
         FROM l3_vault_items
         WHERE deleted_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)
           AND privacy_tier IN (${tierPlaceholders})
         ORDER BY occurred_at DESC, ingested_at DESC, id ASC
         LIMIT ?`,
      )
      .all(nowIso, ...allowedTiers, limit) as Array<{
      id: string;
      domain: string;
      title: string;
      raw_text: string;
      privacy_tier: string;
      occurred_at: string;
    }>;

    const highlights: VaultItemHighlight[] = [];
    for (const row of rows) {
      const tier = row.privacy_tier as PrivacyTier;
      if (!isPrivacyTierAllowed(tier, maxTier) || tier === "never_ingest") {
        continue;
      }
      highlights.push({
        id: row.id,
        domain: row.domain as VaultDomain,
        title: row.title,
        excerpt: truncateUtf8(row.raw_text.replace(/\s+/g, " ").trim(), excerptMaxBytes),
        privacyTier: tier,
        occurredAt: row.occurred_at,
      });
    }
    return highlights;
  }

  getStats(): VaultStats {
    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(length(raw_text)), 0) AS bytes
         FROM l3_vault_items WHERE deleted_at IS NULL`,
      )
      .get() as { cnt: number; bytes: number };
    const chunkTotals = this.db.prepare("SELECT COUNT(*) AS cnt FROM l3_vault_chunks").get() as {
      cnt: number;
    };
    const embTotals = this.db.prepare("SELECT COUNT(*) AS cnt FROM l3_vault_embeddings").get() as {
      cnt: number;
    };

    const bySourceRows = this.db
      .prepare(
        `SELECT i.source_id, i.domain, i.privacy_tier, COUNT(*) AS cnt,
                COALESCE(SUM(length(i.raw_text)), 0) AS bytes, s.last_synced_at
         FROM l3_vault_items i
         LEFT JOIN l3_vault_sources s ON s.id = i.source_id
         WHERE i.deleted_at IS NULL
         GROUP BY i.source_id, i.domain, i.privacy_tier
         ORDER BY cnt DESC, i.source_id ASC`,
      )
      .all() as Array<{
      source_id: string;
      domain: string;
      privacy_tier: string;
      cnt: number;
      bytes: number;
      last_synced_at: string | null;
    }>;

    const byDomain: Record<string, number> = {};
    const byPrivacyTier: Record<string, number> = {};
    for (const row of bySourceRows) {
      byDomain[row.domain] = (byDomain[row.domain] ?? 0) + row.cnt;
      byPrivacyTier[row.privacy_tier] = (byPrivacyTier[row.privacy_tier] ?? 0) + row.cnt;
    }

    return {
      totalItems: totals.cnt,
      totalChunks: chunkTotals.cnt,
      totalEmbeddings: embTotals.cnt,
      totalBytes: totals.bytes,
      bySource: bySourceRows.map((row) => ({
        sourceId: row.source_id,
        domain: row.domain as VaultDomain,
        privacyTier: row.privacy_tier as PrivacyTier,
        itemCount: row.cnt,
        bytes: row.bytes,
        lastSyncedAt: row.last_synced_at ?? undefined,
      })),
      byDomain,
      byPrivacyTier,
    };
  }

  forgetByQuery(selector: string, mode: "dry_run" | "execute"): VaultForgetCounts {
    const trimmed = selector.trim();
    if (!trimmed) {
      return { items: 0, chunks: 0, embeddings: 0, blockedAdded: 0 };
    }
    const likeTerm = `%${escapeLike(trimmed)}%`;
    const matched = this.db
      .prepare(
        `SELECT id, source_id, external_id, source_uri
         FROM l3_vault_items
         WHERE id = ?
            OR source_id = ?
            OR domain = ?
            OR title LIKE ? ESCAPE '\\'
            OR raw_text LIKE ? ESCAPE '\\'
            OR COALESCE(source_uri, '') LIKE ? ESCAPE '\\'`,
      )
      .all(trimmed, trimmed, trimmed, likeTerm, likeTerm, likeTerm) as Array<{
      id: string;
      source_id: string;
      external_id: string;
      source_uri: string | null;
    }>;

    if (matched.length === 0) {
      return { items: 0, chunks: 0, embeddings: 0, blockedAdded: 0 };
    }

    const ids = matched.map((m) => m.id);
    const placeholders = ids.map(() => "?").join(", ");
    const chunkRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM l3_vault_chunks WHERE item_id IN (${placeholders})`)
      .get(...ids) as { cnt: number };
    const embRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM l3_vault_embeddings
         WHERE chunk_id IN (SELECT id FROM l3_vault_chunks WHERE item_id IN (${placeholders}))`,
      )
      .get(...ids) as { cnt: number };

    if (mode === "dry_run") {
      return {
        items: matched.length,
        chunks: chunkRow.cnt,
        embeddings: embRow.cnt,
        blockedAdded: matched.length,
      };
    }

    const now = new Date().toISOString();
    let blockedAdded = 0;
    const insertBlock = this.db.prepare(
      `INSERT OR IGNORE INTO forget_blocklist (id, source_uri, external_key, reason, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const deleteItem = this.db.prepare("DELETE FROM l3_vault_items WHERE id = ?");

    for (const row of matched) {
      const extKey = `${row.source_id}:${row.external_id}`;
      const res = insertBlock.run(
        `fblk_${randomUUID()}`,
        row.source_uri ?? null,
        extKey,
        `forget:${trimmed.slice(0, 64)}`,
        now,
      );
      blockedAdded += res.changes;
      deleteItem.run(row.id);
    }

    return {
      items: matched.length,
      chunks: chunkRow.cnt,
      embeddings: embRow.cnt,
      blockedAdded,
    };
  }
}
