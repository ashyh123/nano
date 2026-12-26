import type { CardImage, CompletionReport, WorkerArtifact } from "@pa/protocol";
import type { WorkerCompletionUpdate } from "./router-types.js";

export const TASK_BODY_MAX_CHARS = 8_000;

export const WORKER_COMPLETION_BATCH_PER_TASK_MAX_CHARS = 4_000;

export const WORKER_COMPLETION_BATCH_MAX_CHARS = 16_000;

export const PENDING_WORKER_UPDATE_MAX_CHARS = 2_000;

/**
 * Minimum interval between two `inspect_worker` calls for the same taskId before
 * a fresh snapshot is fetched again. Shorter intervals short-circuit to prevent
 * outputTail spam while a worker is still running.
 */
export const INSPECT_COOLDOWN_MS = 30_000;

const INTERNAL_SUMMARY_PREFIXES: readonly RegExp[] = [
  // headless
  /^Headless command completed \(exit \d+\):\s*/i,
  /^Headless command timed out after \d+ms:\s*/i,
  /^Headless command aborted:\s*/i,
  /^Headless command failed \(exit \d+\):\s*/i,
  /^Headless task missing command:\s*/i,
  /^Headless task denied by approval policy:\s*/i,
  // pi
  /^Pi session aborted:\s*/i,
  /^Pi session failed:\s*/i,
  /^Pi task denied by approval policy:\s*/i,
  // ego / sedna
  /^Agentic EgoLite task aborted:\s*/i,
  /^Agentic EgoLite task failed:\s*/i,
  /^EgoLite task denied by approval policy:\s*/i,
  /^EgoLite task failed in space [^:]+:\s*/i,
  /^EgoLite follow-up verification failed in space [^:]+:\s*/i,
  /^Agentic Sedna task aborted:\s*/i,
  /^Agentic Sedna task failed:\s*/i,
  /^Sedna task denied by approval policy:\s*/i,
  /^Sedna task failed in session [^:]+:\s*/i,
  /^Sedna follow-up verification failed in session [^:]+:\s*/i,
  // herdr
  /^Herdr\s+(?:gemini|codex|devin|pi|agy)\s+completed:\s*/i,
  /^(?:gemini|codex|devin|pi|agy)\s+\([^)]+\)\s+completed:\s*/i,
  /^(?:gemini|codex|devin|pi|agy)\s+execution failed:\s*/i,
];

const INTERNAL_BOILERPLATE_PATTERNS: readonly RegExp[] = [
  /^Command exited with code \d+\s*$/i,
  /^Pi session completed for \S+\s*$/i,
  /^Agentic Sedna task completed in \S+\s*$/i,
  /^Sedna task completed(?: after handoff)? in session \S+\s*$/i,
  /^Completed in session \S+\s*$/i,
  /^Herdr server is not running for \S+\s*$/i,
  /^Tern daemon is not running for \S+\s*$/i,
  /^Herdr (?:gemini|codex|devin|pi|agy) completed in pane \S+\s*$/i,
  /^HerdrAdapter\.isAvailable\(\) returned false\b.*$/i,
  /^TernAdapter\.isAvailable\(\) returned false\b.*$/i,
];

const INTERNAL_REASON_TRANSLATIONS: readonly (readonly [RegExp, string])[] = [
  [/^Action denied by user approval policy\s*$/i, "未获批准，已停止执行"],
  [/^No command found in spec\.metadata\.command or spec\.instructions\s*$/i, "缺少可执行命令"],
];

function stripInternalPrefix(text: string): string {
  let out = text.trim();
  let changed = true;
  while (changed && out.length > 0) {
    changed = false;
    for (const pattern of INTERNAL_SUMMARY_PREFIXES) {
      const next = out.replace(pattern, "").trim();
      if (next !== out) {
        out = next;
        changed = true;
      }
    }
  }
  for (const [pattern, replacement] of INTERNAL_REASON_TRANSLATIONS) {
    if (pattern.test(out)) {
      return replacement;
    }
  }
  for (const pattern of INTERNAL_BOILERPLATE_PATTERNS) {
    if (pattern.test(out)) {
      return "";
    }
  }
  return out;
}

