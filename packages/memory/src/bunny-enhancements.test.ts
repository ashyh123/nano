import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_ITEM_CONTEXT_BYTES, MemoryStore } from "./index.js";

describe("Bunny-inspired enhancements: L2 deadEnds, ProjectItemStore & execution modes", () => {
  let tmpDir: string;
  let store: MemoryStore;

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    tmpDir = mkdtempSync(join(tmpdir(), "pa-bunny-mem-"));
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

  it("persists L2 deadEnds and renders them in Zone B within budget", () => {
    store.l2.saveRecap({
      sessionId: "sess-1",
      recap: {
        goal: "Stabilize SQLite vault search",
        state: "Two-stage rerank implemented",
        decisions: ["Use trigram FTS5"],
        deadEnds: ["vec0 addon breaks node:sqlite migration", "float32 full scan stalls at 100k"],
        risks: ["High hub fanout"],
        next: ["Add nightly dream consolidation"],
      },
    });

    const latest = store.l2.getLatestRecap("sess-1");
    expect(latest?.deadEnds).toHaveLength(2);

    const zoneB = store.renderZoneB(new Date(), { sessionId: "sess-1" });
    expect(zoneB.text).toContain("DeadEnds:");
    expect(zoneB.text).toContain("vec0 addon breaks");
    expect(zoneB.bytes).toBeLessThanOrEqual(4_096);
  });

  it("manages persistent Project Items with mirrored context.md, <=2KB cap, and Materials/Deliveries split", () => {
    const item = store.items.upsertItem({
      slug: "nano-v3",
      title: "Nano v3",
      goal: "Unify personal context ingestion",
      contextMd: "# Brief\nInitial architectural constraint.",
      workspacePath: "/tmp/nano-v3",
    });
    expect(item.slug).toBe("nano-v3");
    const diskContextPath = join(tmpDir, "items", "nano-v3", "context.md");
    expect(existsSync(diskContextPath)).toBe(true);
    expect(readFileSync(diskContextPath, "utf8")).toContain("Initial architectural constraint");

    store.items.addMaterial("nano-v3", {
      location: "docs/spec.md",
      description: "Imported design spec",
    });
    store.items.recordDelivery("nano-v3", {
      location: "packages/memory/src/l3-vault.ts",
      description: "Implemented L3 Personal Vault",
      taskId: "task-123",
    });

    // Append large chunk and verify tail-preserving 2KB bound
    const longNote = `${"X".repeat(2_200)}\nTAIL_DECISION_KEEP_ME`;
    const updated = store.items.updateContext("nano-v3", longNote, { append: true });
    expect(updated).not.toBeNull();
    expect(Buffer.byteLength(updated?.contextMd ?? "", "utf8")).toBeLessThanOrEqual(
      MAX_ITEM_CONTEXT_BYTES,
    );
    expect(updated?.contextMd).toContain("TAIL_DECISION_KEEP_ME");
    expect(updated?.materials).toHaveLength(1);
    expect(updated?.deliveries).toHaveLength(1);
    expect(updated?.deliveries[0]?.taskId).toBe("task-123");

    const done = store.items.setStatus("nano-v3", "completed");
    expect(done?.status).toBe("completed");
    expect(store.items.listItems({ status: "completed" })).toHaveLength(1);
    expect(store.items.deleteItem("nano-v3")).toBe(true);
    expect(store.items.getItem("nano-v3")).toBeNull();
  });

  it("persists execution_mode preset with balanced default", () => {
    expect(store.items.getExecutionMode()).toBe("balanced");
    store.items.setExecutionMode("ultimate");
    expect(store.items.getExecutionMode()).toBe("ultimate");
    store.items.setExecutionMode("fast");
    expect(store.items.getExecutionMode()).toBe("fast");
  });
});
