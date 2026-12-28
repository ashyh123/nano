import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVaultAskModel } from "../vault-ask.js";

const ENV = ["PI_CODING_AGENT_DIR", "PA_PROVIDER", "PA_MODEL", "GEMINI_API_KEY", "DEEPSEEK_API_KEY"];

describe("createVaultAskModel", () => {
  let agentDir: string;
  let saved: Array<[string, string | undefined]>;

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "pa-ask-model-"));
    saved = ENV.map((key) => [key, process.env[key]]);
    for (const key of ENV) {
      delete process.env[key];
    }
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.DEEPSEEK_API_KEY = "fake-test-value";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    rmSync(agentDir, { recursive: true, force: true });
  });

  it("sends only the prompt: no tools, global instructions or local paths", async () => {
    writeFileSync(join(agentDir, "AGENTS.md"), "GLOBAL INSTRUCTIONS");
    const bodies: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      bodies.push(String(init?.body));
      const chunk = {
        id: "1",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: "好" }, finish_reason: "stop" }],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const model = await createVaultAskModel();
    try {
      expect(await model.ask("问题")).toBe("好");
    } finally {
      model.close();
    }
    expect(bodies).toHaveLength(1);
    const body = JSON.parse(bodies[0] ?? "{}") as { tools?: unknown[] };
    expect(body.tools ?? []).toEqual([]);
    expect(bodies[0]).toContain("问题");
    expect(bodies[0]).not.toContain("GLOBAL INSTRUCTIONS");
    expect(bodies[0]).not.toContain("coding assistant");
    expect(bodies[0]).not.toContain(process.cwd());
  });
});
