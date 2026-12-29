import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@pa/memory";
import type { LayeredCard } from "@pa/protocol";
import { AttentionRouter } from "@pa/router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as collector from "./browser-collector.js";
import * as pages from "./browser-pages.js";
import type { DaemonContext } from "./daemon-context.js";
import { handleDaemonInboundMessage } from "./daemon-inbound.js";
import type { QqAlertMatch } from "./qq-ssh-collector.js";
import { deliverQqAlerts, startBrowserSyncJob, startQqSyncJob } from "./vault-sync-jobs.js";

function makeMatch(group: number): QqAlertMatch {
  return {
    reason: "keyword:告警",
    item: {
      seq: group,
      groupId: String(group),
      externalId: `msg-${group}`,
      author: "Alice",
      userId: "10001",
      role: "user",
      text: "机密内容 告警",
      occurredAt: "2026-12-26T10:00:00.000Z",
    },
  };
}

describe("vault sync jobs", () => {
  let tmpDir: string;
  let memory: MemoryStore;
  let cards: LayeredCard[];

  const alertDeps = () => ({
    memory,
    attentionRouter: new AttentionRouter({ dailyNudgeCap: 100, quietHours: null }),
    broadcast: async (card: LayeredCard) => {
      cards.push(card);
    },
    log: () => {},
  });

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    tmpDir = mkdtempSync(join(tmpdir(), "pa-vault-jobs-"));
    memory = new MemoryStore({ dbPath: join(tmpDir, "memory.db"), l0Dir: join(tmpDir, "l0") });
    cards = [];
  });

  afterEach(() => {
    memory.close();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("reports every matched group and keeps message text local by default", () => {
    deliverQqAlerts([1, 2, 3, 4, 5].map(makeMatch), alertDeps());

    expect(cards).toHaveLength(4);
    const rendered = JSON.stringify(cards);
    for (const group of ["(1)", "(2)", "(3)", "- 4 ", "- 5 "]) {
      expect(rendered).toContain(group);
    }
    expect(rendered).not.toContain("机密内容");
    expect(rendered).not.toContain("Alice");
  });

  it("includes message text only with PA_QQ_NOTIFY_INCLUDE_TEXT=1", () => {
    vi.stubEnv("PA_QQ_NOTIFY_INCLUDE_TEXT", "1");
    deliverQqAlerts([makeMatch(1)], alertDeps());
    expect(cards[0]?.body).toContain("Alice: 机密内容 告警");
  });

  it("starts no job unless enabled", () => {
    vi.stubEnv("PA_BROWSER_SYNC_ENABLED", "");
    vi.stubEnv("PA_QQ_SYNC_ENABLED", "");
    expect(startBrowserSyncJob({ memory, log: () => {} })).toBeNull();
    expect(startQqSyncJob({ ...alertDeps(), emitMissionEvent: () => {} })).toBeNull();
  });

  it("drains beyond 100 only for a private owner command, returning aggregate JSON with the timer off", async () => {
    vi.stubEnv("PA_VAULT_ASK_USERS", "telegram:42");
    vi.stubEnv("PA_BROWSER_PAGE_FETCH", undefined);
    vi.stubEnv("PA_BROWSER_SYNC_ENABLED", undefined);
    for (let i = 0; i < 103; i++) {
      const url = `https://docs.example.org/page/${i}`;
      await memory.vault.ingestItem({
        sourceId: "browser:p:bookmarks",
        connectorKind: "chromium_bookmarks",
        domain: "highlights",
        externalId: url,
        sourceUri: url,
        rawText: "bookmark",
      });
    }
    const realFetch = pages.fetchBrowserPages;
    const request = vi.fn(async () => new Response("body"));
    const capture = vi
      .spyOn(pages, "fetchBrowserPages")
      .mockImplementation((vault, options) =>
        realFetch(vault, { ...options, request, isPublic: async () => true }),
      );
    const ctx = {
      memory,
      options: {},
      dreamScheduler: { recordUserActivity() {} },
    } as unknown as DaemonContext;
    const send = (senderId: string, chatId: string) =>
      handleDaemonInboundMessage(
        ctx,
        {
          id: "test",
          channel: "telegram",
          text: "/vault fetch-pages",
          senderId,
          metadata: { chatId },
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          cards.push(card);
        },
      );
    try {
      await send("42", "-100");
      await send("43", "43");
      expect(capture).not.toHaveBeenCalled();
      await send("42", "42");
      expect(JSON.parse(cards.at(-1)?.body ?? "")).toEqual({
        selected: 103,
        attempted: 103,
        fetched: 103,
        failed: 0,
        skipped: {},
      });
      await send("42", "42");
      expect(JSON.parse(cards.at(-1)?.body ?? "")).toMatchObject({
        attempted: 0,
        skipped: { fresh: 103 },
      });
      expect(request).toHaveBeenCalledTimes(103);
    } finally {
      capture.mockRestore();
    }
  });

  it("only runs page capture after a scheduled sync with explicit opt-in", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PA_BROWSER_SYNC_ENABLED", "1");
    vi.stubEnv("PA_BROWSER_SYNC_INTERVAL_MIN", "5");
    vi.stubEnv("PA_BROWSER_PAGE_FETCH", undefined);
    const sync = vi.spyOn(collector, "syncAllBrowserProfiles").mockResolvedValue([]);
    const capture = vi.spyOn(pages, "fetchBrowserPages").mockResolvedValue({
      selected: 0,
      attempted: 0,
      fetched: 0,
      failed: 0,
      skipped: {},
    });
    const job = startBrowserSyncJob({ memory, log: () => {} });
    try {
      await vi.advanceTimersByTimeAsync(3000);
      expect(sync).toHaveBeenCalledOnce();
      expect(capture).not.toHaveBeenCalled();
      vi.stubEnv("PA_BROWSER_PAGE_FETCH", "1");
      await vi.advanceTimersByTimeAsync(300_000);
      expect(sync).toHaveBeenCalledTimes(2);
      expect(capture).toHaveBeenCalledExactlyOnceWith(memory.vault, { maxPerRun: 100 });
    } finally {
      job?.stop();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
