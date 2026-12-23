import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_EMBEDDING_DIMS,
  type EmbeddingProvider,
  type EmbeddingTaskType,
  fuseRrf,
  L1RightBrain,
  L1VectorStore,
  MemoryStore,
  normalizeL2,
  openMemoryDb,
} from "./index.js";

/**
 * Deterministic 1024d mock embedding provider using semantic concept axes.
 * Zero network calls; maps synonyms onto shared axes so cosine similarity behaves
 * like a real embedding model.
 */
class MockEmbeddingProvider implements EmbeddingProvider {
  readonly model = "mock-embed-1024";
  readonly dims = DEFAULT_EMBEDDING_DIMS;
  calls: Array<{ text: string; taskType?: EmbeddingTaskType }> = [];
  shouldThrow = false;

  private readonly axes: Array<{ axis: number; keywords: string[] }> = [
    {
      axis: 0,
      keywords: ["咖啡", "拿铁", "美式", "浓缩", "coffee", "latte", "espresso"],
    },
    {
      axis: 1,
      keywords: ["航班", "机票", "飞机", "机场", "flight", "airport"],
    },
    {
      axis: 2,
      keywords: ["部署", "上线", "发布", "deploy", "release"],
    },
    {
      axis: 3,
      keywords: ["数据库", "索引", "sqlite", "fts5", "vector"],
    },
    {
      axis: 4,
      keywords: ["预算", "报销", "发票", "expense", "invoice"],
    },
  ];

  async embed(text: string, taskType?: EmbeddingTaskType): Promise<Float32Array> {
    this.calls.push({ text, taskType });
    if (this.shouldThrow) {
      throw new Error("Mock embedding provider failure");
    }

    const vec = new Float32Array(this.dims);
    const lower = text.toLowerCase();
    let matched = false;
    for (const { axis, keywords } of this.axes) {
      for (const kw of keywords) {
        if (lower.includes(kw)) {
          vec[axis] = (vec[axis] ?? 0) + 1.0;
          matched = true;
        }
      }
    }

    // Small deterministic hash component on higher dimensions so distinct texts differ slightly
    if (!matched) {
      let hash = 2166136261;
      for (let i = 0; i < lower.length; i++) {
        hash ^= lower.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      const idx = 100 + (Math.abs(hash) % (this.dims - 100));
      vec[idx] = 1.0;
    }

    return normalizeL2(vec);
  }
}

describe("L1 local-first hybrid vector search", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pa-l1-vec-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("loads sqlite-vec (vec0Available === true) and runs native KNN search", async () => {
    const provider = new MockEmbeddingProvider();
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
      embeddingProvider: provider,
    });

    expect(store.l1.vectors.vec0Available).toBe(true);

    const n1 = store.l1.narratives.append("用户早上喜欢喝冰拿铁");
    const n2 = store.l1.narratives.append("下周二需要确认机场接送时间");
    await store.l1.indexNarrative(n1);
    await store.l1.indexNarrative(n2);

    const stats = store.l1.vectors.stats();
    expect(stats.vec0Available).toBe(true);
    expect(stats.providerModel).toBe("mock-embed-1024");
    expect(stats.dims).toBe(1024);
    expect(stats.indexedCount).toBe(2);

    const hits = await store.l1.vectors.search("coffee", {
      entityTypes: ["narrative"],
      limit: 5,
      minSimilarity: 0.5,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.entityId).toBe(n1.id);
    expect(hits[0]?.similarity).toBeCloseTo(1, 4);

    store.close();
  });

  it("recallHybrid finds Chinese semantic synonym match missed by FTS5 alone", async () => {
    const provider = new MockEmbeddingProvider();
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
      embeddingProvider: provider,
    });

    const n = store.l1.narratives.append("用户偏爱燕麦奶拿铁，不加糖");
    const t = store.l1.topics.upsertTopic({
      slug: "drink-pref",
      title: "饮品偏好",
      summary: "早晨喜欢浓缩加燕麦奶",
    });
    const s = store.l1.slots.setSlot("pref.drink", "冰美式");

    await store.l1.indexNarrative(n);
    await store.l1.indexTopic(t);
    await store.l1.indexSlot(s);

    // FTS5 alone has zero literal overlap with "咖啡"
    const ftsOnly = store.l1.recall("咖啡", { limit: 5 });
    expect(ftsOnly.narratives).toHaveLength(0);
    expect(ftsOnly.topics).toHaveLength(0);
    expect(ftsOnly.slots).toHaveLength(0);

    // Hybrid search finds all three via vector similarity
    const hybrid = await store.l1.recallHybrid("咖啡", { limit: 5 });
    expect(hybrid.retrievalMode).toBe("hybrid");
    expect(hybrid.narratives.map((item) => item.id)).toContain(n.id);
    expect(hybrid.topics.map((item) => item.id)).toContain(t.id);
    expect(hybrid.slots.map((item) => item.key)).toContain(s.key);
    expect(hybrid.provenance.some((p) => p.layer === "L1_NARRATIVE" && p.refId === n.id)).toBe(
      true,
    );
    expect(hybrid.provenance.some((p) => p.layer === "L1_TOPIC" && p.refId === t.slug)).toBe(true);
    expect(hybrid.provenance.some((p) => p.layer === "L1_SLOT" && p.refId === s.key)).toBe(true);

