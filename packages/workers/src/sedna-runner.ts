import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ExecFn = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

export interface SednaHandoffPayload {
  handOff: true;
  reason: string;
  spaceId?: string;
  tabId?: string;
  resumeHint: string;
  url?: string;
  raw?: Record<string, unknown>;
}

export interface SednaRunResult {
  ok: boolean;
  exitCode: number;
  value?: unknown;
  logs: string[];
  durationMs?: number;
  stdout: string;
  stderr: string;
  handOff?: SednaHandoffPayload;
}

export interface SednaCommandResult<T = unknown> {
  ok: boolean;
  exitCode: number;
  data?: T;
  stdout: string;
  stderr: string;
}

export interface SednaContextOptions {
  profile?: string;
  domain?: string;
  limit?: number;
}

export interface SednaRunOptions {
  timeoutMs?: number;
  reset?: boolean;
  signal?: AbortSignal;
}

export interface SednaCollectOptions {
  mode?: "auto" | "page" | "apis" | "fetch";
  profile?: string;
  auth?: "detect" | "handoff";
}

export interface SednaSkillRunOptions {
  sessionId?: string;
  timeoutMs?: number;
}

export interface SednaRunnerOptions {
  binPath?: string;
  exec?: ExecFn;
  defaultTimeoutMs?: number;
}

export const DEFAULT_SEDNA_BIN =
  process.env.SEDNA_BIN ?? path.join(os.homedir(), ".local", "bin", "sedna");

export function defaultExec(cmd: string, args: string[], opts?: ExecOptions): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd: opts?.cwd,
        env: opts?.env ? { ...process.env, ...opts.env } : process.env,
        timeout: opts?.timeoutMs,
        signal: opts?.signal,
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        const errWithCode = error as NodeJS.ErrnoException & { code?: number | string };
        const exitCode = typeof errWithCode.code === "number" ? errWithCode.code : 1;
        resolve({
          exitCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr || error.message),
        });
      },
    );
  });
}

function parseJsonSafe(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Try last non-empty line if stdout contains preamble logs
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (line === undefined) continue;
      try {
        return JSON.parse(line);
      } catch {
        // continue
      }
    }
    return undefined;
  }
}

function asHandoffObject(candidate: unknown): SednaHandoffPayload | undefined {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return undefined;
  }
  const obj = candidate as Record<string, unknown>;
  const isMarker =
    obj.__pa_handoff__ === true ||
    obj.handOff === true ||
    obj.handoff === true ||
    (typeof obj.handOff === "object" && obj.handOff !== null);

  if (!isMarker) {
    return undefined;
  }

  const nested =
    typeof obj.handOff === "object" && obj.handOff !== null
      ? (obj.handOff as Record<string, unknown>)
      : obj;

  const reason =
    typeof nested.reason === "string" && nested.reason.length > 0
      ? nested.reason
      : typeof obj.reason === "string" && obj.reason.length > 0
        ? obj.reason
        : "Human intervention requested by Sedna script";

  const resumeHint =
    typeof nested.resumeHint === "string" && nested.resumeHint.length > 0
      ? nested.resumeHint
      : typeof obj.resumeHint === "string" && obj.resumeHint.length > 0
        ? obj.resumeHint
        : "Complete the action in Sedna, then resume this task.";

  const spaceId =
    typeof nested.spaceId === "string"
      ? nested.spaceId
      : typeof obj.spaceId === "string"
        ? obj.spaceId
        : undefined;

  const tabId =
    typeof nested.tabId === "string"
      ? nested.tabId
      : typeof obj.tabId === "string"
        ? obj.tabId
        : undefined;

  const url =
    typeof nested.url === "string" ? nested.url : typeof obj.url === "string" ? obj.url : undefined;

  return {
    handOff: true,
    reason,
    ...(spaceId !== undefined ? { spaceId } : {}),
    ...(tabId !== undefined ? { tabId } : {}),
    resumeHint,
    ...(url !== undefined ? { url } : {}),
    raw: obj,
  };
}

export function detectHandOff(
  value: unknown,
  logs: string[],
  stdout: string,
): SednaHandoffPayload | undefined {
  const fromValue = asHandoffObject(value);
  if (fromValue) return fromValue;

  for (const log of logs) {
    if (log.includes("__pa_handoff__") || log.includes("handOff")) {
      const parsed = parseJsonSafe(log);
      const fromLog = asHandoffObject(parsed);
      if (fromLog) return fromLog;
    }
  }

  for (const line of stdout.split(/\r?\n/)) {
    if (line.includes("__pa_handoff__") || line.includes("handOff")) {
      const parsed = parseJsonSafe(line);
      const fromLine = asHandoffObject(parsed);
      if (fromLine) return fromLine;
    }
  }

  return undefined;
}