export function firstMeaningful(...parts: Array<string | undefined>): string {
  for (const part of parts) {
    const cleaned = stripInternalPrefix(part ?? "");
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return "";
}

export function truncateTaskBody(text: string, maxChars = TASK_BODY_MAX_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 1)}…`;
}

/**
 * Formats an elapsed duration for the user: `X 秒` (max 2 decimals), `X 分 Y 秒`
 * past the one-minute mark, and `X 分钟` for whole minutes.
 */
export function formatDuration(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  const totalSeconds = safeMs / 1000;
  if (totalSeconds >= 60) {
    const roundedSeconds = Math.round(totalSeconds);
    const minutes = Math.floor(roundedSeconds / 60);
    const seconds = roundedSeconds % 60;
    return seconds === 0 ? `${minutes} 分钟` : `${minutes} 分 ${seconds} 秒`;
  }
  const seconds = Math.round(totalSeconds * 100) / 100;
  return `${seconds} 秒`;
}

/**
 * Configuration for the fixed dispatch-confirmation template (派发确认模板).
 * Disable via `enabled: false` to restore free-form LLM confirmation text.
 */
export type DispatchConfirmationDedupeMode = "exact" | "always" | "skip";

export interface DispatchConfirmationConfig {
  enabled?: boolean;
  /** Per-task line template. Placeholders `{taskId}` and `{goal}` are replaced. */
  lineTemplate?: string;
  /** Optional suffix appended once after the dispatched lines (never deduped). */
  suffix?: string;
  /**
   * @deprecated Use `dedupeMode: "skip"` instead.
   * Append the LLM's free-form reply as a supplementary line after the fixed template.
   */
  appendLlmText?: boolean;
  /**
   * How the LLM's free-form reply (`llmText`) is treated relative to the fixed
   * dispatch lines:
   * - `"exact"` (default): omit the reply only when it exactly matches a rendered
   *   line or the full body, or already contains the full body.
   * - `"always"`: append the reply verbatim without any dedupe.
   * - `"skip"`: never append the reply (fixed lines + `suffix` only).
   */
  dedupeMode?: DispatchConfirmationDedupeMode;
}

/**
 * Configuration for the fixed completion-report template (完成汇报模板).
 * Disable via `enabled: false` to fall back to the legacy copy.
 */
export interface CompletionReportConfig {
  enabled?: boolean;
  /** IANA timezone for the `完成时间` line. Defaults to `Asia/Shanghai` (北京时间). */
  timeZone?: string;
  /** Report title template. Placeholder `{taskId}` is replaced. */
  titleTemplate?: string;
}

const DEFAULT_COMPLETION_REPORT_TIMEZONE = "Asia/Shanghai";

const DEFAULT_DISPATCH_CONFIRMATION_LINE = "已派发 #{taskId}：{goal}，完成后把结果发回这里";

export const DEFAULT_COMPLETION_REPORT_TITLE = "✅ 后台任务 #{taskId} 核验汇报";

/**
 * Formats a timestamp (or `now`) as 北京时间 in a fixed, locale-stable layout.
 */
export function formatBeijingTime(
  iso?: string,
  timeZone = DEFAULT_COMPLETION_REPORT_TIMEZONE,
): string {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) {
    return new Date().toISOString();
  }
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/**
 * Renders the `口径与基线` declaration line from structured report fields.
 * Returns an empty string when no field is present (允许退化/为空).
 */
export function formatReportBasisLine(report?: CompletionReport): string {
  if (!report) {
    return "";
  }
  const parts: string[] = [];
  if (report.metricName?.trim()) {
    parts.push(`口径：${report.metricName.trim()}`);
  }
  if (report.baseline?.trim()) {
    parts.push(`对比基线：${report.baseline.trim()}`);
  }
  if (report.change?.trim()) {
    parts.push(`变化：${report.change.trim()}`);
  }
  return parts.length > 0 ? `口径与基线：${parts.join("；")}` : "";
}

export interface FormatCompletionReportInput {
  taskId: string;
  /** 数据要点/结论 — the human-facing conclusion. */
  summary?: string;
  /** ISO completion timestamp; defaults to `now`. */
  completedAt?: string;
  fileTrails?: Array<{ path: string; changeType: string }>;
  /** Structured 口径/基线 fields. */
  report?: CompletionReport;
}

/**
 * Renders the fixed background-task completion report:
 * title 「✅ 后台任务 #<id> 核验汇报」 + 完成时间（北京时间） + 结论 + 口径与基线声明行.
 */
export function formatCompletionReport(
  input: FormatCompletionReportInput,
  config: CompletionReportConfig = {},
): { title: string; body: string } {
  const title = (config.titleTemplate ?? DEFAULT_COMPLETION_REPORT_TITLE).replaceAll(
    "{taskId}",
    input.taskId,
  );
  const timeZone = config.timeZone ?? DEFAULT_COMPLETION_REPORT_TIMEZONE;

  const completedAtLine = `完成时间：${formatBeijingTime(input.completedAt, timeZone)}`;
  const fileCount = input.fileTrails?.length ?? 0;
  const fileNote = fileCount > 0 ? `，改动 ${fileCount} 个文件` : "";
  const conclusion = truncateTaskBody(firstMeaningful(input.summary) || "已完成");
  const dataPointLine = `${conclusion}${fileNote}`;

  const sections = [completedAtLine, dataPointLine];
  const basisLine = formatReportBasisLine(input.report);
  if (basisLine.length > 0) {
    sections.push(basisLine);
  }

  return { title, body: sections.join("\n") };
}

export interface DispatchConfirmationEntry {
  taskId: string;
  goal?: string;
}

export interface FormatDispatchConfirmationOptions extends DispatchConfirmationConfig {
  /** Free-form supplementary reply text appended after the fixed dispatch lines. */
  llmText?: string;
}

/**
 * Renders the fixed dispatch-confirmation message (派发确认模板).
 *
 * The LLM's free-form reply is passed as `options.llmText` (not a positional
 * argument) and is appended according to `options.dedupeMode`. Pass a fixed
 * `options.suffix` instead of free-form text to avoid paraphrase duplication
 * of the dispatched lines.
 */
export function formatDispatchConfirmation(
  dispatches: readonly DispatchConfirmationEntry[],
  options: FormatDispatchConfirmationOptions = {},
): string {
  const lineTemplate = options.lineTemplate ?? DEFAULT_DISPATCH_CONFIRMATION_LINE;
  const lines = dispatches.map((entry) =>
    lineTemplate
      .replaceAll("{taskId}", entry.taskId)
      .replaceAll("{goal}", entry.goal?.trim() || "处理中"),
  );
  const body = lines.join("\n");
  const suffix = options.suffix?.trim();

  const dedupeMode = options.dedupeMode ?? (options.appendLlmText === false ? "skip" : "exact");
  const supplement = options.llmText?.trim();
  const appendSupplement =
    dedupeMode !== "skip" &&
    supplement !== undefined &&
    supplement.length > 0 &&
    (dedupeMode === "always" ||
      (supplement !== body && !lines.includes(supplement) && !supplement.includes(body)));

  const parts = [body];
  if (appendSupplement && supplement) {
    parts.push(supplement);
  }
  if (suffix) {
    parts.push(suffix);
  }
  return parts.join("\n");
}

/**
 * Renders a worker-done receipt as a user-facing, Chinese progress sentence.
 * Internal terms (`worker`, `headless`, `pi`, `sedna`, `herdr`, `verified`,
 * `receipt`, `exit code`, …) are never surfaced to the user.
 */
export function presentTaskProgress(receipt: {
  status: string;
  verification: { passed: boolean; evidence?: string };
  fileTrails: Array<{ path: string; changeType: string }>;
  summary?: string;
}): { title: string; body: string } {
  const fileCount = receipt.fileTrails.length;
  const fileNote = fileCount > 0 ? `，改动 ${fileCount} 个文件` : "";

  if (receipt.status === "completed" && receipt.verification.passed) {
    const result = firstMeaningful(receipt.summary) || "已完成";
    return { title: "任务完成", body: truncateTaskBody(`${result}${fileNote}`) };
  }

  if (receipt.status === "blocked") {
    const reason =
      firstMeaningful(receipt.summary, receipt.verification.evidence) || "需要你确认后再继续";
    return { title: "等你确认", body: truncateTaskBody(`${reason}${fileNote}`) };
  }

  if (receipt.status === "failed" || !receipt.verification.passed) {
    const reason =
      firstMeaningful(receipt.verification.evidence, receipt.summary) || "遇到点问题，可以再试一次";
    return { title: "任务失败", body: truncateTaskBody(`${reason}${fileNote}`) };
  }

  const reason = firstMeaningful(receipt.summary, receipt.verification.evidence) || "进行中";
  return { title: "进行中", body: truncateTaskBody(`${reason}${fileNote}`) };
}

export const WORKER_CALLBACK_TOOL_NAMES: ReadonlySet<string> = new Set([
  "memory_recall",
  "obelisk_search",
  "ledger",
  "dream_status",
  "inspect_worker",
  "worktree",
]);

export const WORKER_CALLBACK_PROMPT_MAX_BYTES = 65_536;

export const WORKER_CALLBACK_STDERR_MAX_CHARS = 4_000;

export const WORKER_CALLBACK_MAX_FILE_TRAILS = 10;

export const WORKER_CALLBACK_MAX_ARTIFACTS = 5;

export const LIST_WORKTREES_MAX_ITEMS = 20;

const MAX_COMPLETION_CARD_IMAGES = 4;

const HTTP_URL_PATTERN = /^https?:\/\//i;

const LOCAL_IMAGE_EXT_PATTERN = /\.(?:png|jpe?g|webp)$/i;

function isLocalImagePath(location: string): boolean {
  const trimmed = location.trim();
  return (
    trimmed.length > 0 && !HTTP_URL_PATTERN.test(trimmed) && LOCAL_IMAGE_EXT_PATTERN.test(trimmed)
  );
}

export function formatArtifactLabel(artifact: string | WorkerArtifact): string {
  return typeof artifact === "string" ? artifact : artifact.location;
}

export function extractCompletionCardImages(
  updates: readonly WorkerCompletionUpdate[],
): CardImage[] {
  const images: CardImage[] = [];
  const seen = new Set<string>();

  const pushImage = (candidate: CardImage): void => {
    if (images.length >= MAX_COMPLETION_CARD_IMAGES) {
      return;
    }
    const imageKey = candidate.imageKey?.trim();
    const rawLocalPath = candidate.localPath?.trim();
    const localPath =
      rawLocalPath && !HTTP_URL_PATTERN.test(rawLocalPath) ? rawLocalPath : undefined;
    if (!imageKey && !localPath) {
      return;
    }
    const dedupeKey = imageKey ? `key:${imageKey}` : `path:${localPath}`;
    if (seen.has(dedupeKey)) {
      return;
    }
    seen.add(dedupeKey);
    images.push({
      ...(localPath ? { localPath } : {}),
      ...(imageKey ? { imageKey } : {}),
      ...(candidate.alt?.trim() ? { alt: candidate.alt.trim() } : {}),
      ...(candidate.mimeType?.trim() ? { mimeType: candidate.mimeType.trim() } : {}),
    });
  };

  for (const update of updates) {
    if (update.images) {
      for (const img of update.images) {
        pushImage(img);
        if (images.length >= MAX_COMPLETION_CARD_IMAGES) {
          return images;
        }
      }
    }
    if (update.artifacts) {
      for (const artifact of update.artifacts) {
        if (typeof artifact === "string") {
          const location = artifact.trim();
          if (isLocalImagePath(location)) {
            pushImage({ localPath: location });
          }
        } else {
          const location = artifact.location.trim();
          if (
            location.length > 0 &&
            !HTTP_URL_PATTERN.test(location) &&
            (artifact.kind === "screenshot" || LOCAL_IMAGE_EXT_PATTERN.test(location))
          ) {
            pushImage({
              localPath: location,
              ...(artifact.description.trim() ? { alt: artifact.description.trim() } : {}),
            });
          }
        }
        if (images.length >= MAX_COMPLETION_CARD_IMAGES) {
          return images;
        }
      }
    }
  }

  return images;
}

/**
 * Best-effort extraction of a structured `{metricName, baseline, change}` JSON
 * block from LLM output so 口径/基线 can be rendered as protocol fields instead
 * of free text.
 */
export function extractCompletionReportFromText(text: string): CompletionReport | undefined {
  const match = text.match(/\{[\s\S]*?"(?:metricName|baseline|change)"[\s\S]*?\}/);
  if (!match) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    const metricName = typeof parsed.metricName === "string" ? parsed.metricName.trim() : undefined;
    const baseline = typeof parsed.baseline === "string" ? parsed.baseline.trim() : undefined;
    const change = typeof parsed.change === "string" ? parsed.change.trim() : undefined;
    if (!metricName && !baseline && !change) {
      return undefined;
    }
    return {
      ...(metricName ? { metricName } : {}),
      ...(baseline ? { baseline } : {}),
      ...(change ? { change } : {}),
    };
  } catch {
    return undefined;
  }
}
