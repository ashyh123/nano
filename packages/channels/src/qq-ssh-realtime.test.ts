import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@pa/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildQqSshArgs,
  matchQqAlertRules,
  parseQqAlertConfig,
  type QqInsertedItem,
  type QqSshRow,
  syncQqViaSsh,
} from "./qq-ssh-collector.js";

function makeRow(seq: number, overrides?: Partial<QqSshRow>): QqSshRow {
  return {
    seq,
    group_id: 123456,
    id: `msg-${seq}`,
    at: `2026-12-26T10:00:${String(seq % 60).padStart(2, "0")}.000Z`,
    role: "user",
    user_id: 10001,
    nick: "Alice",
    text: `消息 ${seq}`,
    ...overrides,
  };
}

function makeItem(seq: number, overrides?: Partial<QqInsertedItem>): QqInsertedItem {
  return {
    seq,
    groupId: "123456",
    externalId: `msg-${seq}`,
    author: "Alice",
    userId: "10001",
    role: "user",
    text: `消息 ${seq}`,
    occurredAt: "2026-12-26T10:00:00.000Z",
    ...overrides,
  };
}

describe("buildQqSshArgs", () => {
  it("prepends ControlMaster multiplexing args by default", () => {
    const args = buildQqSshArgs("qqbot-vps");
    expect(args).toEqual([
      "-o",
      "ControlMaster=auto",
      "-o",
      "ControlPersist=600",
      "-o",
      "ControlPath=/tmp/nano-ssh-%C",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=15",
      "-o",
      "UseKeychain=yes",
      "-T",
      "qqbot-vps",
    ]);
  });

  it("omits multiplexing args when PA_QQ_SSH_MULTIPLEX=0", () => {
    const args = buildQqSshArgs("qqbot-vps", { PA_QQ_SSH_MULTIPLEX: "0" });
    expect(args).toEqual([
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=15",
      "-o",
      "UseKeychain=yes",
      "-T",
      "qqbot-vps",
    ]);
  });
});

describe("syncQqViaSsh insertedItems", () => {
  let tmpDir: string;
  let store: MemoryStore;

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    tmpDir = mkdtempSync(join(tmpdir(), "pa-qq-realtime-"));
    store = new MemoryStore({
      dbPath: join(tmpDir, "memory.db"),
      l0Dir: join(tmpDir, "l0"),
    });
  });

  afterEach(() => {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("does not emit insertedItems on initial backfill and emits last 50 cleaned items on incremental sync", async () => {
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const customEnv: NodeJS.ProcessEnv = { PA_QQ_SSH_MULTIPLEX: "0" };

    const initial = await syncQqViaSsh(store.vault, {
      sshHost: "qqbot-vps",
      env: customEnv,
      fetchRows: async (params) => {
        seenEnv = params.env;
        return [makeRow(1, { text: "[CQ:at,qq=42,name=Bob] 初始历史消息" })];
      },
    });
    expect(seenEnv).toBe(customEnv);
    expect(initial.fromSeq).toBe(0);
    expect(initial.toSeq).toBe(1);
    expect(initial.inserted).toBe(1);
    expect(initial.insertedItems).toBeUndefined();

    const batch = Array.from({ length: 55 }, (_, i) =>
      makeRow(i + 2, {
        text: `[CQ:at,qq=42,name=Bob] 增量告警 ${i + 2} [CQ:image,file=x.png]`,
      }),
    );
    const incremental = await syncQqViaSsh(store.vault, {
      sshHost: "qqbot-vps",
      env: customEnv,
      fetchRows: async () => batch,
    });
    expect(incremental.fromSeq).toBe(1);
    expect(incremental.toSeq).toBe(56);
    expect(incremental.inserted).toBe(55);
    expect(incremental.insertedItems).toHaveLength(50);
    expect(incremental.insertedItems?.[0]).toMatchObject({
      seq: 7,
      groupId: "123456",
      externalId: "msg-7",
      author: "Alice",
      userId: "10001",
      role: "user",
      text: "@Bob 增量告警 7 [图片]",
    });
    expect(incremental.insertedItems?.[49]).toMatchObject({
      seq: 56,
      externalId: "msg-56",
      text: "@Bob 增量告警 56 [图片]",
    });
  });
});

