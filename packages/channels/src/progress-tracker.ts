import { randomUUID } from "node:crypto";
import {
  type BlockEvent,
  type CardAction,
  type ExitEvent,
  type LayeredCard,
  LayeredCardSchema,
  type ProgressEvent,
  type ReceiptWorktreeSummary,
  type StateEvent,
  type WorkerKind,
} from "@pa/protocol";

const DEFAULT_THROTTLE_MS = 1500;
const MAX_TOOL_STEPS = 6;
const MAX_CARD_BODY_BYTES = 2400;
const MAX_GOAL_BYTES = 400;
const MAX_NOTE_BYTES = 400;
const MAX_THINKING_BYTES = 700;
const MAX_OUTPUT_BYTES = 1000;
const MAX_CLOSED_TASKS = 200;
const ELLIPSIS = "…";
const ELLIPSIS_BYTES = Buffer.byteLength(ELLIPSIS, "utf8");

const WORKER_ROLE_LABELS: Record<WorkerKind, string> = {
  pi: "代码助手",
  headless: "终端任务",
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

interface TrackedTaskState {
  taskId: string;
  workerKind: WorkerKind;
  goal?: string;
  phase: TrackerPhase;
  thinkingTail: string;
  toolSteps: string[];
  outputTail: string;
  statusNote?: string;
  actions?: CardAction[];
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

/**
 * Maps a `WorkerKind` to its natural Chinese role name for live-presence card headers.
 */
export function workerRoleLabel(workerKind: WorkerKind): string {
  return WORKER_ROLE_LABELS[workerKind];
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
  const headerSections: string[] = [];
  if (entry.goal && entry.goal.trim().length > 0) {
    headerSections.push(`**任务**\n${truncateHeadUtf8(entry.goal.trim(), MAX_GOAL_BYTES)}`);
  }
  if (entry.statusNote) {
    const cleanedNote = cleanStatusNote(entry.statusNote);
    if (cleanedNote.length > 0) {
      const label =
        entry.phase === "blocked" ? "等待原因" : entry.phase === "running" ? "状态" : "结果";
      headerSections.push(`**${label}**\n${truncateHeadUtf8(cleanedNote, MAX_NOTE_BYTES)}`);
    }
  }

  // 元信息行：任务编号 · worker 角色 · 状态（缺失字段自动省略）。
  const metaParts: string[] = [];
  if (entry.taskId.trim().length > 0) {
    metaParts.push(`#${entry.taskId}`);
  }
  const roleLabel = workerRoleLabel(entry.workerKind);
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

  let toolSteps = [...entry.toolSteps];
  let thinking = entry.thinkingTail;
  let output = entry.outputTail;

  const assemble = (): string => {
    const sections = [...headerSections];
    if (thinking.length > 0) {
      sections.push(`**💭 思路**\n${thinking}`);
    }
    if (toolSteps.length > 0) {
      sections.push(`**⚙️ 正在做**\n${toolSteps.map((s) => `- ${s}`).join("\n")}`);
    }
    if (output.length > 0) {
      sections.push(`**📤 现场进展**\n${output}`);
    }
    sections.push(footer);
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

  // Clear thinking/output sections if fixed headers + remaining text still exceed budget.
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
  const role = workerRoleLabel(entry.workerKind);
  const title = `${PHASE_STATUS_LABELS[entry.phase]} · ${role}`;
  const body = formatCardBody(entry) || title;
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title,
    body,
    taskId: entry.taskId,
    status: entry.phase,
    provenance: [],
    ...(entry.actions && entry.actions.length > 0 ? { actions: entry.actions } : {}),
    createdAt: new Date().toISOString(),
  });
}

/**
 * Tracks live worker progress events per task and renders throttled, in-place
 * interactive progress cards via a single `sendCard` followed by `updateCard`.
 */
export class TaskProgressTracker {
  private readonly sendCardFn: (card: LayeredCard, taskId?: string) => Promise<string | undefined>;
  private readonly updateCardFn: (messageId: string, card: LayeredCard) => Promise<void>;
  private readonly throttleMs: number;
  private readonly headlessInitialDelayMs: number;
  private readonly onError?: (err: unknown) => void;
  private readonly tasks = new Map<string, TrackedTaskState>();
  private readonly hadLiveCardTaskIds = new Set<string>();
  private disposed = false;

  constructor(options: TaskProgressTrackerOptions) {
    this.sendCardFn = options.sendCard;
    this.updateCardFn = options.updateCard;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.headlessInitialDelayMs = Math.max(0, options.headlessInitialDelayMs ?? 0);
    this.onError = options.onError;
  }

  onState(event: StateEvent, goal?: string): void {
    if (this.disposed || event.workerKind === "dreaming") {
      return;
    }
    const entry = this.getOrCreate(event.taskId, event.workerKind);
    entry.workerKind = event.workerKind;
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
    const entry = this.getOrCreate(event.taskId, event.workerKind);
    if (entry.closed) {
      return;
    }
    entry.workerKind = event.workerKind;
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

  onExit(event: ExitEvent, summary?: string, worktree?: ReceiptWorktreeSummary): void {
    if (this.disposed || event.workerKind === "dreaming") {
      return;
    }
    const entry = this.tasks.get(event.taskId);
    if (!entry) {
      return;
    }
    entry.workerKind = event.workerKind;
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

  hasMessage(taskId: string): boolean {
    if (this.hadLiveCardTaskIds.has(taskId)) {
      return true;
    }
    const entry = this.tasks.get(taskId);
    return Boolean(entry?.messageId || entry?.createPromise);
  }

  close(): void {
    this.disposed = true;
    for (const entry of this.tasks.values()) {
      this.clearTimer(entry);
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
