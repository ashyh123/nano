import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type {
  CompactionRecapInput,
  L0CoreResult,
  MemoryStore,
  RenderDreamedZoneBResult,
} from "@pa/memory";
import type {
  CardImage,
  CompletionReport,
  HerdrAgentKind,
  HerdrAgentSelection,
  LayeredCard,
  MemoryProvenance,
  PopupReminderDelivery,
  ReceiptWorktreeSummary,
  ReminderRecord,
  RouteOutcome,
  TelemetrySummary,
  WaveStatus,
  WaveWakeMode,
  WorkerArtifact,
  WorkerKind,
  WorkerTaskSpec,
} from "@pa/protocol";
import type { TaskRecord, TaskSupervisor } from "@pa/supervisor";
import { CalmGuard } from "./calm-guard.js";
import type { CascadeDecision, CascadeRouter } from "./cascade-router.js";
import type { CompletionReportConfig, DispatchConfirmationConfig } from "./completion-report.js";
import type { PtcSandboxOptions } from "./ptc-sandbox.js";

export interface RouterImageAttachment {
  mimeType: string;
  data: string;
  localPath?: string;
  name?: string;
}

export interface RouterTurnContext {
  userMessage: string;
  images?: RouterImageAttachment[];
  systemPrompt: string;
  systemPromptPrefix: string;
  l0?: L0CoreResult;
  zoneB?: RenderDreamedZoneBResult;
  tools: ToolDefinition[];
  /**
   * Optional full toolset registered once on initial `AgentSession` creation.
   * The session keeps this tool schema list frozen across user and worker callback
   * turns to preserve KV-cache stability; disallowed tools during worker callbacks
   * are enforced inside each tool's `execute()` handler.
   */
  registeredTools?: ToolDefinition[];
  memory: MemoryStore;
  supervisor?: TaskSupervisor;
}

export interface RouterModelResponse {
  text: string;
  provenance?: MemoryProvenance[];
  dispatchedTaskIds?: string[];
  /** Structured 口径/基线 fields filled by the reporting LLM. */
  completionReport?: CompletionReport;
  /** Model provider reported by the underlying AgentSession (e.g. "google", "deepseek"). */
  provider?: string;
  /** Per-turn telemetry collected from the underlying AgentSession. */
  telemetry?: TelemetrySummary;
}

export interface RouterModelBackend {
  runTurn(ctx: RouterTurnContext): Promise<RouterModelResponse>;
}

export interface CompactSessionInput {
  sessionId: string;
  channel?: string;
  transcriptJsonl: string;
  recap: CompactionRecapInput;
}

export interface RouterTurnResult {
  reply: string;
  cards: LayeredCard[];
  systemPromptPrefix: string;
  systemPrompt: string;
  l0Sha256: string;
  dispatchedTaskIds: string[];
  cascadeDecision?: CascadeDecision;
}

export interface CreateReminderInput {
  when: string;
  message: string;
  title?: string;
  name?: string;
  delivery?: PopupReminderDelivery;
  snoozeMinutes?: number;
  timeoutSeconds?: number;
  syncFeishu?: boolean;
  sound?: string;
}

export interface ReminderController {
  createReminder(input: CreateReminderInput): ReminderRecord;
  listReminders(options?: { includeDisabled?: boolean }): ReminderRecord[];
  cancelReminder(idOrName: string): ReminderRecord | null;
}

