import crypto from "node:crypto";
import {
  type BlockEvent,
  type DurableTaskRecord,
  type DurableTaskStatus,
  type ExitEvent,
  type ProgressEvent,
  type ProgressKind,
  type StateEvent,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerInspectEvent,
  type WorkerInspectResult,
  WorkerInspectResultSchema,
  type WorkerKind,
  type WorkerMessage,
  WorkerMessageSchema,
  type WorkerTaskSpec,
  WorkerTaskSpecSchema,
} from "@pa/protocol";
import { DurableTaskStore, type UpsertTaskExtra } from "./durable-store.js";
import { HerdrAdapter, type HerdrWorktreeResult } from "./herdr-adapter.js";
import { buildSessionId } from "./sedna-space.js";
import { SocketBusServer } from "./socket-bus.js";

export interface SupervisorLedger {
  appendFailure(input: {
    taskId?: string;
    workerKind: string;
    commandOrAction: string;
    exitCode: number;
    stderr: string;
    resolution?: string;
  }): unknown;
  appendFileTrail(input: {
    taskId?: string;
    sessionId?: string;
    filePath: string;
    changeType: string;
    diffSummary: string;
  }): unknown;
}

export interface WorkerContext {
  taskId: string;
  emitState: (phase: StateEvent["phase"], summary: string) => void;
  emitBlock: (block: Omit<BlockEvent, "type" | "taskId" | "workerKind" | "timestamp">) => void;
  emitProgress: (kind: ProgressKind, text: string) => void;
  waitForResume: () => Promise<unknown>;
  askRouter: (question: string, choices?: string[]) => Promise<string>;
  onSteeringMessage: (handler: (msg: WorkerMessage) => Promise<void> | void) => void;
  registerInspector: (fn: (tailLines: number) => Promise<string> | string) => void;
  signal: AbortSignal;
  worktreePath?: string;
  sednaSessionId?: string;
}

export interface WorkerRunner {
  execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt>;
}

export type TaskStatus = DurableTaskStatus;

export interface TaskRecord {
  taskId: string;
  idempotencyKey?: string;
  workerKind: WorkerKind;
  goal: string;
  status: TaskStatus;
  blockKind?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeBackend?: "herdr" | "git-worktree";
  sednaSessionId?: string;
  createdAt: string;
  updatedAt: string;
  receipt?: WorkerDoneReceipt;
  error?: string;
  blockReason?: string;
}

export interface TaskSupervisorOptions {
  socketPath: string;
  ledger?: SupervisorLedger;
  herdr?: HerdrAdapter;
  storePath?: string;
  durableStore?: DurableTaskStore;
  cleanupWorktreeOnExit?: boolean;
  onRecoveredResume?: (record: TaskRecord, payload: unknown) => Promise<void> | void;
}

export interface DispatchOptions {
  idempotencyKey?: string;
}

interface InternalTaskState {
  record: TaskRecord;
  spec?: WorkerTaskSpec;
  controller: AbortController;
  resumeResolver?: (payload: unknown) => void;
  resumeRejecter?: (err: Error) => void;
  isRecoveredBlocked?: boolean;
  worktree?: HerdrWorktreeResult;
  completionPromise?: Promise<TaskRecord>;
  events: WorkerInspectEvent[];
  messages: WorkerMessage[];
  steeringInbox: WorkerMessage[];
  steeringHandler?: (msg: WorkerMessage) => Promise<void> | void;
  inspector?: (tailLines: number) => Promise<string> | string;
}

const MAX_IN_MEMORY_HISTORY = 50;
const MAX_INSPECT_ITEMS = 10;
const MAX_INSPECT_OUTPUT_BYTES = 1536;
const MAX_INSPECT_TOTAL_BYTES = 2048;
const MAX_PROGRESS_TEXT_BYTES = 512;
const TERMINAL_TASK_STATUSES = new Set<TaskStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

function isApprovalDenied(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    "approved" in payload &&
    (payload as { approved?: unknown }).approved === false
  );
}

