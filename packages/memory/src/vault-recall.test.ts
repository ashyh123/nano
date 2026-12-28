import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { containsTerm, extractHanQueryTerms } from "./han-query.js";
import { MemoryStore } from "./index.js";
import { VAULT_RECALL_CASES, VAULT_RECALL_DOCS } from "./vault-recall.fixture.js";

describe("Vault recall for Chinese questions", () => {
  let tmpDir: string;
  let store: MemoryStore;

  beforeEach(async () => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    tmpDir = mkdtempSync(join(tmpdir(), "pa-vault-recall-"));
    store = new MemoryStore({ dbPath: join(tmpDir, "memory.db"), l0Dir: join(tmpDir, "l0") });
    for (const [index, doc] of VAULT_RECALL_DOCS.entries()) {
      await store.vault.ingestItem({
        sourceId: "fixture",
        externalId: doc.id,
        domain: doc.domain,
        title: doc.title,
        rawText: doc.text,
        sourceUri: `fixture://${doc.id}`,
        privacyTier: "personal_cloud_ok",
        // Hours apart, so each chat message is its own conversation.
        occurredAt: new Date(Date.UTC(2026, 0, 1, index)).toISOString(),
      });
    }
  });

  afterEach(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function top5(query: string): Promise<string[]> {
    const { hits } = await store.vault.search(query, { limit: 5 });
    return hits.map((hit) => (hit.sourceUri ?? "").replace("fixture://", ""));
  }

  it("keeps Recall@5 at or above 90% on answerable questions", async () => {
    const misses: string[] = [];
    const answerable = VAULT_RECALL_CASES.filter((c) => c.expected.length > 0);
    for (const testCase of answerable) {
      const ids = await top5(testCase.query);
      if (!ids.some((id) => testCase.expected.includes(id))) {
        misses.push(testCase.query);
      }
    }
    expect(misses.length / answerable.length, misses.join(" | ")).toBeLessThanOrEqual(0.1);
  });

  it("returns nothing when the vault holds no relevant item", async () => {
    for (const testCase of VAULT_RECALL_CASES.filter((c) => c.expected.length === 0)) {
      expect(await top5(testCase.query), testCase.query).toEqual([]);
    }
  });

  it("keeps full-sentence Chinese queries inside the privacy tier", async () => {
    await store.vault.ingestItem({
      sourceId: "fixture",
      externalId: "secret",
      domain: "qq",
      title: "私聊",
      rawText: "体检报告显示血糖偏高",
      privacyTier: "local_only_sensitive",
    });
    const query = "我的体检报告血糖怎么样";
    const cloud = await store.vault.search(query);
    expect(cloud.hits).toEqual([]);
    expect(cloud.redactedLocalOnlyCount).toBe(1);
    expect(store.prefetch.prefetch({ userMessage: query }).text).not.toContain("血糖");

    const local = await store.vault.search(query, { maxPrivacyTier: "local_only_sensitive" });
    expect(local.hits[0]?.snippet).toContain("血糖");
  });

  it("applies domain filters to two-character words", async () => {
    const { hits } = await store.vault.search("推荐", { domain: "browser" });
    expect(hits).toEqual([]);
  });
});

describe("extractHanQueryTerms", () => {
  const words = (query: string): string[] =>
    extractHanQueryTerms(query)
      .filter((t) => t.kind === "word")
      .map((t) => t.text);

  it("drops question filler and keeps content words", () => {
    expect(words("上周群里聊了什么部署问题？")).toEqual(["部署", "问题"]);
    expect(words("SQLite怎么做中文搜索")).toEqual(["sqlite", "中文", "搜索"]);
  });

  it("rejoins words the segmenter splits into single characters", () => {
    expect(words("显卡驱动")).toContain("显卡");
  });

  it("returns no terms for pure filler", () => {
    expect(extractHanQueryTerms("什么？")).toEqual([]);
  });

  it("matches two-letter Latin terms only as whole words", () => {
    expect(containsTerm("my email", "ai")).toBe(false);
    expect(containsTerm("ai编程", "ai")).toBe(true);
  });
});
