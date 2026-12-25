import crypto from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryStore } from "@pa/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isNoisyOrSensitiveBrowserUrl, syncBrowserProfile } from "./browser-collector.js";
import { syncQqViaSsh } from "./qq-ssh-collector.js";
import { cleanCqCodes, normalizeQqWebhookToVaultItem } from "./qq-webhook.js";
import { SednaWebhookServer } from "./webhook-server.js";

function isoToChromiumMicros(iso: string): bigint {
  const unixMs = Date.parse(iso);
  return BigInt(unixMs + 11_644_473_600_000) * 1000n;
}

describe("Browser Collector (Ego-lite/Sedna) & QQ OneBot Webhook", () => {
  let tmpDir: string;
  let store: MemoryStore;

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    tmpDir = mkdtempSync(join(tmpdir(), "pa-personal-ingest-"));
    store = new MemoryStore({
      dbPath: join(tmpDir, "memory.db"),
      l0Dir: join(tmpDir, "l0"),
    });
  });

  afterEach(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("filters noisy/sensitive browser URLs and incrementally syncs synthetic History + Bookmarks as local_only_sensitive", async () => {
    expect(isNoisyOrSensitiveBrowserUrl("chrome://settings")).toBe(true);
    expect(isNoisyOrSensitiveBrowserUrl("https://accounts.example.com/oauth2/authorize?x=1")).toBe(
      true,
    );
    expect(isNoisyOrSensitiveBrowserUrl("https://www.google.com/search?q=test")).toBe(true);
    expect(isNoisyOrSensitiveBrowserUrl("https://docs.example.com/architecture")).toBe(false);

    const profileDir = join(tmpDir, "SyntheticEgoProfile");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(profileDir, { recursive: true });

    const histPath = join(profileDir, "History");
    const histDb = new DatabaseSync(histPath);
    histDb.exec(`
      CREATE TABLE urls (
        id INTEGER PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT,
        visit_count INTEGER DEFAULT 1,
        last_visit_time INTEGER NOT NULL
      );
    `);
    const t1 = isoToChromiumMicros("2026-12-20T10:00:00.000Z");
    const t2 = isoToChromiumMicros("2026-12-21T10:00:00.000Z");
    histDb
      .prepare("INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)")
      .run("https://docs.example.com/nano-design", "Nano 设计文档", 3, t1);
    histDb
      .prepare("INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)")
      .run("https://bank.example.com/login", "Bank Login", 1, t1);
    histDb.close();

    writeFileSync(
      join(profileDir, "Bookmarks"),
      JSON.stringify({
        roots: {
          bookmark_bar: {
            type: "folder",
            name: "书签栏",
            children: [
              {
                type: "url",
                name: "SQLite FTS5 手册",
                url: "https://sqlite.org/fts5.html",
                date_added: String(t1),
              },
              {
                type: "url",
                name: "SSO Portal",
                url: "https://sso.example.com/signin",
                date_added: String(t1),
              },
            ],
          },
        },
      }),
      "utf8",
    );

    const s1 = await syncBrowserProfile(store.vault, {
      name: "ego-lite-default",
      browser: "ego-lite",
      dir: profileDir,
      hasHistory: true,
      hasBookmarks: true,
    });
    expect(s1.historyInserted).toBe(1);
    expect(s1.historySkippedNoise).toBe(1);
    expect(s1.bookmarksInserted).toBe(1);
    expect(s1.bookmarksSkippedNoise).toBe(1);

    // Ensure default privacy tier is strictly local_only_sensitive
    const cloudView = await store.vault.search("FTS5", { maxPrivacyTier: "personal_cloud_ok" });
    expect(cloudView.hits).toHaveLength(0);
    expect(cloudView.redactedLocalOnlyCount).toBe(1);

    // Append newer history entry (plus a >2048-char URL) and verify incremental watermark sync
    const histDb2 = new DatabaseSync(histPath);
    histDb2
      .prepare("INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)")
      .run("https://blog.example.com/mlx-notes", "Apple Silicon MLX 笔记", 2, t2);
    histDb2
      .prepare("INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)")
      .run(
        `https://docs.example.com/long?${"a=1&".repeat(600)}end=1`,
        "超长查询参数测试页",
        1,
        t2 + 1000n,
      );
    histDb2.close();

    const s2 = await syncBrowserProfile(store.vault, {
      name: "ego-lite-default",
      browser: "ego-lite",
      dir: profileDir,
      hasHistory: true,
      hasBookmarks: true,
    });
    expect(s2.error).toBeUndefined();
    expect(s2.historyInserted).toBe(2);
    expect(s2.bookmarksInserted).toBe(0);
    expect(s2.bookmarksUnchanged).toBe(1);
  });

  it("cleans CQ codes and enforces allowlists in QQ webhook normalizer", () => {
    expect(cleanCqCodes("[CQ:at,qq=123,name=小明] 看这个 [CQ:image,file=abc.png]")).toBe(
      "@小明 看这个 [图片]",
    );

    const filtered = normalizeQqWebhookToVaultItem(
      {
        post_type: "message",
        message_type: "group",
        group_id: 999,
        user_id: 42,
        message_id: 777,
        raw_message: "hi",
        time: 1735000000,
      },
      { allowGroups: new Set(["100"]) },
    );
    expect(filtered).toBeNull();

    const accepted = normalizeQqWebhookToVaultItem(
      {
        post_type: "message",
        message_type: "group",
        group_id: 100,
        user_id: 42,
        message_id: 778,
        raw_message: "晚点开会讨论部署方案",
        sender: { nickname: "Alice" },
        time: 1735000001,
      },
      { allowGroups: new Set(["100"]) },
    );
    expect(accepted?.domain).toBe("qq");
    expect(accepted?.privacyTier).toBe("local_only_sensitive");
    expect(accepted?.sourceId).toBe("qq:group:100");
    expect(accepted?.rawText).toContain("Alice: 晚点开会讨论部署方案");
  });

  it("serves POST /ingest/qq with OneBot HMAC-SHA1 verification and persistent dedup, plus /api/capture mode=store", async () => {
    const secret = "test-qq-secret-123";
    let llmInvoked = false;
    const server = new SednaWebhookServer({
      secret,
      qqWebhookSecret: secret,
      onQqEvent: async (payload) => {
        const item = normalizeQqWebhookToVaultItem(payload, {
          privacyTier: "local_only_sensitive",
        });
        if (!item) return { status: "ignored" };
        const res = await store.vault.ingestItem(item);
        return { status: res.status, itemId: res.itemId, privacyTier: item.privacyTier };
      },
      onQuickCapture: async (payload) => {
        if (payload.mode === "store") {
          const res = await store.vault.ingestItem({
            sourceId: "capture:quick",
            externalId: "cap-fixed",
            domain: payload.domain ?? "notes",
            title: payload.text.slice(0, 60),
            rawText: payload.text,
            privacyTier: payload.privacyTier ?? "local_only_sensitive",
          });
          return { ok: true, mode: "store", status: res.status, itemId: res.itemId };
        }
        llmInvoked = true;
        return { ok: true, mode: "ask", reply: "asked" };
      },
    });
    const addr = await server.start();
    try {
      const body = JSON.stringify({
        post_type: "message",
        message_type: "private",
        user_id: 555,
        message_id: 9001,
        raw_message: "帮我记一下周五下午三点牙医复查",
        sender: { nickname: "Bob" },
        time: 1735000010,
      });

      // Unauthenticated request rejected
      const bad = await fetch(`http://${addr.host}:${addr.port}/ingest/qq`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(bad.status).toBe(401);

      // Valid OneBot SHA1 signature accepted
      const sha1 = crypto.createHmac("sha1", secret).update(body, "utf8").digest("hex");
      const ok1 = await fetch(`http://${addr.host}:${addr.port}/ingest/qq`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature": `sha1=${sha1}`,
        },
        body,
      });
      expect(ok1.status).toBe(202);
      expect((await ok1.json()) as { status: string }).toMatchObject({ status: "inserted" });

      // Second delivery is persistently deduplicated as unchanged
      const ok2 = await fetch(`http://${addr.host}:${addr.port}/ingest/qq`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature": `sha1=${sha1}`,
        },
        body,
      });
      expect(ok2.status).toBe(202);
      expect((await ok2.json()) as { status: string }).toMatchObject({ status: "unchanged" });

      // Quick capture mode=store bypasses LLM
      const cap = await fetch(`http://${addr.host}:${addr.port}/api/capture`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: "store",
          text: "静默剪藏一条个人备忘录",
        }),
      });
      expect(cap.status).toBe(200);
      expect(await cap.json()).toMatchObject({ ok: true, mode: "store", status: "inserted" });
      expect(llmInvoked).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it("syncs QQ messages read-only via SSH collector with initial tail, incremental seq cursor, allowlist, and local_only_sensitive", async () => {
    const calls: Array<{ afterSeq: number; initialTail: boolean }> = [];
    const batch1 = [
      {
        seq: 101,
        group_id: 2001,
        id: "aaaaaaaaaaaaaaaaaaaaaaaa",
        at: "2026-12-24T10:00:00.000Z",
        role: "user",
        user_id: 10001,
        nick: "Alice",
        text: "[CQ:at,qq=10002,name=Bob] 明天讨论架构",
      },
      {
        seq: 102,
        group_id: 9999,
        id: "bbbbbbbbbbbbbbbbbbbbbbbb",
        at: "2026-12-24T10:01:00.000Z",
        role: "user",
        user_id: 10003,
        nick: "Other",
        text: "filtered out",
      },
    ];
    const batch2 = [
      {
        seq: 103,
        group_id: 2001,
        id: "cccccccccccccccccccccccc",
        at: "2026-12-25T10:00:00.000Z",
        role: "user",
        user_id: 10002,
        nick: "Bob",
        text: "好的已收到",
      },
    ];

    const s1 = await syncQqViaSsh(store.vault, {
      sshHost: "qqbot-vps",
      allowGroups: new Set(["2001"]),
      fetchRows: async (p) => {
        calls.push({ afterSeq: p.afterSeq, initialTail: p.initialTail });
        return batch1;
      },
    });
    expect(calls[0]).toEqual({ afterSeq: 0, initialTail: true });
    expect(s1.inserted).toBe(1);
    expect(s1.skippedFiltered).toBe(1);
    expect(s1.toSeq).toBe(102);

    // Cloud view must NEVER see local_only_sensitive QQ messages
    const cloudView = await store.vault.search("讨论架构", { maxPrivacyTier: "personal_cloud_ok" });
    expect(cloudView.hits).toHaveLength(0);
    expect(cloudView.redactedLocalOnlyCount).toBe(1);

    // Local view sees cleaned CQ text
    const localView = await store.vault.search("讨论架构", {
      maxPrivacyTier: "local_only_sensitive",
    });
    expect(localView.hits).toHaveLength(1);
    expect(localView.hits[0]?.snippet).toContain("@Bob 明天讨论架构");

    // Second run uses afterSeq = 102 and initialTail = false
    const s2 = await syncQqViaSsh(store.vault, {
      sshHost: "qqbot-vps",
      allowGroups: new Set(["2001"]),
      fetchRows: async (p) => {
        calls.push({ afterSeq: p.afterSeq, initialTail: p.initialTail });
        return batch2;
      },
    });
    expect(calls[1]).toEqual({ afterSeq: 102, initialTail: false });
    expect(s2.inserted).toBe(1);
    expect(s2.fromSeq).toBe(102);
    expect(s2.toSeq).toBe(103);
  });
});
