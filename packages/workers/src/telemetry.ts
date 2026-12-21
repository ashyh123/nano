import { type TelemetrySummary, TelemetrySummarySchema } from "@pa/protocol";

export interface TelemetrySessionLike<TEvent = unknown> {
  subscribe?: (listener: (event: TEvent) => void) => (() => void) | undefined;
  getContextUsage?: () => { tokens?: number | null; contextWindow?: number | null } | undefined;
  model?: { id?: string | null } | null;
  thinkingLevel?: string | null;
}

export interface SessionTelemetryCollector {
  finish(startedAtMs: number): TelemetrySummary;
  dispose(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toNonNegativeFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function toNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

function toPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function toNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createSessionTelemetryCollector<TEvent>(
  session: TelemetrySessionLike<TEvent>,
): SessionTelemetryCollector {
  let inputTokens = 0;
  let hasInputTokens = false;
  let outputTokens = 0;
  let hasOutputTokens = false;
  let cacheReadTokens = 0;
  let hasCacheReadTokens = false;
  let costUsd = 0;
  let hasCostUsd = false;
  let toolCalls = 0;
  let disposed = false;

  const hasSubscribe = typeof session.subscribe === "function";
  let unsubscribe: (() => void) | undefined;

  if (hasSubscribe && session.subscribe) {
    const maybeUnsub = session.subscribe((rawEvent: unknown) => {
      if (disposed || !isRecord(rawEvent)) return;
      if (rawEvent.type === "tool_execution_start") {
        toolCalls += 1;
        return;
      }
      if (rawEvent.type !== "message_end") return;

      const message = rawEvent.message;
      if (!isRecord(message)) return;
      const usage = message.usage;
      if (!isRecord(usage)) return;

      const input = toNonNegativeInt(usage.input);
      if (input !== undefined) {
        inputTokens += input;
        hasInputTokens = true;
      }
      const output = toNonNegativeInt(usage.output);
      if (output !== undefined) {
        outputTokens += output;
        hasOutputTokens = true;
      }
      const cacheRead = toNonNegativeInt(usage.cacheRead);
      if (cacheRead !== undefined) {
        cacheReadTokens += cacheRead;
        hasCacheReadTokens = true;
      }
      if (isRecord(usage.cost)) {
        const totalCost = toNonNegativeFinite(usage.cost.total);
        if (totalCost !== undefined) {
          costUsd += totalCost;
          hasCostUsd = true;
        }
      }
    });
    if (typeof maybeUnsub === "function") {
      unsubscribe = maybeUnsub;
    }
  }

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    const unsub = unsubscribe;
    unsubscribe = undefined;
    unsub?.();
  };

  const finish = (startedAtMs: number): TelemetrySummary => {
    dispose();

    const rawDuration = Date.now() - startedAtMs;
    const durationMs = toNonNegativeFinite(rawDuration) ?? 0;

    let contextTokens: number | undefined;
    let contextWindow: number | undefined;
    if (typeof session.getContextUsage === "function") {
      try {
        const usage = session.getContextUsage();
        if (usage) {
          contextTokens = toNonNegativeInt(usage.tokens);
          contextWindow = toPositiveInt(usage.contextWindow);
        }
      } catch {
        // Best-effort context usage snapshot.
      }
    }

    const model = toNonEmptyString(session.model?.id);
    const thinkingLevel = toNonEmptyString(session.thinkingLevel);

    return TelemetrySummarySchema.parse({
      durationMs,
      ...(model !== undefined ? { model } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(hasInputTokens ? { inputTokens } : {}),
      ...(hasOutputTokens ? { outputTokens } : {}),
      ...(hasCacheReadTokens ? { cacheReadTokens } : {}),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(hasSubscribe ? { toolCalls } : {}),
      ...(hasCostUsd ? { costUsd } : {}),
    });
  };

  return { finish, dispose };
}
