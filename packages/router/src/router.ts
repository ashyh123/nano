import { randomUUID } from "node:crypto";
import type { ThinkingLevel } from "@mariozechner/pi-agent-core";
import { type Api, type ImageContent, type Model, Type } from "@mariozechner/pi-ai";
import {
  type AgentSession,
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  type ExtensionFactory,
  getAgentDir,
  ModelRegistry,
  type SessionEntry,
  SessionManager,
  type ToolDefinition,
} from "@mariozechner/pi-coding-agent";
import {
  type AssembleSystemPromptResult,
  assembleSystemPrompt,
  boundRuntimeSkeleton,
  type CompactionRecapInput,
  type L0CoreResult,
  type MemoryStore,
  MemoryWriteBoundError,
  type RecordCompactionResult,
  type RenderDreamedZoneBResult,
  type StateSlot,
  SYSTEM_PROMPT_TOTAL_MAX_BYTES,
  WriteBudgetTracker,
  ZONE_C_RUNTIME_MAX_BYTES,
} from "@pa/memory";
import {
  type BlockEvent,
  type CardAction,
  type CardImage,
  type CompletionReport,
  type DreamRunRecord,
  formatAgentRef,
  type HerdrAgentKind,
  type HerdrAgentSelection,
  type LayeredCard,
  LayeredCardSchema,
  type MemoryProvenance,
  MemoryProvenanceSchema,
  parseAgentRef,
  type ReceiptWorktreeSummary,
  type RouteOutcome,
  type RouteType,
  type SocketEvent,
  type SystemPromptBudgetReport,
  type TelemetrySummary,
  type WaveStatus,
  type WaveWakeMode,
  type WorkerArtifact,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerKind,
  type WorkerTaskSpec,
} from "@pa/protocol";
import {
  DEFAULT_HERDR_POOL_ORDER,
  detectDaemonSelfTermination,
  type TaskRecord,
  type TaskSupervisor,
} from "@pa/supervisor";
import { createSessionTelemetryCollector } from "@pa/workers";
import { CalmGuard } from "./calm-guard.js";

export const ENV_LLM_API_KEYS = [
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

export const DEFAULT_ROUTER_RUNTIME_SKELETON = `## Router Runtime Guide (Zone C)
Nano Thin Router. Fast Triage: answer Q&A/status directly.

### Worker Routing (dispatch_worker)
Priority: direct -> headless (shell/build) -> sedna (browser) -> cua (macOS GUI) -> herdr (auto: agy->codex->devin) / pi (worktree).
- headless: literal shell command only (e.g. git status).
- sedna: browser; handOff on login/2FA/CAPTCHA.
- cua: macOS GUI (WeChat, Calendar, Finder, Settings).
- herdr: default auto (agy->codex->devin; agy=gemini); pin only if asked.
- pi: coding/research isolated worktree (natural language).
- dreaming: nightly Zone B consolidation (dream_status).

### Tool Routing
- Memory L1: memory_recall; memory_set_slot (write-bound) & memory_log_narrative ONLY when user says "记住..."/"remember...". Routine extraction: offline Dreaming.
- Archive L3: obelisk_search, ledger_search, ledger_drilldown.
- Dreaming: dream_status (diff, L0 proposals).
- Workers: dispatch_worker, message_worker, inspect_worker (<=2KB), resume_blocked_task.
- Batch: dispatch_batch (parallel waves, default wakeMode=all).
- Worktrees: list_worker_worktrees, merge_worker_worktree, discard_worker_worktree.

### Routing Records & Staying Calm
- Routing records track route, worker, latency, reworks, outcomes.
- Stay calm: coalesce updates, avoid spam, respect circuit breaker.

### Style
- Plain reply; hide internal terms (L1, Zone B, tool names, raw IDs) unless asked.
- pa-daemon pushes finished/blocked tasks automatically.`;

function composeBoundedRuntimeSkeleton(
  l0: L0CoreResult,
  zoneB: RenderDreamedZoneBResult,
  extraRuntime?: string,
): string {
  const trimmedExtra = extraRuntime?.trim() ?? "";
  const cleanedExtra = trimmedExtra.includes(DEFAULT_ROUTER_RUNTIME_SKELETON)
    ? trimmedExtra.replace(DEFAULT_ROUTER_RUNTIME_SKELETON, "").trim()
    : trimmedExtra;
  const raw =
    cleanedExtra.length === 0
      ? DEFAULT_ROUTER_RUNTIME_SKELETON
      : `${DEFAULT_ROUTER_RUNTIME_SKELETON}\n\n${cleanedExtra}`;

  const prefixBytes = l0.bytes + (zoneB.text.length > 0 ? 2 + zoneB.bytes : 0);
  const maxZoneCBytes = Math.max(
    0,
    Math.min(ZONE_C_RUNTIME_MAX_BYTES, SYSTEM_PROMPT_TOTAL_MAX_BYTES - prefixBytes - 2),
  );
  return boundRuntimeSkeleton(raw, maxZoneCBytes).text;
}

export const DEEPSEEK_V41_FLASH_MODEL = {
  id: "deepseek-flash",
  name: "DeepSeek V4.1 Flash",
  api: "openai-completions" as const,
  baseUrl: "https://api.deepseek.com",
  reasoning: true,
  thinkingLevelMap: {
    minimal: null,
    low: null,
    medium: null,
    high: "high",
    xhigh: "max",
  } as const,
  input: ["text", "image"] as ("text" | "image")[],
  cost: {
    input: 0.15,
    output: 0.6,
    cacheRead: 0.003,
    cacheWrite: 0,
  },
  contextWindow: 1_000_000,
  maxTokens: 384_000,
  compat: {
    requiresReasoningContentOnAssistantMessages: true,
    thinkingFormat: "deepseek" as const,
  },
};

export function registerDeepSeekV41Flash(modelRegistry: ModelRegistry): void {
  modelRegistry.registerProvider("deepseek", {
    baseUrl: "https://api.deepseek.com",
    apiKey: "DEEPSEEK_API_KEY",
    api: "openai-completions",
    models: [
      DEEPSEEK_V41_FLASH_MODEL,
      {
        id: "deepseek-v4-flash",
        name: "DeepSeek V4 Flash",
        api: "openai-completions",
        baseUrl: "https://api.deepseek.com",
        reasoning: true,
        thinkingLevelMap: DEEPSEEK_V41_FLASH_MODEL.thinkingLevelMap,
        input: ["text"],
        cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        compat: DEEPSEEK_V41_FLASH_MODEL.compat,
      },
      {
        id: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        api: "openai-completions",
        baseUrl: "https://api.deepseek.com",
        reasoning: true,
        thinkingLevelMap: DEEPSEEK_V41_FLASH_MODEL.thinkingLevelMap,
        input: ["text"],
        cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        compat: DEEPSEEK_V41_FLASH_MODEL.compat,
      },
    ],
  });
}

const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export function resolveRouterModelConfig(
  modelRegistry: ModelRegistry,
  env: Record<string, string | undefined> = process.env,
): { model?: Model<Api>; thinkingLevel: ThinkingLevel } {
  const provider =
    env.PA_PROVIDER?.trim() || (env.DEEPSEEK_API_KEY?.trim() ? "deepseek" : undefined);
  const modelId = env.PA_MODEL?.trim() || (provider === "deepseek" ? "deepseek-flash" : undefined);

  const rawThinking = env.PA_THINKING_LEVEL?.trim();
  const thinkingLevel: ThinkingLevel =
    rawThinking && VALID_THINKING_LEVELS.has(rawThinking) ? (rawThinking as ThinkingLevel) : "off";

  let model: Model<Api> | undefined;
  if (provider && modelId) {
    model = modelRegistry.find(provider, modelId);
  }
  if (!model && modelId) {
    model = modelRegistry.getAll().find((m) => m.id === modelId);
  }
  return { model, thinkingLevel };
}

export function hasConfiguredLlmKey(
  env: Record<string, string | undefined> = process.env,
  authStorage?: AuthStorage,
): boolean {
  for (const key of ENV_LLM_API_KEYS) {
    const val = env[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
  }
  if (authStorage) {
    try {
      const providers = authStorage.list();
      if (providers.length > 0) {
        return true;
      }
    } catch {
      // Ignore auth storage inspection errors
    }
  }
  return false;
}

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
   * Optional full toolset registered on initial `AgentSession` creation so
   * per-turn tool restriction (e.g. `worker_callback`) can switch active tools
   * via `setActiveToolsByName` and restore the full set afterward.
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
}

export interface ThinRouterOptions {
  memory: MemoryStore;
  supervisor?: TaskSupervisor;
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
  maxOnlineWritesPerTurn?: number;
  sessionId?: string;
  channel?: string;
  /** Fixed dispatch-confirmation template config (default enabled). */
  dispatchConfirmation?: DispatchConfirmationConfig;
  /** Fixed completion-report template config (default enabled). */
  completionReport?: CompletionReportConfig;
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

export interface VerifyReceiptWithReworkResult {
  cards: LayeredCard[];
  needsRework: boolean;
  reworkAttempt: number;
  reworkMessageSent: boolean;
  reworkTaskId?: string;
}

const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

function getNonEmptyIdempotencyKey(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function serializeSessionEntries(entries: readonly SessionEntry[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n");
}

function extractEntryText(entry: SessionEntry): string {
  if (entry.type === "message" && "content" in entry.message) {
    const content = entry.message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join(" ");
    }
  }
  return "";
}

export function buildAutoCompactionRecap(
  branchEntries: readonly SessionEntry[],
  summaryText?: string,
  _ledgerSessionId?: string,
): CompactionRecapInput {
  const userTexts = branchEntries
    .filter((e) => e.type === "message" && e.message.role === "user")
    .map(extractEntryText)
    .filter((t) => t.trim().length > 0);

  const firstUser = userTexts[0]?.slice(0, 140) ?? "Ongoing Personal Agent session";
  const lastUser = userTexts[userTexts.length - 1]?.slice(0, 140) ?? firstUser;
  const cleanSummary = summaryText?.trim();

  return {
    goal: firstUser,
    decisions: cleanSummary
      ? [cleanSummary.slice(0, 240)]
      : [`Archived ${branchEntries.length} session entries`],
    state: cleanSummary ? cleanSummary.slice(0, 320) : `Active conversation (last: ${lastUser})`,
    artifacts: [],
    risks: [],
    next: ["Continue conversation with L2 recap & L3 drilldown available"],
  };
}

export interface PiRouterModelBackendOptions {
  cwd?: string;
  authStorage?: AuthStorage;
  sessionDir?: string;
  persistSession?: boolean;
  memory?: MemoryStore;
  onCompactionComplete?: (result: RecordCompactionResult) => void;
}

function formatAttachedImagesBlock(images: readonly RouterImageAttachment[]): string[] {
  return [
    "[Attached Images]",
    ...images.map((img) => {
      const label = img.localPath?.trim() || img.name?.trim();
      return label ? `- ${label} (${img.mimeType})` : `- ${img.mimeType}`;
    }),
  ];
}

function isVisionUnsupportedError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") {
    return false;
  }
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : typeof err === "object" &&
            err !== null &&
            "message" in err &&
            typeof err.message === "string"
          ? err.message
          : "";
  if (message.length === 0) {
    return false;
  }

  if (
    /\b(abort(?:ed)?|timed?\s*out|econnreset|econnrefused|enotfound|fetch failed|network error|unauthorized|invalid api key|authentication|forbidden|rate limit)\b/i.test(
      message,
    )
  ) {
    return false;
  }

  if (!/\b(image(?:_url|s)?|vision|multimodal|media)\b/i.test(message)) {
    return false;
  }

  if (
    /\b(not support(?:ed)?|unsupported|does not support|doesn't support|cannot process|cannot accept|only support(?:ed)?|not allowed|unknown variant|invalid content|invalid type|reject(?:ed)?|not a vision)\b/i.test(
      message,
    )
  ) {
    return true;
  }

  return (
    /\b400\b/.test(message) ||
    (typeof err === "object" && err !== null && "status" in err && err.status === 400)
  );
}

/**
 * Live backend backed by `@mariozechner/pi-coding-agent` `createAgentSession`.
 * Caches and reuses the active `AgentSession` across turns for persistent multi-turn continuity.
 */
export class PiRouterModelBackend implements RouterModelBackend {
  private readonly cwd: string;
  private readonly authStorage: AuthStorage;
  private readonly sessionDir?: string;
  private readonly persistSession: boolean;
  private readonly memory?: MemoryStore;
  private readonly onCompactionComplete?: (result: RecordCompactionResult) => void;
  private activeSession?: AgentSession;
  private pinnedL0?: L0CoreResult;
  private pinnedZoneB?: RenderDreamedZoneBResult;
  private forceNewSession = false;
  private pendingLedgerSessionId?: string;
  private pendingBranchEntries: readonly SessionEntry[] = [];
  private compactionHandledInHook = false;
  private lastCompactionResult: RecordCompactionResult | null = null;

  constructor(options: PiRouterModelBackendOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.authStorage = options.authStorage ?? AuthStorage.create();
    this.sessionDir = options.sessionDir;
    this.persistSession = options.persistSession ?? Boolean(options.sessionDir);
    this.memory = options.memory;
    this.onCompactionComplete = options.onCompactionComplete;
  }

  private createSessionManager(): SessionManager {
    if (this.persistSession && this.sessionDir) {
      if (this.forceNewSession) {
        this.forceNewSession = false;
        return SessionManager.create(this.cwd, this.sessionDir);
      }
      return SessionManager.continueRecent(this.cwd, this.sessionDir);
    }
    return SessionManager.inMemory(this.cwd);
  }

  getPinnedSnapshot(): { l0: L0CoreResult; zoneB: RenderDreamedZoneBResult } | null {
    if (!this.pinnedL0 || !this.pinnedZoneB) {
      return null;
    }
    return { l0: this.pinnedL0, zoneB: this.pinnedZoneB };
  }

  /**
   * Updates the pinned Zone B snapshot on an idle/session boundary.
   */
  setPinnedZoneB(zoneB: RenderDreamedZoneBResult): void {
    this.pinnedZoneB = zoneB;
  }

  /**
   * Assembles the model system prompt using the session-pinned Zone A + Zone B
   * snapshot and bounds the runtime skeleton to <= 4KB (total <= 16,384B).
   */
  buildPinnedSystemPrompt(rawRuntimePrompt: string): AssembleSystemPromptResult | null {
    if (!this.pinnedL0 || !this.pinnedZoneB) {
      return null;
    }
    const pinnedPrefix = [this.pinnedL0.text, this.pinnedZoneB.text]
      .filter((section) => section.length > 0)
      .join("\n\n");

    let dynamicRuntime = rawRuntimePrompt;
    if (dynamicRuntime.startsWith(pinnedPrefix)) {
      dynamicRuntime = dynamicRuntime.slice(pinnedPrefix.length).trimStart();
    } else if (dynamicRuntime.startsWith(this.pinnedL0.text)) {
      dynamicRuntime = dynamicRuntime.slice(this.pinnedL0.text.length).trimStart();
    }

    const runtimeSkeleton = composeBoundedRuntimeSkeleton(
      this.pinnedL0,
      this.pinnedZoneB,
      dynamicRuntime,
    );
    return assembleSystemPrompt({
      l0: this.pinnedL0,
      zoneB: this.pinnedZoneB,
      runtimeSkeleton,
    });
  }

  async ensureSession(ctx: RouterTurnContext): Promise<AgentSession> {
    if (this.activeSession) {
      return this.activeSession;
    }

    const modelRegistry = ModelRegistry.create(this.authStorage);
    registerDeepSeekV41Flash(modelRegistry);
    const { model, thinkingLevel } = resolveRouterModelConfig(modelRegistry);

    const memoryStore = this.memory ?? ctx.memory;
    // Capture Zone A + Zone B ONCE per session for KV-cache stability
    this.pinnedL0 = ctx.l0 ?? memoryStore.l0;
    this.pinnedZoneB = ctx.zoneB ?? memoryStore.renderZoneB();

    const routerExtension: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", (event) => {
        const assembled = this.buildPinnedSystemPrompt(event.systemPrompt);
        return assembled ? { systemPrompt: assembled.text } : undefined;
      });

      pi.on("session_before_compact", (event) => {
        this.pendingBranchEntries = event.branchEntries;
        this.pendingLedgerSessionId =
          this.pendingLedgerSessionId ?? `sess-${randomUUID().slice(0, 12)}`;
        this.compactionHandledInHook = false;
        this.lastCompactionResult = null;
        return { cancel: false };
      });

      pi.on("session_compact", (event) => {
        if (memoryStore) {
          const sessionId = this.pendingLedgerSessionId ?? `sess-${randomUUID().slice(0, 12)}`;
          const entries = this.pendingBranchEntries;
          const result = memoryStore.l2.recordCompaction({
            sessionId,
            channel: "router",
            transcriptJsonl: serializeSessionEntries(entries),
            recap: buildAutoCompactionRecap(entries, event.compactionEntry.summary, sessionId),
          });
          this.lastCompactionResult = result;
          this.compactionHandledInHook = true;
          this.pendingLedgerSessionId = undefined;
          this.pendingBranchEntries = [];
          this.onCompactionComplete?.(result);
        }
      });
    };

    const resourceLoader = new DefaultResourceLoader({
      cwd: this.cwd,
      agentDir: getAgentDir(),
      extensionFactories: [routerExtension],
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
      cwd: this.cwd,
      authStorage: this.authStorage,
      modelRegistry,
      ...(model ? { model } : {}),
      thinkingLevel,
      noTools: "builtin",
      customTools: ctx.registeredTools ?? ctx.tools,
      resourceLoader,
      sessionManager: this.createSessionManager(),
    });

    this.activeSession = session;
    return session;
  }

  async runTurn(ctx: RouterTurnContext): Promise<RouterModelResponse> {
    const session = await this.ensureSession(ctx);
    const previousActiveTools = session.getActiveToolNames();
    const desiredToolNames = ctx.tools.map((t) => t.name);
    const needsToolSwitch =
      desiredToolNames.length !== previousActiveTools.length ||
      desiredToolNames.some((name, idx) => name !== previousActiveTools[idx]);

    if (needsToolSwitch) {
      session.setActiveToolsByName(desiredToolNames);
    }
    const startedAt = Date.now();
    const collector = createSessionTelemetryCollector(session);
    try {
      const piImages: ImageContent[] | undefined =
        ctx.images && ctx.images.length > 0
          ? ctx.images.map((img) => ({
              type: "image",
              data: img.data,
              mimeType: img.mimeType,
            }))
          : undefined;

      if (piImages) {
        try {
          await session.prompt(ctx.userMessage, { images: piImages });
        } catch (err) {
          if (!isVisionUnsupportedError(err)) {
            throw err;
          }
          await session.prompt(ctx.userMessage);
        }
      } else {
        await session.prompt(ctx.userMessage);
      }
      const text = session.getLastAssistantText() ?? "";
      const completionReport = extractCompletionReportFromText(text);
      const telemetry = collector.finish(startedAt);
      return {
        text,
        ...(completionReport ? { completionReport } : {}),
        telemetry,
      };
    } finally {
      collector.dispose();
      if (needsToolSwitch) {
        session.setActiveToolsByName(previousActiveTools);
      }
    }
  }

  async resetSession(): Promise<void> {
    if (this.activeSession) {
      this.activeSession.dispose();
      this.activeSession = undefined;
    }
    this.pinnedL0 = undefined;
    this.pinnedZoneB = undefined;
    this.forceNewSession = true;
  }

  async triggerCompaction(customInstructions?: string): Promise<RecordCompactionResult | null> {
    if (!this.activeSession) {
      return null;
    }
    const entries = this.activeSession.sessionManager.getBranch();
    const sessionId = `sess-${randomUUID().slice(0, 12)}`;
    this.pendingBranchEntries = entries;
    this.pendingLedgerSessionId = sessionId;
    this.compactionHandledInHook = false;
    this.lastCompactionResult = null;
    try {
      const compactionResult = await this.activeSession.compact(customInstructions);
      if (this.compactionHandledInHook && this.lastCompactionResult) {
        return this.lastCompactionResult;
      }
      if (this.memory) {
        const record = this.memory.l2.recordCompaction({
          sessionId,
          channel: "router",
          transcriptJsonl: serializeSessionEntries(entries),
          recap: buildAutoCompactionRecap(entries, compactionResult.summary, sessionId),
        });
        this.onCompactionComplete?.(record);
        return record;
      }
      return null;
    } finally {
      this.pendingBranchEntries = [];
      this.pendingLedgerSessionId = undefined;
      this.compactionHandledInHook = false;
      this.lastCompactionResult = null;
    }
  }

  async dispose(): Promise<void> {
    if (this.activeSession) {
      this.activeSession.dispose();
      this.activeSession = undefined;
    }
    this.pinnedL0 = undefined;
    this.pinnedZoneB = undefined;
  }
}

