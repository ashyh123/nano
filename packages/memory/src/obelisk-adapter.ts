import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type MemoryProvenance, MemoryProvenanceSchema } from "@pa/protocol";
import type { L3Ledger, L3Session } from "./l3-ledger.js";

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const SNIPPET_MAX_CHARS = 160;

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
  private readonly execFileFn: ExecFileRunner;
  private resolvedBinPath: string | null = null;

  constructor(
    private readonly l3: L3Ledger,
    options?: ObeliskAdapterOptions,
  ) {
    this.configuredBinPath = options?.binPath ?? process.env.OBELISK_BIN;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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
        const hits = normalizeObeliskHits(parsed).slice(0, safeLimit);
        return {
          source: "obelisk",
          hits,
          provenance: hits.map((hit) =>
            MemoryProvenanceSchema.parse({
              layer: "OBELISK",
              refId: hit.id,
              label: formatProvenanceLabel(hit.title, hit.snippet),
              score: hit.score,
              timestamp: hit.createdAt,
            }),
          ),
        };
      } catch {
        // Fall through transparently to L3Ledger
      }
    }

    const sessions = this.l3.searchSessions(query, safeLimit);
    const hits: ObeliskSearchHit[] = sessions.map((s) => ({
      id: s.id,
      title: s.summary ?? `Session ${s.id}`,
      snippet: s.transcriptJsonl.slice(0, SNIPPET_MAX_CHARS),
      createdAt: s.createdAt,
    }));

    return {
      source: "l3_fallback",
      hits,
      provenance: hits.map((hit) =>
        MemoryProvenanceSchema.parse({
          layer: "L3_LEDGER",
          refId: hit.id,
          label: formatProvenanceLabel(hit.title, hit.snippet),
          timestamp: hit.createdAt,
        }),
      ),
    };
  }

  async drilldown(sessionId: string): Promise<ObeliskDrilldownResult> {
    const binPath = await this.resolveBinPath();

    if (binPath && sessionId.length > 0) {
      let queryDir: string | null = null;
      try {
        queryDir = await mkdtemp(join(tmpdir(), "pa-obelisk-query-"));
        const queryPath = join(queryDir, "drilldown.js");
        await writeFile(queryPath, buildDrilldownQueryScript(sessionId), "utf8");

        const { stdout } = await this.execFileFn(binPath, ["--query", queryPath], {
          timeout: this.timeoutMs,
        });
        const parsed: unknown = JSON.parse(stdout);
        const session = normalizeObeliskSession(parsed, sessionId);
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

    const session = this.l3.drilldown(sessionId);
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
}
