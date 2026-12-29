import { randomUUID } from "node:crypto";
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
import type { SqliteDatabase, SqliteStatement } from "./db.js";
import { containsHan, containsTerm, extractHanQueryTerms, type HanQueryTerm } from "./han-query.js";
import type { EmbeddingProvider } from "./l1-vector.js";
import { truncateUtf8 } from "./system-prompt-budget.js";
import { parseStringArray, sha256Hex } from "./utils.js";
import {
  CHAT_DOMAIN,
  type ChatPosition,
  findChatAnchorId,
  readChatWindow,
  rebuildAllChatWindows,
  rebuildChatWindows,
} from "./vault-chat-chunks.js";

const DEFAULT_CHUNK_CHARS = 800;
const DEFAULT_CHUNK_OVERLAP = 80;
const STAGE1_CANDIDATE_LIMIT = 200;
const RRF_K = 60;
/** Browser items carry `meta.visitCount`; other connectors leave it NULL (treated as 1). */
const VISIT_COUNT_COLUMN = "json_extract(i.meta_json, '$.visitCount') AS visit_count";
/** Relevance multiplier per log-visit: 3 visits ≈ ×1.16, 100 visits ≈ ×1.69. */
const VISIT_BOOST = 0.15;

/**
 * Final Stage-1 ordering: boosts often-revisited pages and keeps one hit per (domain, title),
 * so a site that reuses one title across many URLs cannot fill every slot. Chat windows are
 * never collapsed: their title is the conversation name, not the content.
 */
function rerankStage1(rows: CandidateChunkRow[], limit: number): CandidateChunkRow[] {
  const scored = rows
    .map((row, idx) => {
      const visits = Math.max(1, Number(row.visit_count ?? 1) || 1);
      const relevance = Math.max(0, -row.bm25_rank) * (1 + VISIT_BOOST * Math.log(visits));
      return { row, idx, visits, relevance };
    })
    .sort((a, b) => b.relevance - a.relevance || b.visits - a.visits || a.idx - b.idx);
  const seenTitles = new Set<string>();
  const out: CandidateChunkRow[] = [];
  for (const { row, relevance } of scored) {
    if (row.domain !== CHAT_DOMAIN) {
      const key = `${row.domain}\u0000${row.title.trim().toLowerCase()}`;
      if (seenTitles.has(key)) {
        continue;
      }
      seenTitles.add(key);
    }
    out.push({ ...row, bm25_rank: -relevance });
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}
/** Phrase trigrams overlap the words they span, so they count for less than a full word. */
const HAN_PHRASE_WEIGHT = 0.5;
/** Share of the question's word weight a chunk must contain; drops hits on one incidental word. */
const HAN_MIN_COVERAGE = 0.3;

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
  visit_count: number | null;
}

interface EmbeddingRow {
  chunk_id: string;
  vector: Uint8Array;
}

