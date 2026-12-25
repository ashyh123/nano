import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

export const DEFAULT_EMBEDDING_DIMS = 1024;
export const DEFAULT_GEMINI_EMBEDDING_MODEL = "gemini-embedding-001";
export const DEFAULT_OPENAI_COMPAT_EMBEDDING_MODEL = "text-embedding-3-small";
export const GEMINI_BATCH_EMBED_MAX_ITEMS = 50;
export const OPENAI_COMPAT_BATCH_EMBED_MAX_ITEMS = 64;
export const DEFAULT_QUERY_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_QUERY_CACHE_TTL_MS = 10 * 60 * 1000;

export type EmbeddingTaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";
export type L1VectorEntityType = "narrative" | "topic" | "slot";

export interface EmbeddingProvider {
  readonly model: string;
  readonly dims: number;
  embed(text: string, taskType?: EmbeddingTaskType): Promise<Float32Array>;
  embedBatch?(texts: string[], taskType?: EmbeddingTaskType): Promise<Float32Array[]>;
}

export interface VectorSearchHit {
  entityType: L1VectorEntityType;
  entityId: string;
  entityKey: string;
  similarity: number;
}

export interface VectorSearchOptions {
  entityTypes?: L1VectorEntityType[];
  limit?: number;
  minSimilarity?: number;
}

export interface VectorStoreStats {
  vec0Available: boolean;
  providerModel: string | null;
  dims: number;
  indexedCount: number;
}

export function normalizeL2(vec: Float32Array): Float32Array {
  const out = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i] ?? 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm === 0) {
    return out;
  }
  for (let i = 0; i < vec.length; i++) {
    out[i] = (vec[i] ?? 0) / norm;
  }
  return out;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom === 0) {
    return 0;
  }
  return dot / denom;
}

export interface GeminiEmbeddingProviderOptions {
  model?: string;
  dims?: number;
  timeoutMs?: number;
}

interface GeminiEmbedResponse {
  embedding?: {
    values?: unknown;
  };
}

interface GeminiBatchEmbedResponse {
  embeddings?: Array<{
    values?: unknown;
  }>;
}

function parseEmbeddingValues(rawValues: unknown, expectedDims: number): Float32Array {
  if (!Array.isArray(rawValues) || rawValues.length !== expectedDims) {
    const actual = Array.isArray(rawValues) ? rawValues.length : "invalid";
    throw new Error(
      `Gemini embedding returned unexpected dimensions (expected ${expectedDims}, got ${actual})`,
    );
  }

  const vec = new Float32Array(expectedDims);
  for (let i = 0; i < expectedDims; i++) {
    const v = rawValues[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`Gemini embedding contained non-numeric value at index ${i}`);
    }
    vec[i] = v;
  }

  return normalizeL2(vec);
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dims: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly apiKey: string,
    options?: GeminiEmbeddingProviderOptions,
  ) {
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      throw new Error("Gemini API key must not be empty");
    }
    this.apiKey = trimmedKey;
    this.model = options?.model?.trim() || DEFAULT_GEMINI_EMBEDDING_MODEL;
    this.dims = options?.dims ?? DEFAULT_EMBEDDING_DIMS;
    this.timeoutMs = options?.timeoutMs ?? 5_000;
  }

  async embed(
    text: string,
    taskType: EmbeddingTaskType = "RETRIEVAL_DOCUMENT",
  ): Promise<Float32Array> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:embedContent`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.apiKey,
      },
      body: JSON.stringify({
        model: `models/${this.model}`,
        content: { parts: [{ text }] },
        taskType,
        outputDimensionality: this.dims,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      throw new Error(`Gemini embedding request failed with HTTP ${response.status}`);
    }

    const payload = (await response.json()) as GeminiEmbedResponse;
    return parseEmbeddingValues(payload?.embedding?.values, this.dims);
  }

  async embedBatch(
    texts: string[],
    taskType: EmbeddingTaskType = "RETRIEVAL_DOCUMENT",
  ): Promise<Float32Array[]> {
    if (texts.length === 0) {
      return [];
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:batchEmbedContents`;
    const results: Float32Array[] = [];

    for (let offset = 0; offset < texts.length; offset += GEMINI_BATCH_EMBED_MAX_ITEMS) {
      const chunk = texts.slice(offset, offset + GEMINI_BATCH_EMBED_MAX_ITEMS);
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body: JSON.stringify({
          requests: chunk.map((text) => ({
            model: `models/${this.model}`,
            content: { parts: [{ text }] },
            taskType,
            outputDimensionality: this.dims,
          })),
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Gemini batch embedding request failed with HTTP ${response.status}`);
      }

      const payload = (await response.json()) as GeminiBatchEmbedResponse;
      const embeddings = payload?.embeddings;
      if (!Array.isArray(embeddings) || embeddings.length !== chunk.length) {
        const actual = Array.isArray(embeddings) ? embeddings.length : "invalid";
        throw new Error(
          `Gemini batch embedding returned unexpected count (expected ${chunk.length}, got ${actual})`,
        );
      }

      for (const item of embeddings) {
        results.push(parseEmbeddingValues(item?.values, this.dims));
      }
    }

    return results;
  }
}

export interface OpenAiCompatEmbeddingProviderOptions {
  baseUrl: string;
  model?: string;
  dimensions?: number;
  apiKey?: string;
  timeoutMs?: number;
}

interface OpenAiCompatEmbeddingsResponse {
  data?: Array<{
    embedding?: unknown;
    index?: number;
  }>;
}

function resolveOpenAiEmbeddingsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("OpenAI-compatible embedding baseUrl must not be empty");
  }
  if (trimmed.endsWith("/embeddings")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/embeddings`;
  }
  return `${trimmed}/v1/embeddings`;
}

function fitAndNormalizeVector(rawValues: unknown, targetDims: number): Float32Array {
  if (!Array.isArray(rawValues) || rawValues.length === 0) {
    throw new Error("OpenAI-compatible embedding returned empty or invalid vector");
  }
  const vec = new Float32Array(targetDims);
  const copyLen = Math.min(rawValues.length, targetDims);
  for (let i = 0; i < copyLen; i++) {
    const v = rawValues[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`OpenAI-compatible embedding contained non-numeric value at index ${i}`);
    }
    vec[i] = v;
  }
  return normalizeL2(vec);
}

