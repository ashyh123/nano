import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DreamPatch } from "@pa/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DreamConsolidator,
  type DreamInputBundle,
  type L3PersonalVault,
  MemoryStore,
  type VaultItemHighlight,
} from "./index.js";

function emptyPatch(overrides?: Partial<DreamPatch>): DreamPatch {
  return {
    upsertSlots: [],
    deleteSlots: [],
    upsertTopics: [],
    archiveTopics: [],
    pruneNarrativeIds: [],
    l0Proposals: [],
    ...overrides,
  };
}

describe("Phase 2 dream wiring", () => {
  let tempDir: string;
  let store: MemoryStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pa-phase2-dream-"));
    store = new MemoryStore({
      dbPath: join(tempDir, "memory.db"),
      l0Dir: join(tempDir, "l0"),
      itemsDir: join(tempDir, "items"),
    });
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("rejects a dream patch that deletes a recalled slot when sample queries exist", async () => {
    store.l1.slots.setSlot("primary_editor", "Neovim with LazyVim configuration", "user");
    store.l1.narratives.append(
      "Discussed Neovim workflow tweaks",
      [],
      0.8,
      "2026-12-20T10:00:00.000Z",
    );

    // Seed a sample query in routing_records that matches the recalled slot.
    store.routing.record({
      id: "rt-sample-1",
      sessionId: "sess-1",
      channel: "cli",
      promptSummary: "Neovim",
      routeType: "fast_triage",
      reason: "test",
      createdAt: "2026-12-20T11:00:00.000Z",
    });

    const watermarksBefore = store.dream.getStatus().watermarks;
    expect(store.dream.hasNewData()).toBe(true);

    const run = await store.dream.run({
      triggerMode: "manual",
      now: new Date("2026-12-20T23:00:00.000Z"),
      generator: async () =>
        emptyPatch({
          deleteSlots: ["primary_editor"],
        }),
    });

    expect(run.status).toBe("rejected");
    expect(run.error).toContain("shadow_eval_regression:");
    expect(run.error).toContain("1 regressions");

    // L1 slot and watermarks must remain untouched.
    expect(store.l1.slots.getSlot("primary_editor")?.value).toBe(
      "Neovim with LazyVim configuration",
    );
    expect(store.dream.getStatus().watermarks).toEqual(watermarksBefore);
    expect(store.dream.hasNewData()).toBe(true);
  });

  it("allows bypassing the shadow eval gate when shadowEval.enabled is false", async () => {
    store.l1.slots.setSlot("temp_flag", "alpha_token", "user");
    store.l1.narratives.append("Clear temp flag", [], 0.8, "2026-12-21T10:00:00.000Z");
    store.routing.record({
      id: "rt-sample-bypass",
      sessionId: "sess-2",
      channel: "cli",
      promptSummary: "alpha_token",
      routeType: "fast_triage",
      reason: "test",
      createdAt: "2026-12-21T11:00:00.000Z",
    });

    const run = await store.dream.run({
      triggerMode: "manual",
      now: new Date("2026-12-21T23:00:00.000Z"),
      shadowEval: { enabled: false },
      generator: async () =>
        emptyPatch({
          deleteSlots: ["temp_flag"],
        }),
    });

    expect(run.status).toBe("completed");
    expect(store.l1.slots.getSlot("temp_flag")).toBeNull();
  });

  it("passes bounded active projectItems and personal_cloud_ok-only vaultHighlights into DreamInputBundle", async () => {
    // Seed 12 active project items (10 in_progress + 2 todo) plus completed & archived items.
    for (let i = 0; i < 10; i += 1) {
      store.items.upsertItem({
        slug: `active-ip-${String(i).padStart(2, "0")}`,
        title: `Active IP ${i}`,
        goal: "Ship feature",
        status: "in_progress",
        contextMd: `上下文记录-${i} ${"长文本内容".repeat(40)}`,
      });
    }
    store.items.upsertItem({
      slug: "active-todo-1",
      title: "Active Todo 1",
      goal: "Next step",
      status: "todo",
      contextMd: "Todo context 1",
    });
    store.items.upsertItem({
      slug: "active-todo-2",
      title: "Active Todo 2",
      goal: "Next step",
      status: "todo",
      contextMd: "Todo context 2",
    });
    store.items.upsertItem({
      slug: "done-item",
      title: "Completed Item",
      goal: "Already done",
      status: "completed",
      contextMd: "Should be excluded",
    });
    store.items.upsertItem({
      slug: "archived-item",
      title: "Archived Item",
      goal: "Old",
      status: "archived",
      contextMd: "Should be excluded",
    });

    // Seed Vault items across privacy tiers plus an expired item.
    for (let i = 0; i < 9; i += 1) {
      await store.vault.ingestItem({
        sourceId: "notes",
        externalId: `cloud-${i}`,
        domain: "notes",
        title: `Cloud Note ${i}`,
        rawText: `Cloud safe highlight ${i} ${"摘要内容".repeat(40)}`,
        privacyTier: "personal_cloud_ok",
        occurredAt: `2026-12-22T0${i}:00:00.000Z`,
      });
    }
    await store.vault.ingestItem({
      sourceId: "docs",
      externalId: "public-1",
      domain: "docs",
      title: "Public Spec",
      rawText: "Public architecture overview",
      privacyTier: "public",
      occurredAt: "2026-12-22T10:00:00.000Z",
    });
    await store.vault.ingestItem({
      sourceId: "docs",
      externalId: "public-2",
      domain: "docs",
      title: "Older Public Spec",
      rawText: "Older public item pushed past top 10",
      privacyTier: "public",
      occurredAt: "2026-12-21T00:00:00.000Z",
    });
    await store.vault.ingestItem({
      sourceId: "private",
      externalId: "secret-1",
      domain: "notes",
      title: "Sensitive Medical Record",
      rawText: "TOP_SECRET_LOCAL_ONLY_TOKEN",
      privacyTier: "local_only_sensitive",
      occurredAt: "2026-12-22T12:00:00.000Z",
    });
    await store.vault.ingestItem({
      sourceId: "private",
      externalId: "never-1",
      domain: "notes",
      title: "Never Ingest Secret",
      rawText: "NEVER_INGEST_TOKEN",
      privacyTier: "never_ingest",
      occurredAt: "2026-12-22T12:30:00.000Z",
    });
    await store.vault.ingestItem({
      sourceId: "notes",
      externalId: "expired-1",
      domain: "notes",
      title: "Expired Cloud Note",
      rawText: "EXPIRED_ITEM_TOKEN",
      privacyTier: "personal_cloud_ok",
      occurredAt: "2026-12-22T12:45:00.000Z",
      expiresAt: "2026-12-22T13:00:00.000Z",
    });

    store.l1.narratives.append("Trigger dream input check", [], 0.7, "2026-12-22T15:00:00.000Z");

    const captured: DreamInputBundle[] = [];
    const run = await store.dream.run({
      triggerMode: "manual",
      now: new Date("2026-12-22T23:00:00.000Z"),
      generator: async (input) => {
        captured.push(input);
        return emptyPatch();
      },
    });

    expect(run.status).toBe("completed");
    expect(captured).toHaveLength(1);
    const bundle = captured[0] as DreamInputBundle;

    const items = bundle.projectItems ?? [];
    expect(items).toHaveLength(10);
    for (const item of items) {
      expect(["in_progress", "todo"]).toContain(item.status);
      expect(Buffer.byteLength(item.contextExcerpt, "utf8")).toBeLessThanOrEqual(400);
    }
    expect(items.some((i) => i.slug === "done-item" || i.slug === "archived-item")).toBe(false);

    const highlights = bundle.vaultHighlights ?? [];
    expect(highlights).toHaveLength(10);
    for (const highlight of highlights) {
      expect(["public", "personal_cloud_ok"]).toContain(highlight.privacyTier);
      expect(Buffer.byteLength(highlight.excerpt, "utf8")).toBeLessThanOrEqual(300);
      expect(highlight.excerpt).not.toContain("TOP_SECRET_LOCAL_ONLY_TOKEN");
      expect(highlight.excerpt).not.toContain("NEVER_INGEST_TOKEN");
      expect(highlight.excerpt).not.toContain("EXPIRED_ITEM_TOKEN");
    }
    expect(highlights.some((h) => h.title === "Sensitive Medical Record")).toBe(false);
    expect(highlights.some((h) => h.title === "Expired Cloud Note")).toBe(false);
    expect(highlights.some((h) => h.title === "Public Spec")).toBe(true);
  });

  it("defensively strips non-cloud-safe vault items even if a provider returns them", async () => {
    const leakyHighlights: VaultItemHighlight[] = [
      {
        id: "ok-1",
        domain: "notes",
        title: "Safe Note",
        excerpt: "Allowed content",
        privacyTier: "personal_cloud_ok",
        occurredAt: "2026-12-23T10:00:00.000Z",
      },
      {
        id: "bad-1",
        domain: "notes",
        title: "Leaky Sensitive",
        excerpt: "MUST_NOT_PASS",
        privacyTier: "local_only_sensitive",
        occurredAt: "2026-12-23T11:00:00.000Z",
      },
      {
        id: "bad-2",
        domain: "notes",
        title: "Leaky Never",
        excerpt: "MUST_NOT_PASS_NEVER",
        privacyTier: "never_ingest",
        occurredAt: "2026-12-23T12:00:00.000Z",
      },
    ];
    const mockVault = {
      listRecentHighlights: () => leakyHighlights,
    } as unknown as L3PersonalVault;

    const consolidator = new DreamConsolidator(
      store.db,
      store.l1,
      store.l2,
      store.l3,
      store.routing,
      store.items,
      mockVault,
    );

    store.l1.narratives.append(
      "Trigger defensive vault check",
      [],
      0.7,
      "2026-12-23T15:00:00.000Z",
    );

    let captured: DreamVaultHighlightCheck = [];
    const run = await consolidator.run({
      triggerMode: "manual",
      now: new Date("2026-12-23T23:00:00.000Z"),
      generator: async (input) => {
        captured = input.vaultHighlights ?? [];
        return emptyPatch();
      },
    });

    expect(run.status).toBe("completed");
    expect(captured).toHaveLength(1);
    expect(captured[0]?.title).toBe("Safe Note");
  });
});

type DreamVaultHighlightCheck = NonNullable<DreamInputBundle["vaultHighlights"]>;
