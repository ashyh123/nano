import { TelemetrySummarySchema } from "@pa/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { GOOGLE_GEMINI_4_MODELS, GOOGLE_GEMINI_HELIUM_MODEL } from "./google-models.js";
import {
  computeUsageCostUsd,
  DEFAULT_MODEL_PRICING_TABLE,
  getModelPricing,
  parsePricingOverrides,
  toPiModelCost,
} from "./model-pricing.js";
import { createSessionTelemetryCollector } from "./telemetry.js";

describe("model-pricing", () => {
  const savedPricingEnv = process.env.PA_PRICING_JSON;

  afterEach(() => {
    if (savedPricingEnv === undefined) {
      delete process.env.PA_PRICING_JSON;
    } else {
      process.env.PA_PRICING_JSON = savedPricingEnv;
    }
  });

  it("provides non-zero rates across Gemini 4/Helium/Neon/Hydrogen/Flash/Pro, DeepSeek, Claude, and OpenAI", () => {
    const models = [
      "gemini-4-helium",
      "gemini-helium",
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-4-argon",
      "gemini-2.5-flash",
      "gemini-2.5-pro",
      "deepseek-v4.1-flash",
      "deepseek-v4-flash",
      "deepseek-v4-pro",
      "deepseek-chat",
      "deepseek-reasoner",
      "claude-opus-4",
      "claude-sonnet-4",
      "claude-3-5-haiku",
      "gpt-4.1",
      "gpt-4o",
      "gpt-4o-mini",
      "o3",
      "o4-mini",
    ];

    for (const modelId of models) {
      const rates = getModelPricing(modelId, {});
      expect(rates, `Expected rates for ${modelId}`).toBeDefined();
      expect(rates?.input).toBeGreaterThan(0);
      expect(rates?.output).toBeGreaterThan(0);
      expect(rates?.cacheRead).toBeGreaterThan(0);
      expect(rates?.thinking).toBeGreaterThan(0);
    }
  });

  it("strips provider prefixes, prefers longest boundary match, and rejects partial non-boundary matches", () => {
    expect(getModelPricing("google/gemini-4-helium", {})).toEqual(
      DEFAULT_MODEL_PRICING_TABLE["gemini-4-helium"],
    );
    expect(getModelPricing("anthropic/claude-sonnet-4-20250514", {})).toEqual(
      DEFAULT_MODEL_PRICING_TABLE["claude-sonnet-4"],
    );
    expect(getModelPricing("gemini-2.5-flash-lite-001", {})).toEqual(
      DEFAULT_MODEL_PRICING_TABLE["gemini-2.5-flash-lite"],
    );
    expect(getModelPricing("gpt-4o-mini-2024-07-18", {})).toEqual(
      DEFAULT_MODEL_PRICING_TABLE["gpt-4o-mini"],
    );
    expect(getModelPricing("o300-experimental", {})).toBeUndefined();
    expect(getModelPricing("   ", {})).toBeUndefined();
    expect(getModelPricing("unknown-model-xyz", {})).toBeUndefined();
  });

  it("computes USD cost accurately across input, output, cacheRead, cacheWrite, and thinking tokens", () => {
    const cost = computeUsageCostUsd(
      "claude-sonnet-4",
      {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cacheReadTokens: 200_000,
        cacheWriteTokens: 100_000,
        thinkingTokens: 200_000,
      },
      {},
    );
    // 3.0 + 7.5 + 0.06 + 0.375 + 3.0 = 13.935
    expect(cost).toBeCloseTo(13.935, 8);

    expect(computeUsageCostUsd("unknown-model", { inputTokens: 1000 }, {})).toBeUndefined();
    expect(computeUsageCostUsd("claude-sonnet-4", {}, {})).toBeUndefined();
    expect(computeUsageCostUsd(undefined, { inputTokens: 1000 }, {})).toBeUndefined();
    expect(
      computeUsageCostUsd(
        "gemini-4-helium",
        { inputTokens: -5, outputTokens: Number.NaN, thinkingTokens: 100_000 },
        {},
      ),
    ).toBeCloseTo(1.0, 8);
  });

  it("applies PA_PRICING_JSON partial and custom model overrides and ignores malformed entries", () => {
    const env: NodeJS.ProcessEnv = {
      PA_PRICING_JSON: JSON.stringify({
        "gemini-4-helium": { input: 2.5, thinking: 20.0 },
        "my-custom-model": { input: 1.0, output: 4.0, cacheRead: 0.2, cacheWrite: 0.5 },
        "bad-model": { input: -1, output: "oops" },
      }),
    };

    const helium = getModelPricing("gemini-4-helium", env);
    expect(helium).toEqual({
      input: 2.5,
      output: 10.0,
      cacheRead: 0.3125,
      cacheWrite: 0.3125,
      thinking: 20.0,
    });

    const custom = getModelPricing("my-custom-model", env);
    expect(custom).toEqual({
      input: 1.0,
      output: 4.0,
      cacheRead: 0.2,
      cacheWrite: 0.5,
      thinking: 4.0,
    });
    expect(getModelPricing("bad-model", env)).toBeUndefined();

    expect(parsePricingOverrides({ PA_PRICING_JSON: "{not-json" })).toEqual({});
    expect(parsePricingOverrides({ PA_PRICING_JSON: "[]" })).toEqual({});

    process.env.PA_PRICING_JSON = JSON.stringify({
      "gemini-4-neon": { input: 5.0 },
    });
    expect(computeUsageCostUsd("gemini-4-neon", { inputTokens: 1_000_000 })).toBeCloseTo(5.0, 8);
  });

  it("populates non-zero cost on GOOGLE_GEMINI_HELIUM_MODEL and GOOGLE_GEMINI_4_MODELS", () => {
    expect(GOOGLE_GEMINI_HELIUM_MODEL.cost.input).toBeGreaterThan(0);
    expect(GOOGLE_GEMINI_HELIUM_MODEL.cost.output).toBeGreaterThan(0);

    for (const model of GOOGLE_GEMINI_4_MODELS) {
      const rates = getModelPricing(model.id, {});
      expect(rates, `Expected pricing for ${model.id}`).toBeDefined();
      expect(model.cost).toEqual(rates ? toPiModelCost(rates) : undefined);
      expect(model.cost.input).toBeGreaterThan(0);
      expect(model.cost.output).toBeGreaterThan(0);
      expect(model.cost.cacheRead).toBeGreaterThan(0);
      expect(model.cost.cacheWrite).toBeGreaterThan(0);
    }
  });
});

