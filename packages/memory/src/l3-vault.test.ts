import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { int8DotProduct, MemoryStore, quantizeToInt8 } from "./index.js";
import { type EmbeddingProvider, OpenAiCompatEmbeddingProvider } from "./l1-vector.js";

function makeFakeEmbeddingProvider(model: string, calls: string[]): EmbeddingProvider {
  const encode = (text: string): Float32Array => {
    const v = new Float32Array(8);
    if (text.includes("量子") || text.includes("quantum")) v[0] = 1;
    if (text.includes("架构") || text.includes("architecture")) v[1] = 1;
    if (text.includes("咖啡") || text.includes("coffee")) v[2] = 1;
    if (v.every((x) => x === 0)) v[7] = 1;
    return v;
  };
  return {
    model,
    dims: 8,
    async embed(text: string): Promise<Float32Array> {
      calls.push(`embed:${text}`);
      return encode(text);
    },
    async embedBatch(texts: string[]): Promise<Float32Array[]> {
      calls.push(...texts.map((t) => `batch:${t}`));
      return texts.map(encode);
    },
  };
}

describe("L3PersonalVault, Dual-Track Privacy & Cascading forget()", () => {
  let tmpDir: string;
  let store: MemoryStore;
  let cloudCalls: string[];
  let localCalls: string[];

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    tmpDir = mkdtempSync(join(tmpdir(), "pa-l3-vault-test-"));
    cloudCalls = [];
    localCalls = [];
    store = new MemoryStore({
      dbPath: join(tmpDir, "memory.db"),
      l0Dir: join(tmpDir, "l0"),
      embeddingProvider: makeFakeEmbeddingProvider("fake-cloud-emb", cloudCalls),
      localEmbeddingProvider: makeFakeEmbeddingProvider("fake-local-emb", localCalls),
    });
  });

  afterEach(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function browserItem(path: string, visitCount?: number) {
    const kind = visitCount === undefined ? "bookmarks" : "history";
    const uri = `https://example.org/${path}`;
    const result = await store.vault.ingestItem({
      sourceId: `browser:test:${kind}`,
      connectorKind: `chromium_${kind}`,
      externalId: uri,
      sourceUri: uri,
      rawText: path,
      title: path,
      meta: { visitCount },
      domain: kind === "history" ? "browser" : "highlights",
    });
    if (!result.itemId) throw new Error("Failed to seed browser item");
    return result.itemId;
  }

  it("lists active bookmarks first and respects the inclusive page capture threshold", async () => {
    const bookmark = await browserItem("bookmark");
    await browserItem("rare", 4);
    const frequent = await browserItem("frequent", 5);
    expect(store.vault.listPageCaptureCandidates(5).map((item) => item.id)).toEqual([
      bookmark,
      frequent,
    ]);
    expect(store.vault.listPageCaptureCandidates(6)).toMatchObject([{ id: bookmark }]);
    store.vault.upsertSource({
      id: "browser:test:bookmarks",
      connectorKind: "chromium_bookmarks",
      domain: "highlights",
      status: "paused",
    });
    expect(store.vault.listPageCaptureCandidates(5)).toEqual([
      {
        id: frequent,
        sourceId: "browser:test:history",
        externalId: "https://example.org/frequent",
        sourceUri: "https://example.org/frequent",
        title: "frequent",
      },
    ]);
  });

  it("rechecks live items and forgotten URI fragments across sources without matching path prefixes", async () => {
    const id = await browserItem("guide#first");
    const { vault } = store;
    const blocked = (uri: string) => vault.isUriForgotten(uri, "browser:test:pages", uri);
    const base = "https://example.org/guide";
    expect(vault.isItemLive(id)).toBe(true);
    expect(blocked(base)).toBe(false);
    store.forget({ selector: id, mode: "execute" });
    expect(vault.isItemLive(id)).toBe(false);
    expect(blocked(`${base}#first`)).toBe(true);
    expect(blocked(base)).toBe(true);
    expect(blocked(`${base}#second`)).toBe(true);
    expect(blocked(`${base}book`)).toBe(false);
    expect(
      vault.isUriForgotten("https://example.org/other", "browser:test:bookmarks", `${base}#first`),
    ).toBe(true);
  });

  it("rejects soft-deleted items by URI and external key before a blocklist entry exists", async () => {
    const id = await browserItem("deleted", 5);
    const { vault } = store;
    const uri = "https://example.org/deleted";
    expect(vault.isItemLive(id)).toBe(true);
    vault.db
      .prepare("UPDATE l3_vault_items SET deleted_at = ? WHERE id = ?")
      .run(new Date().toISOString(), id);
    expect(vault.isItemLive(id)).toBe(false);
    expect(vault.isBlocked(uri)).toBe(false);
    expect(vault.isUriForgotten(uri, "browser:test:pages", uri)).toBe(true);
    expect(vault.isUriForgotten("https://example.org/other", "browser:test:history", uri)).toBe(
      true,
    );
  });

  it("quantizes float vectors to int8 and preserves cosine ranking", () => {
    const a = quantizeToInt8([1, 0.2, 0, 0]);
    const b = quantizeToInt8([0.95, 0.25, 0, 0]);
    const c = quantizeToInt8([0, 0, 1, 0]);
    expect(int8DotProduct(a, b)).toBeGreaterThan(0.95);
    expect(Math.abs(int8DotProduct(a, c))).toBeLessThan(0.05);
  });

  it("NEVER calls cloudEmbeddingProvider for local_only_sensitive items", async () => {
    const strictStore = new MemoryStore({
      dbPath: join(tmpDir, "strict.db"),
      l0Dir: join(tmpDir, "l0-strict"),
      embeddingProvider: makeFakeEmbeddingProvider("cloud-only", cloudCalls),
      localEmbeddingProvider: null,
    });
    try {
      const res = await strictStore.vault.ingestItem({
        sourceId: "qq:private:1001",
        externalId: "msg-1",
        domain: "qq",
        title: "QQ 私聊测试",
        rawText: "绝对机密：我的私人银行卡尾号测试1234",
        sourceUri: "qq://private/1001/msg-1",
        privacyTier: "local_only_sensitive",
      });
      expect(res.status).toBe("inserted");
      expect(res.embeddedCount).toBe(0);
      expect(cloudCalls).toEqual([]);

      // Cloud-scoped search must NOT leak local_only_sensitive text, only report redactedLocalOnlyCount.
      const cloudSearch = await strictStore.vault.search("银行卡", {
        maxPrivacyTier: "personal_cloud_ok",
      });
      expect(cloudSearch.hits).toHaveLength(0);
      expect(cloudSearch.redactedLocalOnlyCount).toBe(1);
      expect(cloudCalls).toEqual([]);

      // Local-scoped search finds Chinese content via FTS5 trigram with 0 cloud calls.
      const localSearch = await strictStore.vault.search("银行卡", {
        maxPrivacyTier: "local_only_sensitive",
      });
      expect(localSearch.hits).toHaveLength(1);
      expect(localSearch.hits[0]?.snippet).toContain("银行卡");
      expect(cloudCalls).toEqual([]);

      // Short <3-char query falls back to LIKE cleanly.
      const shortSearch = await strictStore.vault.search("私聊", {
        maxPrivacyTier: "local_only_sensitive",
      });
      expect(shortSearch.usedFallbackLike).toBe(true);
      expect(shortSearch.hits).toHaveLength(1);
    } finally {
      strictStore.close();
    }
  });

  it("supports idempotent content_hash dedup, int8 rerank, and never_ingest rejection", async () => {
    const blocked = await store.vault.ingestItem({
      sourceId: "test:blocked",
      externalId: "b-1",
      domain: "other",
      title: "secret",
      rawText: "should not persist",
      privacyTier: "never_ingest",
    });
    expect(blocked.status).toBe("skipped_blocked");

    const first = await store.vault.ingestItem({
      sourceId: "obsidian:main",
      externalId: "note-1",
      domain: "notes",
      title: "系统架构笔记",
      rawText: "今天整理了量子计算与系统架构笔记，重点讨论缓存一致性。",
      sourceUri: "obsidian://vault/arch.md",
      privacyTier: "personal_cloud_ok",
    });
    expect(first.status).toBe("inserted");
    expect(first.embeddedCount).toBe(1);
    expect(localCalls.length).toBeGreaterThan(0);
    expect(cloudCalls).toEqual([]); // prefers localEmbeddingProvider when available

    const second = await store.vault.ingestItem({
      sourceId: "obsidian:main",
      externalId: "note-1",
      domain: "notes",
      title: "系统架构笔记",
      rawText: "今天整理了量子计算与系统架构笔记，重点讨论缓存一致性。",
      sourceUri: "obsidian://vault/arch.md",
      privacyTier: "personal_cloud_ok",
    });
    expect(second.status).toBe("unchanged");

    const search = await store.vault.search("系统架构", {
      maxPrivacyTier: "personal_cloud_ok",
    });
    expect(search.hits).toHaveLength(1);
    expect(search.usedVectorRerank).toBe(true);
  });

  it("excludes local_only_sensitive items from PredictivePrefetcher", async () => {
    await store.vault.ingestItem({
      sourceId: "browser:ego:history",
      externalId: "u1",
      domain: "browser",
      title: "绝密内网财务报表",
      rawText: "绝密内网财务报表季度敏感数据",
      privacyTier: "local_only_sensitive",
    });
    await store.vault.ingestItem({
      sourceId: "notes:public",
      externalId: "n1",
      domain: "notes",
      title: "公开阅读清单",
      rawText: "推荐阅读分布式系统公开论文",
      privacyTier: "personal_cloud_ok",
    });

    const prefetchSecret = store.prefetch.prefetch({ userMessage: "财务报表" });
    expect(prefetchSecret.text).not.toContain("绝密内网财务报表");

    const prefetchOk = store.prefetch.prefetch({ userMessage: "分布式系统" });
    expect(prefetchOk.text).toContain("公开阅读清单");
  });

  it("performs transactional cascading forget() with dry_run and forget_blocklist anti-resurrection", async () => {
    const token = "ZephyrSecretToken99";
    await store.vault.ingestItem({
      sourceId: "qq:group:999",
      externalId: "m-42",
      domain: "qq",
      title: `讨论 ${token}`,
      rawText: `群友提到 ${token} 的部署方案`,
      sourceUri: `qq://group/999/m-42`,
      privacyTier: "local_only_sensitive",
    });
    await store.l1.appendNarrativeSmart(`用户提到 ${token}`, ["test"], 1);
    store.l1.slots.setSlot("project.codename", token, "chat");
    store.l1.topics.upsertTopic({
      slug: "zephyr-secret",
      title: "Zephyr",
      summary: `about ${token}`,
      synonyms: [],
      ledgerRefs: [],
      weight: 1,
    });
    const src = store.graph.upsertEntity({ name: "Alice", entityType: "person" });
    const dst = store.graph.upsertEntity({ name: token, entityType: "project" });
    store.graph.addFactEdge({
      srcName: src.name,
      predicate: "works_on",
      dstName: dst.name,
      factText: `Alice works on ${token}`,
    });
    store.db
      .prepare(
        `INSERT INTO dream_runs (id, run_date, trigger_mode, status, snapshot_json, started_at)
         VALUES ('dr_1', '2026-12-25', 'manual', 'completed', ?, '2026-12-25T00:00:00Z')`,
      )
      .run(JSON.stringify({ note: token }));

    const preview = store.forget({ selector: token, mode: "dry_run" });
    expect(preview.vaultItems).toBe(1);
    expect(preview.l1Narratives).toBe(1);
    expect(preview.l1Topics).toBe(1);
    expect(preview.l1Slots).toBe(1);
    expect(preview.l1GraphEdges).toBe(1);
    expect(preview.l1GraphEntities).toBe(1);
    expect(preview.dreamSnapshotsScrubbed).toBe(1);
    expect(store.vault.getStats().totalItems).toBe(1);

    const exec = store.forget({ selector: token, mode: "execute" });
    expect(exec.vaultItems).toBe(1);
    expect(exec.blockedEntriesAdded).toBe(1);
    expect(store.vault.getStats().totalItems).toBe(0);
    expect(store.l1.slots.getSlot("project.codename")).toBeNull();
    const dreamRow = store.db
      .prepare("SELECT snapshot_json FROM dream_runs WHERE id = 'dr_1'")
      .get() as { snapshot_json: string | null };
    expect(dreamRow.snapshot_json).toBeNull();

    // Anti-resurrection: re-ingesting the same sourceUri or externalKey must be skipped.
    const reingest = await store.vault.ingestItem({
      sourceId: "qq:group:999",
      externalId: "m-42",
      domain: "qq",
      title: `讨论 ${token}`,
      rawText: `群友提到 ${token} 的部署方案`,
      sourceUri: `qq://group/999/m-42`,
      privacyTier: "local_only_sensitive",
    });
    expect(reingest.status).toBe("skipped_blocked");
    expect(reingest.reason).toBe("forget_blocklist");
  });

  it("treats a remote OpenAI-compatible endpoint as cloud", async () => {
    const isLoopback = (baseUrl: string): boolean =>
      new OpenAiCompatEmbeddingProvider({ baseUrl }).isLoopback;
    expect(isLoopback("http://127.0.0.1:11434")).toBe(true);
    expect(isLoopback("http://localhost:1234/v1")).toBe(true);
    expect(isLoopback("http://[::1]:8080")).toBe(true);
    expect(isLoopback("https://api.openai.com/v1")).toBe(false);
    expect(isLoopback("http://192.168.1.5:11434")).toBe(false);
    expect(isLoopback("http://127.0.0.1.example.com")).toBe(false);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    const remoteStore = new MemoryStore({
      dbPath: join(tmpDir, "remote.db"),
      l0Dir: join(tmpDir, "l0-remote"),
      embeddingProvider: new OpenAiCompatEmbeddingProvider({ baseUrl: "https://example.com" }),
    });
    try {
      await remoteStore.vault.ingestItem({
        sourceId: "qq:private:1",
        externalId: "1",
        domain: "qq",
        title: "",
        rawText: "私密内容",
        privacyTier: "local_only_sensitive",
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      remoteStore.close();
      fetchSpy.mockRestore();
    }
  });
  it("backfills vectors for chunks ingested before a local embedder existed, without cloud calls", async () => {
    const dbPath = join(tmpDir, "backfill.db");
    const noLocal = new MemoryStore({
      dbPath,
      l0Dir: join(tmpDir, "l0-backfill"),
      embeddingProvider: makeFakeEmbeddingProvider("cloud-only", cloudCalls),
      localEmbeddingProvider: null,
    });
    for (const n of [1, 2, 3]) {
      const res = await noLocal.vault.ingestItem({
        sourceId: "chromium_history:default",
        externalId: `visit-${n}`,
        domain: "browser",
        title: `量子 架构 page ${n}`,
        rawText: `量子计算 架构 笔记 ${n}`,
        privacyTier: "local_only_sensitive",
      });
      expect(res.embeddedCount).toBe(0);
    }
    noLocal.close();

    const withLocal = new MemoryStore({
      dbPath,
      l0Dir: join(tmpDir, "l0-backfill"),
      embeddingProvider: makeFakeEmbeddingProvider("cloud-only", cloudCalls),
      localEmbeddingProvider: makeFakeEmbeddingProvider("local-emb", localCalls),
    });
    try {
      const first = await withLocal.vault.backfillEmbeddings(2, 1);
      expect(first).toEqual({ embedded: 2, remaining: 1 });
      const second = await withLocal.vault.backfillEmbeddings();
      expect(second).toEqual({ embedded: 1, remaining: 0 });
      expect(await withLocal.vault.backfillEmbeddings()).toEqual({ embedded: 0, remaining: 0 });
      expect(localCalls.length).toBe(3);
      expect(cloudCalls).toEqual([]);
    } finally {
      withLocal.close();
    }
  });
  it("collapses repeated browser titles and ranks often-revisited pages first", async () => {
    const ingest = (externalId: string, title: string, visitCount: number, domain = "browser") =>
      store.vault.ingestItem({
        sourceId: domain === "qq" ? "qq:group:1" : "chromium_history:default",
        externalId,
        domain: domain as "browser",
        title,
        rawText: `${title}\nhttps://example.com/${externalId}`,
        privacyTier: "local_only_sensitive",
        meta: { visitCount },
      });
    for (const n of [1, 2, 3, 4]) {
      await ingest(`dup-${n}`, "Pricing | Example Hosting", 1);
    }
    await ingest("rare", "Hosting pricing comparison", 1);
    await ingest("frequent", "Hosting pricing dashboard", 40);

    const hits = store.vault.searchFtsSync("hosting pricing", {
      limit: 5,
      maxPrivacyTier: "local_only_sensitive",
      domain: "browser",
    });
    const titles = hits.map((h) => h.title);
    expect(titles.filter((t) => t === "Pricing | Example Hosting")).toHaveLength(1);
    expect(titles.indexOf("Hosting pricing dashboard")).toBeLessThan(
      titles.indexOf("Hosting pricing comparison"),
    );
  });
});
