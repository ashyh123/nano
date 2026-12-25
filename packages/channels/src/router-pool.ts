import { createHash } from "node:crypto";
import path from "node:path";
import type { ThinRouter } from "@pa/router";

export const DEFAULT_SESSION_KEY = "default";
export const DEFAULT_POOL_MAX_SESSIONS = 16;
export const DEFAULT_POOL_IDLE_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_EPHEMERAL_IDLE_TTL_MS = 2 * 60 * 1000;

export function isEphemeralSessionKey(sessionKey: string): boolean {
  return sessionKey.startsWith("system:");
}

const MAX_SESSION_DIR_BASE_LENGTH = 80;

/**
 * Produces a deterministic, filesystem-safe directory name for a session key.
 * Appends a short SHA-256 suffix whenever the key is sanitized or truncated to prevent collisions.
 */
export function sanitizeSessionKeyForPath(sessionKey: string): string {
  if (sessionKey.length === 0) {
    const hash = createHash("sha256").update(sessionKey).digest("hex").slice(0, 12);
    return `session_${hash}`;
  }
  const sanitized = sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (sanitized !== sessionKey || sanitized.length > MAX_SESSION_DIR_BASE_LENGTH) {
    const hash = createHash("sha256").update(sessionKey).digest("hex").slice(0, 12);
    const prefix = sanitized.slice(0, MAX_SESSION_DIR_BASE_LENGTH).replace(/_+$/, "") || "session";
    return `${prefix}_${hash}`;
  }
  return sanitized;
}

export function resolveThreadSessionKey(params: {
  channel: string;
  feishuReceiveId?: string;
  threadId?: string;
  rootId?: string;
}): string {
  if (params.channel !== "feishu" || !params.feishuReceiveId) {
    return DEFAULT_SESSION_KEY;
  }
  const receiveId = params.feishuReceiveId.trim();
  if (!receiveId) {
    return DEFAULT_SESSION_KEY;
  }
  const trimmedThreadId = params.threadId?.trim() ?? "";
  const trimmedRootId = params.rootId?.trim() ?? "";
  const threadAnchor = trimmedThreadId || trimmedRootId;
  if (threadAnchor) {
    return `feishu:${receiveId}:thread:${threadAnchor}`;
  }
  return `feishu:${receiveId}:main`;
}

export interface RouterCreateMeta {
  ephemeral: boolean;
  persistSession: boolean;
}

export interface RouterSessionPoolOptions {
  createRouter: (sessionKey: string, sessionDir?: string, meta?: RouterCreateMeta) => ThinRouter;
  baseSessionDir?: string;
  maxSessions?: number;
  idleTtlMs?: number;
  ephemeralIdleTtlMs?: number;
  now?: () => number;
  onEvict?: (sessionKey: string, router: ThinRouter) => void;
  canEvict?: (sessionKey: string) => boolean;
}

export interface RouterSessionInfo {
  sessionKey: string;
  lastAccessAt: number;
  inFlight: number;
}

interface PoolEntry {
  sessionKey: string;
  router: ThinRouter;
  sessionDir: string | undefined;
  lastAccessAt: number;
  queue: Promise<void>;
  inFlight: number;
}

export class RouterSessionPool {
  private readonly createRouter: (
    sessionKey: string,
    sessionDir?: string,
    meta?: RouterCreateMeta,
  ) => ThinRouter;
  private readonly baseSessionDir: string | undefined;
  private readonly maxSessions: number;
  private readonly idleTtlMs: number;
  private readonly ephemeralIdleTtlMs: number;
  private readonly now: () => number;
  private readonly onEvict: ((sessionKey: string, router: ThinRouter) => void) | undefined;
  private readonly canEvict: ((sessionKey: string) => boolean) | undefined;
  private readonly entries = new Map<string, PoolEntry>();

  constructor(options: RouterSessionPoolOptions) {
    this.createRouter = options.createRouter;
    this.baseSessionDir = options.baseSessionDir;
    this.maxSessions = options.maxSessions ?? DEFAULT_POOL_MAX_SESSIONS;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_POOL_IDLE_TTL_MS;
    this.ephemeralIdleTtlMs = options.ephemeralIdleTtlMs ?? DEFAULT_EPHEMERAL_IDLE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.onEvict = options.onEvict;
    this.canEvict = options.canEvict;
  }