export class SednaRunner {
  private readonly binPath: string;
  private readonly exec: ExecFn;
  private readonly defaultTimeoutMs: number;

  constructor(options: SednaRunnerOptions = {}) {
    this.binPath = options.binPath ?? DEFAULT_SEDNA_BIN;
    this.exec = options.exec ?? defaultExec;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  }

  private async runJsonCommand<T = unknown>(
    args: string[],
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<SednaCommandResult<T>> {
    const res = await this.exec(this.binPath, args, {
      timeoutMs: opts?.timeoutMs ?? this.defaultTimeoutMs,
      signal: opts?.signal,
    });
    const parsed = parseJsonSafe(res.stdout) as T | undefined;
    return {
      ok: res.exitCode === 0,
      exitCode: res.exitCode,
      data: parsed,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }

  doctor(): Promise<SednaCommandResult> {
    return this.runJsonCommand(["doctor", "--json"]);
  }

  status(): Promise<SednaCommandResult> {
    return this.runJsonCommand(["status", "--json"]);
  }

  authStatus(): Promise<SednaCommandResult> {
    return this.runJsonCommand(["auth", "status", "--json"]);
  }

  context(opts: SednaContextOptions = {}): Promise<SednaCommandResult> {
    const args = ["context"];
    if (opts.profile) args.push("--profile", opts.profile);
    if (opts.domain) args.push("--domain", opts.domain);
    if (opts.limit !== undefined) args.push("--limit", String(opts.limit));
    args.push("--json");
    return this.runJsonCommand(args);
  }

  async run(
    sessionId: string,
    script: string,
    opts: SednaRunOptions = {},
  ): Promise<SednaRunResult> {
    const args = ["run", "--session", sessionId];
    if (opts.reset) args.push("--reset");
    if (opts.timeoutMs !== undefined) {
      args.push("--timeout-ms", String(opts.timeoutMs));
    }
    args.push("--json", "-e", script);

    const res = await this.exec(this.binPath, args, {
      timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
      signal: opts.signal,
    });

    const parsed = parseJsonSafe(res.stdout);
    let value: unknown = parsed;
    let logs: string[] = [];
    let durationMs: number | undefined;

    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if ("value" in obj || "logs" in obj || "duration_ms" in obj) {
        value = obj.value;
        if (Array.isArray(obj.logs)) {
          logs = obj.logs.map((l) => (typeof l === "string" ? l : JSON.stringify(l)));
        }
        if (typeof obj.duration_ms === "number") {
          durationMs = obj.duration_ms;
        }
      }
    }

    const handOff = detectHandOff(value, logs, res.stdout);

    return {
      ok: res.exitCode === 0,
      exitCode: res.exitCode,
      value,
      logs,
      ...(durationMs !== undefined ? { durationMs } : {}),
      stdout: res.stdout,
      stderr: res.stderr,
      ...(handOff ? { handOff } : {}),
    };
  }

  collect(urls: string[], opts: SednaCollectOptions = {}): Promise<SednaCommandResult> {
    if (urls.length === 0) {
      throw new Error("SednaRunner.collect requires at least one URL");
    }
    const args = ["collect"];
    if (opts.mode) args.push("--mode", opts.mode);
    if (opts.profile) args.push("--profile", opts.profile);
    if (opts.auth) args.push("--auth", opts.auth);
    args.push("--json", ...urls);
    return this.runJsonCommand(args);
  }

  skillList(): Promise<SednaCommandResult> {
    return this.runJsonCommand(["skill", "list", "--json"]);
  }

  skillRun(
    name: string,
    params?: Record<string, unknown>,
    opts: SednaSkillRunOptions = {},
  ): Promise<SednaCommandResult> {
    const args = ["skill", "run", name];
    if (params !== undefined) {
      args.push("--args", JSON.stringify(params));
    }
    if (opts.sessionId) args.push("--session", opts.sessionId);
    if (opts.timeoutMs !== undefined) {
      args.push("--timeout-ms", String(opts.timeoutMs));
    }
    args.push("--json");
    return this.runJsonCommand(args, { timeoutMs: opts.timeoutMs });
  }
}