/**
 * Local OpenAI-compatible embedding provider (e.g., `mlx-embeddings`, Ollama `/v1/embeddings`).
 * Applies Matryoshka truncate or zero-pad to `dimensions` followed by L2 normalization.
 */
export class OpenAiCompatEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dims: number;
  private readonly endpointUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;

  constructor(options: OpenAiCompatEmbeddingProviderOptions) {
    this.endpointUrl = resolveOpenAiEmbeddingsUrl(options.baseUrl);
    this.model = options.model?.trim() || DEFAULT_OPENAI_COMPAT_EMBEDDING_MODEL;
    const dims = options.dimensions ?? DEFAULT_EMBEDDING_DIMS;
    if (!Number.isInteger(dims) || dims <= 0) {
      throw new Error(`OpenAI-compatible embedding dimensions must be positive (got ${dims})`);
    }
    this.dims = dims;
    const trimmedKey = options.apiKey?.trim();
    this.apiKey = trimmedKey || undefined;
    this.timeoutMs = options.timeoutMs ?? 5_000;
  }

  async embed(text: string, taskType?: EmbeddingTaskType): Promise<Float32Array> {
    const vectors = await this.embedBatch([text], taskType);
    const first = vectors[0];
    if (!first) {
      throw new Error("OpenAI-compatible embedding returned no vector");
    }
    return first;
  }

  async embedBatch(texts: string[], _taskType?: EmbeddingTaskType): Promise<Float32Array[]> {
    if (texts.length === 0) {
      return [];
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const results: Float32Array[] = [];
    for (let offset = 0; offset < texts.length; offset += OPENAI_COMPAT_BATCH_EMBED_MAX_ITEMS) {
      const chunk = texts.slice(offset, offset + OPENAI_COMPAT_BATCH_EMBED_MAX_ITEMS);
      const response = await fetch(this.endpointUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.model,
          input: chunk,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`OpenAI-compatible embedding request failed with HTTP ${response.status}`);
      }

      const payload = (await response.json()) as OpenAiCompatEmbeddingsResponse;
      const data = payload?.data;
      if (!Array.isArray(data) || data.length !== chunk.length) {
        const actual = Array.isArray(data) ? data.length : "invalid";
        throw new Error(
          `OpenAI-compatible embedding returned unexpected count (expected ${chunk.length}, got ${actual})`,
        );
      }

      const ordered = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      for (const item of ordered) {
        results.push(fitAndNormalizeVector(item?.embedding, this.dims));
      }
    }

    return results;
  }
}

