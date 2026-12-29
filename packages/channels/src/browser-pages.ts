import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { BlockList, isIP } from "node:net";
import type { L3PersonalVault } from "@pa/memory";
import { isNoisyOrSensitiveBrowserUrl, normalizeBrowserUrlFields } from "./browser-collector.js";

const SKIP_HOSTS = [
  "mail.google.com",
  "accounts.google.com",
  "myaccount.google.com",
  "x.com",
  "twitter.com",
  "t.co",
  "claude.ai",
  "chatgpt.com",
  "chatgpt.site",
  "app.notion.com",
  "notion.so",
];
const DAY = 86_400_000;
const MAX_RESPONSE = 2 * 1024 * 1024;
const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  copy: "©",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

function decode(text: string) {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (full, key: string) => {
    if (!key.startsWith("#"))
      return Object.hasOwn(entities, key.toLowerCase())
        ? (entities[key.toLowerCase()] ?? full)
        : full;
    const n = Number(key.slice(1).replace(/^x/i, "0x"));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "�";
  });
}

function compact(text: string) {
  const bytes = Buffer.from(text.replace(/\s+/gu, " ").trim());
  let end = 20 * 1024;
  while (end < bytes.length && ((bytes[end] ?? 0) & 192) === 128) end--;
  return bytes.subarray(0, end).toString();
}

export function extractPage(input: string, plain = false) {
  if (plain) return { title: "", text: compact(input) };
  // Consume even unclosed blocks to EOF instead of repeatedly scanning the
  // remaining response for a closing tag on malformed pages.
  const html = input
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<(script|style|nav|header|footer|aside)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
  const title = html.match(/<title\b[^<>]*>([\s\S]*?)(?:<\/title\s*>|$)/i)?.[1] ?? "";
  const region =
    html.match(/<(article|main)\b[^<>]*>([\s\S]*?)(?:<\/\1\s*>|$)/i)?.[2] ??
    html.match(/<body\b[^<>]*>([\s\S]*?)(?:<\/body\s*>|$)/i)?.[1] ??
    html.replace(/<head\b[^<>]*>[\s\S]*?<\/head\s*>/i, "");
  const strip = (s: string) => compact(decode(s.replace(/<[^<>]+>/g, " ")));
  return { title: strip(title).slice(0, 512), text: strip(region) };
}

export function pageSkipReason(raw: string) {
  if (isNoisyOrSensitiveBrowserUrl(raw)) return "noise";
  const url = new URL(raw);
  const host = url.hostname.replace(/\.$/, "");
  if (SKIP_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return "host";
  if (
    !host.includes(".") ||
    isIP(host) ||
    host.endsWith(".local") ||
    host.endsWith(".localhost") ||
    url.port ||
    url.href.length > 2048
  )
    return "nonPublic";
  if (
    [...url.searchParams.keys()].some((k) =>
      /token|secret|signature|api[_-]?key|^code$|^auth$|session/i.test(k),
    )
  )
    return "sensitive";
  return null;
}

// 198.18/15 is also used by transparent DNS tunnels for public destinations.
// IP literals themselves are never accepted, including those in this range.
const privateNetworks = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3],
] as const)
  privateNetworks.addSubnet(network, bits);

async function publicHost(host: string) {
  const addresses = await lookup(host, { all: true });
  return (
    addresses.length > 0 &&
    addresses.every(({ address, family }) =>
      family === 6
        ? /^[23]/.test(address) && !/^2002:/i.test(address)
        : !privateNetworks.check(address),
    )
  );
}

async function readPage(response: Response) {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (
    !response.ok ||
    !response.body ||
    (type !== "text/html" && type !== "text/plain") ||
    Number(response.headers.get("content-length")) > MAX_RESPONSE
  ) {
    await response.body?.cancel();
    throw new Error("Unusable response");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_RESPONSE) {
      await reader.cancel();
      throw new Error("Response too large");
    }
    chunks.push(value);
  }
  const page = extractPage(Buffer.concat(chunks).toString(), type === "text/plain");
  if (!page.text) throw new Error("No readable text");
  return page;
}

interface Candidate {
  id: string;
  source_id: string;
  external_id: string;
  source_uri: string | null;
  title: string;
}

interface Options {
  now?: number;
  request?: typeof fetch;
  isPublic?: typeof publicHost;
}

function canonical(raw: string) {
  const url = new URL(raw);
  url.hash = "";
  return url.href;
}

async function download(
  uri: string,
  options: Options,
  chain: Set<string>,
  forgotten: () => boolean,
  onAttempt: () => void,
) {
  const signal = AbortSignal.timeout(15_000);
  const timeout = once(signal, "abort");
  let current = uri;
  for (let hop = 0; hop <= 5; hop++) {
    if (forgotten()) return "blocked";
    const check = (options.isPublic ?? publicHost)(new URL(current).hostname);
    const allowed = await Promise.race([check, timeout]);
    signal.throwIfAborted();
    if (!allowed) return "nonPublic";
    if (forgotten()) return "blocked";
    if (!hop) onAttempt();
    const response = await (options.request ?? fetch)(current, {
      signal,
      credentials: "omit",
      redirect: "manual",
      referrerPolicy: "no-referrer",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; PageReader/1.0)" },
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return readPage(response);
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location) throw new Error("Missing redirect target");
    const next = new URL(location, current).href;
    if (pageSkipReason(next) || (current.startsWith("https:") && next.startsWith("http:")))
      return "redirect";
    chain.add(next);
    current = canonical(next);
    chain.add(current);
  }
  throw new Error("Too many redirects");
}

