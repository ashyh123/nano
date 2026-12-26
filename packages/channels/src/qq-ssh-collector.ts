import { spawn } from "node:child_process";
import type { L3PersonalVault } from "@pa/memory";
import type { PrivacyTier } from "@pa/protocol";
import { cleanCqCodes } from "./qq-webhook.js";

export interface QqSshRow {
  seq: number;
  group_id: number;
  id: string;
  at: string;
  role: string;
  user_id: number;
  nick: string | null;
  text: string;
}

export interface QqInsertedItem {
  seq: number;
  groupId: string;
  externalId: string;
  author: string;
  userId: string;
  role: string;
  text: string;
  occurredAt: string;
}

export interface QqAlertConfig {
  enabled: boolean;
  keywords: string[];
  notifyGroups: Set<string> | undefined;
  cooldownSec: number;
}

export interface QqAlertMatch {
  item: QqInsertedItem;
  reason: string;
}

export interface QqSshFetchParams {
  sshHost: string;
  remoteDbPath: string;
  afterSeq: number;
  limit: number;
  initialTail: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface QqSshSyncOptions {
  sshHost?: string;
  remoteDbPath?: string;
  initialLimit?: number;
  batchLimit?: number;
  allowGroups?: Set<string>;
  privacyTier?: PrivacyTier;
  env?: NodeJS.ProcessEnv;
  fetchRows?: (params: QqSshFetchParams) => Promise<QqSshRow[]>;
}

export interface QqSshSyncSummary {
  host: string;
  fetched: number;
  inserted: number;
  unchanged: number;
  skippedBlocked: number;
  skippedFiltered: number;
  fromSeq: number;
  toSeq: number;
  insertedItems?: QqInsertedItem[];
  error?: string;
}

const DEFAULT_SSH_HOST = "qqbot-vps";
const DEFAULT_REMOTE_DB_PATH = "/srv/qqbot/prod/db/qqbot.sqlite";
const DEFAULT_INITIAL_LIMIT = 5_000;
const DEFAULT_BATCH_LIMIT = 5_000;
const DEFAULT_NOTIFY_COOLDOWN_SEC = 60;
const MAX_INSERTED_ITEMS = 50;
const MAX_SSH_OUTPUT_BYTES = 32 * 1024 * 1024;
const SENTINEL_START = "===QQ_SYNC_START===";
const SENTINEL_END = "===QQ_SYNC_END===";

const BASE_SSH_ARGS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=15",
  "-o",
  "UseKeychain=yes",
  "-T",
] as const;

const MULTIPLEX_SSH_ARGS = [
  "-o",
  "ControlMaster=auto",
  "-o",
  "ControlPersist=600",
  "-o",
  "ControlPath=/tmp/nano-ssh-%C",
] as const;

export function buildQqSshArgs(sshHost: string, env?: NodeJS.ProcessEnv): string[] {
  const args: string[] = [];
  if (env?.PA_QQ_SSH_MULTIPLEX !== "0") {
    args.push(...MULTIPLEX_SSH_ARGS);
  }
  args.push(...BASE_SSH_ARGS, sshHost);
  return args;
}

function splitCommaList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,，]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function parseQqAlertConfig(env: NodeJS.ProcessEnv = process.env): QqAlertConfig {
  const enabled = env.PA_QQ_NOTIFY_ENABLED === "1";
  const keywords = splitCommaList(env.PA_QQ_NOTIFY_KEYWORDS).map((kw) => kw.toLowerCase());
  const groups = splitCommaList(env.PA_QQ_NOTIFY_GROUPS);
  const notifyGroups = groups.length > 0 ? new Set(groups) : undefined;

  const rawCooldown = env.PA_QQ_NOTIFY_COOLDOWN_SEC?.trim();
  const parsedCooldown = rawCooldown ? Number.parseInt(rawCooldown, 10) : Number.NaN;
  const cooldownSec = Number.isFinite(parsedCooldown)
    ? Math.min(3600, Math.max(0, parsedCooldown))
    : DEFAULT_NOTIFY_COOLDOWN_SEC;

  return { enabled, keywords, notifyGroups, cooldownSec };
}

