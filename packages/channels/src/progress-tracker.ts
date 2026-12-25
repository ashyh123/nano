import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  type BlockEvent,
  type CardAction,
  type CardImage,
  type ExitEvent,
  type HerdrAgentKind,
  type HerdrOverflowReason,
  type LayeredCard,
  LayeredCardSchema,
  type ProgressEvent,
  type ReceiptWorktreeSummary,
  type StateEvent,
  type TelemetrySummary,
  type WaveSettledEvent,
  type WaveStatus,
  type WaveWakeMode,
  type WorkerDoneReceipt,
  type WorkerKind,
} from "@pa/protocol";

const IMAGE_EXTENSION_RE = /\.(png|jpe?g|webp|gif)$/i;
const REMOTE_URI_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const MAX_RECEIPT_IMAGES = 4;

export interface ReceiptMediaSummary {
  telemetry?: TelemetrySummary;
  images?: CardImage[];
}

/**
 * Extracts telemetry and up to 4 deduplicated local screenshot/image artifacts from a worker receipt.
 */
export function extractMediaFromReceipt(receipt?: WorkerDoneReceipt): ReceiptMediaSummary {
  if (!receipt) {
    return {};
  }
  const seen = new Set<string>();
  const images: CardImage[] = [];
  for (const artifact of receipt.artifacts) {
    if (images.length >= MAX_RECEIPT_IMAGES) {
      break;
    }
    const loc = artifact.location.trim();
    if (!loc || seen.has(loc) || REMOTE_URI_RE.test(loc)) {
      continue;
    }
    if (artifact.kind !== "screenshot" && !IMAGE_EXTENSION_RE.test(loc)) {
      continue;
    }
    seen.add(loc);
    images.push({
      localPath: loc,
      alt: artifact.description.trim() || path.basename(loc),
    });
  }
  return {
    ...(receipt.telemetry ? { telemetry: receipt.telemetry } : {}),
    ...(images.length > 0 ? { images } : {}),
  };
}

const DEFAULT_THROTTLE_MS = 1500;
const MAX_TOOL_STEPS = 6;
const MAX_CARD_BODY_BYTES = 2400;
const MAX_GOAL_BYTES = 400;
const MAX_NOTE_BYTES = 400;
const MAX_WAVE_LINE_NOTE_BYTES = 80;
const MAX_WAVE_VISIBLE_TASKS = 8;
const MAX_THINKING_BYTES = 700;
const MAX_OUTPUT_BYTES = 1000;
const MAX_CLOSED_TASKS = 200;
const ELLIPSIS = "…";
const ELLIPSIS_BYTES = Buffer.byteLength(ELLIPSIS, "utf8");

const WORKER_ROLE_LABELS: Record<WorkerKind, string> = {
  pi: "代码助手",
  headless: "终端任务",
  ego: "浏览器助手",
  sedna: "浏览器助手",
  cua: "桌面助手",
  herdr: "深度助手",
  dreaming: "记忆整理",
};

const ROBOTIC_STATUS_PREFIXES: readonly RegExp[] = [
  /^Headless command completed \(exit \d+\):\s*/i,
  /^Headless command failed \(exit \d+\):\s*/i,
  /^Headless command timed out after \d+ms:\s*/i,
  /^Headless command aborted:\s*/i,
  /^Headless task missing command:\s*/i,
  /^Headless task denied by approval policy:\s*/i,
];

type TrackerPhase = "running" | "blocked" | "completed" | "failed";
type WaveSubtaskPhase = "queued" | "running" | "blocked" | "completed" | "failed";

const WAVE_PHASE_PRIORITY: Record<WaveSubtaskPhase, number> = {
  blocked: 0,
  running: 1,
  failed: 2,
  queued: 3,
  completed: 4,
};

const WAVE_PHASE_ICONS: Record<WaveSubtaskPhase, string> = {
  blocked: "⏸",
  running: "⏳",
  failed: "✗",
  queued: "·",
  completed: "✓",
};

const WAVE_PHASE_LABELS: Record<WaveSubtaskPhase, string> = {
  blocked: "待确认",
  running: "进行中",
  failed: "失败",
  queued: "排队",
  completed: "已完成",
};

export interface HerdrRoleMeta {
  herdrAgent?: HerdrAgentKind;
  herdrOverflowFrom?: HerdrAgentKind;
  herdrOverflowReason?: HerdrOverflowReason;
}

interface TrackedWaveSubtask extends HerdrRoleMeta {
  taskId: string;
  order: number;
  workerKind?: WorkerKind;
  goal?: string;
  phase: WaveSubtaskPhase;
  statusNote?: string;
  startedAt?: number;
  finishedAt?: number;
}

interface TrackedWaveState {
  waveId: string;
  goal?: string;
  wakeMode?: WaveWakeMode;
  taskOrder: string[];
  tasks: Map<string, TrackedWaveSubtask>;
  replacedTaskIds: Set<string>;
  settledStatus?: WaveStatus;
  settledCounts?: {
    total: number;
    completed: number;
    failed: number;
    cancelled: number;
    interrupted: number;
  };
  startedAt: number;
  finishedAt?: number;
  messageId?: string;
  createPromise?: Promise<string | undefined>;
  opChain: Promise<void>;
  dirty: boolean;
  closed: boolean;
  lastSentAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  delayTimer: ReturnType<typeof setTimeout> | null;
}

export interface RegisterWaveInput {
  goal?: string;
  taskIds: readonly string[];
  wakeMode?: WaveWakeMode;
}

interface TrackedTaskState extends HerdrRoleMeta {
  taskId: string;
  workerKind: WorkerKind;
  goal?: string;
  phase: TrackerPhase;
  thinkingTail: string;
  toolSteps: string[];
  outputTail: string;
  statusNote?: string;
  actions?: CardAction[];
  telemetry?: TelemetrySummary;
  images?: CardImage[];
  startedAt: number;
  finishedAt?: number;
  messageId?: string;
  createPromise?: Promise<string | undefined>;
  opChain: Promise<void>;
  dirty: boolean;
  closed: boolean;
  lastSentAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  delayTimer: ReturnType<typeof setTimeout> | null;
}