function makeToolTextResult<TDetails = unknown>(
  data: unknown,
  details?: TDetails,
): { content: Array<{ type: "text"; text: string }>; details: TDetails } {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
    details: (details ?? data) as TDetails,
  };
}

function makeCompactToolJsonResult<TDetails = unknown>(
  data: TDetails,
): { content: Array<{ type: "text"; text: string }>; details: TDetails } {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: data,
  };
}

function buildWorktreePendingMergeActions(taskId: string): CardAction[] {
  return [
    { id: "merge", label: "合并到主分支", command: `/merge ${taskId}` },
    { id: "discard", label: "丢弃改动", command: `/discard ${taskId}` },
  ];
}

const NEED_INPUT_STOPWORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "what",
  "which",
  "where",
  "when",
  "who",
  "how",
  "why",
  "should",
  "would",
  "could",
  "will",
  "shall",
  "can",
  "may",
  "might",
  "use",
  "used",
  "using",
  "set",
  "get",
  "your",
  "our",
  "their",
  "have",
  "has",
  "had",
  "not",
  "are",
  "was",
  "were",
  "been",
  "being",
  "into",
  "about",
  "over",
  "under",
  "does",
  "did",
  "done",
  "please",
  "choose",
  "select",
  "pick",
  "option",
  "options",
  "answer",
  "input",
  "need",
  "needs",
  "want",
  "wants",
  "true",
  "false",
  "yes",
  "here",
  "there",
  "then",
  "than",
  "also",
  "just",
  "only",
  "user",
  "pref",
  "prefs",
  "config",
  "setting",
  "settings",
  "app",
  "active",
  "current",
  "default",
  "value",
  "values",
  "task",
  "worker",
]);

function normalizeTextTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function normalizePhrase(text: string): string {
  return normalizeTextTokens(text).join(" ");
}

function tokenizeMeaningful(text: string): string[] {
  return normalizeTextTokens(text).filter(
    (token) => token.length >= 3 && !NEED_INPUT_STOPWORDS.has(token),
  );
}

function matchSlotForNeedInput(
  reason: string,
  choices: string[] | undefined,
  slots: StateSlot[],
): { slot: StateSlot; answer: string } | null {
  if (slots.length === 0) {
    return null;
  }

  const normalizedReason = ` ${normalizePhrase(reason)} `;
  const meaningfulReasonTokens = new Set(tokenizeMeaningful(reason));
  const choiceMap = new Map<string, string>();
  if (choices) {
    for (const choice of choices) {
      const trimmed = choice.trim();
      if (trimmed.length > 0) {
        choiceMap.set(trimmed.toLowerCase(), trimmed);
      }
    }
  }
  const hasChoices = choiceMap.size > 0;

  const candidates: Array<{ slot: StateSlot; answer: string; score: number }> = [];
  for (const slot of slots) {
    const slotValueTrimmed = slot.value.trim();
    if (slotValueTrimmed.length === 0) {
      continue;
    }

    const keyTokens = normalizeTextTokens(slot.key);
    const normalizedKey = keyTokens.join(" ");
    const meaningfulKeySegments = keyTokens.filter(
      (seg) => seg.length >= 3 && !NEED_INPUT_STOPWORDS.has(seg),
    );
    const leafSegment = meaningfulKeySegments[meaningfulKeySegments.length - 1];

    const matchedChoice = choiceMap.get(slotValueTrimmed.toLowerCase());
    if (hasChoices && !matchedChoice) {
      continue;
    }

    let score = 0;
    if (normalizedKey.length >= 3 && normalizedReason.includes(` ${normalizedKey} `)) {
      score += 100;
    }
    if (matchedChoice) {
      score += 80;
    }
    for (const seg of meaningfulKeySegments) {
      if (meaningfulReasonTokens.has(seg)) {
        score += seg === leafSegment ? 30 : 20;
      }
    }

    if (score > 0) {
      candidates.push({
        slot,
        answer: matchedChoice ?? slotValueTrimmed,
        score,
      });
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => b.score - a.score);
  const [top, second] = candidates;
  if (!top) {
    return null;
  }
  if (
    second &&
    second.score === top.score &&
    second.answer.toLowerCase() !== top.answer.toLowerCase()
  ) {
    return null;
  }
  return { slot: top.slot, answer: top.answer };
}

function formatBlockChoices(choices?: string[]): string {
  if (!choices || choices.length === 0) {
    return "";
  }
  return `\nOptions:\n${choices.map((choice, idx) => `${idx + 1}. ${choice}`).join("\n")}`;
}

function formatNeedInputBody(event: BlockEvent): string {
  const choicesText = formatBlockChoices(event.choices);
  const replyHint = `/resume ${event.taskId} <answer> or /msg ${event.taskId} <answer>`;
  return `${event.reason}${choicesText}\nReply: ${replyHint}`;
}

const TASK_BODY_MAX_CHARS = 240;

/**
 * Minimum interval between two `inspect_worker` calls for the same taskId before
 * a fresh snapshot is fetched again. Shorter intervals short-circuit to prevent
 * outputTail spam while a worker is still running.
 */
const INSPECT_COOLDOWN_MS = 30_000;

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
  // sedna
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
  /^Herdr (?:gemini|codex|devin|pi|agy) completed in pane \S+\s*$/i,
  /^HerdrAdapter\.isAvailable\(\) returned false\b.*$/i,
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

function firstMeaningful(...parts: Array<string | undefined>): string {
  for (const part of parts) {
    const cleaned = stripInternalPrefix(part ?? "");
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return "";
}

function truncateTaskBody(text: string, maxChars = TASK_BODY_MAX_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 1)}…`;
}

/**
 * Formats an elapsed duration for the user: `X 秒` (max 2 decimals), `X 分 Y 秒`
 * past the one-minute mark, and `X 分钟` for whole minutes.
 */
function formatDuration(durationMs: number): string {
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
const DEFAULT_COMPLETION_REPORT_TITLE = "✅ 后台任务 #{taskId} 核验汇报";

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
  "ledger_search",
  "ledger_drilldown",
  "inspect_worker",
  "dream_status",
  "list_worker_worktrees",
]);

export const WORKER_CALLBACK_PROMPT_MAX_BYTES = 16_384;
const WORKER_CALLBACK_EVIDENCE_MAX_CHARS = 1600;
const WORKER_CALLBACK_STDERR_MAX_CHARS = 600;
const WORKER_CALLBACK_MAX_FILE_TRAILS = 10;
const WORKER_CALLBACK_MAX_ARTIFACTS = 5;
const LIST_WORKTREES_MAX_ITEMS = 20;
const MAX_COMPLETION_CARD_IMAGES = 4;
const HTTP_URL_PATTERN = /^https?:\/\//i;
const LOCAL_IMAGE_EXT_PATTERN = /\.(?:png|jpe?g|webp)$/i;

function isLocalImagePath(location: string): boolean {
  const trimmed = location.trim();
  return (
    trimmed.length > 0 && !HTTP_URL_PATTERN.test(trimmed) && LOCAL_IMAGE_EXT_PATTERN.test(trimmed)
  );
}

function formatArtifactLabel(artifact: string | WorkerArtifact): string {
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

const DISPATCH_WORKER_PARAMS_SCHEMA = Type.Object({
  taskId: Type.Optional(Type.String()),
  workerKind: Type.Union([
    Type.Literal("pi"),
    Type.Literal("sedna"),
    Type.Literal("cua"),
    Type.Literal("headless"),
    Type.Literal("herdr"),
    Type.Literal("dreaming"),
  ]),
  herdrAgent: Type.Optional(
    Type.Union(
      [
        Type.Literal("auto"),
        Type.Literal("gemini"),
        Type.Literal("codex"),
        Type.Literal("devin"),
        Type.Literal("pi"),
        Type.Literal("agy"),
      ],
      {
        description:
          "Optional herdr agent selection. Omit or pass 'auto' (default) to use the Supervisor cross-subscription overflow pool (agy -> codex -> devin). Only pass a specific agent when the user explicitly specifies that subscription.",
      },
    ),
  ),
  goal: Type.String({ description: "High-level task goal" }),
  instructions: Type.String({ description: "Detailed worker instructions" }),
  cwd: Type.Optional(Type.String()),
  repoRoot: Type.Optional(Type.String()),
  branchBase: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(
    Type.Integer({ minimum: 1, description: "Optional task timeout in milliseconds" }),
  ),
  sednaSessionId: Type.Optional(Type.String()),
  sednaSpace: Type.Optional(Type.String()),
  command: Type.Optional(
    Type.String({ description: "Executable for headless direct execFile without shell" }),
  ),
  args: Type.Optional(Type.Array(Type.String(), { description: "Arguments paired with command" })),
  idempotencyKey: Type.Optional(Type.String()),
});

function circuitKeyForWorker(workerKind: WorkerKind, herdrAgent?: HerdrAgentKind): string {
  return workerKind === "herdr" && herdrAgent ? `herdr:${herdrAgent}` : workerKind;
}

function buildWorkerTaskSpecFromParams(
  taskId: string,
  params: DispatchWorkerTaskParams,
): WorkerTaskSpec {
  const metadata: Record<string, unknown> = {};
  if (params.command !== undefined) {
    metadata.command = params.command;
  }
  if (params.args !== undefined) {
    metadata.args = params.args;
  }
  if (params.idempotencyKey !== undefined) {
    metadata.idempotencyKey = params.idempotencyKey;
  }
  return {
    taskId,
    workerKind: params.workerKind,
    herdrAgent: params.herdrAgent,
    goal: params.goal,
    instructions: params.instructions,
    cwd: params.cwd,
    repoRoot: params.repoRoot,
    branchBase: params.branchBase,
    timeoutMs: params.timeoutMs,
    sednaSessionId: params.sednaSessionId,
    sednaSpace: params.sednaSpace,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function truncateUtf8Safe(text: string, maxBytes: number, ellipsis = "…"): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (utf8Bytes(text) <= maxBytes) {
    return text;
  }
  const ellipsisBytes = utf8Bytes(ellipsis);
  if (maxBytes <= ellipsisBytes) {
    let out = "";
    let used = 0;
    for (const ch of text) {
      const b = utf8Bytes(ch);
      if (used + b > maxBytes) {
        break;
      }
      out += ch;
      used += b;
    }
    return out;
  }
  const targetBytes = maxBytes - ellipsisBytes;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const b = utf8Bytes(ch);
    if (used + b > targetBytes) {
      break;
    }
    out += ch;
    used += b;
  }
  return `${out}${ellipsis}`;
}

function capCallbackText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars)}…`;
}

