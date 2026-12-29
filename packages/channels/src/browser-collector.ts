import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { L3PersonalVault } from "@pa/memory";
import type { PrivacyTier } from "@pa/protocol";

export interface BrowserProfileInfo {
  name: string;
  browser: "ego-lite" | "sedna" | "custom";
  dir: string;
  hasHistory: boolean;
  hasBookmarks: boolean;
}

export interface BrowserSyncSummary {
  profile: string;
  dir: string;
  historyInserted: number;
  historyUpdated: number;
  historySkippedNoise: number;
  historySkippedBlocked: number;
  bookmarksInserted: number;
  bookmarksUnchanged: number;
  bookmarksSkippedNoise: number;
  bookmarksSkippedBlocked: number;
  error?: string;
}

export interface SyncBrowserOptions {
  privacyTier?: PrivacyTier;
  maxHistoryPerSync?: number;
}

// Chromium epoch is 1601-01-01T00:00:00Z in microseconds.
const CHROMIUM_EPOCH_OFFSET_MS = 11_644_473_600_000;

const DEFAULT_NOISE_URL_PATTERN =
  /^(?:chrome|chrome-extension|edge|about|file|devtools|view-source|data|blob|javascript):|^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?:[:/]|$)/i;

const DEFAULT_SENSITIVE_URL_PATTERN =
  /(?:^|[/?&._-])(?:oauth2?|authorize|login|log-in|signin|sign-in|signout|logout|sso|saml|checkout|payment|billing|bank|password|reset-password|2fa|mfa|verify-email|captcha)(?:[/?&._=-]|$)/i;

const DEFAULT_SEARCH_URL_PATTERN =
  /^https?:\/\/(?:www\.)?(?:google\.[a-z.]+\/search|bing\.com\/search|baidu\.com\/s|duckduckgo\.com\/\?q=)/i;

/**
 * Returns true if the URL is browser-internal, local loopback, auth/payment/login,
 * or a raw search query page that should not pollute the Personal Vault.
 */
export function isNoisyOrSensitiveBrowserUrl(rawUrl: string): boolean {
  const url = rawUrl.trim();
  if (!url) {
    return true;
  }
  if (DEFAULT_NOISE_URL_PATTERN.test(url)) {
    return true;
  }
  if (DEFAULT_SENSITIVE_URL_PATTERN.test(url)) {
    return true;
  }
  if (DEFAULT_SEARCH_URL_PATTERN.test(url)) {
    return true;
  }
  try {
    const parsed = new URL(url);
    return (
      !/^https?:$/.test(parsed.protocol) ||
      Boolean(parsed.username || parsed.password) ||
      /(?:^|\.)(?:t\.co|accounts?|myaccount|settings)\.?$/i.test(parsed.hostname) ||
      /^(?:accounts?|myaccount|settings)\./i.test(parsed.hostname) ||
      /(?:^|\/)(?:accounts?|my-?account|settings)(?:[;/]|$)/i.test(parsed.pathname) ||
      /^#!?\/?(?:accounts?|settings)(?:[/?]|$)/i.test(parsed.hash)
    );
  } catch {
    return true;
  }
}

export function chromiumTimeToIso(chromiumMicros: number | bigint | string): string {
  let micros: bigint;
  try {
    micros =
      typeof chromiumMicros === "bigint"
        ? chromiumMicros
        : typeof chromiumMicros === "string"
          ? BigInt(chromiumMicros.trim())
          : BigInt(Math.trunc(chromiumMicros));
  } catch {
    return new Date(0).toISOString();
  }
  if (micros <= 0n) {
    return new Date(0).toISOString();
  }
  const unixMs = Number(micros / 1000n) - CHROMIUM_EPOCH_OFFSET_MS;
  if (!Number.isFinite(unixMs) || unixMs < 0) {
    return new Date(0).toISOString();
  }
  return new Date(unixMs).toISOString();
}

function slugifyProfileSegment(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "default"
  );
}

