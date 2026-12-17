import {
  type BlockEvent,
  type ExitEvent,
  type StateEvent,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerKind,
  type WorkerTaskSpec,
  WorkerTaskSpecSchema,
} from "@pa/protocol";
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

export type TaskStatus = "queued" | "running" | "blocked" | "completed" | "failed" | "cancelled";

export interface TaskRecord {
  taskId: string;
  workerKind: WorkerKind;
  goal: string;
  status: TaskStatus;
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
}

interface InternalTaskState {
  record: TaskRecord;
  controller: AbortController;
  resumeResolver?: (payload: unknown) => void;
  resumeRejecter?: (err: Error) => void;
  worktree?: HerdrWorktreeResult;
  completionPromise?: Promise<TaskRecord>;
}

export class TaskSupervisor {
  private readonly bus: SocketBusServer;
  private readonly ledger?: SupervisorLedger;
  private readonly herdr: HerdrAdapter;
  private readonly runners = new Map<WorkerKind, WorkerRunner>();
  private readonly tasks = new Map<string, InternalTaskState>();

  constructor(options: TaskSupervisorOptions) {
    this.bus = new SocketBusServer(options.socketPath);
    this.ledger = options.ledger;
    this.herdr = options.herdr ?? new HerdrAdapter();
  }

  get socketPath(): string {
    return this.bus.path;
  }

  async start(): Promise<void> {
    await this.bus.start();
  }

  async stop(): Promise<void> {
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

  async dispatch(rawSpec: WorkerTaskSpec): Promise<TaskRecord> {
    const spec = WorkerTaskSpecSchema.parse(rawSpec);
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
    state.record.blockReason = undefined;
    state.record.updatedAt = new Date().toISOString();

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
    this.emitStateEvent(spec.taskId, spec.workerKind, "starting", `Starting ${spec.goal}`);

    const ctx: WorkerContext = {
      taskId: spec.taskId,
      emitState: (phase, summary) => {
        if (state.record.status !== "blocked") {
          state.record.status = "running";
        }
        state.record.updatedAt = new Date().toISOString();
        this.emitStateEvent(spec.taskId, spec.workerKind, phase, summary);
      },
      emitBlock: (block) => {
        state.record.status = "blocked";
        state.record.blockReason = block.reason;
        state.record.updatedAt = new Date().toISOString();
        const event: BlockEvent = {
          type: "block",
          taskId: spec.taskId,
          workerKind: spec.workerKind,
          ...block,
          timestamp: new Date().toISOString(),
        };
        this.bus.emit(event);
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
      state.record.updatedAt = new Date().toISOString();

      const exitEvent: ExitEvent = {
        type: "exit",
        taskId: spec.taskId,
        workerKind: spec.workerKind,
        exitCode,
        receipt,
        durationMs: Math.max(0, Date.now() - startedAt),
        timestamp: new Date().toISOString(),
      };
      this.bus.emit(exitEvent);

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
      state.record.updatedAt = new Date().toISOString();

      const exitEvent: ExitEvent = {
        type: "exit",
        taskId: spec.taskId,
        workerKind: spec.workerKind,
        exitCode: 1,
        stderr: message,
        durationMs: Math.max(0, Date.now() - startedAt),
        timestamp: new Date().toISOString(),
      };
      this.bus.emit(exitEvent);

      return { ...state.record };
    }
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
  }
}