export function createEmbeddingProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingProvider | null {
  if (env.PA_EMBEDDING_DISABLED === "1") {
    return null;
  }
  const localUrl = env.PA_LOCAL_EMBEDDING_URL?.trim();
  if (localUrl) {
    const rawDims = env.PA_LOCAL_EMBEDDING_DIMS?.trim();
    const parsedDims = rawDims ? Number.parseInt(rawDims, 10) : NaN;
    const dimensions =
      Number.isInteger(parsedDims) && parsedDims > 0 ? parsedDims : DEFAULT_EMBEDDING_DIMS;
    return new OpenAiCompatEmbeddingProvider({
      baseUrl: localUrl,
      model: env.PA_LOCAL_EMBEDDING_MODEL?.trim() || DEFAULT_OPENAI_COMPAT_EMBEDDING_MODEL,
      dimensions,
      apiKey: env.PA_LOCAL_EMBEDDING_API_KEY?.trim() || undefined,
    });
  }
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return null;
  }
  const model = env.PA_EMBEDDING_MODEL?.trim() || DEFAULT_GEMINI_EMBEDDING_MODEL;
  return new GeminiEmbeddingProvider(apiKey, {
    model,
    dims: DEFAULT_EMBEDDING_DIMS,
  });
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeEntityKey(entityType: L1VectorEntityType, entityId: string): string {
  return `${entityType}:${entityId}`;
}

function parseEntityKey(
  entityKey: string,
): { entityType: L1VectorEntityType; entityId: string } | null {
  const sepIdx = entityKey.indexOf(":");
  if (sepIdx <= 0) {
    return null;
  }
  const type = entityKey.slice(0, sepIdx);
  if (type !== "narrative" && type !== "topic" && type !== "slot") {
    return null;
  }
  return {
    entityType: type,
    entityId: entityKey.slice(sepIdx + 1),
  };
}

function bufferToFloat32Array(buf: Buffer): Float32Array {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return new Float32Array(copy.buffer);
}

function float32ArrayToBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function probeVec0(db: Database.Database): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'l1_semantic_vec'")
      .get() as { name: string } | undefined;
    if (!row) {
      return false;
    }
    db.prepare("SELECT entity_key FROM l1_semantic_vec LIMIT 1").get();
    return true;
  } catch {
    return false;
  }
}

export interface L1VectorStoreOptions {
  forceDisableVec0?: boolean;
  queryCacheMaxEntries?: number;
  queryCacheTtlMs?: number;
}

export interface VectorUpsertItem {
  entityType: L1VectorEntityType;
  entityId: string;
  text: string;
}

interface QueryCacheEntry {
  vector: Float32Array;
  cachedAt: number;
}

export class L1VectorStore {
  readonly vec0Available: boolean;
  private readonly queryCache = new Map<string, QueryCacheEntry>();
  private readonly queryCacheMaxEntries: number;
  private readonly queryCacheTtlMs: number;

  constructor(
    private readonly db: Database.Database,
    private readonly provider: EmbeddingProvider | null,
    options?: L1VectorStoreOptions,
  ) {
    this.vec0Available = options?.forceDisableVec0 ? false : probeVec0(db);
    this.queryCacheMaxEntries = options?.queryCacheMaxEntries ?? DEFAULT_QUERY_CACHE_MAX_ENTRIES;
    this.queryCacheTtlMs = options?.queryCacheTtlMs ?? DEFAULT_QUERY_CACHE_TTL_MS;
  }

  get hasProvider(): boolean {
    return this.provider !== null;
  }

  private getCachedQueryEmbedding(key: string): Float32Array | null {
    if (this.queryCacheMaxEntries <= 0 || this.queryCacheTtlMs <= 0) {
      return null;
    }
    const entry = this.queryCache.get(key);
    if (!entry) {
      return null;
    }
    if (Date.now() - entry.cachedAt >= this.queryCacheTtlMs) {
      this.queryCache.delete(key);
      return null;
    }
    // Refresh LRU order
    this.queryCache.delete(key);
    this.queryCache.set(key, entry);
    return entry.vector;
  }

