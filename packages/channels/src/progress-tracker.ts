import { randomUUID } from "node:crypto";
import {
  type BlockEvent,
  type ExitEvent,
  type LayeredCard,
  LayeredCardSchema,
  type ProgressEvent,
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
  messageId?: string;
  createPromise?: Promise<string | undefined>;
  opChain: Promise<void>;
  dirty: boolean;
  closed: boolean;
  lastSentAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface TaskProgressTrackerOptions {
  sendCard: (card: LayeredCard) => Promise<string | undefined>;
  updateCard: (messageId: string, card: LayeredCard) => Promise<void>;
  throttleMs?: number;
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

function phaseTitlePrefix(phase: TrackerPhase): string {
  switch (phase) {
    case "running":
      return "正在执行";
    case "blocked":
      return "等待处理";
    case "completed":
      return "已完成";
    case "failed":
      return "执行失败";
  }
}

function formatCardBody(entry: TrackedTaskState): string {
  const headerSections: string[] = [];
  if (entry.goal && entry.goal.trim().length > 0) {
    headerSections.push(`**目标**\n${truncateHeadUtf8(entry.goal.trim(), MAX_GOAL_BYTES)}`);
  }
  if (entry.statusNote && entry.statusNote.trim().length > 0) {
    const label =
      entry.phase === "blocked" ? "等待原因" : entry.phase === "running" ? "状态" : "结果";
    headerSections.push(
      `**${label}**\n${truncateHeadUtf8(entry.statusNote.trim(), MAX_NOTE_BYTES)}`,
    );
  }

  let toolSteps = [...entry.toolSteps];
  let thinking = entry.thinkingTail;
  let output = entry.outputTail;

  const assemble = (): string => {
    const sections = [...headerSections];
    if (thinking.length > 0) {
      sections.push(`**💭 思考过程**\n${thinking}`);
    }
    if (toolSteps.length > 0) {
      sections.push(`**⚙️ 执行步骤**\n${toolSteps.map((s) => `- ${s}`).join("\n")}`);
    }
    if (output.length > 0) {
      sections.push(`**📤 实时输出**\n${output}`);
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

function buildProgressCard(entry: TrackedTaskState): LayeredCard {
  const title = `${phaseTitlePrefix(entry.phase)} · ${entry.workerKind}`;
  const body = formatCardBody(entry) || `${phaseTitlePrefix(entry.phase)} · ${entry.taskId}`;
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title,
    body,
    taskId: entry.taskId,
    status: entry.phase,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

/**
 * Tracks live worker progress events per task and renders throttled, in-place
 * interactive progress cards via a single `sendCard` followed by `updateCard`.
 */
export class TaskProgressTracker {
  private readonly sendCardFn: (card: LayeredCard) => Promise<string | undefined>;
  private readonly updateCardFn: (messageId: string, card: LayeredCard) => Promise<void>;
  private readonly throttleMs: number;
  private readonly onError?: (err: unknown) => void;
  private readonly tasks = new Map<string, TrackedTaskState>();
  private disposed = false;

  constructor(options: TaskProgressTrackerOptions) {
    this.sendCardFn = options.sendCard;
    this.updateCardFn = options.updateCard;
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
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
    this.clearTimer(entry);
    if (entry.createPromise || entry.messageId) {
      this.enqueueFlush(entry);
    }
  }

  onExit(event: ExitEvent, summary?: string): void {
    if (this.disposed || event.workerKind === "dreaming") {
      return;
    }
    const entry = this.tasks.get(event.taskId);
    if (!entry) {
      return;
    }
    entry.workerKind = event.workerKind;
    entry.closed = true;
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
    return Boolean(this.tasks.get(taskId)?.messageId);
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
      opChain: Promise.resolve(),
      dirty: false,
      closed: false,
      lastSentAt: 0,
      timer: null,
    };
    this.tasks.set(taskId, created);
    return created;
  }

  private clearTimer(entry: TrackedTaskState): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private scheduleFlush(entry: TrackedTaskState): void {
    if (this.disposed || entry.closed) {
      return;
    }

    // First progress event sends immediately (at most one sendCard per taskId).
    if (!entry.createPromise) {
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
        const messageId = await this.sendCardFn(card);
        if (messageId) {
          entry.messageId = messageId;
        }
        return messageId;
      } catch (err) {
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
