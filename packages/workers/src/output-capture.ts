import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerInspectQuery } from "@pa/protocol";
import {
  queryOutputFile,
  queryOutputText,
  WORKER_OUTPUT_ARTIFACT_DESC_PREFIX,
  WORKER_OUTPUT_ARTIFACT_SUFFIX,
  type WorkerInspectorOutput,
} from "@pa/supervisor";

export const DEFAULT_SPILL_THRESHOLD_BYTES = 32 * 1024;
export const DEFAULT_HEAD_RATIO = 0.6;
export const DEFAULT_INSPECT_MAX_BYTES = 1536;

export interface TruncateMiddleOptions {
  maxChars: number;
  headRatio?: number;
  maxBytes?: number;
}

export interface OutputCaptureOptions {
  taskId: string;
  artifactDir?: string;
  spillThresholdBytes?: number;
  headBufferChars?: number;
  tailBufferChars?: number;
}

export interface OutputCaptureMeta {
  totalLines: number;
  totalBytes: number;
  totalChars: number;
  spilled: boolean;
  artifactPath?: string;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function sliceHeadSafe(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length === 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  let end = maxChars;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function sliceTailSafe(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length === 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  let start = text.length - maxChars;
  if (start < text.length && isLowSurrogate(text.charCodeAt(start))) {
    start += 1;
  }
  return text.slice(start);
}

export function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let newlines = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      newlines += 1;
    }
  }
  return text.charCodeAt(text.length - 1) === 10 ? newlines : newlines + 1;
}

function snapHeadToLineBoundary(text: string, maxChars: number): { end: number; snapped: boolean } {
  const safe = sliceHeadSafe(text, maxChars);
  const safeLen = safe.length;
  if (safeLen === 0) {
    return { end: 0, snapped: false };
  }
  const lastNewline = safe.lastIndexOf("\n");
  if (lastNewline >= 0 && lastNewline + 1 >= Math.floor(safeLen * 0.5)) {
    return { end: lastNewline + 1, snapped: true };
  }
  return { end: safeLen, snapped: false };
}

function snapTailToLineBoundary(
  text: string,
  maxChars: number,
): { start: number; snapped: boolean } {
  const safe = sliceTailSafe(text, maxChars);
  const safeStart = text.length - safe.length;
  if (safe.length === 0) {
    return { start: text.length, snapped: false };
  }
  const firstNewline = safe.indexOf("\n");
  if (firstNewline >= 0) {
    const remaining = safe.length - (firstNewline + 1);
    if (remaining >= Math.floor(safe.length * 0.5)) {
      return { start: safeStart + firstNewline + 1, snapped: true };
    }
  }
  return { start: safeStart, snapped: false };
}

function formatOmissionMarker(
  omittedLines: number,
  omittedChars: number,
  totalLines: number,
  totalChars: number,
): string {
  return `… [omitted ${omittedLines} lines / ${omittedChars} chars; total ${totalLines} lines / ${totalChars} chars] …`;
}

function countOmittedLinesInSpan(omitted: string): number {
  if (omitted.length === 0) {
    return 0;
  }
  let newlines = 0;
  for (let i = 0; i < omitted.length; i += 1) {
    if (omitted.charCodeAt(i) === 10) {
      newlines += 1;
    }
  }
  return newlines;
}

