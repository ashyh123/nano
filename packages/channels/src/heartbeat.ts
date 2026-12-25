import crypto from "node:crypto";
import fs from "node:fs";
import { type LayeredCard, LayeredCardSchema } from "@pa/protocol";

export const HEARTBEAT_OK_TOKEN = "HEARTBEAT_OK";
export const DEFAULT_HEARTBEAT_MIN_INTERVAL_MS = 15 * 60 * 1000;

export interface HeartbeatRunnerOptions {
  heartbeatFilePath: string;
  evaluate: (checklistMarkdown: string) => Promise<string>;
  minIntervalMs?: number;
  now?: () => number;
}

export type HeartbeatSkipReason = "no_heartbeat_file" | "already_running" | "cooldown";

export type HeartbeatRunResult =
  | { status: "skipped"; reason: HeartbeatSkipReason }
  | { status: "ok_silent" }
  | { status: "alert"; summary: string; card: LayeredCard };

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const EDGE_PUNCTUATION_RE =
  /^[\s`*_~"'.,:;!?()[\]{}<>。！？，；：（）【】-]+|[\s`*_~"'.,:;!?()[\]{}<>。！？，；：（）【】-]+$/g;

export function hasActionableHeartbeatContent(markdown: string): boolean {
  const withoutComments = markdown.replace(HTML_COMMENT_RE, "");
  for (const rawLine of withoutComments.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith("#")) {
      continue;
    }
    return true;
  }
  return false;
}

function readHeartbeatFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return null;
    }
    return null;
  }
}

function stripHeartbeatOkWrapper(trimmed: string): string | null {
  const core = trimmed.replace(EDGE_PUNCTUATION_RE, "");
  if (core === HEARTBEAT_OK_TOKEN) {
    return "";
  }

  if (trimmed.startsWith(HEARTBEAT_OK_TOKEN)) {
    const rest = trimmed.slice(HEARTBEAT_OK_TOKEN.length).replace(EDGE_PUNCTUATION_RE, "").trim();
    return rest;
  }

  if (trimmed.endsWith(HEARTBEAT_OK_TOKEN)) {
    const rest = trimmed
      .slice(0, trimmed.length - HEARTBEAT_OK_TOKEN.length)
      .replace(EDGE_PUNCTUATION_RE, "")
      .trim();
    return rest;
  }

  return null;
}

function extractHeartbeatAlert(rawOutput: string): string | null {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    return null;
  }

  const stripped = stripHeartbeatOkWrapper(trimmed);
  if (stripped !== null) {
    return stripped.length === 0 ? null : stripped;
  }

  return trimmed;
}

export class HeartbeatRunner {
  private readonly heartbeatFilePath: string;
  private readonly evaluate: (checklistMarkdown: string) => Promise<string>;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private running = false;
  private lastRunAtMs: number | null = null;

  constructor(options: HeartbeatRunnerOptions) {
    const minIntervalMs = options.minIntervalMs ?? DEFAULT_HEARTBEAT_MIN_INTERVAL_MS;
    if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0) {
      throw new Error("HeartbeatRunner minIntervalMs must be a non-negative number");
    }

    this.heartbeatFilePath = options.heartbeatFilePath;
    this.evaluate = options.evaluate;
    this.minIntervalMs = minIntervalMs;
    this.now = options.now ?? (() => Date.now());
  }

  async run(): Promise<HeartbeatRunResult> {
    if (this.running) {
      return { status: "skipped", reason: "already_running" };
    }

    const currentMs = this.now();
    if (this.lastRunAtMs !== null && currentMs - this.lastRunAtMs < this.minIntervalMs) {
      return { status: "skipped", reason: "cooldown" };
    }

    this.running = true;
    try {
      const content = readHeartbeatFile(this.heartbeatFilePath);
      if (content === null || !hasActionableHeartbeatContent(content)) {
        return { status: "skipped", reason: "no_heartbeat_file" };
      }

      this.lastRunAtMs = currentMs;
      const output = await this.evaluate(content);
      const summary = extractHeartbeatAlert(output);
      if (summary === null) {
        return { status: "ok_silent" };
      }

      const card = LayeredCardSchema.parse({
        id: `heartbeat-${crypto.randomUUID()}`,
        kind: "system",
        title: "Nano Heartbeat 巡检提醒",
        body: summary,
        actions: [],
        provenance: [],
        images: [],
        createdAt: new Date(this.now()).toISOString(),
      });

      return {
        status: "alert",
        summary,
        card,
      };
    } finally {
      this.running = false;
    }
  }
}
