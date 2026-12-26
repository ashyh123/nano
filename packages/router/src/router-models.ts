import type { ThinkingLevel } from "@mariozechner/pi-agent-core";
import type { Api, Model } from "@mariozechner/pi-ai";
import { AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import { DEFAULT_GOOGLE_HELIUM_MODEL_ID } from "@pa/workers";

export const ENV_LLM_API_KEYS = [
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

export const DEEPSEEK_V41_FLASH_MODEL = {
  id: "deepseek-flash",
  name: "DeepSeek V4.1 Flash",
  api: "openai-completions" as const,
  baseUrl: "https://api.deepseek.com",
  reasoning: true,
  thinkingLevelMap: {
    minimal: null,
    low: null,
    medium: null,
    high: "high",
    xhigh: "max",
  } as const,
  input: ["text", "image"] as ("text" | "image")[],
  cost: {
    input: 0.15,
    output: 0.6,
    cacheRead: 0.003,
    cacheWrite: 0,
  },
  contextWindow: 1_000_000,
  maxTokens: 384_000,
  compat: {
    requiresReasoningContentOnAssistantMessages: true,
    thinkingFormat: "deepseek" as const,
  },
};

export function registerDeepSeekV41Flash(modelRegistry: ModelRegistry): void {
  modelRegistry.registerProvider("deepseek", {
    baseUrl: "https://api.deepseek.com",
    apiKey: "DEEPSEEK_API_KEY",
    api: "openai-completions",
    models: [
      DEEPSEEK_V41_FLASH_MODEL,
      {
        id: "deepseek-v4-flash",
        name: "DeepSeek V4 Flash",
        api: "openai-completions",
        baseUrl: "https://api.deepseek.com",
        reasoning: true,
        thinkingLevelMap: DEEPSEEK_V41_FLASH_MODEL.thinkingLevelMap,
        input: ["text"],
        cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        compat: DEEPSEEK_V41_FLASH_MODEL.compat,
      },
      {
        id: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        api: "openai-completions",
        baseUrl: "https://api.deepseek.com",
        reasoning: true,
        thinkingLevelMap: DEEPSEEK_V41_FLASH_MODEL.thinkingLevelMap,
        input: ["text"],
        cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        compat: DEEPSEEK_V41_FLASH_MODEL.compat,
      },
    ],
  });
}

const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export function resolveRouterModelConfig(
  modelRegistry: ModelRegistry,
  env: Record<string, string | undefined> = process.env,
): { model?: Model<Api>; thinkingLevel: ThinkingLevel } {
  const provider =
    env.PA_PROVIDER?.trim() ||
    (env.GEMINI_API_KEY?.trim() ? "google" : env.DEEPSEEK_API_KEY?.trim() ? "deepseek" : undefined);
  const modelId =
    env.PA_MODEL?.trim() ||
    (provider === "google"
      ? DEFAULT_GOOGLE_HELIUM_MODEL_ID
      : provider === "deepseek"
        ? "deepseek-flash"
        : undefined);

  const rawThinking = env.PA_THINKING_LEVEL?.trim();
  const thinkingLevel: ThinkingLevel =
    rawThinking && VALID_THINKING_LEVELS.has(rawThinking) ? (rawThinking as ThinkingLevel) : "off";

  let model: Model<Api> | undefined;
  if (provider && modelId) {
    model = modelRegistry.find(provider, modelId);
  }
  if (!model && modelId) {
    model = modelRegistry.getAll().find((m) => m.id === modelId);
  }
  return { model, thinkingLevel };
}

const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

const RETRYABLE_UPSTREAM_ERROR_CODES: ReadonlySet<string> = new Set(["ETIMEDOUT", "ECONNRESET"]);

const RETRYABLE_UPSTREAM_ERROR_PATTERN =
  /\b(?:429|502|503|504|UNAVAILABLE|RESOURCE_EXHAUSTED|ETIMEDOUT|ECONNRESET|overloaded|high\s+demand|rate[\s_-]?limit|timeout|timed\s*out)\b/i;

function extractErrorStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  const obj = err as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
    cause?: unknown;
  };
  for (const candidate of [obj.status, obj.statusCode, obj.response?.status]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  if (obj.cause && obj.cause !== err) {
    return extractErrorStatus(obj.cause);
  }
  return undefined;
}

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  const obj = err as { code?: unknown; cause?: unknown };
  if (typeof obj.code === "string" && obj.code.trim().length > 0) {
    return obj.code.trim().toUpperCase();
  }
  if (obj.cause && obj.cause !== err) {
    return extractErrorCode(obj.cause);
  }
  return undefined;
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const causeMsg = err.cause && err.cause !== err ? extractErrorMessage(err.cause) : "";
    return causeMsg ? `${err.message} (${causeMsg})` : err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  if (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof err.message === "string"
  ) {
    return err.message;
  }
  return "";
}

