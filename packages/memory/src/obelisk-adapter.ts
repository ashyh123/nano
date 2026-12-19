import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type MemoryProvenance, MemoryProvenanceSchema } from "@pa/protocol";
import type { L3Ledger, L3Session } from "./l3-ledger.js";

const execFileAsync = promisify(execFile);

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
    timeout: options.timeout ?? 5_000,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
}

function normalizeObeliskHits(raw: unknown): ObeliskSearchHit[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && raw !== null && Array.isArray((raw as { hits?: unknown }).hits)
      ? (raw as { hits: unknown[] }).hits
      : [];

  const hits: ObeliskSearchHit[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" && obj.id ? obj.id : null;
    if (!id) continue;
    const title = typeof obj.title === "string" && obj.title ? obj.title : id;
    const snippet =
      typeof obj.snippet === "string"
        ? obj.snippet
        : typeof obj.summary === "string"
          ? obj.summary
          : "";
    const createdAt =
      typeof obj.createdAt === "string" && obj.createdAt
        ? obj.createdAt
        : typeof obj.created_at === "string" && obj.created_at
          ? obj.created_at
          : new Date().toISOString();
    const score = typeof obj.score === "number" ? obj.score : undefined;
    hits.push({ id, title, snippet, createdAt, score });
  }
  return hits;
}

function normalizeObeliskSession(raw: unknown, fallbackId: string): L3Session | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" && obj.id ? obj.id : fallbackId;
  const transcriptJsonl =
    typeof obj.transcriptJsonl === "string"
      ? obj.transcriptJsonl
      : typeof obj.transcript_jsonl === "string"
        ? obj.transcript_jsonl
        : typeof obj.content === "string"
          ? obj.content
          : null;
  if (transcriptJsonl === null) {
    return null;
  }
  return {
    id,
    channel: typeof obj.channel === "string" ? obj.channel : null,
    transcriptJsonl,
    summary: typeof obj.summary === "string" ? obj.summary : null,
    createdAt:
      typeof obj.createdAt === "string" && obj.createdAt
        ? obj.createdAt
        : typeof obj.created_at === "string" && obj.created_at
          ? obj.created_at
          : new Date().toISOString(),
  };
}

/**
 * Read-only adapter for optional `obelisk` CLI with transparent L3Ledger fallback.
 * Uses `execFile` with argument arrays (never shell interpolation).
 */
export class ObeliskAdapter {
  private readonly configuredBinPath?: string;
  private readonly timeoutMs: number;
  private readonly execFileFn: ExecFileRunner;
  private resolvedBinPath: string | null | undefined = undefined;

  constructor(
    private readonly l3: L3Ledger,
    options?: ObeliskAdapterOptions,
  ) {
    this.configuredBinPath = options?.binPath ?? process.env.OBELISK_BIN;
    this.timeoutMs = options?.timeoutMs ?? 5_000;
    this.execFileFn = options?.execFileFn ?? defaultExecFileRunner;
  }

  private async resolveBinPath(): Promise<string | null> {
    if (this.configuredBinPath) {
      return this.configuredBinPath;
    }
    if (this.resolvedBinPath !== undefined) {
      return this.resolvedBinPath;
    }
    try {
      const { stdout } = await this.execFileFn("which", ["obelisk"], {
        timeout: this.timeoutMs,
      });
      const candidate = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
      this.resolvedBinPath = candidate.length > 0 ? candidate : null;
    } catch {
      this.resolvedBinPath = null;
    }
    return this.resolvedBinPath;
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
    const safeLimit = Math.max(1, limit);
    const binPath = await this.resolveBinPath();

    if (binPath) {
      try {
        const { stdout } = await this.execFileFn(
          binPath,
          ["search", "--json", "--limit", String(safeLimit), query],
          { timeout: this.timeoutMs },
        );
        const parsed: unknown = JSON.parse(stdout);
        const hits = normalizeObeliskHits(parsed).slice(0, safeLimit);
        return {
          source: "obelisk",
          hits,
          provenance: hits.map((hit) =>
            MemoryProvenanceSchema.parse({
              layer: "OBELISK",
              refId: hit.id,
              label: `${hit.title}: ${hit.snippet}`.slice(0, 80),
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
      snippet: s.transcriptJsonl.slice(0, 160),
      createdAt: s.createdAt,
    }));

    return {
      source: "l3_fallback",
      hits,
      provenance: hits.map((hit) =>
        MemoryProvenanceSchema.parse({
          layer: "L3_LEDGER",
          refId: hit.id,
          label: `${hit.title}: ${hit.snippet}`.slice(0, 80),
          timestamp: hit.createdAt,
        }),
      ),
    };
  }

  async drilldown(sessionId: string): Promise<ObeliskDrilldownResult> {
    const binPath = await this.resolveBinPath();

    if (binPath) {
      try {
        const { stdout } = await this.execFileFn(binPath, ["show", "--json", sessionId], {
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