describe("parseQqAlertConfig and matchQqAlertRules", () => {
  it("defaults to disabled and parses keywords, groups, and clamped cooldownSec", () => {
    const def = parseQqAlertConfig({});
    expect(def).toEqual({
      enabled: false,
      keywords: [],
      notifyGroups: undefined,
      cooldownSec: 60,
    });

    const parsed = parseQqAlertConfig({
      PA_QQ_NOTIFY_ENABLED: "1",
      PA_QQ_NOTIFY_KEYWORDS: " 告警，Error , , 部署 ",
      PA_QQ_NOTIFY_GROUPS: " 111 , 222， ",
      PA_QQ_NOTIFY_COOLDOWN_SEC: "9999",
    });
    expect(parsed.enabled).toBe(true);
    expect(parsed.keywords).toEqual(["告警", "error", "部署"]);
    expect(parsed.notifyGroups).toEqual(new Set(["111", "222"]));
    expect(parsed.cooldownSec).toBe(3600);

    expect(parseQqAlertConfig({ PA_QQ_NOTIFY_COOLDOWN_SEC: "0" }).cooldownSec).toBe(0);
    expect(parseQqAlertConfig({ PA_QQ_NOTIFY_COOLDOWN_SEC: "-5" }).cooldownSec).toBe(0);
    expect(parseQqAlertConfig({ PA_QQ_NOTIFY_COOLDOWN_SEC: "abc" }).cooldownSec).toBe(60);
  });

  it("returns no matches when disabled or when rules are empty", () => {
    const items = [makeItem(1, { text: "线上告警" })];
    expect(matchQqAlertRules(items, parseQqAlertConfig({}))).toEqual([]);
    expect(matchQqAlertRules(items, parseQqAlertConfig({ PA_QQ_NOTIFY_ENABLED: "1" }))).toEqual([]);
  });

  it("matches keywords case-insensitively including Chinese, filters groups, and excludes bots", () => {
    const config = parseQqAlertConfig({
      PA_QQ_NOTIFY_ENABLED: "1",
      PA_QQ_NOTIFY_KEYWORDS: "告警，error",
      PA_QQ_NOTIFY_GROUPS: "100,200",
      PA_QQ_NOTIFY_COOLDOWN_SEC: "0",
    });
    const matches = matchQqAlertRules(
      [
        makeItem(1, { groupId: "100", role: "bot", text: "机器人告警" }),
        makeItem(2, { groupId: "999", text: "未订阅群 ERROR" }),
        makeItem(3, { groupId: "100", text: "普通聊天" }),
        makeItem(4, { groupId: "100", text: "服务出现 ERROR" }),
        makeItem(5, { groupId: "200", text: "磁盘空间告警" }),
      ],
      config,
    );
    expect(matches.map((m) => [m.item.seq, m.reason])).toEqual([
      [4, "keyword:error"],
      [5, "keyword:告警"],
    ]);
  });

  it("watches allowlisted groups when no keywords are set and excludes bots", () => {
    const config = parseQqAlertConfig({
      PA_QQ_NOTIFY_ENABLED: "1",
      PA_QQ_NOTIFY_GROUPS: "100",
      PA_QQ_NOTIFY_COOLDOWN_SEC: "0",
    });
    const matches = matchQqAlertRules(
      [
        makeItem(1, { groupId: "100", role: "bot", text: "bot reply" }),
        makeItem(2, { groupId: "200", text: "other group" }),
        makeItem(3, { groupId: "100", text: "hello team" }),
      ],
      config,
    );
    expect(matches.map((m) => [m.item.seq, m.reason])).toEqual([[3, "group_watch:100"]]);
  });

  it("suppresses repeated alerts per group within cooldown window", () => {
    const config = parseQqAlertConfig({
      PA_QQ_NOTIFY_ENABLED: "1",
      PA_QQ_NOTIFY_KEYWORDS: "告警",
      PA_QQ_NOTIFY_COOLDOWN_SEC: "60",
    });
    const cooldowns = new Map<string, number>();

    const first = matchQqAlertRules(
      [
        makeItem(1, { groupId: "100", text: "告警 1" }),
        makeItem(2, { groupId: "100", text: "告警 2" }),
        makeItem(3, { groupId: "200", text: "告警 3" }),
      ],
      config,
      cooldowns,
      10_000,
    );
    expect(first.map((m) => m.item.seq)).toEqual([1, 3]);

    const withinCooldown = matchQqAlertRules(
      [makeItem(4, { groupId: "100", text: "告警 4" })],
      config,
      cooldowns,
      69_999,
    );
    expect(withinCooldown).toEqual([]);

    const afterCooldown = matchQqAlertRules(
      [makeItem(5, { groupId: "100", text: "告警 5" })],
      config,
      cooldowns,
      70_000,
    );
    expect(afterCooldown.map((m) => m.item.seq)).toEqual([5]);
  });
});
