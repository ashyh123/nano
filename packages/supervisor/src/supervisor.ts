import {
  type BlockEvent,
  type DurableTaskRecord,
  type DurableTaskStatus,
  type ExitEvent,
  type StateEvent,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerKind,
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
  waitForResume: () => Promise<unknown>;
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
  onRecoveredResume?: (record: TaskRecord, payload: unknown) => Promise<void> | void;
}

export interface DispatchOptions {
  idempotencyKey?: string;
}

interface InternalTaskState {
  record: TaskRecord;
  controller: AbortController;
  resumeResolver?: (payload: unknown) => void;
  resumeRejecter?: (err: Error) => void;
  isRecoveredBlocked?: boolean;
  worktree?: HerdrWorktreeResult;
  completionPromise?: Promise<TaskRecord>;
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

  getTask(taskId: string): TaskRecord | undefined {
    const state = this.tasks.get(taskId);
    return state ? { ...state.record } : undefined;
  }

  listTasks(): TaskRecord[] {
    return Array.from(this.tasks.values(), (state) => ({ ...state.record }));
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
        };

        state.completionPromise = new Promise<TaskRecord>((resolveCompletion) => {
          state.resumeResolver = (payload: unknown) => {
            const resumedAt = Date.now();
            void (async () => {
              try {
                if (this.onRecoveredResume) {
                  await this.onRecoveredResume({ ...state.record }, payload);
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
      controller,
      worktree,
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

  private persistTask(record: TaskRecord, extra?: UpsertTaskExtra): void {
    this.durableStore?.upsertTask(record, extra);
  }

  private emitExitEvent(event: ExitEvent): void {
    this.bus.emit(event);
    this.durableStore?.appendEvent(event.taskId, event.type, event);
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
  }
}
