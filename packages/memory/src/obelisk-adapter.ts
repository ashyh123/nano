import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type MemoryProvenance, MemoryProvenanceSchema } from "@pa/protocol";
import type { L3Ledger, L3Session } from "./l3-ledger.js";

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_LIST_TIMEOUT_MS = 15_000;
const REBUILD_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const SNIPPET_MAX_CHARS = 160;
const SESSION_TRANSCRIPT_MAX_CHARS = 4_000;

export type ExecFileRunner = (
  file: string,
  args: readonly string[],
  options: { timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface ObeliskAdapterOptions {
  binPath?: string;
  timeoutMs?: number;
  execFileFn?: ExecFileRunner;
}

export type ObeliskSource = "obelisk" | "l3_fallback";

export interface ObeliskStatus {
  available: boolean;
  binPath: string | null;
  source: ObeliskSource;
  detail: string;
}

export interface ObeliskSearchHit {
  id: string;
  title: string;
  snippet: string;
  createdAt: string;
  score?: number;
  sessionId?: string;
  messageUuid?: string;
}

export interface ObeliskSearchResult {
  source: ObeliskSource;
  hits: ObeliskSearchHit[];
  provenance: MemoryProvenance[];
}

export interface ObeliskDrilldownResult {
  source: ObeliskSource;
  session: L3Session | null;
  provenance: MemoryProvenance[];
}

export interface ObeliskRebuildResult {
  ok: boolean;
  detail: string;
}

function defaultExecFileRunner(
  file: string,
  args: readonly string[],
  options: { timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, [...args], {
    timeout: options.timeout ?? DEFAULT_TIMEOUT_MS,
    encoding: "utf8",
    maxBuffer: DEFAULT_MAX_BUFFER_BYTES,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isCliErrorPayload(raw: unknown): boolean {
  return isRecord(raw) && typeof raw.error === "string" && !Array.isArray(raw.hits);
}

function normalizeObeliskHits(raw: unknown): ObeliskSearchHit[] {
  const items = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.hits)
      ? raw.hits
      : null;
  if (!items) {
    throw new Error("Unexpected obelisk search payload: expected an array or object with hits[]");
  }

  const hits: ObeliskSearchHit[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;

    const message = isRecord(item.message) ? item.message : null;
    const session = isRecord(item.session) ? item.session : null;

    if (message || session) {
      const sessionId = nonEmptyString(session?.id) ?? undefined;
      const messageUuid = nonEmptyString(message?.uuid) ?? undefined;
      const id = sessionId ?? messageUuid ?? nonEmptyString(item.id);
      if (!id) continue;

      const title =
        nonEmptyString(session?.title) ??
        nonEmptyString(session?.project) ??
        nonEmptyString(message?.source) ??
        id;
      const rawText = typeof message?.text === "string" ? message.text : "";
      const snippet = rawText.slice(0, SNIPPET_MAX_CHARS);
      const createdAt =
        nonEmptyString(message?.timestamp) ??
        nonEmptyString(session?.started_at) ??
        new Date().toISOString();
      const score =
        typeof item.rank === "number"
          ? item.rank
          : typeof item.score === "number"
            ? item.score
            : undefined;

      hits.push({
        id,
        title,
        snippet,
        createdAt,
        score,
        sessionId,
        messageUuid,
      });
      continue;
    }

    const id = nonEmptyString(item.id);
    if (!id) continue;
    const title = nonEmptyString(item.title) ?? id;
    const snippet =
      typeof item.snippet === "string"
        ? item.snippet
        : typeof item.summary === "string"
          ? item.summary
          : "";
    const createdAt =
      nonEmptyString(item.createdAt) ?? nonEmptyString(item.created_at) ?? new Date().toISOString();
    const score =
      typeof item.score === "number"
        ? item.score
        : typeof item.rank === "number"
          ? item.rank
          : undefined;
    hits.push({ id, title, snippet, createdAt, score });
  }
  return hits;
}

function normalizeObeliskSession(raw: unknown, fallbackId: string): L3Session | null {
  if (!isRecord(raw) || isCliErrorPayload(raw)) {
    return null;
  }

  if (isRecord(raw.session)) {
    const sess = raw.session;
    const id = nonEmptyString(sess.id) ?? fallbackId;
    const messages = Array.isArray(raw.messages) ? raw.messages : null;
    const transcriptJsonl = messages
      ? messages.map((msg) => JSON.stringify(msg)).join("\n")
      : typeof sess.transcriptJsonl === "string"
        ? sess.transcriptJsonl
        : typeof sess.transcript_jsonl === "string"
          ? sess.transcript_jsonl
          : typeof sess.content === "string"
            ? sess.content
            : null;
    if (transcriptJsonl === null) {
      return null;
    }
    return {
      id,
      channel: nonEmptyString(sess.source) ?? nonEmptyString(sess.channel),
      transcriptJsonl,
      summary:
        nonEmptyString(sess.title) ?? nonEmptyString(sess.summary) ?? nonEmptyString(sess.project),
      createdAt:
        nonEmptyString(sess.started_at) ??
        nonEmptyString(sess.createdAt) ??
        nonEmptyString(sess.created_at) ??
        new Date().toISOString(),
    };
  }

  const id = nonEmptyString(raw.id) ?? fallbackId;
  const transcriptJsonl =
    typeof raw.transcriptJsonl === "string"
      ? raw.transcriptJsonl
      : typeof raw.transcript_jsonl === "string"
        ? raw.transcript_jsonl
        : typeof raw.content === "string"
          ? raw.content
          : null;
  if (transcriptJsonl === null) {
    return null;
  }
  return {
    id,
    channel: typeof raw.channel === "string" ? raw.channel : null,
    transcriptJsonl,
    summary: typeof raw.summary === "string" ? raw.summary : null,
    createdAt:
      nonEmptyString(raw.createdAt) ?? nonEmptyString(raw.created_at) ?? new Date().toISOString(),
  };
}

function buildDrilldownQueryScript(sessionId: string): string {
  return [
    `const id = ${JSON.stringify(sessionId)};`,
    "const row = sessions({ sessionId: id, limit: 1 }).find((s) => s.id === id) ?? null;",
    "if (!row) return null;",
    "const msgs = thread(row.id);",
    "return { session: row, messages: msgs };",
    "",
  ].join("\n");
}

function buildListSessionsAfterQueryScript(afterIso: string | undefined, limit: number): string {
  const safeLimit = Math.max(1, Math.floor(limit));
  const sessionSelect = afterIso
    ? [
        "const rows = sql(",
        '  "SELECT id, title, project, source, started_at, ended_at FROM sessions WHERE started_at > ? ORDER BY started_at ASC, id ASC LIMIT ?",',
        `  ${JSON.stringify(afterIso)},`,
        `  ${safeLimit},`,
        ");",
      ].join("\n")
    : [
        "const rows = sql(",
        '  "SELECT id, title, project, source, started_at, ended_at FROM (SELECT id, title, project, source, started_at, ended_at FROM sessions WHERE started_at IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT ?) ORDER BY started_at ASC, id ASC",',
        `  ${safeLimit},`,
        ");",
      ].join("\n");

  return [
    `const maxChars = ${SESSION_TRANSCRIPT_MAX_CHARS};`,
    sessionSelect,
    "return rows.map((row) => {",
    "  const msgs = sql(",
    "    \"SELECT role, text, timestamp FROM messages WHERE session_id = ? AND COALESCE(is_meta, 0) = 0 AND COALESCE(visibility, 'visible') = 'visible' AND text IS NOT NULL AND text != '' ORDER BY timestamp ASC, uuid ASC LIMIT 40\",",
    "    row.id,",
    "  );",
    "  const lines = [];",
    "  let used = 0;",
    "  for (const m of msgs) {",
    "    let text = String(m.text ?? '');",
    "    let line = JSON.stringify({ role: m.role ?? null, text, timestamp: m.timestamp ?? null });",
    "    const sep = lines.length > 0 ? 1 : 0;",
    "    if (used + sep + line.length > maxChars) {",
    "      if (lines.length === 0) {",
    "        const overhead = line.length - text.length;",
    "        const budget = Math.max(0, maxChars - overhead);",
    "        text = text.slice(0, budget);",
    "        line = JSON.stringify({ role: m.role ?? null, text, timestamp: m.timestamp ?? null }).slice(0, maxChars);",
    "        lines.push(line);",
    "      }",
    "      break;",
    "    }",
    "    lines.push(line);",
    "    used += sep + line.length;",
    "  }",
    "  return { session: row, transcriptJsonl: lines.join('\\n') };",
    "});",
    "",
  ].join("\n");
}

function normalizeObeliskSessionList(raw: unknown): L3Session[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const results: L3Session[] = [];
  for (const item of raw) {
    if (!isRecord(item) || isCliErrorPayload(item)) {
      continue;
    }
    const sess = isRecord(item.session) ? item.session : item;
    const rawId = nonEmptyString(sess.id);
    if (!rawId) {
      continue;
    }
    const id = rawId.startsWith("obelisk:") ? rawId : `obelisk:${rawId}`;

    let transcriptJsonl = "";
    if (typeof item.transcriptJsonl === "string") {
      transcriptJsonl = item.transcriptJsonl;
    } else if (Array.isArray(item.messages)) {
      transcriptJsonl = item.messages.map((msg) => JSON.stringify(msg)).join("\n");
    } else if (typeof sess.transcriptJsonl === "string") {
      transcriptJsonl = sess.transcriptJsonl;
    }
    if (transcriptJsonl.length > SESSION_TRANSCRIPT_MAX_CHARS) {
      transcriptJsonl = transcriptJsonl.slice(0, SESSION_TRANSCRIPT_MAX_CHARS);
    }

    results.push({
      id,
      channel: nonEmptyString(sess.source) ?? nonEmptyString(sess.channel),
      summary:
        nonEmptyString(sess.title) ?? nonEmptyString(sess.summary) ?? nonEmptyString(sess.project),
      transcriptJsonl,
      createdAt:
        nonEmptyString(sess.started_at) ??
        nonEmptyString(sess.ended_at) ??
        nonEmptyString(sess.createdAt) ??
        nonEmptyString(sess.created_at) ??
        new Date().toISOString(),
    });
  }
  return results;
}

function normalizeSessionId(id: string): string {
  return id.replace(/^obelisk:/, "");
}

const OBELISK_RRF_K = 60;

interface MergedObeliskHit {
  hit: ObeliskSearchHit;
  layer: "OBELISK" | "L3_LEDGER";
  rrfScore: number;
  order: number;
}

function formatProvenanceLabel(title: string, snippet: string): string {
  return (snippet ? `${title}: ${snippet}` : title).slice(0, 80);
}

/**
 * Read-only adapter for optional `@obelisk-apps/cli` (`obelisk`) with transparent L3Ledger fallback.
 * Uses `execFile` with argument arrays (never shell interpolation).
 * Ignores stderr warnings (e.g. Hermes schema v25, Node ExperimentalWarning: SQLite) when stdout parses cleanly.
 */
export class ObeliskAdapter {
  private readonly configuredBinPath?: string;
  private readonly timeoutMs: number;
  private readonly listTimeoutMs: number;
  private readonly execFileFn: ExecFileRunner;
  private resolvedBinPath: string | null = null;

  constructor(
    private readonly l3: L3Ledger,
    options?: ObeliskAdapterOptions,
  ) {
    this.configuredBinPath = options?.binPath ?? process.env.OBELISK_BIN;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.listTimeoutMs = options?.timeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
    this.execFileFn = options?.execFileFn ?? defaultExecFileRunner;
  }

  private async resolveBinPath(): Promise<string | null> {
    if (this.configuredBinPath) {
      return this.configuredBinPath;
    }
    if (this.resolvedBinPath !== null) {
      return this.resolvedBinPath;
    }
    try {
      const { stdout } = await this.execFileFn("which", ["obelisk"], {
        timeout: this.timeoutMs,
      });
      const candidate = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
      if (candidate.length > 0) {
        this.resolvedBinPath = candidate;
        return candidate;
      }
    } catch {
      // Do not cache lookup misses permanently so later installs are discovered
    }
    return null;
  }

  async status(): Promise<ObeliskStatus> {
    const binPath = await this.resolveBinPath();
    if (!binPath) {
      return {
        available: false,
        binPath: null,
        source: "l3_fallback",
        detail: "obelisk binary not found; using L3Ledger fallback",
      };
    }

    try {
      const { stdout } = await this.execFileFn(binPath, ["--version"], {
        timeout: this.timeoutMs,
      });
      return {
        available: true,
        binPath,
        source: "obelisk",
        detail: stdout.trim() || "obelisk available",
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        available: false,
        binPath,
        source: "l3_fallback",
        detail: `obelisk unavailable (${message}); using L3Ledger fallback`,
      };
    }
  }

  async search(query: string, limit: number = 10): Promise<ObeliskSearchResult> {
    const safeLimit = Math.max(1, Math.floor(limit));
    const binPath = await this.resolveBinPath();

    let extHits: ObeliskSearchHit[] | null = null;
    if (binPath && query.length > 0) {
      try {
        const { stdout } = await this.execFileFn(
          binPath,
          ["--search", query, "--limit", String(safeLimit)],
          { timeout: this.timeoutMs },
        );
        const parsed: unknown = JSON.parse(stdout);
        if (isCliErrorPayload(parsed)) {
          throw new Error(String((parsed as { error: unknown }).error));
        }
        extHits = normalizeObeliskHits(parsed).slice(0, safeLimit);
      } catch {
        // Fall through transparently to L3Ledger
        extHits = null;
      }
    }

    const localSessions = this.l3.searchSessions(query, safeLimit);
    const localHits: ObeliskSearchHit[] = localSessions.map((s) => ({
      id: s.id,
      title: s.summary ?? `Session ${s.id}`,
      snippet: s.transcriptJsonl.slice(0, SNIPPET_MAX_CHARS),
      createdAt: s.createdAt,
    }));

    const merged = new Map<string, MergedObeliskHit>();
    let order = 0;

    if (extHits) {
      for (let i = 0; i < extHits.length; i++) {
        const hit = extHits[i];
        if (!hit) continue;
        const key = normalizeSessionId(hit.sessionId ?? hit.id);
        const scoreDelta = 1 / (OBELISK_RRF_K + i + 1);
        const existing = merged.get(key);
        if (existing) {
          existing.rrfScore += scoreDelta;
        } else {
          merged.set(key, {
            hit,
            layer: "OBELISK",
            rrfScore: scoreDelta,
            order: order++,
          });
        }
      }
    }

    for (let j = 0; j < localHits.length; j++) {
      const hit = localHits[j];
      if (!hit) continue;
      const key = normalizeSessionId(hit.id);
      const scoreDelta = 1 / (OBELISK_RRF_K + j + 1);
      const existing = merged.get(key);
      if (existing) {
        existing.rrfScore += scoreDelta;
      } else {
        merged.set(key, {
          hit,
          layer: "L3_LEDGER",
          rrfScore: scoreDelta,
          order: order++,
        });
      }
    }

    const ranked = Array.from(merged.values())
      .sort((a, b) => {
        if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
        return a.order - b.order;
      })
      .slice(0, safeLimit);

    const hasObeliskHit = ranked.some((entry) => entry.layer === "OBELISK");
    const source: ObeliskSource =
      hasObeliskHit || (extHits !== null && ranked.length === 0) ? "obelisk" : "l3_fallback";

    return {
      source,
      hits: ranked.map((entry) => entry.hit),
      provenance: ranked.map((entry) =>
        MemoryProvenanceSchema.parse({
          layer: entry.layer,
          refId: entry.hit.id,
          label: formatProvenanceLabel(entry.hit.title, entry.hit.snippet),
          score: entry.hit.score,
          timestamp: entry.hit.createdAt,
        }),
      ),
    };
  }

  async drilldown(sessionId: string): Promise<ObeliskDrilldownResult> {
    const binPath = await this.resolveBinPath();
    const rawId = normalizeSessionId(sessionId);

    if (binPath && rawId.length > 0) {
      let queryDir: string | null = null;
      try {
        queryDir = await mkdtemp(join(tmpdir(), "pa-obelisk-query-"));
        const queryPath = join(queryDir, "drilldown.js");
        await writeFile(queryPath, buildDrilldownQueryScript(rawId), "utf8");

        const { stdout } = await this.execFileFn(binPath, ["--query", queryPath], {
          timeout: this.timeoutMs,
        });
        const parsed: unknown = JSON.parse(stdout);
        const session = normalizeObeliskSession(parsed, rawId);
        if (session) {
          return {
            source: "obelisk",
            session,
            provenance: [
              MemoryProvenanceSchema.parse({
                layer: "OBELISK",
                refId: session.id,
                label: (session.summary ?? session.id).slice(0, 80),
                timestamp: session.createdAt,
              }),
            ],
          };
        }
      } catch {
        // Fall through transparently to L3Ledger
      } finally {
        if (queryDir) {
          await rm(queryDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }

    const session =
      this.l3.drilldown(rawId) ?? (rawId !== sessionId ? this.l3.drilldown(sessionId) : null);
    return {
      source: "l3_fallback",
      session,
      provenance: session
        ? [
            MemoryProvenanceSchema.parse({
              layer: "L3_LEDGER",
              refId: session.id,
              label: (session.summary ?? session.id).slice(0, 80),
              timestamp: session.createdAt,
            }),
          ]
        : [],
    };
  }

  async rebuildIndex(): Promise<ObeliskRebuildResult> {
    const binPath = await this.resolveBinPath();
    if (!binPath) {
      return {
        ok: false,
        detail: "obelisk binary not found",
      };
    }

    try {
      const { stdout } = await this.execFileFn(binPath, ["--build"], {
        timeout: REBUILD_TIMEOUT_MS,
      });
      const trimmed = stdout.trim();
      if (trimmed.length > 0) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (isCliErrorPayload(parsed)) {
            return {
              ok: false,
              detail: String((parsed as { error: unknown }).error),
            };
          }
          if (isRecord(parsed) && parsed.ok === false) {
            return {
              ok: false,
              detail:
                typeof parsed.error === "string"
                  ? parsed.error
                  : typeof parsed.detail === "string"
                    ? parsed.detail
                    : trimmed,
            };
          }
          if (isRecord(parsed) && typeof parsed.db === "string") {
            return {
              ok: true,
              detail: `rebuilt ${parsed.db}`,
            };
          }
        } catch {
          // Non-JSON stdout with exit code 0: treat stdout as detail
        }
      }
      return {
        ok: true,
        detail: trimmed || "obelisk index rebuilt",
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        detail: message,
      };
    }
  }

  async listSessionsAfter(afterIso?: string, limit: number = 30): Promise<L3Session[]> {
    const binPath = await this.resolveBinPath();
    if (!binPath) {
      return [];
    }

    const safeLimit = Math.max(1, Math.floor(limit));
    let queryDir: string | null = null;
    try {
      queryDir = await mkdtemp(join(tmpdir(), "pa-obelisk-query-"));
      const queryPath = join(queryDir, "list-sessions.js");
      const trimmedAfter = afterIso && afterIso.length > 0 ? afterIso : undefined;
      await writeFile(
        queryPath,
        buildListSessionsAfterQueryScript(trimmedAfter, safeLimit),
        "utf8",
      );

      const { stdout } = await this.execFileFn(binPath, ["--query", queryPath], {
        timeout: this.listTimeoutMs,
      });
      const parsed: unknown = JSON.parse(stdout);
      if (isCliErrorPayload(parsed)) {
        return [];
      }
      return normalizeObeliskSessionList(parsed).slice(0, safeLimit);
    } catch {
      return [];
    } finally {
      if (queryDir) {
        await rm(queryDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}
