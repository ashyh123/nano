import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HerdrAgentKind } from "@pa/protocol";
import {
  createWorktree as createGitWorktree,
  type RemoveWorktreeOptions,
  removeWorktree as removeGitWorktree,
  type WorktreeInfo,
} from "./git-worktree.js";
import type { ExecFileFn, InstalledAgentCheck } from "./herdr-adapter.js";

const execFileAsync = promisify(execFile);
const TIMEOUT_PATTERN = /timed?\s*out/i;
const DEFAULT_AGENT_KINDS: HerdrAgentKind[] = ["gemini", "codex", "devin", "pi", "agy"];

export interface TernAdapterOptions {
  ternBin?: string;
  socketPath?: string;
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFileFn;
}

export interface TernStatus {
  available: boolean;
  sessionCount: number;
  paneCount: number;
  clientCount: number;
  raw?: unknown;
}

export interface TernBlockInfo {
  id: string;
  title: string;
  cwd: string;
  program?: string;
  args?: string[];
  command?: string;
  exited: number | null;
  keepOpen: boolean;
  focused: boolean;
  live: boolean;
}

export interface TernSessionInfo {
  id: string;
  name: string;
  shown: boolean;
  blocks: TernBlockInfo[];
}

export interface TernCreatedBlock {
  sessionId: string;
  tabId: string;
  blockId: string;
}

export interface TernNewSessionInput {
  name: string;
  cwd: string;
  command?: string[];
  keepOpen?: boolean;
  endOnSuccess?: boolean;
  disableTsp?: boolean;
}

export interface TernCaptureOptions {
  scrollback?: boolean;
  surfaces?: boolean;
  ansi?: boolean;
}

export interface TernWaitOptions {
  until?: "exit" | "prompt" | { idleMs: number };
  timeoutSeconds?: number;
}

export interface TernWaitResult {
  blockId: string;
  status?: number;
  timedOut: boolean;
  raw?: unknown;
}

export type TernWorktreeResult = WorktreeInfo & { backend: "git-worktree" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringifyId(value: unknown): string | undefined {
  if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  return undefined;
}

function parseBlock(raw: unknown): TernBlockInfo | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = stringifyId(raw.id);
  if (id === undefined) {
    return null;
  }
  const block: TernBlockInfo = {
    id,
    title: typeof raw.title === "string" ? raw.title : "",
    cwd: typeof raw.cwd === "string" ? raw.cwd : "",
    exited: typeof raw.exited === "number" ? raw.exited : null,
    keepOpen: raw.keep_open === true,
    focused: raw.focused === true,
    live: raw.live === true,
  };
  if (typeof raw.program === "string") {
    block.program = raw.program;
  }
  if (Array.isArray(raw.args)) {
    block.args = raw.args.filter((arg): arg is string => typeof arg === "string");
  }
  if (typeof raw.command === "string") {
    block.command = raw.command;
  }
  return block;
}

function parseSession(raw: unknown): TernSessionInfo | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = stringifyId(raw.id);
  if (id === undefined) {
    return null;
  }
  const blocks: TernBlockInfo[] = [];
  if (Array.isArray(raw.tabs)) {
    for (const tab of raw.tabs) {
      if (!isRecord(tab) || !Array.isArray(tab.blocks)) {
        continue;
      }
      for (const rawBlock of tab.blocks) {
        const block = parseBlock(rawBlock);
        if (block) {
          blocks.push(block);
        }
      }
    }
  }
  return {
    id,
    name: typeof raw.name === "string" ? raw.name : "",
    shown: raw.shown === true,
    blocks,
  };
}

