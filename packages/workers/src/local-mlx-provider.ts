import { z } from "zod";

const DEFAULT_MODEL = "qwen3-4b";
const DEFAULT_HEALTH_TIMEOUT_MS = 800;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_HEALTH_CACHE_TTL_MS = 30_000;
const MAX_ERROR_MESSAGE_LENGTH = 240;

const ModelsResponseSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
      }),
    )
    .optional(),
});

const ChatCompletionContentPartSchema = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
});

const ChatCompletionResponseSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.union([z.string(), z.array(ChatCompletionContentPartSchema)]),
        }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().finite().nonnegative().optional(),
      completion_tokens: z.number().finite().nonnegative().optional(),
    })
    .optional(),
});

export interface LocalMlxProviderOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  healthTimeoutMs?: number;
  requestTimeoutMs?: number;
  healthCacheTtlMs?: number;
  fetchImpl?: typeof fetch;
}

export interface LocalMlxHealthResult {
  ok: boolean;
  latencyMs: number;
  models?: string[];
  error?: string;
}

export interface LocalMlxCompleteInput {
  prompt: string;
  system?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}

export interface LocalMlxCompleteResult {
  text: string;
  model: string;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
}

interface CachedHealthEntry {
  cachedAt: number;
  result: LocalMlxHealthResult;
}

function normalizeBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("LocalMlxProvider baseUrl must be a non-empty string");
  }
  const withoutV1 = trimmed.replace(/\/v1$/i, "").replace(/\/+$/, "");
  if (!withoutV1) {
    throw new Error("LocalMlxProvider baseUrl must include a host");
  }
  return withoutV1;
}

function normalizePositiveMs(value: number | undefined, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  return fallback;
}

function normalizeNonNegativeMs(value: number | undefined, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return fallback;
}

function redactErrorText(raw: string, apiKey?: string): string {
  let sanitized = raw;
  if (apiKey && apiKey.length > 0) {
    sanitized = sanitized.split(apiKey).join("[REDACTED]");
  }
  sanitized = sanitized.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  sanitized = sanitized.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  sanitized = sanitized.replace(/(api[_-]?key\s*[:=]\s*)([^\s,;]+)/gi, "$1[REDACTED]");
  sanitized = sanitized.replace(/\s+/g, " ").trim();
  if (sanitized.length > MAX_ERROR_MESSAGE_LENGTH) {
    return `${sanitized.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`;
  }
  return sanitized;
}

function formatThrownError(error: unknown, apiKey?: string): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return `Request timed out: ${redactErrorText(error.message || error.name, apiKey)}`;
    }
    return redactErrorText(error.message || error.name, apiKey);
  }
  return redactErrorText(String(error), apiKey);
}

