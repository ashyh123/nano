import type { Api, Context, Model, SimpleStreamOptions } from "@mariozechner/pi-ai";
import { streamSimpleGoogle } from "@mariozechner/pi-ai/google";
import type { ModelRegistry } from "@mariozechner/pi-coding-agent";
import { getModelPricing, toPiModelCost } from "./model-pricing.js";

export const GOOGLE_AI_STUDIO_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const DEFAULT_GOOGLE_HELIUM_MODEL_ID = "gemini-4-helium";

export interface GoogleModelDefinition {
  id: string;
  name: string;
  api: "google-generative-ai";
  baseUrl: string;
  reasoning: boolean;
  thinkingLevelMap: Model<Api>["thinkingLevelMap"];
  input: ("text" | "image")[];
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  contextWindow: number;
  maxTokens: number;
}

const GEMINI_4_THINKING_LEVEL_MAP: Model<Api>["thinkingLevelMap"] = {
  off: null,
  minimal: "MINIMAL",
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
};

function resolveGoogleModelCost(modelId: string): GoogleModelDefinition["cost"] {
  const rates = getModelPricing(modelId);
  if (!rates) {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  }
  return toPiModelCost(rates);
}

export const GOOGLE_GEMINI_HELIUM_MODEL: GoogleModelDefinition = {
  id: DEFAULT_GOOGLE_HELIUM_MODEL_ID,
  name: "Gemini 4 Helium",
  api: "google-generative-ai",
  baseUrl: GOOGLE_AI_STUDIO_BASE_URL,
  reasoning: true,
  thinkingLevelMap: GEMINI_4_THINKING_LEVEL_MAP,
  input: ["text", "image"],
  cost: resolveGoogleModelCost(DEFAULT_GOOGLE_HELIUM_MODEL_ID),
  contextWindow: 1_048_576,
  maxTokens: 65_536,
};

export const GOOGLE_GEMINI_4_MODELS: GoogleModelDefinition[] = [
  GOOGLE_GEMINI_HELIUM_MODEL,
  {
    id: "gemini-helium",
    name: "Gemini Helium",
    api: "google-generative-ai",
    baseUrl: GOOGLE_AI_STUDIO_BASE_URL,
    reasoning: true,
    thinkingLevelMap: GEMINI_4_THINKING_LEVEL_MAP,
    input: ["text", "image"],
    cost: resolveGoogleModelCost("gemini-helium"),
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    api: "google-generative-ai",
    baseUrl: GOOGLE_AI_STUDIO_BASE_URL,
    reasoning: true,
    thinkingLevelMap: GEMINI_4_THINKING_LEVEL_MAP,
    input: ["text", "image"],
    cost: resolveGoogleModelCost("gemini-4-hydrogen"),
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  },
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    api: "google-generative-ai",
    baseUrl: GOOGLE_AI_STUDIO_BASE_URL,
    reasoning: true,
    thinkingLevelMap: GEMINI_4_THINKING_LEVEL_MAP,
    input: ["text", "image"],
    cost: resolveGoogleModelCost("gemini-4-neon"),
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    api: "google-generative-ai",
    baseUrl: GOOGLE_AI_STUDIO_BASE_URL,
    reasoning: true,
    thinkingLevelMap: GEMINI_4_THINKING_LEVEL_MAP,
    input: ["text", "image"],
    cost: resolveGoogleModelCost("gemini-4-carbon"),
    contextWindow: 1_048_576,
    maxTokens: 32_768,
  },
  {
    id: "gemini-4-argon",
    name: "Gemini 4 Argon",
    api: "google-generative-ai",
    baseUrl: GOOGLE_AI_STUDIO_BASE_URL,
    reasoning: true,
    thinkingLevelMap: GEMINI_4_THINKING_LEVEL_MAP,
    input: ["text", "image"],
    cost: resolveGoogleModelCost("gemini-4-argon"),
    contextWindow: 1_048_576,
    maxTokens: 32_768,
  },
];

