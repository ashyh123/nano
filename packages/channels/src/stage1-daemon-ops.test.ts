import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore, type TelemetryLedgerSummary } from "@pa/memory";
import type { TelemetrySpan } from "@pa/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { buildHelpCard } from "./cli.js";
import {
  formatCostSummary,
  formatTraceSpans,
  parseCostWindow,
  resolveCostWindowSinceIso,
} from "./daemon.js";

function makeSummary(overrides: Partial<TelemetryLedgerSummary> = {}): TelemetryLedgerSummary {
  return {
    spanCount: 0,
    totalCostUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thinkingTokens: 0,
    cacheHitRate: 0,
    estimatedCacheSavingsUsd: 0,
    byOperation: {},
    byModel: {},
    ...overrides,
  };
}

describe("parseCostWindow & resolveCostWindowSinceIso", () => {
  it("parses valid windows and rejects unknown arguments", () => {
    expect(parseCostWindow("")).toBe("today");
    expect(parseCostWindow("   ")).toBe("today");
    expect(parseCostWindow("today")).toBe("today");
    expect(parseCostWindow("TODAY")).toBe("today");
    expect(parseCostWindow("7d")).toBe("7d");
    expect(parseCostWindow("30d")).toBe("30d");
    expect(parseCostWindow("90d")).toBeNull();
    expect(parseCostWindow("foo")).toBeNull();
  });

  it("computes local midnight for today and rolling offsets for 7d/30d", () => {
    const now = new Date(2026, 4, 15, 14, 30, 0, 0);
    const expectedMidnight = new Date(2026, 4, 15, 0, 0, 0, 0).toISOString();
    expect(resolveCostWindowSinceIso("today", now)).toBe(expectedMidnight);
    expect(resolveCostWindowSinceIso("7d", now)).toBe(
      new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(),
    );
    expect(resolveCostWindowSinceIso("30d", now)).toBe(
      new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    );
  });
});

describe("formatCostSummary", () => {
  it("formats empty state cleanly with optional budget", () => {
    const emptyNoBudget = formatCostSummary(makeSummary(), { window: "today" });
    expect(emptyNoBudget).toContain("Today (local midnight → now)");
    expect(emptyNoBudget).toContain("$0.0000");
    expect(emptyNoBudget).toContain("No telemetry spans recorded in this window.");
    expect(emptyNoBudget).not.toContain("Daily Budget:");

    const emptyWithBudget = formatCostSummary(makeSummary(), {
      window: "today",
      dailyBudgetUsd: 5,
    });
    expect(emptyWithBudget).toContain("Daily Budget: $0.0000 / $5.0000 (0.0%, OK)");
  });

  it("formats populated summary with cache hit rate, breakdowns, and budget states", () => {
    const summary = makeSummary({
      spanCount: 3,
      totalCostUsd: 1.2345,
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 3000,
      cacheWriteTokens: 200,
      thinkingTokens: 150,
      cacheHitRate: 0.75,
      estimatedCacheSavingsUsd: 0.0014,
      byOperation: {
        router_turn: {
          spanCount: 2,
          costUsd: 1.0,
          inputTokens: 800,
          outputTokens: 400,
          cacheReadTokens: 2500,
          cacheWriteTokens: 200,
          thinkingTokens: 150,
          avgLatencyMs: 850.4,
        },
        dream_consolidation: {
          spanCount: 1,
          costUsd: 0.2345,
          inputTokens: 200,
          outputTokens: 100,
          cacheReadTokens: 500,
          cacheWriteTokens: 0,
          thinkingTokens: 0,
          avgLatencyMs: 1200,
        },
      },
      byModel: {
        "deepseek-flash": {
          spanCount: 1,
          costUsd: 0.2345,
          inputTokens: 200,
          outputTokens: 100,
          cacheReadTokens: 500,
          cacheWriteTokens: 0,
          thinkingTokens: 0,
          avgLatencyMs: 1200,
        },
        "gemini-4-helium": {
          spanCount: 2,
          costUsd: 1.0,
          inputTokens: 800,
          outputTokens: 400,
          cacheReadTokens: 2500,
          cacheWriteTokens: 200,
          thinkingTokens: 150,
          avgLatencyMs: 850.4,
        },
      },
    });

    const warnText = formatCostSummary(summary, {
      window: "7d",
      dailyBudgetUsd: 1.5,
      todaySpendUsd: 1.25,
    });
    expect(warnText).toContain("Window: Last 7d");
    expect(warnText).toContain("Total Spend: $1.2345");
    expect(warnText).toContain("Daily Budget: $1.2500 / $1.5000 (83.3%, WARN)");
    expect(warnText).toContain(
      "Tokens: input=1000, output=500, cacheRead=3000, cacheWrite=200, thinking=150",
    );
    expect(warnText).toContain("KV-Cache: hitRate=75.0% | estSavings=$0.0014");
    expect(warnText).toContain("- router_turn: $1.0000 (2 spans, avg 850ms)");
    expect(warnText).toContain("- dream_consolidation: $0.2345 (1 spans, avg 1200ms)");
    expect(warnText.indexOf("gemini-4-helium")).toBeLessThan(warnText.indexOf("deepseek-flash"));

    const exceededText = formatCostSummary(summary, {
      window: "30d",
      dailyBudgetUsd: 1.0,
      todaySpendUsd: 1.2,
    });
    expect(exceededText).toContain("Window: Last 30d");
    expect(exceededText).toContain("EXCEEDED");
  });
});

