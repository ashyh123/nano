import { type TelemetrySpan, TelemetrySpanSchema } from "@pa/protocol";
import type Database from "better-sqlite3";

/**
 * Conservative default per-1M token rates used when caller does not supply a model rate map.
 * Net cache read saving = max(0, inputRate - cacheReadRate) per 1M cached input tokens.
 */
export const DEFAULT_INPUT_RATE_PER_1M = 0.5;
export const DEFAULT_CACHE_READ_RATE_PER_1M = 0.05;

export interface TelemetrySummarizeOptions {
  sinceIso?: string;
  untilIso?: string;
  inputRatePer1M?: Record<string, number>;
  cacheReadRatePer1M?: Record<string, number>;
  defaultInputRatePer1M?: number;
  defaultCacheReadRatePer1M?: number;
}

export interface TelemetryBreakdown {
  spanCount: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thinkingTokens: number;
  avgLatencyMs: number;
}

export interface TelemetryLedgerSummary {
  spanCount: number;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thinkingTokens: number;
  cacheHitRate: number;
  estimatedCacheSavingsUsd: number;
  byOperation: Record<string, TelemetryBreakdown>;
  byModel: Record<string, TelemetryBreakdown>;
}

interface TelemetrySpanRow {
  span_id: string;
  trace_id: string;
  parent_span_id: string | null;
  operation: string;
  provider: string | null;
  model: string | null;
  thinking_level: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  thinking_tokens: number;
  cost_usd: number;
  latency_ms: number;
  prompt_prefix_sha256: string | null;
  status: string;
  meta_json: string | null;
  created_at: string;
}

function mapSpanRow(row: TelemetrySpanRow): TelemetrySpan {
  return TelemetrySpanSchema.parse({
    spanId: row.span_id,
    traceId: row.trace_id,
    parentSpanId: row.parent_span_id ?? undefined,
    operation: row.operation,
    provider: row.provider ?? undefined,
    model: row.model ?? undefined,
    thinkingLevel: row.thinking_level ?? undefined,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    thinkingTokens: row.thinking_tokens,
    costUsd: row.cost_usd,
    latencyMs: row.latency_ms,
    promptPrefixSha256: row.prompt_prefix_sha256 ?? undefined,
    status: row.status,
    metaJson: row.meta_json ?? undefined,
    createdAt: row.created_at,
  });
}

function accumulateBreakdown(
  target: Record<string, { breakdown: TelemetryBreakdown; latencySum: number }>,
  key: string,
  row: TelemetrySpanRow,
): void {
  let bucket = target[key];
  if (!bucket) {
    bucket = {
      breakdown: {
        spanCount: 0,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        thinkingTokens: 0,
        avgLatencyMs: 0,
      },
      latencySum: 0,
    };
    target[key] = bucket;
  }
  bucket.breakdown.spanCount += 1;
  bucket.breakdown.costUsd += row.cost_usd;
  bucket.breakdown.inputTokens += row.input_tokens;
  bucket.breakdown.outputTokens += row.output_tokens;
  bucket.breakdown.cacheReadTokens += row.cache_read_tokens;
  bucket.breakdown.cacheWriteTokens += row.cache_write_tokens;
  bucket.breakdown.thinkingTokens += row.thinking_tokens;
  bucket.latencySum += row.latency_ms;
}

function finalizeBreakdowns(
  raw: Record<string, { breakdown: TelemetryBreakdown; latencySum: number }>,
): Record<string, TelemetryBreakdown> {
  const out: Record<string, TelemetryBreakdown> = {};
  for (const [key, bucket] of Object.entries(raw)) {
    out[key] = {
      ...bucket.breakdown,
      avgLatencyMs:
        bucket.breakdown.spanCount > 0 ? bucket.latencySum / bucket.breakdown.spanCount : 0,
    };
  }
  return out;
}

/**
 * Persistent SQLite ledger for LLM/tool telemetry spans (`telemetry_spans`).
 */
export class TelemetryLedger {
  constructor(private readonly db: Database.Database) {}

