export interface ModelPricingRates {
  /** USD per 1M uncached input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /** USD per 1M cache-read input tokens. */
  cacheRead: number;
  /** USD per 1M cache-write input tokens. */
  cacheWrite: number;
  /** USD per 1M thinking/reasoning tokens. */
  thinking: number;
}

export interface ModelUsageInput {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  thinkingTokens?: number;
}

const TOKENS_PER_MILLION = 1_000_000;

/**
 * Default per-1M-token USD pricing table.
 * Values can be overridden or extended at runtime via the `PA_PRICING_JSON` environment variable.
 */
export const DEFAULT_MODEL_PRICING_TABLE: Readonly<Record<string, ModelPricingRates>> = {
  // Gemini 4 / Helium / Hydrogen / Neon / Carbon / Argon
  "gemini-4-helium": {
    input: 1.25,
    output: 10.0,
    cacheRead: 0.3125,
    cacheWrite: 0.3125,
    thinking: 10.0,
  },
  "gemini-helium": {
    input: 1.25,
    output: 10.0,
    cacheRead: 0.3125,
    cacheWrite: 0.3125,
    thinking: 10.0,
  },
  "gemini-4-hydrogen": {
    input: 0.3,
    output: 2.5,
    cacheRead: 0.075,
    cacheWrite: 0.075,
    thinking: 2.5,
  },
  "gemini-4-neon": { input: 0.6, output: 3.5, cacheRead: 0.15, cacheWrite: 0.15, thinking: 3.5 },
  "gemini-4-carbon": {
    input: 1.5,
    output: 10.0,
    cacheRead: 0.375,
    cacheWrite: 0.375,
    thinking: 10.0,
  },
  "gemini-4-argon": { input: 2.0, output: 12.0, cacheRead: 0.5, cacheWrite: 0.5, thinking: 12.0 },
  // Gemini 2.x / family aliases
  "gemini-2.5-pro": {
    input: 1.25,
    output: 10.0,
    cacheRead: 0.3125,
    cacheWrite: 0.3125,
    thinking: 10.0,
  },
  "gemini-2.5-flash": {
    input: 0.3,
    output: 2.5,
    cacheRead: 0.075,
    cacheWrite: 0.075,
    thinking: 2.5,
  },
  "gemini-2.5-flash-lite": {
    input: 0.1,
    output: 0.4,
    cacheRead: 0.025,
    cacheWrite: 0.025,
    thinking: 0.4,
  },
  "gemini-2.0-flash": {
    input: 0.1,
    output: 0.4,
    cacheRead: 0.025,
    cacheWrite: 0.025,
    thinking: 0.4,
  },
  "gemini-flash": { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.075, thinking: 2.5 },
  "gemini-pro": {
    input: 1.25,
    output: 10.0,
    cacheRead: 0.3125,
    cacheWrite: 0.3125,
    thinking: 10.0,
  },
  // DeepSeek (aligned with existing repo rates in sedna-worker.ts)
  "deepseek-v4.1-flash": {
    input: 0.15,
    output: 0.6,
    cacheRead: 0.003,
    cacheWrite: 0,
    thinking: 0.6,
  },
  "deepseek-v4-flash": {
    input: 0.14,
    output: 0.28,
    cacheRead: 0.0028,
    cacheWrite: 0,
    thinking: 0.28,
  },
  "deepseek-v4-pro": {
    input: 0.435,
    output: 0.87,
    cacheRead: 0.003625,
    cacheWrite: 0,
    thinking: 0.87,
  },
  "deepseek-flash": { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0, thinking: 0.28 },
  "deepseek-chat": { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0, thinking: 1.1 },
  "deepseek-reasoner": {
    input: 0.55,
    output: 2.19,
    cacheRead: 0.14,
    cacheWrite: 0,
    thinking: 2.19,
  },
  // Anthropic Claude
  "claude-opus-4": { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75, thinking: 75.0 },
  "claude-sonnet-4": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75, thinking: 15.0 },
  "claude-sonnet-4-5": {
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    thinking: 15.0,
  },
  "claude-3-7-sonnet": {
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    thinking: 15.0,
  },
  "claude-3-5-sonnet": {
    input: 3.0,
    output: 15.0,
    cacheRead: 0.3,
    cacheWrite: 3.75,
    thinking: 15.0,
  },
  "claude-3-5-haiku": { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0, thinking: 4.0 },
  "claude-haiku-4-5": { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25, thinking: 5.0 },
  // OpenAI
  "gpt-5": { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0, thinking: 10.0 },
  "gpt-4.1": { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 0, thinking: 8.0 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0, thinking: 1.6 },
  "gpt-4.1-nano": { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0, thinking: 0.4 },
  "gpt-4o": { input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite: 0, thinking: 10.0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0, thinking: 0.6 },
  o3: { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 0, thinking: 8.0 },
  "o3-mini": { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0, thinking: 4.4 },
  "o4-mini": { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0, thinking: 4.4 },
};