function normalizeForHash(title: string, rawText: string): string {
  return `${title.trim()}\n${rawText.replace(/\r\n/g, "\n").trim()}`;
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

/** One-time upgrade (tracked by `user_version`) from one chunk per chat message to windows. */
export function migrateChatChunks(db: SqliteDatabase): void {
  const isDone = (): boolean =>
    (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version >= 1;
  if (isDone()) {
    return;
  }
  const run = db.transaction(() => {
    rebuildAllChatWindows(db, {
      maxChars: DEFAULT_CHUNK_CHARS,
      splitText: (text) => chunkText(text, DEFAULT_CHUNK_CHARS, DEFAULT_CHUNK_OVERLAP),
    });
    db.exec("PRAGMA user_version = 1");
  });
  run();
}

/** Cuts `content` to `maxBytes` around the passage that covers the most query terms. */
export function buildSnippet(content: string, query: string, maxBytes: number): string {
  const text = content.replace(/\s+/g, " ").trim();
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const lower = text.toLowerCase();
  const terms = containsHan(query)
    ? extractHanQueryTerms(query).map((t) => t.text)
    : extractTrigramTokens(query).map((t) => t.toLowerCase());
  const span = Math.floor(maxBytes / 3);
  const lead = Math.floor(span / 4);
  let bestStart = 0;
  let bestCount = terms.filter((t) => lower.slice(0, span).includes(t)).length;
  for (const term of terms) {
    for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length)) {
      const start = Math.max(0, at - lead);
      const passage = lower.slice(start, start + span);
      const count = terms.filter((t) => passage.includes(t)).length;
      if (count > bestCount) {
        bestCount = count;
        bestStart = start;
      }
    }
  }
  return truncateUtf8(bestStart > 0 ? `…${text.slice(bestStart)}` : text, maxBytes);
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

export type PageCaptureCandidate = Pick<VaultItem, "id" | "sourceId" | "externalId" | "title"> & {
  sourceUri: string | null;
};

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
  private blockedUri?: SqliteStatement;
  private blockedKey?: SqliteStatement;
  private forgottenPage?: SqliteStatement;
  private liveItem?: SqliteStatement;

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
      this.blockedUri ??= this.db.prepare(
        "SELECT 1 FROM forget_blocklist WHERE source_uri = ? LIMIT 1",
      );
      if (this.blockedUri.get(sourceUri)) return true;
    }
    if (externalKey) {
      this.blockedKey ??= this.db.prepare(
        "SELECT 1 FROM forget_blocklist WHERE external_key = ? LIMIT 1",
      );
      if (this.blockedKey.get(externalKey)) return true;
    }
    return false;
  }

  /** Bookmarks first. Candidates still need live and forget checks at request time. */
  listPageCaptureCandidates(minVisits: number): PageCaptureCandidate[] {
    return this.db
      .prepare(
        `SELECT i.id, i.source_id AS sourceId, i.external_id AS externalId,
              i.source_uri AS sourceUri, i.title
       FROM l3_vault_items i JOIN l3_vault_sources s ON i.source_id = s.id
       WHERE s.status = 'active' AND (
         s.connector_kind = 'chromium_bookmarks' OR
         (s.connector_kind = 'chromium_history' AND
          CAST(json_extract(i.meta_json, '$.visitCount') AS INTEGER) >= ?))
       ORDER BY s.connector_kind, i.occurred_at DESC, i.id`,
      )
      .all(minVisits) as PageCaptureCandidate[];
  }

  /** Fragments share one HTTP resource. idx_l3_vault_deleted_uri keeps the
   * tombstone rechecks before each request, redirect and write off the full item table. */
  isUriForgotten(uri: string, sourceId: string, externalId: string): boolean {
    const base = uri.split("#", 1)[0] ?? uri;
    if (this.isBlocked(base, `${sourceId}:${externalId}`)) return true;
    this.forgottenPage ??= this.db.prepare(
      `SELECT 1 FROM forget_blocklist WHERE instr(source_uri, ? || '#') = 1
       UNION ALL
       SELECT 1 FROM l3_vault_items WHERE deleted_at IS NOT NULL AND
         (source_uri = ? OR instr(source_uri, ? || '#') = 1 OR (source_id = ? AND external_id = ?))
       LIMIT 1`,
    );
    return Boolean(this.forgottenPage.get(base, base, base, sourceId, externalId));
  }

  isItemLive(itemId: string): boolean {
    this.liveItem ??= this.db.prepare(
      "SELECT 1 FROM l3_vault_items WHERE id = ? AND deleted_at IS NULL",
    );
    return Boolean(this.liveItem.get(itemId));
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
        `SELECT id, content_hash, deleted_at, domain, occurred_at, rowid AS row_id
         FROM l3_vault_items
         WHERE source_id = ? AND external_id = ?`,
      )
      .get(input.sourceId, input.externalId) as
      | {
          id: string;
          content_hash: string;
          deleted_at: string | null;
          domain: string;
          occurred_at: string;
          row_id: number;
        }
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
    const isChat = input.domain === CHAT_DOMAIN;
    const chunkTexts = isChat
      ? []
      : chunkText(textForChunking, this.chunkChars, this.chunkOverlap);
    const itemId = existing?.id ?? `vitem_${randomUUID()}`;
    const isUpdate = Boolean(existing);

    let chunksToWrite = chunkTexts.map((content, idx) => ({
      id: `vchk_${randomUUID()}`,
      chunkIndex: idx,
      content,
      contentHash: sha256Hex(content),
      privacyTier: input.privacyTier,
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

      const touched: ChatPosition[] = [];
      if (existing?.domain === CHAT_DOMAIN) {
        touched.push({ occurredAt: existing.occurred_at, rowId: existing.row_id });
      }
      if (isChat) {
        const { row_id: rowId } = this.db
          .prepare("SELECT rowid AS row_id FROM l3_vault_items WHERE id = ?")
          .get(itemId) as { row_id: number };
        touched.push({ occurredAt, rowId });
      }
      if (touched.length > 0) {
        const rebuilt = this.rebuildChat(input.sourceId, touched);
        chunksToWrite = [
          ...chunksToWrite,
          ...rebuilt.map((chunk) => ({ ...chunk, chunkIndex: 0, tokenEst: 0 })),
        ];
      }
    });
    writeTx();

    let embeddedCount = 0;
    // Rebuilt chat windows can include a stricter tier than this message: pick a provider per tier.
    for (const tier of new Set(chunksToWrite.map((c) => c.privacyTier))) {
      const provider = this.resolveEmbeddingProviderForTier(tier);
      if (!provider) {
        continue;
      }
      try {
        embeddedCount += await this.embedChunks(
          chunksToWrite.filter((c) => c.privacyTier === tier),
          provider,
        );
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

  /**
   * Embeds live chunks that have no current vector (missing, other model/dims, or stale hash),
   * newest first, honouring the same per-tier provider rules as ingest. Stops on the first
   * provider error so an offline embedder never spins; FTS stays authoritative meanwhile.
   */
  async backfillEmbeddings(
    limit: number = 256,
    batchSize: number = 32,
  ): Promise<{ embedded: number; remaining: number }> {
    const tiers = (
      this.db.prepare("SELECT DISTINCT privacy_tier AS tier FROM l3_vault_chunks").all() as Array<{
        tier: PrivacyTier;
      }>
    ).map((r) => r.tier);
    const missingSql = `FROM l3_vault_chunks c
       JOIN l3_vault_items i ON i.id = c.item_id
       WHERE i.deleted_at IS NULL AND c.privacy_tier = ?
         AND NOT EXISTS (
           SELECT 1 FROM l3_vault_embeddings e
           WHERE e.chunk_id = c.id AND e.model = ? AND e.dims = ? AND e.content_hash = c.content_hash
         )`;
    let embedded = 0;
    let remaining = 0;
    let budget = Math.max(0, limit);
    let failed = false;
    for (const tier of tiers) {
      const provider = this.resolveEmbeddingProviderForTier(tier);
      if (!provider) {
        continue;
      }
      const params = [tier, provider.model, provider.dims];
      while (budget > 0 && !failed) {
        const take = Math.min(batchSize, budget);
        const batch = this.db
          .prepare(`SELECT c.id, c.content ${missingSql} ORDER BY c.occurred_at DESC LIMIT ?`)
          .all(...params, take) as Array<{ id: string; content: string }>;
        if (batch.length === 0) {
          break;
        }
        try {
          const n = await this.embedChunks(batch, provider);
          embedded += n;
          budget -= batch.length;
          if (n === 0) {
            break;
          }
        } catch {
          failed = true;
        }
      }
      remaining += (
        this.db.prepare(`SELECT COUNT(*) AS cnt ${missingSql}`).get(...params) as { cnt: number }
      ).cnt;
    }
    return { embedded, remaining };
  }

  private async embedChunks(
    chunks: Array<{ id: string; content: string }>,
    provider: EmbeddingProvider,
  ): Promise<number> {
    if (chunks.length === 0) {
      return 0;
    }
    const texts = chunks.map((c) => c.content);
    const vectors = provider.embedBatch
      ? await provider.embedBatch(texts, "RETRIEVAL_DOCUMENT")
      : await Promise.all(texts.map((t) => provider.embed(t, "RETRIEVAL_DOCUMENT")));
    const now = new Date().toISOString();
    // A chunk can be rebuilt or forgotten while its embedding is in flight: skip vanished ones.
    const insertVec = this.db.prepare(
      `INSERT OR REPLACE INTO l3_vault_embeddings
         (chunk_id, model, dims, quantization, content_hash, vector, updated_at)
       SELECT id, ?, ?, 'int8', content_hash, ?, ? FROM l3_vault_chunks WHERE id = ?`,
    );
    let embeddedCount = 0;
    const vecTx = this.db.transaction(() => {
      chunks.forEach((chunk, i) => {
        const vec = vectors[i];
        if (!vec || vec.length === 0) {
          return;
        }
        const q = quantizeToInt8(vec);
        const buf = Buffer.from(q.buffer, q.byteOffset, q.byteLength);
        embeddedCount += insertVec.run(provider.model, q.length, buf, now, chunk.id).changes;
      });
    });
    vecTx();
    return embeddedCount;
  }

  private rebuildChat(sourceId: string, positions: ChatPosition[]) {
    return rebuildChatWindows(this.db, sourceId, positions, {
      maxChars: this.chunkChars,
      splitText: (text) => chunkText(text, this.chunkChars, this.chunkOverlap),
    });
  }

  private buildFilter(
    tiers: PrivacyTier[],
    filter: Partial<VaultSearchFilter>,
  ): { where: string[]; params: unknown[] } {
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
    return { where, params };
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
    const { where, params } = this.buildFilter(tiers, filter);

    if (containsHan(query)) {
      const terms = extractHanQueryTerms(query);
      if (terms.length > 0) {
        return this.runHanStage1Query(terms, where, params, limit);
      }
    }

    const trigramTokens = extractTrigramTokens(query);
    if (trigramTokens.length > 0) {
      const ftsExpr = trigramTokens.map(escapeTrigramPhrase).join(" OR ");
      const sql = `
        SELECT c.id AS chunk_id, c.item_id, i.source_id, c.domain, i.title, c.content,
               i.source_uri, i.author, c.privacy_tier, c.occurred_at, ${VISIT_COUNT_COLUMN},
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
             i.source_uri, i.author, c.privacy_tier, c.occurred_at, ${VISIT_COUNT_COLUMN},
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
   * Stage 1 for Chinese queries. Terms of 3+ chars use the trigram index; two-char words, which the
   * index cannot match, use one filtered scan. Both sets are then ranked together by IDF.
   */
  private runHanStage1Query(
    terms: HanQueryTerm[],
    where: string[],
    params: unknown[],
    limit: number,
  ): { rows: CandidateChunkRow[]; usedFallbackLike: boolean } {
    const whereSql = where.join(" AND ");
    const columns = `c.id AS chunk_id, c.item_id, i.source_id, c.domain, i.title, c.content,
             i.source_uri, i.author, c.privacy_tier, c.occurred_at, ${VISIT_COUNT_COLUMN}`;
    const longTerms = terms.filter((t) => t.text.length >= 3);
    const shortTerms = terms.filter((t) => t.text.length < 3);
    const documentFrequency = new Map<string, number>();
    const candidates = new Map<string, CandidateChunkRow>();

    if (longTerms.length > 0) {
      const countStmt = this.db.prepare(
        "SELECT COUNT(*) AS n FROM l3_vault_chunks_fts WHERE l3_vault_chunks_fts MATCH ?",
      );
      for (const term of longTerms) {
        const { n } = countStmt.get(escapeTrigramPhrase(term.text)) as { n: number };
        documentFrequency.set(term.text, n);
      }
      const rows = this.db
        .prepare(
          `SELECT ${columns}, bm25(l3_vault_chunks_fts) AS bm25_rank
           FROM l3_vault_chunks_fts
           JOIN l3_vault_chunks c ON c.rowid = l3_vault_chunks_fts.rowid
           JOIN l3_vault_items i ON i.id = c.item_id
           WHERE l3_vault_chunks_fts MATCH ? AND ${whereSql}
           ORDER BY bm25_rank ASC, c.occurred_at DESC
           LIMIT ?`,
        )
        .all(
          longTerms.map((t) => escapeTrigramPhrase(t.text)).join(" OR "),
          ...params,
          STAGE1_CANDIDATE_LIMIT,
        ) as CandidateChunkRow[];
      for (const row of rows) {
        candidates.set(row.chunk_id, row);
      }
    }
    const usedFallbackLike = candidates.size === 0;

    const { n: totalChunks } = this.db
      .prepare("SELECT COUNT(*) AS n FROM l3_vault_chunks")
      .get() as { n: number };
    const idf = (term: string): number => {
      const df = Math.min(totalChunks, documentFrequency.get(term) ?? 0);
      return Math.log(1 + (totalChunks - df + 0.5) / (df + 0.5));
    };

    if (shortTerms.length > 0) {
      const likeTerms = shortTerms.map((t) => `%${escapeLike(t.text)}%`);
      const matched = this.db
        .prepare(
          `SELECT c.rowid AS row_id, c.occurred_at,
                  ${shortTerms.map((_, idx) => `c.content LIKE ? ESCAPE '\\' AS t${idx}`).join(", ")}
           FROM l3_vault_chunks c
           JOIN l3_vault_items i ON i.id = c.item_id
           WHERE ${whereSql}
             AND (${shortTerms.map(() => "c.content LIKE ? ESCAPE '\\'").join(" OR ")})`,
        )
        .all(...likeTerms, ...params, ...likeTerms) as Array<
        { row_id: number; occurred_at: string } & Record<string, number | string>
      >;
      shortTerms.forEach((term, idx) => {
        documentFrequency.set(term.text, matched.filter((row) => row[`t${idx}`] === 1).length);
      });
      const shortIdf = shortTerms.map((term) => idf(term.text));
      const best = matched
        .map((row) => ({
          rowId: row.row_id,
          occurredAt: row.occurred_at,
          score: shortIdf.reduce((sum, w, idx) => sum + (row[`t${idx}`] === 1 ? w : 0), 0),
        }))
        .sort((a, b) => b.score - a.score || b.occurredAt.localeCompare(a.occurredAt))
        .slice(0, STAGE1_CANDIDATE_LIMIT);
      if (best.length > 0) {
        const rows = this.db
          .prepare(
            `SELECT ${columns}, 0 AS bm25_rank
             FROM l3_vault_chunks c
             JOIN l3_vault_items i ON i.id = c.item_id
             WHERE c.rowid IN (${best.map(() => "?").join(", ")})`,
          )
          .all(...best.map((b) => b.rowId)) as CandidateChunkRow[];
        for (const row of rows) {
          candidates.set(row.chunk_id, row);
        }
      }
    }

    const weighted = terms.map((term) => ({ ...term, weight: idf(term.text) }));
    const totalWordWeight = weighted.reduce(
      (sum, t) => sum + (t.kind === "word" ? t.weight : 0),
      0,
    );
    const rows = [...candidates.values()]
      .map((row) => {
        const text = row.content.toLowerCase();
        let wordWeight = 0;
        let phraseWeight = 0;
        for (const term of weighted) {
          if (!containsTerm(text, term.text)) {
            continue;
          }
          if (term.kind === "word") {
            wordWeight += term.weight;
          } else {
            phraseWeight += term.weight;
          }
        }
        return { row, wordWeight, score: wordWeight + HAN_PHRASE_WEIGHT * phraseWeight };
      })
      .filter((c) => c.wordWeight > 0 && c.wordWeight >= HAN_MIN_COVERAGE * totalWordWeight)
      .sort((a, b) => b.score - a.score || b.row.occurred_at.localeCompare(a.row.occurred_at))
      .slice(0, limit)
      // Same sign convention as bm25(): more negative is better.
      .map((c) => ({ ...c.row, bm25_rank: -c.score }));
    return { rows, usedFallbackLike };
  }

  /**
   * Synchronous lexical-only search (used by PredictivePrefetcher under 40ms budget).
   */
  searchFtsSync(query: string, filter?: Partial<VaultSearchFilter>): VaultSearchHit[] {
    const maxTier: PrivacyTier = filter?.maxPrivacyTier ?? "personal_cloud_ok";
    const limit = Math.min(50, Math.max(1, filter?.limit ?? 5));
    const tiers = allowedTiersUpTo(maxTier);
    const { rows: pool } = this.runStage1Query(query, tiers, filter ?? {}, Math.max(50, limit * 10));
    const rows = rerankStage1(pool, limit);
    return rows.map((row) => ({
      chunkId: row.chunk_id,
      itemId: row.item_id,
      sourceId: row.source_id,
      domain: row.domain as VaultDomain,
      title: row.title,
      snippet: buildSnippet(row.content, query, 240),
      sourceUri: row.source_uri ?? undefined,
      author: row.domain === CHAT_DOMAIN ? undefined : (row.author ?? undefined),
      privacyTier: row.privacy_tier as PrivacyTier,
      occurredAt: row.occurred_at,
      score: Math.max(0.01, 1 + Math.max(0, -row.bm25_rank)),
    }));
  }

  /** Similarity ranks (1 = closest) of the text candidates that have a vector. */
  private async rankByVector(
    query: string,
    maxTier: PrivacyTier,
    candidates: CandidateChunkRow[],
  ): Promise<Map<string, number>> {
    const provider = this.resolveQueryEmbeddingProvider(maxTier);
    if (!provider || candidates.length === 0) {
      return new Map();
    }
    const rows = this.db
      .prepare(
        `SELECT chunk_id, vector
         FROM l3_vault_embeddings
         WHERE model = ? AND dims = ? AND quantization = 'int8'
           AND chunk_id IN (${candidates.map(() => "?").join(", ")})`,
      )
      .all(provider.model, provider.dims, ...candidates.map((c) => c.chunk_id)) as EmbeddingRow[];
    if (rows.length === 0) {
      return new Map();
    }
    try {
      const queryVec = quantizeToInt8(await provider.embed(query, "RETRIEVAL_QUERY"));
      return new Map(
        rows
          .map((row) => ({
            chunkId: row.chunk_id,
            similarity: int8DotProduct(queryVec, blobToInt8View(row.vector)),
          }))
          .sort((a, b) => b.similarity - a.similarity)
          .map(({ chunkId }, idx) => [chunkId, idx + 1]),
      );
    } catch {
      return new Map(); // Non-fatal: fall back to text rank order.
    }
  }

  async search(query: string, filter?: Partial<VaultSearchFilter>): Promise<VaultSearchResult> {
    const maxTier: PrivacyTier = filter?.maxPrivacyTier ?? "personal_cloud_ok";
    const limit = Math.min(50, Math.max(1, filter?.limit ?? 10));
    const allowedTiers = allowedTiersUpTo(maxTier);

    const stage1 = this.runStage1Query(query, allowedTiers, filter ?? {}, STAGE1_CANDIDATE_LIMIT);
    const candidates = rerankStage1(stage1.rows, STAGE1_CANDIDATE_LIMIT);
    const { usedFallbackLike } = stage1;

    let redactedLocalOnlyCount = 0;
    if (PRIVACY_TIER_RANK[maxTier] < PRIVACY_TIER_RANK.local_only_sensitive) {
      const hidden = this.runStage1Query(query, ["local_only_sensitive"], filter ?? {}, 50);
      redactedLocalOnlyCount = hidden.rows.length;
    }

    const vectorRanks = await this.rankByVector(query, maxTier, candidates);
    const merged = candidates
      .map((row, idx) => {
        const vecRank = vectorRanks.get(row.chunk_id);
        const score =
          1 / (RRF_K + idx + 1) + (vecRank === undefined ? 0 : 1 / (RRF_K + vecRank));
        return { row, score };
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
        snippet: buildSnippet(row.content, query, 320),
        sourceUri: row.source_uri ?? undefined,
        author: row.domain === CHAT_DOMAIN ? undefined : (row.author ?? undefined),
        privacyTier: row.privacy_tier as PrivacyTier,
        occurredAt: row.occurred_at,
        score: Math.round(score * 10000) / 10000,
      })),
      redactedLocalOnlyCount,
      usedVectorRerank: vectorRanks.size > 0,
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
                occurred_at, ingested_at, updated_at, expires_at, deleted_at, rowid AS row_id
         FROM l3_vault_items
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(itemId) as (ItemRow & { row_id: number }) | undefined;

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

    const chatText =
      row.domain === CHAT_DOMAIN
        ? readChatWindow(
            this.db,
            row.source_id,
            { occurredAt: row.occurred_at, rowId: row.row_id },
            tier,
          )
        : undefined;
    const fullBuf = Buffer.from(chatText ?? row.raw_text, "utf8");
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
        `SELECT id, source_id, external_id, source_uri, domain, occurred_at, rowid AS row_id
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
      domain: string;
      occurred_at: string;
      row_id: number;
    }>;

    if (matched.length === 0) {
      return { items: 0, chunks: 0, embeddings: 0, blockedAdded: 0 };
    }

    // Forgotten chat text sits in the window's first message's chunks: count and rebuild those too.
    const chatPositions = new Map<string, ChatPosition[]>();
    const chunkOwners = new Set(matched.map((m) => m.id));
    for (const row of matched) {
      if (row.domain !== CHAT_DOMAIN) {
        continue;
      }
      const position = { occurredAt: row.occurred_at, rowId: row.row_id };
      const positions = chatPositions.get(row.source_id) ?? [];
      positions.push(position);
      chatPositions.set(row.source_id, positions);
      const anchorId = findChatAnchorId(this.db, row.source_id, position);
      if (anchorId) {
        chunkOwners.add(anchorId);
      }
    }
    const ids = [...chunkOwners];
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
    for (const [sourceId, positions] of chatPositions) {
      this.rebuildChat(sourceId, positions);
    }

    return {
      items: matched.length,
      chunks: chunkRow.cnt,
      embeddings: embRow.cnt,
      blockedAdded,
    };
  }
}