export function matchQqAlertRules(
  items: QqInsertedItem[],
  config: QqAlertConfig,
  lastAlertAtByGroup?: Map<string, number>,
  nowMs: number = Date.now(),
): QqAlertMatch[] {
  if (!config.enabled) {
    return [];
  }

  const hasKeywords = config.keywords.length > 0;
  const hasGroups = Boolean(config.notifyGroups && config.notifyGroups.size > 0);
  if (!hasKeywords && !hasGroups) {
    return [];
  }

  const matches: QqAlertMatch[] = [];
  for (const item of items) {
    if (item.role === "bot") {
      continue;
    }

    let reason: string | undefined;
    if (hasKeywords) {
      if (config.notifyGroups && !config.notifyGroups.has(item.groupId)) {
        continue;
      }
      const lowerText = item.text.toLowerCase();
      const hit = config.keywords.find((kw) => lowerText.includes(kw.toLowerCase()));
      if (hit) {
        reason = `keyword:${hit}`;
      }
    } else if (config.notifyGroups?.has(item.groupId)) {
      reason = `group_watch:${item.groupId}`;
    }

    if (!reason) {
      continue;
    }

    if (lastAlertAtByGroup && config.cooldownSec > 0) {
      const lastAt = lastAlertAtByGroup.get(item.groupId);
      if (lastAt !== undefined && nowMs - lastAt < config.cooldownSec * 1000) {
        continue;
      }
      lastAlertAtByGroup.set(item.groupId, nowMs);
    }

    matches.push({ item, reason });
  }

  return matches;
}

function clampLimit(raw: number | undefined, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.min(20_000, Math.max(100, Math.trunc(raw)));
}

function parseInitialLimit(env: NodeJS.ProcessEnv, explicit?: number): number {
  if (explicit !== undefined) {
    return clampLimit(explicit, DEFAULT_INITIAL_LIMIT);
  }
  const raw = env.PA_QQ_SYNC_INITIAL_LIMIT?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return clampLimit(Number.isFinite(parsed) ? parsed : undefined, DEFAULT_INITIAL_LIMIT);
}

/**
 * Fetches read-only rows from `qqbot-vps`'s `qqbot.sqlite` (`group_messages` table)
 * using remote Node 24's built-in `node:sqlite` via forced-command-compatible SSH stdin.
 */
export function fetchQqRowsViaSsh(params: QqSshFetchParams): Promise<QqSshRow[]> {
  const remoteScript = `
const { DatabaseSync } = require("node:sqlite");
const dbPath = ${JSON.stringify(params.remoteDbPath)};
const afterSeq = ${Math.trunc(params.afterSeq)};
const limit = ${Math.trunc(params.limit)};
const initialTail = ${params.initialTail ? "true" : "false"};
const db = new DatabaseSync(dbPath, { readOnly: true });
let rows;
if (initialTail && afterSeq === 0) {
  rows = db.prepare(
    "SELECT seq, group_id, id, at, role, user_id, nick, text FROM group_messages WHERE audit_only = 0 AND jev = 0 ORDER BY seq DESC LIMIT ?"
  ).all(limit);
  rows.reverse();
} else {
  rows = db.prepare(
    "SELECT seq, group_id, id, at, role, user_id, nick, text FROM group_messages WHERE seq > ? AND audit_only = 0 AND jev = 0 ORDER BY seq ASC LIMIT ?"
  ).all(afterSeq, limit);
}
console.log(${JSON.stringify(SENTINEL_START)});
for (const r of rows) console.log(JSON.stringify(r));
console.log(${JSON.stringify(SENTINEL_END)});
db.close();
`;
  const b64 = Buffer.from(remoteScript, "utf8").toString("base64");
  const stdinCommands = `node --no-warnings=ExperimentalWarning -e 'eval(Buffer.from("${b64}","base64").toString("utf8"))'\nexit\n`;

  return new Promise<QqSshRow[]>((resolve, reject) => {
    const child = spawn("ssh", buildQqSshArgs(params.sshHost, params.env), {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;

    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error
      }
      finishErr(new Error(`SSH QQ sync timed out after 45s (${params.sshHost})`));
    }, 45_000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_SSH_OUTPUT_BYTES) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore kill error
        }
        finishErr(new Error(`SSH QQ sync output exceeded ${MAX_SSH_OUTPUT_BYTES} bytes`));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => finishErr(err));

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (code !== 0) {
        reject(new Error(`SSH QQ sync failed (exit ${code}): ${stderr.slice(0, 300)}`));
        return;
      }

      const startIdx = stdout.indexOf(SENTINEL_START);
      const endIdx = stdout.indexOf(SENTINEL_END);
      if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
        reject(new Error("SSH QQ sync response missing sentinel markers"));
        return;
      }

      const body = stdout.slice(startIdx + SENTINEL_START.length, endIdx).trim();
      if (!body) {
        resolve([]);
        return;
      }

      const rows: QqSshRow[] = [];
      for (const line of body.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as QqSshRow;
          if (
            typeof parsed.seq === "number" &&
            typeof parsed.group_id === "number" &&
            typeof parsed.id === "string" &&
            typeof parsed.text === "string"
          ) {
            rows.push(parsed);
          }
        } catch {
          // Skip malformed line defensively
        }
      }
      resolve(rows);
    });

    child.stdin.write(stdinCommands);
    child.stdin.end();
  });
}