export async function fetchBrowserPages(vault: L3PersonalVault, options: Options = {}) {
  const now = options.now ?? Date.now();
  const rows = vault.db
    .prepare(
      "SELECT i.id, source_id, external_id, source_uri, title FROM l3_vault_items i " +
        "JOIN l3_vault_sources s ON i.source_id=s.id WHERE s.status='active' AND " +
        "(s.connector_kind='chromium_bookmarks' OR (s.connector_kind='chromium_history' AND " +
        "CAST(json_extract(meta_json,'$.visitCount') AS INTEGER)>=5)) " +
        "ORDER BY s.connector_kind, i.occurred_at DESC, i.id",
    )
    .all() as Candidate[];
  const stats = {
    selected: rows.length,
    attempted: 0,
    fetched: 0,
    failed: 0,
    skipped: {} as Record<string, number>,
  };
  function skip(reason: string) {
    stats.skipped[reason] = (stats.skipped[reason] ?? 0) + 1;
  }
  // Cursor keys contain no URLs. Negative timestamps denote failed attempts.
  const cursors = new Map<string, Record<string, number>>();
  const recent = new Map<string, number>();
  for (const s of vault.listSources()) {
    if (s.connectorKind !== "web_page" || !s.id.match(/^browser:.*:pages$/)) continue;
    const cursor: Record<string, number> = JSON.parse(s.cursorJson ?? "{}");
    for (const [key, time] of Object.entries(cursor)) {
      if (now - Math.abs(time) < (time < 0 ? 7 : 30) * DAY) recent.set(key, time);
      else delete cursor[key];
    }
    cursors.set(s.id, cursor);
  }
  const deleted = vault.db.prepare(
    "SELECT 1 FROM l3_vault_items WHERE deleted_at IS NOT NULL AND (source_uri=? OR (source_id=? AND external_id=?)) LIMIT 1",
  );
  // Different Chromium fragments still address the very same HTTP resource.
  const forgottenFragment = vault.db.prepare(
    "SELECT 1 FROM forget_blocklist WHERE instr(source_uri, ? || '#')=1 " +
      "UNION ALL SELECT 1 FROM l3_vault_items WHERE deleted_at IS NOT NULL AND instr(source_uri, ? || '#')=1 LIMIT 1",
  );
  function blocked(uri: string, source: string) {
    const key = normalizeBrowserUrlFields(uri).externalId;
    return (
      vault.isBlocked(uri, `${source}:${key}`) ||
      Boolean(deleted.get(uri, source, key)) ||
      Boolean(forgottenFragment.get(uri, uri))
    );
  }
  const seen = new Set<string>();
  const queue: Array<() => Promise<void>> = [];
  for (const row of rows) {
    const raw = row.source_uri;
    if (
      !raw ||
      normalizeBrowserUrlFields(raw).externalId !== row.external_id ||
      !/^browser:.+:(history|bookmarks)$/.test(row.source_id)
    ) {
      skip("incomplete");
      continue;
    }
    const reason = pageSkipReason(raw);
    if (reason) {
      skip(reason);
      continue;
    }
    const uri = canonical(raw);
    const source = row.source_id.replace(/:[^:]+$/, ":pages");
    const key = createHash("sha256").update(uri).digest("hex");
    if (seen.has(uri)) {
      skip("duplicate");
      continue;
    }
    seen.add(uri);
    const last = recent.get(key);
    if (last !== undefined) {
      skip(last < 0 ? "backoff" : "fresh");
      continue;
    }
    if (blocked(raw, row.source_id) || blocked(uri, source)) {
      skip("blocked");
      continue;
    }
    if (queue.length >= 100) {
      skip("cap");
      continue;
    }
    queue.push(async () => {
      const chain = new Set([uri]);
      const forgotten = () =>
        blocked(raw, row.source_id) ||
        [...chain].some((u) => blocked(u, source)) ||
        !vault.db
          .prepare("SELECT 1 FROM l3_vault_items WHERE id=? AND deleted_at IS NULL")
          .get(row.id);
      let success = false;
      try {
        const page = await download(uri, options, chain, forgotten, () => {
          stats.attempted++;
        });
        if (typeof page === "string") {
          skip(page);
          return;
        }
        if (forgotten()) {
          skip("blocked");
          return;
        }
        const result = await vault.ingestItem({
          sourceId: source,
          connectorKind: "web_page",
          domain: "browser",
          externalId: normalizeBrowserUrlFields(uri).externalId,
          sourceUri: uri,
          privacyTier: "local_only_sensitive",
          title: page.title || row.title,
          rawText: page.text,
        });
        if (result.status === "skipped_blocked") {
          skip("blocked");
          return;
        }
        stats.fetched++;
        success = true;
      } catch {
        stats.failed++;
      } finally {
        if (!forgotten()) {
          const cursor = cursors.get(source) ?? {};
          cursor[key] = success ? now : -now;
          cursors.set(source, cursor);
          if (!vault.getSource(source))
            vault.upsertSource({ id: source, connectorKind: "web_page", domain: "browser" });
          vault.updateSourceCursor(source, JSON.stringify(cursor));
        }
      }
    });
  }
  async function worker() {
    for (let job = queue.shift(); job; job = queue.shift()) await job();
  }
  await Promise.all([worker(), worker()]);
  return stats;
}
