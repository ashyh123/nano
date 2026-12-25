import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "@pa/memory";
import type { ThinRouter } from "@pa/router";
import { TaskSupervisor } from "@pa/supervisor";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDoctorCard } from "./cli.js";
import { CronScheduler } from "./cron-scheduler.js";
import { ReminderService } from "./reminder-service.js";
import {
  DEFAULT_EPHEMERAL_IDLE_TTL_MS,
  DEFAULT_POOL_IDLE_TTL_MS,
  DEFAULT_POOL_MAX_SESSIONS,
  DEFAULT_SESSION_KEY,
  isEphemeralSessionKey,
  type RouterCreateMeta,
  RouterSessionPool,
  resolveThreadSessionKey,
  sanitizeSessionKeyForPath,
} from "./router-pool.js";

function makeFakeRouter(id: string) {
  return {
    id,
    newSession: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  } as unknown as ThinRouter & {
    id: string;
    newSession: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("resolveThreadSessionKey", () => {
  it("returns default for non-feishu channels or missing feishuReceiveId", () => {
    expect(resolveThreadSessionKey({ channel: "telegram", feishuReceiveId: "oc_123" })).toBe(
      DEFAULT_SESSION_KEY,
    );
    expect(resolveThreadSessionKey({ channel: "cli" })).toBe(DEFAULT_SESSION_KEY);
    expect(resolveThreadSessionKey({ channel: "feishu" })).toBe(DEFAULT_SESSION_KEY);
    expect(resolveThreadSessionKey({ channel: "feishu", feishuReceiveId: "   " })).toBe(
      DEFAULT_SESSION_KEY,
    );
  });

  it("returns main session key when neither threadId nor rootId is set", () => {
    expect(resolveThreadSessionKey({ channel: "feishu", feishuReceiveId: "oc_123" })).toBe(
      "feishu:oc_123:main",
    );
    expect(
      resolveThreadSessionKey({
        channel: "feishu",
        feishuReceiveId: "oc_123",
        threadId: "  ",
        rootId: "",
      }),
    ).toBe("feishu:oc_123:main");
  });

  it("uses rootId when threadId is absent", () => {
    expect(
      resolveThreadSessionKey({
        channel: "feishu",
        feishuReceiveId: "oc_123",
        rootId: " om_root_1 ",
      }),
    ).toBe("feishu:oc_123:thread:om_root_1");
  });

  it("uses threadId and gives it precedence over rootId", () => {
    expect(
      resolveThreadSessionKey({
        channel: "feishu",
        feishuReceiveId: "oc_123",
        threadId: " omt_9 ",
        rootId: "om_root_1",
      }),
    ).toBe("feishu:oc_123:thread:omt_9");
  });
});

describe("sanitizeSessionKeyForPath", () => {
  it("is deterministic and replaces unsafe characters with underscores plus a hash suffix", () => {
    const key = "feishu:oc_123:thread:omt_abc";
    const first = sanitizeSessionKeyForPath(key);
    const second = sanitizeSessionKeyForPath(key);
    expect(first).toBe(second);
    expect(first).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(first).toMatch(/^feishu_oc_123_thread_omt_abc_[a-f0-9]{12}$/);
  });

  it("avoids collisions between sanitized keys, literal underscores, and truncated prefixes", () => {
    const colonKey = "feishu:oc_1:thread:a";
    const slashKey = "feishu:oc_1/thread:a";
    const literalKey = "feishu_oc_1_thread_a";
    expect(sanitizeSessionKeyForPath(colonKey)).not.toBe(sanitizeSessionKeyForPath(slashKey));
    expect(sanitizeSessionKeyForPath(colonKey)).not.toBe(sanitizeSessionKeyForPath(literalKey));

    const longPrefix = "a".repeat(90);
    const longA = `${longPrefix}_1`;
    const longB = `${longPrefix}_2`;
    expect(sanitizeSessionKeyForPath(longA)).not.toBe(sanitizeSessionKeyForPath(longB));
    expect(sanitizeSessionKeyForPath(longA).length).toBeLessThanOrEqual(93);

    expect(sanitizeSessionKeyForPath("")).toMatch(/^session_[a-f0-9]{12}$/);
  });
});

describe("RouterSessionPool", () => {
  it("exposes expected defaults", () => {
    expect(DEFAULT_SESSION_KEY).toBe("default");
    expect(DEFAULT_POOL_MAX_SESSIONS).toBe(16);
    expect(DEFAULT_POOL_IDLE_TTL_MS).toBe(2 * 60 * 60 * 1000);
  });

  it("assigns distinct routers and thread sessionDirs and reuses existing sessions", () => {
    const created: Array<{ key: string; sessionDir?: string }> = [];
    const baseSessionDir = "/tmp/pa-router-sessions";
    const pool = new RouterSessionPool({
      baseSessionDir,
      createRouter: (key, sessionDir) => {
        created.push({ key, sessionDir });
        return makeFakeRouter(key);
      },
    });

    const def = pool.getDefault();
    const keyA = resolveThreadSessionKey({
      channel: "feishu",
      feishuReceiveId: "oc_1",
      threadId: "omt_a",
    });
    const keyB = resolveThreadSessionKey({
      channel: "feishu",
      feishuReceiveId: "oc_1",
      threadId: "omt_b",
    });

    const a1 = pool.getOrCreate(keyA);
    const a2 = pool.getOrCreate(keyA);
    const b1 = pool.getOrCreate(keyB);

    expect(a1.created).toBe(true);
    expect(a2.created).toBe(false);
    expect(a1.router).toBe(a2.router);
    expect(a1.router).not.toBe(b1.router);
    expect(a1.router).not.toBe(def);
    expect(pool.get(keyA)).toBe(a1.router);
    expect(pool.get("missing")).toBeUndefined();
    expect(pool.size()).toBe(3);

    expect(created[0]).toEqual({ key: DEFAULT_SESSION_KEY, sessionDir: baseSessionDir });
    expect(created[1]).toEqual({
      key: keyA,
      sessionDir: path.join(baseSessionDir, "threads", sanitizeSessionKeyForPath(keyA)),
    });
    expect(created[2]).toEqual({
      key: keyB,
      sessionDir: path.join(baseSessionDir, "threads", sanitizeSessionKeyForPath(keyB)),
    });
    expect(created[1]?.sessionDir).not.toBe(created[2]?.sessionDir);
  });

  it("serializes work per sessionKey while allowing distinct threads to run concurrently", async () => {
    const pool = new RouterSessionPool({
      createRouter: (key) => makeFakeRouter(key),
    });

    const gateA = createDeferred<void>();
    const gateB = createDeferred<void>();
    const a1Started = createDeferred<void>();
    const b1Started = createDeferred<void>();
    const events: string[] = [];

    const pA1 = pool.runOnSessionQueue("thread-a", async () => {
      events.push("a1:start");
      a1Started.resolve();
      await gateA.promise;
      events.push("a1:end");
      return "a1";
    });

    const pA2 = pool.runOnSessionQueue("thread-a", async () => {
      events.push("a2:start");
      events.push("a2:end");
      return "a2";
    });

    await a1Started.promise;

    const pB1 = pool.runOnSessionQueue("thread-b", async () => {
      events.push("b1:start");
      b1Started.resolve();
      await gateB.promise;
      events.push("b1:end");
      return "b1";
    });

    // Proof of concurrency: thread-b starts while thread-a is still blocked on gateA.
    await b1Started.promise;
    expect(events).toEqual(["a1:start", "b1:start"]);

    // Proof of serialization: a2 has NOT started while a1 is still in flight.
    const inFlightSnapshot = pool.listSessions();
    expect(inFlightSnapshot.find((s) => s.sessionKey === "thread-a")?.inFlight).toBe(2);
    expect(inFlightSnapshot.find((s) => s.sessionKey === "thread-b")?.inFlight).toBe(1);

    gateB.resolve();
    await pB1;
    expect(events).toEqual(["a1:start", "b1:start", "b1:end"]);

    gateA.resolve();
    const results = await Promise.all([pA1, pA2]);
    expect(results).toEqual(["a1", "a2"]);
    expect(events).toEqual(["a1:start", "b1:start", "b1:end", "a1:end", "a2:start", "a2:end"]);
    expect(pool.listSessions().every((s) => s.inFlight === 0)).toBe(true);
  });

  it("resets only the targeted session", async () => {
    const routers = new Map<string, ReturnType<typeof makeFakeRouter>>();
    const pool = new RouterSessionPool({
      createRouter: (key) => {
        const router = makeFakeRouter(key);
        routers.set(key, router);
        return router;
      },
    });

    pool.getDefault();
    pool.getOrCreate("feishu:oc_1:thread:1");
    pool.getOrCreate("feishu:oc_1:thread:2");

    await pool.resetSession("feishu:oc_1:thread:1");

    expect(routers.get("feishu:oc_1:thread:1")?.newSession).toHaveBeenCalledTimes(1);
    expect(routers.get("feishu:oc_1:thread:2")?.newSession).not.toHaveBeenCalled();
    expect(routers.get(DEFAULT_SESSION_KEY)?.newSession).not.toHaveBeenCalled();
  });

  it("recovers from errors inside runOnSessionQueue and decrements inFlight", async () => {
    const pool = new RouterSessionPool({
      createRouter: (key) => makeFakeRouter(key),
    });

    await expect(
      pool.runOnSessionQueue("thread-err", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const value = await pool.runOnSessionQueue("thread-err", async () => "ok");
    expect(value).toBe("ok");
    expect(pool.listSessions().find((s) => s.sessionKey === "thread-err")?.inFlight).toBe(0);
  });

  it("evicts LRU non-default idle sessions when maxSessions is exceeded and respects idle TTL", async () => {
    let nowMs = 1_000;
    const evicted: string[] = [];
    const pool = new RouterSessionPool({
      maxSessions: 3,
      idleTtlMs: 500,
      now: () => nowMs,
      createRouter: (key) => makeFakeRouter(key),
      onEvict: (key) => {
        evicted.push(key);
      },
    });

    pool.getDefault(); // t=1000 (never evicted)
    nowMs = 1_010;
    pool.getOrCreate("t1"); // t=1010 (oldest non-default)
    nowMs = 1_020;
    pool.getOrCreate("t2"); // t=1020

    // Touch t1 so t2 becomes LRU among non-default entries.
    nowMs = 1_030;
    pool.getOrCreate("t1");

    nowMs = 1_040;
    pool.getOrCreate("t3");
    expect(evicted).toEqual(["t2"]);
    expect(pool.get("t2")).toBeUndefined();
    expect(pool.get(DEFAULT_SESSION_KEY)).toBeDefined();
    expect(pool.get("t1")).toBeDefined();
    expect(pool.get("t3")).toBeDefined();

    // Mark t1 in-flight so LRU eviction must skip it and evict t3 instead.
    const gate = createDeferred<void>();
    const t1Started = createDeferred<void>();
    nowMs = 1_050;
    const inFlightWork = pool.runOnSessionQueue("t1", async () => {
      t1Started.resolve();
      await gate.promise;
    });
    await t1Started.promise;

    nowMs = 1_060;
    pool.getOrCreate("t4");
    expect(evicted).toEqual(["t2", "t3"]);
    expect(pool.get("t1")).toBeDefined();
    expect(pool.get("t4")).toBeDefined();

    // Advance past idle TTL while t1 is still in-flight:
    // t4 expires and is pruned, while default and in-flight t1 stay alive.
    nowMs = 2_000;
    pool.getOrCreate("t5");
    expect(evicted).toEqual(["t2", "t3", "t4"]);
    expect(pool.get(DEFAULT_SESSION_KEY)).toBeDefined();
    expect(pool.get("t1")).toBeDefined();
    expect(pool.get("t5")).toBeDefined();

    gate.resolve();
    await inFlightWork;

    pool.closeAll();
    expect(pool.size()).toBe(0);
  });

  it("protects sessions where canEvict returns false from LRU and idle TTL eviction and exposes listRouters()", () => {
    let nowMs = 1_000;
    const evicted: string[] = [];
    const protectedKeys = new Set<string>(["t1"]);
    const pool = new RouterSessionPool({
      maxSessions: 3,
      idleTtlMs: 500,
      now: () => nowMs,
      createRouter: (key) => makeFakeRouter(key),
      canEvict: (key) => !protectedKeys.has(key),
      onEvict: (key) => {
        evicted.push(key);
      },
    });

    const def = pool.getDefault();
    nowMs = 1_010;
    const r1 = pool.getOrCreate("t1").router;
    nowMs = 1_020;
    const r2 = pool.getOrCreate("t2").router;
    expect(pool.listRouters()).toEqual([def, r1, r2]);

    // LRU must skip protected t1 even though it is older than t2.
    nowMs = 1_030;
    const r3 = pool.getOrCreate("t3").router;
    expect(evicted).toEqual(["t2"]);
    expect(pool.get("t1")).toBe(r1);
    expect(pool.get("t2")).toBeUndefined();
    expect(pool.get("t3")).toBe(r3);
    expect(pool.listRouters()).toEqual([def, r1, r3]);

    // Idle TTL must also skip protected t1 while pruning unprotected t3.
    nowMs = 2_000;
    const r4 = pool.getOrCreate("t4").router;
    expect(evicted).toEqual(["t2", "t3"]);
    expect(pool.get("t1")).toBe(r1);
    expect(pool.get("t3")).toBeUndefined();
    expect(pool.listRouters()).toEqual([def, r1, r4]);

    // Once unprotected, idle TTL evicts t1 normally.
    protectedKeys.delete("t1");
    nowMs = 3_000;
    const r5 = pool.getOrCreate("t5").router;
    expect(evicted).toEqual(["t2", "t3", "t1", "t4"]);
    expect(pool.listRouters()).toEqual([def, r5]);

    pool.closeAll();
    expect(pool.listRouters()).toEqual([]);
  });

  it("identifies ephemeral system:* session keys and passes persistSession: false with no sessionDir", () => {
    expect(DEFAULT_EPHEMERAL_IDLE_TTL_MS).toBe(2 * 60 * 1000);
    expect(isEphemeralSessionKey("system:heartbeat")).toBe(true);
    expect(isEphemeralSessionKey("system:cron:job-1")).toBe(true);
    expect(isEphemeralSessionKey("default")).toBe(false);
    expect(isEphemeralSessionKey("feishu:oc_1:main")).toBe(false);
    expect(isEphemeralSessionKey("system")).toBe(false);

    const calls: Array<{ key: string; sessionDir?: string; meta?: RouterCreateMeta }> = [];
    const pool = new RouterSessionPool({
      baseSessionDir: "/tmp/pa-router-sessions",
      createRouter: (key, sessionDir, meta) => {
        calls.push({ key, sessionDir, meta });
        return makeFakeRouter(key);
      },
    });

    pool.getDefault();
    pool.getOrCreate("feishu:oc_1:thread:t1");
    pool.getOrCreate("system:heartbeat");
    pool.getOrCreate("system:cron:daily");

    expect(calls[0]).toEqual({
      key: DEFAULT_SESSION_KEY,
      sessionDir: "/tmp/pa-router-sessions",
      meta: { ephemeral: false, persistSession: true },
    });
    expect(calls[1]).toEqual({
      key: "feishu:oc_1:thread:t1",
      sessionDir: path.join(
        "/tmp/pa-router-sessions",
        "threads",
        sanitizeSessionKeyForPath("feishu:oc_1:thread:t1"),
      ),
      meta: { ephemeral: false, persistSession: true },
    });
    expect(calls[2]).toEqual({
      key: "system:heartbeat",
      sessionDir: undefined,
      meta: { ephemeral: true, persistSession: false },
    });
    expect(calls[3]).toEqual({
      key: "system:cron:daily",
      sessionDir: undefined,
      meta: { ephemeral: true, persistSession: false },
    });
  });

  it("runs system:* ephemeral sessions concurrently without blocking DEFAULT_SESSION_KEY", async () => {
    const pool = new RouterSessionPool({
      createRouter: (key) => makeFakeRouter(key),
    });

    const defaultGate = createDeferred<void>();
    const defaultStarted = createDeferred<void>();
    const events: string[] = [];

    const defaultWork = pool.runOnSessionQueue(DEFAULT_SESSION_KEY, async () => {
      events.push("default:start");
      defaultStarted.resolve();
      await defaultGate.promise;
      events.push("default:end");
      return "default";
    });

    await defaultStarted.promise;

    const [hb, cron] = await Promise.all([
      pool.runOnSessionQueue("system:heartbeat", async () => {
        events.push("hb");
        return "HEARTBEAT_OK";
      }),
      pool.runOnSessionQueue("system:cron:c1", async () => {
        events.push("cron");
        return "CRON_DONE";
      }),
    ]);

    expect(hb).toBe("HEARTBEAT_OK");
    expect(cron).toBe("CRON_DONE");
    expect(events[0]).toBe("default:start");
    expect(events).toContain("hb");
    expect(events).toContain("cron");
    expect(events).not.toContain("default:end");

    defaultGate.resolve();
    await defaultWork;
    expect(events[events.length - 1]).toBe("default:end");
  });

  it("evicts ephemeral system:* sessions with shorter ephemeralIdleTtlMs and prefers them on LRU pressure", () => {
    let nowMs = 0;
    const evicted: string[] = [];
    const pool = new RouterSessionPool({
      maxSessions: 3,
      idleTtlMs: 60 * 60_000,
      ephemeralIdleTtlMs: 2 * 60_000,
      now: () => nowMs,
      createRouter: (key) => makeFakeRouter(key),
      onEvict: (key) => {
        evicted.push(key);
      },
    });

    pool.getDefault(); // t=0
    nowMs = 1_000;
    pool.getOrCreate("feishu:oc_1:main"); // t=1s (user session)
    nowMs = 2_000;
    pool.getOrCreate("system:heartbeat"); // t=2s (ephemeral, newer than user)

    // LRU pressure: even though user session is older, idle ephemeral session is evicted first.
    nowMs = 3_000;
    pool.getOrCreate("system:cron:c1");
    expect(evicted).toEqual(["system:heartbeat"]);
    expect(pool.get("feishu:oc_1:main")).toBeDefined();
    expect(pool.get("system:cron:c1")).toBeDefined();

    // Past ephemeralIdleTtlMs (2m) but well before idleTtlMs (60m): cron evicted, user survives.
    nowMs = 3_000 + 2 * 60_000 + 1;
    pool.getOrCreate("feishu:oc_2:main");
    expect(evicted).toEqual(["system:heartbeat", "system:cron:c1"]);
    expect(pool.get("feishu:oc_1:main")).toBeDefined();
    expect(pool.get("feishu:oc_2:main")).toBeDefined();
    expect(pool.get("system:cron:c1")).toBeUndefined();
  });
});

describe("buildDoctorCard activeRouterSessions", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders Router session pool count when activeRouterSessions is provided", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-doctor-pool-"));
    tempDirs.push(tmpDir);
    const memory = new MemoryStore({
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir: path.join(tmpDir, "l0"),
    });
    const supervisor = new TaskSupervisor({
      socketPath: path.join(tmpDir, "sup.sock"),
      ledger: memory.l3,
      storePath: path.join(tmpDir, "supervisor.db"),
      artifactDir: path.join(tmpDir, "artifacts"),
    });
    const cronScheduler = new CronScheduler({
      dbPath: path.join(tmpDir, "cron.db"),
      onTrigger: async () => {},
    });
    const reminderService = new ReminderService({ cronScheduler });

    try {
      const withPool = await buildDoctorCard({
        memory,
        supervisor,
        reminderService,
        cronScheduler,
        activeRouterSessions: 3,
      });
      expect(withPool.body).toContain("- Router 会话池: 3 个活跃会话");

      const withoutPool = await buildDoctorCard({
        memory,
        supervisor,
        reminderService,
        cronScheduler,
      });
      expect(withoutPool.body).not.toContain("Router 会话池:");
    } finally {
      reminderService.close();
      cronScheduler.close();
      memory.close();
    }
  });
});