  recordSpan(span: TelemetrySpan): TelemetrySpan {
    const validated = TelemetrySpanSchema.parse(span);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO telemetry_spans (
           span_id, trace_id, parent_span_id, operation, provider, model, thinking_level,
           input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thinking_tokens,
           cost_usd, latency_ms, prompt_prefix_sha256, status, meta_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        validated.spanId,
        validated.traceId,
        validated.parentSpanId ?? null,
        validated.operation,
        validated.provider ?? null,
        validated.model ?? null,
        validated.thinkingLevel ?? null,
        validated.inputTokens,
        validated.outputTokens,
        validated.cacheReadTokens,
        validated.cacheWriteTokens,
        validated.thinkingTokens,
        validated.costUsd,
        validated.latencyMs,
        validated.promptPrefixSha256 ?? null,
        validated.status,
        validated.metaJson ?? null,
        validated.createdAt,
      );
    return validated;
  }

  getTrace(traceId: string): TelemetrySpan[] {
    const rows = this.db
      .prepare(
        `SELECT span_id, trace_id, parent_span_id, operation, provider, model, thinking_level,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thinking_tokens,
                cost_usd, latency_ms, prompt_prefix_sha256, status, meta_json, created_at
         FROM telemetry_spans
         WHERE trace_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(traceId) as TelemetrySpanRow[];
    return rows.map(mapSpanRow);
  }

  summarize(options?: TelemetrySummarizeOptions): TelemetryLedgerSummary {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (options?.sinceIso) {
      clauses.push("created_at >= ?");
      params.push(options.sinceIso);
    }
    if (options?.untilIso) {
      clauses.push("created_at <= ?");
      params.push(options.untilIso);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT span_id, trace_id, parent_span_id, operation, provider, model, thinking_level,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thinking_tokens,
                cost_usd, latency_ms, prompt_prefix_sha256, status, meta_json, created_at
         FROM telemetry_spans
         ${where}
         ORDER BY created_at ASC`,
      )
      .all(...params) as TelemetrySpanRow[];

    const defaultInputRate = options?.defaultInputRatePer1M ?? DEFAULT_INPUT_RATE_PER_1M;
    const defaultCacheReadRate =
      options?.defaultCacheReadRatePer1M ?? DEFAULT_CACHE_READ_RATE_PER_1M;

    let totalCostUsd = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let thinkingTokens = 0;
    let estimatedCacheSavingsUsd = 0;

    const byOpRaw: Record<string, { breakdown: TelemetryBreakdown; latencySum: number }> = {};
    const byModelRaw: Record<string, { breakdown: TelemetryBreakdown; latencySum: number }> = {};

    for (const row of rows) {
      totalCostUsd += row.cost_usd;
      inputTokens += row.input_tokens;
      outputTokens += row.output_tokens;
      cacheReadTokens += row.cache_read_tokens;
      cacheWriteTokens += row.cache_write_tokens;
      thinkingTokens += row.thinking_tokens;

      if (row.cache_read_tokens > 0) {
        const modelKey = row.model ?? "";
        const inRate = options?.inputRatePer1M?.[modelKey] ?? defaultInputRate;
        const readRate = options?.cacheReadRatePer1M?.[modelKey] ?? defaultCacheReadRate;
        estimatedCacheSavingsUsd +=
          (row.cache_read_tokens / 1_000_000) * Math.max(0, inRate - readRate);
      }

      accumulateBreakdown(byOpRaw, row.operation, row);
      accumulateBreakdown(byModelRaw, row.model ?? "unknown", row);
    }

    const cacheHitRate = cacheReadTokens / Math.max(1, inputTokens + cacheReadTokens);

    return {
      spanCount: rows.length,
      totalCostUsd,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      thinkingTokens,
      cacheHitRate,
      estimatedCacheSavingsUsd,
      byOperation: finalizeBreakdowns(byOpRaw),
      byModel: finalizeBreakdowns(byModelRaw),
    };
  }

  getTodaySpendUsd(now: Date = new Date()): number {
    const dayPrefix = now.toISOString().slice(0, 10);
    const startIso = `${dayPrefix}T00:00:00.000Z`;
    const endIso = `${dayPrefix}T23:59:59.999Z`;
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost_usd), 0) AS total
         FROM telemetry_spans
         WHERE created_at >= ? AND created_at <= ?`,
      )
      .get(startIso, endIso) as { total: number };
    return row.total;
  }
}