describe("createSessionTelemetryCollector pricing & extended tokens", () => {
  it("computes real costUsd from model-pricing when usage.cost is absent or zero, including cacheWrite and thinking tokens", () => {
    let listener: ((event: unknown) => void) | undefined;
    const session = {
      model: { id: "gemini-4-helium" },
      thinkingLevel: "high",
      subscribe: (fn: (event: unknown) => void) => {
        listener = fn;
        return () => {};
      },
    };

    const collector = createSessionTelemetryCollector(session, { env: {} });
    // First message: no usage.cost at all
    listener?.({
      type: "message_end",
      message: {
        usage: {
          input: 1_000_000,
          output: 100_000,
          cacheRead: 400_000,
          cacheWrite: 200_000,
          thinkingTokens: 300_000,
        },
      },
    });
    // Second message: explicit zero cost should fall back to computed model pricing
    listener?.({
      type: "message_end",
      message: {
        usage: {
          input: 100_000,
          output: 50_000,
          cacheWriteTokens: 100_000,
          thinking: 50_000,
          cost: { total: 0 },
        },
      },
    });

    const summary = TelemetrySummarySchema.parse(collector.finish(Date.now() - 50));

    // msg1: 1.25 + 1.0 + 0.125 + 0.0625 + 3.0 = 5.4375
    // msg2: 0.125 + 0.5 + 0.03125 + 0.5 = 1.15625
    // total = 6.59375
    expect(summary.inputTokens).toBe(1_100_000);
    expect(summary.outputTokens).toBe(150_000);
    expect(summary.cacheReadTokens).toBe(400_000);
    expect(summary.costUsd).toBeCloseTo(6.59375, 8);

    const shape = TelemetrySummarySchema.shape as Record<string, unknown>;
    if ("cacheWriteTokens" in shape) {
      expect((summary as Record<string, unknown>).cacheWriteTokens).toBe(300_000);
    }
    if ("thinkingTokens" in shape) {
      expect((summary as Record<string, unknown>).thinkingTokens).toBe(350_000);
    }
  });

  it("respects PA_PRICING_JSON override passed via collector options.env", () => {
    let listener: ((event: unknown) => void) | undefined;
    const collector = createSessionTelemetryCollector(
      {
        model: { id: "gemini-4-hydrogen" },
        subscribe: (fn: (event: unknown) => void) => {
          listener = fn;
          return () => {};
        },
      },
      {
        env: {
          PA_PRICING_JSON: JSON.stringify({
            "gemini-4-hydrogen": { input: 10.0, output: 20.0, thinking: 30.0 },
          }),
        },
      },
    );

    listener?.({
      type: "message_end",
      message: {
        usage: {
          input: 100_000,
          output: 100_000,
          thinkingTokens: 100_000,
        },
      },
    });

    const summary = collector.finish(Date.now());
    // 1.0 + 2.0 + 3.0 = 6.0
    expect(summary.costUsd).toBeCloseTo(6.0, 8);
  });
});