function inspectProfileDir(
  browser: BrowserProfileInfo["browser"],
  baseLabel: string,
  dir: string,
): BrowserProfileInfo | null {
  if (!existsSync(dir)) {
    return null;
  }
  const hasHistory = existsSync(join(dir, "History"));
  const hasBookmarks = existsSync(join(dir, "Bookmarks"));
  if (!hasHistory && !hasBookmarks) {
    return null;
  }
  return {
    name: `${browser}-${slugifyProfileSegment(baseLabel)}`,
    browser,
    dir,
    hasHistory,
    hasBookmarks,
  };
}

function scanBrowserRoot(
  browser: BrowserProfileInfo["browser"],
  rootDir: string,
  out: BrowserProfileInfo[],
): void {
  if (!existsSync(rootDir)) {
    return;
  }
  const direct = inspectProfileDir(browser, "root", rootDir);
  if (direct) {
    out.push(direct);
  }
  try {
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name === "Default" || /^Profile\s+\d+$/i.test(entry.name)) {
        const info = inspectProfileDir(browser, entry.name, join(rootDir, entry.name));
        if (info) {
          out.push(info);
        }
      }
    }
  } catch {
    // Non-fatal: unreadable directory
  }
}

/**
 * Discovers local Ego-lite / Sedna (and optional custom) Chromium profile directories.
 * Never reads History or Bookmarks contents during discovery.
 */
export function discoverBrowserProfiles(
  customDirs?: string[],
  env: NodeJS.ProcessEnv = process.env,
): BrowserProfileInfo[] {
  const results: BrowserProfileInfo[] = [];
  const seen = new Set<string>();
  const addUnique = (info: BrowserProfileInfo | null): void => {
    if (!info || seen.has(info.dir)) {
      return;
    }
    seen.add(info.dir);
    results.push(info);
  };

  const envDirs = env.PA_BROWSER_PROFILE_DIRS?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const explicit = [...(customDirs ?? []), ...(envDirs ?? [])];
  for (const dir of explicit) {
    const info = inspectProfileDir("custom", dir.split("/").pop() ?? "custom", dir);
    addUnique(info);
  }

  const home = homedir();
  const candidates: Array<{ browser: BrowserProfileInfo["browser"]; root: string }> = [
    { browser: "ego-lite", root: join(home, "Library/Application Support/Citro Labs/ego lite") },
    { browser: "sedna", root: join(home, "Library/Application Support/Sedna") },
    { browser: "sedna", root: join(home, ".sedna") },
  ];

  for (const candidate of candidates) {
    const found: BrowserProfileInfo[] = [];
    scanBrowserRoot(candidate.browser, candidate.root, found);
    for (const info of found) {
      addUnique(info);
    }
  }

  return results;
}

interface BookmarkNode {
  type?: string;
  name?: string;
  url?: string;
  date_added?: string;
  children?: BookmarkNode[];
}

function collectBookmarkEntries(
  node: BookmarkNode | undefined,
  folderPath: string[],
  out: Array<{ name: string; url: string; folder: string; dateAdded?: string }>,
): void {
  if (!node || typeof node !== "object") {
    return;
  }
  if (node.type === "url" && typeof node.url === "string") {
    out.push({
      name: typeof node.name === "string" ? node.name : node.url,
      url: node.url,
      folder: folderPath.join(" / "),
      dateAdded: typeof node.date_added === "string" ? node.date_added : undefined,
    });
    return;
  }
  if (Array.isArray(node.children)) {
    const nextPath =
      typeof node.name === "string" && node.name.trim()
        ? [...folderPath, node.name.trim()]
        : folderPath;
    for (const child of node.children) {
      collectBookmarkEntries(child, nextPath, out);
    }
  }
}

