import type { DreamPatchGenerator, DreamScheduler, MemoryStore } from "@pa/memory";
import type {
  CardImage,
  DreamRunRecord,
  HerdrAgentKind,
  HerdrOverflowReason,
  LayeredCard,
  ReceiptWorktreeSummary,
  TelemetrySummary,
  WaveStatus,
  WaveWakeMode,
  WorkerTaskSpec,
} from "@pa/protocol";
import type { AttentionRouter, CalmGuard, ThinRouter, WorkerCompletionUpdate } from "@pa/router";
import type { RecoverResult, TaskSupervisor, TernAdapter } from "@pa/supervisor";
import type { CommandCenterManager } from "./command-center.js";
import type { CronScheduler } from "./cron-scheduler.js";
import type { DaemonFeishuOptions, DaemonOptions, FeishuTargetContext } from "./daemon-config.js";
import type { FeishuAdapter } from "./feishu-adapter.js";
import type { TaskProgressTracker } from "./progress-tracker.js";
import type { ReminderService } from "./reminder-service.js";
import type { RouterSessionPool } from "./router-pool.js";
import type { TelegramAdapter } from "./telegram-adapter.js";

export type ReplyTarget = (card: LayeredCard) => Promise<void>;

export interface WaveDispatchedInfo {
  waveId: string;
  goal?: string;
  wakeMode: WaveWakeMode;
  taskIds: string[];
  specs: WorkerTaskSpec[];
  epoch?: number;
}

export interface WaveCompletionMeta {
  waveId: string;
  goal?: string;
  status?: WaveStatus;
}

export interface WorkerCompletionOptions {
  consumedTaskIds?: string[];
  waveMeta?: WaveCompletionMeta;
  expectedEpoch?: number;
}

export type HerdrRoleMeta = {
  herdrAgent?: HerdrAgentKind;
  herdrOverflowFrom?: HerdrAgentKind;
  herdrOverflowReason?: HerdrOverflowReason;
};

export type WorkerCompletionUpdateWithWave = WorkerCompletionUpdate & {
  waveIndex?: number;
  worktree?: ReceiptWorktreeSummary;
  telemetry?: TelemetrySummary;
  images?: CardImage[];
} & HerdrRoleMeta;

export type ThinRouterOptionsWithWave = ConstructorParameters<typeof ThinRouter>[0] & {
  onWaveDispatched?: (info: WaveDispatchedInfo) => void;
  onTaskDispatched?: (
    record: Parameters<
      NonNullable<ConstructorParameters<typeof ThinRouter>[0]["onTaskDispatched"]>
    >[0],
    spec: WorkerTaskSpec,
    epoch?: number | { epoch?: number },
  ) => void;
};

export type ThinRouterWithWaveCompletion = {
  handleWorkerCompletion: (
    updates: WorkerCompletionUpdate[],
    options?: WorkerCompletionOptions,
  ) => Promise<Awaited<ReturnType<ThinRouter["handleWorkerCompletion"]>> | null>;
};

export interface InboundContext {
  reply: ReplyTarget;
  feishuTarget?: FeishuTargetContext;
  boundTaskIds: Set<string>;
}

/** State and helpers for binding worker tasks and waves to the conversation that started them. */
export interface TaskBindings {
  taskReplyTargets: Map<string, ReplyTarget>;
  taskFeishuTargets: Map<string, FeishuTargetContext>;
  taskEpochs: Map<string, number>;
  taskSessionKeys: Map<string, string>;
  waveReplyTargets: Map<string, ReplyTarget>;
  waveFeishuTargets: Map<string, FeishuTargetContext>;
  waveEpochs: Map<string, number>;
  waveSessionKeys: Map<string, string>;
  waveUpdates: Map<string, Map<string, WorkerCompletionUpdateWithWave>>;
  waveTaskIdHistory: Map<string, Set<string>>;
  settledWaveIds: Set<string>;
  dispatchedSpecs: Map<string, WorkerTaskSpec>;
  activeNeedInputTaskIds: Map<string, number>;
  recordWaveTaskHistory: (waveId: string, taskId: string) => void;
}