describe("formatTraceSpans", () => {
  it("handles empty trace gracefully", () => {
    expect(formatTraceSpans("trace-missing", [])).toBe(
      'No telemetry spans found for "trace-missing".',
    );
  });

  it("formats multiple spans with short 8-char promptPrefixSha256", () => {
    const spans: TelemetrySpan[] = [
      {
        spanId: "s1",
        traceId: "tr-1",
        operation: "router_turn",
        model: "gemini-4-helium",
        inputTokens: 400,
        outputTokens: 120,
        cacheReadTokens: 1600,
        cacheWriteTokens: 100,
        thinkingTokens: 50,
        costUsd: 0.0123,
        latencyMs: 640,
        promptPrefixSha256: "abcdef0123456789abcdef0123456789",
        status: "ok",
        createdAt: "2026-05-15T10:00:00.000Z",
      },
      {
        spanId: "s2",
        traceId: "tr-1",
        operation: "router_turn",
        inputTokens: 200,
        outputTokens: 80,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        thinkingTokens: 0,
        costUsd: 0.005,
        latencyMs: 320,
        status: "fallback",
        createdAt: "2026-05-15T10:00:01.000Z",
      },
    ];

    const out = formatTraceSpans("tr-1", spans);
    expect(out).toContain("Trace tr-1 (2 spans):");
    expect(out).toContain(
      "- [ok] router_turn | gemini-4-helium | 640ms | in=400 out=120 cr=1600 cw=100 th=50 | $0.0123 | prefix=abcdef01",
    );
    expect(out).not.toContain("abcdef0123456789");
    expect(out).toContain(
      "- [fallback] router_turn | unknown | 320ms | in=200 out=80 cr=0 | $0.0050",
    );
    expect(out).toContain("Total Cost: $0.0173");
  });
});

describe("MemoryStore.telemetry integration + /help sync", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formats real ledger summaries and traces and advertises /cost & /trace in /help", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-stage1-ops-"));
    tempDirs.push(tmpDir);
    const memory = new MemoryStore({
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir: path.join(tmpDir, "l0"),
    });

    try {
      const nowIso = new Date().toISOString();
      memory.telemetry.recordSpan({
        spanId: "sp-1",
        traceId: "sess-42",
        operation: "router_turn",
        model: "deepseek-flash",
        inputTokens: 500,
        outputTokens: 100,
        cacheReadTokens: 1500,
        cacheWriteTokens: 0,
        thinkingTokens: 0,
        costUsd: 0.0042,
        latencyMs: 410,
        promptPrefixSha256: "12345678deadbeef",
        status: "ok",
        createdAt: nowIso,
      });

      const summary = memory.telemetry.summarize({
        sinceIso: resolveCostWindowSinceIso("today"),
      });
      const costText = formatCostSummary(summary, {
        window: "today",
        dailyBudgetUsd: 1,
        todaySpendUsd: memory.telemetry.getTodaySpendUsd(),
      });
      expect(costText).toContain("Spans: 1");
      expect(costText).toContain("KV-Cache: hitRate=75.0%");
      expect(costText).toContain("deepseek-flash");

      const traceText = formatTraceSpans("sess-42", memory.telemetry.getTrace("sess-42"));
      expect(traceText).toContain("prefix=12345678");
      expect(traceText).not.toContain("12345678deadbeef");

      const help = buildHelpCard();
      expect(help.body).toContain("/cost [today|7d|30d]");
      expect(help.body).toContain("/trace <id>");
    } finally {
      memory.close();
    }
  });
});
