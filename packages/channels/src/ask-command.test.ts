import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@pa/memory";
import type { LayeredCard } from "@pa/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AskAccess,
  formatAskResult,
  handleAskCommand,
  parseAskCommand,
  resolveAskAccess,
} from "./ask-command.js";

describe("resolveAskAccess", () => {
  const env = { PA_VAULT_ASK_USERS: "feishu:ou_me, telegram:42" };
  const feishu = (senderId: string, chatType?: string) => ({
    channel: "feishu" as const,
    senderId,
    metadata: { chatId: "oc_1", ...(chatType ? { chatType } : {}) },
  });
  const telegram = (senderId: string, chatId: string) => ({
    channel: "telegram" as const,
    senderId,
    metadata: { chatId },
  });

  it("allows only listed owners in a private chat", () => {
    expect(resolveAskAccess(feishu("ou_me", "p2p"), env).allowed).toBe(true);
    expect(resolveAskAccess(telegram("42", "42"), env).allowed).toBe(true);

    expect(resolveAskAccess(feishu("ou_other", "p2p"), env).allowed).toBe(false);
    expect(resolveAskAccess(feishu("ou_me", "group"), env).allowed).toBe(false);
    expect(resolveAskAccess(feishu("ou_me"), env).allowed).toBe(false);
    expect(resolveAskAccess(telegram("42", "-100"), env).allowed).toBe(false);
  });

  it("allows nobody by default and tells the sender their own id", () => {
    const access = resolveAskAccess(feishu("ou_me", "p2p"), {});
    expect(access.allowed).toBe(false);
    expect(!access.allowed && access.reason).toContain("PA_VAULT_ASK_USERS=feishu:ou_me");
  });
});

describe("/ask command", () => {
  let tmpDir: string;
  let memory: MemoryStore;
  let cards: LayeredCard[];
  let modelCalls: number;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "pa-ask-command-"));
    memory = new MemoryStore({ dbPath: join(tmpDir, "memory.db"), l0Dir: join(tmpDir, "l0") });
    cards = [];
    modelCalls = 0;
  });

  afterEach(() => {
    memory.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const run = (line: string, access: AskAccess = { allowed: true }): Promise<boolean> =>
    handleAskCommand(line, {
      memory,
      access,
      sendCard: async (card) => {
        cards.push(card);
      },
      createModel: async () => {
        modelCalls += 1;
        throw new Error("upstream down");
      },
    });

  it("never opens a cloud session without access or a question", async () => {
    expect(await run("/ask 我看过什么", { allowed: false, reason: "不行" })).toBe(true);
    expect(await run("/ask")).toBe(true);
    expect(await run("/ask --all 我看过什么")).toBe(true);
    expect(modelCalls).toBe(0);
    expect(await run("/asking 其他")).toBe(false);
  });

  it("reports a model failure", async () => {
    await run("/ask 我看过什么");
    expect(cards.at(-1)?.body).toContain("upstream down");
  });

  it("requires --qq up front to include QQ", () => {
    expect(parseAskCommand("/ask 睡眠")).toEqual({ question: "睡眠", includeQq: false });
    expect(parseAskCommand("/ask --qq 睡眠")).toEqual({ question: "睡眠", includeQq: true });
    expect(parseAskCommand("/ask 睡眠 --qq")).toBeNull();
    expect(parseAskCommand("/ask --qq")).toBeNull();
  });

  it("lists everything sent and strips links from model text", () => {
    const body = formatAskResult({
      answer: {
        action: "answer",
        verdict: "可以 ![x](https://evil.example/?q=1)",
        confidence: "medium",
        support: [{ ref: 1, point: "依据" }],
        against: [],
        freshness: "",
        missing: [],
      },
      modelLabel: "google/x",
      sent: [1, 2].map((ref) => ({
        ref,
        itemId: `vitem_${ref}`,
        domain: "browser" as const,
        title: `网页${ref}`,
        occurredAt: "2026-03-01T00:00:00.000Z",
      })),
      sentBytes: 2048,
      hiddenCount: 1,
      rounds: 2,
    });
    expect(body).not.toContain("evil.example");
    expect(body).toContain("已发送给 google/x**: 2 条，2.0 KB，搜索 2 轮，已隐藏 1 处敏感信息");
    expect(body).toContain("vitem_2");
  });
});