    store.close();
  });

  it("fuseRrf merges FTS5 and vector rankings cleanly", () => {
    const fts = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const vec = [
      { id: "b", similarity: 0.92 },
      { id: "d", similarity: 0.88 },
      { id: "a", similarity: 0.7 },
    ];
    const scores = fuseRrf(fts, vec, { k: 60, ftsWeight: 1.0, vecWeight: 1.2 });

    const scoreB = scores.get("b") ?? 0;
    const scoreA = scores.get("a") ?? 0;
    const scoreD = scores.get("d") ?? 0;
    const scoreC = scores.get("c") ?? 0;

    // "b" is #2 FTS + #1 vec -> highest
    expect(scoreB).toBeGreaterThan(scoreA);
    // "a" is #1 FTS + #3 vec -> higher than single-list items
    expect(scoreA).toBeGreaterThan(scoreD);
    // "d" is #2 vec (weight 1.2) > "c" #3 FTS (weight 1.0)
    expect(scoreD).toBeGreaterThan(scoreC);
  });

  it("skips duplicate embed() calls when content_hash is unchanged", async () => {
    const provider = new MockEmbeddingProvider();
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
      embeddingProvider: provider,
    });

    const slot = store.l1.slots.setSlot("user.drink", "冰美式");
    const first = await store.l1.indexSlot(slot);
    expect(first).toBe(true);
    expect(provider.calls).toHaveLength(1);

    const second = await store.l1.indexSlot(slot);
    expect(second).toBe(false);
    expect(provider.calls).toHaveLength(1);

    const updated = store.l1.slots.setSlot("user.drink", "热拿铁");
    const third = await store.l1.indexSlot(updated);
    expect(third).toBe(true);
    expect(provider.calls).toHaveLength(2);

    store.close();
  });

  it("removes vector rows when deleting slot/narrative or archiving topic", async () => {
    const provider = new MockEmbeddingProvider();
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
      embeddingProvider: provider,
    });

    const slot = store.l1.slots.setSlot("trip.flight", "CA985");
    const n = store.l1.narratives.append("下周一航班起飞前两小时出发");
    const t = store.l1.topics.upsertTopic({
      slug: "flight-plan",
      title: "机票行程",
      summary: "确认机场大巴班次",
    });

    await store.l1.indexSlot(slot);
    await store.l1.indexNarrative(n);
    await store.l1.indexTopic(t);
    expect(store.l1.vectors.stats().indexedCount).toBe(3);

    expect(store.l1.slots.deleteSlot("trip.flight")).toBe(true);
    expect(store.l1.vectors.stats().indexedCount).toBe(2);

    expect(store.l1.narratives.deleteByIds([n.id])).toBe(1);
    expect(store.l1.vectors.stats().indexedCount).toBe(1);

    expect(store.l1.topics.archiveTopic("flight-plan")).toBe(true);
    expect(store.l1.vectors.stats().indexedCount).toBe(0);

    const hits = await store.l1.vectors.search("flight", { minSimilarity: 0.1 });
    expect(hits).toHaveLength(0);

    store.close();
  });

  it("gracefully degrades to fts_only when embedding provider throws", async () => {
    const provider = new MockEmbeddingProvider();
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
      embeddingProvider: provider,
    });

    const n = store.l1.narratives.append("Deploy gateway daemon on macOS");
    await store.l1.indexNarrative(n);

    provider.shouldThrow = true;
    const result = await store.l1.recallHybrid("deploy", { limit: 5 });
    expect(result.retrievalMode).toBe("fts_only");
    expect(result.narratives.map((item) => item.id)).toContain(n.id);

    store.close();
  });

  it("works with pure TypeScript cosine fallback when forceDisableVec0 is true", async () => {
    const provider = new MockEmbeddingProvider();
    const db = openMemoryDb(join(tempDir, "fallback.db"));
    const vectorStore = new L1VectorStore(db, provider, { forceDisableVec0: true });
    const l1 = new L1RightBrain(db, undefined, vectorStore);

    expect(l1.vectors.vec0Available).toBe(false);

    const n = l1.narratives.append("已完成数据库索引优化");
    await l1.indexNarrative(n);

    expect(l1.recall("sqlite").narratives).toHaveLength(0);

    const hybrid = await l1.recallHybrid("sqlite", { limit: 5 });
    expect(hybrid.retrievalMode).toBe("hybrid");
    expect(hybrid.narratives.map((item) => item.id)).toContain(n.id);

    db.close();
  });

  it("respects slotPrefix when merging vector-matched slots", async () => {
    const provider = new MockEmbeddingProvider();
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
      embeddingProvider: provider,
    });

    const s1 = store.l1.slots.setSlot("user.coffee", "美式");
    const s2 = store.l1.slots.setSlot("office.coffee", "浓缩");
    await store.l1.indexSlot(s1);
    await store.l1.indexSlot(s2);

    const hybrid = await store.l1.recallHybrid("拿铁", { slotPrefix: "user." });
    expect(hybrid.retrievalMode).toBe("hybrid");
    expect(hybrid.slots.map((s) => s.key)).toEqual(["user.coffee"]);

    store.close();
  });
});
