import os from "node:os";
import path from "node:path";
import { defaultExec, type ExecFn, type ExecOptions } from "./sedna-runner.js";

export interface EgoBrowserHandoffPayload {
  handOff: true;
  reason: string;
  spaceId?: string;
  spaceName?: string;
  tabId?: string;
  resumeHint: string;
  url?: string;
  raw?: Record<string, unknown>;
}

export interface EgoBrowserSpaceStatus {
  raw: string;
  spaces: Array<{
    id: number;
    name: string;
    state: string;
    details: string;
  }>;
}

export interface EgoBrowserRunResult {
  ok: boolean;
  exitCode: number;
  value?: unknown;
  logs: string[];
  stdout: string;
  stderr: string;
  spaceStatus?: EgoBrowserSpaceStatus;
  handOff?: EgoBrowserHandoffPayload;
}

export interface EgoBrowserRunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface EgoBrowserRunnerOptions {
  binPath?: string;
  exec?: ExecFn;
  defaultTimeoutMs?: number;
}

export const DEFAULT_EGO_BROWSER_BIN =
  process.env.EGO_BROWSER_BIN ?? path.join(os.homedir(), ".local", "bin", "ego-browser");

const FOOTER_LINE_RE = /^\[([^\]]+)\]$/;
const FOOTER_ENTRY_RE = /^(\d+)\s+"([^"]*)"\s+(ready|finished|user_control|closed)(?::\s*(.*))?$/;

function parseJsonSafe(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export function parseEgoStatusFooter(line: string): EgoBrowserSpaceStatus | undefined {
  const m = FOOTER_LINE_RE.exec(line.trim());
  if (!m?.[1]) return undefined;
  const inner = m[1].trim();
  const segments = inner
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return undefined;
  const spaces: EgoBrowserSpaceStatus["spaces"] = [];
  for (const seg of segments) {
    const em = FOOTER_ENTRY_RE.exec(seg);
    if (!em) return undefined;
    spaces.push({
      id: Number(em[1]),
      name: em[2] ?? "",
      state: em[3] ?? "",
      details: (em[4] ?? "").trim(),
    });
  }
  return { raw: line.trim(), spaces };
}

function asHandoffPayload(obj: unknown): EgoBrowserHandoffPayload | undefined {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
  const rec = obj as Record<string, unknown>;
  const isHandOff = rec.handOff === true || rec.hand_off === true || rec.status === "hand_off";
  if (!isHandOff) return undefined;
  const reason =
    typeof rec.reason === "string" && rec.reason.trim().length > 0
      ? rec.reason.trim()
      : "User action required in EgoLite browser";
  const spaceId =
    typeof rec.spaceId === "string"
      ? rec.spaceId
      : typeof rec.space_id === "string"
        ? rec.space_id
        : undefined;
  const spaceName =
    typeof rec.spaceName === "string"
      ? rec.spaceName
      : typeof rec.space_name === "string"
        ? rec.space_name
        : undefined;
  const tabId =
    typeof rec.tabId === "string"
      ? rec.tabId
      : typeof rec.tab_id === "string"
        ? rec.tab_id
        : undefined;
  const resumeHint =
    typeof rec.resumeHint === "string" && rec.resumeHint.trim().length > 0
      ? rec.resumeHint.trim()
      : typeof rec.resume_hint === "string" && rec.resume_hint.trim().length > 0
        ? rec.resume_hint.trim()
        : "Complete the manual step in EgoLite and resume the task.";
  const url = typeof rec.url === "string" ? rec.url : undefined;
  return {
    handOff: true,
    reason,
    ...(spaceId !== undefined ? { spaceId } : {}),
    ...(spaceName !== undefined ? { spaceName } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
    resumeHint,
    ...(url !== undefined ? { url } : {}),
    raw: rec,
  };
}

export class EgoBrowserRunner {
  readonly binPath: string;
  private readonly exec: ExecFn;
  private readonly defaultTimeoutMs: number;

  constructor(options: EgoBrowserRunnerOptions = {}) {
    this.binPath = options.binPath ?? DEFAULT_EGO_BROWSER_BIN;
    this.exec = options.exec ?? defaultExec;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
  }

  async run(script: string, opts: EgoBrowserRunOptions = {}): Promise<EgoBrowserRunResult> {
    const execOpts: ExecOptions = {
      timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
      signal: opts.signal,
    };
    const res = await this.exec(this.binPath, ["nodejs", "-e", script], execOpts);
    const lines = res.stdout.split(/\r?\n/);

    let spaceStatus: EgoBrowserSpaceStatus | undefined;
    const contentLines: string[] = [];
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i] ?? "";
      if (!spaceStatus && line.trim().length > 0) {
        const parsedFooter = parseEgoStatusFooter(line);
        if (parsedFooter) {
          spaceStatus = parsedFooter;
          continue;
        }
      }
      contentLines.unshift(line);
    }

    const nonEmptyLines = contentLines.map((l) => l.trim()).filter(Boolean);
    let value: unknown;
    let handOff: EgoBrowserHandoffPayload | undefined;

    for (let i = nonEmptyLines.length - 1; i >= 0; i--) {
      const parsed = parseJsonSafe(nonEmptyLines[i] ?? "");
      if (parsed !== undefined) {
        if (value === undefined) value = parsed;
        if (!handOff) {
          handOff = asHandoffPayload(parsed);
        }
      }
    }

    if (value === undefined && nonEmptyLines.length > 0) {
      value = nonEmptyLines.join("\n");
    }

    if (!handOff && spaceStatus) {
      const delegated = spaceStatus.spaces.find((s) => s.state === "user_control");
      if (delegated) {
        handOff = {
          handOff: true,
          reason: `EgoLite space "${delegated.name || delegated.id}" handed off to user control`,
          spaceId: String(delegated.id),
          ...(delegated.name ? { spaceName: delegated.name } : {}),
          resumeHint: `Complete the required step in EgoLite space "${delegated.name || delegated.id}" and resume the task.`,
        };
      }
    }

    if (!handOff && res.exitCode === 0 && /\.handOff\s*\(/.test(script)) {
      handOff = {
        handOff: true,
        reason: "EgoLite task called handOff() for manual user action",
        resumeHint: "Complete the required step in EgoLite and resume the task.",
      };
    }

    return {
      ok: res.exitCode === 0,
      exitCode: res.exitCode,
      ...(value !== undefined ? { value } : {}),
      logs: nonEmptyLines,
      stdout: res.stdout,
      stderr: res.stderr,
      ...(spaceStatus ? { spaceStatus } : {}),
      ...(handOff ? { handOff } : {}),
    };
  }

  async listSpaces(opts: EgoBrowserRunOptions = {}): Promise<EgoBrowserRunResult> {
    return this.run("console.log(JSON.stringify(await listTaskSpaces()))", opts);
  }

  async skill(
    opts: EgoBrowserRunOptions = {},
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    const res = await this.exec(this.binPath, ["skill"], {
      timeoutMs: opts.timeoutMs ?? 15_000,
      signal: opts.signal,
    });
    return { ok: res.exitCode === 0, stdout: res.stdout, stderr: res.stderr };
  }
}