  private setCachedQueryEmbedding(key: string, vector: Float32Array): void {
    if (this.queryCacheMaxEntries <= 0 || this.queryCacheTtlMs <= 0) {
      return;
    }
    if (this.queryCache.has(key)) {
      this.queryCache.delete(key);
    }
    this.queryCache.set(key, { vector, cachedAt: Date.now() });
    while (this.queryCache.size > this.queryCacheMaxEntries) {
      const oldestKey = this.queryCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.queryCache.delete(oldestKey);
    }
  }

  private persistEmbeddings(
    records: Array<{
      entityType: L1VectorEntityType;
      entityId: string;
      contentHash: string;
      vector: Float32Array;
    }>,
  ): void {
    if (!this.provider || records.length === 0) {
      return;
    }
    const model = this.provider.model;
    const dims = this.provider.dims;
    const updatedAt = new Date().toISOString();

    const persist = this.db.transaction(() => {
      const upsertStmt = this.db.prepare(
        `INSERT INTO l1_embeddings (entity_type, entity_id, model, dims, content_hash, vector, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(entity_type, entity_id) DO UPDATE SET
           model = excluded.model,
           dims = excluded.dims,
           content_hash = excluded.content_hash,
           vector = excluded.vector,
           updated_at = excluded.updated_at`,
      );
      const delVecStmt = this.vec0Available
        ? this.db.prepare("DELETE FROM l1_semantic_vec WHERE entity_key = ?")
        : null;
      const insVecStmt = this.vec0Available
        ? this.db.prepare("INSERT INTO l1_semantic_vec (entity_key, embedding) VALUES (?, ?)")
        : null;

      for (const rec of records) {
        const blob = float32ArrayToBuffer(rec.vector);
        upsertStmt.run(rec.entityType, rec.entityId, model, dims, rec.contentHash, blob, updatedAt);
        if (delVecStmt && insVecStmt && rec.vector.length === DEFAULT_EMBEDDING_DIMS) {
          const entityKey = makeEntityKey(rec.entityType, rec.entityId);
          delVecStmt.run(entityKey);
          insVecStmt.run(entityKey, blob);
        }
      }
    });

    persist();
  }

  filterStale(
    items: VectorUpsertItem[],
    limit?: number,
  ): Array<{
    entityType: L1VectorEntityType;
    entityId: string;
    text: string;
    contentHash: string;
  }> {
    if (!this.provider || items.length === 0 || (limit !== undefined && limit <= 0)) {
      return [];
    }
    const selectStmt = this.db.prepare(
      `SELECT model, dims, content_hash
       FROM l1_embeddings
       WHERE entity_type = ? AND entity_id = ?`,
    );
    const stale: Array<{
      entityType: L1VectorEntityType;
      entityId: string;
      text: string;
      contentHash: string;
    }> = [];

    for (const item of items) {
      if (limit !== undefined && stale.length >= limit) {
        break;
      }
      const trimmed = item.text.trim();
      if (!trimmed) {
        continue;
      }
      const contentHash = sha256Hex(trimmed);
      const existing = selectStmt.get(item.entityType, item.entityId) as
        | { model: string; dims: number; content_hash: string }
        | undefined;
      if (
        existing &&
        existing.model === this.provider.model &&
        existing.dims === this.provider.dims &&
        existing.content_hash === contentHash
      ) {
        continue;
      }
      stale.push({
        entityType: item.entityType,
        entityId: item.entityId,
        text: trimmed,
        contentHash,
      });
    }

    return stale;
  }