export interface TaskProgressTrackerOptions {
  sendCard: (card: LayeredCard, taskId?: string) => Promise<string | undefined>;
  updateCard: (messageId: string, card: LayeredCard) => Promise<void>;
  throttleMs?: number;
  headlessInitialDelayMs?: number;
  onError?: (err: unknown) => void;
}

function truncateHeadUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  if (maxBytes <= ELLIPSIS_BYTES) {
    return "";
  }
  const budget = maxBytes - ELLIPSIS_BYTES;
  let bytes = 0;
  let out = "";
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > budget) {
      break;
    }
    bytes += charBytes;
    out += char;
  }
  return `${out}${ELLIPSIS}`;
}

function truncateTailUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  if (maxBytes <= ELLIPSIS_BYTES) {
    return "";
  }
  const budget = maxBytes - ELLIPSIS_BYTES;
  const chars = Array.from(text);
  let bytes = 0;
  let start = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i];
    if (ch === undefined) continue;
    const charBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + charBytes > budget) {
      break;
    }
    bytes += charBytes;
    start = i;
  }
  return `${ELLIPSIS}${chars.slice(start).join("")}`;
}

function appendBoundedTail(existing: string, incoming: string, maxBytes: number): string {
  const cleaned = incoming.trim();
  if (!cleaned) {
    return existing;
  }
  const combined = existing ? `${existing}\n${cleaned}` : cleaned;
  return truncateTailUtf8(combined, maxBytes);
}

function applyHerdrMeta(target: HerdrRoleMeta, source?: HerdrRoleMeta): boolean {
  if (!source) {
    return false;
  }
  let changed = false;
  if (source.herdrAgent !== undefined && source.herdrAgent !== target.herdrAgent) {
    target.herdrAgent = source.herdrAgent;
    changed = true;
  }
  if (
    source.herdrOverflowFrom !== undefined &&
    source.herdrOverflowFrom !== target.herdrOverflowFrom
  ) {
    target.herdrOverflowFrom = source.herdrOverflowFrom;
    changed = true;
  }
  if (
    source.herdrOverflowReason !== undefined &&
    source.herdrOverflowReason !== target.herdrOverflowReason
  ) {
    target.herdrOverflowReason = source.herdrOverflowReason;
    changed = true;
  }
  return changed;
}

/**
 * Maps a `WorkerKind` (and optional Herdr subscription/overflow metadata) to its
 * natural Chinese role name for live-presence card headers and metadata lines.
 */
export function workerRoleLabel(workerKind: WorkerKind, herdrMeta?: HerdrRoleMeta): string {
  const base = WORKER_ROLE_LABELS[workerKind];
  if (workerKind !== "herdr" || !herdrMeta?.herdrAgent) {
    return base;
  }
  if (herdrMeta.herdrOverflowFrom && herdrMeta.herdrOverflowReason === "busy") {
    return `${base} · ${herdrMeta.herdrAgent}（${herdrMeta.herdrOverflowFrom} 忙碌自动溢出）`;
  }
  if (herdrMeta.herdrOverflowFrom && herdrMeta.herdrOverflowReason === "cooldown") {
    return `${base} · ${herdrMeta.herdrAgent}（${herdrMeta.herdrOverflowFrom} 冷却自动溢出）`;
  }
  return `${base} · ${herdrMeta.herdrAgent}`;
}

function formatWaveSubtaskRoleTag(task: TrackedWaveSubtask): string {
  if (!task.workerKind) {
    return "";
  }
  const base = WORKER_ROLE_LABELS[task.workerKind];
  if (task.workerKind !== "herdr" || !task.herdrAgent) {
    return `${base} `;
  }
  if (task.herdrOverflowFrom && task.herdrOverflowReason === "busy") {
    return `${base}·${task.herdrAgent}(${task.herdrOverflowFrom}忙碌溢出) `;
  }
  if (task.herdrOverflowFrom && task.herdrOverflowReason === "cooldown") {
    return `${base}·${task.herdrAgent}(${task.herdrOverflowFrom}冷却溢出) `;
  }
  return `${base}·${task.herdrAgent} `;
}

/**
 * Formats an elapsed duration in natural Chinese: `X 秒`, `X 分 Y 秒`, or `X 分钟`.
 */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(Number.isFinite(ms) ? ms / 1000 : 0));
  if (totalSeconds >= 60) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds === 0 ? `${minutes} 分钟` : `${minutes} 分 ${seconds} 秒`;
  }
  return `${totalSeconds} 秒`;
}

function cleanStatusNote(raw: string): string {
  let out = raw.trim();
  for (const pattern of ROBOTIC_STATUS_PREFIXES) {
    out = out.replace(pattern, "").trim();
  }
  return out;
}

// Single canonical status wording shared by the card title and the meta status
// line, so progress cards never mix synonyms like "正在处理"/"进行中".
const PHASE_STATUS_LABELS: Record<TrackerPhase, string> = {
  running: "进行中",
  blocked: "待确认",
  completed: "已完成",
  failed: "失败",
};