export function normalizeBrowserUrlFields(rawUrl: string): {
  externalId: string;
  sourceUri: string | undefined;
  displayUrl: string;
} {
  const MAX_URI_LEN = 2048;
  const trimmed = rawUrl.trim();
  const externalId =
    trimmed.length <= 512
      ? trimmed
      : `urlsha:${createHash("sha256").update(trimmed, "utf8").digest("hex")}`;
  let sourceUri: string | undefined;
  if (trimmed.length <= MAX_URI_LEN) {
    sourceUri = trimmed;
  } else {
    const base = trimmed.split(/[?#]/, 1)[0] ?? "";
    sourceUri = base.length > 0 && base.length <= MAX_URI_LEN ? base : undefined;
  }
  const displayUrl = trimmed.length <= MAX_URI_LEN ? trimmed : `${trimmed.slice(0, MAX_URI_LEN)}…`;
  return { externalId, sourceUri, displayUrl };
}

/**
 * Incrementally syncs a Chromium-based browser profile (Ego-lite / Sedna) into L3PersonalVault.
 * Copies the `History` SQLite DB (+ WAL/SHM) to a temp dir to avoid locking the running browser.
 * Defaults to `privacyTier: "local_only_sensitive"`.
 */
export async function syncBrowserProfile(
  vault: L3PersonalVault,
  profile: BrowserProfileInfo,
  options?: SyncBrowserOptions,
): Promise<BrowserSyncSummary> {
  const privacyTier: PrivacyTier = options?.privacyTier ?? "local_only_sensitive";
  const maxHistory = options?.maxHistoryPerSync ?? 5_000;
  const summary: BrowserSyncSummary = {
    profile: profile.name,
    dir: profile.dir,
    historyInserted: 0,
    historyUpdated: 0,
    historySkippedNoise: 0,
    historySkippedBlocked: 0,
    bookmarksInserted: 0,
    bookmarksUnchanged: 0,
    bookmarksSkippedNoise: 0,
    bookmarksSkippedBlocked: 0,
  };

  // 1. Sync Bookmarks JSON
  if (profile.hasBookmarks) {
    const sourceId = `browser:${profile.name}:bookmarks`;
    vault.upsertSource({
      id: sourceId,
      connectorKind: "chromium_bookmarks",
      domain: "highlights",
      defaultPrivacyTier: privacyTier,
    });
    try {
      const rawJson = readFileSync(join(profile.dir, "Bookmarks"), "utf8");
      const parsed = JSON.parse(rawJson) as { roots?: Record<string, BookmarkNode> };
      const entries: Array<{ name: string; url: string; folder: string; dateAdded?: string }> = [];
      if (parsed.roots && typeof parsed.roots === "object") {
        for (const rootNode of Object.values(parsed.roots)) {
          collectBookmarkEntries(rootNode, [], entries);
        }
      }

      for (const entry of entries) {
        if (isNoisyOrSensitiveBrowserUrl(entry.url)) {
          summary.bookmarksSkippedNoise += 1;
          continue;
        }
        const occurredAt =
          entry.dateAdded && /^\d+$/.test(entry.dateAdded)
            ? chromiumTimeToIso(entry.dateAdded)
            : new Date().toISOString();
        const urlFields = normalizeBrowserUrlFields(entry.url);
        const res = await vault.ingestItem({
          sourceId,
          connectorKind: "chromium_bookmarks",
          externalId: urlFields.externalId,
          domain: "highlights",
          title: entry.name.slice(0, 500),
          rawText: `${entry.name}\n${urlFields.displayUrl}${entry.folder ? `\nFolder: ${entry.folder}` : ""}`,
          sourceUri: urlFields.sourceUri,
          tags: ["bookmark", profile.browser, ...(entry.folder ? [entry.folder] : [])].slice(0, 16),
          meta: { browser: profile.browser, profile: profile.name, folder: entry.folder },
          privacyTier,
          occurredAt,
        });
        if (res.status === "inserted" || res.status === "updated") {
          summary.bookmarksInserted += 1;
        } else if (res.status === "unchanged") {
          summary.bookmarksUnchanged += 1;
        } else {
          summary.bookmarksSkippedBlocked += 1;
        }
      }
      vault.updateSourceCursor(sourceId, JSON.stringify({ syncedCount: entries.length }));
    } catch (err) {
      summary.error = `bookmarks: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  // 2. Sync History SQLite via safe snapshot copy
  if (profile.hasHistory) {
    const sourceId = `browser:${profile.name}:history`;
    const existingSource = vault.upsertSource({
      id: sourceId,
      connectorKind: "chromium_history",
      domain: "browser",
      defaultPrivacyTier: privacyTier,
    });
    let lastVisitCursor = 0n;
    if (existingSource.cursorJson) {
      try {
        const parsed = JSON.parse(existingSource.cursorJson) as {
          lastVisitTime?: string | number;
        };
        if (typeof parsed.lastVisitTime === "string" && /^\d+$/.test(parsed.lastVisitTime)) {
          lastVisitCursor = BigInt(parsed.lastVisitTime);
        } else if (
          typeof parsed.lastVisitTime === "number" &&
          Number.isFinite(parsed.lastVisitTime) &&
          parsed.lastVisitTime > 0
        ) {
          lastVisitCursor = BigInt(Math.trunc(parsed.lastVisitTime));
        }
      } catch {
        lastVisitCursor = 0n;
      }
    }

    let tmpDir: string | undefined;
    let histDb: DatabaseSync | undefined;
    try {
      tmpDir = mkdtempSync(join(tmpdir(), "nano-browser-hist-"));
      const srcHist = join(profile.dir, "History");
      const dstHist = join(tmpDir, "History");
      copyFileSync(srcHist, dstHist);
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${srcHist}${suffix}`;
        if (existsSync(sidecar)) {
          try {
            copyFileSync(sidecar, `${dstHist}${suffix}`);
          } catch {
            // Optional sidecar
          }
        }
      }

      histDb = new DatabaseSync(dstHist, { readOnly: true, readBigInts: true });
      const rows = histDb
        .prepare(
          `SELECT url, title, visit_count, last_visit_time
           FROM urls
           WHERE last_visit_time > ?
           ORDER BY last_visit_time ASC
           LIMIT ?`,
        )
        .all(lastVisitCursor, BigInt(maxHistory)) as Array<{
        url: string;
        title: string | null;
        visit_count: number | bigint;
        last_visit_time: number | bigint;
      }>;

      let maxSeen = lastVisitCursor;
      for (const row of rows) {
        const visitTime =
          typeof row.last_visit_time === "bigint"
            ? row.last_visit_time
            : BigInt(Math.trunc(row.last_visit_time));
        if (visitTime > maxSeen) {
          maxSeen = visitTime;
        }
        const url = typeof row.url === "string" ? row.url : "";
        if (isNoisyOrSensitiveBrowserUrl(url)) {
          summary.historySkippedNoise += 1;
          continue;
        }
        const title = (row.title ?? "").trim() || url.slice(0, 120);
        const occurredAt = chromiumTimeToIso(visitTime);
        const urlFields = normalizeBrowserUrlFields(url);
        const res = await vault.ingestItem({
          sourceId,
          connectorKind: "chromium_history",
          externalId: urlFields.externalId,
          domain: "browser",
          title: title.slice(0, 500),
          rawText: `${title}\n${urlFields.displayUrl}`,
          sourceUri: urlFields.sourceUri,
          tags: ["history", profile.browser],
          meta: {
            browser: profile.browser,
            profile: profile.name,
            visitCount: Number(row.visit_count ?? 1),
          },
          privacyTier,
          occurredAt,
        });
        if (res.status === "inserted") {
          summary.historyInserted += 1;
        } else if (res.status === "updated") {
          summary.historyUpdated += 1;
        } else if (res.status === "skipped_blocked") {
          summary.historySkippedBlocked += 1;
        }
      }
      vault.updateSourceCursor(sourceId, JSON.stringify({ lastVisitTime: maxSeen.toString() }));
    } catch (err) {
      const msg = `history: ${err instanceof Error ? err.message : String(err)}`;
      summary.error = summary.error ? `${summary.error}; ${msg}` : msg;
    } finally {
      try {
        histDb?.close();
      } catch {
        // Ignore close error
      }
      if (tmpDir) {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup error
        }
      }
    }
  }

  return summary;
}

export async function syncAllBrowserProfiles(
  vault: L3PersonalVault,
  options?: SyncBrowserOptions & { customDirs?: string[]; env?: NodeJS.ProcessEnv },
): Promise<BrowserSyncSummary[]> {
  const profiles = discoverBrowserProfiles(options?.customDirs, options?.env);
  const summaries: BrowserSyncSummary[] = [];
  for (const profile of profiles) {
    summaries.push(await syncBrowserProfile(vault, profile, options));
  }
  return summaries;
}
