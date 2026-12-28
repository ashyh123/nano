import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@pa/memory";
import type { VaultDomain } from "@pa/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { redactForCloud } from "../cloud-redaction.js";
import { askVault, type VaultAskModel } from "../vault-ask.js";

const answer = (fields: Record<string, unknown> = {}): string =>
  JSON.stringify({
    action: "answer",
    verdict: "结论",
    confidence: "high",
    support: [{ ref: 1, point: "依据" }],
    ...fields,
  });
const search = (...queries: string[]): string => JSON.stringify({ action: "search", queries });

describe("askVault", () => {
  let tmpDir: string;
  let memory: MemoryStore;
  let prompts: string[];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pa-vault-ask-test-"));
    memory = new MemoryStore({
      dbPath: join(tmpDir, "memory.db"),
      l0Dir: join(tmpDir, "l0"),
      embeddingProvider: null,
    });
    prompts = [];
  });

  afterEach(() => {
    memory.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const add = (id: string, domain: VaultDomain, text: string) =>
    memory.vault.ingestItem({
      sourceId: `test:${domain}`,
      externalId: id,
      domain,
      title: "",
      rawText: text,
      occurredAt: "2026-03-01T00:00:00.000Z",
    });

  const ask = (replies: string[], options: { includeQq?: boolean } = {}) =>
    askVault({
      memory,
      question: "我最近睡得好吗",
      ...options,
      createModel: async (): Promise<VaultAskModel> => ({
        label: "test/model",
        ask: async (prompt) => {
          prompts.push(prompt);
          const reply = replies.shift();
          if (reply === undefined) {
            throw new Error("unexpected prompt");
          }
          return reply;
        },
        close: () => ({ durationMs: 1, costUsd: 0.01 }),
      }),
    });

  it("searches again with other words and returns a cited answer", async () => {
    await add("1", "browser", "如何提高睡眠质量");
    const result = await ask([search("失眠"), search("睡眠"), answer()]);
    expect(prompts[1]).toContain("没有找到新的资料");
    expect(prompts[2]).toContain("[1] browser 2026-03-01T00:00Z\n如何提高睡眠质量");
    expect(result.answer.confidence).toBe("high");
    expect(result.rounds).toBe(2);
    expect(result.sent).toHaveLength(1);
  });

  it("sends QQ and other domains only when they are in scope", async () => {
    await add("1", "browser", "睡眠质量网页");
    await add("2", "qq", "小王: 睡眠不足好困");
    await add("3", "health", "睡眠监测报告");

    await ask([search("睡眠"), answer()]);
    expect(prompts.join()).toContain("睡眠质量网页");
    expect(prompts.join()).not.toContain("好困");
    expect(prompts.join()).not.toContain("监测报告");

    prompts = [];
    await ask([search("睡眠"), answer()], { includeQq: true });
    expect(prompts.join()).toContain("好困");
    expect(prompts.join()).not.toContain("监测报告");
  });

  it("turns a conclusion without real citations into 'unknown'", async () => {
    await add("1", "browser", "睡眠质量");
    const result = await ask([
      search("睡眠"),
      answer({ verdict: "编造的结论", support: [{ ref: 9, point: "不存在" }] }),
    ]);
    expect(result.answer.confidence).toBe("unknown");
    expect(result.answer.verdict).not.toContain("编造的结论");
    expect(result.answer.support).toEqual([]);
  });

  it("stops after four searches even if the model wants more", async () => {
    const result = await ask(Array.from({ length: 5 }, (_, i) => search(`睡眠${i}`)));
    expect(result.rounds).toBe(4);
    expect(result.answer.confidence).toBe("unknown");
    expect(prompts.at(-1)).toContain("搜索次数已用完");
  });

  it("never sends the same item twice and caps the total size", async () => {
    for (let i = 0; i < 40; i += 1) {
      await add(String(i), "browser", `睡眠记录${i} ${"很长的内容。".repeat(400)}`);
    }
    const queries = Array.from({ length: 5 }, (_, i) => `睡眠记录${i}`);
    const result = await ask([
      search(...queries),
      search("睡眠"),
      search("内容"),
      search("记录"),
      answer(),
    ]);
    expect(new Set(result.sent.map((s) => s.itemId)).size).toBe(result.sent.length);
    expect(result.sentBytes).toBeLessThanOrEqual(32_000);
  });

  it("asks once more after malformed output, then fails without quoting it", async () => {
    await add("1", "browser", "睡眠质量");
    await ask(["不是 JSON", search("睡眠"), answer()]);
    await expect(ask(["私密内容", "还是私密内容"])).rejects.toThrow(/^云端模型没有按要求的格式回答/);
  });

  it("logs what left the machine, including after a failure, but not the question", async () => {
    await add("1", "browser", "睡眠质量");
    await expect(ask([search("睡眠")])).rejects.toThrow("unexpected prompt");
    const [entry] = memory.activity.listRecent(1);
    expect(entry?.trigger).toBe("vault:ask");
    expect(entry?.rationale).toContain("items=1");
    expect(entry?.rationale).toContain("status=error");
    expect(entry?.artifactsJson).toContain("vitem_");
    expect(JSON.stringify(entry)).not.toContain("睡得好吗");
    expect(memory.telemetry.getTodaySpendUsd()).toBeCloseTo(0.01);
  });

  it("redacts text before the model sees it", async () => {
    await add("1", "browser", "睡眠网页 https://a.com/p?token=abc123secret 密码是hunter2222");
    const result = await ask([search("睡眠"), answer()]);
    expect(prompts.join()).toContain("https://a.com/p");
    expect(prompts.join()).not.toContain("abc123secret");
    expect(prompts.join()).not.toContain("hunter2222");
    expect(result.hiddenCount).toBeGreaterThan(0);
  });
});

describe("redactForCloud", () => {
  it.each([
    ["https://user:pw@x.com/reset/a1B2c3D4e5F6g7H8i9J0k1?code=99#t=1", "https://x.com/reset/[已隐藏]"],
    ["key sk-abcdefghijk12345", "key [已隐藏]"],
    ["验证码 482913，请勿泄露", "验证码 [已隐藏]，请勿泄露"],
    ["482913 是你的验证码", "[已隐藏] 是你的验证码"],
    ["password: hunter2", "password: [已隐藏]"],
    ["身份证 11010519491231002X", "身份证 [已隐藏]"],
    ["卡号 6222 0212 3456 7890 123", "卡号 [已隐藏]"],
    ["打 13812345678 找我", "打 [已隐藏] 找我"],
    ["发到 a.b@example.com 吧", "发到 [已隐藏] 吧"],
  ])("hides %s", (input, expected) => {
    expect(redactForCloud(input).text).toBe(expected);
  });

  it("leaves ordinary text alone", () => {
    const text =
      "服务器报 502，2026-03-01 14:30 重启；密码管理器推荐；token 的用法；https://a.com/how-to-fix-nginx-502-error-2026";
    expect(redactForCloud(text)).toEqual({ text, hidden: 0 });
  });
});
