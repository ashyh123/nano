import { describe, expect, it } from "vitest";
import { DEFAULT_PTC_OPTIONS, runPtcCode } from "./ptc-sandbox.js";

describe("runPtcCode", () => {
  it("executes synchronous code and returns top-level return value", async () => {
    const result = await runPtcCode("const x = 6 * 7; return { answer: x, ok: true };", {});

    expect(result.ok).toBe(true);
    expect(result.value).toEqual({ answer: 42, ok: true });
    expect(result.toolCalls).toBe(0);
    expect(result.toolBreakdown).toEqual({});
    expect(result.truncated).toBe(false);
    expect(result.logs).toEqual([]);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("supports async tool calls and nested JSON round-trip", async () => {
    const result = await runPtcCode(
      `
      const profile = await tools.getUser("u-123", { includeRoles: true });
      return {
        name: profile.name,
        firstRole: profile.meta.roles[0],
        missing: profile.meta.note,
      };
      `,
      {
        getUser: async (id, opts) => {
          expect(id).toBe("u-123");
          expect(opts).toEqual({ includeRoles: true });
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {
            name: "Ada",
            meta: {
              roles: ["admin", "builder"],
              note: null,
            },
          };
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(result.value).toEqual({ name: "Ada", firstRole: "admin", missing: null });
    expect(result.toolCalls).toBe(1);
    expect(result.toolBreakdown).toEqual({ getUser: 1 });
  });

  it("supports Promise.all parallel fan-out and local aggregation", async () => {
    const started: string[] = [];
    const result = await runPtcCode(
      `
      const [items, scores] = await Promise.all([
        tools.listItems(),
        tools.getScores([1, 2, 3]),
      ]);
      const passed = items.filter((item) => (scores[item.id] ?? 0) >= 80);
      return { count: passed.length, names: passed.map((item) => item.name) };
      `,
      {
        listItems: async () => {
          started.push("listItems");
          await new Promise((resolve) => setTimeout(resolve, 20));
          return [
            { id: 1, name: "alpha" },
            { id: 2, name: "beta" },
            { id: 3, name: "gamma" },
          ];
        },
        getScores: async (ids) => {
          started.push("getScores");
          expect(ids).toEqual([1, 2, 3]);
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { 1: 95, 2: 50, 3: 82 };
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(result.value).toEqual({ count: 2, names: ["alpha", "gamma"] });
    expect(result.toolCalls).toBe(2);
    expect(result.toolBreakdown).toEqual({ listItems: 1, getScores: 1 });
    expect(started).toEqual(["listItems", "getScores"]);
  });

  it("captures console.log output bounded by maxLogs", async () => {
    const result = await runPtcCode(
      `
      console.log("hello", { a: 1 }, true);
      console.log("second");
      console.log("third");
      return "done";
      `,
      {},
      { maxLogs: 2 },
    );

    expect(result.ok).toBe(true);
    expect(result.value).toBe("done");
    expect(result.logs).toEqual(['hello {"a":1} true', "second"]);
  });

  it("isolates sandbox globals and freezes tools", async () => {
    const result = await runPtcCode(
      `
      const checks = {
        process: typeof process,
        require: typeof require,
        fetch: typeof fetch,
        bun: typeof Bun,
        frozen: Object.isFrozen(tools),
      };
      let mutated = false;
      try {
        tools.ping = () => "hacked";
        tools.extra = () => "added";
        globalThis.tools = {};
        mutated = tools.extra !== undefined || typeof globalThis.tools.ping !== "function";
      } catch {
        mutated = false;
      }
      const pong = await tools.ping();
      return { checks, mutated, pong };
      `,
      {
        ping: async () => "ok",
      },
    );

    expect(result.ok).toBe(true);
    expect(result.value).toEqual({
      checks: {
        process: "undefined",
        require: "undefined",
        fetch: "undefined",
        bun: "undefined",
        frozen: true,
      },
      mutated: false,
      pong: "ok",
    });
  });

  it("terminates infinite sync loops via timeoutMs", async () => {
    const startedAt = Date.now();
    const result = await runPtcCode("while (true) {}", {}, { timeoutMs: 150 });
    const elapsed = Date.now() - startedAt;

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timed out/i);
    expect(elapsed).toBeLessThan(2000);
  });

  it("terminates hanging host tool promises cleanly on timeoutMs", async () => {
    let resolveLate: (() => void) | undefined;
    const result = await runPtcCode(
      "return await tools.hang();",
      {
        hang: () =>
          new Promise<string>((resolve) => {
            resolveLate = () => resolve("too-late");
          }),
      },
      { timeoutMs: 120 },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timed out/i);
    expect(result.toolCalls).toBe(1);
    // Settling after disposal must be a safe no-op.
    resolveLate?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("enforces maxToolCalls limit cleanly", async () => {
    const result = await runPtcCode(
      `
      for (let i = 0; i < 10; i++) {
        await tools.step(i);
      }
      return "should not reach";
      `,
      {
        step: async (i) => i,
      },
      { maxToolCalls: 3 },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("PTC tool call limit exceeded (max 3)");
    expect(result.toolCalls).toBe(3);
    expect(result.toolBreakdown).toEqual({ step: 3 });
  });

  it("truncates output exceeding maxOutputBytes safely on UTF-8 boundaries", async () => {
    const maxOutputBytes = 64;
    const result = await runPtcCode(`return "你好世界".repeat(20);`, {}, { maxOutputBytes });

    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(typeof result.value).toBe("string");
    const preview = result.value as string;
    expect(Buffer.byteLength(preview, "utf8")).toBeLessThanOrEqual(maxOutputBytes);
    expect(preview).toBe(Buffer.from(preview, "utf8").toString("utf8"));
  });

  it("returns ok: false for syntax and runtime errors", async () => {
    const syntaxResult = await runPtcCode("const broken = ;", {});
    expect(syntaxResult.ok).toBe(false);
    expect(syntaxResult.error).toBeTruthy();

    const runtimeResult = await runPtcCode('throw new Error("boom");', {});
    expect(runtimeResult.ok).toBe(false);
    expect(runtimeResult.error).toContain("boom");
  });

  it("isolates global state between separate runs", async () => {
    const first = await runPtcCode("globalThis.secret = 'leak'; return globalThis.secret;", {});
    expect(first.ok).toBe(true);
    expect(first.value).toBe("leak");

    const second = await runPtcCode("return typeof globalThis.secret;", {});
    expect(second.ok).toBe(true);
    expect(second.value).toBe("undefined");
  });

  it("propagates host binding errors as catchable rejections inside the sandbox", async () => {
    const result = await runPtcCode(
      `
      try {
        await tools.fail();
        return "unexpected";
      } catch (err) {
        return { caught: true, message: err.message };
      }
      `,
      {
        fail: async () => {
          throw new Error("host boom");
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(result.value).toEqual({ caught: true, message: "host boom" });
    expect(result.toolCalls).toBe(1);
    expect(result.toolBreakdown).toEqual({ fail: 1 });
  });

  it("exposes expected default options", () => {
    expect(DEFAULT_PTC_OPTIONS).toEqual({
      timeoutMs: 10_000,
      memoryLimitBytes: 64 * 1024 * 1024,
      maxStackSizeBytes: 512 * 1024,
      maxToolCalls: 20,
      maxOutputBytes: 4096,
      maxLogs: 50,
    });
  });
});