function tryParseJsonRecord(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isTimeoutError(err: unknown): boolean {
  if (!isRecord(err)) {
    return false;
  }
  if (err.code === "ETIMEDOUT" || err.killed === true) {
    return true;
  }
  const stderr = typeof err.stderr === "string" ? err.stderr : "";
  const stdout = typeof err.stdout === "string" ? err.stdout : "";
  const message = typeof err.message === "string" ? err.message : "";
  return (
    TIMEOUT_PATTERN.test(stderr) || TIMEOUT_PATTERN.test(stdout) || TIMEOUT_PATTERN.test(message)
  );
}

function buildEnv(options: TernAdapterOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  if (options.socketPath) {
    env.TERN_DAEMON_SOCKET = options.socketPath;
  }
  if (options.configDir) {
    env.TERN_CONFIG_DIR = options.configDir;
  }
  return env;
}

export class TernAdapter {
  private readonly ternBin: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly exec: ExecFileFn;

  constructor(options: TernAdapterOptions = {}) {
    this.ternBin = options.ternBin ?? "tern";
    this.env = buildEnv(options);
    this.exec =
      options.exec ??
      (async (file, args, opts) => {
        const res = await execFileAsync(file, args, { ...opts, encoding: "utf8" });
        return { stdout: res.stdout, stderr: res.stderr };
      });
  }

  async status(): Promise<TernStatus> {
    try {
      const { stdout } = await this.exec(this.ternBin, ["inspect", "--json"], {
        env: this.env,
        timeout: 3000,
      });
      const parsed: unknown = JSON.parse(stdout);
      if (!isRecord(parsed)) {
        return { available: false, sessionCount: 0, paneCount: 0, clientCount: 0 };
      }
      return {
        available: true,
        sessionCount: Array.isArray(parsed.sessions) ? parsed.sessions.length : 0,
        paneCount: Array.isArray(parsed.panes) ? parsed.panes.length : 0,
        clientCount: Array.isArray(parsed.clients) ? parsed.clients.length : 0,
        raw: parsed,
      };
    } catch {
      return { available: false, sessionCount: 0, paneCount: 0, clientCount: 0 };
    }
  }

  async isAvailable(): Promise<boolean> {
    const st = await this.status();
    return st.available;
  }

  async listSessions(): Promise<TernSessionInfo[]> {
    const { stdout } = await this.exec(this.ternBin, ["ls", "--json"], {
      env: this.env,
    });
    const parsed: unknown = JSON.parse(stdout);
    if (!isRecord(parsed) || !Array.isArray(parsed.sessions)) {
      return [];
    }
    const sessions: TernSessionInfo[] = [];
    for (const rawSession of parsed.sessions) {
      const session = parseSession(rawSession);
      if (session) {
        sessions.push(session);
      }
    }
    return sessions;
  }

  async newSession(input: TernNewSessionInput): Promise<TernCreatedBlock> {
    const args = ["new", "session", input.name, "--cwd", input.cwd];
    const keepOpen = input.keepOpen ?? true;
    if (keepOpen) {
      args.push("--keep-open");
    }
    if (input.endOnSuccess) {
      args.push("--end-on-success");
    }
    args.push("--json");
    if (input.command && input.command.length > 0) {
      const disableTsp = input.disableTsp ?? true;
      const commandArgs = disableTsp ? ["env", "TERN_TSP=0", ...input.command] : input.command;
      args.push("--", ...commandArgs);
    }

    const { stdout } = await this.exec(this.ternBin, args, {
      env: this.env,
    });
    const parsed: unknown = JSON.parse(stdout);
    if (!isRecord(parsed)) {
      throw new Error("Unexpected non-object JSON response from tern new session");
    }
    const sessionId = stringifyId(parsed.session);
    const tabId = stringifyId(parsed.tab);
    const blockId = stringifyId(parsed.block);
    if (sessionId === undefined || tabId === undefined || blockId === undefined) {
      throw new Error(
        `Incomplete response from tern new session: expected session, tab, and block IDs`,
      );
    }
    return { sessionId, tabId, blockId };
  }

  async capture(blockId: string, opts: TernCaptureOptions = {}): Promise<string> {
    const args = ["capture", blockId];
    if (opts.scrollback) {
      args.push("--scrollback");
    }
    if (opts.surfaces) {
      args.push("--surfaces");
    }
    if (opts.ansi) {
      args.push("--ansi");
    }
    args.push("--json");
    const { stdout } = await this.exec(this.ternBin, args, {
      env: this.env,
    });
    const parsed: unknown = JSON.parse(stdout);
    if (!isRecord(parsed)) {
      throw new Error("Unexpected non-object JSON response from tern capture");
    }
    return typeof parsed.text === "string" ? parsed.text : "";
  }

  async sendText(blockId: string, text: string): Promise<void> {
    await this.exec(this.ternBin, ["send", blockId, "text", text, "--json"], {
      env: this.env,
    });
  }

  async sendPaste(blockId: string, text: string): Promise<void> {
    await this.exec(this.ternBin, ["send", blockId, "paste", text, "--json"], {
      env: this.env,
    });
  }

  async sendKeys(blockId: string, keys: string[]): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    await this.exec(this.ternBin, ["send", blockId, "keys", ...keys, "--json"], {
      env: this.env,
    });
  }

  async wait(blockId: string, opts: TernWaitOptions = {}): Promise<TernWaitResult> {
    const until = opts.until ?? "exit";
    let untilArg: string;
    if (until === "exit" || until === "prompt") {
      untilArg = until;
    } else {
      untilArg = `idle=${until.idleMs}`;
    }

    const args = ["wait", blockId, "--until", untilArg];
    const execOpts: { env: NodeJS.ProcessEnv; timeout?: number } = { env: this.env };
    if (opts.timeoutSeconds !== undefined) {
      args.push("--timeout", String(opts.timeoutSeconds));
      execOpts.timeout = Math.ceil(opts.timeoutSeconds * 1000) + 5000;
    }
    args.push("--json");

    try {
      const { stdout } = await this.exec(this.ternBin, args, execOpts);
      const parsed: unknown = JSON.parse(stdout);
      if (!isRecord(parsed)) {
        return { blockId, timedOut: false, raw: parsed };
      }
      const result: TernWaitResult = {
        blockId: stringifyId(parsed.block) ?? blockId,
        timedOut: false,
        raw: parsed,
      };
      if (typeof parsed.status === "number") {
        result.status = parsed.status;
      }
      return result;
    } catch (err) {
      if (isRecord(err) && typeof err.stdout === "string") {
        const parsed = tryParseJsonRecord(err.stdout);
        if (parsed && typeof parsed.status === "number") {
          return {
            blockId: stringifyId(parsed.block) ?? blockId,
            status: parsed.status,
            timedOut: false,
            raw: parsed,
          };
        }
      }
      if (isTimeoutError(err)) {
        return { blockId, timedOut: true };
      }
      throw err;
    }
  }

  async processInfo(blockId: string): Promise<Record<string, unknown> | null> {
    try {
      const { stdout } = await this.exec(this.ternBin, ["process", blockId, "--json"], {
        env: this.env,
      });
      const parsed: unknown = JSON.parse(stdout);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async closeBlock(blockId: string): Promise<void> {
    await this.exec(this.ternBin, ["close", blockId, "--json"], {
      env: this.env,
    });
  }

  async killSession(sessionIdOrName: string): Promise<void> {
    await this.exec(this.ternBin, ["kill", "session", sessionIdOrName, "--json"], {
      env: this.env,
    });
  }

  async createWorktree(
    repoRoot: string,
    taskId: string,
    baseBranch?: string,
  ): Promise<TernWorktreeResult> {
    const info = await createGitWorktree(repoRoot, taskId, baseBranch);
    return {
      ...info,
      backend: "git-worktree",
    };
  }

  async removeWorktree(
    repoRoot: string,
    worktreePath: string,
    options?: RemoveWorktreeOptions,
  ): Promise<void> {
    await removeGitWorktree(repoRoot, worktreePath, options);
  }

  async checkInstalledAgents(
    kinds: HerdrAgentKind[] = DEFAULT_AGENT_KINDS,
  ): Promise<InstalledAgentCheck[]> {
    const results: InstalledAgentCheck[] = [];
    for (const kind of kinds) {
      try {
        const { stdout } = await this.exec("which", [kind], {
          env: this.env,
          timeout: 2000,
        });
        const binPath = stdout.trim();
        results.push({
          kind,
          installed: binPath.length > 0,
          path: binPath || undefined,
        });
      } catch {
        results.push({ kind, installed: false });
      }
    }
    return results;
  }
}