function formatCardBody(entry: TrackedTaskState): string {
  const sections: string[] = [];
  if (entry.goal && entry.goal.trim().length > 0) {
    sections.push(`**任务**\n${truncateHeadUtf8(entry.goal.trim(), MAX_GOAL_BYTES)}`);
  }
  if (entry.statusNote) {
    const cleanedNote = cleanStatusNote(entry.statusNote);
    if (cleanedNote.length > 0) {
      const label =
        entry.phase === "blocked" ? "等待原因" : entry.phase === "running" ? "状态" : "结果";
      sections.push(`**${label}**\n${truncateHeadUtf8(cleanedNote, MAX_NOTE_BYTES)}`);
    }
  }

  // 元信息行：任务编号 · worker 角色 · 状态（缺失字段自动省略）。
  const metaParts: string[] = [];
  if (entry.taskId.trim().length > 0) {
    metaParts.push(`#${entry.taskId}`);
  }
  const roleLabel = workerRoleLabel(entry.workerKind, entry);
  if (roleLabel) {
    metaParts.push(roleLabel);
  }
  const statusLabel = PHASE_STATUS_LABELS[entry.phase];
  if (statusLabel) {
    metaParts.push(statusLabel);
  }
  const metaLine = metaParts.join(" · ");

  const elapsedMs = (entry.finishedAt ?? Date.now()) - entry.startedAt;
  const elapsedPrefix = entry.phase === "running" || entry.phase === "blocked" ? "已用时" : "用时";
  const elapsedLine = `${elapsedPrefix} ${formatElapsed(elapsedMs)}`;
  const footer = metaLine.length > 0 ? `${metaLine}\n${elapsedLine}` : elapsedLine;
  sections.push(footer);

  const body = sections.join("\n\n");
  if (Buffer.byteLength(body, "utf8") <= MAX_CARD_BODY_BYTES) {
    return body;
  }
  return truncateTailUtf8(body, MAX_CARD_BODY_BYTES);
}

function formatTimelineBody(entry: TrackedTaskState): string | undefined {
  let toolSteps = [...entry.toolSteps];
  let thinking = entry.thinkingTail;
  let output = entry.outputTail;

  if (!thinking && toolSteps.length === 0 && !output) {
    return undefined;
  }

  const assemble = (): string => {
    const sections: string[] = [];
    if (thinking.length > 0) {
      sections.push(`**💭 思路**\n${thinking}`);
    }
    if (toolSteps.length > 0) {
      sections.push(`**⚙️ 正在做**\n${toolSteps.map((s) => `- ${s}`).join("\n")}`);
    }
    if (output.length > 0) {
      sections.push(`**📤 现场进展**\n${output}`);
    }
    return sections.join("\n\n");
  };

  let body = assemble();
  if (Buffer.byteLength(body, "utf8") <= MAX_CARD_BODY_BYTES) {
    return body;
  }

  // Shrink thinking and output tails first, preserving the newest content.
  for (const factor of [0.7, 0.45, 0.25, 0.12]) {
    thinking = thinking ? truncateTailUtf8(thinking, Math.floor(MAX_THINKING_BYTES * factor)) : "";
    output = output ? truncateTailUtf8(output, Math.floor(MAX_OUTPUT_BYTES * factor)) : "";
    body = assemble();
    if (Buffer.byteLength(body, "utf8") <= MAX_CARD_BODY_BYTES) {
      return body;
    }
  }

  // Drop oldest tool steps if still above the byte cap.
  while (toolSteps.length > 0 && Buffer.byteLength(body, "utf8") > MAX_CARD_BODY_BYTES) {
    toolSteps = toolSteps.slice(1);
    body = assemble();
  }

  if (Buffer.byteLength(body, "utf8") > MAX_CARD_BODY_BYTES) {
    thinking = "";
    body = assemble();
  }
  if (Buffer.byteLength(body, "utf8") > MAX_CARD_BODY_BYTES) {
    output = "";
    body = assemble();
  }

  return truncateTailUtf8(body, MAX_CARD_BODY_BYTES);
}

function buildWorktreeActions(
  taskId: string,
  worktree?: ReceiptWorktreeSummary,
): CardAction[] | undefined {
  if (worktree?.state !== "pending_merge") {
    return undefined;
  }
  return [
    {
      id: `merge-${taskId}`,
      label: "合并到主分支",
      command: `/merge ${taskId}`,
    },
    {
      id: `discard-${taskId}`,
      label: "丢弃改动",
      command: `/discard ${taskId}`,
    },
  ];
}

function buildProgressCard(entry: TrackedTaskState): LayeredCard {
  const role = workerRoleLabel(entry.workerKind, entry);
  const title = `${PHASE_STATUS_LABELS[entry.phase]} · ${role}`;
  const body = formatCardBody(entry) || title;
  const timelineBody = formatTimelineBody(entry);
  const isActive = entry.phase === "running" || entry.phase === "blocked";
  const collapsibleSections = timelineBody
    ? [
        {
          title:
            entry.toolSteps.length > 0
              ? `执行过程与思考（${entry.toolSteps.length} 步）`
              : "执行过程与思考",
          body: timelineBody,
          expanded: isActive,
        },
      ]
    : undefined;
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title,
    body,
    taskId: entry.taskId,
    status: entry.phase,
    provenance: [],
    ...(collapsibleSections ? { collapsibleSections } : {}),
    ...(entry.actions && entry.actions.length > 0 ? { actions: entry.actions } : {}),
    ...(entry.telemetry ? { telemetry: entry.telemetry } : {}),
    ...(entry.images && entry.images.length > 0
      ? { images: entry.images.slice(0, MAX_RECEIPT_IMAGES) }
      : {}),
    createdAt: new Date().toISOString(),
  });
}

function computeWaveCounts(wave: TrackedWaveState): {
  total: number;
  completed: number;
  running: number;
  blocked: number;
  failed: number;
  queued: number;
  cancelled: number;
  interrupted: number;
} {
  if (wave.settledCounts) {
    return {
      total: wave.settledCounts.total,
      completed: wave.settledCounts.completed,
      running: 0,
      blocked: 0,
      failed: wave.settledCounts.failed,
      queued: 0,
      cancelled: wave.settledCounts.cancelled,
      interrupted: wave.settledCounts.interrupted,
    };
  }
  let completed = 0;
  let running = 0;
  let blocked = 0;
  let failed = 0;
  let queued = 0;
  for (const task of wave.tasks.values()) {
    switch (task.phase) {
      case "completed":
        completed += 1;
        break;
      case "running":
        running += 1;
        break;
      case "blocked":
        blocked += 1;
        break;
      case "failed":
        failed += 1;
        break;
      case "queued":
        queued += 1;
        break;
    }
  }
  return {
    total: wave.tasks.size,
    completed,
    running,
    blocked,
    failed,
    queued,
    cancelled: 0,
    interrupted: 0,
  };
}