async function readRedactedResponseError(response: Response, apiKey?: string): Promise<string> {
  let detail = "";
  try {
    detail = redactErrorText(await response.text(), apiKey);
  } catch {
    detail = "";
  }
  return detail.length > 0 ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`;
}

function cloneHealthResult(result: LocalMlxHealthResult): LocalMlxHealthResult {
  return {
    ok: result.ok,
    latencyMs: result.latencyMs,
    ...(result.models !== undefined ? { models: [...result.models] } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
  };
}

function extractMessageText(content: string | Array<{ type?: string; text?: string }>): string {
  if (typeof content === "string") {
    return content;
  }
  return content.map((part) => (typeof part.text === "string" ? part.text : "")).join("");
}

export class LocalMlxProvider {
  readonly baseUrl: string;
  readonly model: string;

  private readonly apiKey?: string;
  private readonly healthTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly healthCacheTtlMs: number;
  private readonly fetchImpl: typeof fetch;
  private cachedHealth: CachedHealthEntry | null = null;

  constructor(options: LocalMlxProviderOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    const trimmedModel = options.model.trim();
    if (!trimmedModel) {
      throw new Error("LocalMlxProvider model must be a non-empty string");
    }
    this.model = trimmedModel;

    const trimmedApiKey = options.apiKey?.trim();
    this.apiKey = trimmedApiKey && trimmedApiKey.length > 0 ? trimmedApiKey : undefined;
    this.healthTimeoutMs = normalizePositiveMs(options.healthTimeoutMs, DEFAULT_HEALTH_TIMEOUT_MS);
    this.requestTimeoutMs = normalizePositiveMs(
      options.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    this.healthCacheTtlMs = normalizeNonNegativeMs(
      options.healthCacheTtlMs,
      DEFAULT_HEALTH_CACHE_TTL_MS,
    );
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async probeHealth(force = false): Promise<LocalMlxHealthResult> {
    const now = Date.now();
    if (
      !force &&
      this.cachedHealth !== null &&
      now - this.cachedHealth.cachedAt < this.healthCacheTtlMs
    ) {
      return cloneHealthResult(this.cachedHealth.result);
    }

    const startedAt = Date.now();
    let result: LocalMlxHealthResult;

    try {
      const response = await this.fetchImpl(`${this.baseUrl}/v1/models`, {
        method: "GET",
        headers: this.buildHeaders(false),
        signal: AbortSignal.timeout(this.healthTimeoutMs),
      });

      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (!response.ok) {
        const error = await readRedactedResponseError(response, this.apiKey);
        result = { ok: false, latencyMs, error };
      } else {
        let json: unknown;
        try {
          json = await response.json();
        } catch {
          result = {
            ok: false,
            latencyMs,
            error: "Malformed JSON in /v1/models response",
          };
          this.cachedHealth = { cachedAt: Date.now(), result };
          return cloneHealthResult(result);
        }

        const parsed = ModelsResponseSchema.safeParse(json);
        if (!parsed.success) {
          result = {
            ok: false,
            latencyMs,
            error: "Malformed /v1/models response",
          };
        } else {
          const models = parsed.data.data?.map((entry) => entry.id);
          result = {
            ok: true,
            latencyMs,
            ...(models !== undefined ? { models } : {}),
          };
        }
      }
    } catch (error) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      result = {
        ok: false,
        latencyMs,
        error: formatThrownError(error, this.apiKey),
      };
    }

    this.cachedHealth = { cachedAt: Date.now(), result };
    return cloneHealthResult(result);
  }

  async completeText(input: LocalMlxCompleteInput): Promise<LocalMlxCompleteResult> {
    const messages: Array<{ role: "system" | "user"; content: string }> = [];
    if (input.system !== undefined && input.system.length > 0) {
      messages.push({ role: "system", content: input.system });
    }
    messages.push({ role: "user", content: input.prompt });

    const payload: {
      model: string;
      messages: Array<{ role: "system" | "user"; content: string }>;
      max_tokens?: number;
      temperature?: number;
    } = {
      model: this.model,
      messages,
    };
    if (input.maxTokens !== undefined) {
      payload.max_tokens = input.maxTokens;
    }
    if (input.temperature !== undefined) {
      payload.temperature = input.temperature;
    }

    const timeoutMs = normalizePositiveMs(input.timeoutMs, this.requestTimeoutMs);
    const startedAt = Date.now();

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: this.buildHeaders(true),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new Error(`Local MLX request failed: ${formatThrownError(error, this.apiKey)}`);
    }

    if (!response.ok) {
      const detail = await readRedactedResponseError(response, this.apiKey);
      throw new Error(`Local MLX request failed (${detail})`);
    }

    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new Error("Local MLX response was not valid JSON");
    }

    const parsed = ChatCompletionResponseSchema.safeParse(json);
    const firstChoice = parsed.success ? parsed.data.choices[0] : undefined;
    if (!parsed.success || !firstChoice) {
      throw new Error("Malformed chat completion response from local MLX provider");
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const text = extractMessageText(firstChoice.message.content);
    const model = parsed.data.model?.trim() || this.model;
    const inputTokens = parsed.data.usage?.prompt_tokens;
    const outputTokens = parsed.data.usage?.completion_tokens;

    return {
      text,
      model,
      latencyMs,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    };
  }

  private buildHeaders(includeJsonContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (includeJsonContentType) {
      headers["Content-Type"] = "application/json";
    }
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    return headers;
  }
}

export function createLocalMlxProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): LocalMlxProvider | null {
  const baseUrl = env.PA_LOCAL_LLM_URL?.trim();
  if (!baseUrl) {
    return null;
  }

  const model = env.PA_LOCAL_LLM_MODEL?.trim() || DEFAULT_MODEL;
  const apiKey = env.PA_LOCAL_LLM_API_KEY?.trim();

  return new LocalMlxProvider({
    baseUrl,
    model,
    ...(apiKey && apiKey.length > 0 ? { apiKey } : {}),
  });
}