/**
 * Content fingerprint for `inspect_worker` change detection: the number of recent
 * events plus the output tail. When unchanged, repeated output tails are omitted.
 */
function inspectFingerprint(snapshot: {
  recentEvents: readonly unknown[];
  outputTail?: string;
}): string {
  return `${snapshot.recentEvents.length}:${snapshot.outputTail ?? ""}`;
}

interface CallbackBlockRenderState {
  summaryText: string;
  evidenceText?: string;
  stderrText?: string;
  fileTrailCount: number;
  artifactCount: number;
  includeGoal: boolean;
  includeBasis: boolean;
  includeWorktree: boolean;
  includeNextActions: boolean;
  compactHeader: boolean;
  droppedNotice: boolean;
}

function formatCallbackSkeletonLine(u: WorkerCompletionUpdate, idx: number): string {
  const indexLabel = u.waveIndex !== undefined ? ` #${u.waveIndex}` : "";
  return `### Task ${idx + 1}${indexLabel} [${u.workerKind}] ${u.outcome} (taskId: ${u.taskId})`;
}

function renderCallbackTaskBlock(
  u: WorkerCompletionUpdate,
  idx: number,
  state: CallbackBlockRenderState,
): string {
  const lines: string[] = [
    state.compactHeader ? formatCallbackSkeletonLine(u, idx) : `### Task ${idx + 1}`,
  ];
  if (state.includeGoal && u.goal?.trim()) {
    lines.push(`- Goal: ${u.goal.trim()}`);
  }
  if (!state.compactHeader) {
    lines.push(`- Worker: ${u.workerKind}`);
    lines.push(`- Outcome: ${u.outcome}`);
  }
  if (u.durationMs !== undefined && Number.isFinite(u.durationMs) && u.durationMs >= 0) {
    lines.push(`- Duration: ${formatDuration(u.durationMs)}`);
  }
  lines.push(`- Summary: ${state.summaryText}`);
  if (state.includeBasis && u.report) {
    const basisLine = formatReportBasisLine(u.report);
    if (basisLine.length > 0) {
      lines.push(`- ${basisLine}`);
    }
  }
  if (state.evidenceText) {
    lines.push(`- Evidence:\n${state.evidenceText}`);
  }
  if (state.stderrText) {
    lines.push(`- Stderr:\n${state.stderrText}`);
  }
  if (u.fileTrails && u.fileTrails.length > 0 && state.fileTrailCount > 0) {
    const trails = u.fileTrails
      .slice(0, state.fileTrailCount)
      .map((t) => `${t.path} (${t.changeType})`);
    const extraCount = u.fileTrails.length - trails.length;
    lines.push(`- Files: ${trails.join(", ")}${extraCount > 0 ? ` (+${extraCount} more)` : ""}`);
  }
  if (u.artifacts && u.artifacts.length > 0 && state.artifactCount > 0) {
    const arts = u.artifacts.slice(0, state.artifactCount).map(formatArtifactLabel);
    const extraCount = u.artifacts.length - arts.length;
    lines.push(`- Artifacts: ${arts.join(", ")}${extraCount > 0 ? ` (+${extraCount} more)` : ""}`);
  }
  if (state.includeWorktree && u.worktree?.state === "pending_merge") {
    const branchInfo = u.worktree.branch ? ` (branch: ${u.worktree.branch})` : "";
    lines.push(
      `- Worktree: pending_merge${branchInfo}; worktree 已保留，可提示用户使用 /merge ${u.taskId} 合并到主分支或 /discard ${u.taskId} 丢弃改动。`,
    );
  } else if (state.includeWorktree && u.worktree?.state === "conflict") {
    const branchInfo = u.worktree.branch ? ` (branch: ${u.worktree.branch})` : "";
    lines.push(
      `- Worktree: conflict${branchInfo}; 存在合并冲突且已保留现场，请提醒用户手动解决或使用 /discard ${u.taskId} 丢弃改动。`,
    );
  }
  if (state.includeNextActions && u.nextActions && u.nextActions.length > 0) {
    lines.push(`- NextActions: ${u.nextActions.join("; ")}`);
  }
  if (state.droppedNotice) {
    lines.push(`- (已裁剪部分详情，可用 inspect_worker("${formatAgentRef(u.taskId)}") 下钻查看)`);
  }
  return lines.join("\n");
}

function createInitialCallbackBlockState(
  u: WorkerCompletionUpdate,
  compactHeader: boolean,
): CallbackBlockRenderState {
  return {
    summaryText: u.summary.trim() || u.outcome,
    evidenceText: u.evidence?.trim()
      ? capCallbackText(u.evidence, WORKER_CALLBACK_EVIDENCE_MAX_CHARS)
      : undefined,
    stderrText:
      u.outcome === "failed" && u.stderr?.trim()
        ? capCallbackText(u.stderr, WORKER_CALLBACK_STDERR_MAX_CHARS)
        : undefined,
    fileTrailCount: u.fileTrails
      ? Math.min(u.fileTrails.length, WORKER_CALLBACK_MAX_FILE_TRAILS)
      : 0,
    artifactCount: u.artifacts ? Math.min(u.artifacts.length, WORKER_CALLBACK_MAX_ARTIFACTS) : 0,
    includeGoal: Boolean(u.goal?.trim()),
    includeBasis: Boolean(u.report),
    includeWorktree: Boolean(
      u.worktree?.state === "pending_merge" || u.worktree?.state === "conflict",
    ),
    includeNextActions: Boolean(u.nextActions && u.nextActions.length > 0),
    compactHeader,
    droppedNotice: false,
  };
}

function shrinkFieldToFit(
  u: WorkerCompletionUpdate,
  idx: number,
  state: CallbackBlockRenderState,
  field: "evidenceText" | "stderrText" | "summaryText",
  budget: number,
): boolean {
  const original = state[field];
  if (!original) {
    return false;
  }
  const withoutField = { ...state, [field]: field === "summaryText" ? "" : undefined };
  const baseBytes = utf8Bytes(renderCallbackTaskBlock(u, idx, withoutField));
  const available = budget - baseBytes;
  if (available <= 0) {
    return false;
  }
  const candidate = truncateUtf8Safe(original, available);
  if (candidate.length === 0) {
    return false;
  }
  const nextState = { ...state, [field]: candidate };
  const nextRendered = renderCallbackTaskBlock(u, idx, nextState);
  if (utf8Bytes(nextRendered) <= budget) {
    state[field] = candidate;
    return true;
  }
  return false;
}

function trimCallbackBlockToBudget(u: WorkerCompletionUpdate, idx: number, budget: number): string {
  const state = createInitialCallbackBlockState(u, true);
  let rendered = renderCallbackTaskBlock(u, idx, state);
  if (utf8Bytes(rendered) <= budget) {
    return rendered;
  }

  const fits = () => {
    rendered = renderCallbackTaskBlock(u, idx, state);
    return utf8Bytes(rendered) <= budget;
  };

  // Strict degradation order: evidence -> stderr -> fileTrails -> artifacts -> summary
  if (state.evidenceText) {
    state.droppedNotice = true;
    if (shrinkFieldToFit(u, idx, state, "evidenceText", budget) && fits()) {
      return rendered;
    }
    state.evidenceText = undefined;
    if (fits()) {
      return rendered;
    }
  }

  if (state.stderrText) {
    state.droppedNotice = true;
    if (shrinkFieldToFit(u, idx, state, "stderrText", budget) && fits()) {
      return rendered;
    }
    state.stderrText = undefined;
    if (fits()) {
      return rendered;
    }
  }

  while (state.fileTrailCount > 0) {
    state.droppedNotice = true;
    state.fileTrailCount -= 1;
    if (fits()) {
      return rendered;
    }
  }

  while (state.artifactCount > 0) {
    state.droppedNotice = true;
    state.artifactCount -= 1;
    if (fits()) {
      return rendered;
    }
  }

  state.droppedNotice = true;
  if (shrinkFieldToFit(u, idx, state, "summaryText", budget) && fits()) {
    return rendered;
  }

  // Drop lower-priority metadata lines before losing the summary or skeleton
  for (const key of [
    "includeNextActions",
    "includeBasis",
    "includeGoal",
    "includeWorktree",
    "droppedNotice",
  ] as const) {
    if (state[key]) {
      state[key] = false;
      if (fits()) {
        return rendered;
      }
    }
  }

  if (shrinkFieldToFit(u, idx, state, "summaryText", budget) && fits()) {
    return rendered;
  }

  const skeleton = formatCallbackSkeletonLine(u, idx);
  return truncateUtf8Safe(skeleton, budget);
}

export function formatWorkerCompletionPrompt(
  updates: readonly WorkerCompletionUpdate[],
  waveMeta?: WaveCompletionMeta,
): string {
  const shouldSortByWaveIndex =
    waveMeta !== undefined || updates.some((u) => u.waveIndex !== undefined);
  const orderedUpdates = shouldSortByWaveIndex
    ? updates
        .map((u, originalIdx) => ({ u, originalIdx }))
        .sort((a, b) => {
          const ai = a.u.waveIndex ?? Number.POSITIVE_INFINITY;
          const bi = b.u.waveIndex ?? Number.POSITIVE_INFINITY;
          if (ai !== bi) {
            return ai - bi;
          }
          return a.originalIdx - b.originalIdx;
        })
        .map((entry) => entry.u)
    : [...updates];

  let header: string;
  if (waveMeta) {
    const completedCount = orderedUpdates.filter((u) => u.outcome === "completed").length;
    const failedCount = orderedUpdates.length - completedCount;
    const goalTrimmed = waveMeta.goal?.trim();
    const goalPart = goalTrimmed ? ` | goal: ${goalTrimmed}` : "";
    const statusPart = waveMeta.status ? ` | status: ${waveMeta.status}` : "";
    header = `[后台任务波次完成通知 (${orderedUpdates.length} 项) | waveId: ${waveMeta.waveId}${goalPart}${statusPart} | 成功 ${completedCount} / 失败 ${failedCount} / Worker Completion Callback]`;
  } else {
    header =
      orderedUpdates.length === 1
        ? "[后台任务完成通知 / Worker Completion Callback]"
        : `[后台任务批量完成通知 (${orderedUpdates.length} 项) / Worker Completion Callback]`;
  }

  const instructions = [
    "请直接向用户汇报以下后台任务结果，使用简洁、口语化的中文（如果用户上下文是英文则匹配其语言）。",
    "要求：",
    "- 直接说清结果、关键发现或改动；不要输出原始 JSON、内部术语（worker、receipt 等）或工具名，除非排查问题需要否则不要堆砌原始 taskId。",
    "- 如果任务失败、超时、被取消或被中断，请清楚说明原因，并询问用户是否需要重试或调整方案。",
    "- 如果有多项任务完成，请合并为一条条理清晰的回复覆盖全部任务。",
    '- 只需输出一条简短的结论（数据要点/结论）；若任务产出了数值/指标类结果，请在结论后追加一个 JSON 块声明口径与基线：{"metricName":"口径名称","baseline":"对比基线","change":"变化"}；无数值数据则不要输出 JSON。',
    "- 如需补充上下文，仅可使用只读工具查询记忆或任务状态，不要再次派发任务或向 worker 发消息。",
  ].join("\n");

  const fullBlocks = orderedUpdates.map((u, idx) =>
    renderCallbackTaskBlock(u, idx, createInitialCallbackBlockState(u, false)),
  );
  const fullPrompt = [header, "", instructions, "", ...fullBlocks].join("\n");
  if (utf8Bytes(fullPrompt) <= WORKER_CALLBACK_PROMPT_MAX_BYTES) {
    return fullPrompt;
  }

  if (orderedUpdates.length === 0) {
    return truncateUtf8Safe(fullPrompt, WORKER_CALLBACK_PROMPT_MAX_BYTES);
  }

  const primaryRef = orderedUpdates[0]?.taskId
    ? formatAgentRef(orderedUpdates[0].taskId)
    : "agent://<taskId>";
  const truncationNotice =
    orderedUpdates.length === 1
      ? `[提示：回调总内容超过 16KB 预算，部分详情已按优先级裁剪；如需查看完整内容请调用 inspect_worker("${primaryRef}") 下钻。]`
      : `[提示：回调总内容超过 16KB 预算，部分详情已按优先级裁剪；如需查看完整内容请调用 inspect_worker("${primaryRef}") 等按 taskId 下钻。]`;
  const skeletons = orderedUpdates.map((u, idx) => formatCallbackSkeletonLine(u, idx));
  const skeletonBytes = skeletons.map((s) => utf8Bytes(s));
  const totalSkeletonBytes = skeletonBytes.reduce((sum, n) => sum + n, 0);

  let preamble = [header, "", instructions, ""].join("\n");
  // Reserve separator bytes for joining [preamble, ...blocks, truncationNotice] with "\n"
  const joinOverhead = orderedUpdates.length + 1;
  const minNoticeAndSkeletonBytes = utf8Bytes(truncationNotice) + totalSkeletonBytes + joinOverhead;
  const maxPreambleBytes = Math.max(
    0,
    WORKER_CALLBACK_PROMPT_MAX_BYTES - minNoticeAndSkeletonBytes,
  );
  if (utf8Bytes(preamble) > maxPreambleBytes) {
    preamble = truncateUtf8Safe(preamble, maxPreambleBytes);
  }

  const fixedBytes = utf8Bytes(preamble) + minNoticeAndSkeletonBytes;
  const remainingBytes = Math.max(0, WORKER_CALLBACK_PROMPT_MAX_BYTES - fixedBytes);

  const compactFullBlocks = orderedUpdates.map((u, idx) =>
    renderCallbackTaskBlock(u, idx, createInitialCallbackBlockState(u, true)),
  );
  const fullNeeds = compactFullBlocks.map((b, i) =>
    Math.max(0, utf8Bytes(b) - (skeletonBytes[i] ?? 0)),
  );
  const weights = orderedUpdates.map((u) => (u.outcome !== "completed" ? 1.5 : 1));
  const extraBudgets = new Array<number>(orderedUpdates.length).fill(0);
  const active = new Set<number>(orderedUpdates.map((_, i) => i));
  let pool = remainingBytes;

  while (active.size > 0 && pool > 0) {
    let totalWeight = 0;
    for (const i of active) {
      totalWeight += weights[i] ?? 1;
    }
    let settledAny = false;
    for (const i of [...active]) {
      const w = weights[i] ?? 1;
      const share = Math.floor((pool * w) / totalWeight);
      const need = fullNeeds[i] ?? 0;
      if (need <= share) {
        extraBudgets[i] = need;
        pool -= need;
        active.delete(i);
        settledAny = true;
      }
    }
    if (!settledAny) {
      let allocated = 0;
      const activeList = [...active];
      for (let k = 0; k < activeList.length; k += 1) {
        const i = activeList[k] as number;
        const w = weights[i] ?? 1;
        const share =
          k === activeList.length - 1 ? pool - allocated : Math.floor((pool * w) / totalWeight);
        extraBudgets[i] = Math.max(0, share);
        allocated += extraBudgets[i] ?? 0;
      }
      break;
    }
  }

  const trimmedBlocks = orderedUpdates.map((u, idx) =>
    trimCallbackBlockToBudget(u, idx, (skeletonBytes[idx] ?? 0) + (extraBudgets[idx] ?? 0)),
  );

  const assembled = [preamble, ...trimmedBlocks, truncationNotice].join("\n");
  if (utf8Bytes(assembled) <= WORKER_CALLBACK_PROMPT_MAX_BYTES) {
    return assembled;
  }
  return truncateUtf8Safe(assembled, WORKER_CALLBACK_PROMPT_MAX_BYTES);
}