  private resolveSessionDir(sessionKey: string): string | undefined {
    if (isEphemeralSessionKey(sessionKey) || !this.baseSessionDir) {
      return undefined;
    }
    if (sessionKey === DEFAULT_SESSION_KEY) {
      return this.baseSessionDir;
    }
    return path.join(this.baseSessionDir, "threads", sanitizeSessionKeyForPath(sessionKey));
  }

  private pruneIdle(nowMs: number): void {
    const expired: PoolEntry[] = [];
    for (const entry of this.entries.values()) {
      const ttlMs = isEphemeralSessionKey(entry.sessionKey)
        ? this.ephemeralIdleTtlMs
        : this.idleTtlMs;
      if (
        entry.sessionKey !== DEFAULT_SESSION_KEY &&
        entry.inFlight === 0 &&
        nowMs - entry.lastAccessAt > ttlMs &&
        (this.canEvict ? this.canEvict(entry.sessionKey) : true)
      ) {
        expired.push(entry);
      }
    }
    for (const entry of expired) {
      this.entries.delete(entry.sessionKey);
      this.onEvict?.(entry.sessionKey, entry.router);
    }
  }

  private evictLruIfNeeded(): void {
    while (this.entries.size >= this.maxSessions) {
      let victim: PoolEntry | undefined;
      for (const entry of this.entries.values()) {
        if (
          entry.sessionKey === DEFAULT_SESSION_KEY ||
          entry.inFlight > 0 ||
          (this.canEvict && !this.canEvict(entry.sessionKey))
        ) {
          continue;
        }
        const entryEphemeral = isEphemeralSessionKey(entry.sessionKey);
        const victimEphemeral = victim ? isEphemeralSessionKey(victim.sessionKey) : false;
        if (
          !victim ||
          (entryEphemeral && !victimEphemeral) ||
          (entryEphemeral === victimEphemeral && entry.lastAccessAt < victim.lastAccessAt)
        ) {
          victim = entry;
        }
      }
      if (!victim) {
        break;
      }
      this.entries.delete(victim.sessionKey);
      this.onEvict?.(victim.sessionKey, victim.router);
    }
  }

  getOrCreate(sessionKey: string): { router: ThinRouter; created: boolean } {
    const nowMs = this.now();
    this.pruneIdle(nowMs);
    const existing = this.entries.get(sessionKey);
    if (existing) {
      existing.lastAccessAt = nowMs;
      return { router: existing.router, created: false };
    }
    this.evictLruIfNeeded();
    const ephemeral = isEphemeralSessionKey(sessionKey);
    const sessionDir = this.resolveSessionDir(sessionKey);
    const router = this.createRouter(sessionKey, sessionDir, {
      ephemeral,
      persistSession: !ephemeral,
    });
    this.entries.set(sessionKey, {
      sessionKey,
      router,
      sessionDir,
      lastAccessAt: nowMs,
      queue: Promise.resolve(),
      inFlight: 0,
    });
    return { router, created: true };
  }

  get(sessionKey: string): ThinRouter | undefined {
    return this.entries.get(sessionKey)?.router;
  }

  getDefault(): ThinRouter {
    return this.getOrCreate(DEFAULT_SESSION_KEY).router;
  }

  runOnSessionQueue<T>(sessionKey: string, fn: (router: ThinRouter) => Promise<T>): Promise<T> {
    const { router } = this.getOrCreate(sessionKey);
    const entry = this.entries.get(sessionKey);
    if (!entry) {
      return fn(router);
    }
    entry.inFlight += 1;
    entry.lastAccessAt = this.now();
    const run = async (): Promise<T> => {
      entry.lastAccessAt = this.now();
      try {
        return await fn(router);
      } finally {
        entry.lastAccessAt = this.now();
        entry.inFlight = Math.max(0, entry.inFlight - 1);
      }
    };
    const next = entry.queue.then(run, run);
    entry.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async resetSession(sessionKey: string): Promise<void> {
    await this.runOnSessionQueue(sessionKey, async (router) => {
      await router.newSession();
    });
  }

  listSessions(): RouterSessionInfo[] {
    return Array.from(this.entries.values(), (entry) => ({
      sessionKey: entry.sessionKey,
      lastAccessAt: entry.lastAccessAt,
      inFlight: entry.inFlight,
    }));
  }

  listRouters(): ThinRouter[] {
    return Array.from(this.entries.values(), (entry) => entry.router);
  }

  size(): number {
    return this.entries.size;
  }

  closeAll(): void {
    this.entries.clear();
  }
}
