import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore, ObeliskAdapter } from "./index.js";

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

  it("uses obelisk CLI via execFile argument arrays when available", async () => {
    const store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
    });

    const execFileFn = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args[0] === "--version") {
        return { stdout: "obelisk 0.4.2\n", stderr: "" };
      }
      if (args[0] === "search") {
        return {
          stdout: JSON.stringify([
            {
              id: "ob-1",
              title: "Architecture review",
              snippet: "Reviewed Zone B budget",
              createdAt: "2026-12-18T09:00:00.000Z",
              score: 0.95,
            },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "show") {
        return {
          stdout: JSON.stringify({
            id: "ob-1",
            channel: "cli",
            summary: "Architecture review",
            transcriptJsonl: '{"role":"assistant","content":"Zone B <= 4KB"}',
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

    const status = await adapter.status();
    expect(status.available).toBe(true);
    expect(status.source).toBe("obelisk");

    const dangerousQuery = "foo; rm -rf / && $(whoami)";
    const searchRes = await adapter.search(dangerousQuery, 3);
    expect(searchRes.source).toBe("obelisk");
    expect(searchRes.hits[0]?.id).toBe("ob-1");
    expect(searchRes.provenance[0]?.layer).toBe("OBELISK");
    expect(execFileFn).toHaveBeenCalledWith(
      "/usr/local/bin/obelisk",
      ["search", "--json", "--limit", "3", dangerousQuery],
      { timeout: 5000 },
    );

    const drillRes = await adapter.drilldown("ob-1");
    expect(drillRes.source).toBe("obelisk");
    expect(drillRes.session?.id).toBe("ob-1");
    expect(drillRes.provenance[0]?.layer).toBe("OBELISK");

    store.close();
  });
});