/**
 * Best-effort extraction of a structured `{metricName, baseline, change}` JSON
 * block from LLM output so 口径/基线 can be rendered as protocol fields instead
 * of free text.
 */
function extractCompletionReportFromText(text: string): CompletionReport | undefined {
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

export class ThinRouter {
  readonly memory: MemoryStore;
  readonly supervisor?: TaskSupervisor;
  readonly calm: CalmGuard;
  private readonly backend: RouterModelBackend;
  private readonly l0Snapshot: L0CoreResult;
  private readonly onCard?: (card: LayeredCard) => void;
  private readonly onActivity?: () => void;
  private readonly onTaskDispatched?: (
    record: TaskRecord,
    spec: WorkerTaskSpec,
    epoch?: number,
  ) => void;
  private readonly onWaveDispatched?: (info: {
    waveId: string;
    goal?: string;
    wakeMode: WaveWakeMode;
    taskIds: string[];
    specs: WorkerTaskSpec[];
    epoch?: number;
  }) => void;
  private readonly writeBudgetTracker: WriteBudgetTracker;
  private readonly channel: string;
  private readonly dispatchConfirmation: DispatchConfirmationConfig;
  private readonly completionReport: CompletionReportConfig;
  private sessionId: string;
  private asyncDeliveryEpoch = 0;
  private pinnedZoneB: RenderDreamedZoneBResult;
  private pendingMemoryRefresh = false;
  private activeTurnCount = 0;
  private turnQueue: Promise<unknown> = Promise.resolve();
  private turnUsedMemoryRecall = false;
  private readonly turnProvenance: MemoryProvenance[] = [];
  private readonly turnDispatchedTaskIds: string[] = [];
  private readonly turnDispatchedGoals = new Map<string, string>();
  private readonly turnDispatchedRecordIds: string[] = [];
  private readonly reworkAttempts = new Map<string, number>();
  private readonly reworkRootByTaskId = new Map<string, string>();
  private readonly pendingWorkerUpdates: Array<{
    taskId: string;
    workerKind: string;
    outcome: string;
    summary: string;
    timestamp: string;
  }> = [];
  private readonly dispatchRecordIdByTaskId = new Map<string, string>();
  private turnCounter = 0;
  private readonly inspectState = new Map<
    string,
    { lastTurn: number; lastAt: number; lastFingerprint: string }
  >();

  constructor(options: ThinRouterOptions) {
    this.memory = options.memory;
    this.supervisor = options.supervisor;
    this.calm = options.calmGuard ?? new CalmGuard();
    this.l0Snapshot = options.memory.l0;
    this.onCard = options.onCard;
    this.onActivity = options.onActivity;
    this.onTaskDispatched = options.onTaskDispatched;
    this.onWaveDispatched = options.onWaveDispatched;
    this.writeBudgetTracker = new WriteBudgetTracker(options.maxOnlineWritesPerTurn);
    this.channel = options.channel ?? "router";
    this.dispatchConfirmation = options.dispatchConfirmation ?? {};
    this.completionReport = options.completionReport ?? {};
    this.sessionId = options.sessionId ?? `router-${randomUUID().slice(0, 8)}`;
    this.pinnedZoneB = options.memory.renderZoneB();
    this.backend =
      options.backend ??
      new PiRouterModelBackend({
        cwd: options.cwd,
        sessionDir: options.sessionDir,
        persistSession: options.persistSession,
        memory: options.memory,
        onCompactionComplete: (compaction) => {
          this.emitCompactionCard(compaction);
        },
      });
  }

  private isDispatchConfirmationEnabled(): boolean {
    return this.dispatchConfirmation.enabled !== false;
  }

  private isCompletionReportEnabled(): boolean {
    return this.completionReport.enabled !== false;
  }

  private emitCompactionCard(compaction: RecordCompactionResult): void {
    const now = new Date().toISOString();
    const card = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "memory",
      title: "L2 Rolling Recap (Auto-Compacted)",
      body: [
        `Goal: ${compaction.recap.goal}`,
        `State: ${compaction.recap.state}`,
        `LedgerSessionId: ${compaction.ledgerSessionId}`,
      ].join("\n"),
      provenance: [
        MemoryProvenanceSchema.parse({
          layer: "L2_RECAP",
          refId: compaction.recapId,
          label: `L2 Recap: ${compaction.recap.goal.slice(0, 60)}`,
          timestamp: now,
        }),
        MemoryProvenanceSchema.parse({
          layer: "L3_LEDGER",
          refId: compaction.ledgerSessionId,
          label: `Archived L3 Session: ${compaction.ledgerSessionId}`,
          timestamp: now,
        }),
      ],
      createdAt: now,
    });
    this.emitCard(card);
  }

  getAsyncDeliveryEpoch(): number {
    return this.asyncDeliveryEpoch;
  }

  async newSession(): Promise<void> {
    await this.resetSession();
  }

  async resetSession(): Promise<void> {
    if (this.backend instanceof PiRouterModelBackend) {
      await this.backend.resetSession();
    }
    this.asyncDeliveryEpoch += 1;
    this.pinnedZoneB = this.memory.renderZoneB();
    this.pendingMemoryRefresh = false;
    this.sessionId = `router-${randomUUID().slice(0, 8)}`;
  }

  hasPendingMemoryRefresh(): boolean {
    return this.pendingMemoryRefresh;
  }

  /**
   * Refreshes the pinned Zone B snapshot when a Dreaming update is pending and
   * no turn is actively running. Preserves KV-cache stability mid-session.
   */
  refreshMemorySnapshotIfIdle(): boolean {
    if (!this.pendingMemoryRefresh || this.activeTurnCount > 0) {
      return false;
    }
    const nextZoneB = this.memory.renderZoneB();
    this.pinnedZoneB = nextZoneB;
    if (this.backend instanceof PiRouterModelBackend) {
      this.backend.setPinnedZoneB(nextZoneB);
    }
    this.pendingMemoryRefresh = false;
    return true;
  }

  /**
   * Handles completion of a background Dreaming run without mutating the active
   * session's pinned Zone B snapshot (preserving KV cache). Surfaces a [Memory]
   * card only on errors or pending L0 proposals per CalmGuard policy.
   */
  notifyDreamCompleted(record: DreamRunRecord): DreamCompletionResult {
    if (record.status === "completed") {
      this.pendingMemoryRefresh = true;
    }

    const pendingProposals =
      record.status === "completed" ? this.memory.dream.listPendingL0Proposals() : [];
    const pendingL0ProposalCount = pendingProposals.length;
    const decision = this.calm.shouldSurfaceBackgroundEvent({
      kind: "dreaming",
      status: record.status,
      pendingL0Proposals: pendingL0ProposalCount,
      error: record.error,
    });

    if (!decision.surface) {
      return {
        pendingMemoryRefresh: this.pendingMemoryRefresh,
        shouldSurface: false,
        pendingL0ProposalCount,
      };
    }

    const now = new Date().toISOString();
    const lines = [`Status: ${record.status}`, `Reason: ${decision.reason}`];
    if (record.diffSummary) {
      lines.push(`Diff: ${record.diffSummary}`);
    }
    if (record.error) {
      lines.push(`Error: ${record.error}`);
    }
    if (pendingL0ProposalCount > 0) {
      lines.push(`Pending L0 proposals: ${pendingL0ProposalCount}`);
      for (const prop of pendingProposals.slice(0, 3)) {
        const shortRationale = prop.rationale.trim().slice(0, 120);
        lines.push(
          `- [${prop.id}] ${prop.targetFile}: ${prop.proposedAddition} (${shortRationale})`,
        );
        lines.push(`  /dream approve ${prop.id} | /dream reject ${prop.id}`);
      }
    }

    const card = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "memory",
      title:
        record.error || record.status === "failed" || record.status === "rejected"
          ? `Dreaming ${record.status}`
          : "Dreaming L0 Proposals Pending",
      body: lines.join("\n"),
      provenance: [],
      createdAt: now,
    });
    this.emitCard(card);

    return {
      pendingMemoryRefresh: this.pendingMemoryRefresh,
      shouldSurface: true,
      pendingL0ProposalCount,
      card,
    };
  }

  /**
   * Updates routing records and CalmGuard circuit state when a supervised task exits.
   * Cancelled and interrupted exits are persisted as `blocked` and never trip the
   * worker circuit breaker. Prior rework notes are preserved in `reason`.
   */
  recordSupervisorExit(
    taskId: string,
    outcome: SupervisorExitOutcome,
    options?: RecordSupervisorExitOptions,
  ): void {
    const isCancelledOrInterrupted = outcome === "cancelled" || outcome === "interrupted";
    const routeOutcome: RouteOutcome = isCancelledOrInterrupted ? "blocked" : outcome;

    const knownRecordId = this.dispatchRecordIdByTaskId.get(taskId);
    const existing = knownRecordId
      ? this.memory.routing.getById(knownRecordId)
      : (this.memory.routing.listRecent(100).find((r) => r.taskId === taskId) ?? null);

    let nextReason = options?.reason;
    if (isCancelledOrInterrupted) {
      const trimmed = nextReason?.trim() ?? "";
      nextReason =
        trimmed.length === 0
          ? outcome
          : trimmed.toLowerCase().startsWith(outcome)
            ? trimmed
            : `${outcome}: ${trimmed}`;
    }

    let finalReason = nextReason;
    if (existing && existing.reworkCount > 0 && nextReason !== undefined) {
      const prior = existing.reason.trim().slice(0, 120);
      const exitPart = nextReason.trim().slice(0, 100);
      if (exitPart.length > 0 && !existing.reason.includes(exitPart)) {
        finalReason = `${prior} | exit: ${exitPart}`;
      } else {
        finalReason = existing.reason;
      }
    }

    const updated = knownRecordId
      ? this.memory.routing.updateOutcome(knownRecordId, {
          outcome: routeOutcome,
          workerKind: options?.workerKind,
          latencyMs: options?.latencyMs,
          reason: finalReason,
        })
      : this.memory.routing.updateByTaskId(taskId, {
          outcome: routeOutcome,
          workerKind: options?.workerKind,
          latencyMs: options?.latencyMs,
          reason: finalReason,
        });

    this.dispatchRecordIdByTaskId.delete(taskId);

    const workerKind = options?.workerKind ?? updated?.workerKind ?? existing?.workerKind;
    if (
      !options?.skipCircuitBreaker &&
      !isCancelledOrInterrupted &&
      workerKind &&
      (outcome === "completed" || outcome === "failed")
    ) {
      const circuitKey = this.resolveHerdrCircuitKey(workerKind, taskId, options?.herdrAgent);
      this.calm.recordWorkerOutcome(circuitKey, outcome, undefined, taskId);
    }
    this.calm.resetTask(taskId);

    const existingUpdateIdx = this.pendingWorkerUpdates.findIndex((u) => u.taskId === taskId);
    const updateSummary = (finalReason ?? nextReason ?? outcome).trim().slice(0, 240);
    const updateEntry = {
      taskId,
      workerKind: workerKind ?? "unknown",
      outcome,
      summary: updateSummary.length > 0 ? updateSummary : outcome,
      timestamp: new Date().toISOString(),
    };
    if (existingUpdateIdx >= 0) {
      this.pendingWorkerUpdates[existingUpdateIdx] = updateEntry;
    } else {
      this.pendingWorkerUpdates.push(updateEntry);
      if (this.pendingWorkerUpdates.length > 10) {
        this.pendingWorkerUpdates.shift();
      }
    }
  }

  async triggerAutoCompaction(customInstructions?: string): Promise<RecordCompactionResult | null> {
    if (this.backend instanceof PiRouterModelBackend) {
      return this.backend.triggerCompaction(customInstructions);
    }
    return null;
  }

  async dispose(): Promise<void> {
    if (this.backend instanceof PiRouterModelBackend) {
      await this.backend.dispose();
    }
  }

  /**
   * Returns the immutable L0 static core prefix (`<= 8KB` frozen snapshot).
   * Never mutates across turns.
   */
  buildSystemPromptPrefix(): string {
    return this.l0Snapshot.text;
  }

  getL0Metadata(): L0CoreResult {
    return this.l0Snapshot;
  }

  /**
   * Assembles the budgeted system prompt (Zone A L0 <= 8KB + Zone B Dreamed <= 4KB
   * + Zone C Runtime Skeleton <= 4KB, total <= 16,384B).
   */
  assembleBudgetedSystemPrompt(extraContext?: string): {
    assembled: AssembleSystemPromptResult;
    zoneB: RenderDreamedZoneBResult;
  } {
    const zoneB = this.pinnedZoneB;
    const runtimeSkeleton = composeBoundedRuntimeSkeleton(this.l0Snapshot, zoneB, extraContext);
    const assembled = assembleSystemPrompt({
      l0: this.l0Snapshot,
      zoneB,
      runtimeSkeleton,
    });
    return { assembled, zoneB };
  }

  /**
   * Builds the full system prompt with L0 pinned at the exact start,
   * followed by dreamed Zone B and bounded runtime skeleton within 16,384B.
   */
  buildSystemPrompt(extraContext?: string): string {
    return this.assembleBudgetedSystemPrompt(extraContext).assembled.text;
  }

  /**
   * Returns a byte-level budget report across Zone A, Zone B, Zone C, and Total.
   */
  getSystemPromptBudgetReport(extraContext?: string): SystemPromptBudgetReport {
    return this.assembleBudgetedSystemPrompt(extraContext).assembled.report;
  }

  /**
   * Creates the lean Router toolset registered with Pi `createAgentSession`.
   */
  createRouterTools(): ToolDefinition[] {
    const memoryRecallTool = defineTool({
      name: "memory_recall",
      label: "Memory Recall",
      description:
        "Recall L1 state slots, topic index entries, and decayed narrative entries matching a query.",
      parameters: Type.Object({
        query: Type.String({ description: "Search query or '*' for recent" }),
        limit: Type.Optional(Type.Number({ description: "Max narrative items" })),
        slotPrefix: Type.Optional(Type.String({ description: "Optional slot key prefix" })),
      }),
      execute: async (_toolCallId, params) => {
        this.turnUsedMemoryRecall = true;
        const result = this.memory.l1.recall(params.query, {
          limit: params.limit,
          slotPrefix: params.slotPrefix,
        });
        this.turnProvenance.push(...result.provenance);
        return makeToolTextResult({
          slots: result.slots,
          topics: result.topics,
          narratives: result.narratives,
          provenance: result.provenance,
        });
      },
    });

    const memorySetSlotTool = defineTool({
      name: "memory_set_slot",
      label: "Memory Set Slot",
      description:
        'Set or overwrite a single-value L1 state slot. ONLY call when the user explicitly asks to remember or update a fact ("记住...", "remember..."). Routine preference/habit extraction belongs to offline Dreaming (which ingests Router + Worker + Obelisk sessions).',
      parameters: Type.Object({
        key: Type.String({ description: "State slot key" }),
        value: Type.String({ description: "State slot value" }),
        source: Type.Optional(Type.String({ description: "Optional source label" })),
      }),
      execute: async (_toolCallId, params) => {
        try {
          if (this.writeBudgetTracker.remaining() <= 0) {
            throw new MemoryWriteBoundError(
              "WRITE_BUDGET_EXCEEDED",
              `Online memory write budget exceeded (${this.writeBudgetTracker.count() + 1}/${this.writeBudgetTracker.maxOnlineWritesPerTurn} writes this turn)`,
              {
                bytes: this.writeBudgetTracker.count() + 1,
                maxBytes: this.writeBudgetTracker.maxOnlineWritesPerTurn,
              },
            );
          }
          const slot = this.memory.l1.slots.setSlot(
            params.key,
            params.value,
            params.source ?? "router",
          );
          this.writeBudgetTracker.consume(1);
          this.turnProvenance.push(
            MemoryProvenanceSchema.parse({
              layer: "L1_SLOT",
              refId: slot.key,
              label: `${slot.key}=${slot.value}`,
              timestamp: slot.updatedAt,
            }),
          );
          return makeToolTextResult(slot);
        } catch (err) {
          if (err instanceof MemoryWriteBoundError) {
            const payload = {
              error: "MEMORY_WRITE_BOUND",
              code: err.code,
              message: err.message,
              bytes: err.bytes,
              maxBytes: err.maxBytes,
              remainingWritesThisTurn: this.writeBudgetTracker.remaining(),
            };
            return makeToolTextResult(payload);
          }
          throw err;
        }
      },
    });

    const memoryLogNarrativeTool = defineTool({
      name: "memory_log_narrative",
      label: "Memory Log Narrative",
      description:
        'Append an event or note to the L1 narrative stream. ONLY call when the user explicitly asks to remember or update a fact ("记住...", "remember..."). Routine preference/habit extraction belongs to offline Dreaming (which ingests Router + Worker + Obelisk sessions).',
      parameters: Type.Object({
        content: Type.String({ description: "Narrative content" }),
        tags: Type.Optional(Type.Array(Type.String())),
        importance: Type.Optional(Type.Number()),
      }),
      execute: async (_toolCallId, params) => {
        try {
          if (this.writeBudgetTracker.remaining() <= 0) {
            throw new MemoryWriteBoundError(
              "WRITE_BUDGET_EXCEEDED",
              `Online memory write budget exceeded (${this.writeBudgetTracker.count() + 1}/${this.writeBudgetTracker.maxOnlineWritesPerTurn} writes this turn)`,
              {
                bytes: this.writeBudgetTracker.count() + 1,
                maxBytes: this.writeBudgetTracker.maxOnlineWritesPerTurn,
              },
            );
          }
          const entry = this.memory.l1.narratives.append(
            params.content,
            params.tags,
            params.importance,
          );
          this.writeBudgetTracker.consume(1);
          this.turnProvenance.push(
            MemoryProvenanceSchema.parse({
              layer: "L1_NARRATIVE",
              refId: entry.id,
              label: entry.content.slice(0, 80),
              timestamp: entry.createdAt,
            }),
          );
          return makeToolTextResult(entry);
        } catch (err) {
          if (err instanceof MemoryWriteBoundError) {
            const payload = {
              error: "MEMORY_WRITE_BOUND",
              code: err.code,
              message: err.message,
              bytes: err.bytes,
              maxBytes: err.maxBytes,
              remainingWritesThisTurn: this.writeBudgetTracker.remaining(),
            };
            return makeToolTextResult(payload);
          }
          throw err;
        }
      },
    });

    const dreamStatusTool = defineTool({
      name: "dream_status",
      label: "Dream Status",
      description:
        "Inspect Dreaming memory consolidation status, latest diff summary, pending L0 proposals, and pending Zone B refresh flag.",
      parameters: Type.Object({}),
      execute: async () => {
        const status = this.memory.dream.getStatus();
        const latestDiff = this.memory.dream.getLatestDiff();
        const pendingL0Proposals = this.memory.dream.listPendingL0Proposals();
        return makeToolTextResult({
          status,
          latestDiff,
          pendingL0Proposals,
          pendingMemoryRefresh: this.pendingMemoryRefresh,
        });
      },
    });

    const obeliskSearchTool = defineTool({
      name: "obelisk_search",
      label: "Obelisk Search",
      description:
        "Search the external Obelisk archive with transparent L3 ledger fallback and provenance.",
      parameters: Type.Object({
        query: Type.String({ description: "Search query" }),
        limit: Type.Optional(Type.Number({ description: "Max hits to return" })),
      }),
      execute: async (_toolCallId, params) => {
        const result = await this.memory.obelisk.search(params.query, params.limit);
        this.turnProvenance.push(...result.provenance);
        return makeToolTextResult(result);
      },
    });

    const ledgerSearchTool = defineTool({
      name: "ledger_search",
      label: "Ledger Search",
      description: "Search archived L3 sessions via FTS5.",
      parameters: Type.Object({
        query: Type.String({ description: "FTS5 search query" }),
        limit: Type.Optional(Type.Number()),
      }),
      execute: async (_toolCallId, params) => {
        const sessions = this.memory.l3.searchSessions(params.query, params.limit);
        for (const s of sessions) {
          this.turnProvenance.push(
            MemoryProvenanceSchema.parse({
              layer: "L3_LEDGER",
              refId: s.id,
              label: s.summary ?? s.id,
              timestamp: s.createdAt,
            }),
          );
        }
        return makeToolTextResult(sessions);
      },
    });

    const ledgerDrilldownTool = defineTool({
      name: "ledger_drilldown",
      label: "Ledger Drilldown",
      description: "Fetch the full archived L3 session transcript by sessionId.",
      parameters: Type.Object({
        sessionId: Type.String({ description: "Archived session ID" }),
      }),
      execute: async (_toolCallId, params) => {
        const session = this.memory.l3.drilldown(params.sessionId);
        if (session) {
          this.turnProvenance.push(
            MemoryProvenanceSchema.parse({
              layer: "L3_LEDGER",
              refId: session.id,
              label: session.summary ?? session.id,
              timestamp: session.createdAt,
            }),
          );
        }
        return makeToolTextResult(session);
      },
    });

    const dispatchWorkerTool = defineTool({
      name: "dispatch_worker",
      label: "Dispatch Worker",
      description:
        "Dispatch an asynchronous background worker task via TaskSupervisor (pi: isolated coding/research worktree for natural-language goals; headless: stateless audits/scripts/builds as a literal shell command only, e.g. 'git status', NEVER natural language; sedna: browser automation; cua: native macOS GUI / Computer Use via cua-driver skill (WeChat, Calendar, Finder, System Settings, native desktop apps — NOT for browser-only tasks where sedna fits, and NOT for pure shell/code where headless/pi/herdr fit); herdr: interactive panes via headless herdr server — omit herdrAgent or pass 'auto' (default) to use the Supervisor cross-subscription overflow pool (agy -> codex -> devin); only pass a specific agent (agy/codex/devin/pi) when the user explicitly requests that subscription; avoid legacy gemini CLI unless GEMINI_API_KEY/GOOGLE_CLOUD_PROJECT is set; dreaming: nightly memory consolidation into Zone B). NEVER kill/pkill/restart pa-daemon from a worker; ask the user to restart it externally.",
      parameters: DISPATCH_WORKER_PARAMS_SCHEMA,
      execute: async (_toolCallId, params) => {
        if (!this.supervisor) {
          throw new Error("TaskSupervisor is not configured on ThinRouter");
        }
        const taskId = params.taskId ?? `task-${randomUUID().slice(0, 8)}`;
        const workerKind = params.workerKind as WorkerKind;
        const safety = this.checkDispatchSafety({
          taskId,
          workerKind,
          herdrAgent: params.herdrAgent,
          goal: params.goal,
          instructions: params.instructions,
          command: params.command,
          args: params.args,
          inTurn: true,
        });
        if (!safety.ok) {
          return makeToolTextResult(
            safety.error === "SELF_TERMINATION_BLOCKED"
              ? {
                  error: safety.error,
                  taskId: safety.taskId,
                  workerKind: safety.workerKind,
                  reason: safety.reason,
                  message: safety.message,
                }
              : {
                  error: safety.error,
                  workerKind: safety.workerKind,
                  taskId: safety.taskId,
                  failures: safety.failures,
                  retryAfterMs: safety.retryAfterMs,
                  message: safety.message,
                },
          );
        }
        const spec = buildWorkerTaskSpecFromParams(taskId, {
          ...params,
          workerKind,
          herdrAgent: params.herdrAgent,
        });
        const routingEntry = this.memory.routing.record({
          sessionId: this.sessionId,
          channel: this.channel,
          promptSummary: spec.goal,
          routeType: "worker_dispatch",
          workerKind,
          taskId: spec.taskId,
          reason: `dispatch_worker:${workerKind}:${spec.goal.slice(0, 80)}`,
          outcome: "pending",
        });
        this.turnDispatchedRecordIds.push(routingEntry.id);
        this.dispatchRecordIdByTaskId.set(spec.taskId, routingEntry.id);

        let record: TaskRecord;
        try {
          record = await this.supervisor.dispatch(spec);
        } catch (err) {
          this.memory.routing.updateOutcome(routingEntry.id, {
            outcome: "failed",
            reason: err instanceof Error ? err.message : "dispatch_failed",
          });
          this.dispatchRecordIdByTaskId.delete(spec.taskId);
          throw err;
        }
        if (record.taskId !== spec.taskId) {
          this.dispatchRecordIdByTaskId.delete(spec.taskId);
          this.dispatchRecordIdByTaskId.set(record.taskId, routingEntry.id);
          this.memory.routing.updateOutcome(routingEntry.id, {
            outcome: "pending",
            taskId: record.taskId,
          });
        }
        const dispatchedSpec =
          record.taskId !== spec.taskId ? { ...spec, taskId: record.taskId } : spec;
        this.onTaskDispatched?.(record, dispatchedSpec, this.asyncDeliveryEpoch);
        this.turnDispatchedTaskIds.push(record.taskId);
        this.turnDispatchedGoals.set(record.taskId, spec.goal);
        return makeToolTextResult({
          ...record,
          nextStep:
            "Task dispatched asynchronously. End this turn now and reply to the user. Do NOT call inspect_worker to wait — completion is pushed automatically.",
        });
      },
    });

    const dispatchBatchTool = defineTool({
      name: "dispatch_batch",
      label: "Dispatch Batch",
      description:
        "Dispatch 1..20 independent background worker tasks as a single parallel wave via TaskSupervisor. By default wakeMode is 'all' (synthesize one combined report after the whole wave finishes); use 'each' to wake after each task finishes.",
      parameters: Type.Object({
        goal: Type.Optional(Type.String({ description: "Optional high-level wave goal" })),
        wakeMode: Type.Optional(
          Type.Union([Type.Literal("all"), Type.Literal("each")], {
            description: "Wave wakeup mode: 'all' (default) or 'each'",
          }),
        ),
        tasks: Type.Array(DISPATCH_WORKER_PARAMS_SCHEMA, {
          minItems: 1,
          maxItems: 20,
          description: "Batch of 1..20 worker tasks to dispatch together",
        }),
      }),
      execute: async (_toolCallId, params) => {
        const result = await this.dispatchBatch(
          {
            goal: params.goal,
            wakeMode: params.wakeMode,
            tasks: params.tasks.map((t) => ({
              ...t,
              workerKind: t.workerKind as WorkerKind,
              herdrAgent: t.herdrAgent,
            })),
          },
          { inTurn: true },
        );
        return makeToolTextResult({
          ...(result.waveId ? { waveId: result.waveId } : {}),
          wakeMode: result.wakeMode,
          taskIds: result.taskIds,
          records: result.records,
          rejected: result.rejected,
          confirmation: result.confirmation,
          ...(result.taskIds.length === 0 ? { error: "ALL_TASKS_REJECTED" } : {}),
          nextStep:
            result.taskIds.length > 0
              ? "Batch wave dispatched asynchronously. End this turn now and reply to the user. Do NOT call inspect_worker to wait — completion is pushed automatically."
              : "All tasks in the batch were rejected before dispatch. Inform the user clearly.",
        });
      },
    });

    const resumeBlockedTaskTool = defineTool({
      name: "resume_blocked_task",
      label: "Resume Blocked Task",
      description: "Resume a blocked worker task by taskId.",
      parameters: Type.Object({
        taskId: Type.String({ description: "Blocked task ID" }),
        payload: Type.Optional(Type.Unknown()),
      }),
      execute: async (_toolCallId, params) => {
        if (!this.supervisor) {
          throw new Error("TaskSupervisor is not configured on ThinRouter");
        }
        const taskId = parseAgentRef(params.taskId);
        const taskBefore = this.supervisor.getTask(taskId);
        try {
          this.supervisor.resumeTask(taskId, params.payload);
        } catch (err) {
          this.memory.routing.record({
            sessionId: this.sessionId,
            channel: this.channel,
            promptSummary: taskBefore?.goal ?? `Resume ${taskId}`,
            routeType: "blocked_resume",
            workerKind: taskBefore?.workerKind,
            reason: `resume_blocked_task:${taskId}:${err instanceof Error ? err.message : "failed"}`,
            outcome: "failed",
          });
          throw err;
        }
        const task = this.supervisor.getTask(taskId) ?? taskBefore;
        this.memory.routing.record({
          sessionId: this.sessionId,
          channel: this.channel,
          promptSummary: task?.goal ?? `Resume ${taskId}`,
          routeType: "blocked_resume",
          workerKind: task?.workerKind,
          reason: `resume_blocked_task:${taskId}`,
          outcome: "completed",
        });
        return makeToolTextResult(task ?? { taskId, resumed: true });
      },
    });

    const messageWorkerTool = defineTool({
      name: "message_worker",
      label: "Message Worker",
      description:
        "Send a steering or follow-up message to a worker task via TaskSupervisor (also answers need_input prompts).",
      parameters: Type.Object({
        taskId: Type.String({ description: "Target worker task ID" }),
        text: Type.String({ description: "Message text for the worker" }),
        mode: Type.Optional(
          Type.Union([Type.Literal("steer"), Type.Literal("followup")], {
            description: "Delivery mode (default: steer)",
          }),
        ),
      }),
      execute: async (_toolCallId, params) => {
        if (!this.supervisor) {
          throw new Error("TaskSupervisor is not configured on ThinRouter");
        }
        const taskId = parseAgentRef(params.taskId);
        const message = await this.supervisor.sendMessage(
          taskId,
          params.text,
          params.mode ?? "steer",
        );
        return makeToolTextResult(message);
      },
    });

    const inspectWorkerTool = defineTool({
      name: "inspect_worker",
      label: "Inspect Worker",
      description:
        "Inspect bounded live worker status, recent events, messages, and output tail (<= 2KB).",
      parameters: Type.Object({
        taskId: Type.String({ description: "Target worker task ID" }),
        tailLines: Type.Optional(
          Type.Number({ description: "Max output tail lines to inspect (default: 30)" }),
        ),
      }),
      execute: async (_toolCallId, params) => {
        if (!this.supervisor) {
          throw new Error("TaskSupervisor is not configured on ThinRouter");
        }
        const taskId = parseAgentRef(params.taskId);
        const now = Date.now();
        const prior = this.inspectState.get(taskId);

        // Layer 1: second inspect_worker call for the same taskId within one turn.
        if (prior && prior.lastTurn === this.turnCounter) {
          return makeToolTextResult({
            taskId,
            throttled: true,
            reason: "already_inspected_this_turn",
            message:
              "Already inspected this task in this turn. Reply concisely and wait for the automatic completion push.",
          });
        }

        // Layer 2: cooldown window (< 30s since last inspection for this taskId).
        if (prior && now - prior.lastAt < INSPECT_COOLDOWN_MS) {
          return makeToolTextResult({
            taskId,
            throttled: true,
            reason: "cooldown",
            retryAfterMs: INSPECT_COOLDOWN_MS - (now - prior.lastAt),
            message:
              "Inspect cooldown active for this task. Wait for the automatic completion push instead of polling.",
          });
        }

        const snapshot = await this.supervisor.inspectTask(taskId, params.tailLines ?? 30);

        // Layer 3: content fingerprint change detection — omit duplicate outputTail.
        const fingerprint = inspectFingerprint(snapshot);
        if (prior && prior.lastFingerprint === fingerprint) {
          this.inspectState.set(taskId, {
            lastTurn: this.turnCounter,
            lastAt: now,
            lastFingerprint: fingerprint,
          });
          return makeToolTextResult({
            taskId: snapshot.taskId,
            status: snapshot.status,
            unchanged: true,
            recentEventCount: snapshot.recentEvents.length,
            recentMessageCount: snapshot.recentMessages.length,
            truncated: snapshot.truncated,
            message:
              "No new output since the last inspection. Reply concisely and wait for the automatic completion push.",
          });
        }

        this.inspectState.set(taskId, {
          lastTurn: this.turnCounter,
          lastAt: now,
          lastFingerprint: fingerprint,
        });
        return makeToolTextResult(snapshot);
      },
    });

    const listWorkerWorktreesTool = defineTool({
      name: "list_worker_worktrees",
      label: "List Worker Worktrees",
      description:
        "List active, pending-merge, or orphan worker git worktrees as a compact read-only summary.",
      parameters: Type.Object({
        repoRoot: Type.Optional(
          Type.String({ description: "Optional repository root path filter" }),
        ),
      }),
      execute: async (_toolCallId, params) => {
        if (!this.supervisor) {
          throw new Error("TaskSupervisor is not configured on ThinRouter");
        }
        const all = await this.supervisor.listWorktrees(params.repoRoot);
        const worktrees = all.slice(0, LIST_WORKTREES_MAX_ITEMS).map((wt) => ({
          ...(wt.taskId ? { taskId: wt.taskId } : {}),
          repoRoot: wt.repoRoot,
          worktreePath: wt.worktreePath,
          ...(wt.branch ? { branch: wt.branch } : {}),
          state: wt.state,
          dirty: wt.dirty,
          aheadCount: wt.aheadCount,
          changedFilesCount: wt.changedFilesCount,
        }));
        return makeCompactToolJsonResult({
          total: all.length,
          truncated: all.length > worktrees.length,
          worktrees,
        });
      },
    });

    const mergeWorkerWorktreeTool = defineTool({
      name: "merge_worker_worktree",
      label: "Merge Worker Worktree",
      description: "Merge a worker task's git worktree branch back into the repository.",
      parameters: Type.Object({
        taskId: Type.String({ description: "Target worker task ID" }),
        strategy: Type.Optional(
          Type.Union([Type.Literal("squash"), Type.Literal("ff-only"), Type.Literal("merge")], {
            description: "Merge strategy (default: supervisor configured default)",
          }),
        ),
        cleanup: Type.Optional(
          Type.Boolean({ description: "Whether to clean up the worktree after merge" }),
        ),
      }),
      execute: async (_toolCallId, params) => {
        if (!this.supervisor) {
          throw new Error("TaskSupervisor is not configured on ThinRouter");
        }
        const taskId = parseAgentRef(params.taskId);
        const result = await this.supervisor.mergeWorktree(taskId, {
          ...(params.strategy !== undefined ? { strategy: params.strategy } : {}),
          ...(params.cleanup !== undefined ? { cleanup: params.cleanup } : {}),
        });
        return makeToolTextResult(result);
      },
    });

    const discardWorkerWorktreeTool = defineTool({
      name: "discard_worker_worktree",
      label: "Discard Worker Worktree",
      description: "Discard a worker task's git worktree and unmerged changes.",
      parameters: Type.Object({
        taskId: Type.String({ description: "Target worker task ID" }),
        force: Type.Optional(
          Type.Boolean({ description: "Force removal even if the worktree is dirty" }),
        ),
      }),
      execute: async (_toolCallId, params) => {
        if (!this.supervisor) {
          throw new Error("TaskSupervisor is not configured on ThinRouter");
        }
        const taskId = parseAgentRef(params.taskId);
        const result = await this.supervisor.discardWorktree(taskId, {
          ...(params.force !== undefined ? { force: params.force } : {}),
        });
        return makeToolTextResult(result);
      },
    });

    return [
      memoryRecallTool,
      memorySetSlotTool,
      memoryLogNarrativeTool,
      dreamStatusTool,
      obeliskSearchTool,
      ledgerSearchTool,
      ledgerDrilldownTool,
      dispatchWorkerTool,
      dispatchBatchTool,
      resumeBlockedTaskTool,
      messageWorkerTool,
      inspectWorkerTool,
      listWorkerWorktreesTool,
      mergeWorkerWorktreeTool,
      discardWorkerWorktreeTool,
    ];
  }

  private consumePendingWorkerUpdates(taskIds: readonly string[]): void {
    if (taskIds.length === 0 || this.pendingWorkerUpdates.length === 0) {
      return;
    }
    const consumed = new Set(taskIds);
    for (let i = this.pendingWorkerUpdates.length - 1; i >= 0; i -= 1) {
      const entry = this.pendingWorkerUpdates[i];
      if (entry && consumed.has(entry.taskId)) {
        this.pendingWorkerUpdates.splice(i, 1);
      }
    }
  }

  /**
   * Handles a user message via Fast Triage or worker dispatch.
   * Serializes overlapping turns so per-turn state is never clobbered.
   */
  handleMessage(
    userMessage: string,
    options?: { images?: RouterImageAttachment[] },
  ): Promise<RouterTurnResult> {
    const next = this.turnQueue.then(() =>
      this.runSerializedTurn(userMessage, options?.images ? { images: options.images } : undefined),
    );
    this.turnQueue = next.catch(() => {});
    return next;
  }

  /**
   * Synthesizes one or more completed background worker receipts into a natural
   * dialogue reply using a restricted read-only toolset (no dispatch/message/write
   * tools) serialized on the same `turnQueue` as `handleMessage`.
   */
  handleWorkerCompletion(
    updates: WorkerCompletionUpdate[],
    options?: HandleWorkerCompletionOptions,
  ): Promise<RouterTurnResult | null> {
    if (updates.length === 0) {
      return Promise.resolve(null);
    }
    const consumedTaskIds = Array.from(
      new Set([...(options?.consumedTaskIds ?? []), ...updates.map((u) => u.taskId)]),
    );
    const expectedEpoch = options?.expectedEpoch;
    if (expectedEpoch !== undefined && expectedEpoch !== this.asyncDeliveryEpoch) {
      this.consumePendingWorkerUpdates(consumedTaskIds);
      return Promise.resolve(null);
    }
    const prompt = formatWorkerCompletionPrompt(updates, options?.waveMeta);
    const primaryTaskId = updates[0]?.taskId;
    const waveSuffix = options?.waveMeta ? ` (wave:${options.waveMeta.waveId})` : "";
    const promptSummary = (
      updates.length === 1
        ? updates[0]?.goal?.trim() ||
          updates[0]?.summary.trim() ||
          `worker_callback:${primaryTaskId}`
        : `worker_callback:${updates.length} tasks${waveSuffix}`
    ).slice(0, 200);

    const next = this.turnQueue.then(() => {
      if (expectedEpoch !== undefined && expectedEpoch !== this.asyncDeliveryEpoch) {
        this.consumePendingWorkerUpdates(consumedTaskIds);
        return null;
      }
      return this.runSerializedTurn(prompt, {
        mode: "worker_callback",
        consumedTaskIds,
        primaryTaskId,
        promptSummary,
        workerUpdates: updates,
      });
    });
    this.turnQueue = next.catch(() => {});
    return next;
  }

  /**
   * Renders the fixed completion report (核验汇报) for the worker-callback path.
   * Uses the LLM conclusion as the 数据要点/结论 and the structured report fields
   * (from the LLM or the worker receipt) for the 口径与基线 declaration line.
   */
  private renderWorkerCompletionReport(
    updates: readonly WorkerCompletionUpdate[],
    response: RouterModelResponse,
    now: string,
    primaryTaskId?: string,
  ): string {
    const conclusion = firstMeaningful(response.text, updates[0]?.summary) || "已完成";
    if (updates.length <= 1) {
      const update = updates[0];
      const report = formatCompletionReport(
        {
          taskId: primaryTaskId ?? update?.taskId ?? "unknown",
          summary: conclusion,
          completedAt: now,
          fileTrails: update?.fileTrails,
          report: response.completionReport ?? update?.report,
        },
        this.completionReport,
      );
      return `${report.title}\n${report.body}`;
    }

    const ids = updates.map((u) => `#${u.taskId}`).join("、");
    const title = (
      this.completionReport.titleTemplate ?? DEFAULT_COMPLETION_REPORT_TITLE
    ).replaceAll("{taskId}", ids);
    const maxChars = Math.min(2000, 300 * updates.length);
    const sections = [
      `完成时间：${formatBeijingTime(now, this.completionReport.timeZone)}`,
      truncateTaskBody(conclusion, maxChars),
    ];
    const basisLine = formatReportBasisLine(response.completionReport);
    if (basisLine.length > 0) {
      sections.push(basisLine);
    }
    return `${title}\n${sections.join("\n")}`;
  }

  private async runSerializedTurn(
    userMessage: string,
    options?: {
      mode?: "user" | "worker_callback";
      consumedTaskIds?: string[];
      primaryTaskId?: string;
      promptSummary?: string;
      images?: RouterImageAttachment[];
      workerUpdates?: WorkerCompletionUpdate[];
    },
  ): Promise<RouterTurnResult> {
    const mode = options?.mode ?? "user";
    const isWorkerCallback = mode === "worker_callback";
    const images = options?.images && options.images.length > 0 ? options.images : undefined;
    const updates = options?.workerUpdates ?? [];

    this.onActivity?.();
    this.refreshMemorySnapshotIfIdle();
    this.writeBudgetTracker.resetTurn();
    this.turnUsedMemoryRecall = false;
    this.turnProvenance.length = 0;
    this.turnDispatchedTaskIds.length = 0;
    this.turnDispatchedGoals.clear();
    this.turnDispatchedRecordIds.length = 0;
    this.activeTurnCount += 1;
    this.turnCounter += 1;

    const startedAt = Date.now();
    const systemPromptPrefix = this.buildSystemPromptPrefix();
    const { assembled, zoneB } = this.assembleBudgetedSystemPrompt();
    const systemPrompt = assembled.text;
    const allTools = this.createRouterTools();
    const tools = isWorkerCallback
      ? allTools.filter((tool) => WORKER_CALLBACK_TOOL_NAMES.has(tool.name))
      : allTools;

    if (options?.consumedTaskIds && options.consumedTaskIds.length > 0) {
      this.consumePendingWorkerUpdates(options.consumedTaskIds);
    }
    const drainedUpdates = this.pendingWorkerUpdates.splice(0, this.pendingWorkerUpdates.length);
    const messageSections = [userMessage];
    if (images) {
      messageSections.push("", ...formatAttachedImagesBlock(images));
    }
    if (drainedUpdates.length > 0) {
      messageSections.push(
        "",
        "[Background Worker Updates]",
        ...drainedUpdates.map((u) => `- ${u.taskId} [${u.workerKind}] ${u.outcome}: ${u.summary}`),
      );
    }
    const modelUserMessage = messageSections.join("\n");

    let response: RouterModelResponse;
    try {
      response = await this.backend.runTurn({
        userMessage: modelUserMessage,
        systemPrompt,
        systemPromptPrefix,
        l0: this.l0Snapshot,
        zoneB,
        tools,
        ...(isWorkerCallback ? { registeredTools: allTools } : {}),
        ...(images ? { images } : {}),
        memory: this.memory,
        supervisor: this.supervisor,
      });
    } catch (err) {
      const turnLatencyMs = Date.now() - startedAt;
      if (this.turnDispatchedRecordIds.length > 0) {
        for (const recId of this.turnDispatchedRecordIds) {
          const existing = this.memory.routing.getById(recId);
          if (existing && existing.latencyMs === undefined && !existing.completedAt) {
            this.memory.routing.updateOutcome(recId, {
              outcome: existing.outcome,
              latencyMs: turnLatencyMs,
            });
          }
        }
      } else {
        this.memory.routing.record({
          sessionId: this.sessionId,
          channel: this.channel,
          promptSummary: options?.promptSummary ?? userMessage,
          routeType: "fast_triage",
          ...(isWorkerCallback ? { taskId: options?.primaryTaskId } : {}),
          reason: isWorkerCallback
            ? "worker_completion_callback"
            : err instanceof Error
              ? err.message.slice(0, 120)
              : "turn_error",
          outcome: "failed",
          latencyMs: turnLatencyMs,
        });
      }
      throw err;
    } finally {
      if (isWorkerCallback && options?.consumedTaskIds && options.consumedTaskIds.length > 0) {
        this.consumePendingWorkerUpdates(options.consumedTaskIds);
      }
      this.activeTurnCount -= 1;
    }

    const latencyMs = Date.now() - startedAt;
    const cards: LayeredCard[] = [];
    const now = new Date().toISOString();

    const dispatchedTaskIds = Array.from(
      new Set([...this.turnDispatchedTaskIds, ...(response.dispatchedTaskIds ?? [])]),
    );

    let reply = response.text;
    if (dispatchedTaskIds.length > 0 && this.isDispatchConfirmationEnabled()) {
      reply = formatDispatchConfirmation(
        dispatchedTaskIds.map((taskId) => ({
          taskId,
          goal: this.turnDispatchedGoals.get(taskId),
        })),
        { ...this.dispatchConfirmation, llmText: response.text },
      );
    } else if (isWorkerCallback && this.isCompletionReportEnabled()) {
      reply = this.renderWorkerCompletionReport(updates, response, now, options?.primaryTaskId);
    }

    const pendingMergeUpdates = isWorkerCallback
      ? updates.filter((u) => u.outcome === "completed" && u.worktree?.state === "pending_merge")
      : [];
    const dialogueActions: CardAction[] = pendingMergeUpdates.flatMap((u) => {
      const actions = buildWorktreePendingMergeActions(u.taskId);
      return pendingMergeUpdates.length === 1
        ? actions
        : actions.map((action) => ({ ...action, id: `${action.id}-${u.taskId}` }));
    });

    const dialogueImages = isWorkerCallback ? extractCompletionCardImages(updates) : [];
    const dialogueTelemetry = isWorkerCallback
      ? (response.telemetry ?? (updates.length === 1 ? updates[0]?.telemetry : undefined))
      : response.telemetry;

    const dialogueCard = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "dialogue",
      title: "Router Reply",
      body: reply,
      provenance: [],
      ...(dialogueActions.length > 0 ? { actions: dialogueActions } : {}),
      ...(dialogueImages.length > 0 ? { images: dialogueImages } : {}),
      ...(dialogueTelemetry ? { telemetry: dialogueTelemetry } : {}),
      createdAt: now,
    });
    cards.push(dialogueCard);
    this.emitCard(dialogueCard);

    const allProvenance = [...this.turnProvenance, ...(response.provenance ?? [])];
    if (allProvenance.length > 0) {
      const memoryCard = LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "memory",
        title: "Memory Provenance",
        body: `Grounded on ${allProvenance.length} memory reference(s).`,
        provenance: allProvenance,
        createdAt: now,
      });
      cards.push(memoryCard);
      this.emitCard(memoryCard);
    }

    if (this.turnDispatchedRecordIds.length === 0) {
      if (isWorkerCallback) {
        this.memory.routing.record({
          sessionId: this.sessionId,
          channel: this.channel,
          promptSummary: options?.promptSummary ?? userMessage,
          routeType: "fast_triage",
          taskId: options?.primaryTaskId,
          reason: "worker_completion_callback",
          outcome: "completed",
          latencyMs,
        });
      } else {
        const routeType: RouteType =
          dispatchedTaskIds.length > 0
            ? "worker_dispatch"
            : this.turnUsedMemoryRecall
              ? "memory_recall"
              : "fast_triage";
        this.memory.routing.record({
          sessionId: this.sessionId,
          channel: this.channel,
          promptSummary: userMessage,
          routeType,
          taskId: dispatchedTaskIds[0],
          reason:
            routeType === "worker_dispatch"
              ? "worker_dispatch_turn"
              : routeType === "memory_recall"
                ? "memory_recall_turn"
                : "fast_triage_reply",
          outcome: "completed",
          latencyMs,
        });
      }
    } else {
      for (const recId of this.turnDispatchedRecordIds) {
        const existing = this.memory.routing.getById(recId);
        if (existing && existing.latencyMs === undefined && !existing.completedAt) {
          this.memory.routing.updateOutcome(recId, {
            outcome: existing.outcome,
            latencyMs,
          });
        }
      }
    }

    return {
      reply,
      cards,
      systemPromptPrefix,
      systemPrompt,
      l0Sha256: this.l0Snapshot.sha256,
      dispatchedTaskIds,
    };
  }

  private resolveHerdrCircuitKey(
    workerKind: WorkerKind,
    taskId: string,
    explicitAgent?: HerdrAgentKind,
    specAgent?: HerdrAgentSelection,
  ): string {
    if (workerKind !== "herdr") {
      return workerKind;
    }
    const taskRecord = this.supervisor?.getTask(taskId);
    const resolvedAgent =
      explicitAgent ??
      taskRecord?.receipt?.herdrAgent ??
      taskRecord?.herdrAgent ??
      (specAgent && specAgent !== "auto" ? specAgent : undefined);
    return circuitKeyForWorker(workerKind, resolvedAgent);
  }

  private checkCircuitForDispatch(
    workerKind: WorkerKind,
    herdrAgent?: HerdrAgentSelection,
  ): ReturnType<CalmGuard["checkCircuit"]> {
    if (workerKind !== "herdr") {
      return this.calm.checkCircuit(workerKind);
    }
    const globalCircuit = this.calm.checkCircuit("herdr");
    if (globalCircuit.open) {
      return globalCircuit;
    }
    if (herdrAgent && herdrAgent !== "auto") {
      return this.calm.checkCircuit(circuitKeyForWorker(workerKind, herdrAgent));
    }
    const poolAgents: readonly HerdrAgentKind[] =
      this.supervisor && typeof this.supervisor.getHerdrPoolStatus === "function"
        ? this.supervisor.getHerdrPoolStatus().map((entry) => entry.agent)
        : DEFAULT_HERDR_POOL_ORDER;
    const candidates = poolAgents.length > 0 ? poolAgents : DEFAULT_HERDR_POOL_ORDER;
    let totalFailures = 0;
    let minRetryAfterMs = Number.POSITIVE_INFINITY;
    for (const agent of candidates) {
      const circuit = this.calm.checkCircuit(circuitKeyForWorker(workerKind, agent));
      if (!circuit.open) {
        return { open: false, failures: 0, retryAfterMs: 0 };
      }
      totalFailures += circuit.failures;
      minRetryAfterMs = Math.min(minRetryAfterMs, circuit.retryAfterMs);
    }
    const retryAfterMs = Number.isFinite(minRetryAfterMs) ? minRetryAfterMs : 0;
    const retrySec = Math.max(1, Math.ceil(retryAfterMs / 1000));
    return {
      open: true,
      failures: totalFailures,
      retryAfterMs,
      message: `All herdr pool subscriptions (${candidates.join(", ")}) paused after ${totalFailures} recent failures. Retry in ${retrySec}s.`,
    };
  }

  /**
   * Shared pre-dispatch safety guard for `dispatch_worker` and `dispatch_batch`:
   * checks daemon self-termination commands (headless) and CalmGuard circuit breaker.
   * Records a `blocked` routing entry when rejected.
   */
  private checkDispatchSafety(params: {
    taskId: string;
    workerKind: WorkerKind;
    herdrAgent?: HerdrAgentSelection;
    goal: string;
    instructions: string;
    command?: string;
    args?: string[];
    inTurn?: boolean;
  }): { ok: true } | ({ ok: false } & BatchDispatchRejectedTask) {
    if (params.workerKind === "headless") {
      const instrSelfTerm = detectDaemonSelfTermination(params.instructions);
      const cmdSelfTerm = params.command
        ? detectDaemonSelfTermination(`${params.command} ${(params.args ?? []).join(" ")}`)
        : { blocked: false as const };
      const selfTerm = instrSelfTerm.blocked ? instrSelfTerm : cmdSelfTerm;
      if (selfTerm.blocked) {
        const routingEntry = this.memory.routing.record({
          sessionId: this.sessionId,
          channel: this.channel,
          promptSummary: params.goal,
          routeType: "worker_dispatch",
          workerKind: params.workerKind,
          taskId: params.taskId,
          reason: selfTerm.reason ?? "self_termination_blocked",
          outcome: "blocked",
        });
        if (params.inTurn) {
          this.turnDispatchedRecordIds.push(routingEntry.id);
        }
        return {
          ok: false,
          taskId: params.taskId,
          workerKind: params.workerKind,
          goal: params.goal,
          error: "SELF_TERMINATION_BLOCKED",
          reason: selfTerm.reason,
          message:
            "Cannot kill or restart pa-daemon from a worker because the worker runs inside pa-daemon and would terminate itself. Tell the user the build is ready and ask them to restart pa-daemon externally.",
        };
      }
    }

    const circuit = this.checkCircuitForDispatch(params.workerKind, params.herdrAgent);
    if (circuit.open) {
      const circuitKey = circuitKeyForWorker(
        params.workerKind,
        params.herdrAgent && params.herdrAgent !== "auto" ? params.herdrAgent : undefined,
      );
      const reason = circuit.message ?? `circuit_open:${circuitKey}`;
      const routingEntry = this.memory.routing.record({
        sessionId: this.sessionId,
        channel: this.channel,
        promptSummary: params.goal,
        routeType: "worker_dispatch",
        workerKind: params.workerKind,
        taskId: params.taskId,
        reason,
        outcome: "blocked",
      });
      if (params.inTurn) {
        this.turnDispatchedRecordIds.push(routingEntry.id);
      }
      return {
        ok: false,
        taskId: params.taskId,
        workerKind: params.workerKind,
        goal: params.goal,
        error: "CIRCUIT_OPEN",
        reason,
        failures: circuit.failures,
        retryAfterMs: circuit.retryAfterMs,
        message: circuit.message ?? `Circuit breaker open for worker "${params.workerKind}"`,
      };
    }

    return { ok: true };
  }

  /**
   * Dispatches a batch of 1..20 worker tasks as a single wave via TaskSupervisor.
   * Tasks blocked by self-termination or circuit-breaker checks are collected in
   * `rejected[]` and excluded from `waveTotal` so the wave never deadlocks waiting
   * for rejected tasks.
   */
  async dispatchBatch(
    input: ThinRouterDispatchBatchInput,
    options?: { inTurn?: boolean },
  ): Promise<ThinRouterDispatchBatchResult> {
    if (!this.supervisor) {
      throw new Error("TaskSupervisor is not configured on ThinRouter");
    }
    const wakeMode: WaveWakeMode = input.wakeMode ?? "all";
    const inTurn = options?.inTurn ?? false;
    const acceptedSpecs: WorkerTaskSpec[] = [];
    const rejected: BatchDispatchRejectedTask[] = [];

    for (const rawTask of input.tasks) {
      const taskId = rawTask.taskId ?? `task-${randomUUID().slice(0, 8)}`;
      const safety = this.checkDispatchSafety({
        taskId,
        workerKind: rawTask.workerKind,
        herdrAgent: rawTask.herdrAgent,
        goal: rawTask.goal,
        instructions: rawTask.instructions,
        command: rawTask.command,
        args: rawTask.args,
        inTurn,
      });
      if (!safety.ok) {
        const { ok: _ok, ...rejectedEntry } = safety;
        rejected.push(rejectedEntry);
        continue;
      }
      acceptedSpecs.push(buildWorkerTaskSpecFromParams(taskId, rawTask));
    }

    if (acceptedSpecs.length === 0) {
      return {
        wakeMode,
        taskIds: [],
        records: [],
        rejected,
        confirmation: `未派发任何任务（${rejected.length} 项被安全规则或熔断拦截）`,
      };
    }

    const pendingRoutingIds: Array<{ taskId: string; routingId: string }> = [];
    for (const spec of acceptedSpecs) {
      const routingEntry = this.memory.routing.record({
        sessionId: this.sessionId,
        channel: this.channel,
        promptSummary: spec.goal,
        routeType: "worker_dispatch",
        workerKind: spec.workerKind,
        taskId: spec.taskId,
        reason: `dispatch_batch:${spec.workerKind}:${spec.goal.slice(0, 80)}`,
        outcome: "pending",
      });
      pendingRoutingIds.push({ taskId: spec.taskId, routingId: routingEntry.id });
      if (inTurn) {
        this.turnDispatchedRecordIds.push(routingEntry.id);
      }
      this.dispatchRecordIdByTaskId.set(spec.taskId, routingEntry.id);
    }

    let result: Awaited<ReturnType<TaskSupervisor["dispatchBatch"]>>;
    try {
      result = await this.supervisor.dispatchBatch({
        waveId: input.waveId,
        goal: input.goal,
        wakeMode,
        tasks: acceptedSpecs,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : "dispatch_batch_failed";
      for (const entry of pendingRoutingIds) {
        this.memory.routing.updateOutcome(entry.routingId, {
          outcome: "failed",
          reason,
        });
        this.dispatchRecordIdByTaskId.delete(entry.taskId);
      }
      throw err;
    }

    const waveTotal = result.records.length;
    const dispatchedSpecs: WorkerTaskSpec[] = result.records.map((record, idx) => {
      const baseSpec = acceptedSpecs[idx] as WorkerTaskSpec;
      const pending = pendingRoutingIds[idx];
      if (pending && record.taskId !== baseSpec.taskId) {
        this.dispatchRecordIdByTaskId.delete(baseSpec.taskId);
        this.dispatchRecordIdByTaskId.set(record.taskId, pending.routingId);
        this.memory.routing.updateOutcome(pending.routingId, {
          outcome: "pending",
          taskId: record.taskId,
        });
      }
      return {
        ...baseSpec,
        taskId: record.taskId,
        waveId: record.waveId ?? result.waveId,
        wakeMode: record.wakeMode ?? result.wakeMode,
        waveIndex: record.waveIndex ?? idx,
        waveTotal: record.waveTotal ?? waveTotal,
      };
    });

    // Synchronously notify wave & task callbacks before the turn exits (<50ms fast-exit binding).
    const dispatchEpoch = this.asyncDeliveryEpoch;
    this.onWaveDispatched?.({
      waveId: result.waveId,
      goal: input.goal,
      wakeMode: result.wakeMode,
      taskIds: result.taskIds,
      specs: dispatchedSpecs,
      epoch: dispatchEpoch,
    });
    for (let idx = 0; idx < result.records.length; idx += 1) {
      const record = result.records[idx];
      const spec = dispatchedSpecs[idx];
      if (record && spec) {
        this.onTaskDispatched?.(record, spec, dispatchEpoch);
        if (inTurn) {
          this.turnDispatchedTaskIds.push(record.taskId);
          this.turnDispatchedGoals.set(record.taskId, spec.goal);
        }
      }
    }

    const confirmation = formatDispatchConfirmation(
      result.records.map((record, idx) => ({
        taskId: record.taskId,
        goal: dispatchedSpecs[idx]?.goal,
      })),
      {
        ...this.dispatchConfirmation,
        dedupeMode: "skip",
        ...(rejected.length > 0
          ? { suffix: `另有 ${rejected.length} 项任务被安全规则或熔断拦截，未派发。` }
          : {}),
      },
    );

    return {
      waveId: result.waveId,
      wakeMode: result.wakeMode,
      taskIds: result.taskIds,
      records: result.records,
      rejected,
      confirmation,
    };
  }

  /**
   * Directly dispatches a worker task through TaskSupervisor.
   */
  async dispatchTask(spec: WorkerTaskSpec): Promise<TaskRecord> {
    if (!this.supervisor) {
      throw new Error("TaskSupervisor is not configured on ThinRouter");
    }
    const circuit = this.checkCircuitForDispatch(spec.workerKind, spec.herdrAgent);
    if (circuit.open) {
      const circuitKey = circuitKeyForWorker(
        spec.workerKind,
        spec.herdrAgent && spec.herdrAgent !== "auto" ? spec.herdrAgent : undefined,
      );
      this.memory.routing.record({
        sessionId: this.sessionId,
        channel: this.channel,
        promptSummary: spec.goal,
        routeType: "worker_dispatch",
        workerKind: spec.workerKind,
        taskId: spec.taskId,
        reason: circuit.message ?? `circuit_open:${circuitKey}`,
        outcome: "blocked",
      });
      throw new Error(circuit.message ?? `Circuit breaker open for worker "${circuitKey}"`);
    }
    const routingEntry = this.memory.routing.record({
      sessionId: this.sessionId,
      channel: this.channel,
      promptSummary: spec.goal,
      routeType: "worker_dispatch",
      workerKind: spec.workerKind,
      taskId: spec.taskId,
      reason: `dispatchTask:${spec.workerKind}:${spec.goal.slice(0, 80)}`,
      outcome: "pending",
    });
    this.dispatchRecordIdByTaskId.set(spec.taskId, routingEntry.id);

    let record: TaskRecord;
    try {
      record = await this.supervisor.dispatch(spec);
    } catch (err) {
      this.memory.routing.updateOutcome(routingEntry.id, {
        outcome: "failed",
        reason: err instanceof Error ? err.message : "dispatch_failed",
      });
      this.dispatchRecordIdByTaskId.delete(spec.taskId);
      throw err;
    }
    if (record.taskId !== spec.taskId) {
      this.dispatchRecordIdByTaskId.delete(spec.taskId);
      this.dispatchRecordIdByTaskId.set(record.taskId, routingEntry.id);
      this.memory.routing.updateOutcome(routingEntry.id, {
        outcome: "pending",
        taskId: record.taskId,
      });
    }
    const dispatchedSpec =
      record.taskId !== spec.taskId ? { ...spec, taskId: record.taskId } : spec;
    this.onTaskDispatched?.(record, dispatchedSpec, this.asyncDeliveryEpoch);
    return record;
  }

  /**
   * Enforces `WorkerDoneReceiptSchema` + verification check and emits
   * `[Task]` and `[Memory]` LayeredCards.
   */
  verifyReceipt(rawReceipt: unknown): LayeredCard[] {
    const receipt: WorkerDoneReceipt = WorkerDoneReceiptSchema.parse(rawReceipt);
    const now = new Date().toISOString();
    const verified = receipt.status === "completed" && receipt.verification.passed;

    const progress = presentTaskProgress(receipt);
    const report =
      verified && this.isCompletionReportEnabled()
        ? formatCompletionReport(
            {
              taskId: receipt.taskId,
              summary: receipt.summary,
              completedAt: now,
              fileTrails: receipt.fileTrails,
              report: receipt.report,
            },
            this.completionReport,
          )
        : null;
    const title = report?.title ?? progress.title;
    const body = report?.body ?? progress.body;

    const nextActions: CardAction[] = receipt.nextActions.map((cmd, idx) => ({
      id: `next-${idx + 1}`,
      label: cmd,
      command: cmd,
    }));
    const worktreeActions =
      receipt.status === "completed" && receipt.worktree?.state === "pending_merge"
        ? buildWorktreePendingMergeActions(receipt.taskId)
        : [];
    const actions: CardAction[] = [...nextActions, ...worktreeActions];

    const taskCard = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "task",
      title,
      body,
      taskId: receipt.taskId,
      status: verified ? "verified" : receipt.status,
      provenance: [],
      actions,
      createdAt: now,
    });

    const provenance: MemoryProvenance[] = [
      MemoryProvenanceSchema.parse({
        layer: "L3_LEDGER",
        refId: receipt.ledgerSessionId ?? receipt.taskId,
        label: `worker-done:${receipt.workerKind}:${receipt.taskId}`,
        timestamp: now,
      }),
    ];

    const memoryCard = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "memory",
      title: "已记录",
      body: "保存了任务记录",
      taskId: receipt.taskId,
      provenance,
      createdAt: now,
    });

    this.emitCard(taskCard);
    this.emitCard(memoryCard);

    return [taskCard, memoryCard];
  }

  /**
   * Attempts to auto-answer a `need_input` worker block from authoritative L1 slots.
   * Escalates with a `[Task]` card (formatting numbered choices when present) on miss.
   */
  async tryAutoAnswerNeedInput(
    event: BlockEvent,
  ): Promise<{ answered: boolean; answer?: string; provenance: MemoryProvenance[] }> {
    if (event.blockKind !== "need_input") {
      return { answered: false, provenance: [] };
    }

    let recalled = this.memory.l1.recall(event.reason, { limit: 5 });
    let match = matchSlotForNeedInput(event.reason, event.choices, recalled.slots);

    if (!match) {
      const fallbackQuery = [...tokenizeMeaningful(event.reason), ...(event.choices ?? [])]
        .join(" ")
        .trim();
      if (fallbackQuery.length > 0 && fallbackQuery !== event.reason.trim()) {
        recalled = this.memory.l1.recall(fallbackQuery, { limit: 5 });
        match = matchSlotForNeedInput(event.reason, event.choices, recalled.slots);
      }
    }

    const now = new Date().toISOString();
    if (match && this.supervisor) {
      const { slot, answer } = match;
      const provenance: MemoryProvenance[] = [
        MemoryProvenanceSchema.parse({
          layer: "L1_SLOT",
          refId: slot.key,
          label: `${slot.key}=${slot.value}`,
          timestamp: slot.updatedAt,
        }),
      ];

      try {
        this.supervisor.resumeTask(event.taskId, { answer });
      } catch {
        return { answered: false, provenance: [] };
      }

      this.memory.routing.record({
        sessionId: this.sessionId,
        channel: this.channel,
        promptSummary: `Auto-answer ${event.taskId}: ${event.reason}`,
        routeType: "blocked_resume",
        workerKind: event.workerKind,
        reason: `auto_answer_need_input:${event.taskId}:${slot.key}`,
        outcome: "completed",
      });

      const memoryCard = LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "memory",
        title: "Auto-Answered Worker Input",
        body: `Task ${event.taskId} auto-answered "${answer}" from L1 slot ${slot.key}.`,
        taskId: event.taskId,
        provenance,
        createdAt: now,
      });
      this.emitCard(memoryCard);

      return { answered: true, answer, provenance };
    }

    const blockedCard = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "task",
      title: "Task Blocked (need_input)",
      body: formatNeedInputBody(event),
      taskId: event.taskId,
      status: "blocked",
      provenance: [],
      actions: [
        {
          id: "resume",
          label: "Resume Task",
          command: `/resume ${event.taskId}`,
        },
      ],
      createdAt: now,
    });
    this.emitCard(blockedCard);

    return { answered: false, provenance: [] };
  }

  /**
   * Verifies a `WorkerDoneReceipt` and either steers a live task with a follow-up
   * rework message or re-dispatches a rework task when the original task has
   * already exited and `originalSpec` is supplied. Capped at `maxAutoReworks`
   * (default `2`) per root `taskId`.
   */
  async verifyReceiptWithRework(
    receipt: WorkerDoneReceipt,
    opts?: VerifyReceiptWithReworkOptions,
  ): Promise<VerifyReceiptWithReworkResult> {
    const maxAutoReworks = opts?.maxAutoReworks ?? 2;
    const cards = this.verifyReceipt(receipt);
    const rootTaskId = this.reworkRootByTaskId.get(receipt.taskId) ?? receipt.taskId;
    const previous = this.reworkAttempts.get(rootTaskId) ?? 0;

    if (receipt.verification.passed) {
      this.memory.routing.updateByTaskId(receipt.taskId, {
        outcome: "completed",
        workerKind: receipt.workerKind,
      });
      const circuitKey = this.resolveHerdrCircuitKey(
        receipt.workerKind,
        receipt.taskId,
        receipt.herdrAgent,
        opts?.originalSpec?.herdrAgent,
      );
      this.calm.recordWorkerOutcome(circuitKey, "completed", undefined, receipt.taskId);
      return {
        cards,
        needsRework: false,
        reworkAttempt: previous,
        reworkMessageSent: false,
      };
    }

    const nextAttempt = previous + 1;
    if (nextAttempt <= maxAutoReworks && this.supervisor) {
      this.reworkAttempts.set(rootTaskId, nextAttempt);
      this.memory.routing.updateByTaskId(receipt.taskId, {
        outcome: "reworked",
        workerKind: receipt.workerKind,
        reason: `Rework attempt ${nextAttempt}/${maxAutoReworks}: ${receipt.verification.evidence.slice(0, 80)}`,
      });
      const goalLine = opts?.originalSpec?.goal ? `\nGoal: ${opts.originalSpec.goal}` : "";
      const nextLine =
        receipt.nextActions.length > 0 ? `\nNext actions: ${receipt.nextActions.join("; ")}` : "";
      const reworkMessage = [
        `Rework required for task ${receipt.taskId} (attempt ${nextAttempt}/${maxAutoReworks}).`,
        `Summary: ${receipt.summary}`,
        `Failed verification: ${receipt.verification.evidence}${goalLine}${nextLine}`,
      ].join("\n");

      const currentTask = this.supervisor.getTask(receipt.taskId);
      const isTerminal =
        currentTask !== undefined && TERMINAL_TASK_STATUSES.has(currentTask.status);

      let reworkMessageSent = false;
      let reworkTaskId: string | undefined;

      if (isTerminal) {
        if (opts?.originalSpec) {
          const originalSpec = opts.originalSpec;
          const nextTaskId = `${rootTaskId}-rework-${nextAttempt}`;
          const hasWaveFields =
            originalSpec.waveId !== undefined ||
            originalSpec.wakeMode !== undefined ||
            originalSpec.waveIndex !== undefined ||
            originalSpec.waveTotal !== undefined;
          const rawMetaKey = getNonEmptyIdempotencyKey(originalSpec.metadata?.idempotencyKey);
          const rawTopLevelKey = Object.hasOwn(originalSpec, "idempotencyKey")
            ? getNonEmptyIdempotencyKey(Reflect.get(originalSpec, "idempotencyKey"))
            : undefined;
          const nextMetadata: Record<string, unknown> | undefined =
            hasWaveFields || rawMetaKey !== undefined
              ? {
                  ...(originalSpec.metadata ?? {}),
                  ...(rawMetaKey !== undefined
                    ? { idempotencyKey: `${rawMetaKey}:rework:${nextAttempt}` }
                    : {}),
                  ...(hasWaveFields ? { reworkOfTaskId: originalSpec.taskId } : {}),
                }
              : originalSpec.metadata;
          const reworkSpec: WorkerTaskSpec = {
            ...originalSpec,
            taskId: nextTaskId,
            instructions: `${originalSpec.instructions}\n\n${reworkMessage}`,
            ...(rawTopLevelKey !== undefined
              ? { idempotencyKey: `${rawTopLevelKey}:rework:${nextAttempt}` }
              : {}),
            ...(originalSpec.waveId !== undefined ? { waveId: originalSpec.waveId } : {}),
            ...(originalSpec.wakeMode !== undefined ? { wakeMode: originalSpec.wakeMode } : {}),
            ...(originalSpec.waveIndex !== undefined ? { waveIndex: originalSpec.waveIndex } : {}),
            ...(originalSpec.waveTotal !== undefined ? { waveTotal: originalSpec.waveTotal } : {}),
            ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
          };
          const reworkRouting = this.memory.routing.record({
            sessionId: this.sessionId,
            channel: this.channel,
            promptSummary: reworkSpec.goal,
            routeType: "worker_dispatch",
            workerKind: reworkSpec.workerKind,
            taskId: nextTaskId,
            reason: `auto_rework:${rootTaskId}:${nextAttempt}/${maxAutoReworks}`,
            outcome: "pending",
          });
          this.dispatchRecordIdByTaskId.set(nextTaskId, reworkRouting.id);
          this.reworkRootByTaskId.set(nextTaskId, rootTaskId);
          try {
            const dispatched = await this.supervisor.dispatch(reworkSpec);
            reworkTaskId = dispatched.taskId;
            reworkMessageSent = true;
            if (dispatched.taskId !== nextTaskId) {
              this.dispatchRecordIdByTaskId.delete(nextTaskId);
              this.dispatchRecordIdByTaskId.set(dispatched.taskId, reworkRouting.id);
              this.reworkRootByTaskId.set(dispatched.taskId, rootTaskId);
              this.memory.routing.updateOutcome(reworkRouting.id, {
                outcome: "pending",
                taskId: dispatched.taskId,
              });
            }
          } catch (err) {
            this.memory.routing.updateOutcome(reworkRouting.id, {
              outcome: "failed",
              reason: err instanceof Error ? err.message : "rework_dispatch_failed",
            });
            this.dispatchRecordIdByTaskId.delete(nextTaskId);
            reworkMessageSent = false;
          }
        }
      } else {
        try {
          await this.supervisor.sendMessage(receipt.taskId, reworkMessage, "followup");
          reworkMessageSent = true;
        } catch {
          reworkMessageSent = false;
        }
      }

      return {
        cards,
        needsRework: true,
        reworkAttempt: nextAttempt,
        reworkMessageSent,
        ...(reworkTaskId ? { reworkTaskId } : {}),
      };
    }

    this.memory.routing.updateByTaskId(receipt.taskId, {
      outcome: "failed",
      workerKind: receipt.workerKind,
      reason: receipt.verification.evidence.slice(0, 120),
    });
    const circuitKey = this.resolveHerdrCircuitKey(
      receipt.workerKind,
      receipt.taskId,
      receipt.herdrAgent,
      opts?.originalSpec?.herdrAgent,
    );
    this.calm.recordWorkerOutcome(circuitKey, "failed", undefined, receipt.taskId);

    return {
      cards,
      needsRework: false,
      reworkAttempt: previous,
      reworkMessageSent: false,
    };
  }

  /**
   * Converts a TaskSupervisor `SocketEvent` into LayeredCard(s).
   */
  socketEventToCards(event: SocketEvent): LayeredCard[] {
    const now = event.timestamp ?? new Date().toISOString();

    if (event.type === "state") {
      if (!this.calm.shouldNotifyState(event.taskId, event.phase)) {
        return [];
      }
      const card = LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: `Task ${event.phase}`,
        body: event.summary,
        taskId: event.taskId,
        status: event.phase,
        provenance: [],
        createdAt: now,
      });
      this.emitCard(card);
      return [card];
    }

    if (event.type === "block") {
      const actions =
        event.blockKind === "approval_required"
          ? [
              { id: "approve", label: "Approve", command: `/approve ${event.taskId}` },
              { id: "deny", label: "Deny", command: `/deny ${event.taskId}` },
            ]
          : [
              {
                id: "resume",
                label: "Resume Task",
                command: `/resume ${event.taskId}`,
              },
            ];
      const body =
        event.blockKind === "need_input"
          ? `${event.reason}${formatBlockChoices(event.choices)}\nResume: ${event.resumeHint}`
          : `${event.reason}\nResume: ${event.resumeHint}`;
      const card = LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: `Task Blocked (${event.blockKind})`,
        body,
        taskId: event.taskId,
        status: "blocked",
        provenance: [],
        actions,
        createdAt: now,
      });
      this.emitCard(card);
      return [card];
    }

    if (event.type === "progress" || event.type === "wave_settled") {
      return [];
    }

    // exit event
    if (event.receipt) {
      return this.verifyReceipt(event.receipt);
    }

    const exitCard = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "task",
      title: event.exitCode === 0 ? "任务完成" : "任务失败",
      body:
        event.exitCode === 0
          ? `已完成，用时 ${formatDuration(event.durationMs)}`
          : "遇到点问题，可以再试一次",
      taskId: event.taskId,
      status: event.exitCode === 0 ? "completed" : "failed",
      provenance: [],
      createdAt: now,
    });
    this.emitCard(exitCard);
    return [exitCard];
  }

  /**
   * Archives pre-compaction transcript to L3 and stores validated 6-part L2RollingRecap.
   */
  compactSession(input: CompactSessionInput): RecordCompactionResult {
    const result = this.memory.l2.recordCompaction({
      sessionId: input.sessionId,
      channel: input.channel,
      transcriptJsonl: input.transcriptJsonl,
      recap: input.recap,
    });
    this.pinnedZoneB = this.memory.renderZoneB();
    return result;
  }

  private emitCard(card: LayeredCard): void {
    this.onCard?.(card);
  }
}