function truncateUtf8Tail(input: string, maxBytes: number): { value: string; truncated: boolean } {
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

function truncateUtf8Head(input: string, maxBytes: number): { value: string; truncated: boolean } {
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

function summarizeEventPayload(eventType: string, payload: unknown): string {
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (typeof record.summary === "string" && record.summary.length > 0) {
      return record.summary;
    }
    if (typeof record.reason === "string" && record.reason.length > 0) {
      return record.reason;
    }
    if (typeof record.stderr === "string" && record.stderr.length > 0) {
      return record.stderr;
    }
    if (typeof record.exitCode === "number") {
      return `exitCode=${record.exitCode}`;
    }
    if (typeof record.phase === "string" && record.phase.length > 0) {
      return `phase=${record.phase}`;
    }
  }
  try {
    return JSON.stringify(payload ?? eventType);
  } catch {
    return eventType;
  }
}

function extractAnswerText(payload: unknown): string {
  if (typeof payload === "string") {
    return payload;
  }
  if (payload && typeof payload === "object" && "answer" in payload) {
    return String((payload as { answer: unknown }).answer);
  }
  return JSON.stringify(payload ?? "");
}

function durableRecordToTaskRecord(durable: DurableTaskRecord): TaskRecord {
  let receipt: WorkerDoneReceipt | undefined;
  if (durable.receiptJson) {
    try {
      receipt = WorkerDoneReceiptSchema.parse(JSON.parse(durable.receiptJson));
    } catch {
      // Leave receipt undefined if persisted JSON cannot be parsed.
    }
  }
  return {
    taskId: durable.taskId,
    idempotencyKey: durable.idempotencyKey,
    workerKind: durable.workerKind,
    goal: durable.goal,
    status: durable.status,
    blockKind: durable.blockKind,
    blockReason: durable.blockReason,
    worktreePath: durable.worktreePath,
    worktreeBranch: durable.worktreeBranch,
    sednaSessionId: durable.sednaSessionId,
    createdAt: durable.createdAt,
    updatedAt: durable.updatedAt,
    receipt,
    error: durable.error,
  };
}

export class TaskSupervisor {
  private readonly bus: SocketBusServer;
  private readonly ledger?: SupervisorLedger;
  private readonly herdr: HerdrAdapter;
  private readonly durableStore?: DurableTaskStore;
  private readonly ownsDurableStore: boolean;
  private readonly cleanupWorktreeOnExit: boolean;
  private readonly onRecoveredResume?: (
    record: TaskRecord,
    payload: unknown,
  ) => Promise<void> | void;
  private readonly runners = new Map<WorkerKind, WorkerRunner>();
  private readonly tasks = new Map<string, InternalTaskState>();
  private stopping = false;

  constructor(options: TaskSupervisorOptions) {
    this.bus = new SocketBusServer(options.socketPath);
    this.ledger = options.ledger;
    this.herdr = options.herdr ?? new HerdrAdapter();
    if (options.durableStore) {
      this.durableStore = options.durableStore;
      this.ownsDurableStore = false;
    } else if (options.storePath) {
      this.durableStore = new DurableTaskStore(options.storePath);
      this.ownsDurableStore = true;
    } else {
      this.durableStore = undefined;
      this.ownsDurableStore = false;
    }
    this.cleanupWorktreeOnExit = options.cleanupWorktreeOnExit ?? false;
    this.onRecoveredResume = options.onRecoveredResume;
  }

  get socketPath(): string {
    return this.bus.path;
  }

  async start(): Promise<void> {
    await this.bus.start();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const state of this.tasks.values()) {
      if (
        state.record.status === "queued" ||
        state.record.status === "running" ||
        state.record.status === "blocked"
      ) {
        state.controller.abort(new Error("Supervisor stopping"));
        state.resumeRejecter?.(new Error("Supervisor stopping"));
      }
    }
    await this.bus.close();
    if (this.ownsDurableStore && this.durableStore) {
      this.durableStore.close();
    }
  }

  registerRunner(workerKind: WorkerKind, runner: WorkerRunner): this {
    this.runners.set(workerKind, runner);
    return this;
  }

  private durableToTaskRecord(durable: DurableTaskRecord): TaskRecord {
    let receipt: WorkerDoneReceipt | undefined;
    if (durable.receiptJson) {
      try {
        const parsed = WorkerDoneReceiptSchema.safeParse(JSON.parse(durable.receiptJson));
        if (parsed.success) {
          receipt = parsed.data;
        }
      } catch {
        receipt = undefined;
      }
    }
    return {
      taskId: durable.taskId,
      idempotencyKey: durable.idempotencyKey,
      workerKind: durable.workerKind,
      goal: durable.goal,
      status: durable.status,
      blockKind: durable.blockKind,
      worktreePath: durable.worktreePath,
      worktreeBranch: durable.worktreeBranch,
      sednaSessionId: durable.sednaSessionId,
      createdAt: durable.createdAt,
      updatedAt: durable.updatedAt,
      receipt,
      error: durable.error,
      blockReason: durable.blockReason,
    };
  }

  getTask(taskId: string): TaskRecord | undefined {
    const state = this.tasks.get(taskId);
    if (state) {
      return { ...state.record };
    }
    const persisted = this.durableStore?.getTask(taskId);
    return persisted ? this.durableToTaskRecord(persisted) : undefined;
  }

  getTaskSpec(taskId: string): WorkerTaskSpec | undefined {
    const inMemory = this.tasks.get(taskId)?.spec;
    if (inMemory) {
      return { ...inMemory };
    }
    const specJson = this.durableStore?.getTask(taskId)?.specJson;
    if (!specJson) {
      return undefined;
    }
    try {
      const parsed = WorkerTaskSpecSchema.safeParse(JSON.parse(specJson));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  listTasks(): TaskRecord[] {
    const merged = new Map<string, TaskRecord>();
    if (this.durableStore) {
      for (const persisted of this.durableStore.listTasks()) {
        merged.set(persisted.taskId, this.durableToTaskRecord(persisted));
      }
    }
    for (const [taskId, state] of this.tasks.entries()) {
      merged.set(taskId, { ...state.record });
    }
    return Array.from(merged.values());
  }

  async cleanupWorktree(taskId: string): Promise<boolean> {
    const state = this.tasks.get(taskId);
    if (!state?.worktree) {
      return false;
    }
    const worktree = state.worktree;
    await this.herdr.removeWorktree(worktree.repoRoot, worktree.worktreePath, worktree.workspaceId);
    state.worktree = undefined;
    return true;
  }

  async waitForTask(taskId: string): Promise<TaskRecord> {
    const state = this.tasks.get(taskId);
    if (!state) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    if (state.completionPromise) {
      return state.completionPromise;
    }
    return { ...state.record };
  }

  recover(): { recoveredBlocked: TaskRecord[]; markedInterrupted: TaskRecord[] } {
    if (!this.durableStore) {
      return { recoveredBlocked: [], markedInterrupted: [] };
    }

    const recoveredBlocked: TaskRecord[] = [];
    const markedInterrupted: TaskRecord[] = [];
    const active = this.durableStore.listActiveTasks();

    for (const durable of active) {
      const existing = this.tasks.get(durable.taskId);
      if (existing && !existing.isRecoveredBlocked && existing.completionPromise) {
        continue;
      }

      if (durable.status === "blocked") {
        const record = durableRecordToTaskRecord(durable);
        const controller = new AbortController();
        const state: InternalTaskState = {
          record,
          controller,
          isRecoveredBlocked: true,
          events: [],
          messages: [],
          steeringInbox: [],
        };

        state.completionPromise = new Promise<TaskRecord>((resolveCompletion) => {
          state.resumeResolver = (payload: unknown) => {
            const resumedAt = Date.now();
            void (async () => {
              try {
                if (this.onRecoveredResume) {
                  await this.onRecoveredResume({ ...state.record }, payload);
                } else if (isApprovalDenied(payload)) {
                  const message = "Approval denied";
                  state.record.status = "cancelled";
                  state.record.error = message;
                  state.record.blockKind = undefined;
                  state.record.blockReason = undefined;
                  state.record.updatedAt = new Date().toISOString();
                  this.persistTask(state.record);
                  this.emitExitEvent({
                    type: "exit",
                    taskId: state.record.taskId,
                    workerKind: state.record.workerKind,
                    exitCode: 1,
                    stderr: message,
                    durationMs: Math.max(0, Date.now() - resumedAt),
                    timestamp: state.record.updatedAt,
                  });
                  resolveCompletion({ ...state.record });
                  return;
                }
                state.record.status = "completed";
                state.record.updatedAt = new Date().toISOString();
                this.persistTask(state.record);
                this.emitExitEvent({
                  type: "exit",
                  taskId: state.record.taskId,
                  workerKind: state.record.workerKind,
                  exitCode: 0,
                  durationMs: Math.max(0, Date.now() - resumedAt),
                  timestamp: state.record.updatedAt,
                });
                resolveCompletion({ ...state.record });
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                const cancelled = state.controller.signal.aborted;
                if (this.ledger && !cancelled) {
                  this.ledger.appendFailure({
                    taskId: state.record.taskId,
                    workerKind: state.record.workerKind,
                    commandOrAction: state.record.goal,
                    exitCode: 1,
                    stderr: message,
                  });
                }
                state.record.status = cancelled ? "cancelled" : "failed";
                state.record.error = message;
                state.record.updatedAt = new Date().toISOString();
                this.persistTask(state.record);
                this.emitExitEvent({
                  type: "exit",
                  taskId: state.record.taskId,
                  workerKind: state.record.workerKind,
                  exitCode: 1,
                  stderr: message,
                  durationMs: Math.max(0, Date.now() - resumedAt),
                  timestamp: state.record.updatedAt,
                });
                resolveCompletion({ ...state.record });
              }
            })();
          };

          state.resumeRejecter = (err: Error) => {
            if (this.stopping) {
              // Preserve persisted "blocked" status across graceful shutdown.
              resolveCompletion({ ...state.record });
              return;
            }
            const message = err.message || "Cancelled by supervisor";
            state.record.status = "cancelled";
            state.record.error = message;
            state.record.blockKind = undefined;
            state.record.blockReason = undefined;
            state.record.updatedAt = new Date().toISOString();
            this.persistTask(state.record);
            this.emitExitEvent({
              type: "exit",
              taskId: state.record.taskId,
              workerKind: state.record.workerKind,
              exitCode: 1,
              stderr: message,
              durationMs: 0,
              timestamp: state.record.updatedAt,
            });
            resolveCompletion({ ...state.record });
          };
        });

        this.tasks.set(record.taskId, state);
        recoveredBlocked.push({ ...record });
      } else {
        const record = durableRecordToTaskRecord(durable);
        record.status = "interrupted";
        record.error = "Process interrupted before completion";
        record.updatedAt = new Date().toISOString();

        this.tasks.set(record.taskId, {
          record,
          controller: new AbortController(),
          events: [],
          messages: [],
          steeringInbox: [],
        });
        this.persistTask(record);
        this.ledger?.appendFailure({
          taskId: record.taskId,
          workerKind: record.workerKind,
          commandOrAction: record.goal,
          exitCode: 1,
          stderr: record.error,
        });
        markedInterrupted.push({ ...record });
      }
    }

    return { recoveredBlocked, markedInterrupted };
  }

  async dispatch(rawSpec: WorkerTaskSpec, options?: DispatchOptions): Promise<TaskRecord> {
    const spec = WorkerTaskSpecSchema.parse(rawSpec);
    const metadataKey =
      typeof spec.metadata?.idempotencyKey === "string" &&
      spec.metadata.idempotencyKey.trim().length > 0
        ? spec.metadata.idempotencyKey.trim()
        : undefined;
    const idempotencyKey = options?.idempotencyKey?.trim() || metadataKey || undefined;

    if (this.durableStore && idempotencyKey) {
      const persisted = this.durableStore.getTaskByIdempotencyKey(idempotencyKey);
      if (persisted) {
        return durableRecordToTaskRecord(persisted);
      }
    }

    const runner = this.runners.get(spec.workerKind);
    if (!runner) {
      throw new Error(`No runner registered for workerKind "${spec.workerKind}"`);
    }

    const existing = this.tasks.get(spec.taskId);
    if (
      existing &&
      (existing.record.status === "queued" ||
        existing.record.status === "running" ||
        existing.record.status === "blocked")
    ) {
      throw new Error(`Task "${spec.taskId}" is already active`);
    }

    let worktree: HerdrWorktreeResult | undefined;
    if ((spec.workerKind === "pi" || spec.workerKind === "herdr") && spec.repoRoot) {
      worktree = await this.herdr.createWorktree(spec.repoRoot, spec.taskId, spec.branchBase);
    }

    const sednaSessionId =
      spec.workerKind === "sedna"
        ? (spec.sednaSessionId ?? buildSessionId(spec.taskId))
        : spec.sednaSessionId;

    const now = new Date().toISOString();
    const record: TaskRecord = {
      taskId: spec.taskId,
      idempotencyKey,
      workerKind: spec.workerKind,
      goal: spec.goal,
      status: "queued",
      worktreePath: worktree?.worktreePath,
      worktreeBranch: worktree?.branch,
      worktreeBackend: worktree?.backend,
      sednaSessionId,
      createdAt: now,
      updatedAt: now,
    };

    const controller = new AbortController();
    const state: InternalTaskState = {
      record,
      spec,
      controller,
      worktree,
      events: [],
      messages: [],
      steeringInbox: [],
    };
    this.tasks.set(spec.taskId, state);
    this.persistTask(record, {
      idempotencyKey,
      herdrAgent: spec.herdrAgent,
      specJson: JSON.stringify(spec),
    });

    this.emitStateEvent(spec.taskId, spec.workerKind, "queued", `Queued ${spec.workerKind} task`);

    state.completionPromise = this.runTask(spec, runner, state);
    return { ...record };
  }

  resumeTask(taskId: string, payload?: unknown): void {
    const state = this.tasks.get(taskId);
    if (!state) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    if (state.record.status !== "blocked" || !state.resumeResolver) {
      throw new Error(`Task "${taskId}" is not blocked (status=${state.record.status})`);
    }

    const resolve = state.resumeResolver;
    state.resumeResolver = undefined;
    state.resumeRejecter = undefined;
    if (state.isRecoveredBlocked && !this.onRecoveredResume && isApprovalDenied(payload)) {
      resolve(payload);
      return;
    }
    state.record.status = "running";
    state.record.blockKind = undefined;
    state.record.blockReason = undefined;
    state.record.updatedAt = new Date().toISOString();
    this.persistTask(state.record);

    this.emitStateEvent(taskId, state.record.workerKind, "resumed", `Resumed task ${taskId}`);
    resolve(payload);
  }

  cancelTask(taskId: string, reason = "Cancelled by supervisor"): void {
    const state = this.tasks.get(taskId);
    if (!state) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    state.controller.abort(new Error(reason));
    if (state.resumeRejecter) {
      const reject = state.resumeRejecter;
      state.resumeResolver = undefined;
      state.resumeRejecter = undefined;
      reject(new Error(reason));
    }
  }

  async sendMessage(
    taskId: string,
    text: string,
    mode: "steer" | "followup" = "steer",
  ): Promise<WorkerMessage> {
    const state = this.tasks.get(taskId);
    if (!state) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }
    if (TERMINAL_TASK_STATUSES.has(state.record.status)) {
      throw new Error(
        `Cannot send message to terminal task ${taskId} (status: ${state.record.status})`,
      );
    }
    if (text.length === 0) {
      throw new Error("Message text must not be empty");
    }

    const msg = this.recordMessage(state, "router_to_worker", mode, text);
    this.emitStateEvent(
      taskId,
      state.record.workerKind,
      "running",
      `Router sent ${mode} message to worker`,
    );

    if (state.record.status === "blocked" && state.record.blockKind === "need_input") {
      this.resumeTask(taskId, { answer: text });
    } else if (
      state.record.status === "running" ||
      state.record.status === "queued" ||
      state.record.status === "blocked"
    ) {
      if (state.steeringHandler) {
        try {
          await state.steeringHandler(msg);
        } catch {
          // Keep message persisted even if the live handler throws.
        }
      } else {
        state.steeringInbox.push(msg);
      }
    }

    return msg;
  }

  async inspectTask(taskId: string, tailLines = 30): Promise<WorkerInspectResult> {
    const state = this.tasks.get(taskId);
    const persisted = !state ? this.durableStore?.getTask(taskId) : undefined;
    const record = state?.record ?? (persisted ? this.durableToTaskRecord(persisted) : undefined);
    if (!record) {
      throw new Error(`Unknown taskId: ${taskId}`);
    }

    const safeTailLines = Math.max(1, Math.floor(tailLines));
    const recentEvents: WorkerInspectEvent[] = this.durableStore
      ? this.durableStore
          .listEvents(taskId, 200)
          .slice(-MAX_INSPECT_ITEMS)
          .map((ev) => ({
            eventType: ev.eventType,
            summary: summarizeEventPayload(ev.eventType, ev.payload),
            createdAt: ev.createdAt,
          }))
      : (state?.events ?? []).slice(-MAX_INSPECT_ITEMS).map((ev) => ({ ...ev }));

    const recentMessages: WorkerMessage[] = this.durableStore
      ? this.durableStore.listMessages(taskId, MAX_INSPECT_ITEMS)
      : (state?.messages ?? []).slice(-MAX_INSPECT_ITEMS).map((msg) => ({ ...msg }));

    let outputTail: string | undefined;
    let truncated = false;
    if (state?.inspector) {
      try {
        const raw = await state.inspector(safeTailLines);
        outputTail = typeof raw === "string" ? raw : String(raw ?? "");
      } catch (err) {
        outputTail = `[inspector error: ${err instanceof Error ? err.message : String(err)}]`;
      }
      const capped = truncateUtf8Tail(outputTail, MAX_INSPECT_OUTPUT_BYTES);
      outputTail = capped.value;
      if (capped.truncated) {
        truncated = true;
      }
    }

    if (outputTail === undefined || outputTail.trim().length === 0) {
      const fallbackParts: string[] = [];
      if (record.receipt) {
        fallbackParts.push(record.receipt.summary);
        const evidence = record.receipt.verification.evidence.trim();
        if (evidence.length > 0 && evidence !== record.receipt.summary.trim()) {
          fallbackParts.push(`Evidence: ${evidence}`);
        }
      } else if (record.error && record.error.trim().length > 0) {
        fallbackParts.push(`Error: ${record.error.trim()}`);
      }
      if (fallbackParts.length > 0) {
        const capped = truncateUtf8Tail(fallbackParts.join("\n"), MAX_INSPECT_OUTPUT_BYTES);
        outputTail = capped.value;
        if (capped.truncated) {
          truncated = true;
        }
      }
    }

    const result: WorkerInspectResult = {
      taskId: record.taskId,
      workerKind: record.workerKind,
      status: record.status,
      goal: record.goal,
      blockKind: record.blockKind,
      blockReason: record.blockReason,
      recentEvents,
      recentMessages,
      outputTail,
      truncated,
    };

    while (Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_INSPECT_TOTAL_BYTES) {
      result.truncated = true;
      if (result.recentMessages.length > 0) {
        result.recentMessages.shift();
      } else if (result.recentEvents.length > 0) {
        result.recentEvents.shift();
      } else if (result.outputTail !== undefined && result.outputTail.length > 0) {
        const currentBytes = Buffer.byteLength(result.outputTail, "utf8");
        const nextBytes = Math.max(0, Math.floor(currentBytes / 2) - 1);
        const trimmed = truncateUtf8Tail(result.outputTail, nextBytes);
        result.outputTail = trimmed.value.length > 0 ? trimmed.value : undefined;
      } else if (result.blockReason && result.blockReason.length > 16) {
        const currentBytes = Buffer.byteLength(result.blockReason, "utf8");
        const nextBytes = Math.max(16, Math.floor(currentBytes / 2));
        result.blockReason = truncateUtf8Head(result.blockReason, nextBytes).value;
      } else if (result.goal.length > 16) {
        const currentBytes = Buffer.byteLength(result.goal, "utf8");
        const nextBytes = Math.max(16, Math.floor(currentBytes / 2));
        result.goal = truncateUtf8Head(result.goal, nextBytes).value;
      } else {
        break;
      }
    }

    return WorkerInspectResultSchema.parse(result);
  }

  private async runTask(
    spec: WorkerTaskSpec,
    runner: WorkerRunner,
    state: InternalTaskState,
  ): Promise<TaskRecord> {
    const startedAt = Date.now();
    state.record.status = "running";
    state.record.updatedAt = new Date().toISOString();
    this.persistTask(state.record);
    this.emitStateEvent(spec.taskId, spec.workerKind, "starting", `Starting ${spec.goal}`);

    const ctx: WorkerContext = {
      taskId: spec.taskId,
      emitState: (phase, summary) => {
        if (state.record.status !== "blocked") {
          state.record.status = "running";
        }
        state.record.updatedAt = new Date().toISOString();
        this.persistTask(state.record);
        this.emitStateEvent(spec.taskId, spec.workerKind, phase, summary);
      },
      emitBlock: (block) => {
        state.record.status = "blocked";
        state.record.blockKind = block.blockKind;
        state.record.blockReason = block.reason;
        state.record.updatedAt = new Date().toISOString();
        this.persistTask(state.record, { blockKind: block.blockKind });
        const event: BlockEvent = {
          type: "block",
          taskId: spec.taskId,
          workerKind: spec.workerKind,
          ...block,
          timestamp: state.record.updatedAt,
        };
        this.bus.emit(event);
        this.durableStore?.appendEvent(event.taskId, event.type, event);
        this.pushInspectEvent(event.taskId, event.type, block.reason, event.timestamp);
      },
      emitProgress: (kind, text) => {
        this.emitProgressEvent(spec.taskId, spec.workerKind, kind, text);
      },
      waitForResume: () => {
        if (state.controller.signal.aborted) {
          return Promise.reject(
            state.controller.signal.reason instanceof Error
              ? state.controller.signal.reason
              : new Error("Task aborted"),
          );
        }
        return new Promise((resolve, reject) => {
          state.resumeResolver = resolve;
          state.resumeRejecter = reject;
        });
      },
      askRouter: async (question, choices) => {
        this.recordMessage(state, "worker_to_router", "question", question);
        const normalizedChoices = choices
          ?.map((c) => c.trim())
          .filter((c) => c.length > 0)
          .slice(0, 6);
        ctx.emitBlock({
          blockKind: "need_input",
          reason: question,
          choices:
            normalizedChoices && normalizedChoices.length > 0 ? normalizedChoices : undefined,
          resumeHint: "Answer via /resume <taskId> <answer> or Router auto-answer",
        });
        const payload = await ctx.waitForResume();
        const answer = extractAnswerText(payload);
        this.recordMessage(
          state,
          "router_to_worker",
          "answer",
          answer.length > 0 ? answer : "(empty)",
        );
        return answer;
      },
      onSteeringMessage: (handler) => {
        state.steeringHandler = handler;
        if (state.steeringInbox.length === 0) {
          return;
        }
        const pending = state.steeringInbox.splice(0, state.steeringInbox.length);
        let chain: Promise<void> | undefined;
        for (const msg of pending) {
          const invoke = () => {
            try {
              const res = handler(msg);
              if (res && typeof (res as Promise<void>).then === "function") {
                return (res as Promise<void>).catch(() => {
                  // Ignore handler error to keep draining queued messages in order.
                });
              }
            } catch {
              // Ignore sync handler error to keep draining queued messages in order.
            }
            return undefined;
          };
          if (chain) {
            chain = chain.then(() => invoke());
          } else {
            chain = invoke();
          }
        }
      },
      registerInspector: (fn) => {
        state.inspector = fn;
      },
      signal: state.controller.signal,
      worktreePath: state.record.worktreePath,
      sednaSessionId: state.record.sednaSessionId,
    };

    try {
      const rawReceipt = await runner.execute(spec, ctx);
      const receipt = WorkerDoneReceiptSchema.parse(rawReceipt);
      const exitCode = receipt.status === "failed" ? 1 : 0;

      if (this.ledger) {
        for (const trail of receipt.fileTrails) {
          this.ledger.appendFileTrail({
            taskId: spec.taskId,
            sessionId: receipt.ledgerSessionId,
            filePath: trail.path,
            changeType: trail.changeType,
            diffSummary: trail.diffSummary,
          });
        }
        if (exitCode !== 0) {
          this.ledger.appendFailure({
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            commandOrAction: spec.goal,
            exitCode,
            stderr: receipt.verification.evidence || receipt.summary,
          });
        }
      }

      state.record.receipt = receipt;
      state.record.status = exitCode === 0 ? "completed" : "failed";
      state.record.blockKind = undefined;
      state.record.blockReason = undefined;
      state.record.updatedAt = new Date().toISOString();
      this.persistTask(state.record, { receiptJson: JSON.stringify(receipt) });

      if (state.record.status === "completed") {
        await this.maybeCleanupWorktreeOnExit(spec.taskId);
      }

      this.emitExitEvent({
        type: "exit",
        taskId: spec.taskId,
        workerKind: spec.workerKind,
        exitCode,
        receipt,
        durationMs: Math.max(0, Date.now() - startedAt),
        timestamp: state.record.updatedAt,
      });

      return { ...state.record };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const cancelled = state.controller.signal.aborted;

      if (this.ledger && !cancelled) {
        this.ledger.appendFailure({
          taskId: spec.taskId,
          workerKind: spec.workerKind,
          commandOrAction: spec.goal,
          exitCode: 1,
          stderr: message,
        });
      }

      state.record.status = cancelled ? "cancelled" : "failed";
      state.record.error = message;
      state.record.blockKind = undefined;
      state.record.blockReason = undefined;
      state.record.updatedAt = new Date().toISOString();
      this.persistTask(state.record);

      if (cancelled) {
        await this.maybeCleanupWorktreeOnExit(spec.taskId);
      }

      this.emitExitEvent({
        type: "exit",
        taskId: spec.taskId,
        workerKind: spec.workerKind,
        exitCode: 1,
        stderr: message,
        durationMs: Math.max(0, Date.now() - startedAt),
        timestamp: state.record.updatedAt,
      });

      return { ...state.record };
    }
  }

  private async maybeCleanupWorktreeOnExit(taskId: string): Promise<void> {
    if (!this.cleanupWorktreeOnExit) {
      return;
    }
    try {
      await this.cleanupWorktree(taskId);
    } catch {
      // Ignore worktree cleanup errors on task exit.
    }
  }

  private persistTask(record: TaskRecord, extra?: UpsertTaskExtra): void {
    this.durableStore?.upsertTask(record, extra);
  }

  private emitExitEvent(event: ExitEvent): void {
    this.bus.emit(event);
    this.durableStore?.appendEvent(event.taskId, event.type, event);
    this.pushInspectEvent(
      event.taskId,
      event.type,
      event.stderr ? `exit=${event.exitCode}: ${event.stderr}` : `exit=${event.exitCode}`,
      event.timestamp,
    );
  }

  private emitProgressEvent(
    taskId: string,
    workerKind: WorkerKind,
    kind: ProgressKind,
    text: string,
  ): void {
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return;
    }
    const truncated = truncateUtf8Head(trimmed, MAX_PROGRESS_TEXT_BYTES).value;
    if (truncated.length === 0) {
      return;
    }
    const event: ProgressEvent = {
      type: "progress",
      taskId,
      workerKind,
      kind,
      text: truncated,
      timestamp: new Date().toISOString(),
    };
    this.bus.emit(event);
  }

  private emitStateEvent(
    taskId: string,
    workerKind: WorkerKind,
    phase: StateEvent["phase"],
    summary: string,
  ): void {
    const event: StateEvent = {
      type: "state",
      taskId,
      workerKind,
      phase,
      summary,
      timestamp: new Date().toISOString(),
    };
    this.bus.emit(event);
    this.durableStore?.appendEvent(event.taskId, event.type, event);
    this.pushInspectEvent(taskId, event.type, summary, event.timestamp);
  }

  private pushInspectEvent(
    taskId: string,
    eventType: string,
    summary: string,
    createdAt: string,
  ): void {
    const state = this.tasks.get(taskId);
    if (!state) {
      return;
    }
    state.events.push({ eventType, summary, createdAt });
    if (state.events.length > MAX_IN_MEMORY_HISTORY) {
      state.events.splice(0, state.events.length - MAX_IN_MEMORY_HISTORY);
    }
  }

  private recordMessage(
    state: InternalTaskState,
    direction: WorkerMessage["direction"],
    mode: WorkerMessage["mode"],
    text: string,
  ): WorkerMessage {
    const msg = WorkerMessageSchema.parse({
      id: `msg-${crypto.randomUUID()}`,
      taskId: state.record.taskId,
      direction,
      mode,
      text,
      createdAt: new Date().toISOString(),
    });
    this.durableStore?.appendMessage(msg);
    state.messages.push(msg);
    if (state.messages.length > MAX_IN_MEMORY_HISTORY) {
      state.messages.splice(0, state.messages.length - MAX_IN_MEMORY_HISTORY);
    }
    return msg;
  }
}
