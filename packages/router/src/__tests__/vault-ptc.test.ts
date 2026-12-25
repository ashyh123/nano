import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@pa/memory";
import type { LocalMlxProvider } from "@pa/workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CascadeRouter } from "../cascade-router.js";
import { DEFAULT_ROUTER_RUNTIME_SKELETON, ThinRouter } from "../router.js";

describe("CascadeRouter taint-aware fail-closed & PTC vault namespace", () => {
  let tmpDir: string;
  let memory: MemoryStore;

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    tmpDir = mkdtempSync(join(tmpdir(), "pa-vault-ptc-test-"));
    memory = new MemoryStore({
      dbPath: join(tmpDir, "memory.db"),
      l0Dir: join(tmpDir, "l0"),
    });
  });

  afterEach(() => {
    memory.close();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("forces local_mlx when local_only_sensitive taint is present and fails closed if local unavailable", async () => {
    const healthyLocal = {
      model: "qwen3-4b",
      probeHealth: async () => ({ ok: true }),
    } as unknown as LocalMlxProvider;

    const healthyCascade = new CascadeRouter({
      localProvider: healthyLocal,
      fastCloudModel: "gemini-flash",
      frontierCloudModel: "gemini-pro",
    });

    const localDecision = await healthyCascade.decide({
      userMessage: "Please refactor this entire architecture step by step with benchmarks",
      isRework: true,
      retrievedTiers: ["local_only_sensitive"],
    });
    expect(localDecision.tier).toBe("local_mlx");
    expect(localDecision.reasons).toContain("local_only_memory_taint");

    const deadLocal = {
      model: "qwen3-4b",
      probeHealth: async () => ({ ok: false }),
    } as unknown as LocalMlxProvider;

    const deadCascade = new CascadeRouter({
      localProvider: deadLocal,
      fastCloudModel: "gemini-flash",
      frontierCloudModel: "gemini-pro",
    });

    const blockedDecision = await deadCascade.decide({
      userMessage: "Summarize my private QQ chat",
      retrievedTiers: ["local_only_sensitive"],
    });
    expect(blockedDecision.tier).toBe("blocked_local_unavailable");
    expect(blockedDecision.blocked).toBe(true);
    expect(blockedDecision.modelId).toBe("");
    expect(blockedDecision.reasons).toContain("local_unavailable_blocked");
  });

  it("exposes vault via PTC 2.0 without growing top-level tools or Zone C and enforces cloud privacy gate", async () => {
    await memory.vault.ingestItem({
      sourceId: "qq:private:42",
      externalId: "q-1",
      domain: "qq",
      title: "私密对话",
      rawText: "私密暗号 AlphaSecretVaultText",
      privacyTier: "local_only_sensitive",
    });
    await memory.vault.ingestItem({
      sourceId: "notes:open",
      externalId: "n-1",
      domain: "notes",
      title: "公开笔记",
      rawText: "公开内容 AlphaPublicVaultText",
      privacyTier: "personal_cloud_ok",
    });

    const router = new ThinRouter({
      memory,
      enablePtc: true,
      vaultAllowLocalOnly: false,
    });

    // Hard budget invariants preserved (12 without reminders controller, 13 max with reminders)
    const topLevelTools = router.createRouterTools();
    expect(topLevelTools.length).toBeLessThanOrEqual(13);
    const schemaBytes = Buffer.byteLength(
      JSON.stringify(topLevelTools.map((t) => ({ name: t.name, parameters: t.parameters }))),
      "utf8",
    );
    expect(schemaBytes).toBeLessThanOrEqual(9_500);
    expect(Buffer.byteLength(DEFAULT_ROUTER_RUNTIME_SKELETON, "utf8")).toBeLessThanOrEqual(1_500);

    const runCodeTool = topLevelTools.find((t) => t.name === "run_code");
    expect(runCodeTool).toBeDefined();

    const exec = await runCodeTool?.execute(
      "tc-1",
      {
        code: `
          const dts = await tools.discover("vault");
          const vault = tools.use("vault");
          const res = await vault.search("Alpha");
          const st = await vault.stats();
          return { hasDts: dts.includes("declare namespace vault"), res, st };
        `,
      },
      new AbortController().signal,
      () => {},
      {} as never,
    );
    const raw = JSON.stringify(exec);
    expect(raw).toContain("AlphaPublicVaultText");
    expect(raw).not.toContain("AlphaSecretVaultText");
    expect(raw).toContain("redactedLocalOnlyCount");
    expect(raw).toContain("local_only_sensitive");
  });
});