function renderHeadTailWithMarker(params: {
  headSource: string;
  tailSource: string;
  totalLines: number;
  totalChars: number;
  maxChars: number;
  headRatio: number;
  maxBytes?: number;
  exactFullText?: string;
}): string {
  const { headSource, tailSource, totalLines, totalChars, headRatio, maxBytes, exactFullText } =
    params;
  let charBudget = Math.max(0, Math.floor(params.maxChars));
  if (charBudget === 0) {
    return "";
  }

  const fitsLimits = (candidate: string): boolean => {
    if (candidate.length > params.maxChars) {
      return false;
    }
    if (maxBytes !== undefined && Buffer.byteLength(candidate, "utf8") > maxBytes) {
      return false;
    }
    return true;
  };

  if (exactFullText !== undefined && fitsLimits(exactFullText)) {
    return exactFullText;
  }

  const probeMarker = formatOmissionMarker(totalLines, totalChars, totalLines, totalChars);
  const minBudgetForFullMarker = probeMarker.length + 6;

  // Iterative fit loop handles both exact marker length differences and multi-byte UTF-8 maxBytes.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (charBudget < minBudgetForFullMarker) {
      const shortEllipsis = "…";
      if (charBudget <= shortEllipsis.length) {
        const tiny = sliceHeadSafe(headSource, charBudget);
        if (fitsLimits(tiny)) {
          return tiny;
        }
        charBudget = Math.max(0, charBudget - 1);
        continue;
      }
      const contentBudget = charBudget - shortEllipsis.length;
      const headBudget = Math.ceil(contentBudget * headRatio);
      const tailBudget = Math.max(0, contentBudget - headBudget);
      const headPart = sliceHeadSafe(headSource, headBudget);
      const tailPart = sliceTailSafe(tailSource, tailBudget);
      const candidate = `${headPart}${shortEllipsis}${tailPart}`;
      if (fitsLimits(candidate)) {
        return candidate;
      }
      charBudget = Math.max(0, Math.floor(charBudget * 0.75) - 1);
      continue;
    }

    const useNewlineJoin = headSource.includes("\n") || tailSource.includes("\n");
    const joinOverhead = useNewlineJoin ? 2 : 0;
    const contentBudget = Math.max(0, charBudget - probeMarker.length - joinOverhead);
    const headBudget = Math.floor(contentBudget * headRatio);
    const tailBudget = Math.max(0, contentBudget - headBudget);

    let headPart: string;
    let tailPart: string;
    let omittedChars: number;
    let omittedLines: number;

    if (exactFullText !== undefined) {
      const headCut = snapHeadToLineBoundary(exactFullText, headBudget);
      const tailCut = snapTailToLineBoundary(exactFullText, tailBudget);
      const effectiveHeadEnd = Math.min(headCut.end, tailCut.start);
      const effectiveTailStart = Math.max(tailCut.start, effectiveHeadEnd);

      const rawHead = exactFullText.slice(0, effectiveHeadEnd);
      const rawTail = exactFullText.slice(effectiveTailStart);
      const omittedSpan = exactFullText.slice(effectiveHeadEnd, effectiveTailStart);

      headPart = useNewlineJoin && rawHead.endsWith("\n") ? rawHead.slice(0, -1) : rawHead;
      tailPart = useNewlineJoin && rawTail.startsWith("\n") ? rawTail.slice(1) : rawTail;
      omittedChars = omittedSpan.length;
      omittedLines = countOmittedLinesInSpan(omittedSpan);
    } else {
      const headCut = snapHeadToLineBoundary(headSource, headBudget);
      const tailCut = snapTailToLineBoundary(tailSource, tailBudget);
      const rawHead = headSource.slice(0, headCut.end);
      const rawTail = tailSource.slice(tailCut.start);

      headPart = useNewlineJoin && rawHead.endsWith("\n") ? rawHead.slice(0, -1) : rawHead;
      tailPart = useNewlineJoin && rawTail.startsWith("\n") ? rawTail.slice(1) : rawTail;
      omittedChars = Math.max(0, totalChars - rawHead.length - rawTail.length);
      omittedLines = Math.max(0, totalLines - countLines(rawHead) - countLines(rawTail));
    }

    const marker = formatOmissionMarker(omittedLines, omittedChars, totalLines, totalChars);
    const candidate = useNewlineJoin
      ? `${headPart}\n${marker}\n${tailPart}`
      : `${headPart}${marker}${tailPart}`;

    if (fitsLimits(candidate)) {
      return candidate;
    }

    const byteRatio =
      maxBytes !== undefined && Buffer.byteLength(candidate, "utf8") > maxBytes
        ? maxBytes / Buffer.byteLength(candidate, "utf8")
        : 1;
    const charRatio = candidate.length > params.maxChars ? params.maxChars / candidate.length : 1;
    const shrinkRatio = Math.min(byteRatio, charRatio, 0.85);
    charBudget = Math.max(0, Math.floor(charBudget * shrinkRatio) - 2);
  }

  // Final defensive fallback guaranteed to stay within both char and byte limits.
  let fallback = sliceHeadSafe(headSource, charBudget);
  if (maxBytes !== undefined) {
    while (fallback.length > 0 && Buffer.byteLength(fallback, "utf8") > maxBytes) {
      fallback = sliceHeadSafe(fallback, Math.max(0, fallback.length - 1));
    }
  }
  return fallback;
}