  async upsertMany(
    items: VectorUpsertItem[],
    options?: { limit?: number },
  ): Promise<Array<{ entityType: L1VectorEntityType; entityId: string }>> {
    if (!this.provider || items.length === 0) {
      return [];
    }
    const stale = this.filterStale(items, options?.limit);
    if (stale.length === 0) {
      return [];
    }

    const updated: Array<{ entityType: L1VectorEntityType; entityId: string }> = [];
    const provider = this.provider;

    for (let offset = 0; offset < stale.length; offset += GEMINI_BATCH_EMBED_MAX_ITEMS) {
      const chunk = stale.slice(offset, offset + GEMINI_BATCH_EMBED_MAX_ITEMS);
      let vectors: Float32Array[] | null = null;

      if (typeof provider.embedBatch === "function") {
        try {
          const batchResult = await provider.embedBatch(
            chunk.map((c) => c.text),
            "RETRIEVAL_DOCUMENT",
          );
          if (batchResult.length === chunk.length) {
            vectors = batchResult.map((v) => normalizeL2(v));
          }
        } catch {
          vectors = null;
        }
      }

      if (!vectors) {
        vectors = [];
        for (const item of chunk) {
          vectors.push(normalizeL2(await provider.embed(item.text, "RETRIEVAL_DOCUMENT")));
        }
      }

      const records = chunk.map((item, idx) => ({
        entityType: item.entityType,
        entityId: item.entityId,
        contentHash: item.contentHash,
        vector: vectors[idx] as Float32Array,
      }));
      this.persistEmbeddings(records);

      for (const item of chunk) {
        updated.push({ entityType: item.entityType, entityId: item.entityId });
      }
    }

    return updated;
  }

  async upsert(entityType: L1VectorEntityType, entityId: string, text: string): Promise<boolean> {
    if (!this.provider) {
      return false;
    }
    const stale = this.filterStale([{ entityType, entityId, text }], 1);
    const target = stale[0];
    if (!target) {
      return false;
    }

    const rawVec = await this.provider.embed(target.text, "RETRIEVAL_DOCUMENT");
    const vec = normalizeL2(rawVec);
    this.persistEmbeddings([
      {
        entityType: target.entityType,
        entityId: target.entityId,
        contentHash: target.contentHash,
        vector: vec,
      },
    ]);
    return true;
  }