/**
 * Incrementally syncs QQ group messages from `qqbot-vps` read-only SQLite into L3PersonalVault.
 * Never mutates the remote `qqbot` database or service; defaults to `local_only_sensitive`.
 */
export async function syncQqViaSsh(
  vault: L3PersonalVault,
  options?: QqSshSyncOptions,
): Promise<QqSshSyncSummary> {
  const env = options?.env ?? process.env;
  const sshHost = options?.sshHost?.trim() || env.PA_QQ_SSH_HOST?.trim() || DEFAULT_SSH_HOST;
  const remoteDbPath =
    options?.remoteDbPath?.trim() || env.PA_QQ_REMOTE_DB_PATH?.trim() || DEFAULT_REMOTE_DB_PATH;
  const privacyTier: PrivacyTier = options?.privacyTier ?? "local_only_sensitive";
  const initialLimit = parseInitialLimit(env, options?.initialLimit);
  const batchLimit = clampLimit(options?.batchLimit, DEFAULT_BATCH_LIMIT);
  const fetchRows = options?.fetchRows ?? fetchQqRowsViaSsh;

  const cursorSourceId = `qq:ssh:${sshHost}`;
  const existingSource = vault.upsertSource({
    id: cursorSourceId,
    connectorKind: "qq_ssh_sqlite",
    domain: "qq",
    defaultPrivacyTier: privacyTier,
  });

  let lastSeq = 0;
  if (existingSource.cursorJson) {
    try {
      const parsed = JSON.parse(existingSource.cursorJson) as { lastSeq?: number };
      if (
        typeof parsed.lastSeq === "number" &&
        Number.isFinite(parsed.lastSeq) &&
        parsed.lastSeq > 0
      ) {
        lastSeq = Math.trunc(parsed.lastSeq);
      }
    } catch {
      lastSeq = 0;
    }
  }

  const summary: QqSshSyncSummary = {
    host: sshHost,
    fetched: 0,
    inserted: 0,
    unchanged: 0,
    skippedBlocked: 0,
    skippedFiltered: 0,
    fromSeq: lastSeq,
    toSeq: lastSeq,
  };

  try {
    const initialTail = lastSeq === 0;
    const rows = await fetchRows({
      sshHost,
      remoteDbPath,
      afterSeq: lastSeq,
      limit: initialTail ? initialLimit : batchLimit,
      initialTail,
      env,
    });
    summary.fetched = rows.length;

    const insertedItems: QqInsertedItem[] = [];
    let maxSeq = lastSeq;
    for (const row of rows) {
      if (row.seq > maxSeq) {
        maxSeq = row.seq;
      }
      const groupIdStr = String(row.group_id);
      if (options?.allowGroups && !options.allowGroups.has(groupIdStr)) {
        summary.skippedFiltered += 1;
        continue;
      }
      const cleaned = cleanCqCodes(row.text);
      if (!cleaned) {
        summary.skippedFiltered += 1;
        continue;
      }

      const author = (row.nick?.trim() || String(row.user_id)).slice(0, 200);
      const occurredAt = row.at || new Date().toISOString();
      const res = await vault.ingestItem({
        sourceId: `qq:group:${groupIdStr}`,
        connectorKind: "qq_ssh_sqlite",
        externalId: row.id,
        domain: "qq",
        title: `QQ 群 ${groupIdStr}`,
        rawText: `${author}: ${cleaned}`,
        sourceUri: `qq://group/${groupIdStr}/${row.id}`,
        author,
        participants: [String(row.user_id)],
        tags: ["qq", "group", row.role === "bot" ? "bot" : "user"],
        meta: {
          groupId: groupIdStr,
          userId: String(row.user_id),
          role: row.role,
          seq: row.seq,
        },
        privacyTier,
        occurredAt,
      });

      if (res.status === "inserted" || res.status === "updated") {
        summary.inserted += 1;
        if (res.status === "inserted" && lastSeq > 0) {
          insertedItems.push({
            seq: row.seq,
            groupId: groupIdStr,
            externalId: row.id,
            author,
            userId: String(row.user_id),
            role: row.role,
            text: cleaned,
            occurredAt,
          });
        }
      } else if (res.status === "unchanged") {
        summary.unchanged += 1;
      } else {
        summary.skippedBlocked += 1;
      }
    }

    if (insertedItems.length > 0) {
      summary.insertedItems = insertedItems.slice(-MAX_INSERTED_ITEMS);
    }
    summary.toSeq = maxSeq;
    vault.updateSourceCursor(
      cursorSourceId,
      JSON.stringify({ lastSeq: maxSeq, lastFetched: rows.length }),
    );
  } catch (err) {
    summary.error = err instanceof Error ? err.message : String(err);
  }

  return summary;
}