/**
 * Truncates long text while preserving both head (60%) and tail (40%) on safe UTF-8 /
 * surrogate-pair and line boundaries, inserting an omission summary marker in the middle.
 */
export function truncateMiddle(
  text: string,
  maxCharsOrOptions: number | TruncateMiddleOptions,
): string {
  const opts: TruncateMiddleOptions =
    typeof maxCharsOrOptions === "number" ? { maxChars: maxCharsOrOptions } : maxCharsOrOptions;
  const maxChars = Math.max(0, Math.floor(opts.maxChars));
  const headRatio =
    opts.headRatio !== undefined && opts.headRatio > 0 && opts.headRatio < 1
      ? opts.headRatio
      : DEFAULT_HEAD_RATIO;

  if (
    text.length <= maxChars &&
    (opts.maxBytes === undefined || Buffer.byteLength(text, "utf8") <= opts.maxBytes)
  ) {
    return text;
  }

  return renderHeadTailWithMarker({
    headSource: text,
    tailSource: text,
    totalLines: countLines(text),
    totalChars: text.length,
    maxChars,
    headRatio,
    maxBytes: opts.maxBytes,
    exactFullText: text,
  });
}

function sanitizeTaskIdForFilename(taskId: string): string {
  const cleaned = taskId.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^_+/, "");
  return (cleaned.length > 0 ? cleaned : "task").slice(0, 80);
}

/**
 * Streaming worker output collector with head+tail retention and lazy disk spillover (> 32KB).
 * Never overwrites the captured head buffer when output grows large.
 */
export class OutputCapture {
  private readonly taskId: string;
  private readonly artifactDir: string;
  private readonly spillThresholdBytes: number;
  private readonly headBufferChars: number;
  private readonly tailBufferChars: number;

  private inMemoryText = "";
  private headBuffer = "";
  private tailBuffer = "";
  private spilled = false;
  private spillFailed = false;
  private artifactPath?: string;
  private fd?: number;

  private totalBytes = 0;
  private totalChars = 0;
  private newlineCount = 0;
  private lastCharCode = -1;

  constructor(options: OutputCaptureOptions) {
    this.taskId = options.taskId;
    this.artifactDir =
      options.artifactDir?.trim() ||
      process.env.PA_ARTIFACTS_DIR?.trim() ||
      path.join(os.tmpdir(), "pa-artifacts");
    this.spillThresholdBytes = Math.max(
      1,
      Math.floor(options.spillThresholdBytes ?? DEFAULT_SPILL_THRESHOLD_BYTES),
    );
    const defaultHead = Math.max(256, Math.floor(this.spillThresholdBytes * DEFAULT_HEAD_RATIO));
    const defaultTail = Math.max(256, this.spillThresholdBytes - defaultHead);
    this.headBufferChars = Math.max(1, Math.floor(options.headBufferChars ?? defaultHead));
    this.tailBufferChars = Math.max(1, Math.floor(options.tailBufferChars ?? defaultTail));
  }

  append(chunk: string): void {
    if (!chunk) {
      return;
    }

    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    this.totalBytes += chunkBytes;
    this.totalChars += chunk.length;
    for (let i = 0; i < chunk.length; i += 1) {
      if (chunk.charCodeAt(i) === 10) {
        this.newlineCount += 1;
      }
    }
    this.lastCharCode = chunk.charCodeAt(chunk.length - 1);

    if (!this.spilled && !this.spillFailed) {
      this.inMemoryText += chunk;
      if (this.totalBytes > this.spillThresholdBytes) {
        this.spillToDisk();
      }
      return;
    }

    this.appendToSpilledBuffers(chunk);
    if (this.fd !== undefined) {
      try {
        fs.writeSync(this.fd, chunk, undefined, "utf8");
      } catch {
        this.spillFailed = true;
        this.close();
      }
    }
  }