  delete(entityType: L1VectorEntityType, entityId: string): void {
    const run = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM l1_embeddings WHERE entity_type = ? AND entity_id = ?")
        .run(entityType, entityId);
      if (this.vec0Available) {
        this.db
          .prepare("DELETE FROM l1_semantic_vec WHERE entity_key = ?")
          .run(makeEntityKey(entityType, entityId));
      }
    });
    run();
  }

  deleteMany(entityType: L1VectorEntityType, entityIds: string[]): void {
    if (entityIds.length === 0) {
      return;
    }
    const run = this.db.transaction(() => {
      const delEmbed = this.db.prepare(
        "DELETE FROM l1_embeddings WHERE entity_type = ? AND entity_id = ?",
      );
      const delVec = this.vec0Available
        ? this.db.prepare("DELETE FROM l1_semantic_vec WHERE entity_key = ?")
        : null;
      for (const id of entityIds) {
        delEmbed.run(entityType, id);
        if (delVec) {
          delVec.run(makeEntityKey(entityType, id));
        }
      }
    });
    run();
  }

  clearByType(entityType: L1VectorEntityType): void {
    const run = this.db.transaction(() => {
      if (this.vec0Available) {
        const rows = this.db
          .prepare("SELECT entity_id FROM l1_embeddings WHERE entity_type = ?")
          .all(entityType) as Array<{ entity_id: string }>;
        const delVec = this.db.prepare("DELETE FROM l1_semantic_vec WHERE entity_key = ?");
        for (const row of rows) {
          delVec.run(makeEntityKey(entityType, row.entity_id));
        }
      }
      this.db.prepare("DELETE FROM l1_embeddings WHERE entity_type = ?").run(entityType);
    });
    run();
  }

  async search(queryText: string, options?: VectorSearchOptions): Promise<VectorSearchHit[]> {
    if (!this.provider) {
      return [];
    }
    const trimmed = queryText.trim();
    if (!trimmed || trimmed === "*") {
      return [];
    }
    const entityTypes = options?.entityTypes;
    if (entityTypes && entityTypes.length === 0) {
      return [];
    }

    const limit = Math.max(1, options?.limit ?? 10);
    const minSimilarity = options?.minSimilarity ?? 0;
    const typeFilter = entityTypes ? new Set(entityTypes) : null;

    const cacheKey = `${this.provider.model}:${this.provider.dims}:${trimmed}`;
    let qVec = this.getCachedQueryEmbedding(cacheKey);
    if (!qVec) {
      qVec = normalizeL2(await this.provider.embed(trimmed, "RETRIEVAL_QUERY"));
      this.setCachedQueryEmbedding(cacheKey, qVec);
    }

    if (this.vec0Available && qVec.length === DEFAULT_EMBEDDING_DIMS) {
      const fetchK = Math.min(Math.max(limit * 6, 50), 1000);
      const qBuf = float32ArrayToBuffer(qVec);
      const rows = this.db
        .prepare(
          `SELECT entity_key, distance
           FROM l1_semantic_vec
           WHERE embedding MATCH ? AND k = ?
           ORDER BY distance ASC`,
        )
        .all(qBuf, fetchK) as Array<{ entity_key: string; distance: number }>;

      const hits: VectorSearchHit[] = [];
      for (const row of rows) {
        const parsed = parseEntityKey(row.entity_key);
        if (!parsed) {
          continue;
        }
        if (typeFilter && !typeFilter.has(parsed.entityType)) {
          continue;
        }
        const similarity = 1 - row.distance;
        if (similarity < minSimilarity) {
          continue;
        }
        hits.push({
          entityType: parsed.entityType,
          entityId: parsed.entityId,
          entityKey: row.entity_key,
          similarity,
        });
        if (hits.length >= limit) {
          break;
        }
      }
      return hits;
    }

    let rows: Array<{ entity_type: string; entity_id: string; vector: Buffer }>;
    if (entityTypes) {
      const placeholders = entityTypes.map(() => "?").join(", ");
      rows = this.db
        .prepare(
          `SELECT entity_type, entity_id, vector
           FROM l1_embeddings
           WHERE dims = ? AND entity_type IN (${placeholders})`,
        )
        .all(qVec.length, ...entityTypes) as Array<{
        entity_type: string;
        entity_id: string;
        vector: Buffer;
      }>;
    } else {
      rows = this.db
        .prepare(
          `SELECT entity_type, entity_id, vector
           FROM l1_embeddings
           WHERE dims = ?`,
        )
        .all(qVec.length) as Array<{
        entity_type: string;
        entity_id: string;
        vector: Buffer;
      }>;
    }

    const hits: VectorSearchHit[] = [];
    for (const row of rows) {
      const entityType = row.entity_type;
      if (entityType !== "narrative" && entityType !== "topic" && entityType !== "slot") {
        continue;
      }
      const vec = bufferToFloat32Array(row.vector);
      const similarity = cosineSimilarity(qVec, vec);
      if (similarity < minSimilarity) {
        continue;
      }
      hits.push({
        entityType,
        entityId: row.entity_id,
        entityKey: makeEntityKey(entityType, row.entity_id),
        similarity,
      });
    }

    hits.sort((a, b) => b.similarity - a.similarity);
    return hits.slice(0, limit);
  }

  stats(): VectorStoreStats {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM l1_embeddings").get() as {
      cnt: number;
    };
    return {
      vec0Available: this.vec0Available,
      providerModel: this.provider?.model ?? null,
      dims: this.provider?.dims ?? DEFAULT_EMBEDDING_DIMS,
      indexedCount: row.cnt,
    };
  }
}

export interface FuseRrfOptions {
  k?: number;
  ftsWeight?: number;
  vecWeight?: number;
}

export function fuseRrf<T extends { id: string }>(
  ftsItems: T[],
  vecHits: Array<{ id: string; similarity: number }>,
  opts?: FuseRrfOptions,
): Map<string, number> {
  const k = opts?.k ?? 60;
  const ftsWeight = opts?.ftsWeight ?? 1.0;
  const vecWeight = opts?.vecWeight ?? 1.2;
  const scores = new Map<string, number>();

  for (let i = 0; i < ftsItems.length; i++) {
    const item = ftsItems[i];
    if (!item) {
      continue;
    }
    const prev = scores.get(item.id) ?? 0;
    scores.set(item.id, prev + ftsWeight / (k + i + 1));
  }

  for (let j = 0; j < vecHits.length; j++) {
    const hit = vecHits[j];
    if (!hit) {
      continue;
    }
    const prev = scores.get(hit.id) ?? 0;
    scores.set(hit.id, prev + vecWeight / (k + j + 1));
  }

  return scores;
}