export interface ThinRouterOptions {
  memory: MemoryStore;
  supervisor?: TaskSupervisor;
  reminders?: ReminderController;
  backend?: RouterModelBackend;
  cwd?: string;
  sessionDir?: string;
  persistSession?: boolean;
  onCard?: (card: LayeredCard) => void;
  onActivity?: () => void;
  onTaskDispatched?: (record: TaskRecord, spec: WorkerTaskSpec, epoch?: number) => void;
  onWaveDispatched?: (info: {
    waveId: string;
    goal?: string;
    wakeMode: WaveWakeMode;
    taskIds: string[];
    specs: WorkerTaskSpec[];
    epoch?: number;
  }) => void;
  calmGuard?: CalmGuard;
  /** Optional daily USD spend cap passed to default CalmGuard (falls back to PA_DAILY_BUDGET_USD). */
  dailyBudgetUsd?: number;
  /** Optional adaptive 4-tier CascadeRouter synced with persisted execution mode. */
  cascadeRouter?: CascadeRouter;
  /** Optional per-turn tool call cap passed to default CalmGuard (falls back to PA_MAX_TOOL_CALLS_PER_TURN or 20). */
  maxToolCallsPerTurn?: number;
  maxOnlineWritesPerTurn?: number;
  sessionId?: string;
  channel?: string;
  /** Fixed dispatch-confirmation template config (default enabled). */
  dispatchConfirmation?: DispatchConfirmationConfig;
  /** Fixed completion-report template config (default enabled). */
  completionReport?: CompletionReportConfig;
  /** Enable QuickJS WASM PTC `run_code` sandbox tool (default `true`). */
  enablePtc?: boolean;
  /**
   * When false (default, cloud models), PTC `vault` namespace enforces
   * `maxPrivacyTier: "personal_cloud_ok"` and never returns `local_only_sensitive` content.
   */
  vaultAllowLocalOnly?: boolean;
  /** Optional limits/options passed to `runPtcCode`. */
  ptcOptions?: PtcSandboxOptions;
  /** Always surface a Dreaming diff & approval card on completion (default `false`). */
  alwaysSurfaceDreamCard?: boolean;
}

export interface DreamCompletionResult {
  pendingMemoryRefresh: boolean;
  shouldSurface: boolean;
  pendingL0ProposalCount: number;
  card?: LayeredCard;
}

export type SupervisorExitOutcome = RouteOutcome | "cancelled" | "interrupted";

export interface WorkerCompletionUpdate {
  taskId: string;
  workerKind: WorkerKind;
  goal?: string;
  outcome: SupervisorExitOutcome;
  durationMs?: number;
  summary: string;
  evidence?: string;
  stderr?: string;
  fileTrails?: Array<{ path: string; changeType: string }>;
  artifacts?: Array<string | WorkerArtifact>;
  images?: CardImage[];
  telemetry?: TelemetrySummary;
  nextActions?: string[];
  /** Optional wave index for deterministic ordering inside batch callbacks. */
  waveIndex?: number;
  /** Structured 口径/基线 fields carried from the worker receipt. */
  report?: CompletionReport;
  /** Optional git worktree state summary carried from the worker receipt. */
  worktree?: ReceiptWorktreeSummary;
}

export interface WaveCompletionMeta {
  waveId: string;
  goal?: string;
  status?: WaveStatus;
}

export interface HandleWorkerCompletionOptions {
  consumedTaskIds?: string[];
  waveMeta?: WaveCompletionMeta;
  expectedEpoch?: number;
}

export interface DispatchWorkerTaskParams {
  taskId?: string;
  workerKind: WorkerKind;
  herdrAgent?: HerdrAgentSelection;
  goal: string;
  instructions: string;
  cwd?: string;
  repoRoot?: string;
  branchBase?: string;
  timeoutMs?: number;
  sednaSessionId?: string;
  sednaSpace?: string;
  command?: string;
  args?: string[];
  idempotencyKey?: string;
}

export interface BatchDispatchRejectedTask {
  taskId: string;
  workerKind: WorkerKind;
  goal: string;
  error: "SELF_TERMINATION_BLOCKED" | "CIRCUIT_OPEN";
  reason?: string;
  message: string;
  failures?: number;
  retryAfterMs?: number;
}

export interface ThinRouterDispatchBatchInput {
  waveId?: string;
  goal?: string;
  wakeMode?: WaveWakeMode;
  tasks: DispatchWorkerTaskParams[];
}

export interface ThinRouterDispatchBatchResult {
  waveId?: string;
  wakeMode: WaveWakeMode;
  taskIds: string[];
  records: TaskRecord[];
  rejected: BatchDispatchRejectedTask[];
  confirmation: string;
}

export interface RecordSupervisorExitOptions {
  workerKind?: WorkerKind;
  herdrAgent?: HerdrAgentKind;
  latencyMs?: number;
  reason?: string;
  skipCircuitBreaker?: boolean;
}

export interface VerifyReceiptWithReworkOptions {
  maxAutoReworks?: number;
  originalSpec?: WorkerTaskSpec;
}

export interface WorkerReceiptReviewSummary {
  accepted: boolean;
  reason: string;
  status: "completed" | "failed";
  deliveredCount: number;
}

export interface VerifyReceiptWithReworkResult {
  cards: LayeredCard[];
  review?: WorkerReceiptReviewSummary;
  needsRework: boolean;
  reworkAttempt: number;
  reworkMessageSent: boolean;
  reworkTaskId?: string;
}
