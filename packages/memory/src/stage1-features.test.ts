import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EMBEDDING_DIMS,
  type EmbeddingProvider,
  type EmbeddingTaskType,
  GeminiEmbeddingProvider,
  L1RightBrain,
  L1VectorStore,
  MemoryStore,
  normalizeL2,
  ObeliskAdapter,
  openMemoryDb,
  PREFETCH_MAX_BYTES,
  PredictivePrefetcher,
} from "./index.js";

function makeUnitVec(axis: number, dims: number = DEFAULT_EMBEDDING_DIMS): Float32Array {
  const vec = new Float32Array(dims);
  vec[axis % dims] = 1;
  return normalizeL2(vec);
}

describe("Nano 2.0 Stage 1 memory features", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pa-stage1-mem-test-"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("L2 Recap session_key migration & fallbackToGlobal", () => {
    it("migrates legacy l2_rolling_recaps without session_key and indexes it", () => {
      const dbPath = join(tempDir, "legacy.db");
      const rawDb = new Database(dbPath);
      rawDb.exec(`
        CREATE TABLE l2_rolling_recaps (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          recap_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      rawDb
        .prepare(
          "INSERT INTO l2_rolling_recaps (id, session_id, recap_json, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(
          "r-legacy",
          "legacy-sess-1",
          JSON.stringify({
            goal: "Legacy goal",
            decisions: [],
            state: "Legacy state",
            artifacts: [],
            risks: [],
            next: [],
            ledgerSessionId: "legacy-sess-1",
            createdAt: "2026-12-20T01:00:00.000Z",
          }),
          "2026-12-20T01:00:00.000Z",
        );
      rawDb.close();

      const migrated = openMemoryDb(dbPath);
      const cols = migrated.prepare("PRAGMA table_info(l2_rolling_recaps)").all() as Array<{
        name: string;
      }>;
      expect(cols.some((c) => c.name === "session_key")).toBe(true);

      const indexes = migrated.prepare("PRAGMA index_list(l2_rolling_recaps)").all() as Array<{
        name: string;
      }>;
      expect(indexes.some((i) => i.name === "idx_l2_recaps_session_key")).toBe(true);

      const row = migrated
        .prepare("SELECT session_key FROM l2_rolling_recaps WHERE id = 'r-legacy'")
        .get() as { session_key: string };
      expect(row.session_key).toBe("legacy-sess-1");
      migrated.close();
    });

    it("saveRecap links sessionKey (defaulting to sessionId) and getLatestRecap supports fallbackToGlobal", () => {
      const store = new MemoryStore({
        dbPath: join(tempDir, "recap-key.db"),
        l0Dir: join(tempDir, "l0"),
      });

      const defaultSaved = store.l2.saveRecap({
        sessionId: "sess-a",
        recap: {
          goal: "Default key goal",
          state: "active",
          createdAt: "2026-12-25T01:00:00.000Z",
        },
      });
      expect(defaultSaved.sessionKey).toBe("sess-a");

      const keyedSaved = store.l2.saveRecap({
        sessionId: "ledger-42",
        sessionKey: "feishu:oc_chat_1",
        recap: {
          goal: "Keyed goal",
          state: "paused",
          createdAt: "2026-12-25T02:00:00.000Z",
        },
      });
      expect(keyedSaved.sessionKey).toBe("feishu:oc_chat_1");

      // Match by session_key OR session_id
      expect(store.l2.getLatestRecap("feishu:oc_chat_1")?.goal).toBe("Keyed goal");
      expect(store.l2.getLatestRecap("ledger-42")?.goal).toBe("Keyed goal");
      expect(store.l2.getLatestRecap("sess-a")?.goal).toBe("Default key goal");

      // Missing scoped key returns null by default, falls back to global when enabled
      expect(store.l2.getLatestRecap("unknown-chat")).toBeNull();
      expect(store.l2.getLatestRecap("unknown-chat", { fallbackToGlobal: true })?.goal).toBe(
        "Keyed goal",
      );

      // renderZoneB keeps isolation by default and honors fallbackToGlobal when passed
      const isolatedZoneB = store.renderZoneB(new Date("2026-12-25T03:00:00.000Z"), {
        sessionId: "unknown-chat",
      });
      expect(isolatedZoneB.text).not.toContain("Keyed goal");

      const fallbackZoneB = store.renderZoneB(new Date("2026-12-25T03:00:00.000Z"), {
        sessionId: "unknown-chat",
        fallbackToGlobal: true,
      });
      expect(fallbackZoneB.text).toContain("Keyed goal");

      store.close();
    });
  });

  describe("ObeliskAdapter RRF merge & obelisk: prefix handling", () => {
    it("merges external Obelisk and local L3 sessions via RRF and dedupes obelisk: prefix", async () => {
      const store = new MemoryStore({
        dbPath: join(tempDir, "obelisk-rrf.db"),
        l0Dir: join(tempDir, "l0"),
      });

      // Local session matching both external ("shared-1" vs "obelisk:shared-1") and local-only
      store.l3.appendSession({
        id: "shared-1",
        summary: "Shared session about router",
        transcriptJsonl: '{"role":"user","text":"router cache tuning"}',
        createdAt: "2026-12-25T01:00:00.000Z",
      });
      store.l3.appendSession({
        id: "local-only-2",
        summary: "Nano local session about router",
        transcriptJsonl: '{"role":"user","text":"router prefetch budget"}',
        createdAt: "2026-12-25T01:05:00.000Z",
      });

      const execFileFn = vi.fn(async (_file: string, args: readonly string[]) => {
        if (args[0] === "--search") {
          return {
            stdout: JSON.stringify([
              {
                id: "ext-only-1",
                title: "External hit",
                snippet: "router telemetry",
                createdAt: "2026-12-25T01:10:00.000Z",
                score: -10,
              },
              {
                id: "obelisk:shared-1",
                title: "Shared external hit",
                snippet: "router cache tuning",
                createdAt: "2026-12-25T01:00:00.000Z",
                score: -8,
              },
            ]),
            stderr: "",
          };
        }
        throw new Error(`Unexpected args: ${args.join(" ")}`);
      });

      const adapter = new ObeliskAdapter(store.l3, {
        binPath: "/usr/local/bin/obelisk",
        execFileFn,
      });

      const res = await adapter.search("router", 5);
      expect(res.source).toBe("obelisk");
      // shared-1 appears in both external (rank 1) and local (rank 0 or 1), deduped to 3 total unique hits
      expect(res.hits).toHaveLength(3);
      const ids = res.hits.map((h) => h.id);
      expect(ids).toContain("ext-only-1");
      expect(ids).toContain("local-only-2");
      expect(ids.filter((id) => id.replace(/^obelisk:/, "") === "shared-1")).toHaveLength(1);
      // Shared hit ranks first because it has RRF contribution from both sources
      expect(res.hits[0]?.id.replace(/^obelisk:/, "")).toBe("shared-1");

      // Provenance reflects each hit's actual layer
      const localProv = res.provenance.find((p) => p.refId === "local-only-2");
      const extProv = res.provenance.find((p) => p.refId === "ext-only-1");
      expect(localProv?.layer).toBe("L3_LEDGER");
      expect(extProv?.layer).toBe("OBELISK");

      store.close();
    });

    it("surfaces local L3 hits when external Obelisk returns zero hits", async () => {
      const store = new MemoryStore({
        dbPath: join(tempDir, "obelisk-empty-ext.db"),
        l0Dir: join(tempDir, "l0"),
      });

      store.l3.appendSession({
        id: "nano-sess-99",
        summary: "Only in Nano",
        transcriptJsonl: '{"role":"user","text":"unique sentinel zebra"}',
        createdAt: "2026-12-25T01:00:00.000Z",
      });

      const adapter = new ObeliskAdapter(store.l3, {
        binPath: "/usr/local/bin/obelisk",
        execFileFn: vi.fn(async () => ({ stdout: "[]", stderr: "" })),
      });

      const res = await adapter.search("zebra", 5);
      expect(res.source).toBe("l3_fallback");
      expect(res.hits.map((h) => h.id)).toEqual(["nano-sess-99"]);
      expect(res.provenance[0]?.layer).toBe("L3_LEDGER");

      store.close();
    });

    it("strips leading obelisk: on drilldown CLI query and falls back to local rawId or prefixed id", async () => {
      const { readFileSync } = await import("node:fs");
      const store = new MemoryStore({
        dbPath: join(tempDir, "obelisk-drill.db"),
        l0Dir: join(tempDir, "l0"),
      });

      store.l3.appendSession({
        id: "claude:abc",
        summary: "Stored without prefix",
        transcriptJsonl: '{"role":"user","text":"hello"}',
        createdAt: "2026-12-25T01:00:00.000Z",
      });

      let seenScript = "";
      const adapter = new ObeliskAdapter(store.l3, {
        binPath: "/usr/local/bin/obelisk",
        execFileFn: vi.fn(async (_file: string, args: readonly string[]) => {
          if (args[0] === "--query" && args[1]) {
            seenScript = readFileSync(args[1], "utf8");
          }
          return { stdout: "null", stderr: "" };
        }),
      });

      const res = await adapter.drilldown("obelisk:claude:abc");
      expect(seenScript).toContain(JSON.stringify("claude:abc"));
      expect(seenScript).not.toContain(JSON.stringify("obelisk:claude:abc"));
      expect(res.source).toBe("l3_fallback");
      expect(res.session?.id).toBe("claude:abc");

      // Also works when L3 stored the prefixed key
      store.l3.appendSession({
        id: "obelisk:codex:xyz",
        summary: "Stored with prefix",
        transcriptJsonl: '{"role":"user","text":"world"}',
        createdAt: "2026-12-25T01:05:00.000Z",
      });
      const res2 = await adapter.drilldown("obelisk:codex:xyz");
      expect(res2.source).toBe("l3_fallback");
      expect(res2.session?.id).toBe("obelisk:codex:xyz");

      store.close();
    });
  });

  describe("Query Embedding LRU cache & batched backfill", () => {
    it("caches RETRIEVAL_QUERY embeddings with LRU eviction and TTL expiry", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-25T00:00:00.000Z"));

      let embedCalls = 0;
      const provider: EmbeddingProvider = {
        model: "mock-lru",
        dims: DEFAULT_EMBEDDING_DIMS,
        async embed(text: string, taskType?: EmbeddingTaskType): Promise<Float32Array> {
          if (taskType === "RETRIEVAL_QUERY") {
            embedCalls += 1;
          }
          return makeUnitVec(text.length);
        },
      };

      const db = openMemoryDb(join(tempDir, "lru.db"));
      const vecStore = new L1VectorStore(db, provider, {
        forceDisableVec0: true,
        queryCacheMaxEntries: 2,
        queryCacheTtlMs: 10_000,
      });

      await vecStore.search("alpha");
      await vecStore.search("alpha");
      expect(embedCalls).toBe(1);

      await vecStore.search("beta");
      expect(embedCalls).toBe(2);

      // Access alpha so beta becomes LRU
      await vecStore.search("alpha");
      expect(embedCalls).toBe(2);

      // Adding gamma evicts beta
      await vecStore.search("gamma");
      expect(embedCalls).toBe(3);

      // alpha is still cached
      await vecStore.search("alpha");
      expect(embedCalls).toBe(3);

      // beta was evicted, so it re-embeds
      await vecStore.search("beta");
      expect(embedCalls).toBe(4);

      // Advance past TTL: cache expires
      vi.advanceTimersByTime(10_001);
      await vecStore.search("beta");
      expect(embedCalls).toBe(5);

      db.close();
    });

    it("GeminiEmbeddingProvider.embedBatch chunks at <= 50 and uses x-goog-api-key header only", async () => {
      const requests: Array<{
        url: string;
        headers: Record<string, string>;
        body: { requests: unknown[] };
      }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { requests: unknown[] };
          const headers = (init?.headers ?? {}) as Record<string, string>;
          requests.push({ url: String(url), headers, body });
          return new Response(
            JSON.stringify({
              embeddings: body.requests.map((_, idx) => ({
                values: Array.from({ length: 4 }, (__, d) => (d === idx % 4 ? 1 : 0)),
              })),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }),
      );

      const provider = new GeminiEmbeddingProvider("fake-key-for-unit-test", {
        model: "gemini-embedding-001",
        dims: 4,
      });
      const texts = Array.from({ length: 105 }, (_, i) => `doc-${i}`);
      const vectors = await provider.embedBatch(texts, "RETRIEVAL_DOCUMENT");

      expect(vectors).toHaveLength(105);
      expect(requests).toHaveLength(3);
      expect(requests.map((r) => r.body.requests.length)).toEqual([50, 50, 5]);
      for (const req of requests) {
        expect(req.url).toContain(":batchEmbedContents");
        expect(req.url).not.toContain("key=");
        expect(req.headers["x-goog-api-key"]).toBe("fake-key-for-unit-test");
      }
    });

    it("backfillEmbeddings uses embedBatch and falls back to single embed on error or missing method", async () => {
      const db = openMemoryDb(join(tempDir, "backfill.db"));
      const batchCalls: string[][] = [];
      const singleCalls: string[] = [];
      let failBatch = false;

      const provider: EmbeddingProvider = {
        model: "mock-batch",
        dims: DEFAULT_EMBEDDING_DIMS,
        async embed(text: string): Promise<Float32Array> {
          singleCalls.push(text);
          return makeUnitVec(1);
        },
        async embedBatch(texts: string[]): Promise<Float32Array[]> {
          batchCalls.push(texts);
          if (failBatch) {
            throw new Error("batch endpoint error");
          }
          return texts.map((_, i) => makeUnitVec(i));
        },
      };

      const l1 = new L1RightBrain(db, undefined, new L1VectorStore(db, provider));
      l1.slots.setSlot("user.lang", "TypeScript");
      l1.topics.upsertTopic({
        slug: "nano-arch",
        title: "Nano Arch",
        summary: "Stage 1 memory upgrades",
      });
      l1.narratives.append("Switched backfill to batch embeddings");

      const first = await l1.backfillEmbeddings(10);
      expect(first).toEqual({ slots: 1, topics: 1, narratives: 1 });
      expect(batchCalls).toHaveLength(1);
      expect(batchCalls[0]).toHaveLength(3);
      expect(singleCalls).toHaveLength(0);

      // New items with failing embedBatch -> falls back to single embed()
      failBatch = true;
      l1.narratives.append("Fallback note one");
      l1.narratives.append("Fallback note two");
      const second = await l1.backfillEmbeddings(10);
      expect(second).toEqual({ slots: 0, topics: 0, narratives: 2 });
      expect(singleCalls).toHaveLength(2);

      // Missing embedBatch -> uses single embed()
      const singleOnlyProvider: EmbeddingProvider = {
        model: "mock-batch",
        dims: DEFAULT_EMBEDDING_DIMS,
        async embed(text: string): Promise<Float32Array> {
          singleCalls.push(text);
          return makeUnitVec(2);
        },
      };
      const l1Single = new L1RightBrain(db, undefined, new L1VectorStore(db, singleOnlyProvider));
      l1Single.narratives.append("Single-only note");
      const third = await l1Single.backfillEmbeddings(10);
      expect(third).toEqual({ slots: 0, topics: 0, narratives: 1 });
      expect(singleCalls).toHaveLength(3);

      db.close();
    });
  });

  describe("PredictivePrefetcher", () => {
    it("matches slots/topics/narratives, dedupes pinnedZoneB, enforces 1200B cap & soft budget", () => {
      const store = new MemoryStore({
        dbPath: join(tempDir, "prefetch.db"),
        l0Dir: join(tempDir, "l0"),
      });

      store.l1.slots.setSlot("deploy.target", "cloudflare");
      store.l1.slots.setSlot("user.timezone", "UTC+8");
      store.l1.topics.upsertTopic({
        slug: "cloudflare-cache",
        title: "Cloudflare Cache",
        summary: "Keep Zone A and Zone B byte-stable across turns",
      });
      store.l1.topics.upsertTopic({
        slug: "pinned-topic",
        title: "Cloudflare Pinned",
        summary: "Already in Zone B",
      });
      store.l1.narratives.append("Cloudflare worker deploy latency stayed under 25ms");

      // Add extra long narratives to exercise the 1200B UTF-8 cap
      for (let i = 0; i < 8; i++) {
        store.l1.narratives.append(
          `Cloudflare benchmark record ${i}: ${"字".repeat(60)}`,
          ["cloudflare"],
          1.0,
        );
      }

      const pinnedZoneB = [
        "### State Slots",
        "- user.timezone: UTC+8",
        "### Topic Index",
        "- [pinned-topic] Cloudflare Pinned: Already in Zone B",
      ].join("\n");

      const result = store.prefetch.prefetch({
        userMessage: "Check cloudflare deploy timezone cache",
        pinnedZoneB,
      });

      expect(result.text.startsWith("[Prefetched Context]\n")).toBe(true);
      expect(result.bytes).toBeLessThanOrEqual(PREFETCH_MAX_BYTES);
      expect(Buffer.byteLength(result.text, "utf8")).toBe(result.bytes);
      expect(result.text).toContain("deploy.target: cloudflare");
      expect(result.text).toContain("cloudflare-cache");
      expect(result.text).not.toContain("user.timezone: UTC+8");
      expect(result.text).not.toContain("[pinned-topic]");
      expect(result.skippedDuplicates).toBeGreaterThanOrEqual(2);
      expect(result.provenance.length).toBeGreaterThan(0);
      expect(result.elapsedMs).toBeLessThan(100);

      // Soft budget = 0 forces immediate cutoff
      const zeroBudget = new PredictivePrefetcher(store.l1, { budgetMs: 0 });
      const timedOut = zeroBudget.prefetch({ userMessage: "cloudflare" });
      expect(timedOut.budgetExceeded).toBe(true);
      expect(timedOut.text).toBe("");

      store.close();
    });
  });

  describe("TelemetryLedger", () => {
    it("records spans, queries traces, summarizes with cacheHitRate & savings, and reports today spend", () => {
      const store = new MemoryStore({
        dbPath: join(tempDir, "telemetry.db"),
        l0Dir: join(tempDir, "l0"),
      });

      store.telemetry.recordSpan({
        spanId: "s-1",
        traceId: "tr-1",
        operation: "router_turn",
        provider: "google",
        model: "gemini-2.5-flash",
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 3000,
        cacheWriteTokens: 500,
        thinkingTokens: 150,
        costUsd: 0.01,
        latencyMs: 120,
        promptPrefixSha256: "sha-prefix-1",
        status: "ok",
        createdAt: "2026-12-25T01:00:00.000Z",
      });

      store.telemetry.recordSpan({
        spanId: "s-2",
        traceId: "tr-1",
        parentSpanId: "s-1",
        operation: "worker_run",
        provider: "anthropic",
        model: "claude-sonnet-4",
        inputTokens: 500,
        outputTokens: 400,
        cacheReadTokens: 500,
        cacheWriteTokens: 0,
        thinkingTokens: 50,
        costUsd: 0.04,
        latencyMs: 800,
        status: "ok",
        createdAt: "2026-12-25T01:01:00.000Z",
      });

      // Earlier day span should be excluded from getTodaySpendUsd(2026-12-25)
      store.telemetry.recordSpan({
        spanId: "s-old",
        traceId: "tr-old",
        operation: "dreaming",
        model: "gemini-2.5-flash",
        inputTokens: 200,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        thinkingTokens: 0,
        costUsd: 0.25,
        latencyMs: 500,
        status: "ok",
        createdAt: "2026-12-24T23:59:00.000Z",
      });

      const trace = store.telemetry.getTrace("tr-1");
      expect(trace).toHaveLength(2);
      expect(trace[0]?.spanId).toBe("s-1");
      expect(trace[1]?.parentSpanId).toBe("s-1");

      const summary = store.telemetry.summarize({
        sinceIso: "2026-12-25T00:00:00.000Z",
        untilIso: "2026-12-25T23:59:59.999Z",
      });
      expect(summary.spanCount).toBe(2);
      expect(summary.totalCostUsd).toBeCloseTo(0.05, 6);
      expect(summary.inputTokens).toBe(1500);
      expect(summary.outputTokens).toBe(600);
      expect(summary.cacheReadTokens).toBe(3500);
      expect(summary.cacheWriteTokens).toBe(500);
      expect(summary.thinkingTokens).toBe(200);
      // 3500 / (1500 + 3500) = 0.7
      expect(summary.cacheHitRate).toBeCloseTo(0.7, 6);
      // Conservative default saving: (3500 / 1M) * (0.50 - 0.05) = 0.001575
      expect(summary.estimatedCacheSavingsUsd).toBeCloseTo(0.001575, 6);
      expect(summary.byOperation.router_turn?.spanCount).toBe(1);
      expect(summary.byOperation.worker_run?.avgLatencyMs).toBe(800);
      expect(summary.byModel["gemini-2.5-flash"]?.costUsd).toBeCloseTo(0.01, 6);
      expect(summary.byModel["claude-sonnet-4"]?.costUsd).toBeCloseTo(0.04, 6);

      // Custom rate map
      const customSummary = store.telemetry.summarize({
        sinceIso: "2026-12-25T00:00:00.000Z",
        inputRatePer1M: { "claude-sonnet-4": 3.0 },
        cacheReadRatePer1M: { "claude-sonnet-4": 0.3 },
      });
      // gemini: 3000/1M * 0.45 = 0.00135; claude: 500/1M * 2.7 = 0.00135 => 0.0027
      expect(customSummary.estimatedCacheSavingsUsd).toBeCloseTo(0.0027, 6);

      expect(store.telemetry.getTodaySpendUsd(new Date("2026-12-25T12:00:00.000Z"))).toBeCloseTo(
        0.05,
        6,
      );
      expect(store.telemetry.getTodaySpendUsd(new Date("2026-12-24T12:00:00.000Z"))).toBeCloseTo(
        0.25,
        6,
      );

      store.close();
    });
  });
});
