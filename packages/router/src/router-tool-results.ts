import type { L3Session } from "@pa/memory";
import type { CardAction } from "@pa/protocol";

export const LEDGER_SEARCH_SNIPPET_MAX_CHARS = 200;

export const LEDGER_DRILLDOWN_MAX_BYTES = 4_096;

export function makeCompactToolJsonResult<TDetails = unknown>(
  data: unknown,
  details?: TDetails,
): { content: Array<{ type: "text"; text: string }>; details: TDetails } {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data),
      },
    ],
    details: (details ?? data) as TDetails,
  };
}

export function buildLedgerSessionSnippet(
  summary: string | null,
  transcriptJsonl: string,
  maxChars: number = LEDGER_SEARCH_SNIPPET_MAX_CHARS,
): string {
  const source = (summary?.trim() || transcriptJsonl.replace(/\s+/g, " ").trim()) ?? "";
  if (source.length <= maxChars) {
    return source;
  }
  return `${source.slice(0, Math.max(0, maxChars - 1))}…`;
}

function sliceUtf8ToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) {
    return "";
  }
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = value.slice(0, mid);
    if (Buffer.byteLength(slice, "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let out = value.slice(0, lo);
  // Avoid leaving a dangling high surrogate at the cut boundary
  if (out.length > 0) {
    const lastCode = out.charCodeAt(out.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      out = out.slice(0, -1);
    }
  }
  return out;
}

export function capLedgerDrilldownPayload(
  session: L3Session | null,
  maxBytes: number = LEDGER_DRILLDOWN_MAX_BYTES,
):
  | L3Session
  | {
      id: string;
      channel: string | null;
      summary: string | null;
      transcriptJsonl: string;
      createdAt: string;
      truncated: true;
      originalTranscriptBytes: number;
    }
  | null {
  if (!session) {
    return null;
  }
  if (Buffer.byteLength(JSON.stringify(session), "utf8") <= maxBytes) {
    return session;
  }

  const originalTranscriptBytes = Buffer.byteLength(session.transcriptJsonl, "utf8");
  const marker = "\n...[truncated to 4KB]";
  const build = (transcriptSlice: string, summary: string | null) => ({
    id: session.id,
    channel: session.channel,
    summary,
    transcriptJsonl: `${transcriptSlice}${marker}`,
    createdAt: session.createdAt,
    truncated: true as const,
    originalTranscriptBytes,
  });

  const safeSummary =
    session.summary &&
    Buffer.byteLength(JSON.stringify(build("", session.summary)), "utf8") > maxBytes
      ? `${sliceUtf8ToBytes(session.summary, 256)}…`
      : session.summary;

  const overheadBytes = Buffer.byteLength(JSON.stringify(build("", safeSummary)), "utf8");
  const availableBytes = Math.max(0, maxBytes - overheadBytes);
  let lo = 0;
  let hi = session.transcriptJsonl.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = session.transcriptJsonl.slice(0, mid);
    if (Buffer.byteLength(JSON.stringify(build(candidate, safeSummary)), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // If availableBytes was too tight, ensure valid surrogate cut
  let sliced = availableBytes > 0 ? session.transcriptJsonl.slice(0, lo) : "";
  if (sliced.length > 0) {
    const lastCode = sliced.charCodeAt(sliced.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      sliced = sliced.slice(0, -1);
    }
  }
  return build(sliced, safeSummary);
}

export function buildWorktreePendingMergeActions(taskId: string): CardAction[] {
  return [
    { id: "merge", label: "合并到主分支", command: `/merge ${taskId}` },
    { id: "discard", label: "丢弃改动", command: `/discard ${taskId}` },
  ];
}