export function isGemini4OrHeliumModel(model: Pick<Model<Api>, "id">): boolean {
  return /^gemini-(?:4-|helium\b)/i.test(model.id);
}

function mapReasoningToGoogleThinkingLevel(
  reasoning: SimpleStreamOptions["reasoning"],
): "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" {
  switch (reasoning) {
    case "minimal":
      return "MINIMAL";
    case "low":
      return "LOW";
    case "medium":
      return "MEDIUM";
    case "high":
    case "xhigh":
      return "HIGH";
    default:
      return "MINIMAL";
  }
}

/**
 * Rewrites `thinkingConfig` for Gemini 4 / Helium models because `@mariozechner/pi-ai@0.73.1`
 * falls back to `{ thinkingBudget: 0 }` when reasoning is off (which hangs on `gemini-4-helium`)
 * and `{ thinkingBudget: -1 }` when reasoning is enabled instead of `thinkingLevel`.
 */
export function rewriteGemini4ThinkingPayload<T>(
  payload: T,
  model: Pick<Model<Api>, "id">,
  reasoning?: SimpleStreamOptions["reasoning"],
): T {
  if (!isGemini4OrHeliumModel(model) || !payload || typeof payload !== "object") {
    return payload;
  }

  const record = payload as { config?: Record<string, unknown> };
  if (!record.config || typeof record.config !== "object") {
    return payload;
  }

  const thinkingConfig =
    reasoning && reasoning !== ("off" as SimpleStreamOptions["reasoning"])
      ? {
          includeThoughts: true,
          thinkingLevel: mapReasoningToGoogleThinkingLevel(reasoning),
        }
      : {
          thinkingLevel: "MINIMAL",
        };

  return {
    ...record,
    config: {
      ...record.config,
      thinkingConfig,
    },
  } as T;
}

function toGoogleModelDef(model: Model<Api>): GoogleModelDefinition {
  return {
    id: model.id,
    name: model.name,
    api: "google-generative-ai",
    baseUrl: model.baseUrl ?? GOOGLE_AI_STUDIO_BASE_URL,
    reasoning: model.reasoning,
    thinkingLevelMap: model.thinkingLevelMap,
    input: [...model.input],
    cost: { ...model.cost },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  };
}

/**
 * Registers Google AI Studio Gemini 4 / Helium models on `modelRegistry` while preserving
 * built-in `"google"` models and fixing Gemini 4 / Helium `thinkingConfig` payloads.
 */
export function registerGoogleGeminiModels(modelRegistry: ModelRegistry): void {
  const existingGoogleModels = modelRegistry
    .getAll()
    .filter((m) => m.provider === "google" && m.api === "google-generative-ai");

  const byId = new Map<string, GoogleModelDefinition>();
  for (const existing of existingGoogleModels) {
    byId.set(existing.id, toGoogleModelDef(existing));
  }
  for (const modelDef of GOOGLE_GEMINI_4_MODELS) {
    byId.set(modelDef.id, modelDef);
  }

  modelRegistry.registerProvider("google", {
    baseUrl: GOOGLE_AI_STUDIO_BASE_URL,
    apiKey: "GEMINI_API_KEY",
    api: "google-generative-ai",
    models: Array.from(byId.values()),
    streamSimple: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
      if (!isGemini4OrHeliumModel(model)) {
        return streamSimpleGoogle(model as Model<"google-generative-ai">, context, options);
      }
      const userOnPayload = options?.onPayload;
      const wrappedOptions: SimpleStreamOptions = {
        ...options,
        onPayload: async (payload, payloadModel) => {
          const rewritten = rewriteGemini4ThinkingPayload(
            payload,
            payloadModel,
            options?.reasoning,
          );
          if (userOnPayload) {
            return userOnPayload(rewritten, payloadModel);
          }
          return rewritten;
        },
      };
      return streamSimpleGoogle(model as Model<"google-generative-ai">, context, wrappedOptions);
    },
  });
}
