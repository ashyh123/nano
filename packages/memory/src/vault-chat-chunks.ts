import { randomUUID } from "node:crypto";
import type { PrivacyTier } from "@pa/protocol";
import type { SqliteDatabase } from "./db.js";
import { sha256Hex } from "./utils.js";

/**
 * Chat messages are too short to search one by one, so consecutive messages share one chunk.
 *
 * `l3_vault_items` keeps one row per message (dedup, alerts and `/forget` depend on it). Only the
 * derived chunks are grouped: a window's chunks belong to its first message, the "anchor".
 * Packing is greedy from the oldest message, so rebuilding from any anchor gives the same result
 * as rebuilding everything, and can stop at the next anchor that is still a window start.
 */
export const CHAT_DOMAIN = "qq";
const MAX_GAP_MS = 5 * 60 * 1000;
const PAGE_SIZE = 200;

export interface ChatPosition {
  occurredAt: string;
  rowId: number;
}

export interface ChatChunk {
  id: string;
  content: string;
  contentHash: string;
  privacyTier: PrivacyTier;
}

interface MessageRow {
  row_id: number;
  id: string;
  title: string;
  raw_text: string;
  author: string | null;
  privacy_tier: string;
  occurred_at: string;
}

interface ChatWindow {
  anchor: MessageRow;
  last: MessageRow;
  lines: string[];
  bodies: Set<string>;
  chars: number;
}

export type SplitText = (text: string) => string[];

const PLACEHOLDER = /\[(?:发送了一张图片|图片|表情|语音|视频|image|face|record|video)\]/g;

/** Message text without media placeholders, or "" when nothing searchable is left. */
export function chatMessageBody(rawText: string, author: string | null): string {
  const prefix = author ? `${author}: ` : "";
  const body = (prefix && rawText.startsWith(prefix) ? rawText.slice(prefix.length) : rawText)
    .replace(PLACEHOLDER, " ")
    .trim();
  const isSearchable = /[\p{L}\p{N}]/u.test(body) && !/^(.)\1*$/su.test(body);
  return isSearchable ? body : "";
}

function comparePositions(a: ChatPosition, b: ChatPosition): number {
  if (a.occurredAt !== b.occurredAt) {
    return a.occurredAt < b.occurredAt ? -1 : 1;
  }
  return a.rowId - b.rowId;
}

function positionOf(row: MessageRow): ChatPosition {
  return { occurredAt: row.occurred_at, rowId: row.row_id };
}

function* messagesFrom(
  db: SqliteDatabase,
  sourceId: string,
  start: ChatPosition,
): Generator<MessageRow> {
  const stmt = db.prepare(
    `SELECT rowid AS row_id, id, title, raw_text, author, privacy_tier, occurred_at
     FROM l3_vault_items
     WHERE source_id = ? AND (occurred_at, rowid) >= (?, ?)
       AND domain = '${CHAT_DOMAIN}' AND deleted_at IS NULL
     ORDER BY occurred_at ASC, rowid ASC
     LIMIT ${PAGE_SIZE}`,
  );
  let from = start;
  for (;;) {
    const page = stmt.all(sourceId, from.occurredAt, from.rowId) as MessageRow[];
    yield* page;
    const last = page.at(-1);
    if (!last || page.length < PAGE_SIZE) {
      return;
    }
    from = { occurredAt: last.occurred_at, rowId: last.row_id + 1 };
  }
}

function findAnchor(
  db: SqliteDatabase,
  sourceId: string,
  at: ChatPosition,
  direction: "at_or_before" | "after",
): ChatPosition | undefined {
  const [op, order] = direction === "after" ? [">", "ASC"] : ["<=", "DESC"];
  const row = db
    .prepare(
      `SELECT i.rowid AS row_id, i.occurred_at
       FROM l3_vault_items i
       WHERE i.source_id = ? AND (i.occurred_at, i.rowid) ${op} (?, ?)
         AND i.domain = '${CHAT_DOMAIN}'
         AND EXISTS (SELECT 1 FROM l3_vault_chunks c WHERE c.item_id = i.id)
       ORDER BY i.occurred_at ${order}, i.rowid ${order}
       LIMIT 1`,
    )
    .get(sourceId, at.occurredAt, at.rowId) as { row_id: number; occurred_at: string } | undefined;
  return row ? { occurredAt: row.occurred_at, rowId: row.row_id } : undefined;
}

function fitsWindow(window: ChatWindow, next: MessageRow, chars: number, max: number): boolean {
  const gapMs = Date.parse(next.occurred_at) - Date.parse(window.last.occurred_at);
  return (
    next.privacy_tier === window.anchor.privacy_tier &&
    gapMs <= MAX_GAP_MS &&
    window.chars + chars + 1 <= max
  );
}

/**
 * Rebuilds the windows touched by changes at `positions` (inserted, edited, moved or deleted
 * messages). Must run in the same transaction as the change. Returns the chunks it wrote; they can
 * include neighbouring messages, so check each chunk's own `privacyTier` before using its text.
 */
