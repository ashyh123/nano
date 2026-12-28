import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrivacyTier } from "@pa/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "./index.js";
import type { EmbeddingProvider } from "./l1-vector.js";
import { buildSnippet, migrateChatChunks } from "./l3-vault.js";
import { chatMessageBody } from "./vault-chat-chunks.js";

const SOURCE = "qq:group:1";
const LOCAL = { maxPrivacyTier: "local_only_sensitive" } as const;

describe("QQ conversation windows", () => {
  let tmpDir: string;
  let store: MemoryStore;
  let cloudTexts: string[];

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    tmpDir = mkdtempSync(join(tmpdir(), "pa-chat-chunks-"));
    cloudTexts = [];
    const cloud: EmbeddingProvider = {
      model: "fake-cloud",
      dims: 4,
      async embed(text) {
        cloudTexts.push(text);
        return new Float32Array([1, 0, 0, 0]);
      },
    };
    store = new MemoryStore({
      dbPath: join(tmpDir, "memory.db"),
      l0Dir: join(tmpDir, "l0"),
      embeddingProvider: cloud,
      localEmbeddingProvider: null,
    });
  });

  afterEach(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  async function say(
    id: string,
    second: number,
    text: string,
    options?: { author?: string; tier?: PrivacyTier },
  ) {
    const author = options?.author ?? "小王";
    return store.vault.ingestItem({
      sourceId: SOURCE,
      externalId: id,
      domain: "qq",
      title: "QQ 群 1",
      rawText: `${author}: ${text}`,
      sourceUri: `qq://group/1/${id}`,
      author,
      privacyTier: options?.tier ?? "local_only_sensitive",
      occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
    });
  }

  function chunks(): string[] {
    const rows = store.db
      .prepare(
        `SELECT c.content FROM l3_vault_chunks c JOIN l3_vault_items i ON i.id = c.item_id
         ORDER BY i.occurred_at, i.rowid, c.chunk_index`,
      )
      .all() as Array<{ content: string }>;
    return rows.map((r) => r.content);
  }

  it("groups nearby messages with speakers and splits on long pauses", async () => {
    await say("1", 0, "显卡驱动装不上", { author: "小王" });
    await say("2", 20, "先进安全模式卸载旧的", { author: "小李" });
    await say("3", 1000, "晚上吃什么");
    expect(chunks()).toEqual([
      "QQ 群 1\n小王: 显卡驱动装不上\n小李: 先进安全模式卸载旧的",
      "QQ 群 1\n小王: 晚上吃什么",
    ]);
    expect(store.vault.getStats().totalItems).toBe(3);
  });

  it("answers a question whose words are spread over two messages", async () => {
    await say("1", 0, "显卡驱动装不上");
    await say("2", 20, "先进安全模式卸载旧的", { author: "小李" });
    const { hits } = await store.vault.search("显卡驱动用安全模式怎么卸载", LOCAL);
    expect(hits).toHaveLength(1);
    const read = store.vault.readItem(hits[0]?.itemId ?? "", LOCAL);
    expect(read.found && !read.blocked && read.content).toBe(
      "[2026-01-01T00:00Z] 小王: 显卡驱动装不上\n[2026-01-01T00:00Z] 小李: 先进安全模式卸载旧的",
    );
  });

  it("leaves placeholders, laughter and repeats out of the index but keeps the items", async () => {
    await say("1", 0, "[发送了一张图片]");
    await say("2", 1, "哈哈哈哈");
    await say("3", 2, "周五开会");
    await say("4", 3, "周五开会", { author: "小李" });
    expect(chunks()).toEqual(["QQ 群 1\n小王: 周五开会"]);
    expect(store.vault.getStats().totalItems).toBe(4);
    expect(chatMessageBody("小王: 看这个 [图片]", "小王")).toBe("看这个");
  });

  it("removes forgotten text from the window, for first and later messages", async () => {
    await say("1", 0, "银行卡尾号9527");
    await say("2", 10, "明天去爬山");
    await say("3", 20, "体检报告异常");
    await say("4", 30, "记得带水");

    expect(store.forget({ selector: "体检报告", mode: "dry_run" }).vaultChunks).toBe(1);
    store.forget({ selector: "体检报告", mode: "execute" });
    expect(chunks()).toEqual(["QQ 群 1\n小王: 银行卡尾号9527\n小王: 明天去爬山\n小王: 记得带水"]);

    store.forget({ selector: "银行卡", mode: "execute" });
    expect(chunks()).toEqual(["QQ 群 1\n小王: 明天去爬山\n小王: 记得带水"]);
    expect((await store.vault.search("体检报告", LOCAL)).hits).toEqual([]);
    expect((await store.vault.search("银行卡", LOCAL)).hits).toEqual([]);
  });

  it("never mixes privacy tiers or sends a sensitive neighbour to the cloud", async () => {
    await say("1", 0, "敏感内容甲");
    await say("3", 20, "敏感内容乙");
    await say("2", 10, "公开内容", { tier: "personal_cloud_ok" });
    expect(chunks()).toHaveLength(3);
    expect(cloudTexts).toEqual(["QQ 群 1\n小王: 公开内容"]);

    const { hits } = await store.vault.search("公开内容");
    expect(hits).toHaveLength(1);
    const read = store.vault.readItem(hits[0]?.itemId ?? "");
    expect(read.found && !read.blocked && read.content).not.toContain("敏感");
  });

  it("keeps incremental updates identical to a full rebuild", async () => {
    let seed = 7;
    // mulberry32
    const random = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    for (let i = 0; i < 600; i += 1) {
      const id = String(random(300));
      const text = random(8) === 0 ? "哈哈" : `话题${i} ${"内容".repeat(random(120))}`;
      const tier = random(15) === 0 ? "personal_cloud_ok" : "local_only_sensitive";
      await say(id, random(6000), text, { tier });
      if (i % 25 === 24) {
        store.forget({ selector: `话题${i - random(20)}`, mode: "execute" });
      }
    }
    const incremental = chunks();
    expect(incremental.length).toBeGreaterThan(20);
    store.db.exec("PRAGMA user_version = 0");
    migrateChatChunks(store.db);
    expect(chunks()).toEqual(incremental);
  });

  it("shows the matching part of a long window in the snippet", () => {
    const content = `${"无关闲聊。".repeat(80)}证书下周三到期${"更多闲聊。".repeat(80)}`;
    const snippet = buildSnippet(content, "证书什么时候到期", 240);
    expect(snippet).toContain("证书下周三到期");
    expect(Buffer.byteLength(snippet, "utf8")).toBeLessThanOrEqual(240);
  });
});
