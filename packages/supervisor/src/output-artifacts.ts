import fs from "node:fs";
import path from "node:path";
import type { WorkerDoneReceipt, WorkerInspectOutputMeta, WorkerInspectQuery } from "@pa/protocol";

export const WORKER_OUTPUT_ARTIFACT_SUFFIX = ".output.log";
export const WORKER_OUTPUT_ARTIFACT_DESC_PREFIX = "worker_output:";
export const DEFAULT_ARTIFACT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_ARTIFACT_MAX_FILES = 500;
export const DEFAULT_ARTIFACT_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_INSPECT_TAIL_LINES = 30;
export const DEFAULT_INSPECT_GREP_MAX_MATCHES = 50;
export const MAX_INSPECT_RANGE_LINES = 500;
export const MAX_GREP_PATTERN_LENGTH = 200;

const STREAM_CHUNK_BYTES = 64 * 1024;

export type InspectOutputMode = "tail" | "head" | "range" | "grep";

export interface QueryOutputResult {
  text: string;
  truncated: boolean;
  meta: WorkerInspectOutputMeta;
}

export interface CleanupArtifactsOptions {
  artifactDir: string;
  maxAgeMs?: number;
  maxFiles?: number;
  nowMs?: number;
  excludePaths?: ReadonlySet<string>;
}

export interface CleanupArtifactsResult {
  scanned: number;
  deleted: number;
  skipped: number;
  deletedPaths: string[];
  errors: string[];
}

export function truncateUtf8Tail(
  input: string,
  maxBytes: number,
): { value: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { value: "", truncated: input.length > 0 };
  }
  const buf = Buffer.from(input, "utf8");
  if (buf.length <= maxBytes) {
    return { value: input, truncated: false };
  }
  let start = buf.length - maxBytes;
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  return { value: buf.subarray(start).toString("utf8"), truncated: true };
}

