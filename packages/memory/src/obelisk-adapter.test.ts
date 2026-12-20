import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore, ObeliskAdapter } from "./index.js";

const NOISY_STDERR = [
  "Warning: incomplete hermes source inventory at ~/.hermes/state.db: Unsupported Hermes schema version 25: sessions is missing hidden",
  "(node:12345) ExperimentalWarning: SQLite is an experimental feature and might change at any time",
  "(Use `node --trace-warnings ...` to show where the warning was created)",
].join("\n");

describe("ObeliskAdapter", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pa-obelisk-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("falls back transparently to L3Ledger when obelisk binary is unavailable", async () => {
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
      obelisk: {
        execFileFn: vi.fn(async () => {
          throw new Error("ENOENT: obelisk not found");
        }),
      },
    });

    store.l3.appendSession({
      id: "sess-l3-1",
      summary: "Discussed SQLite WAL mode",
      transcriptJsonl: '{"role":"user","content":"enable WAL mode for SQLite"}',
      createdAt: "2026-12-18T08:00:00.000Z",
    });

    const status = await store.obelisk.status();
    expect(status.available).toBe(false);
    expect(status.source).toBe("l3_fallback");

    const searchRes = await store.obelisk.search("WAL", 5);
    expect(searchRes.source).toBe("l3_fallback");
    expect(searchRes.hits).toHaveLength(1);
    expect(searchRes.hits[0]?.id).toBe("sess-l3-1");
    expect(searchRes.provenance[0]?.layer).toBe("L3_LEDGER");

    const drillRes = await store.obelisk.drilldown("sess-l3-1");
    expect(drillRes.source).toBe("l3_fallback");
    expect(drillRes.session?.id).toBe("sess-l3-1");
    expect(drillRes.provenance[0]?.layer).toBe("L3_LEDGER");

    store.close();
  });

  it("uses @obelisk-apps/cli@0.5.0 --version, --search, and --query and ignores stderr warnings", async () => {
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
    });

    let capturedQueryPath: string | null = null;
    let capturedQueryScript: string | null = null;

    const execFileFn = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === "--version") {
        return {
          stdout: "0.5.0\n",
          stderr: "(node:12345) ExperimentalWarning: SQLite is an experimental feature\n",
        };
      }
      if (args[0] === "--search") {
        return {
          stdout: JSON.stringify([
            {
              message: {
                uuid: "antigravity:sess-real-1:L000002:2-text",
                text: "Reviewed Zone B 4KB budget for personal-agent router.",
                content_type: "text",
                is_meta: 0,
                role: "assistant",
                timestamp: "2026-12-19T07:21:57.000Z",
                model: null,
                cwd: null,
                visibility: "visible",
                source: "antigravity",
              },
              session: {
                id: "antigravity:sess-real-1",
                title: "personal-agent budget check",
                project: null,
                started_at: "2026-12-19T07:21:56.000Z",
                source: "antigravity",
              },
              rank: -13.610115943259926,
              context: [
                {
                  uuid: "antigravity:sess-real-1:L000001",
                  text: "Check the router budget",
                  content_type: "text",
                  is_meta: 0,
                  role: "user",
                  timestamp: "2026-12-19T07:21:56.000Z",
                  model: null,
                  visibility: "visible",
                  source: "antigravity",
                },
              ],
            },
          ]),
          stderr: NOISY_STDERR,
        };
      }
      if (args[0] === "--query") {
        capturedQueryPath = args[1] ?? null;
        if (capturedQueryPath) {
          capturedQueryScript = readFileSync(capturedQueryPath, "utf8");
        }
        return {
          stdout: JSON.stringify({
            session: {
              id: "antigravity:sess-real-1",
              title: "personal-agent budget check",
              project: null,
              started_at: "2026-12-19T07:21:56.000Z",
              ended_at: "2026-12-19T07:24:00.000Z",
              source: "antigravity",
            },
            messages: [
              {
                uuid: "antigravity:sess-real-1:L000001",
                role: "user",
                text: "Check the router budget",
                timestamp: "2026-12-19T07:21:56.000Z",
              },
              {
                uuid: "antigravity:sess-real-1:L000002:2-text",
                role: "assistant",
                text: "Zone B <= 4KB",
                timestamp: "2026-12-19T07:21:57.000Z",
              },
            ],
          }),
          stderr: NOISY_STDERR,
        };
      }
      throw new Error(`Unexpected args: ${args.join(" ")}`);
    });

    const adapter = new ObeliskAdapter(store.l3, {
      binPath: "/Users/ashyh666/.local/bin/obelisk",
      execFileFn,
    });

    const status = await adapter.status();
    expect(status.available).toBe(true);
    expect(status.source).toBe("obelisk");
    expect(status.detail).toBe("0.5.0");

    const dangerousQuery = "foo; rm -rf / && $(whoami)";
    const searchRes = await adapter.search(dangerousQuery, 3);
    expect(searchRes.source).toBe("obelisk");
    expect(searchRes.hits).toHaveLength(1);
    expect(searchRes.hits[0]).toEqual({
      id: "antigravity:sess-real-1",
      title: "personal-agent budget check",
      snippet: "Reviewed Zone B 4KB budget for personal-agent router.",
      createdAt: "2026-12-19T07:21:57.000Z",
      score: -13.610115943259926,
      sessionId: "antigravity:sess-real-1",
      messageUuid: "antigravity:sess-real-1:L000002:2-text",
    });
    expect(searchRes.provenance[0]?.layer).toBe("OBELISK");
    expect(searchRes.provenance[0]?.refId).toBe("antigravity:sess-real-1");
    expect(searchRes.provenance[0]?.score).toBe(-13.610115943259926);
    expect(execFileFn).toHaveBeenCalledWith(
      "/Users/ashyh666/.local/bin/obelisk",
      ["--search", dangerousQuery, "--limit", "3"],
      { timeout: 5000 },
    );

    const drillRes = await adapter.drilldown("antigravity:sess-real-1");
    expect(drillRes.source).toBe("obelisk");
    expect(drillRes.session?.id).toBe("antigravity:sess-real-1");
    expect(drillRes.session?.channel).toBe("antigravity");
    expect(drillRes.session?.summary).toBe("personal-agent budget check");
    expect(drillRes.session?.createdAt).toBe("2026-12-19T07:21:56.000Z");
    const jsonlLines = drillRes.session?.transcriptJsonl.split("\n") ?? [];
    expect(jsonlLines).toHaveLength(2);
    expect(JSON.parse(jsonlLines[1] ?? "{}")).toMatchObject({
      role: "assistant",
      text: "Zone B <= 4KB",
    });
    expect(drillRes.provenance[0]?.layer).toBe("OBELISK");

    expect(capturedQueryScript).toContain(JSON.stringify("antigravity:sess-real-1"));
    expect(capturedQueryScript).toContain("sessions(");
    expect(capturedQueryScript).toContain("thread(");
    expect(capturedQueryPath).not.toBeNull();
    expect(existsSync(capturedQueryPath ?? "")).toBe(false);

    store.close();
  });

  it("keeps legacy flat-object normalization for search and drilldown", async () => {
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
    });

    const execFileFn = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === "--search") {
        return {
          stdout: JSON.stringify({
            hits: [
              {
                id: "ob-legacy-1",
                title: "Legacy hit",
                summary: "Flat object schema",
                created_at: "2026-12-18T09:00:00.000Z",
                score: 0.95,
              },
            ],
          }),
          stderr: "",
        };
      }
      if (args[0] === "--query") {
        return {
          stdout: JSON.stringify({
            id: "ob-legacy-1",
            channel: "cli",
            summary: "Legacy hit",
            transcriptJsonl: '{"role":"assistant","content":"ok"}',
            createdAt: "2026-12-18T09:00:00.000Z",
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected args: ${args.join(" ")}`);
    });

    const adapter = new ObeliskAdapter(store.l3, {
      binPath: "/usr/local/bin/obelisk",
      execFileFn,
    });

    const searchRes = await adapter.search("legacy", 5);
    expect(searchRes.source).toBe("obelisk");
    expect(searchRes.hits[0]).toEqual({
      id: "ob-legacy-1",
      title: "Legacy hit",
      snippet: "Flat object schema",
      createdAt: "2026-12-18T09:00:00.000Z",
      score: 0.95,
    });

    const drillRes = await adapter.drilldown("ob-legacy-1");
    expect(drillRes.source).toBe("obelisk");
    expect(drillRes.session?.id).toBe("ob-legacy-1");
    expect(drillRes.session?.transcriptJsonl).toBe('{"role":"assistant","content":"ok"}');

    store.close();
  });

  it("falls back to L3Ledger on invalid JSON, CLI error payload, timeout, or null query result", async () => {
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
    });

    store.l3.appendSession({
      id: "sess-fallback-2",
      summary: "Fallback target",
      transcriptJsonl: '{"role":"user","content":"timeout fallback check"}',
      createdAt: "2026-12-18T10:00:00.000Z",
    });

    const nonJsonAdapter = new ObeliskAdapter(store.l3, {
      binPath: "/Users/ashyh666/.local/bin/obelisk",
      execFileFn: vi.fn(async () => ({ stdout: "not-json{", stderr: "" })),
    });
    expect((await nonJsonAdapter.search("timeout")).source).toBe("l3_fallback");
    expect((await nonJsonAdapter.drilldown("sess-fallback-2")).source).toBe("l3_fallback");

    const errorPayloadAdapter = new ObeliskAdapter(store.l3, {
      binPath: "/Users/ashyh666/.local/bin/obelisk",
      execFileFn: vi.fn(async () => ({
        stdout: JSON.stringify({ error: "index read-only" }),
        stderr: "",
      })),
    });
    expect((await errorPayloadAdapter.search("timeout")).source).toBe("l3_fallback");
    expect((await errorPayloadAdapter.drilldown("sess-fallback-2")).source).toBe("l3_fallback");

    const nullDrilldownAdapter = new ObeliskAdapter(store.l3, {
      binPath: "/Users/ashyh666/.local/bin/obelisk",
      execFileFn: vi.fn(async () => ({ stdout: "null\n", stderr: NOISY_STDERR })),
    });
    const drillRes = await nullDrilldownAdapter.drilldown("sess-fallback-2");
    expect(drillRes.source).toBe("l3_fallback");
    expect(drillRes.session?.id).toBe("sess-fallback-2");

    const timeoutAdapter = new ObeliskAdapter(store.l3, {
      binPath: "/Users/ashyh666/.local/bin/obelisk",
      execFileFn: vi.fn(async () => {
        throw new Error("ETIMEDOUT");
      }),
    });
    expect((await timeoutAdapter.search("timeout")).source).toBe("l3_fallback");

    store.close();
  });

  it("falls back to L3Ledger on unexpected non-array JSON search payloads and retries binary lookup after miss", async () => {
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
    });

    store.l3.appendSession({
      id: "sess-fallback-shape",
      summary: "Fallback shape target",
      transcriptJsonl: '{"role":"user","content":"shape check fallback"}',
      createdAt: "2026-12-18T11:00:00.000Z",
    });

    for (const badPayload of ["{}", '{"ok":true}', '"plain string"', "42", "null"]) {
      const adapter = new ObeliskAdapter(store.l3, {
        binPath: "/usr/local/bin/obelisk",
        execFileFn: vi.fn(async () => ({ stdout: badPayload, stderr: "" })),
      });
      const res = await adapter.search("shape", 5);
      expect(res.source).toBe("l3_fallback");
      expect(res.hits[0]?.id).toBe("sess-fallback-shape");
    }

    // Lookup miss must not be cached permanently
    let installed = false;
    const execFileFn = vi.fn(async (file: string, args: readonly string[]) => {
      if (file === "which" && args[0] === "obelisk") {
        if (!installed) {
          throw new Error("not found");
        }
        return { stdout: "/opt/bin/obelisk\n", stderr: "" };
      }
      if (file === "/opt/bin/obelisk" && args[0] === "--version") {
        return { stdout: "0.5.0\n", stderr: "" };
      }
      throw new Error(`Unexpected call: ${file} ${args.join(" ")}`);
    });

    const dynamicAdapter = new ObeliskAdapter(store.l3, { execFileFn });
    const before = await dynamicAdapter.status();
    expect(before.available).toBe(false);

    installed = true;
    const after = await dynamicAdapter.status();
    expect(after.available).toBe(true);
    expect(after.binPath).toBe("/opt/bin/obelisk");

    store.close();
  });

  it("rebuildIndex runs --build with 30s timeout and returns ok=false without throwing on failure or missing binary", async () => {
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
    });

    const missingAdapter = new ObeliskAdapter(store.l3, {
      execFileFn: vi.fn(async () => {
        throw new Error("ENOENT: which failed");
      }),
    });
    const missingRes = await missingAdapter.rebuildIndex();
    expect(missingRes.ok).toBe(false);
    expect(missingRes.detail).toContain("not found");

    const okExec = vi.fn(async () => ({
      stdout: JSON.stringify({ ok: true, db: "/tmp/obelisk.sqlite" }),
      stderr: NOISY_STDERR,
    }));
    const okAdapter = new ObeliskAdapter(store.l3, {
      binPath: "/usr/local/bin/obelisk",
      execFileFn: okExec,
    });
    const okRes = await okAdapter.rebuildIndex();
    expect(okRes.ok).toBe(true);
    expect(okRes.detail).toContain("/tmp/obelisk.sqlite");
    expect(okExec).toHaveBeenCalledWith("/usr/local/bin/obelisk", ["--build"], {
      timeout: 30_000,
    });

    const cliErrAdapter = new ObeliskAdapter(store.l3, {
      binPath: "/usr/local/bin/obelisk",
      execFileFn: vi.fn(async () => ({
        stdout: JSON.stringify({ error: "writer_busy" }),
        stderr: "",
      })),
    });
    const cliErrRes = await cliErrAdapter.rebuildIndex();
    expect(cliErrRes).toEqual({ ok: false, detail: "writer_busy" });

    const throwAdapter = new ObeliskAdapter(store.l3, {
      binPath: "/usr/local/bin/obelisk",
      execFileFn: vi.fn(async () => {
        throw new Error("ETIMEDOUT");
      }),
    });
    const throwRes = await throwAdapter.rebuildIndex();
    expect(throwRes).toEqual({ ok: false, detail: "ETIMEDOUT" });

    store.close();
  });

  it("listSessionsAfter queries sessions with --query, caps transcriptJsonl, cleans up temp files, and falls back to []", async () => {
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
    });

    const capturedScripts: string[] = [];
    const capturedPaths: string[] = [];
    const hugeTranscript = "x".repeat(5_500);

    const execFileFn = vi.fn(async (_file: string, args: readonly string[]) => {
      expect(args[0]).toBe("--query");
      const queryPath = args[1] ?? "";
      capturedPaths.push(queryPath);
      capturedScripts.push(readFileSync(queryPath, "utf8"));
      return {
        stdout: JSON.stringify([
          {
            session: {
              id: "claude:s-1",
              title: "Architecture review",
              project: "personal-agent",
              source: "claude",
              started_at: "2026-12-19T08:00:00.000Z",
              ended_at: "2026-12-19T08:15:00.000Z",
            },
            transcriptJsonl: hugeTranscript,
          },
          {
            session: {
              id: "obelisk:already-prefixed",
              title: null,
              project: "notes",
              source: "codex",
              started_at: "2026-12-19T09:00:00.000Z",
              ended_at: "2026-12-19T09:10:00.000Z",
            },
            messages: [
              { role: "user", text: "summarize changes", timestamp: "2026-12-19T09:01:00.000Z" },
            ],
          },
        ]),
        stderr: NOISY_STDERR,
      };
    });

    const adapter = new ObeliskAdapter(store.l3, {
      binPath: "/usr/local/bin/obelisk",
      execFileFn,
    });

    const afterRows = await adapter.listSessionsAfter("2026-12-19T07:00:00.000Z", 5);
    expect(afterRows).toHaveLength(2);
    expect(afterRows[0]).toMatchObject({
      id: "obelisk:claude:s-1",
      channel: "claude",
      summary: "Architecture review",
      createdAt: "2026-12-19T08:00:00.000Z",
    });
    expect(afterRows[0]?.transcriptJsonl.length).toBe(4_000);
    expect(afterRows[1]).toMatchObject({
      id: "obelisk:already-prefixed",
      channel: "codex",
      summary: "notes",
      createdAt: "2026-12-19T09:00:00.000Z",
    });
    expect(afterRows[1]?.transcriptJsonl).toContain("summarize changes");
    expect(capturedScripts[0]).toContain("started_at > ?");
    expect(capturedScripts[0]).toContain("2026-12-19T07:00:00.000Z");
    expect(existsSync(capturedPaths[0] ?? "")).toBe(false);

    await adapter.listSessionsAfter(undefined, 3);
    expect(capturedScripts[1]).toContain("ORDER BY started_at DESC, id DESC LIMIT ?");
    expect(capturedScripts[1]).toContain("ORDER BY started_at ASC, id ASC");
    expect(existsSync(capturedPaths[1] ?? "")).toBe(false);

    const missingAdapter = new ObeliskAdapter(store.l3, {
      execFileFn: vi.fn(async () => {
        throw new Error("ENOENT");
      }),
    });
    expect(await missingAdapter.listSessionsAfter()).toEqual([]);

    for (const badStdout of [
      "not-json",
      JSON.stringify({ error: "db_locked" }),
      JSON.stringify({ rows: [] }),
    ]) {
      const failingAdapter = new ObeliskAdapter(store.l3, {
        binPath: "/usr/local/bin/obelisk",
        execFileFn: vi.fn(async () => ({ stdout: badStdout, stderr: "" })),
      });
      expect(await failingAdapter.listSessionsAfter("2026-12-19T00:00:00.000Z", 5)).toEqual([]);
    }

    store.close();
  });
});