const KNOWN_PROVIDER_PREFIXES = ["google/", "anthropic/", "openai/", "deepseek/"] as const;
const BOUNDARY_CHARS = new Set(["-", ":", "_", ".", "/", "@"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toNonNegativeRate(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeModelId(modelId: string): string {
  return modelId.trim().toLowerCase();
}

function stripProviderPrefix(normalized: string): string {
  for (const prefix of KNOWN_PROVIDER_PREFIXES) {
    if (normalized.startsWith(prefix)) {
      return normalized.slice(prefix.length);
    }
  }
  const slashIdx = normalized.indexOf("/");
  if (slashIdx > 0 && slashIdx < normalized.length - 1) {
    return normalized.slice(slashIdx + 1);
  }
  return normalized;
}

function matchesWithBoundary(candidate: string, key: string): boolean {
  if (candidate === key) return true;
  if (!candidate.startsWith(key)) return false;
  const nextChar = candidate[key.length];
  return nextChar !== undefined && BOUNDARY_CHARS.has(nextChar);
}

function materializeRates(
  override: Partial<ModelPricingRates>,
  base?: ModelPricingRates,
): ModelPricingRates {
  const input = override.input ?? base?.input ?? 0;
  const output = override.output ?? base?.output ?? 0;
  const cacheRead = override.cacheRead ?? base?.cacheRead ?? 0;
  const cacheWrite = override.cacheWrite ?? base?.cacheWrite ?? 0;
  const thinking = override.thinking ?? base?.thinking ?? output;
  return { input, output, cacheRead, cacheWrite, thinking };
}

/**
 * Parses `PA_PRICING_JSON` environment overrides safely.
 * Each entry maps a model ID (case-insensitive) to partial per-1M-token USD rates.
 * Malformed JSON or invalid negative/non-finite entries are ignored.
 */
export function parsePricingOverrides(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, Partial<ModelPricingRates>> {
  const raw = env.PA_PRICING_JSON?.trim();
  if (!raw) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};

  const overrides: Record<string, Partial<ModelPricingRates>> = {};
  for (const [rawKey, rawEntry] of Object.entries(parsed)) {
    const key = normalizeModelId(rawKey);
    if (!key || !isRecord(rawEntry)) continue;

    const entry: Partial<ModelPricingRates> = {};
    const input = toNonNegativeRate(rawEntry.input);
    const output = toNonNegativeRate(rawEntry.output);
    const cacheRead = toNonNegativeRate(rawEntry.cacheRead);
    const cacheWrite = toNonNegativeRate(rawEntry.cacheWrite);
    const thinking = toNonNegativeRate(rawEntry.thinking);

    if (input !== undefined) entry.input = input;
    if (output !== undefined) entry.output = output;
    if (cacheRead !== undefined) entry.cacheRead = cacheRead;
    if (cacheWrite !== undefined) entry.cacheWrite = cacheWrite;
    if (thinking !== undefined) entry.thinking = thinking;

    if (Object.keys(entry).length > 0) {
      overrides[key] = entry;
    }
  }
  return overrides;
}

function findBestKeyMatch<T>(
  candidates: readonly string[],
  table: Readonly<Record<string, T>>,
): string | undefined {
  for (const candidate of candidates) {
    if (Object.hasOwn(table, candidate)) {
      return candidate;
    }
  }

  let bestKey: string | undefined;
  for (const key of Object.keys(table)) {
    for (const candidate of candidates) {
      if (matchesWithBoundary(candidate, key)) {
        if (!bestKey || key.length > bestKey.length) {
          bestKey = key;
        }
      }
    }
  }
  return bestKey;
}

/**
 * Looks up per-1M-token pricing rates for `modelId`, checking `PA_PRICING_JSON` overrides
 * before falling back to `DEFAULT_MODEL_PRICING_TABLE`.
 */
export function getModelPricing(
  modelId: string,
  env: NodeJS.ProcessEnv = process.env,
): ModelPricingRates | undefined {
  const normalized = normalizeModelId(modelId);
  if (!normalized) return undefined;

  const stripped = stripProviderPrefix(normalized);
  const candidates = stripped !== normalized ? [normalized, stripped] : [normalized];

  const overrides = parsePricingOverrides(env);
  const overrideKey = findBestKeyMatch(candidates, overrides);
  const defaultKey = findBestKeyMatch(candidates, DEFAULT_MODEL_PRICING_TABLE);

  if (overrideKey !== undefined) {
    const base =
      (defaultKey !== undefined ? DEFAULT_MODEL_PRICING_TABLE[defaultKey] : undefined) ??
      DEFAULT_MODEL_PRICING_TABLE[overrideKey];
    const override = overrides[overrideKey];
    if (override) {
      return materializeRates(override, base);
    }
  }

  if (defaultKey !== undefined) {
    const base = DEFAULT_MODEL_PRICING_TABLE[defaultKey];
    return base ? { ...base } : undefined;
  }

  return undefined;
}

/**
 * Converts `ModelPricingRates` into the 4-field cost object expected by `@mariozechner/pi-ai` models.
 */
export function toPiModelCost(rates: ModelPricingRates): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
} {
  return {
    input: rates.input,
    output: rates.output,
    cacheRead: rates.cacheRead,
    cacheWrite: rates.cacheWrite,
  };
}

/**
 * Computes total USD cost for a token usage record using `getModelPricing(modelId, env)`.
 * Returns `undefined` if `modelId` is unknown or no valid token counts are present.
 */
export function computeUsageCostUsd(
  modelId: string | undefined,
  usage: ModelUsageInput,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  if (!modelId) return undefined;
  const rates = getModelPricing(modelId, env);
  if (!rates) return undefined;

  const inputTokens = toNonNegativeRate(usage.inputTokens);
  const outputTokens = toNonNegativeRate(usage.outputTokens);
  const cacheReadTokens = toNonNegativeRate(usage.cacheReadTokens);
  const cacheWriteTokens = toNonNegativeRate(usage.cacheWriteTokens);
  const thinkingTokens = toNonNegativeRate(usage.thinkingTokens);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    thinkingTokens === undefined
  ) {
    return undefined;
  }

  const total =
    ((inputTokens ?? 0) * rates.input +
      (outputTokens ?? 0) * rates.output +
      (cacheReadTokens ?? 0) * rates.cacheRead +
      (cacheWriteTokens ?? 0) * rates.cacheWrite +
      (thinkingTokens ?? 0) * rates.thinking) /
    TOKENS_PER_MILLION;

  return Number.isFinite(total) && total >= 0 ? total : undefined;
}
