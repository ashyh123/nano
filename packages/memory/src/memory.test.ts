import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  L0BudgetExceededError,
  loadL0StaticCore,
  MemoryStore,
  openMemoryDb,
  openSqliteDb,
  sanitizeFtsQuery,
} from "./index.js";

describe("@pa/memory", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pa-memory-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("L0 static core", () => {
    it("auto-bootstraps from data.example/l0, enforces <= 8KB, and returns stable sha256", () => {
      const l0Dir = join(tempDir, "l0");
      const first = loadL0StaticCore(l0Dir);
      const second = loadL0StaticCore(l0Dir);

      expect(first.frozen).toBe(true);
      expect(Object.isFrozen(first)).toBe(true);
      expect(first.bytes).toBeGreaterThan(0);
      expect(first.bytes).toBeLessThanOrEqual(8192);
      expect(first.sha256).toBe(second.sha256);
      expect(first.text).toContain("# Identity");
      expect(first.text).toContain("# User Profile");
      expect(first.text).toContain("# Hard Rules");
      expect(first.text.indexOf("# Identity")).toBeLessThan(first.text.indexOf("# User Profile"));
      expect(first.text.indexOf("# User Profile")).toBeLessThan(first.text.indexOf("# Hard Rules"));
    });

    it("rejects L0 static core exceeding 8192 UTF-8 bytes", () => {
      const l0Dir = join(tempDir, "l0-over");
      loadL0StaticCore(l0Dir);
      writeFileSync(join(l0Dir, "rules.md"), "a".repeat(8200), "utf8");

      expect(() => loadL0StaticCore(l0Dir)).toThrow(L0BudgetExceededError);
    });
  });

  describe("L1 right brain", () => {
    it("overwrites state slots with version increment and filters by prefix", () => {
      const store = new MemoryStore({
        dbPath: join(tempDir, "memory.db"),
        l0Dir: join(tempDir, "l0"),
      });

      const v1 = store.l1.slots.setSlot("user.tz", "America/Los_Angeles", "cli");
      expect(v1.version).toBe(1);
      expect(v1.value).toBe("America/Los_Angeles");

      const v2 = store.l1.slots.setSlot("user.tz", "Asia/Shanghai", "chat");
      expect(v2.version).toBe(2);
      expect(v2.value).toBe("Asia/Shanghai");
      expect(v2.source).toBe("chat");

      store.l1.slots.setSlot("env.os", "macOS");

      const fetched = store.l1.slots.getSlot("user.tz");
      expect(fetched?.version).toBe(2);
      expect(fetched?.value).toBe("Asia/Shanghai");

      const userSlots = store.l1.slots.listSlots("user.");
      expect(userSlots).toHaveLength(1);
      expect(userSlots[0]?.key).toBe("user.tz");

      store.close();
    });

    it("ranks narratives with 10-day half-life decay and returns unified provenance", () => {
      const store = new MemoryStore({
        dbPath: join(tempDir, "memory.db"),
        l0Dir: join(tempDir, "l0"),
      });

      const now = new Date("2026-12-20T00:00:00.000Z");
      const tenDaysAgo = new Date(now.getTime() - 10 * 86_400_000).toISOString();
      const twentyDaysAgo = new Date(now.getTime() - 20 * 86_400_000).toISOString();
      const today = now.toISOString();

      store.l1.narratives.append(
        "Deployed worker daemon twenty days ago",
        ["deploy"],
        1.0,
        twentyDaysAgo,
      );
      store.l1.narratives.append(
        "Deployed worker daemon ten days ago",
        ["deploy"],
        1.0,
        tenDaysAgo,
      );
      store.l1.narratives.append("Deployed worker daemon today", ["deploy"], 1.0, today);

      store.l1.slots.setSlot("deploy.target", "macOS", "test");

      const recalled = store.l1.recall("deploy", { limit: 10, now });
      expect(recalled.narratives).toHaveLength(3);
      expect(recalled.narratives[0]?.content).toContain("today");
      expect(recalled.narratives[1]?.content).toContain("ten days ago");
      expect(recalled.narratives[2]?.content).toContain("twenty days ago");

      // Verify ~0.5x decay per 10 days when text relevance and importance match
      const [n0, n1, n2] = recalled.narratives;
      expect(n0).toBeDefined();
      expect(n1).toBeDefined();
      expect(n2).toBeDefined();
      if (!n0 || !n1 || !n2) {
        throw new Error("Expected 3 recalled narratives");
      }
      const ratio10 = n1.score / n0.score;
      const ratio20 = n2.score / n0.score;
      expect(ratio10).toBeCloseTo(0.5, 4);
      expect(ratio20).toBeCloseTo(0.25, 4);

      expect(recalled.slots).toHaveLength(1);
      expect(recalled.provenance.some((p) => p.layer === "L1_SLOT")).toBe(true);
      expect(recalled.provenance.some((p) => p.layer === "L1_NARRATIVE")).toBe(true);

      store.close();
    });
  });

  describe("FTS5 query sanitization", () => {
    it("sanitizes colons, hyphens, punctuation, and Chinese text without SQLite errors", () => {
      const db = openMemoryDb(join(tempDir, "fts.db"));
      const store = new MemoryStore({
        dbPath: join(tempDir, "fts.db"),
        l0Dir: join(tempDir, "l0"),
      });

      store.l1.narratives.append("Error code: ECONNREFUSED-443 in 中文记忆系统测试", ["error"]);

      const queries = [
        "code: ECONNREFUSED-443",
        "***",
        "",
        'foo:bar (baz) "unclosed AND OR NOT',
        "中文记忆系统测试",
        "--- !!! ???",
      ];

      for (const q of queries) {
        expect(() => store.l1.narratives.recall(q, 5)).not.toThrow();
        expect(() => store.l3.searchSessions(q, 5)).not.toThrow();
        expect(() => store.l3.searchFailures(q, 5)).not.toThrow();
      }

      expect(sanitizeFtsQuery("foo:bar-baz")).toBe('"foo" "bar" "baz"');
      expect(sanitizeFtsQuery("--- !!!")).toBe("");
      expect(sanitizeFtsQuery("*")).toBe("");

      const zhMatches = store.l1.narratives.recall("中文记忆系统测试", 5);
      expect(zhMatches).toHaveLength(1);

      store.close();
      db.close();
    });
  });

  describe("L2 compaction -> L3 archive & drilldown", () => {
    it("atomically archives transcript to l3_sessions and retrieves via FTS5 + drilldown", () => {
      const store = new MemoryStore({
        dbPath: join(tempDir, "memory.db"),
        l0Dir: join(tempDir, "l0"),
      });

      const transcript = [
        JSON.stringify({ role: "user", text: "Build the memory package" }),
        JSON.stringify({ role: "assistant", text: "Implemented SQLite FTS5 ledger" }),
      ].join("\n");

      const result = store.l2.recordCompaction({
        sessionId: "sess-001",
        channel: "telegram",
        transcriptJsonl: transcript,
        recap: {
          goal: "Build @pa/memory",
          decisions: ["Use better-sqlite3 with WAL mode"],
          state: "L0-L3 implemented",
          artifacts: ["packages/memory/src/db.ts"],
          risks: [],
          next: ["Run vitest"],
        },
      });

      expect(result.ledgerSessionId).toBe("sess-001");
      const latest = store.l2.getLatestRecap();
      expect(latest?.ledgerSessionId).toBe("sess-001");
      expect(latest?.goal).toBe("Build @pa/memory");

      const found = store.l3.searchSessions("FTS5 ledger");
      expect(found).toHaveLength(1);
      expect(found[0]?.id).toBe("sess-001");

      const full = store.l3.drilldown("sess-001");
      expect(full?.transcriptJsonl).toBe(transcript);
      expect(full?.channel).toBe("telegram");

      store.close();
    });

    it("isolates getLatestRecap(sessionId) and renderZoneB per thread while keeping getLatestRecap() global", () => {
      const store = new MemoryStore({
        dbPath: join(tempDir, "thread-recap.db"),
        l0Dir: join(tempDir, "l0"),
      });

      store.l2.recordCompaction({
        sessionId: "thread-alpha",
        transcriptJsonl: '{"role":"user","text":"alpha"}',
        recap: {
          goal: "Alpha thread goal",
          decisions: ["Alpha decision"],
          state: "Alpha state",
          createdAt: "2026-12-20T10:00:00.000Z",
        },
      });
      store.l2.recordCompaction({
        sessionId: "thread-beta",
        transcriptJsonl: '{"role":"user","text":"beta"}',
        recap: {
          goal: "Beta thread goal",
          decisions: ["Beta decision"],
          state: "Beta state",
          createdAt: "2026-12-20T11:00:00.000Z",
        },
      });

      expect(store.l2.getLatestRecap()?.ledgerSessionId).toBe("thread-beta");
      expect(store.l2.getLatestRecap("thread-alpha")?.goal).toBe("Alpha thread goal");
      expect(store.l2.getLatestRecap("thread-beta")?.goal).toBe("Beta thread goal");
      expect(store.l2.getLatestRecap("thread-missing")).toBeNull();
      expect(store.l2.getLatestRecap("")?.ledgerSessionId).toBe("thread-beta");

      const zoneBAlpha = store.renderZoneB(new Date("2026-12-20T12:00:00.000Z"), {
        sessionId: "thread-alpha",
      });
      expect(zoneBAlpha.text).toContain("Alpha thread goal");
      expect(zoneBAlpha.text).not.toContain("Beta thread goal");

      const zoneBGlobal = store.renderZoneB(new Date("2026-12-20T12:00:00.000Z"));
      expect(zoneBGlobal.text).toContain("Beta thread goal");

      store.close();
    });
  });

  describe("SQLite busy_timeout", () => {
    it("configures busy_timeout = 5000 for both writable and readonly connections", () => {
      const dbPath = join(tempDir, "busy.db");
      const rw = openSqliteDb(dbPath);
      expect(rw.pragma("busy_timeout", { simple: true })).toBe(5000);
      rw.exec("CREATE TABLE IF NOT EXISTS probe (id INTEGER PRIMARY KEY)");
      rw.close();

      const ro = openSqliteDb(dbPath, undefined, { readonly: true });
      expect(ro.pragma("busy_timeout", { simple: true })).toBe(5000);
      ro.close();
    });
  });

  describe("L3 trails, failures, and pa-ledger CLI", () => {
    it("queries trails and failures via pa-ledger CLI with --json", () => {
      const dbPath = join(tempDir, "cli-memory.db");
      const store = new MemoryStore({
        dbPath,
        l0Dir: join(tempDir, "l0"),
      });

      store.l3.appendSession({
        id: "sess-cli-1",
        channel: "cli",
        summary: "Investigated gateway timeout",
        transcriptJsonl: '{"msg":"timeout on port 8080"}',
      });
      store.l3.appendFileTrail({
        taskId: "task-42",
        sessionId: "sess-cli-1",
        filePath: "packages/memory/src/db.ts",
        changeType: "modify",
        diffSummary: "Added WAL pragma",
      });
      store.l3.appendFailure({
        taskId: "task-42",
        workerKind: "claude-code",
        commandOrAction: "pnpm test",
        exitCode: 1,
        stderr: "ENOENT: missing fixture file",
        resolution: "Created fixture",
      });
      store.close();

      const cliDist = resolve(import.meta.dirname, "../dist/cli.js");

      const searchOut = execFileSync(
        "node",
        [cliDist, "search", "gateway", "--db", dbPath, "--json"],
        { encoding: "utf8" },
      );
      const sessions = JSON.parse(searchOut) as Array<{ id: string }>;
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.id).toBe("sess-cli-1");

      const drillOut = execFileSync(
        "node",
        [cliDist, "drilldown", "sess-cli-1", "--db", dbPath, "--json"],
        { encoding: "utf8" },
      );
      const session = JSON.parse(drillOut) as { id: string; transcriptJsonl: string };
      expect(session.id).toBe("sess-cli-1");
      expect(session.transcriptJsonl).toContain("timeout on port 8080");

      const trailsOut = execFileSync(
        "node",
        [cliDist, "trails", "--task", "task-42", "--db", dbPath, "--json"],
        { encoding: "utf8" },
      );
      const trails = JSON.parse(trailsOut) as Array<{ filePath: string }>;
      expect(trails).toHaveLength(1);
      expect(trails[0]?.filePath).toBe("packages/memory/src/db.ts");

      const failOut = execFileSync(
        "node",
        [cliDist, "failures", "ENOENT", "--db", dbPath, "--json"],
        { encoding: "utf8" },
      );
      const failures = JSON.parse(failOut) as Array<{ exitCode: number }>;
      expect(failures).toHaveLength(1);
      expect(failures[0]?.exitCode).toBe(1);
    });
  });
});