  private spillToDisk(): void {
    const existing = this.inMemoryText;
    this.headBuffer = sliceHeadSafe(existing, this.headBufferChars);
    this.tailBuffer = sliceTailSafe(existing, this.tailBufferChars);
    this.inMemoryText = "";

    try {
      fs.mkdirSync(this.artifactDir, { recursive: true });
      const fileName = `${sanitizeTaskIdForFilename(this.taskId)}-${Date.now()}-${randomUUID().slice(0, 8)}${WORKER_OUTPUT_ARTIFACT_SUFFIX}`;
      const targetPath = path.join(this.artifactDir, fileName);
      const fd = fs.openSync(targetPath, "a", 0o600);
      fs.writeSync(fd, existing, undefined, "utf8");
      this.fd = fd;
      this.artifactPath = targetPath;
      this.spilled = true;
    } catch {
      this.spillFailed = true;
      this.close();
    }
  }

  private appendToSpilledBuffers(chunk: string): void {
    if (this.headBuffer.length < this.headBufferChars) {
      const remaining = this.headBufferChars - this.headBuffer.length;
      this.headBuffer += sliceHeadSafe(chunk, remaining);
    }
    if (chunk.length >= this.tailBufferChars) {
      this.tailBuffer = sliceTailSafe(chunk, this.tailBufferChars);
    } else {
      const combined = this.tailBuffer + chunk;
      this.tailBuffer =
        combined.length > this.tailBufferChars
          ? sliceTailSafe(combined, this.tailBufferChars)
          : combined;
    }
  }

  hasOutput(): boolean {
    return this.totalChars > 0;
  }

  getTotalLines(): number {
    if (this.totalChars === 0) {
      return 0;
    }
    return this.lastCharCode === 10 ? this.newlineCount : this.newlineCount + 1;
  }

  getMeta(): OutputCaptureMeta {
    return {
      totalLines: this.getTotalLines(),
      totalBytes: this.totalBytes,
      totalChars: this.totalChars,
      spilled: this.spilled,
      ...(this.artifactPath ? { artifactPath: this.artifactPath } : {}),
    };
  }

  formatArtifactDescription(): string {
    const meta = this.getMeta();
    return `${WORKER_OUTPUT_ARTIFACT_DESC_PREFIX} ${meta.totalLines} lines, ${meta.totalBytes} bytes`;
  }

  getPreview(maxChars = 1200, maxBytes?: number): string {
    if (this.totalChars === 0) {
      return "";
    }
    if (!this.spilled && !this.spillFailed) {
      return truncateMiddle(this.inMemoryText, {
        maxChars,
        headRatio: DEFAULT_HEAD_RATIO,
        maxBytes,
      });
    }
    return renderHeadTailWithMarker({
      headSource: this.headBuffer,
      tailSource: this.tailBuffer,
      totalLines: this.getTotalLines(),
      totalChars: this.totalChars,
      maxChars,
      headRatio: DEFAULT_HEAD_RATIO,
      maxBytes,
    });
  }

  inspect(query?: WorkerInspectQuery, maxBytes = DEFAULT_INSPECT_MAX_BYTES): WorkerInspectorOutput {
    if (!this.spilled && !this.spillFailed) {
      const res = queryOutputText(this.inMemoryText, query, maxBytes);
      return {
        text: res.text,
        meta: res.meta,
        truncated: res.truncated,
      };
    }

    if (this.artifactPath) {
      const fromFile = queryOutputFile(this.artifactPath, query, maxBytes);
      if (fromFile) {
        return {
          text: fromFile.text,
          meta: fromFile.meta,
          truncated: fromFile.truncated,
        };
      }
    }

    // Fallback if disk spillover failed: query bounded in-memory head+tail preview.
    const combinedFallback = `${this.headBuffer}\n… [middle omitted; disk spill unavailable] …\n${this.tailBuffer}`;
    const res = queryOutputText(combinedFallback, query, maxBytes);
    return {
      text: res.text,
      meta: {
        ...res.meta,
        totalLines: this.getTotalLines(),
        totalBytes: this.totalBytes,
        totalChars: this.totalChars,
      },
      truncated: true,
    };
  }

  close(): void {
    if (this.fd !== undefined) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // Ignore close errors; descriptor may already be closed.
      }
      this.fd = undefined;
    }
  }
}
