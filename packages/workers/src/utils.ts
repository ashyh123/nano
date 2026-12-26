import fs from "node:fs";
import path from "node:path";

export const SCREENSHOT_EXT_RE = /\.(?:png|jpe?g|webp)$/i;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getAbortReasonMessage(signal: AbortSignal, fallback: string): string {
  if (signal.reason instanceof Error && signal.reason.message) {
    return signal.reason.message;
  }
  if (typeof signal.reason === "string" && signal.reason.length > 0) {
    return signal.reason;
  }
  return fallback;
}

export function parseJsonSafe(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Try last non-empty line if input contains preamble logs.
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length <= 1) return undefined;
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

export function isExistingLocalImageFile(candidate: string): string | undefined {
  const trimmed = candidate.trim();
  if (!trimmed || /^[a-z]+:\/\//i.test(trimmed) || !path.isAbsolute(trimmed)) {
    return undefined;
  }
  if (!SCREENSHOT_EXT_RE.test(trimmed)) {
    return undefined;
  }
  const resolved = path.resolve(trimmed);
  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return resolved;
    }
  } catch {
    // Ignore unreadable candidate paths.
  }
  return undefined;
}

export function splitOutputLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function resolveWaitTimeoutFromEnv(envVarName: string, defaultMs: number): number {
  const raw = process.env[envVarName];
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return defaultMs;
}