export function truncateUtf8Head(
  input: string,
  maxBytes: number,
): { value: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { value: "", truncated: input.length > 0 };
  }
  const buf = Buffer.from(input, "utf8");
  if (buf.length <= maxBytes) {
    return { value: input, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return { value: buf.subarray(0, end).toString("utf8"), truncated: true };
}

export function resolveInspectMode(query?: WorkerInspectQuery): InspectOutputMode {
  if (query?.grep && query.grep.length > 0) {
    return "grep";
  }
  if (query?.range) {
    return "range";
  }
  if (query?.head !== undefined) {
    return "head";
  }
  return "tail";
}

export function hasExplicitDrilldownQuery(query?: WorkerInspectQuery): boolean {
  return Boolean(
    query &&
      ((query.grep !== undefined && query.grep.length > 0) ||
        query.range !== undefined ||
        query.head !== undefined),
  );
}

export function splitNormalizedLines(text: string): string[] {
  if (!text) {
    return [];
  }
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function findWorkerOutputArtifactPath(receipt?: WorkerDoneReceipt): string | undefined {
  if (!receipt) {
    return undefined;
  }
  for (const artifact of receipt.artifacts) {
    if (
      artifact.kind === "file" &&
      (artifact.description.startsWith(WORKER_OUTPUT_ARTIFACT_DESC_PREFIX) ||
        artifact.location.endsWith(WORKER_OUTPUT_ARTIFACT_SUFFIX))
    ) {
      return artifact.location;
    }
  }
  return undefined;
}

function normalizeRange(startLine: number, endLine: number): { start: number; end: number } {
  const s = Math.max(1, Math.floor(startLine));
  const e = Math.max(1, Math.floor(endLine));
  const low = Math.min(s, e);
  const high = Math.min(Math.max(s, e), low + MAX_INSPECT_RANGE_LINES - 1);
  return { start: low, end: high };
}

function normalizeGrepNeedle(pattern: string): string {
  return pattern.slice(0, MAX_GREP_PATTERN_LENGTH).toLowerCase();
}

export function queryOutputText(
  text: string,
  query: WorkerInspectQuery | undefined,
  maxBytes: number,
  extraMeta?: { artifactPath?: string },
): QueryOutputResult {
  const mode = resolveInspectMode(query);
  const lines = splitNormalizedLines(text);
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(text, "utf8");
  const totalChars = text.length;

  let raw = "";
  let truncated = false;
  let matchCount: number | undefined;

  if (mode === "grep") {
    const needle = normalizeGrepNeedle(query?.grep ?? "");
    const matched: string[] = [];
    let count = 0;
    let accBytes = 0;
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? "";
      if (line.toLowerCase().includes(needle)) {
        count += 1;
        if (matched.length < DEFAULT_INSPECT_GREP_MAX_MATCHES && accBytes <= maxBytes) {
          const formatted = `L${idx + 1}: ${line}`;
          matched.push(formatted);
          accBytes += Buffer.byteLength(formatted, "utf8") + 1;
        } else {
          truncated = true;
        }
      }
    }
    matchCount = count;
    raw = matched.join("\n");
  } else if (mode === "range" && query?.range) {
    const { start, end } = normalizeRange(query.range.startLine, query.range.endLine);
    const slice = lines.slice(start - 1, end);
    raw = slice.map((line, offset) => `L${start + offset}: ${line}`).join("\n");
    if (query.range.endLine - query.range.startLine + 1 > MAX_INSPECT_RANGE_LINES) {
      truncated = true;
    }
  } else if (mode === "head") {
    const count = Math.max(1, Math.floor(query?.head ?? DEFAULT_INSPECT_TAIL_LINES));
    raw = lines.slice(0, count).join("\n");
  } else {
    const tailCount = Math.max(1, Math.floor(query?.tailLines ?? DEFAULT_INSPECT_TAIL_LINES));
    raw = lines.slice(-tailCount).join("\n");
  }

  const capped =
    mode === "tail" ? truncateUtf8Tail(raw, maxBytes) : truncateUtf8Head(raw, maxBytes);
  if (capped.truncated) {
    truncated = true;
  }

  return {
    text: capped.value,
    truncated,
    meta: {
      ...(extraMeta?.artifactPath ? { artifactPath: extraMeta.artifactPath } : {}),
      totalLines,
      totalBytes,
      totalChars,
      mode,
      ...(matchCount !== undefined ? { matchCount } : {}),
    },
  };
}

/**
 * Queries a persisted worker output artifact file with bounded memory using chunked streaming.
 * Safe against symlinks and missing files (returns null if unreadable or non-regular file).
 */
export function queryOutputFile(
  filePath: string,
  query: WorkerInspectQuery | undefined,
  maxBytes: number,
): QueryOutputResult | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }

  const mode = resolveInspectMode(query);
  const totalBytes = stat.size;
  const tailLimit = Math.max(1, Math.floor(query?.tailLines ?? DEFAULT_INSPECT_TAIL_LINES));
  const headLimit = Math.max(1, Math.floor(query?.head ?? DEFAULT_INSPECT_TAIL_LINES));
  const rangeBounds =
    mode === "range" && query?.range
      ? normalizeRange(query.range.startLine, query.range.endLine)
      : undefined;
  const grepNeedle = mode === "grep" ? normalizeGrepNeedle(query?.grep ?? "") : "";

  const collected: string[] = [];
  let collectedBytes = 0;
  let truncated = Boolean(
    mode === "range" &&
      query?.range &&
      query.range.endLine - query.range.startLine + 1 > MAX_INSPECT_RANGE_LINES,
  );
  let totalLines = 0;
  let totalChars = 0;
  let matchCount = 0;

  const processLine = (line: string): void => {
    totalLines += 1;
    if (mode === "tail") {
      collected.push(line);
      if (collected.length > tailLimit) {
        collected.shift();
      }
      return;
    }
    if (mode === "head") {
      if (totalLines <= headLimit && collectedBytes <= maxBytes) {
        collected.push(line);
        collectedBytes += Buffer.byteLength(line, "utf8") + 1;
      } else if (totalLines <= headLimit) {
        truncated = true;
      }
      return;
    }
    if (mode === "range" && rangeBounds) {
      if (totalLines >= rangeBounds.start && totalLines <= rangeBounds.end) {
        if (collectedBytes <= maxBytes) {
          const formatted = `L${totalLines}: ${line}`;
          collected.push(formatted);
          collectedBytes += Buffer.byteLength(formatted, "utf8") + 1;
        } else {
          truncated = true;
        }
      }
      return;
    }
    if (mode === "grep") {
      if (line.toLowerCase().includes(grepNeedle)) {
        matchCount += 1;
        if (collected.length < DEFAULT_INSPECT_GREP_MAX_MATCHES && collectedBytes <= maxBytes) {
          const formatted = `L${totalLines}: ${line}`;
          collected.push(formatted);
          collectedBytes += Buffer.byteLength(formatted, "utf8") + 1;
        } else {
          truncated = true;
        }
      }
    }
  };

  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let pending = "";
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, STREAM_CHUNK_BYTES, null);
      if (bytesRead <= 0) {
        break;
      }
      const chunk = decoder.decode(buf.subarray(0, bytesRead), { stream: true });
      totalChars += chunk.length;
      pending += chunk;
      let start = 0;
      while (true) {
        const nlIdx = pending.indexOf("\n", start);
        if (nlIdx === -1) {
          break;
        }
        const rawLine = pending.slice(start, nlIdx);
        processLine(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine);
        start = nlIdx + 1;
      }
      if (start > 0) {
        pending = pending.slice(start);
      }
    }
    const tailChunk = decoder.decode();
    if (tailChunk.length > 0) {
      totalChars += tailChunk.length;
      pending += tailChunk;
    }
    if (pending.length > 0) {
      processLine(pending.endsWith("\r") ? pending.slice(0, -1) : pending);
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on read descriptor.
      }
    }
  }

  const joined = collected.join("\n");
  const capped =
    mode === "tail" ? truncateUtf8Tail(joined, maxBytes) : truncateUtf8Head(joined, maxBytes);
  if (capped.truncated) {
    truncated = true;
  }

  return {
    text: capped.value,
    truncated,
    meta: {
      artifactPath: filePath,
      totalLines,
      totalBytes,
      totalChars,
      mode,
      ...(mode === "grep" ? { matchCount } : {}),
    },
  };
}