export function rebuildChatWindows(
  db: SqliteDatabase,
  sourceId: string,
  positions: ChatPosition[],
  options: { maxChars: number; splitText: SplitText },
): ChatChunk[] {
  const written: ChatChunk[] = [];
  const oldChunksStmt = db.prepare(
    "SELECT content, occurred_at FROM l3_vault_chunks WHERE item_id = ? ORDER BY chunk_index",
  );
  const deleteStmt = db.prepare("DELETE FROM l3_vault_chunks WHERE item_id = ?");
  const insertStmt = db.prepare(
    `INSERT INTO l3_vault_chunks
       (id, item_id, chunk_index, domain, privacy_tier, occurred_at, content, content_hash, token_est, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = new Date().toISOString();

  const flush = (window: ChatWindow): void => {
    const { anchor, last } = window;
    const title = anchor.title.trim();
    const texts = options.splitText([...(title ? [title] : []), ...window.lines].join("\n"));
    const old = oldChunksStmt.all(anchor.id) as Array<{ content: string; occurred_at: string }>;
    const unchanged =
      old.length === texts.length &&
      old.every((c, i) => c.content === texts[i] && c.occurred_at === last.occurred_at);
    if (unchanged) {
      return; // Keeps existing embeddings.
    }
    deleteStmt.run(anchor.id);
    texts.forEach((content, index) => {
      const chunk: ChatChunk = {
        id: `vchk_${randomUUID()}`,
        content,
        contentHash: sha256Hex(content),
        privacyTier: anchor.privacy_tier as PrivacyTier,
      };
      insertStmt.run(
        chunk.id,
        anchor.id,
        index,
        CHAT_DOMAIN,
        chunk.privacyTier,
        // Newest message, so `since` filters keep a window that is still receiving messages.
        last.occurred_at,
        content,
        chunk.contentHash,
        Math.ceil(Buffer.byteLength(content, "utf8") / 3),
        now,
      );
      written.push(chunk);
    });
  };

  let intactFrom: ChatPosition | undefined;
  for (const position of [...positions].sort(comparePositions)) {
    if (intactFrom && comparePositions(position, intactFrom) < 0) {
      continue; // Already covered by the previous rebuild.
    }
    const start = findAnchor(db, sourceId, position, "at_or_before") ?? {
      occurredAt: "",
      rowId: 0,
    };
    let window: ChatWindow | undefined;
    intactFrom = undefined;
    for (const message of messagesFrom(db, sourceId, start)) {
      const body = chatMessageBody(message.raw_text, message.author);
      if (!body) {
        deleteStmt.run(message.id);
        continue;
      }
      const line = message.author ? `${message.author}: ${body}` : body;
      if (window && fitsWindow(window, message, line.length, options.maxChars)) {
        deleteStmt.run(message.id);
        window.last = message;
        if (!window.bodies.has(body)) {
          window.bodies.add(body);
          window.lines.push(line);
          window.chars += line.length + 1;
        }
        continue;
      }
      if (window) {
        flush(window);
        window = undefined;
      }
      const here = positionOf(message);
      if (comparePositions(here, position) > 0 && oldChunksStmt.all(message.id).length > 0) {
        intactFrom = here;
        break;
      }
      window = {
        anchor: message,
        last: message,
        lines: [line],
        bodies: new Set([body]),
        chars: message.title.trim().length + 1 + line.length,
      };
    }
    if (window) {
      flush(window);
    }
    if (!intactFrom) {
      break; // Reached the end of the conversation.
    }
  }

  return written;
}

/** Drops every chat chunk and regroups all messages. Items are never modified. */
export function rebuildAllChatWindows(
  db: SqliteDatabase,
  options: { maxChars: number; splitText: SplitText },
): void {
  const run = db.transaction(() => {
    const sources = db
      .prepare(`SELECT DISTINCT source_id FROM l3_vault_items WHERE domain = '${CHAT_DOMAIN}'`)
      .all() as Array<{ source_id: string }>;
    db.prepare(
      `DELETE FROM l3_vault_chunks
       WHERE item_id IN (SELECT id FROM l3_vault_items WHERE domain = '${CHAT_DOMAIN}')`,
    ).run();
    for (const { source_id } of sources) {
      rebuildChatWindows(db, source_id, [{ occurredAt: "", rowId: 0 }], options);
    }
  });
  run();
}

/** Id of the message whose chunks cover the message at `at`. */
export function findChatAnchorId(
  db: SqliteDatabase,
  sourceId: string,
  at: ChatPosition,
): string | undefined {
  const anchor = findAnchor(db, sourceId, at, "at_or_before");
  if (!anchor) {
    return undefined;
  }
  const row = db.prepare("SELECT id FROM l3_vault_items WHERE rowid = ?").get(anchor.rowId) as {
    id: string;
  };
  return row.id;
}

/** Original messages of the window covering `at`, each with its UTC time. */
export function readChatWindow(
  db: SqliteDatabase,
  sourceId: string,
  at: ChatPosition,
  privacyTier: PrivacyTier,
): string | undefined {
  const start = findAnchor(db, sourceId, at, "at_or_before");
  if (!start) {
    return undefined;
  }
  const end = findAnchor(db, sourceId, at, "after");
  const lines: string[] = [];
  for (const message of messagesFrom(db, sourceId, start)) {
    if (end && comparePositions(positionOf(message), end) >= 0) {
      break;
    }
    // Skipped messages between two windows may carry a stricter tier than the window itself.
    if (message.privacy_tier === privacyTier) {
      lines.push(`[${message.occurred_at.slice(0, 16)}Z] ${message.raw_text}`);
    }
  }
  return lines.length > 1 ? lines.join("\n") : undefined;
}