export function formatSafeErrorReason(err: unknown): string {
  const raw = extractErrorMessage(err) || (err instanceof Error ? err.name : "upstream error");
  return raw
    .replace(/\b(?:sk|AIza)[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\b(Bearer\s+)\S+/gi, "$1[REDACTED]")
    .replace(/([?&](?:api[_-]?key|key|token)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, 140);
}

/**
 * Returns true when an upstream LLM error is transient/retryable and eligible for
 * model fallback (HTTP 429/502/503/504, UNAVAILABLE, overloaded, high demand,
 * rate limit, RESOURCE_EXHAUSTED, timeout, ETIMEDOUT, ECONNRESET).
 */
export function isRetryableUpstreamError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") {
    return false;
  }
  const status = extractErrorStatus(err);
  if (status !== undefined && RETRYABLE_HTTP_STATUSES.has(status)) {
    return true;
  }
  const code = extractErrorCode(err);
  if (code !== undefined && RETRYABLE_UPSTREAM_ERROR_CODES.has(code)) {
    return true;
  }
  const message = extractErrorMessage(err);
  return message.length > 0 && RETRYABLE_UPSTREAM_ERROR_PATTERN.test(message);
}

/**
 * Resolves ordered fallback models for `PiRouterModelBackend`.
 * Respects explicit `PA_FALLBACK_MODELS` (comma-separated `provider/modelId`),
 * or auto-derives cross-model/cross-provider fallbacks based on available API keys.
 */
export function resolveRouterFallbackModels(
  modelRegistry: ModelRegistry,
  primaryModel: Model<Api> | undefined,
  env: Record<string, string | undefined> = process.env,
): Model<Api>[] {
  const result: Model<Api>[] = [];
  const seen = new Set<string>();
  if (primaryModel) {
    seen.add(`${primaryModel.provider}/${primaryModel.id}`);
  }

  const pushCandidate = (provider: string, id: string): void => {
    const key = `${provider}/${id}`;
    if (seen.has(key)) {
      return;
    }
    const found = modelRegistry.find(provider, id);
    if (!found) {
      return;
    }
    seen.add(key);
    result.push(found);
  };

  const explicit = env.PA_FALLBACK_MODELS?.trim();
  if (explicit) {
    for (const rawEntry of explicit.split(",")) {
      const entry = rawEntry.trim();
      const slashIdx = entry.indexOf("/");
      if (slashIdx <= 0 || slashIdx >= entry.length - 1) {
        continue;
      }
      const provider = entry.slice(0, slashIdx).trim();
      const id = entry.slice(slashIdx + 1).trim();
      if (!provider || !id) {
        continue;
      }
      pushCandidate(provider, id);
    }
    return result;
  }

  if (!primaryModel) {
    return result;
  }

  const hasGemini = Boolean(env.GEMINI_API_KEY?.trim());
  const hasDeepSeek = Boolean(env.DEEPSEEK_API_KEY?.trim());

  if (primaryModel.provider === "google" && primaryModel.id === DEFAULT_GOOGLE_HELIUM_MODEL_ID) {
    if (hasGemini) {
      pushCandidate("google", "gemini-4-hydrogen");
    }
    if (hasDeepSeek) {
      pushCandidate("deepseek", "deepseek-flash");
    }
  } else if (primaryModel.provider === "google") {
    if (hasDeepSeek) {
      pushCandidate("deepseek", "deepseek-flash");
    }
  } else if (primaryModel.provider === "deepseek") {
    if (hasGemini) {
      pushCandidate("google", DEFAULT_GOOGLE_HELIUM_MODEL_ID);
    }
  }

  return result;
}

export function hasConfiguredLlmKey(
  env: Record<string, string | undefined> = process.env,
  authStorage?: AuthStorage,
): boolean {
  for (const key of ENV_LLM_API_KEYS) {
    const val = env[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
  }
  if (authStorage) {
    try {
      const providers = authStorage.list();
      if (providers.length > 0) {
        return true;
      }
    } catch {
      // Ignore auth storage inspection errors
    }
  }
  return false;
}