function compactSingleLine(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function buildWaveTitleAndStatus(wave: TrackedWaveState): { title: string; status: string } {
  const counts = computeWaveCounts(wave);
  if (wave.closed) {
    if (counts.total > 0 && counts.completed === counts.total) {
      return {
        title: `已完成 · 批次任务 (${counts.total}/${counts.total})`,
        status: "completed",
      };
    }
    if (counts.completed > 0) {
      return {
        title: `部分完成 · 批次任务 (${counts.completed}/${counts.total})`,
        status: wave.settledStatus ?? "partial_failed",
      };
    }
    return {
      title: `遇到问题 · 批次任务 (0/${counts.total})`,
      status: wave.settledStatus ?? "failed",
    };
  }
  return {
    title: `进行中 · 批次任务 (${counts.completed}/${counts.total})`,
    status: counts.blocked > 0 ? "blocked" : "running",
  };
}

function formatWaveBody(wave: TrackedWaveState): string {
  const counts = computeWaveCounts(wave);
  const statParts: string[] = [];
  if (counts.completed > 0) statParts.push(`完成 ${counts.completed}`);
  if (counts.running > 0) statParts.push(`进行中 ${counts.running}`);
  if (counts.blocked > 0) statParts.push(`待确认 ${counts.blocked}`);
  if (counts.failed > 0) statParts.push(`失败 ${counts.failed}`);
  if (counts.cancelled > 0) statParts.push(`已取消 ${counts.cancelled}`);
  if (counts.interrupted > 0) statParts.push(`中断 ${counts.interrupted}`);
  if (counts.queued > 0) statParts.push(`排队 ${counts.queued}`);
  const statsLine =
    statParts.length > 0 ? `**进度** ${statParts.join(" · ")}` : `**进度** 0/${counts.total}`;

  const elapsedMs = (wave.finishedAt ?? Date.now()) - wave.startedAt;
  const elapsedPrefix = wave.closed ? "用时" : "已用时";
  const footer = `#${wave.waveId} · ${elapsedPrefix} ${formatElapsed(elapsedMs)}`;

  const sorted = Array.from(wave.tasks.values()).sort((a, b) => {
    const prioDiff = WAVE_PHASE_PRIORITY[a.phase] - WAVE_PHASE_PRIORITY[b.phase];
    return prioDiff !== 0 ? prioDiff : a.order - b.order;
  });

  const formatSubtaskLine = (task: TrackedWaveSubtask, noteMaxBytes: number): string => {
    const icon = WAVE_PHASE_ICONS[task.phase];
    const phaseLabel = WAVE_PHASE_LABELS[task.phase];
    const rawNote = task.statusNote ? compactSingleLine(cleanStatusNote(task.statusNote)) : "";
    const fallbackGoal = task.goal ? compactSingleLine(task.goal) : "";
    const detail = noteMaxBytes > 0 ? truncateHeadUtf8(rawNote || fallbackGoal, noteMaxBytes) : "";
    const roleTag = formatWaveSubtaskRoleTag(task);
    return detail.length > 0
      ? `${icon} \`${task.taskId}\` ${roleTag}${phaseLabel}：${detail}`
      : `${icon} \`${task.taskId}\` ${roleTag}${phaseLabel}`;
  };

  const assemble = (goalMaxBytes: number, visibleCount: number, noteMaxBytes: number): string => {
    const sections: string[] = [];
    if (wave.goal && wave.goal.trim().length > 0 && goalMaxBytes > 0) {
      sections.push(`**目标**\n${truncateHeadUtf8(compactSingleLine(wave.goal), goalMaxBytes)}`);
    }
    sections.push(statsLine);
    if (sorted.length > 0) {
      const cap = Math.min(visibleCount, sorted.length);
      const lines = sorted.slice(0, cap).map((task) => formatSubtaskLine(task, noteMaxBytes));
      const folded = sorted.length - cap;
      if (folded > 0) {
        lines.push(`+${folded} 项已折叠`);
      }
      sections.push(lines.join("\n"));
    }
    sections.push(footer);
    return sections.join("\n\n");
  };

  let body = assemble(MAX_GOAL_BYTES, MAX_WAVE_VISIBLE_TASKS, MAX_WAVE_LINE_NOTE_BYTES);
  if (Buffer.byteLength(body, "utf8") <= MAX_CARD_BODY_BYTES) {
    return body;
  }

  for (const [goalBytes, noteBytes] of [
    [240, 48],
    [160, 28],
    [120, 0],
    [0, 0],
  ] as const) {
    body = assemble(goalBytes, MAX_WAVE_VISIBLE_TASKS, noteBytes);
    if (Buffer.byteLength(body, "utf8") <= MAX_CARD_BODY_BYTES) {
      return body;
    }
  }

  for (let visible = MAX_WAVE_VISIBLE_TASKS - 1; visible >= 0; visible -= 1) {
    body = assemble(0, visible, 0);
    if (Buffer.byteLength(body, "utf8") <= MAX_CARD_BODY_BYTES) {
      return body;
    }
  }

  return truncateTailUtf8(body, MAX_CARD_BODY_BYTES);
}

function buildWaveProgressCard(wave: TrackedWaveState): LayeredCard {
  const { title, status } = buildWaveTitleAndStatus(wave);
  const body = formatWaveBody(wave) || title;
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title,
    body,
    taskId: wave.waveId,
    status,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

/**
 * Tracks live worker progress events per task (or aggregated per wave) and
 * renders throttled, in-place interactive progress cards via a single
 * `sendCard` followed by `updateCard`.
 */
export class TaskProgressTracker {
  private readonly sendCardFn: (card: LayeredCard, taskId?: string) => Promise<string | undefined>;
  private readonly updateCardFn: (messageId: string, card: LayeredCard) => Promise<void>;
  private readonly throttleMs: number;
  private readonly headlessInitialDelayMs: number;
  private readonly onError?: (err: unknown) => void;
  private readonly tasks = new Map<string, TrackedTaskState>();
  private readonly waves = new Map<string, TrackedWaveState>();
  private readonly taskToWaveId = new Map<string, string>();
  private readonly hadLiveCardTaskIds = new Set<string>();
  private readonly hadLiveCardWaveIds = new Set<string>();
  private readonly closedWaveIds = new Set<string>();
  private disposed = false;

  constructor(options: TaskProgressTrackerOptions) {
    this.sendCardFn = options.sendCard;
    this.updateCardFn = options.updateCard;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.headlessInitialDelayMs = Math.max(0, options.headlessInitialDelayMs ?? 0);
    this.onError = options.onError;
  }

  registerWave(waveId: string, info: RegisterWaveInput): void {
    if (this.disposed || !waveId) {
      return;
    }
    const wave = this.getOrCreateWave(waveId);
    if (info.goal && info.goal.trim().length > 0 && !wave.goal) {
      wave.goal = info.goal.trim();
    }
    if (info.wakeMode && !wave.wakeMode) {
      wave.wakeMode = info.wakeMode;
    }
    for (const taskId of info.taskIds) {
      if (!taskId) continue;
      this.taskToWaveId.set(taskId, waveId);
      if (wave.replacedTaskIds.has(taskId)) {
        continue;
      }
      if (!wave.tasks.has(taskId)) {
        wave.tasks.set(taskId, {
          taskId,
          order: wave.taskOrder.length,
          phase: "queued",
        });
        wave.taskOrder.push(taskId);
      }
    }
  }

  replaceWaveTask(waveId: string, oldTaskId: string, newTaskId: string): void {
    if (this.disposed || !waveId || !oldTaskId || !newTaskId) {
      return;
    }
    const wave = this.getOrCreateWave(waveId);
    this.taskToWaveId.set(oldTaskId, waveId);
    this.taskToWaveId.set(newTaskId, waveId);
    wave.replacedTaskIds.add(oldTaskId);

    const existing = wave.tasks.get(oldTaskId);
    const orderIdx = wave.taskOrder.indexOf(oldTaskId);
    const order = existing?.order ?? (orderIdx >= 0 ? orderIdx : wave.taskOrder.length);
    if (orderIdx >= 0) {
      wave.taskOrder[orderIdx] = newTaskId;
    } else if (!wave.taskOrder.includes(newTaskId)) {
      wave.taskOrder.push(newTaskId);
    }
    wave.tasks.delete(oldTaskId);
    wave.tasks.set(newTaskId, {
      taskId: newTaskId,
      order,
      ...(existing?.workerKind ? { workerKind: existing.workerKind } : {}),
      ...(existing?.goal ? { goal: existing.goal } : {}),
      phase: "queued",
      statusNote: "返工重试中",
    });

    if (!wave.closed && (wave.createPromise || wave.messageId)) {
      wave.dirty = true;
      this.scheduleWaveFlush(wave);
    }
  }

  onState(event: StateEvent, goal?: string): void {
    if (this.disposed || event.workerKind === "dreaming") {
      return;
    }
    const waveId = this.resolveWaveId(event.taskId, event.waveId);
    if (waveId) {
      const wave = this.getOrCreateWave(waveId);
      if (wave.replacedTaskIds.has(event.taskId)) {
        return;
      }
      const subtask = this.getOrCreateWaveSubtask(wave, event.taskId, event.workerKind);
      subtask.workerKind = event.workerKind;
      applyHerdrMeta(subtask, event);
      if (goal && goal.trim().length > 0) {
        subtask.goal = goal.trim();
      }
      if (!wave.closed && subtask.phase !== "completed" && subtask.phase !== "failed") {
        if (event.phase === "queued") {
          subtask.phase = "queued";
        } else {
          if (subtask.phase === "blocked") {
            subtask.statusNote = undefined;
          }
          subtask.phase = "running";
          subtask.startedAt = subtask.startedAt ?? Date.now();
        }
        wave.dirty = true;
        if (wave.createPromise || wave.messageId) {
          this.scheduleWaveFlush(wave);
        }
      }
      return;
    }
    const entry = this.getOrCreate(event.taskId, event.workerKind);
    entry.workerKind = event.workerKind;
    applyHerdrMeta(entry, event);
    if (goal && goal.trim().length > 0) {
      entry.goal = goal.trim();
    }
    if (!entry.closed) {
      if (entry.phase === "blocked") {
        entry.statusNote = undefined;
      }
      entry.phase = "running";
    }
  }

  onProgress(event: ProgressEvent): void {
    if (this.disposed || event.workerKind === "dreaming") {
      return;
    }
    const waveId = this.resolveWaveId(event.taskId, event.waveId);
    if (waveId) {
      const wave = this.getOrCreateWave(waveId);
      if (wave.closed || wave.replacedTaskIds.has(event.taskId)) {
        return;
      }
      const subtask = this.getOrCreateWaveSubtask(wave, event.taskId, event.workerKind);
      subtask.workerKind = event.workerKind;
      applyHerdrMeta(subtask, event);
      if (subtask.phase === "blocked") {
        subtask.statusNote = undefined;
      }
      if (subtask.phase !== "completed" && subtask.phase !== "failed") {
        subtask.phase = "running";
      }
      subtask.startedAt = subtask.startedAt ?? Date.now();
      const text = compactSingleLine(event.text);
      if (text.length > 0) {
        subtask.statusNote = truncateHeadUtf8(text, MAX_WAVE_LINE_NOTE_BYTES);
      }
      wave.dirty = true;
      this.scheduleWaveFlush(wave);
      return;
    }
    const entry = this.getOrCreate(event.taskId, event.workerKind);
    if (entry.closed) {
      return;
    }
    entry.workerKind = event.workerKind;
    applyHerdrMeta(entry, event);
    if (entry.phase === "blocked") {
      entry.statusNote = undefined;
    }
    entry.phase = "running";

    switch (event.kind) {
      case "thinking":
        entry.thinkingTail = appendBoundedTail(entry.thinkingTail, event.text, MAX_THINKING_BYTES);
        break;
      case "tool": {
        const step = event.text.trim();
        if (step.length > 0) {
          entry.toolSteps.push(truncateHeadUtf8(step, 240));
          if (entry.toolSteps.length > MAX_TOOL_STEPS) {
            entry.toolSteps = entry.toolSteps.slice(-MAX_TOOL_STEPS);
          }
        }
        break;
      }
      case "output":
        entry.outputTail = appendBoundedTail(entry.outputTail, event.text, MAX_OUTPUT_BYTES);
        break;
      case "status": {
        const text = event.text.trim();
        if (text.length > 0) {
          entry.statusNote = text;
        }
        break;
      }
    }

    entry.dirty = true;
    this.scheduleFlush(entry);
  }

  onBlock(event: BlockEvent): void {
    if (this.disposed || event.workerKind === "dreaming") {
      return;
    }
    const waveId = this.resolveWaveId(event.taskId, event.waveId);
    if (waveId) {
      const wave = this.getOrCreateWave(waveId);
      if (wave.replacedTaskIds.has(event.taskId)) {
        return;
      }
      const subtask = this.getOrCreateWaveSubtask(wave, event.taskId, event.workerKind);
      subtask.workerKind = event.workerKind;
      subtask.phase = "blocked";
      subtask.statusNote = event.reason;
      wave.dirty = true;
      const hadDeferredCreate = wave.delayTimer !== null;
      this.clearWaveTimer(wave);
      if (wave.createPromise || wave.messageId) {
        this.enqueueWaveFlush(wave);
      } else if (hadDeferredCreate) {
        wave.lastSentAt = Date.now();
        this.startCreateWave(wave);
      }
      return;
    }
    const entry = this.tasks.get(event.taskId);
    if (!entry) {
      return;
    }
    entry.workerKind = event.workerKind;
    entry.phase = "blocked";
    entry.statusNote = event.reason;
    entry.dirty = true;
    const hadDeferredCreate = entry.delayTimer !== null;
    this.clearTimer(entry);
    if (entry.createPromise || entry.messageId) {
      this.enqueueFlush(entry);
    } else if (hadDeferredCreate) {
      entry.lastSentAt = Date.now();
      this.startCreate(entry);
    }
  }

  onExit(
    event: ExitEvent,
    summary?: string,
    worktree?: ReceiptWorktreeSummary,
    media?: ReceiptMediaSummary,
  ): void {
    if (this.disposed || event.workerKind === "dreaming") {
      return;
    }
    const waveId = this.resolveWaveId(event.taskId, event.waveId);
    if (waveId) {
      const wave = this.getOrCreateWave(waveId);
      if (wave.replacedTaskIds.has(event.taskId)) {
        return;
      }
      const subtask = this.getOrCreateWaveSubtask(wave, event.taskId, event.workerKind);
      subtask.workerKind = event.workerKind;
      applyHerdrMeta(subtask, event);
      applyHerdrMeta(subtask, event.receipt);
      subtask.finishedAt = subtask.finishedAt ?? Date.now();
      if (event.receipt?.status === "blocked") {
        subtask.phase = "blocked";
      } else if (
        event.exitCode !== 0 ||
        event.receipt?.status === "failed" ||
        (event.receipt !== undefined && !event.receipt.verification.passed)
      ) {
        subtask.phase = "failed";
      } else {
        subtask.phase = "completed";
      }
      const finalNote = summary?.trim() || event.receipt?.summary?.trim() || event.stderr?.trim();
      if (finalNote) {
        subtask.statusNote = compactSingleLine(finalNote);
      }
      wave.dirty = true;
      if (!wave.closed && (wave.createPromise || wave.messageId)) {
        this.scheduleWaveFlush(wave);
      }
      return;
    }
    const entry = this.tasks.get(event.taskId);
    if (!entry) {
      return;
    }
    entry.workerKind = event.workerKind;
    applyHerdrMeta(entry, event);
    applyHerdrMeta(entry, event.receipt);
    entry.closed = true;
    entry.finishedAt = entry.finishedAt ?? Date.now();
    this.clearTimer(entry);

    if (event.receipt?.status === "blocked") {
      entry.phase = "blocked";
    } else if (
      event.exitCode !== 0 ||
      event.receipt?.status === "failed" ||
      (event.receipt !== undefined && !event.receipt.verification.passed)
    ) {
      entry.phase = "failed";
    } else {
      entry.phase = "completed";
    }

    const effectiveWorktree = worktree ?? event.receipt?.worktree;
    entry.actions =
      entry.phase === "completed"
        ? buildWorktreeActions(entry.taskId, effectiveWorktree)
        : undefined;

    const receiptMedia = extractMediaFromReceipt(event.receipt);
    const effectiveTelemetry = media?.telemetry ?? receiptMedia.telemetry;
    const effectiveImages = media?.images ?? receiptMedia.images;
    entry.telemetry = effectiveTelemetry;
    entry.images =
      effectiveImages && effectiveImages.length > 0
        ? effectiveImages.slice(0, MAX_RECEIPT_IMAGES)
        : undefined;

    const finalNote = summary?.trim() || event.receipt?.summary?.trim() || event.stderr?.trim();
    if (finalNote) {
      entry.statusNote = finalNote;
    }
    entry.dirty = true;

    if (entry.createPromise || entry.messageId) {
      this.enqueueFlush(entry);
    }
    this.pruneClosedTasks();
  }

  onWaveSettled(event: WaveSettledEvent): void {
    if (this.disposed) {
      return;
    }
    const wave = this.getOrCreateWave(event.waveId);
    if (event.goal && event.goal.trim().length > 0 && !wave.goal) {
      wave.goal = event.goal.trim();
    }
    wave.wakeMode = event.wakeMode;
    for (const taskId of event.taskIds) {
      this.taskToWaveId.set(taskId, event.waveId);
      if (!wave.tasks.has(taskId) && !wave.replacedTaskIds.has(taskId)) {
        wave.tasks.set(taskId, {
          taskId,
          order: wave.taskOrder.length,
          phase: event.status === "completed" ? "completed" : "failed",
        });
        wave.taskOrder.push(taskId);
      }
    }
    wave.settledStatus = event.status;
    wave.settledCounts = {
      total: Math.max(event.taskIds.length, wave.tasks.size),
      completed: event.completedCount,
      failed: event.failedCount,
      cancelled: event.cancelledCount,
      interrupted: event.interruptedCount,
    };
    wave.closed = true;
    wave.finishedAt = wave.finishedAt ?? Date.now();
    this.clearWaveTimer(wave);
    this.recordBoundedSet(this.closedWaveIds, event.waveId);
    if (wave.messageId || wave.createPromise) {
      this.recordBoundedSet(this.hadLiveCardWaveIds, event.waveId);
      for (const taskId of wave.taskOrder) {
        this.recordLiveCard(taskId);
      }
      for (const oldTaskId of wave.replacedTaskIds) {
        this.recordLiveCard(oldTaskId);
      }
    }
    wave.dirty = true;
    if (wave.createPromise || wave.messageId) {
      this.enqueueWaveFlush(wave);
    }
    this.pruneClosedWaves();
  }

  hasMessage(taskId: string): boolean {
    if (this.hadLiveCardTaskIds.has(taskId)) {
      return true;
    }
    const waveId = this.taskToWaveId.get(taskId);
    if (waveId) {
      if (this.hadLiveCardWaveIds.has(waveId)) {
        return true;
      }
      const wave = this.waves.get(waveId);
      if (wave?.messageId || wave?.createPromise) {
        return true;
      }
    }
    const entry = this.tasks.get(taskId);
    return Boolean(entry?.messageId || entry?.createPromise);
  }

  close(): void {
    this.disposed = true;
    for (const entry of this.tasks.values()) {
      this.clearTimer(entry);
    }
    for (const wave of this.waves.values()) {
      this.clearWaveTimer(wave);
    }
  }

  private resolveWaveId(taskId: string, eventWaveId?: string): string | undefined {
    if (eventWaveId && eventWaveId.trim().length > 0) {
      const normalized = eventWaveId.trim();
      this.taskToWaveId.set(taskId, normalized);
      return normalized;
    }
    return this.taskToWaveId.get(taskId);
  }

  private getOrCreateWave(waveId: string): TrackedWaveState {
    const existing = this.waves.get(waveId);
    if (existing) {
      return existing;
    }
    const created: TrackedWaveState = {
      waveId,
      taskOrder: [],
      tasks: new Map(),
      replacedTaskIds: new Set(),
      startedAt: Date.now(),
      opChain: Promise.resolve(),
      dirty: false,
      closed: false,
      lastSentAt: 0,
      timer: null,
      delayTimer: null,
    };
    this.waves.set(waveId, created);
    return created;
  }

  private getOrCreateWaveSubtask(
    wave: TrackedWaveState,
    taskId: string,
    workerKind: WorkerKind,
  ): TrackedWaveSubtask {
    const existing = wave.tasks.get(taskId);
    if (existing) {
      return existing;
    }
    const created: TrackedWaveSubtask = {
      taskId,
      order: wave.taskOrder.length,
      workerKind,
      phase: "running",
      startedAt: Date.now(),
    };
    wave.tasks.set(taskId, created);
    if (!wave.taskOrder.includes(taskId)) {
      wave.taskOrder.push(taskId);
    }
    this.taskToWaveId.set(taskId, wave.waveId);
    return created;
  }

  private clearWaveTimer(wave: TrackedWaveState): void {
    if (wave.timer !== null) {
      clearTimeout(wave.timer);
      wave.timer = null;
    }
    if (wave.delayTimer !== null) {
      clearTimeout(wave.delayTimer);
      wave.delayTimer = null;
    }
  }

  private recordBoundedSet(set: Set<string>, value: string): void {
    if (set.has(value)) {
      set.delete(value);
    }
    set.add(value);
    while (set.size > MAX_CLOSED_TASKS) {
      const oldest = set.values().next().value;
      if (oldest === undefined) {
        break;
      }
      set.delete(oldest);
    }
  }

  private scheduleWaveFlush(wave: TrackedWaveState): void {
    if (this.disposed || wave.closed) {
      return;
    }
    if (!wave.createPromise) {
      wave.lastSentAt = Date.now();
      this.startCreateWave(wave);
      return;
    }
    if (wave.timer !== null) {
      return;
    }
    const elapsed = Date.now() - wave.lastSentAt;
    const delay = Math.max(0, this.throttleMs - elapsed);
    wave.timer = setTimeout(() => {
      wave.timer = null;
      if (this.disposed || wave.closed || !wave.dirty) {
        return;
      }
      wave.lastSentAt = Date.now();
      this.enqueueWaveFlush(wave);
    }, delay);
    if (typeof wave.timer.unref === "function") {
      wave.timer.unref();
    }
  }

  private startCreateWave(wave: TrackedWaveState): void {
    const card = buildWaveProgressCard(wave);
    wave.dirty = false;
    const createPromise = (async (): Promise<string | undefined> => {
      try {
        const messageId = await this.sendCardFn(card, wave.waveId);
        if (messageId) {
          wave.messageId = messageId;
          this.recordBoundedSet(this.hadLiveCardWaveIds, wave.waveId);
          for (const taskId of wave.taskOrder) {
            this.recordLiveCard(taskId);
          }
          for (const oldTaskId of wave.replacedTaskIds) {
            this.recordLiveCard(oldTaskId);
          }
        } else {
          wave.createPromise = undefined;
        }
        return messageId;
      } catch (err) {
        wave.createPromise = undefined;
        this.onError?.(err);
        return undefined;
      }
    })();
    wave.createPromise = createPromise;
    wave.opChain = wave.opChain.then(async () => {
      await createPromise;
    });
  }

  private enqueueWaveFlush(wave: TrackedWaveState): void {
    wave.opChain = wave.opChain.then(async () => {
      if (this.disposed && !wave.closed) {
        return;
      }
      if (wave.createPromise) {
        await wave.createPromise;
      }
      if (!wave.messageId || !wave.dirty) {
        return;
      }
      const card = buildWaveProgressCard(wave);
      wave.dirty = false;
      try {
        await this.updateCardFn(wave.messageId, card);
      } catch (err) {
        this.onError?.(err);
      }
    });
  }

  private pruneClosedWaves(): void {
    if (this.waves.size <= MAX_CLOSED_TASKS) {
      return;
    }
    for (const [id, wave] of this.waves) {
      if (this.waves.size <= MAX_CLOSED_TASKS) {
        break;
      }
      if (wave.closed) {
        this.clearWaveTimer(wave);
        this.waves.delete(id);
        for (const taskId of wave.taskOrder) {
          if (this.taskToWaveId.get(taskId) === id) {
            this.taskToWaveId.delete(taskId);
          }
        }
        for (const oldTaskId of wave.replacedTaskIds) {
          if (this.taskToWaveId.get(oldTaskId) === id) {
            this.taskToWaveId.delete(oldTaskId);
          }
        }
      }
    }
  }

  private getOrCreate(taskId: string, workerKind: WorkerKind): TrackedTaskState {
    const existing = this.tasks.get(taskId);
    if (existing) {
      return existing;
    }
    const created: TrackedTaskState = {
      taskId,
      workerKind,
      phase: "running",
      thinkingTail: "",
      toolSteps: [],
      outputTail: "",
      startedAt: Date.now(),
      opChain: Promise.resolve(),
      dirty: false,
      closed: false,
      lastSentAt: 0,
      timer: null,
      delayTimer: null,
    };
    this.tasks.set(taskId, created);
    return created;
  }

  private clearTimer(entry: TrackedTaskState): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.delayTimer !== null) {
      clearTimeout(entry.delayTimer);
      entry.delayTimer = null;
    }
  }

  private recordLiveCard(taskId: string): void {
    if (this.hadLiveCardTaskIds.has(taskId)) {
      this.hadLiveCardTaskIds.delete(taskId);
    }
    this.hadLiveCardTaskIds.add(taskId);
    while (this.hadLiveCardTaskIds.size > MAX_CLOSED_TASKS) {
      const oldest = this.hadLiveCardTaskIds.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.hadLiveCardTaskIds.delete(oldest);
    }
  }

  private scheduleFlush(entry: TrackedTaskState): void {
    if (this.disposed || entry.closed) {
      return;
    }

    // First progress event sends immediately (unless deferred for fast headless tasks).
    if (!entry.createPromise) {
      if (entry.workerKind === "headless" && this.headlessInitialDelayMs > 0) {
        if (entry.delayTimer !== null) {
          return;
        }
        entry.delayTimer = setTimeout(() => {
          entry.delayTimer = null;
          if (this.disposed || entry.closed || !entry.dirty || entry.createPromise) {
            return;
          }
          entry.lastSentAt = Date.now();
          this.startCreate(entry);
        }, this.headlessInitialDelayMs);
        if (typeof entry.delayTimer.unref === "function") {
          entry.delayTimer.unref();
        }
        return;
      }
      entry.lastSentAt = Date.now();
      this.startCreate(entry);
      return;
    }

    // If a timer is already pending, let it pick up the latest dirty state.
    if (entry.timer !== null) {
      return;
    }

    const elapsed = Date.now() - entry.lastSentAt;
    const delay = Math.max(0, this.throttleMs - elapsed);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (this.disposed || entry.closed || !entry.dirty) {
        return;
      }
      entry.lastSentAt = Date.now();
      this.enqueueFlush(entry);
    }, delay);
    if (typeof entry.timer.unref === "function") {
      entry.timer.unref();
    }
  }

  private startCreate(entry: TrackedTaskState): void {
    const card = buildProgressCard(entry);
    entry.dirty = false;
    const createPromise = (async (): Promise<string | undefined> => {
      try {
        const messageId = await this.sendCardFn(card, entry.taskId);
        if (messageId) {
          entry.messageId = messageId;
          this.recordLiveCard(entry.taskId);
        } else {
          entry.createPromise = undefined;
        }
        return messageId;
      } catch (err) {
        entry.createPromise = undefined;
        this.onError?.(err);
        return undefined;
      }
    })();
    entry.createPromise = createPromise;
    entry.opChain = entry.opChain.then(async () => {
      await createPromise;
    });
  }

  private enqueueFlush(entry: TrackedTaskState): void {
    entry.opChain = entry.opChain.then(async () => {
      if (this.disposed && !entry.closed) {
        return;
      }
      if (entry.createPromise) {
        await entry.createPromise;
      }
      if (!entry.messageId || !entry.dirty) {
        return;
      }
      const card = buildProgressCard(entry);
      entry.dirty = false;
      try {
        await this.updateCardFn(entry.messageId, card);
      } catch (err) {
        this.onError?.(err);
      }
    });
  }

  private pruneClosedTasks(): void {
    if (this.tasks.size <= MAX_CLOSED_TASKS) {
      return;
    }
    for (const [id, entry] of this.tasks) {
      if (this.tasks.size <= MAX_CLOSED_TASKS) {
        break;
      }
      if (entry.closed) {
        this.clearTimer(entry);
        this.tasks.delete(id);
      }
    }
  }
}
