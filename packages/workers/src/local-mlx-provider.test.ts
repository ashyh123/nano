import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalMlxProviderFromEnv, LocalMlxProvider } from "./local-mlx-provider.js";

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("LocalMlxProvider", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("baseUrl normalization", () => {
    it("strips trailing slashes and avoids duplicating /v1", async () => {
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
        createJsonResponse({
          model: "qwen3-4b",
          choices: [{ message: { content: "ok" } }],
        }),
      );

      const providerA = new LocalMlxProvider({
        baseUrl: "http://127.0.0.1:8080///",
        model: "qwen3-4b",
        fetchImpl: fetchMock,
      });
      const providerB = new LocalMlxProvider({
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "qwen3-4b",
        fetchImpl: fetchMock,
      });
      const providerC = new LocalMlxProvider({
        baseUrl: "http://127.0.0.1:8080/v1/",
        model: "qwen3-4b",
        fetchImpl: fetchMock,
      });

      expect(providerA.baseUrl).toBe("http://127.0.0.1:8080");
      expect(providerB.baseUrl).toBe("http://127.0.0.1:8080");
      expect(providerC.baseUrl).toBe("http://127.0.0.1:8080");

      await providerA.probeHealth(true);
      await providerB.probeHealth(true);
      await providerC.completeText({ prompt: "hello" });

      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "http://127.0.0.1:8080/v1/models",
        expect.objectContaining({ method: "GET" }),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        "http://127.0.0.1:8080/v1/models",
        expect.objectContaining({ method: "GET" }),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        3,
        "http://127.0.0.1:8080/v1/chat/completions",
        expect.objectContaining({ method: "POST" }),
      );
    });

    it("rejects empty baseUrl or model", () => {
      expect(() => new LocalMlxProvider({ baseUrl: "   ", model: "qwen3-4b" })).toThrow(/baseUrl/);
      expect(() => new LocalMlxProvider({ baseUrl: "http://127.0.0.1:8080", model: "  " })).toThrow(
        /model/,
      );
    });
  });

  describe("probeHealth", () => {
    it("returns models on success and caches results for 30s unless force=true", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          createJsonResponse({ data: [{ id: "qwen3-4b" }, { id: "mlx-coder" }] }),
        )
        .mockResolvedValueOnce(createJsonResponse({ data: [{ id: "qwen3-8b" }] }))
        .mockResolvedValueOnce(createJsonResponse({ data: [{ id: "qwen3-14b" }] }));

      const provider = new LocalMlxProvider({
        baseUrl: "http://127.0.0.1:11434/v1/",
        model: "qwen3-4b",
        fetchImpl: fetchMock,
      });

      const first = await provider.probeHealth();
      expect(first.ok).toBe(true);
      expect(first.models).toEqual(["qwen3-4b", "mlx-coder"]);
      expect(first.latencyMs).toBeGreaterThanOrEqual(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Mutating returned models must not mutate the cache.
      first.models?.push("mutated");

      vi.advanceTimersByTime(29_999);
      const cached = await provider.probeHealth();
      expect(cached.ok).toBe(true);
      expect(cached.models).toEqual(["qwen3-4b", "mlx-coder"]);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // force=true bypasses the 30s cache.
      const forced = await provider.probeHealth(true);
      expect(forced.ok).toBe(true);
      expect(forced.models).toEqual(["qwen3-8b"]);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // After TTL elapses, next call refreshes automatically.
      vi.advanceTimersByTime(30_000);
      const refreshed = await provider.probeHealth();
      expect(refreshed.ok).toBe(true);
      expect(refreshed.models).toEqual(["qwen3-14b"]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("returns ok=false without throwing on timeout, network error, or non-OK HTTP", async () => {
      const timeoutError = new DOMException("The operation timed out", "TimeoutError");
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockRejectedValueOnce(timeoutError)
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce(
          new Response("unauthorized token Bearer secret-abc-123", { status: 401 }),
        )
        .mockResolvedValueOnce(new Response("<html>not json</html>", { status: 200 }));

      const provider = new LocalMlxProvider({
        baseUrl: "http://127.0.0.1:8080",
        model: "qwen3-4b",
        apiKey: "mlx-test-secret",
        healthTimeoutMs: 500,
        fetchImpl: fetchMock,
      });

      const r1 = await provider.probeHealth(true);
      expect(r1.ok).toBe(false);
      expect(r1.error).toMatch(/timed out/i);

      const r2 = await provider.probeHealth(true);
      expect(r2.ok).toBe(false);
      expect(r2.error).toContain("fetch failed");

      const r3 = await provider.probeHealth(true);
      expect(r3.ok).toBe(false);
      expect(r3.error).toContain("HTTP 401");
      expect(r3.error).not.toContain("secret-abc-123");
      expect(r3.error).toContain("[REDACTED]");

      const r4 = await provider.probeHealth(true);
      expect(r4.ok).toBe(false);
      expect(r4.error).toMatch(/Malformed JSON/i);
    });
  });

  describe("completeText", () => {
    it("parses OpenAI-compatible text response, usage tokens, and sends Authorization header", async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
        createJsonResponse({
          model: "qwen3-4b-instruct",
          choices: [{ message: { content: "local answer" } }],
          usage: { prompt_tokens: 42, completion_tokens: 17 },
        }),
      );

      const provider = new LocalMlxProvider({
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "qwen3-4b",
        apiKey: "test-local-key",
        fetchImpl: fetchMock,
      });

      const result = await provider.completeText({
        system: "Be concise.",
        prompt: "Ping",
        maxTokens: 128,
        temperature: 0.2,
        timeoutMs: 2500,
      });

      expect(result.text).toBe("local answer");
      expect(result.model).toBe("qwen3-4b-instruct");
      expect(result.inputTokens).toBe(42);
      expect(result.outputTokens).toBe(17);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] ?? [];
      expect(url).toBe("http://127.0.0.1:8080/v1/chat/completions");
      expect(init?.method).toBe("POST");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.headers).toEqual({
        "Content-Type": "application/json",
        Authorization: "Bearer test-local-key",
      });
      expect(JSON.parse(String(init?.body))).toEqual({
        model: "qwen3-4b",
        messages: [
          { role: "system", content: "Be concise." },
          { role: "user", content: "Ping" },
        ],
        max_tokens: 128,
        temperature: 0.2,
      });
    });

    it("omits Authorization header when apiKey is absent and supports content-part arrays", async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
        createJsonResponse({
          choices: [
            {
              message: {
                content: [
                  { type: "text", text: "hello " },
                  { type: "text", text: "mlx" },
                ],
              },
            },
          ],
        }),
      );

      const provider = new LocalMlxProvider({
        baseUrl: "http://127.0.0.1:8080",
        model: "qwen3-4b",
        fetchImpl: fetchMock,
      });

      const result = await provider.completeText({ prompt: "Hi" });
      expect(result.text).toBe("hello mlx");
      expect(result.model).toBe("qwen3-4b");
      expect(result.inputTokens).toBeUndefined();
      expect(result.outputTokens).toBeUndefined();

      const [, init] = fetchMock.mock.calls[0] ?? [];
      expect(init?.headers).toEqual({ "Content-Type": "application/json" });
    });

    it("throws concise redacted errors on non-OK or malformed responses", async () => {
      const apiKey = "mlx-super-secret-value";
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(`bad key ${apiKey} and Bearer other-token-999`, { status: 403 }),
        )
        .mockResolvedValueOnce(createJsonResponse({ choices: [] }));

      const provider = new LocalMlxProvider({
        baseUrl: "http://127.0.0.1:8080",
        model: "qwen3-4b",
        apiKey,
        fetchImpl: fetchMock,
      });

      await expect(provider.completeText({ prompt: "fail" })).rejects.toThrow(
        /HTTP 403.*\[REDACTED\]/,
      );

      fetchMock.mockResolvedValueOnce(new Response(`leaked=${apiKey}`, { status: 500 }));
      await expect(provider.completeText({ prompt: "malformed" })).rejects.toThrow(
        /Malformed chat completion response/,
      );

      let caughtMessage = "";
      try {
        await provider.completeText({ prompt: "redact-check" });
      } catch (err) {
        caughtMessage = err instanceof Error ? err.message : String(err);
      }
      expect(caughtMessage).toContain("HTTP 500");
      expect(caughtMessage).not.toContain(apiKey);
      expect(caughtMessage).toContain("[REDACTED]");
    });
  });

  describe("createLocalMlxProviderFromEnv", () => {
    it("returns null when PA_LOCAL_LLM_URL is missing or blank", () => {
      expect(createLocalMlxProviderFromEnv({})).toBeNull();
      expect(createLocalMlxProviderFromEnv({ PA_LOCAL_LLM_URL: "   " })).toBeNull();
    });

    it("uses default model qwen3-4b and optional model/apiKey from env", async () => {
      const defaultProvider = createLocalMlxProviderFromEnv({
        PA_LOCAL_LLM_URL: "http://127.0.0.1:8080/v1/",
      });
      expect(defaultProvider).toBeInstanceOf(LocalMlxProvider);
      expect(defaultProvider?.baseUrl).toBe("http://127.0.0.1:8080");
      expect(defaultProvider?.model).toBe("qwen3-4b");

      const configuredProvider = createLocalMlxProviderFromEnv({
        PA_LOCAL_LLM_URL: "http://127.0.0.1:11434",
        PA_LOCAL_LLM_MODEL: "  llama3.2:3b  ",
        PA_LOCAL_LLM_API_KEY: "  local-token  ",
      });
      expect(configuredProvider).toBeInstanceOf(LocalMlxProvider);
      expect(configuredProvider?.baseUrl).toBe("http://127.0.0.1:11434");
      expect(configuredProvider?.model).toBe("llama3.2:3b");
    });
  });
});