/**
 * Safely cleans up expired managed worker output artifact files (`*.output.log`).
 * Never creates directories, never follows symlinks, never touches non-managed files,
 * and never throws on concurrent deletion or permission errors.
 */
export function cleanupExpiredArtifacts(options: CleanupArtifactsOptions): CleanupArtifactsResult {
  const result: CleanupArtifactsResult = {
    scanned: 0,
    deleted: 0,
    skipped: 0,
    deletedPaths: [],
    errors: [],
  };

  const artifactDir = options.artifactDir;
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(artifactDir);
  } catch {
    return result;
  }
  if (!dirStat.isDirectory()) {
    return result;
  }

  const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_ARTIFACT_RETENTION_MS);
  const maxFiles = Math.max(0, options.maxFiles ?? DEFAULT_ARTIFACT_MAX_FILES);
  const nowMs = options.nowMs ?? Date.now();
  const excludeResolved = new Set<string>();
  if (options.excludePaths) {
    for (const p of options.excludePaths) {
      excludeResolved.add(path.resolve(p));
    }
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(artifactDir);
  } catch (err) {
    result.errors.push(err instanceof Error ? err.message : String(err));
    return result;
  }

  const retained: Array<{ filePath: string; mtimeMs: number }> = [];

  for (const name of entries) {
    result.scanned += 1;
    if (!name.endsWith(WORKER_OUTPUT_ARTIFACT_SUFFIX)) {
      result.skipped += 1;
      continue;
    }
    const fullPath = path.resolve(artifactDir, name);
    if (excludeResolved.has(fullPath)) {
      result.skipped += 1;
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fullPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        result.errors.push(`${fullPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
      result.skipped += 1;
      continue;
    }

    if (!stat.isFile()) {
      result.skipped += 1;
      continue;
    }

    if (nowMs - stat.mtimeMs > maxAgeMs) {
      try {
        fs.unlinkSync(fullPath);
        result.deleted += 1;
        result.deletedPaths.push(fullPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          result.errors.push(`${fullPath}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } else {
      retained.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
    }
  }

  if (retained.length > maxFiles) {
    retained.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excessCount = retained.length - maxFiles;
    for (let i = 0; i < excessCount; i += 1) {
      const target = retained[i];
      if (!target) continue;
      try {
        fs.unlinkSync(target.filePath);
        result.deleted += 1;
        result.deletedPaths.push(target.filePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          result.errors.push(
            `${target.filePath}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  return result;
}