/** A slash-command line plus how to answer it. */
export interface InboundCommand {
  vaultOwner?: boolean;
  line: string;
  sessionKey: string;
  reply: ReplyTarget;
  sendReply: ReplyTarget;
  feishuTarget: FeishuTargetContext | undefined;
}

/** Dependencies available before any Router exists; used to construct per-session Routers. */
export interface RouterFactoryContext extends TaskBindings {
  options: DaemonOptions;
  log: (message: string) => void;
  memory: MemoryStore;
  supervisor: TaskSupervisor;
  readonly dreamScheduler: DreamScheduler;
  reminderService: ReminderService;
  calmGuard: CalmGuard;
  dailyBudgetUsd: number | undefined;
  maxToolCallsPerTurn: number;
  progressTracker: TaskProgressTracker | null;
  readonly suppressingPooledDreamCards: boolean;
  activeInboundContextBySession: Map<string, InboundContext>;
  activeRouters: Set<ThinRouter>;
  broadcastToIm: (card: LayeredCard) => Promise<void>;
  withBatchHint: (card: LayeredCard, waveId?: string) => LayeredCard;
  getRouterEpoch: (routerInstance: unknown) => number | undefined;
}

/** Everything the daemon's command, cron, webhook and event handlers share. */
export interface DaemonContext extends RouterFactoryContext {
  dataDir: string;
  repoRoot: string | undefined;
  tern: TernAdapter;
  dreamGenerator: DreamPatchGenerator;
  recovered: RecoverResult;
  telegram: TelegramAdapter | null;
  feishu: FeishuAdapter | null;
  feishuOpts: DaemonFeishuOptions | null;
  lastPersistedFeishuReceiveId: string | undefined;
  readonly webhookAddress: { host: string; port: number } | null;
  attentionRouter: AttentionRouter;
  commandCenter: CommandCenterManager;
  cronScheduler: CronScheduler;
  router: ThinRouter;
  routerPool: RouterSessionPool;
  messageSessionAliases: Map<string, string>;
  missionListeners: Set<(event: string, data: unknown) => void>;
  emitMissionEvent: (event: string, data: unknown) => void;
  scheduleCommandCenterRefresh: () => void;
  recordMessageSessionAlias: (id: string | undefined, sessionKey: string) => void;
  notifyAllRoutersDreamCompleted: (
    record: DreamRunRecord,
  ) => ReturnType<ThinRouter["notifyDreamCompleted"]>;
  getRouterForTask: (taskId: string) => ThinRouter;
  runOnSessionQueue: <T>(
    sessionKey: string,
    ctx: InboundContext | null,
    fn: (sessionRouter: ThinRouter) => Promise<T>,
  ) => Promise<T>;
  broadcastCard: (card: LayeredCard) => Promise<void>;
  shouldSuppressExitCardOnIm: (
    card: LayeredCard,
    opts: { hadLiveCard: boolean; isFastHeadlessSuccess: boolean; callbackEnabled: boolean },
  ) => boolean;
  canRunWorkerCompletionCallback: () => boolean;
  deliverWorkerCompletionBatch: (
    sessionKey: string,
    sendFn: ReplyTarget,
    batch: WorkerCompletionUpdate[],
    completionOptions?: WorkerCompletionOptions,
  ) => Promise<void>;
  enqueueExitCompletion: (update: WorkerCompletionUpdate) => void;
  enrichHerdrEvent: <T extends { taskId: string; workerKind: string } & HerdrRoleMeta>(
    event: T,
    taskRecord?: HerdrRoleMeta,
  ) => T;
  markWaveSettled: (waveId: string) => void;
  storeWaveUpdate: (waveId: string, update: WorkerCompletionUpdateWithWave) => void;
}
