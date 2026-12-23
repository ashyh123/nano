import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

export const DEFAULT_EMBEDDING_DIMS = 1024;
export const DEFAULT_GEMINI_EMBEDDING_MODEL = "gemini-embedding-001";

export type EmbeddingTaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";
export type L1VectorEntityType = "narrative" | "topic" | "slot";

export interface EmbeddingProvider {
  readonly model: string;
  readonly dims: number;
  embed(text: string, taskType?: EmbeddingTaskType): Promise<Float32Array>;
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
    const rawValues = payload?.embedding?.values;
    if (!Array.isArray(rawValues) || rawValues.length !== this.dims) {
      const actual = Array.isArray(rawValues) ? rawValues.length : "invalid";
      throw new Error(
        `Gemini embedding returned unexpected dimensions (expected ${this.dims}, got ${actual})`,
      );
    }

    const vec = new Float32Array(this.dims);
    for (let i = 0; i < this.dims; i++) {
      const v = rawValues[i];
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Error(`Gemini embedding contained non-numeric value at index ${i}`);
      }
      vec[i] = v;
    }

    return normalizeL2(vec);
  }
}

export function createEmbeddingProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingProvider | null {
  if (env.PA_EMBEDDING_DISABLED === "1") {
    return null;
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
}

export class L1VectorStore {
  readonly vec0Available: boolean;

  constructor(
    private readonly db: Database.Database,
    private readonly provider: EmbeddingProvider | null,
    options?: L1VectorStoreOptions,
  ) {
    this.vec0Available = options?.forceDisableVec0 ? false : probeVec0(db);
  }

  get hasProvider(): boolean {
    return this.provider !== null;
  }

  async upsert(entityType: L1VectorEntityType, entityId: string, text: string): Promise<boolean> {
    if (!this.provider) {
      return false;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return false;
    }

    const contentHash = sha256Hex(trimmed);
    const existing = this.db
      .prepare(
        `SELECT model, dims, content_hash
         FROM l1_embeddings
         WHERE entity_type = ? AND entity_id = ?`,
      )
      .get(entityType, entityId) as
      | { model: string; dims: number; content_hash: string }
      | undefined;

    if (
      existing &&
      existing.model === this.provider.model &&
      existing.dims === this.provider.dims &&
      existing.content_hash === contentHash
    ) {
      return false;
    }

    const rawVec = await this.provider.embed(trimmed, "RETRIEVAL_DOCUMENT");
    const vec = normalizeL2(rawVec);
    const blob = float32ArrayToBuffer(vec);
    const updatedAt = new Date().toISOString();
    const entityKey = makeEntityKey(entityType, entityId);
    const model = this.provider.model;
    const dims = this.provider.dims;

    const persist = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO l1_embeddings (entity_type, entity_id, model, dims, content_hash, vector, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(entity_type, entity_id) DO UPDATE SET
             model = excluded.model,
             dims = excluded.dims,
             content_hash = excluded.content_hash,
             vector = excluded.vector,
             updated_at = excluded.updated_at`,
        )
        .run(entityType, entityId, model, dims, contentHash, blob, updatedAt);

      if (this.vec0Available && vec.length === DEFAULT_EMBEDDING_DIMS) {
        this.db.prepare("DELETE FROM l1_semantic_vec WHERE entity_key = ?").run(entityKey);
        this.db
          .prepare("INSERT INTO l1_semantic_vec (entity_key, embedding) VALUES (?, ?)")
          .run(entityKey, blob);
      }
    });

    persist();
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

    const qVec = normalizeL2(await this.provider.embed(trimmed, "RETRIEVAL_QUERY"));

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
