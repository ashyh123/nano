import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ATTENTION_WEIGHT_DEFAULT,
  ATTENTION_WEIGHT_MAX,
  ATTENTION_WEIGHT_MIN,
  MemoryStore,
  PREFETCH_MAX_BYTES,
} from "./index.js";

describe("Nano 2.0 Stage 2 memory features", () => {
  let tempDir: string;
  let store: MemoryStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pa-stage2-mem-test-"));
    store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
    });
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("L1ContextGraph", () => {
    it("upserts entities, merges aliases, and resolves by id, name, or alias", () => {
      const first = store.graph.upsertEntity({
        name: "Alice",
        entityType: "person",
        aliases: ["Ali"],
        summary: "Backend engineer",
        now: "2026-12-01T00:00:00.000Z",
      });
      const updated = store.graph.upsertEntity({
        name: "  alice ",
        aliases: ["ali", "A. Smith"],
        summary: "Staff backend engineer",
        now: "2026-12-02T00:00:00.000Z",
      });

      expect(updated.id).toBe(first.id);
      expect(updated.entityType).toBe("person");
      expect(updated.aliases).toEqual(["Ali", "A. Smith"]);
      expect(updated.summary).toBe("Staff backend engineer");

      expect(store.graph.findEntity(first.id)?.id).toBe(first.id);
      expect(store.graph.findEntity("ALICE")?.id).toBe(first.id);
      expect(store.graph.findEntity("A. Smith")?.id).toBe(first.id);
    });

    it("supersedes conflicting active edges bi-temporally and supports asOf + history queries", () => {
      const t1 = "2026-12-01T10:00:00.000Z";
      const t2 = "2026-12-10T10:00:00.000Z";
      const tMid = "2026-12-05T10:00:00.000Z";
      const tAfter = "2026-12-15T10:00:00.000Z";

      const res1 = store.graph.addFactEdge({
        srcName: "Alice",
        predicate: "lives_in",
        dstName: "Beijing",
        factText: "Alice lives in Beijing",
        validFrom: t1,
        now: t1,
        sourceRef: "ledger:s1",
      });
      expect(res1.supersededEdgeIds).toEqual([]);

      // Adding identical active fact is idempotent.
      const dup = store.graph.addFactEdge({
        srcName: "Alice",
        predicate: "lives_in",
        dstName: "Beijing",
        factText: "Alice lives in Beijing",
        validFrom: t1,
        now: tMid,
      });
      expect(dup.edge.id).toBe(res1.edge.id);
      expect(dup.supersededEdgeIds).toEqual([]);

      // Conflicting destination closes old edge and links supersededBy.
      const res2 = store.graph.addFactEdge({
        srcName: "Alice",
        predicate: "lives_in",
        dstName: "Shanghai",
        factText: "Alice moved to Shanghai",
        validFrom: t2,
        now: t2,
        sourceRef: "ledger:s2",
      });
      expect(res2.supersededEdgeIds).toEqual([res1.edge.id]);

      // Current active view shows only Shanghai edge.
      const current = store.graph.queryEntity("Alice");
      expect(current?.edges).toHaveLength(1);
      expect(current?.edges[0]?.factText).toBe("Alice moved to Shanghai");
      expect(current?.neighbors.map((n) => n.name)).toEqual(["Shanghai"]);

      // asOf before move returns Beijing edge.
      const past = store.graph.queryEntity("Alice", { asOf: tMid });
      expect(past?.edges).toHaveLength(1);
      expect(past?.edges[0]?.factText).toBe("Alice lives in Beijing");
      expect(past?.neighbors.map((n) => n.name)).toEqual(["Beijing"]);

      // asOf after move returns Shanghai edge.
      const after = store.graph.queryEntity("Alice", { asOf: tAfter });
      expect(after?.edges).toHaveLength(1);
      expect(after?.edges[0]?.factText).toBe("Alice moved to Shanghai");

      // History returns both active and superseded edges with link intact.
      const history = store.graph.listHistoryForEntity("Alice");
      expect(history?.edges).toHaveLength(2);
      const oldEdge = history?.edges.find((e) => e.id === res1.edge.id);
      expect(oldEdge?.validTo).toBe(t2);
      expect(oldEdge?.supersededBy).toBe(res2.edge.id);

      expect(store.graph.getStats()).toEqual({
        entityCount: 3,
        activeEdgeCount: 1,
        supersededEdgeCount: 1,
      });
    });

    it("supports 1-hop vs 2-hop entity queries and 2-hop PPR search", () => {
      store.graph.addFactEdge({
        srcName: "Alice",
        predicate: "works_on",
        dstName: "Atlas",
        factText: "Alice works on Atlas project",
      });
      store.graph.addFactEdge({
        srcName: "Atlas",
        predicate: "uses",
        dstName: "SQLite",
        factText: "Atlas uses SQLite for storage",
      });
      store.graph.addFactEdge({
        srcName: "SQLite",
        predicate: "supports",
        dstName: "FTS5",
        factText: "SQLite supports FTS5 search",
      });

      const oneHop = store.graph.queryEntity("Alice", { hops: 1 });
      expect(oneHop?.edges).toHaveLength(1);
      expect(oneHop?.neighbors.map((n) => n.name)).toEqual(["Atlas"]);

      const twoHop = store.graph.queryEntity("Alice", { hops: 2 });
      expect(twoHop?.edges).toHaveLength(2);
      expect(twoHop?.neighbors.map((n) => n.name).sort()).toEqual(["Atlas", "SQLite"]);

      const hits = store.graph.searchPpr("Alice", { limit: 5 });
      expect(hits.length).toBeGreaterThanOrEqual(2);
      expect(hits[0]?.provenance.layer).toBe("L1_GRAPH");
      expect(hits.some((h) => h.edge.factText.includes("SQLite"))).toBe(true);
      expect(hits[0]?.score).toBeGreaterThan(0);
    });

    it("integrates graph hits into PredictivePrefetcher within byte and time budgets", () => {
      store.graph.addFactEdge({
        srcName: "Atlas",
        predicate: "deployed_to",
        dstName: "Tokyo",
        factText: "Atlas deployed to Tokyo region",
      });

      const res = store.prefetch.prefetch({ userMessage: "Atlas region status" });
      expect(res.bytes).toBeLessThanOrEqual(PREFETCH_MAX_BYTES);
      expect(res.text).toContain("[graph] Atlas deployed to Tokyo region");
      expect(res.provenance.some((p) => p.layer === "L1_GRAPH")).toBe(true);

      // Deduplicates when already pinned in Zone B.
      const deduped = store.prefetch.prefetch({
        userMessage: "Atlas region status",
        pinnedZoneB: "Atlas deployed to Tokyo region",
      });
      expect(deduped.text).not.toContain("[graph] Atlas deployed to Tokyo region");
      expect(deduped.skippedDuplicates).toBeGreaterThanOrEqual(1);
    });
  });

  describe("EvalFlywheel", () => {
    it("detects Chinese and English implicit correction patterns deterministically", () => {
      expect(store.evals.detectImplicitCorrection("不对，重来")).toEqual({
        matched: true,
        pattern: "不对",
      });
      expect(store.evals.detectImplicitCorrection("你记错了，不是这个").matched).toBe(true);
      expect(store.evals.detectImplicitCorrection("搞错了").matched).toBe(true);
      expect(store.evals.detectImplicitCorrection("Please re-do that step").matched).toBe(true);
      expect(store.evals.detectImplicitCorrection("that's wrong, redo it").matched).toBe(true);
      expect(store.evals.detectImplicitCorrection("you remembered wrong").matched).toBe(true);
      expect(store.evals.detectImplicitCorrection("看起来很棒，继续吧")).toEqual({
        matched: false,
      });
    });

    it("records feedback signals, updates statuses, counts, and runs offline recall eval", async () => {
      const c1 = store.evals.recordFeedbackSignal({
        category: "l1_recall",
        signalType: "implicit_correction",
        sourceSessionId: "sess-1",
        sourceTraceId: "trace-1",
        input: "where does Alice live",
        expected: "Shanghai",
      });
      const c2 = store.evals.recordFeedbackSignal({
        category: "l1_recall",
        signalType: "manual",
        input: "what db does Atlas use",
        expected: "Postgres",
      });
      const c3 = store.evals.recordFeedbackSignal({
        category: "triage",
        signalType: "explicit_feedback",
        input: "route browser task",
        antiPattern: "headless",
      });

      expect(c1.status).toBe("candidate");
      expect(store.evals.updateCaseStatus(c1.id, "active")?.status).toBe("active");
      expect(store.evals.updateCaseStatus(c3.id, "retired")?.status).toBe("retired");
      expect(store.evals.updateCaseStatus("missing-id", "active")).toBeNull();

      expect(store.evals.getCounts()).toEqual({
        candidate: 1,
        active: 1,
        retired: 1,
        total: 3,
      });
      expect(store.evals.listCases({ category: "l1_recall" })).toHaveLength(2);
      expect(store.evals.listCases({ status: "active" }).map((c) => c.id)).toEqual([c1.id]);

      const evalResult = await store.evals.runOfflineRecallEval((query) => {
        if (query.includes("Alice")) {
          return ["a", "b", "c", "d", "Alice moved to Shanghai"];
        }
        return ["Atlas uses SQLite"];
      });

      expect(evalResult.total).toBe(2);
      expect(evalResult.passed).toBe(1);
      expect(evalResult.l1RecallAt5).toBeCloseTo(0.5);
      expect(evalResult.results.find((r) => r.caseId === c1.id)?.passed).toBe(true);
      expect(evalResult.results.find((r) => r.caseId === c2.id)?.passed).toBe(false);

      const runs = store.evals.listRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0]?.id).toBe(evalResult.run.id);
    });
  });

  describe("DigestQueue", () => {
    it("enqueues, orders by score, flushes pending items, and clamps source weights", () => {
      const low = store.digestQueue.enqueue({
        source: "rss",
        title: "Low priority",
        body: "FYI update",
        urgency: "low",
        score: 0.2,
        now: "2026-12-25T01:00:00.000Z",
      });
      const high = store.digestQueue.enqueue({
        source: "github",
        title: "PR ready",
        body: "All checks green",
        urgency: "high",
        score: 0.9,
        metaJson: '{"pr":42}',
        now: "2026-12-25T01:01:00.000Z",
      });

      const pending = store.digestQueue.listPending();
      expect(pending.map((item) => item.id)).toEqual([high.id, low.id]);

      const flushed = store.digestQueue.flushPending("2026-12-25T02:00:00.000Z");
      expect(flushed.map((item) => item.id)).toEqual([high.id, low.id]);
      expect(flushed.every((item) => item.status === "delivered")).toBe(true);
      expect(flushed.every((item) => item.deliveredAt === "2026-12-25T02:00:00.000Z")).toBe(true);
      expect(store.digestQueue.listPending()).toEqual([]);

      expect(store.digestQueue.getSourceWeight("github")).toBe(ATTENTION_WEIGHT_DEFAULT);
      expect(store.digestQueue.adjustSourceWeight("github", 0.5)).toBeCloseTo(1.5);
      expect(store.digestQueue.adjustSourceWeight("github", 5)).toBe(ATTENTION_WEIGHT_MAX);
      expect(store.digestQueue.adjustSourceWeight("github", -10)).toBe(ATTENTION_WEIGHT_MIN);
      expect(store.digestQueue.getSourceWeight("github")).toBe(ATTENTION_WEIGHT_MIN);
    });
  });
});
