import { createHash, randomUUID } from "node:crypto";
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
  type DreamDiffSummary,
  type L0CoreResult,
  type L3Session,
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
  type ExecutionModePreset,
  formatAgentRef,
  type HerdrAgentKind,
  type HerdrAgentSelection,
  type L0Proposal,
  type LayeredCard,
  LayeredCardSchema,
  type MemoryProvenance,
  MemoryProvenanceSchema,
  type PopupReminderDelivery,
  type PrivacyTier,
  type ProceduralRecipe,
  type ProjectItem,
  type ProjectItemStatus,
  parseAgentRef,
  type ReceiptWorktreeSummary,
  type ReminderRecord,
  type RouteOutcome,
  type RouteType,
  type SocketEvent,
  type SystemPromptBudgetReport,
  type TelemetryOperation,
  type TelemetrySpanStatus,
  type TelemetrySummary,
  type VaultDomain,
  VaultDomainSchema,
  type WaveStatus,
  type WaveWakeMode,
  type WorkerArtifact,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerInspectQuery,
  type WorkerKind,
  type WorkerTaskSpec,
} from "@pa/protocol";
import {
  DEFAULT_HERDR_POOL_ORDER,
  detectDaemonSelfTermination,
  type TaskRecord,
  type TaskSupervisor,
} from "@pa/supervisor";
import {
  computeUsageCostUsd,
  createSessionTelemetryCollector,
  DEFAULT_GOOGLE_HELIUM_MODEL_ID,
  GOOGLE_GEMINI_HELIUM_MODEL,
  registerGoogleGeminiModels,
  truncateMiddle,
} from "@pa/workers";
import { CalmGuard } from "./calm-guard.js";
import type { CascadeDecision, CascadeRouter } from "./cascade-router.js";
import { PtcNamespaceRegistry } from "./ptc-registry.js";
import {
  PersistentPtcSessionManager,
  type PtcSandboxOptions,
  type PtcToolBindings,
  runPtcCode,
} from "./ptc-sandbox.js";

export { DEFAULT_GOOGLE_HELIUM_MODEL_ID, GOOGLE_GEMINI_HELIUM_MODEL, registerGoogleGeminiModels };

export const ENV_LLM_API_KEYS = [
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

export const DEFAULT_ROUTER_RUNTIME_SKELETON = `## Router Runtime (Zone C)
Nano Thin Router. Fast Triage: answer Q&A/status directly.

### Worker Routing (dispatch_worker)
Priority: direct -> headless (shell) -> ego (browser) -> cua (GUI) -> herdr (auto: agy->codex->devin) / pi (worktree).
- headless: literal shell cmd only (e.g. git status).
- ego: EgoLite browser; task.handOff() on login/2FA/CAPTCHA.
- cua: macOS GUI (WeChat, Calendar, Finder, Settings).
- herdr: default auto (agy->codex->devin; agy=gemini); pin if asked.
- pi: isolated worktree coding/research (NL).
- dreaming: nightly Zone B consolidation (dream_status).

### Tool Routing
- Memory L1: memory_recall; memory_write (write-bound) ONLY on "记住..."/"remember...". Routine: offline Dreaming.
- Archive L3: obelisk_search, ledger.
- PTC: run_code (sandbox JS for multi-tool read/filter).
- Dreaming: dream_status (diff, L0 proposals).
- Reminders: reminder (schedule|list|cancel).
- Workers: dispatch_worker, message_worker, inspect_worker (<=2KB), resume_blocked_task.
- Batch: dispatch_batch (parallel, default wakeMode=all).
- Worktrees: worktree (list|merge|discard).

### Routing Records & Calm
- Routing records: route, worker, latency, reworks, outcomes.
- Stay calm: coalesce updates, no spam, respect circuit breaker.

### Style
- Plain reply; hide internal terms (L1, Zone B, tools, IDs) unless asked.
- pa-daemon pushes finished/blocked tasks.`;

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
    env.PA_PROVIDER?.trim() ||
    (env.GEMINI_API_KEY?.trim() ? "google" : env.DEEPSEEK_API_KEY?.trim() ? "deepseek" : undefined);
  const modelId =
    env.PA_MODEL?.trim() ||
    (provider === "google"
      ? DEFAULT_GOOGLE_HELIUM_MODEL_ID
      : provider === "deepseek"
        ? "deepseek-flash"
        : undefined);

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

const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);
const RETRYABLE_UPSTREAM_ERROR_CODES: ReadonlySet<string> = new Set(["ETIMEDOUT", "ECONNRESET"]);
const RETRYABLE_UPSTREAM_ERROR_PATTERN =
  /\b(?:429|502|503|504|UNAVAILABLE|RESOURCE_EXHAUSTED|ETIMEDOUT|ECONNRESET|overloaded|high\s+demand|rate[\s_-]?limit|timeout|timed\s*out)\b/i;

function extractErrorStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  const obj = err as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
    cause?: unknown;
  };
  for (const candidate of [obj.status, obj.statusCode, obj.response?.status]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  if (obj.cause && obj.cause !== err) {
    return extractErrorStatus(obj.cause);
  }
  return undefined;
}

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  const obj = err as { code?: unknown; cause?: unknown };
  if (typeof obj.code === "string" && obj.code.trim().length > 0) {
    return obj.code.trim().toUpperCase();
  }
  if (obj.cause && obj.cause !== err) {
    return extractErrorCode(obj.cause);
  }
  return undefined;
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const causeMsg = err.cause && err.cause !== err ? extractErrorMessage(err.cause) : "";
    return causeMsg ? `${err.message} (${causeMsg})` : err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  if (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof err.message === "string"
  ) {
    return err.message;
  }
  return "";
}

function formatSafeErrorReason(err: unknown): string {
  const raw = extractErrorMessage(err) || (err instanceof Error ? err.name : "upstream error");
  return raw
    .replace(/\b(?:sk|AIza)[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\b(Bearer\s+)\S+/gi, "$1[REDACTED]")
    .replace(/([?&](?:api[_-]?key|key|token)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, 140);
}

/**
 * Returns true when an upstream LLM error is transient/retryable and eligible for
 * model fallback (HTTP 429/502/503/504, UNAVAILABLE, overloaded, high demand,
 * rate limit, RESOURCE_EXHAUSTED, timeout, ETIMEDOUT, ECONNRESET).
 */
export function isRetryableUpstreamError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") {
    return false;
  }
  const status = extractErrorStatus(err);
  if (status !== undefined && RETRYABLE_HTTP_STATUSES.has(status)) {
    return true;
  }
  const code = extractErrorCode(err);
  if (code !== undefined && RETRYABLE_UPSTREAM_ERROR_CODES.has(code)) {
    return true;
  }
  const message = extractErrorMessage(err);
  return message.length > 0 && RETRYABLE_UPSTREAM_ERROR_PATTERN.test(message);
}

/**
 * Resolves ordered fallback models for `PiRouterModelBackend`.
 * Respects explicit `PA_FALLBACK_MODELS` (comma-separated `provider/modelId`),
 * or auto-derives cross-model/cross-provider fallbacks based on available API keys.
 */
export function resolveRouterFallbackModels(
  modelRegistry: ModelRegistry,
  primaryModel: Model<Api> | undefined,
  env: Record<string, string | undefined> = process.env,
): Model<Api>[] {
  const result: Model<Api>[] = [];
  const seen = new Set<string>();
  if (primaryModel) {
    seen.add(`${primaryModel.provider}/${primaryModel.id}`);
  }

  const pushCandidate = (provider: string, id: string): void => {
    const key = `${provider}/${id}`;
    if (seen.has(key)) {
      return;
    }
    const found = modelRegistry.find(provider, id);
    if (!found) {
      return;
    }
    seen.add(key);
    result.push(found);
  };

  const explicit = env.PA_FALLBACK_MODELS?.trim();
  if (explicit) {
    for (const rawEntry of explicit.split(",")) {
      const entry = rawEntry.trim();
      const slashIdx = entry.indexOf("/");
      if (slashIdx <= 0 || slashIdx >= entry.length - 1) {
        continue;
      }
      const provider = entry.slice(0, slashIdx).trim();
      const id = entry.slice(slashIdx + 1).trim();
      if (!provider || !id) {
        continue;
      }
      pushCandidate(provider, id);
    }
    return result;
  }

  if (!primaryModel) {
    return result;
  }

  const hasGemini = Boolean(env.GEMINI_API_KEY?.trim());
  const hasDeepSeek = Boolean(env.DEEPSEEK_API_KEY?.trim());

  if (primaryModel.provider === "google" && primaryModel.id === DEFAULT_GOOGLE_HELIUM_MODEL_ID) {
    if (hasGemini) {
      pushCandidate("google", "gemini-4-hydrogen");
    }
    if (hasDeepSeek) {
      pushCandidate("deepseek", "deepseek-flash");
    }
  } else if (primaryModel.provider === "google") {
    if (hasDeepSeek) {
      pushCandidate("deepseek", "deepseek-flash");
    }
  } else if (primaryModel.provider === "deepseek") {
    if (hasGemini) {
      pushCandidate("google", DEFAULT_GOOGLE_HELIUM_MODEL_ID);
    }
  }

  return result;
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

const LOCAL_ONLY_BLOCKED_REPLY =
  "该请求涉及仅限本地处理的敏感内容，当前本地模型不可用，已按隐私保护策略拦截，未发送到云端模型。请先启动或恢复本地模型后重试。";

function evaluateWorkerReceipt(receipt: WorkerDoneReceipt): {
  accepted: boolean;
  reason: string;
  status: "completed" | "failed";
} {
  const summary = receipt.summary.trim();
  const accepted =
    receipt.status === "completed" && receipt.verification.passed && summary.length > 0;
  const reason = accepted
    ? `Approved: ${summary.slice(0, 160)}`
    : receipt.status !== "completed"
      ? `Rejected: receipt status="${receipt.status}"`
      : !receipt.verification.passed
        ? `Rejected: verification failed (${receipt.verification.evidence.slice(0, 100)})`
        : "Rejected: empty receipt summary";
  return { accepted, reason, status: accepted ? "completed" : "failed" };
}

const LEARNED_RECIPE_MAX_BYTES = 800;

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const ellipsis = "...";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  const targetBytes = Math.max(0, maxBytes - ellipsisBytes);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > targetBytes) {
      break;
    }
    out += ch;
    used += chBytes;
  }
  return targetBytes > 0 ? `${out.trimEnd()}${ellipsis}` : "";
}

export const PROJECT_ITEM_CONTEXT_MAX_BYTES = 1_500;

export function formatProjectItemContextBlock(
  item: ProjectItem,
  maxBytes: number = PROJECT_ITEM_CONTEXT_MAX_BYTES,
): string {
  const lines: string[] = [
    `[Project Item: ${item.slug}]`,
    `Title: ${item.title}`,
    `Goal: ${item.goal}`,
  ];
  if (item.workspacePath) {
    lines.push(`Workspace: ${item.workspacePath}`);
  }
  if (item.contextMd.trim()) {
    lines.push("Context:", item.contextMd.trim());
  }
  if (item.materials.length > 0) {
    lines.push(
      `Materials: ${item.materials
        .slice(-5)
        .map((m) => m.location)
        .join(", ")}`,
    );
  }
  return truncateUtf8Bytes(lines.join("\n"), maxBytes);
}

function formatLearnedRecipeBlock(
  recipe: ProceduralRecipe,
  maxBytes: number = LEARNED_RECIPE_MAX_BYTES,
): string {
  const lines: string[] = [
    `[Learned Recipe: ${recipe.slug}]`,
    `Trigger: ${recipe.triggerSignature.replace(/\s+/g, " ").trim()}`,
  ];
  if (recipe.steps.length > 0) {
    lines.push("Steps:");
    for (let i = 0; i < recipe.steps.length; i++) {
      lines.push(`${i + 1}. ${recipe.steps[i]}`);
    }
  }
  if (recipe.pitfalls.length > 0) {
    lines.push("Pitfalls:");
    for (const pitfall of recipe.pitfalls) {
      lines.push(`- ${pitfall}`);
    }
  }
  return truncateUtf8Bytes(lines.join("\n"), maxBytes);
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
  /** Stable router session key used to scope L2 compaction recaps. */
  sessionKey?: string;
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
  private sessionKey?: string;
  private activeSession?: AgentSession;
  private primaryModel?: Model<Api>;
  private fallbackModels: Model<Api>[] = [];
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
    this.sessionKey = options.sessionKey;
    this.onCompactionComplete = options.onCompactionComplete;
  }

  /**
   * Updates the stable router session key used when saving L2 compaction recaps.
   */
  setSessionKey(sessionKey: string): void {
    this.sessionKey = sessionKey;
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
   * Updates the pinned L0 snapshot after an explicit L0 reload (e.g. `/dream approve`).
   */
  setPinnedL0(l0: L0CoreResult): void {
    this.pinnedL0 = l0;
  }

  /**
   * Updates the pinned Zone B snapshot on an idle/session boundary.
   */
  setPinnedZoneB(zoneB: RenderDreamedZoneBResult): void {
    this.pinnedZoneB = zoneB;
  }

  /**
   * Assembles the model system prompt using ONLY the session-pinned Zone A (L0),
   * Zone B (Dreamed snapshot), and Zone C (DEFAULT_ROUTER_RUNTIME_SKELETON).
   * Intentionally ignores Pi's raw runtime prompt so volatile fields (e.g. Current date)
   * and coding-assistant boilerplate neither bloat Zone C nor bust the KV cache.
   */
  buildPinnedSystemPrompt(_rawRuntimePrompt?: string): AssembleSystemPromptResult | null {
    if (!this.pinnedL0 || !this.pinnedZoneB) {
      return null;
    }
    const runtimeSkeleton = composeBoundedRuntimeSkeleton(this.pinnedL0, this.pinnedZoneB);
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
    registerGoogleGeminiModels(modelRegistry);
    const { model, thinkingLevel } = resolveRouterModelConfig(modelRegistry);
    this.primaryModel = model;
    this.fallbackModels = resolveRouterFallbackModels(modelRegistry, model);

    const memoryStore = this.memory ?? ctx.memory;
    // Capture Zone A + Zone B ONCE per session for KV-cache stability
    this.pinnedL0 = ctx.l0 ?? memoryStore.l0;
    this.pinnedZoneB =
      ctx.zoneB ??
      memoryStore.renderZoneB(
        undefined,
        this.sessionKey ? { sessionId: this.sessionKey } : undefined,
      );

    const routerExtension: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", () => {
        const assembled = this.buildPinnedSystemPrompt();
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
            sessionKey: this.sessionKey ?? sessionId,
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
    // Keep the registered tool schema list 100% frozen across user and worker callback
    // turns to avoid busting the prompt KV cache via `setActiveToolsByName`.
    // Worker callback tool restrictions are enforced inside tool `execute()` handlers.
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

      const runPrompt = async (): Promise<void> => {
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
      };

      let switchedToFallback = false;
      try {
        try {
          await runPrompt();
        } catch (primaryErr) {
          if (
            !isRetryableUpstreamError(primaryErr) ||
            this.fallbackModels.length === 0 ||
            typeof session.setModel !== "function"
          ) {
            throw primaryErr;
          }
          let lastErr: unknown = primaryErr;
          let succeeded = false;
          const primaryLabel = this.primaryModel
            ? `${this.primaryModel.provider}/${this.primaryModel.id}`
            : "primary";
          for (const fallback of this.fallbackModels) {
            const fallbackLabel = `${fallback.provider}/${fallback.id}`;
            console.warn(
              `[router] Upstream error on ${primaryLabel} (${formatSafeErrorReason(lastErr)}); falling back to ${fallbackLabel}`,
            );
            try {
              await session.setModel(fallback);
              switchedToFallback = true;
              await runPrompt();
              succeeded = true;
              break;
            } catch (fallbackErr) {
              lastErr = fallbackErr;
              if (!isRetryableUpstreamError(fallbackErr)) {
                throw fallbackErr;
              }
            }
          }
          if (!succeeded) {
            throw lastErr;
          }
        }
      } finally {
        if (switchedToFallback && this.primaryModel && typeof session.setModel === "function") {
          try {
            await session.setModel(this.primaryModel);
          } catch (restoreErr) {
            console.warn(
              `[router] Failed to restore primary model ${this.primaryModel.provider}/${this.primaryModel.id}: ${formatSafeErrorReason(restoreErr)}`,
            );
          }
        }
      }
      const text = session.getLastAssistantText() ?? "";
      const completionReport = extractCompletionReportFromText(text);
      const telemetry = collector.finish(startedAt);
      const provider =
        (typeof session.model?.provider === "string" && session.model.provider.trim().length > 0
          ? session.model.provider.trim()
          : undefined) ?? this.primaryModel?.provider;
      return {
        text,
        ...(completionReport ? { completionReport } : {}),
        ...(provider ? { provider } : {}),
        telemetry,
      };
    } finally {
      collector.dispose();
    }
  }

  async resetSession(): Promise<void> {
    if (this.activeSession) {
      this.activeSession.dispose();
      this.activeSession = undefined;
    }
    this.primaryModel = undefined;
    this.fallbackModels = [];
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
          sessionKey: this.sessionKey ?? sessionId,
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
    this.primaryModel = undefined;
    this.fallbackModels = [];
    this.pinnedL0 = undefined;
    this.pinnedZoneB = undefined;
  }
}

export const LEDGER_SEARCH_SNIPPET_MAX_CHARS = 200;
export const LEDGER_DRILLDOWN_MAX_BYTES = 4_096;

function makeCompactToolJsonResult<TDetails = unknown>(
  data: unknown,
  details?: TDetails,
): { content: Array<{ type: "text"; text: string }>; details: TDetails } {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data),
      },
    ],
    details: (details ?? data) as TDetails,
  };
}

function buildLedgerSessionSnippet(
  summary: string | null,
  transcriptJsonl: string,
  maxChars: number = LEDGER_SEARCH_SNIPPET_MAX_CHARS,
): string {
  const source = (summary?.trim() || transcriptJsonl.replace(/\s+/g, " ").trim()) ?? "";
  if (source.length <= maxChars) {
    return source;
  }
  return `${source.slice(0, Math.max(0, maxChars - 1))}…`;
}

function sliceUtf8ToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) {
    return "";
  }
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = value.slice(0, mid);
    if (Buffer.byteLength(slice, "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let out = value.slice(0, lo);
  // Avoid leaving a dangling high surrogate at the cut boundary
  if (out.length > 0) {
    const lastCode = out.charCodeAt(out.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      out = out.slice(0, -1);
    }
  }
  return out;
}

function capLedgerDrilldownPayload(
  session: L3Session | null,
  maxBytes: number = LEDGER_DRILLDOWN_MAX_BYTES,
):
  | L3Session
  | {
      id: string;
      channel: string | null;
      summary: string | null;
      transcriptJsonl: string;
      createdAt: string;
      truncated: true;
      originalTranscriptBytes: number;
    }
  | null {
  if (!session) {
    return null;
  }
  if (Buffer.byteLength(JSON.stringify(session), "utf8") <= maxBytes) {
    return session;
  }

  const originalTranscriptBytes = Buffer.byteLength(session.transcriptJsonl, "utf8");
  const marker = "\n...[truncated to 4KB]";
  const build = (transcriptSlice: string, summary: string | null) => ({
    id: session.id,
    channel: session.channel,
    summary,
    transcriptJsonl: `${transcriptSlice}${marker}`,
    createdAt: session.createdAt,
    truncated: true as const,
    originalTranscriptBytes,
  });

  const safeSummary =
    session.summary &&
    Buffer.byteLength(JSON.stringify(build("", session.summary)), "utf8") > maxBytes
      ? `${sliceUtf8ToBytes(session.summary, 256)}…`
      : session.summary;

  const overheadBytes = Buffer.byteLength(JSON.stringify(build("", safeSummary)), "utf8");
  const availableBytes = Math.max(0, maxBytes - overheadBytes);
  let lo = 0;
  let hi = session.transcriptJsonl.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = session.transcriptJsonl.slice(0, mid);
    if (Buffer.byteLength(JSON.stringify(build(candidate, safeSummary)), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // If availableBytes was too tight, ensure valid surrogate cut
  let sliced = availableBytes > 0 ? session.transcriptJsonl.slice(0, lo) : "";
  if (sliced.length > 0) {
    const lastCode = sliced.charCodeAt(sliced.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      sliced = sliced.slice(0, -1);
    }
  }
  return build(sliced, safeSummary);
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

export const TASK_BODY_MAX_CHARS = 8_000;
export const WORKER_COMPLETION_BATCH_PER_TASK_MAX_CHARS = 4_000;
export const WORKER_COMPLETION_BATCH_MAX_CHARS = 16_000;
const PENDING_WORKER_UPDATE_MAX_CHARS = 2_000;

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
  "ledger",
  "dream_status",
  "inspect_worker",
  "worktree",
]);

export const WORKER_CALLBACK_PROMPT_MAX_BYTES = 65_536;
export const WORKER_CALLBACK_STDERR_MAX_CHARS = 4_000;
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
    Type.Literal("ego"),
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
        description: "Default 'auto' (pool). Pin only if asked.",
      },
    ),
  ),
  goal: Type.String(),
  instructions: Type.String(),
  cwd: Type.Optional(Type.String()),
  repoRoot: Type.Optional(Type.String()),
  branchBase: Type.Optional(Type.String()),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
  sednaSessionId: Type.Optional(Type.String()),
  sednaSpace: Type.Optional(Type.String()),
  command: Type.Optional(Type.String({ description: "headless execFile" })),
  args: Type.Optional(Type.Array(Type.String())),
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

function capCallbackText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return { text: trimmed, truncated: false };
  }
  return { text: truncateMiddle(trimmed, maxChars), truncated: true };
}

/**
 * Content fingerprint for `inspect_worker` change detection: the query mode/key,
 * the number of recent events, and the output snippet.
 */
function inspectFingerprint(
  snapshot: {
    recentEvents: readonly unknown[];
    outputTail?: string;
    outputMeta?: { mode?: string };
  },
  queryKey = "tail",
): string {
  return `${queryKey}:${snapshot.recentEvents.length}:${snapshot.outputTail ?? ""}`;
}

function buildInspectDrilldownQuery(params: {
  tailLines?: number;
  head?: number;
  range?: { startLine: number; endLine: number };
  grep?: string;
}): {
  explicit: boolean;
  queryKey: string;
  arg: number | WorkerInspectQuery;
} {
  const grep = typeof params.grep === "string" ? params.grep.trim() : undefined;
  const hasGrep = Boolean(grep && grep.length > 0);
  const hasRange =
    params.range !== undefined &&
    Number.isFinite(params.range.startLine) &&
    Number.isFinite(params.range.endLine);
  const hasHead = params.head !== undefined && Number.isFinite(params.head);

  if (!hasGrep && !hasRange && !hasHead) {
    return {
      explicit: false,
      queryKey: "tail",
      arg: params.tailLines ?? 30,
    };
  }

  const query: WorkerInspectQuery = {
    ...(params.tailLines !== undefined
      ? { tailLines: Math.max(1, Math.floor(params.tailLines)) }
      : {}),
    ...(hasHead ? { head: Math.max(1, Math.floor(params.head as number)) } : {}),
    ...(hasRange
      ? {
          range: {
            startLine: Math.max(1, Math.floor((params.range as { startLine: number }).startLine)),
            endLine: Math.max(1, Math.floor((params.range as { endLine: number }).endLine)),
          },
        }
      : {}),
    ...(hasGrep ? { grep } : {}),
  };

  const queryKey = hasGrep
    ? `grep:${grep}`
    : hasRange
      ? `range:${query.range?.startLine}-${query.range?.endLine}`
      : `head:${query.head}`;

  return {
    explicit: true,
    queryKey,
    arg: query,
  };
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
  const trimmedEvidence = u.evidence?.trim();
  const cappedStderr =
    u.outcome === "failed" && u.stderr?.trim()
      ? capCallbackText(u.stderr, WORKER_CALLBACK_STDERR_MAX_CHARS)
      : undefined;
  return {
    summaryText: u.summary.trim() || u.outcome,
    evidenceText: trimmedEvidence && trimmedEvidence.length > 0 ? trimmedEvidence : undefined,
    stderrText: cappedStderr?.text,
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
    droppedNotice: Boolean(cappedStderr?.truncated),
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
  const fieldLabelBytes =
    field === "evidenceText"
      ? utf8Bytes("\n- Evidence:\n")
      : field === "stderrText"
        ? utf8Bytes("\n- Stderr:\n")
        : 0;
  const available = budget - baseBytes - fieldLabelBytes;
  if (available <= 0) {
    return false;
  }
  if ((field === "evidenceText" || field === "stderrText") && available < 16) {
    return false;
  }
  const candidate =
    field === "evidenceText" || field === "stderrText"
      ? truncateMiddle(original, { maxChars: available, maxBytes: available })
      : truncateUtf8Safe(original, available);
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
  const budgetKb = Math.round(WORKER_CALLBACK_PROMPT_MAX_BYTES / 1024);
  const truncationNotice =
    orderedUpdates.length === 1
      ? `[提示：回调总内容超过 ${budgetKb}KB 预算，部分详情已按优先级裁剪；如需查看完整内容请调用 inspect_worker("${primaryRef}") 下钻。]`
      : `[提示：回调总内容超过 ${budgetKb}KB 预算，部分详情已按优先级裁剪；如需查看完整内容请调用 inspect_worker("${primaryRef}") 等按 taskId 下钻。]`;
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

export interface FormatDreamApprovalCardInput {
  record: DreamRunRecord;
  latestDiff: DreamDiffSummary | null;
  pendingProposals: readonly L0Proposal[];
  reason?: string;
  createdAt?: string;
}

/**
 * Formats a Dreaming completion / approval card with additions, removals,
 * optional error info, and interactive CardAction commands (matching CardActionSchema).
 */
export function formatDreamApprovalCard(input: FormatDreamApprovalCardInput): LayeredCard {
  const { record, latestDiff, pendingProposals } = input;
  const now = input.createdAt ?? new Date().toISOString();
  const patch = latestDiff?.patch ?? null;
  const zoneBBytes = latestDiff?.zoneBBytes ?? record.zoneBBytes;
  const headerParts = [`状态: ${record.status}`, `日期: ${record.runDate}`];
  if (typeof zoneBBytes === "number") {
    headerParts.push(`Zone B: ${zoneBBytes} B`);
  }
  if (input.reason) {
    headerParts.push(`原因: ${input.reason}`);
  }
  const lines: string[] = [headerParts.join(" · ")];

  const slotUpdates = patch?.upsertSlots ?? [];
  const topicUpdates = patch?.upsertTopics ?? [];
  const patchL0Proposals = patch?.l0Proposals ?? [];
  const deleteSlots = patch?.deleteSlots ?? [];
  const archiveTopics = patch?.archiveTopics ?? [];
  const pruneNarrativeIds = patch?.pruneNarrativeIds ?? [];

  const hasAdditions =
    slotUpdates.length > 0 ||
    topicUpdates.length > 0 ||
    pendingProposals.length > 0 ||
    patchL0Proposals.length > 0;
  const hasRemovals =
    deleteSlots.length > 0 || archiveTopics.length > 0 || pruneNarrativeIds.length > 0;
  const hasAppliedChanges =
    slotUpdates.length +
      deleteSlots.length +
      topicUpdates.length +
      archiveTopics.length +
      pruneNarrativeIds.length >
    0;

  if (hasAdditions) {
    lines.push("", "➕ 加入 / 更新：");
    for (const slot of slotUpdates.slice(0, 6)) {
      lines.push(`- ${slot.key} = ${slot.value}`);
    }
    if (slotUpdates.length > 6) {
      lines.push(`- … 其余 ${slotUpdates.length - 6} 条 slot 更新`);
    }
    for (const topic of topicUpdates.slice(0, 6)) {
      const summary = topic.summary.trim().slice(0, 80);
      lines.push(`- ${topic.title || topic.slug} (${summary})`);
    }
    if (topicUpdates.length > 6) {
      lines.push(`- … 其余 ${topicUpdates.length - 6} 条 topic 更新`);
    }
    if (pendingProposals.length > 0) {
      lines.push(`待审批 L0 提议: ${pendingProposals.length} 条`);
      for (const prop of pendingProposals.slice(0, 3)) {
        const shortRationale = prop.rationale.trim().slice(0, 120);
        lines.push(
          `- [${prop.id}] ${prop.targetFile}: ${prop.proposedAddition} (${shortRationale})`,
        );
        lines.push(`  /dream approve ${prop.id} | /dream reject ${prop.id}`);
      }
    } else if (patchL0Proposals.length > 0) {
      for (const prop of patchL0Proposals.slice(0, 3)) {
        const shortRationale = prop.rationale.trim().slice(0, 120);
        lines.push(`- ${prop.targetFile}: ${prop.proposedAddition} (${shortRationale})`);
      }
    }
  }

  if (hasRemovals) {
    lines.push("", "➖ 减少 / 清理：");
    if (deleteSlots.length > 0) {
      const shown = deleteSlots.slice(0, 6).join(", ");
      const more = deleteSlots.length > 6 ? `… (+${deleteSlots.length - 6})` : "";
      lines.push(`- 删除 slot (${deleteSlots.length}): ${shown}${more}`);
    }
    if (archiveTopics.length > 0) {
      const shown = archiveTopics.slice(0, 6).join(", ");
      const more = archiveTopics.length > 6 ? `… (+${archiveTopics.length - 6})` : "";
      lines.push(`- 归档 topic (${archiveTopics.length}): ${shown}${more}`);
    }
    if (pruneNarrativeIds.length > 0) {
      const shortIds = pruneNarrativeIds.slice(0, 5).map((id) => id.slice(0, 8));
      const more = pruneNarrativeIds.length > 5 ? `… (+${pruneNarrativeIds.length - 5})` : "";
      lines.push(
        `- 清理 narrative (${pruneNarrativeIds.length} 条): ${shortIds.join(", ")}${more}`,
      );
    }
  }

  if (!hasAdditions && !hasRemovals && !record.error) {
    lines.push("", "本次无新增或删减项。");
  }

  if (record.error) {
    lines.push("", `错误: ${record.error}`);
  }

  const actions: CardAction[] = [];
  for (const prop of pendingProposals.slice(0, 2)) {
    actions.push(
      {
        id: `dream-approve-${prop.id.slice(0, 8)}`,
        label: `批准 L0 (${prop.id.slice(0, 6)})`,
        command: `/dream approve ${prop.id}`,
      },
      {
        id: `dream-reject-${prop.id.slice(0, 8)}`,
        label: `拒绝 L0 (${prop.id.slice(0, 6)})`,
        command: `/dream reject ${prop.id}`,
      },
    );
  }
  if (hasAppliedChanges) {
    actions.push({
      id: `dream-rollback-${record.id.slice(0, 8)}`,
      label: "回滚本次 Dreaming",
      command: "/dream rollback",
    });
  }
  actions.push({
    id: `dream-diff-${record.id.slice(0, 8)}`,
    label: "查看完整 Diff",
    command: "/dream diff",
  });

  const isFailure = Boolean(
    record.error || record.status === "failed" || record.status === "rejected",
  );
  const title = isFailure
    ? `Dreaming ${record.status}`
    : pendingProposals.length > 0
      ? `Dreaming 审批 · 待确认 ${pendingProposals.length} 条 L0 提议`
      : "Dreaming 记忆整理报告";

  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "memory",
    title,
    body: lines.join("\n"),
    provenance: [],
    actions,
    createdAt: now,
  });
}

export class ThinRouter {
  readonly memory: MemoryStore;
  readonly supervisor?: TaskSupervisor;
  readonly calm: CalmGuard;
  readonly cascadeRouter?: CascadeRouter;
  private readonly backend: RouterModelBackend;
  private readonly reminders?: ReminderController;
  private l0Snapshot: L0CoreResult;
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
  private readonly enablePtc: boolean;
  private readonly vaultAllowLocalOnly: boolean;
  private readonly ptcOptions?: PtcSandboxOptions;
  private readonly ptcSessions: PersistentPtcSessionManager;
  private readonly ptcRegistry: PtcNamespaceRegistry;
  private ptcProvenanceSink?: (items: readonly MemoryProvenance[]) => void;
  private readonly alwaysSurfaceDreamCard: boolean;
  private sessionId: string;
  private asyncDeliveryEpoch = 0;
  private pinnedZoneB: RenderDreamedZoneBResult;
  private pendingMemoryRefresh = false;
  private activeTurnCount = 0;
  private turnQueue: Promise<unknown> = Promise.resolve();
  private turnUsedMemoryRecall = false;
  private turnToolCalls = 0;
  private inWorkerCallback = false;
  private cachedPromptPrefixKey?: string;
  private cachedPromptPrefixSha256?: string;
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
  private readonly drilldownCountByTurn = new Map<string, { turn: number; count: number }>();

  constructor(options: ThinRouterOptions) {
    this.memory = options.memory;
    this.supervisor = options.supervisor;
    this.reminders = options.reminders;
    this.cascadeRouter = options.cascadeRouter;
    this.calm =
      options.calmGuard ??
      new CalmGuard({
        ...(options.dailyBudgetUsd !== undefined ? { dailyBudgetUsd: options.dailyBudgetUsd } : {}),
        ...(options.maxToolCallsPerTurn !== undefined
          ? { maxToolCallsPerTurn: options.maxToolCallsPerTurn }
          : {}),
      });
    this.l0Snapshot = options.memory.l0;
    this.onCard = options.onCard;
    this.onActivity = options.onActivity;
    this.onTaskDispatched = options.onTaskDispatched;
    this.onWaveDispatched = options.onWaveDispatched;
    this.writeBudgetTracker = new WriteBudgetTracker(options.maxOnlineWritesPerTurn);
    this.channel = options.channel ?? "router";
    this.dispatchConfirmation = options.dispatchConfirmation ?? {};
    this.completionReport = options.completionReport ?? {};
    this.enablePtc = options.enablePtc ?? true;
    this.vaultAllowLocalOnly = options.vaultAllowLocalOnly ?? false;
    this.ptcOptions = options.ptcOptions;
    this.ptcSessions = new PersistentPtcSessionManager(options.ptcOptions);
    this.ptcRegistry = this.createPtcNamespaceRegistry();
    this.alwaysSurfaceDreamCard = options.alwaysSurfaceDreamCard ?? false;
    this.sessionId = options.sessionId ?? `router-${randomUUID().slice(0, 8)}`;
    this.pinnedZoneB = options.memory.renderZoneB(undefined, { sessionId: this.sessionId });
    this.backend =
      options.backend ??
      new PiRouterModelBackend({
        cwd: options.cwd,
        sessionDir: options.sessionDir,
        persistSession: options.persistSession,
        memory: options.memory,
        sessionKey: this.sessionId,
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
    this.ptcSessions.disposeSession(this.sessionId);
    if (this.backend instanceof PiRouterModelBackend) {
      await this.backend.resetSession();
    }
    this.asyncDeliveryEpoch += 1;
    this.sessionId = `router-${randomUUID().slice(0, 8)}`;
    if (this.backend instanceof PiRouterModelBackend) {
      this.backend.setSessionKey(this.sessionId);
    }
    this.pinnedZoneB = this.memory.renderZoneB(undefined, { sessionId: this.sessionId });
    this.pendingMemoryRefresh = false;
    this.cachedPromptPrefixKey = undefined;
    this.cachedPromptPrefixSha256 = undefined;
  }

  hasPendingMemoryRefresh(): boolean {
    return this.pendingMemoryRefresh;
  }

  /**
   * Refreshes the cached L0 static core snapshot from `this.memory.l0` and
   * updates the active backend's pinned L0 prefix (e.g. after `/dream approve`).
   */
  refreshL0Snapshot(): void {
    this.l0Snapshot = this.memory.l0;
    if (this.backend instanceof PiRouterModelBackend) {
      this.backend.setPinnedL0(this.l0Snapshot);
    }
  }

  /**
   * Refreshes the pinned Zone B snapshot when a Dreaming update is pending and
   * no turn is actively running. Preserves KV-cache stability mid-session.
   */
  refreshMemorySnapshotIfIdle(): boolean {
    if (!this.pendingMemoryRefresh || this.activeTurnCount > 0) {
      return false;
    }
    const nextZoneB = this.memory.renderZoneB(undefined, { sessionId: this.sessionId });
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
   * diff & approval card on errors, pending L0 proposals, or when alwaysSurface is enabled.
   */
  notifyDreamCompleted(
    record: DreamRunRecord,
    options?: { alwaysSurface?: boolean },
  ): DreamCompletionResult {
    if (record.status === "completed") {
      this.pendingMemoryRefresh = true;
      void this.memory.l1.backfillEmbeddings(100).catch(() => {});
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

    const shouldSurface = Boolean(
      options?.alwaysSurface || this.alwaysSurfaceDreamCard || decision.surface,
    );
    if (!shouldSurface) {
      return {
        pendingMemoryRefresh: this.pendingMemoryRefresh,
        shouldSurface: false,
        pendingL0ProposalCount,
      };
    }

    const rawDiff = record.status === "completed" ? this.memory.dream.getLatestDiff() : null;
    const latestDiff = rawDiff && (rawDiff.runId === record.id || rawDiff.patch) ? rawDiff : null;

    const card = formatDreamApprovalCard({
      record,
      latestDiff,
      pendingProposals,
      reason: decision.reason,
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
    const updateSummary = (finalReason ?? nextReason ?? outcome)
      .trim()
      .slice(0, PENDING_WORKER_UPDATE_MAX_CHARS);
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
    this.ptcSessions.disposeAll();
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

  private getPromptPrefixSha256(systemPrompt: string): string {
    if (this.cachedPromptPrefixKey === systemPrompt && this.cachedPromptPrefixSha256) {
      return this.cachedPromptPrefixSha256;
    }
    const sha = createHash("sha256").update(systemPrompt, "utf8").digest("hex");
    this.cachedPromptPrefixKey = systemPrompt;
    this.cachedPromptPrefixSha256 = sha;
    return sha;
  }

  private recordTurnTelemetrySpan(input: {
    traceId: string;
    operation: TelemetryOperation;
    status: TelemetrySpanStatus;
    latencyMs: number;
    promptPrefixSha256: string;
    provider?: string;
    telemetry?: TelemetrySummary;
    createdAt: string;
    meta?: Record<string, unknown>;
  }): void {
    try {
      const t = input.telemetry;
      const inputTokens = t?.inputTokens ?? 0;
      const outputTokens = t?.outputTokens ?? 0;
      const cacheReadTokens = t?.cacheReadTokens ?? 0;
      const cacheWriteTokens = t?.cacheWriteTokens ?? 0;
      const thinkingTokens = t?.thinkingTokens ?? 0;
      const costUsd =
        t?.costUsd ??
        computeUsageCostUsd(t?.model, {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          thinkingTokens,
        }) ??
        0;
      this.memory.telemetry.recordSpan({
        spanId: randomUUID(),
        traceId: input.traceId,
        operation: input.operation,
        ...(input.provider ? { provider: input.provider } : {}),
        ...(t?.model ? { model: t.model } : {}),
        ...(t?.thinkingLevel ? { thinkingLevel: t.thinkingLevel } : {}),
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        thinkingTokens,
        costUsd,
        latencyMs: t?.durationMs ?? input.latencyMs,
        promptPrefixSha256: input.promptPrefixSha256,
        status: input.status,
        ...(input.meta ? { metaJson: JSON.stringify(input.meta) } : {}),
        createdAt: input.createdAt,
      });
    } catch (err) {
      console.warn(`[router] Failed to persist telemetry span: ${formatSafeErrorReason(err)}`);
    }
  }

  /**
   * Creates the lean Router toolset registered with Pi `createAgentSession`.
   */
  private createPtcReadBindings() {
    const pushProv = (items: readonly MemoryProvenance[]): void => {
      this.ptcProvenanceSink?.(items);
    };
    return {
      memory_recall: async (query: unknown, opts?: unknown) => {
        this.turnUsedMemoryRecall = true;
        const q = typeof query === "string" ? query : "";
        const optObj =
          opts && typeof opts === "object"
            ? (opts as { limit?: unknown; slotPrefix?: unknown })
            : undefined;
        const result = await this.memory.l1.recallHybrid(q, {
          limit: typeof optObj?.limit === "number" ? optObj.limit : undefined,
          slotPrefix: typeof optObj?.slotPrefix === "string" ? optObj.slotPrefix : undefined,
        });
        pushProv(result.provenance);
        return {
          slots: result.slots,
          topics: result.topics,
          narratives: result.narratives,
          provenance: result.provenance,
        };
      },
      graph_query: (nameOrId: unknown, opts?: unknown) => {
        const key = typeof nameOrId === "string" ? nameOrId : "";
        const optObj =
          opts && typeof opts === "object"
            ? (opts as { asOf?: unknown; hops?: unknown })
            : undefined;
        const hops = optObj?.hops === 2 ? 2 : optObj?.hops === 1 ? 1 : undefined;
        const result = this.memory.graph.queryEntity(key, {
          asOf: typeof optObj?.asOf === "string" ? optObj.asOf : undefined,
          hops,
        });
        if (result) {
          pushProv([
            MemoryProvenanceSchema.parse({
              layer: "L1_GRAPH",
              refId: result.entity.id,
              label: result.entity.name,
              timestamp: result.entity.updatedAt,
            }),
          ]);
        }
        return result;
      },
      obelisk_search: async (query: unknown, opts?: unknown) => {
        const q = typeof query === "string" ? query : "";
        const limit =
          typeof opts === "number"
            ? opts
            : opts &&
                typeof opts === "object" &&
                typeof (opts as { limit?: unknown }).limit === "number"
              ? (opts as { limit: number }).limit
              : undefined;
        const result = await this.memory.obelisk.search(q, limit);
        pushProv(result.provenance);
        return result;
      },
      ledger_search: (query: unknown, limit?: unknown) => {
        const q = typeof query === "string" ? query : "";
        const safeLimit = typeof limit === "number" ? limit : undefined;
        const sessions = this.memory.l3.searchSessions(q, safeLimit);
        pushProv(
          sessions.map((s) =>
            MemoryProvenanceSchema.parse({
              layer: "L3_LEDGER",
              refId: s.id,
              label: s.summary ?? s.id,
              timestamp: s.createdAt,
            }),
          ),
        );
        return sessions;
      },
      ledger_drilldown: (sessionId: unknown) => {
        if (typeof sessionId !== "string" || sessionId.length === 0) {
          return null;
        }
        const session = this.memory.l3.drilldown(sessionId);
        if (session) {
          pushProv([
            MemoryProvenanceSchema.parse({
              layer: "L3_LEDGER",
              refId: session.id,
              label: session.summary ?? session.id,
              timestamp: session.createdAt,
            }),
          ]);
        }
        return session;
      },
      ledger_failures: (query?: unknown, limit?: unknown) =>
        this.memory.l3.searchFailures(String(query ?? ""), typeof limit === "number" ? limit : 20),
      ledger_file_trails: (filter?: unknown) =>
        this.memory.l3.listFileTrails(
          typeof filter === "object" && filter !== null && !Array.isArray(filter)
            ? (filter as {
                path?: string;
                taskId?: string;
                sessionId?: string;
                limit?: number;
              })
            : undefined,
        ),
      tasks_list: () => {
        if (!this.supervisor) {
          return [];
        }
        return this.supervisor.listTasks();
      },
      tasks_inspect: async (taskId: unknown, opts?: unknown) => {
        if (!this.supervisor) {
          return { error: "TaskSupervisor is not configured on ThinRouter" };
        }
        if (typeof taskId !== "string" || taskId.trim().length === 0) {
          return { error: "taskId must be a non-empty string" };
        }
        try {
          const parsedId = parseAgentRef(taskId);
          let arg: number | WorkerInspectQuery = 30;
          if (typeof opts === "number" && Number.isFinite(opts)) {
            arg = opts;
          } else if (opts && typeof opts === "object") {
            arg = buildInspectDrilldownQuery(
              opts as {
                tailLines?: number;
                head?: number;
                range?: { startLine: number; endLine: number };
                grep?: string;
              },
            ).arg;
          }
          return await this.supervisor.inspectTask(parsedId, arg);
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      },
      worktrees_list: async (repoRoot?: unknown) => {
        if (!this.supervisor) {
          return [];
        }
        const safeRepoRoot = typeof repoRoot === "string" ? repoRoot : undefined;
        const all = await this.supervisor.listWorktrees(safeRepoRoot);
        return all.map((wt) => ({
          ...(wt.taskId ? { taskId: wt.taskId } : {}),
          repoRoot: wt.repoRoot,
          worktreePath: wt.worktreePath,
          ...(wt.branch ? { branch: wt.branch } : {}),
          state: wt.state,
          dirty: wt.dirty,
          aheadCount: wt.aheadCount,
          changedFilesCount: wt.changedFilesCount,
        }));
      },
      reminders_list: (opts?: unknown) => {
        if (!this.reminders) {
          return [];
        }
        const includeDisabled =
          opts &&
          typeof opts === "object" &&
          typeof (opts as { includeDisabled?: unknown }).includeDisabled === "boolean"
            ? (opts as { includeDisabled: boolean }).includeDisabled
            : undefined;
        return this.reminders.listReminders({ includeDisabled });
      },
    };
  }

  private createPtcNamespaceRegistry(): PtcNamespaceRegistry {
    const flat = this.createPtcReadBindings();
    const pushProv = (items: readonly MemoryProvenance[]): void => {
      this.ptcProvenanceSink?.(items);
    };
    const registry = new PtcNamespaceRegistry();

    registry.registerNamespace({
      namespace: "memory",
      description: "L1 hybrid memory recall & Obelisk archive search (read-only)",
      methods: [
        {
          name: "recall",
          signature:
            "recall(query: string, opts?: { limit?: number; slotPrefix?: string }): Promise<object>",
          description: "Recall L1 slots, topics, narratives, and provenance",
          handler: flat.memory_recall,
        },
        {
          name: "obelisk_search",
          signature:
            "obelisk_search(query: string, opts?: number | { limit?: number }): Promise<object>",
          description: "Search Obelisk L3 archive",
          handler: flat.obelisk_search,
        },
      ],
    });

    registry.registerNamespace({
      namespace: "graph",
      description: "Bi-temporal L1 context graph with PPR retrieval (read-only)",
      methods: [
        {
          name: "query",
          signature:
            "query(nameOrId: string, opts?: { asOf?: string; hops?: 1 | 2 }): object | null",
          description: "Query entity and adjacent fact edges",
          handler: flat.graph_query,
        },
        {
          name: "search",
          signature:
            "search(queryText: string, opts?: { limit?: number; asOf?: string }): object[]",
          description: "Personalized PageRank search over valid fact edges",
          handler: (queryText: unknown, opts?: unknown) => {
            const q = typeof queryText === "string" ? queryText : "";
            const optObj =
              opts && typeof opts === "object"
                ? (opts as { limit?: unknown; asOf?: unknown })
                : undefined;
            const hits = this.memory.graph.searchPpr(q, {
              limit: typeof optObj?.limit === "number" ? optObj.limit : undefined,
              asOf: typeof optObj?.asOf === "string" ? optObj.asOf : undefined,
            });
            pushProv(hits.map((h) => h.provenance));
            return hits;
          },
        },
        {
          name: "history",
          signature: "history(nameOrId: string): object | null",
          description: "List full bi-temporal edge history for an entity",
          handler: (nameOrId: unknown) => {
            const key = typeof nameOrId === "string" ? nameOrId : "";
            const result = this.memory.graph.listHistoryForEntity(key);
            if (result) {
              pushProv([
                MemoryProvenanceSchema.parse({
                  layer: "L1_GRAPH",
                  refId: result.entity.id,
                  label: result.entity.name,
                  timestamp: result.entity.updatedAt,
                }),
              ]);
            }
            return result;
          },
        },
      ],
    });

    registry.registerNamespace({
      namespace: "ledger",
      description: "L3 lossless ledger sessions, failures & file trails (read-only)",
      methods: [
        {
          name: "search",
          signature: "search(query: string, limit?: number): object[]",
          handler: flat.ledger_search,
        },
        {
          name: "drilldown",
          signature: "drilldown(sessionId: string): object | null",
          handler: flat.ledger_drilldown,
        },
        {
          name: "failures",
          signature: "failures(query?: string, limit?: number): object[]",
          handler: flat.ledger_failures,
        },
        {
          name: "file_trails",
          signature:
            "file_trails(filter?: { path?: string; taskId?: string; sessionId?: string; limit?: number }): object[]",
          handler: flat.ledger_file_trails,
        },
      ],
    });

    registry.registerNamespace({
      namespace: "tasks",
      description: "Supervisor tasks & git worktrees (read-only)",
      methods: [
        {
          name: "list",
          signature: "list(): object[]",
          handler: flat.tasks_list,
        },
        {
          name: "inspect",
          signature: "inspect(taskId: string, opts?: number | object): Promise<object>",
          handler: flat.tasks_inspect,
        },
        {
          name: "worktrees",
          signature: "worktrees(repoRoot?: string): Promise<object[]>",
          handler: flat.worktrees_list,
        },
      ],
    });

    registry.registerNamespace({
      namespace: "reminders",
      description: "Scheduled reminders (read-only)",
      methods: [
        {
          name: "list",
          signature: "list(opts?: { includeDisabled?: boolean }): object[]",
          handler: flat.reminders_list,
        },
      ],
    });

    registry.registerNamespace({
      namespace: "recipes",
      description: "Procedural recipes learned from past tasks (read-only)",
      methods: [
        {
          name: "match",
          signature:
            "match(query: string, opts?: { workerKind?: string; status?: 'candidate' | 'verified' | 'deprecated' | 'all'; limit?: number }): object[]",
          description: "Match procedural recipes by query and optional worker kind or status",
          handler: (query: unknown, opts?: unknown) => {
            const q = typeof query === "string" ? query : "";
            const optObj =
              opts && typeof opts === "object" && !Array.isArray(opts)
                ? (opts as { workerKind?: unknown; status?: unknown; limit?: unknown })
                : undefined;
            const rawStatus = optObj?.status;
            let status: "candidate" | "verified" | "deprecated" | "all" | undefined;
            if (rawStatus !== undefined) {
              if (
                rawStatus === "candidate" ||
                rawStatus === "verified" ||
                rawStatus === "deprecated" ||
                rawStatus === "all"
              ) {
                status = rawStatus;
              } else {
                throw new Error(
                  `Invalid recipe status "${String(rawStatus)}"; expected candidate, verified, deprecated, or all`,
                );
              }
            }
            return this.memory.recipes.matchRecipes(q, {
              ...(typeof optObj?.workerKind === "string" ? { workerKind: optObj.workerKind } : {}),
              ...(status !== undefined ? { status } : {}),
              ...(typeof optObj?.limit === "number" && Number.isFinite(optObj.limit)
                ? { limit: optObj.limit }
                : {}),
            });
          },
        },
        {
          name: "list",
          signature: "list(status?: 'candidate' | 'verified' | 'deprecated'): object[]",
          description: "List procedural recipes optionally filtered by status",
          handler: (status?: unknown) => {
            if (status === undefined || status === null || status === "") {
              return this.memory.recipes.listRecipes();
            }
            if (status === "candidate" || status === "verified" || status === "deprecated") {
              return this.memory.recipes.listRecipes({ status });
            }
            throw new Error(
              `Invalid recipe status "${String(status)}"; expected candidate, verified, or deprecated`,
            );
          },
        },
      ],
    });

    registry.registerNamespace({
      namespace: "skills",
      description: "Active crystallized QuickJS micro-skills (isolated sandbox)",
      methods: [
        {
          name: "list",
          signature:
            "list(): Array<{ slug: string; description: string; inputSchemaJson: string; usageCount: number }>",
          description: "List active crystallized skills",
          handler: () =>
            this.memory.skills.listSkills({ status: "active" }).map((skill) => ({
              slug: skill.slug,
              description: skill.description,
              inputSchemaJson: skill.inputSchemaJson,
              usageCount: skill.usageCount,
            })),
        },
        {
          name: "run",
          signature:
            "run(slug: string, input?: unknown): Promise<{ ok?: boolean; slug: string; output?: unknown; error?: string }>",
          description: "Execute an active crystallized skill in an isolated QuickJS sandbox",
          handler: async (slug: unknown, input?: unknown) => {
            const slugStr = String(slug);
            const skill = this.memory.skills.getSkill(slugStr);
            if (skill?.status !== "active") {
              return { error: "skill_not_active", slug: slugStr };
            }

            let serializedInput: string;
            try {
              const rawJson = input === undefined ? "undefined" : JSON.stringify(input);
              serializedInput =
                rawJson === undefined
                  ? "undefined"
                  : rawJson.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
            } catch (err) {
              return {
                ok: false,
                slug: skill.slug,
                output: undefined,
                error: err instanceof Error ? err.message : "Failed to serialize skill input",
              };
            }

            const res = await runPtcCode(
              `const input = ${serializedInput};\n${skill.jsCode}`,
              {},
              {
                timeoutMs: 5_000,
                memoryLimitBytes: 32 * 1024 * 1024,
              },
            );

            if (res.ok) {
              try {
                this.memory.skills.recordUsage(skill.slug);
              } catch {
                // Non-fatal: usage tracking must never break skill execution
              }
            }

            return {
              ok: res.ok,
              slug: skill.slug,
              output: res.value,
              ...(res.error !== undefined ? { error: res.error } : {}),
            };
          },
        },
      ],
    });

    registry.registerNamespace({
      namespace: "vault",
      description:
        "Read-only L3 Personal Vault (browser history/bookmarks, QQ messages, notes, exports). Privacy-gated: cloud models never receive local_only_sensitive text.",
      methods: [
        {
          name: "search",
          signature:
            "search(query: string, opts?: { domain?: string; sourceId?: string; since?: string; limit?: number }): Promise<{ hits: Array<{ itemId: string; sourceId: string; domain: string; title: string; snippet: string; sourceUri?: string; occurredAt: string; score: number }>; redactedLocalOnlyCount: number; privacyNote?: string }>",
          description: "Search L3 Personal Vault with privacy-tier enforcement",
          handler: async (query: unknown, opts?: unknown) => {
            const q = String(query ?? "").trim();
            if (!q) {
              return { hits: [], redactedLocalOnlyCount: 0 };
            }
            const o = (opts && typeof opts === "object" ? opts : {}) as Record<string, unknown>;
            const parsedDomain =
              typeof o.domain === "string" ? VaultDomainSchema.safeParse(o.domain) : null;
            const domain: VaultDomain | undefined = parsedDomain?.success
              ? parsedDomain.data
              : undefined;
            const maxPrivacyTier = this.vaultAllowLocalOnly
              ? "local_only_sensitive"
              : "personal_cloud_ok";
            const result = await this.memory.vault.search(q, {
              domain,
              sourceId: typeof o.sourceId === "string" ? o.sourceId : undefined,
              since: typeof o.since === "string" ? o.since : undefined,
              limit: typeof o.limit === "number" ? Math.min(20, Math.max(1, o.limit)) : 10,
              maxPrivacyTier,
            });
            if (this.ptcProvenanceSink && result.hits.length > 0) {
              this.ptcProvenanceSink(
                result.hits.slice(0, 6).map((hit) =>
                  MemoryProvenanceSchema.parse({
                    layer: "L3_VAULT",
                    refId: hit.itemId,
                    label: `${hit.domain}:${hit.title || hit.sourceId}`.slice(0, 80),
                    score: hit.score,
                    timestamp: hit.occurredAt,
                  }),
                ),
              );
            }
            return {
              hits: result.hits.map((h) => ({
                itemId: h.itemId,
                sourceId: h.sourceId,
                domain: h.domain,
                title: h.title,
                snippet: h.snippet,
                ...(h.sourceUri ? { sourceUri: h.sourceUri } : {}),
                occurredAt: h.occurredAt,
                score: h.score,
              })),
              redactedLocalOnlyCount: result.redactedLocalOnlyCount,
              ...(result.redactedLocalOnlyCount > 0
                ? {
                    privacyNote: `${result.redactedLocalOnlyCount} local_only_sensitive match(es) withheld from cloud model.`,
                  }
                : {}),
            };
          },
        },
        {
          name: "read",
          signature:
            "read(itemId: string, opts?: { offset?: number; maxBytes?: number }): { found: boolean; blocked: boolean; content?: string; title?: string; sourceId?: string; domain?: string; privacyTier?: string; reason?: string; truncated?: boolean }",
          description: "Read a bounded slice of a vault item with privacy-tier enforcement",
          handler: (itemId: unknown, opts?: unknown) => {
            const o = (opts && typeof opts === "object" ? opts : {}) as Record<string, unknown>;
            const maxPrivacyTier = this.vaultAllowLocalOnly
              ? "local_only_sensitive"
              : "personal_cloud_ok";
            const res = this.memory.vault.readItem(String(itemId ?? ""), {
              offset: typeof o.offset === "number" ? o.offset : 0,
              maxBytes: typeof o.maxBytes === "number" ? o.maxBytes : 4096,
              maxPrivacyTier,
            });
            if (!res.found) {
              return { found: false, blocked: false };
            }
            if (res.blocked) {
              return {
                found: true,
                blocked: true,
                privacyTier: res.privacyTier,
                reason: res.reason,
              };
            }
            if (this.ptcProvenanceSink) {
              this.ptcProvenanceSink([
                MemoryProvenanceSchema.parse({
                  layer: "L3_VAULT",
                  refId: res.item.id,
                  label: `${res.item.domain}:${res.item.title || res.item.sourceId}`.slice(0, 80),
                  timestamp: res.item.occurredAt,
                }),
              ]);
            }
            return {
              found: true,
              blocked: false,
              title: res.item.title,
              sourceId: res.item.sourceId,
              domain: res.item.domain,
              privacyTier: res.item.privacyTier,
              content: res.content,
              truncated: res.truncated,
            };
          },
        },
        {
          name: "sources",
          signature:
            "sources(): Array<{ id: string; connectorKind: string; domain: string; defaultPrivacyTier: string; lastSyncedAt?: string; status: string }>",
          description: "List registered Personal Vault sources and sync watermarks",
          handler: () =>
            this.memory.vault.listSources().map((s) => ({
              id: s.id,
              connectorKind: s.connectorKind,
              domain: s.domain,
              defaultPrivacyTier: s.defaultPrivacyTier,
              ...(s.lastSyncedAt ? { lastSyncedAt: s.lastSyncedAt } : {}),
              status: s.status,
            })),
        },
        {
          name: "stats",
          signature:
            "stats(): { totalItems: number; totalChunks: number; totalEmbeddings: number; totalBytes: number; byDomain: Record<string, number>; byPrivacyTier: Record<string, number> }",
          description: "Return metadata-only Personal Vault counts (safe for cloud models)",
          handler: () => {
            const st = this.memory.vault.getStats();
            return {
              totalItems: st.totalItems,
              totalChunks: st.totalChunks,
              totalEmbeddings: st.totalEmbeddings,
              totalBytes: st.totalBytes,
              byDomain: st.byDomain,
              byPrivacyTier: st.byPrivacyTier,
            };
          },
        },
      ],
    });

    registry.registerNamespace({
      namespace: "items",
      description:
        "Persistent project Item spaces (goal, living context.md, imported materials, and verified task deliveries).",
      methods: [
        {
          name: "list",
          signature:
            "list(status?: 'todo' | 'in_progress' | 'completed' | 'archived'): Array<{ slug: string; title: string; goal: string; status: string; deliveriesCount: number; updatedAt: string }>",
          description: "List persistent project Items",
          handler: (status?: unknown) => {
            const st =
              status === "todo" ||
              status === "in_progress" ||
              status === "completed" ||
              status === "archived"
                ? (status as ProjectItemStatus)
                : undefined;
            return this.memory.items.listItems({ status: st }).map((item) => ({
              slug: item.slug,
              title: item.title,
              goal: item.goal,
              status: item.status,
              deliveriesCount: item.deliveries.length,
              updatedAt: item.updatedAt,
            }));
          },
        },
        {
          name: "get",
          signature:
            "get(slug: string): { slug: string; title: string; goal: string; status: string; workspacePath?: string; contextMd: string; materials: unknown[]; deliveries: unknown[] } | null",
          description: "Get full project Item details including living context.md and deliveries",
          handler: (slug: unknown) => {
            const item = this.memory.items.getItem(String(slug ?? ""));
            if (!item) {
              return null;
            }
            return {
              slug: item.slug,
              title: item.title,
              goal: item.goal,
              status: item.status,
              ...(item.workspacePath ? { workspacePath: item.workspacePath } : {}),
              contextMd: item.contextMd,
              materials: item.materials,
              deliveries: item.deliveries,
            };
          },
        },
      ],
    });

    return registry;
  }

  private async runCodeToolExecute(code: string) {
    const maxProvenancePerCall = 20;
    let addedProvenance = 0;
    const seenProvenance = new Set<string>();
    const pushBoundedProvenance = (items: readonly MemoryProvenance[]): void => {
      for (const item of items) {
        if (addedProvenance >= maxProvenancePerCall) {
          return;
        }
        const key = `${item.layer}:${item.refId}`;
        if (seenProvenance.has(key)) {
          continue;
        }
        seenProvenance.add(key);
        this.turnProvenance.push(item);
        addedProvenance += 1;
      }
    };

    const bindings: PtcToolBindings = {
      ...this.createPtcReadBindings(),
      discover: (query?: unknown) =>
        this.ptcRegistry.discover(typeof query === "string" ? query : undefined),
    };

    const prevSink = this.ptcProvenanceSink;
    this.ptcProvenanceSink = pushBoundedProvenance;
    try {
      const result = await this.ptcSessions.runInSession(this.sessionId, code, bindings, {
        ...this.ptcOptions,
        namespaceRegistry: this.ptcRegistry,
      });
      return makeCompactToolJsonResult(result);
    } finally {
      this.ptcProvenanceSink = prevSink;
    }
  }

  createRouterTools(): ToolDefinition[] {
    const memoryRecallTool = defineTool({
      name: "memory_recall",
      label: "Memory Recall",
      description: "Recall L1 slots, topics, and narratives.",
      parameters: Type.Object({
        query: Type.String({ description: "Query or '*' for recent" }),
        limit: Type.Optional(Type.Number()),
        slotPrefix: Type.Optional(Type.String()),
      }),
      execute: async (_toolCallId, params) => {
        this.turnUsedMemoryRecall = true;
        const result = await this.memory.l1.recallHybrid(params.query, {
          limit: params.limit,
          slotPrefix: params.slotPrefix,
        });
        this.turnProvenance.push(...result.provenance);
        // Keep provenance in `details` for card rendering while omitting duplicate array from LLM text.
        return makeCompactToolJsonResult(
          {
            slots: result.slots,
            topics: result.topics,
            narratives: result.narratives,
          },
          {
            slots: result.slots,
            topics: result.topics,
            narratives: result.narratives,
            provenance: result.provenance,
          },
        );
      },
    });

    const memoryWriteTool = defineTool({
      name: "memory_write",
      label: "Memory Write",
      description:
        'Write L1 memory (kind: slot|narrative). ONLY on explicit "记住..."/"remember...".',
      parameters: Type.Object({
        kind: Type.Union([Type.Literal("slot"), Type.Literal("narrative")]),
        key: Type.Optional(Type.String({ description: "For slot" })),
        value: Type.Optional(Type.String({ description: "For slot" })),
        content: Type.Optional(Type.String({ description: "For narrative" })),
        tags: Type.Optional(Type.Array(Type.String())),
        importance: Type.Optional(Type.Number()),
        source: Type.Optional(Type.String()),
      }),
      execute: async (_toolCallId, params) => {
        if (params.kind === "slot") {
          if (
            typeof params.key !== "string" ||
            params.key.length === 0 ||
            typeof params.value !== "string"
          ) {
            return makeCompactToolJsonResult({
              error: "INVALID_PARAMS",
              message: "kind='slot' requires key and value",
            });
          }
        } else if (params.kind === "narrative") {
          if (typeof params.content !== "string" || params.content.length === 0) {
            return makeCompactToolJsonResult({
              error: "INVALID_PARAMS",
              message: "kind='narrative' requires content",
            });
          }
        } else {
          return makeCompactToolJsonResult({
            error: "INVALID_PARAMS",
            message: "kind must be 'slot' or 'narrative'",
          });
        }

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
          if (params.kind === "slot") {
            const slot = this.memory.l1.slots.setSlot(
              params.key as string,
              params.value as string,
              params.source ?? "router",
            );
            this.writeBudgetTracker.consume(1);
            void this.memory.l1.indexSlot(slot).catch(() => {});
            this.turnProvenance.push(
              MemoryProvenanceSchema.parse({
                layer: "L1_SLOT",
                refId: slot.key,
                label: `${slot.key}=${slot.value}`,
                timestamp: slot.updatedAt,
              }),
            );
            return makeCompactToolJsonResult(slot);
          }
          const result = await this.memory.l1.appendNarrativeSmart(
            params.content as string,
            params.tags,
            params.importance,
          );
          this.writeBudgetTracker.consume(1);
          this.turnProvenance.push(
            MemoryProvenanceSchema.parse({
              layer: "L1_NARRATIVE",
              refId: result.entry.id,
              label: result.entry.content.slice(0, 80),
              timestamp: result.entry.createdAt,
            }),
          );
          return makeCompactToolJsonResult({
            ...result.entry,
            action: result.action,
            ...(result.mergedFromId ? { mergedFromId: result.mergedFromId } : {}),
            ...(result.similarity !== undefined
              ? { similarity: Number(result.similarity.toFixed(4)) }
              : {}),
            ...(result.potentialConflicts.length > 0
              ? { potentialConflicts: result.potentialConflicts }
              : {}),
          });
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
            return makeCompactToolJsonResult(payload);
          }
          throw err;
        }
      },
    });

    const dreamStatusTool = defineTool({
      name: "dream_status",
      label: "Dream Status",
      description:
        "Inspect Dreaming status, latest diff, pending L0 proposals, and pending refresh flag.",
      parameters: Type.Object({}),
      execute: async () => {
        const status = this.memory.dream.getStatus();
        const latestDiff = this.memory.dream.getLatestDiff();
        const pendingL0Proposals = this.memory.dream.listPendingL0Proposals();
        return makeCompactToolJsonResult({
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
      description: "Search Obelisk archive with L3 fallback.",
      parameters: Type.Object({
        query: Type.String(),
        limit: Type.Optional(Type.Number()),
      }),
      execute: async (_toolCallId, params) => {
        const result = await this.memory.obelisk.search(params.query, params.limit);
        this.turnProvenance.push(...result.provenance);
        return makeCompactToolJsonResult(result);
      },
    });

    const ledgerTool = defineTool({
      name: "ledger",
      label: "Ledger",
      description: "Query archived L3 sessions (action: search|drilldown).",
      parameters: Type.Object({
        action: Type.Union([Type.Literal("search"), Type.Literal("drilldown")]),
        query: Type.Optional(Type.String({ description: "FTS5 query (''/'*' for recent)" })),
        limit: Type.Optional(Type.Number()),
        sessionId: Type.Optional(Type.String({ description: "For drilldown" })),
      }),
      execute: async (_toolCallId, params) => {
        if (params.action === "search") {
          const sessions = this.memory.l3.searchSessions(params.query ?? "", params.limit);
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
          const compactSessions = sessions.map((s) => ({
            id: s.id,
            channel: s.channel,
            summary: s.summary,
            snippet: buildLedgerSessionSnippet(s.summary, s.transcriptJsonl),
            createdAt: s.createdAt,
          }));
          return makeCompactToolJsonResult(compactSessions);
        }
        if (params.action === "drilldown") {
          if (typeof params.sessionId !== "string" || params.sessionId.length === 0) {
            return makeCompactToolJsonResult({
              error: "INVALID_PARAMS",
              message: "action='drilldown' requires sessionId",
            });
          }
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
          return makeCompactToolJsonResult(capLedgerDrilldownPayload(session));
        }
        return makeCompactToolJsonResult({
          error: "INVALID_PARAMS",
          message: "action must be 'search' or 'drilldown'",
        });
      },
    });

    const dispatchWorkerTool = defineTool({
      name: "dispatch_worker",
      label: "Dispatch Worker",
      description:
        "Dispatch async worker via TaskSupervisor. headless: literal shell cmd only; herdr: default auto (agy -> codex -> devin, tern). NEVER kill/restart pa-daemon.",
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
          return makeCompactToolJsonResult(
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
        return makeCompactToolJsonResult({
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
        "Dispatch 1..20 parallel workers as a wave (wakeMode: all|each, default all; herdr uses tern).",
      parameters: Type.Object({
        goal: Type.Optional(Type.String()),
        wakeMode: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("each")])),
        tasks: Type.Array(DISPATCH_WORKER_PARAMS_SCHEMA, {
          minItems: 1,
          maxItems: 20,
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
        return makeCompactToolJsonResult({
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
      description: "Resume a blocked worker task.",
      parameters: Type.Object({
        taskId: Type.String(),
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
        return makeCompactToolJsonResult(task ?? { taskId, resumed: true });
      },
    });

    const messageWorkerTool = defineTool({
      name: "message_worker",
      label: "Message Worker",
      description: "Send steer/followup message to a worker (answers need_input).",
      parameters: Type.Object({
        taskId: Type.String(),
        text: Type.String(),
        mode: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followup")])),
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
        return makeCompactToolJsonResult(message);
      },
    });

    const inspectWorkerTool = defineTool({
      name: "inspect_worker",
      label: "Inspect Worker",
      description:
        "Inspect worker status/output (<=2KB). Supports tailLines, head, range, or grep.",
      parameters: Type.Object({
        taskId: Type.String(),
        tailLines: Type.Optional(Type.Number({ description: "Default 30" })),
        head: Type.Optional(Type.Number()),
        range: Type.Optional(
          Type.Object({
            startLine: Type.Number(),
            endLine: Type.Number(),
          }),
        ),
        grep: Type.Optional(Type.String()),
      }),
      execute: async (_toolCallId, params) => {
        if (!this.supervisor) {
          throw new Error("TaskSupervisor is not configured on ThinRouter");
        }
        const taskId = parseAgentRef(params.taskId);
        const now = Date.now();
        const drilldown = buildInspectDrilldownQuery(params);
        const stateKey = drilldown.explicit ? `${taskId}:${drilldown.queryKey}` : taskId;
        const prior = this.inspectState.get(stateKey);

        // Layer 1: second identical inspect_worker call for the same taskId/query within one turn.
        if (prior && prior.lastTurn === this.turnCounter) {
          return makeCompactToolJsonResult({
            taskId,
            throttled: true,
            reason: "already_inspected_this_turn",
            message:
              "Already inspected this task in this turn. Reply concisely and wait for the automatic completion push.",
          });
        }

        // Bound distinct explicit drilldowns per task within a single turn to protect Thin Router context.
        if (drilldown.explicit) {
          const turnTracker = this.drilldownCountByTurn.get(taskId);
          const currentCount =
            turnTracker && turnTracker.turn === this.turnCounter ? turnTracker.count : 0;
          if (currentCount >= 3) {
            return makeCompactToolJsonResult({
              taskId,
              throttled: true,
              reason: "drilldown_turn_limit",
              message:
                "Reached max 3 drilldown queries for this task in one turn. Summarize current findings concisely.",
            });
          }
        }

        // Layer 2: cooldown window (< 30s since last identical inspection).
        if (prior && now - prior.lastAt < INSPECT_COOLDOWN_MS) {
          return makeCompactToolJsonResult({
            taskId,
            throttled: true,
            reason: "cooldown",
            retryAfterMs: INSPECT_COOLDOWN_MS - (now - prior.lastAt),
            message:
              "Inspect cooldown active for this task. Wait for the automatic completion push instead of polling.",
          });
        }

        const snapshot = await this.supervisor.inspectTask(taskId, drilldown.arg);

        if (drilldown.explicit) {
          const turnTracker = this.drilldownCountByTurn.get(taskId);
          const nextCount =
            turnTracker && turnTracker.turn === this.turnCounter ? turnTracker.count + 1 : 1;
          this.drilldownCountByTurn.set(taskId, { turn: this.turnCounter, count: nextCount });
        }

        // Layer 3: content fingerprint change detection — omit duplicate outputTail.
        const fingerprint = inspectFingerprint(snapshot, drilldown.queryKey);
        if (prior && prior.lastFingerprint === fingerprint) {
          this.inspectState.set(stateKey, {
            lastTurn: this.turnCounter,
            lastAt: now,
            lastFingerprint: fingerprint,
          });
          return makeCompactToolJsonResult({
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

        this.inspectState.set(stateKey, {
          lastTurn: this.turnCounter,
          lastAt: now,
          lastFingerprint: fingerprint,
        });
        return makeCompactToolJsonResult(snapshot);
      },
    });

    const worktreeTool = defineTool({
      name: "worktree",
      label: "Worktree",
      description: "Manage worker git worktrees (action: list|merge|discard).",
      parameters: Type.Object({
        action: Type.Union([Type.Literal("list"), Type.Literal("merge"), Type.Literal("discard")]),
        repoRoot: Type.Optional(Type.String({ description: "For list" })),
        taskId: Type.Optional(Type.String({ description: "For merge/discard" })),
        strategy: Type.Optional(
          Type.Union([Type.Literal("squash"), Type.Literal("ff-only"), Type.Literal("merge")]),
        ),
        cleanup: Type.Optional(Type.Boolean()),
        force: Type.Optional(Type.Boolean()),
      }),
      execute: async (_toolCallId, params) => {
        if (this.inWorkerCallback && params.action !== "list") {
          return makeCompactToolJsonResult({
            error: "CALLBACK_READ_ONLY",
            message: "Only action='list' is allowed during worker callbacks",
          });
        }
        if (!this.supervisor) {
          throw new Error("TaskSupervisor is not configured on ThinRouter");
        }
        if (params.action === "list") {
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
        }
        if (params.action === "merge" || params.action === "discard") {
          if (typeof params.taskId !== "string" || params.taskId.trim().length === 0) {
            return makeCompactToolJsonResult({
              error: "INVALID_PARAMS",
              message: `action='${params.action}' requires taskId`,
            });
          }
          const taskId = parseAgentRef(params.taskId);
          if (params.action === "merge") {
            const result = await this.supervisor.mergeWorktree(taskId, {
              ...(params.strategy !== undefined ? { strategy: params.strategy } : {}),
              ...(params.cleanup !== undefined ? { cleanup: params.cleanup } : {}),
            });
            return makeCompactToolJsonResult(result);
          }
          const result = await this.supervisor.discardWorktree(taskId, {
            ...(params.force !== undefined ? { force: params.force } : {}),
          });
          return makeCompactToolJsonResult(result);
        }
        return makeCompactToolJsonResult({
          error: "INVALID_PARAMS",
          message: "action must be 'list', 'merge', or 'discard'",
        });
      },
    });

    const tools: ToolDefinition[] = [
      memoryRecallTool,
      memoryWriteTool,
      dreamStatusTool,
      obeliskSearchTool,
      ledgerTool,
      dispatchWorkerTool,
      dispatchBatchTool,
      resumeBlockedTaskTool,
      messageWorkerTool,
      inspectWorkerTool,
      worktreeTool,
    ];

    if (this.reminders) {
      const reminders = this.reminders;

      const reminderTool = defineTool({
        name: "reminder",
        label: "Reminder",
        description: "Manage macOS reminders (action: schedule|list|cancel).",
        parameters: Type.Object({
          action: Type.Union([
            Type.Literal("schedule"),
            Type.Literal("list"),
            Type.Literal("cancel"),
          ]),
          when: Type.Optional(
            Type.String({
              description: "10m|18:30|YYYY-MM-DD HH:MM|once:<ISO>|daily:HH:MM|every:15m|cron",
            }),
          ),
          message: Type.Optional(Type.String()),
          title: Type.Optional(Type.String()),
          name: Type.Optional(Type.String()),
          delivery: Type.Optional(
            Type.Union([Type.Literal("popup"), Type.Literal("notification"), Type.Literal("both")]),
          ),
          snoozeMinutes: Type.Optional(Type.Number()),
          syncFeishu: Type.Optional(Type.Boolean()),
          sound: Type.Optional(Type.String()),
          includeDisabled: Type.Optional(Type.Boolean()),
          idOrName: Type.Optional(Type.String()),
        }),
        execute: async (_toolCallId, params) => {
          if (params.action === "schedule") {
            if (
              typeof params.when !== "string" ||
              params.when.trim().length === 0 ||
              typeof params.message !== "string" ||
              params.message.length === 0
            ) {
              return makeCompactToolJsonResult({
                error: "INVALID_PARAMS",
                message: "action='schedule' requires when and message",
              });
            }
            try {
              const reminder = reminders.createReminder({
                when: params.when,
                message: params.message,
                ...(params.title !== undefined ? { title: params.title } : {}),
                ...(params.name !== undefined ? { name: params.name } : {}),
                ...(params.delivery !== undefined ? { delivery: params.delivery } : {}),
                ...(params.snoozeMinutes !== undefined
                  ? { snoozeMinutes: params.snoozeMinutes }
                  : {}),
                ...(params.syncFeishu !== undefined ? { syncFeishu: params.syncFeishu } : {}),
                ...(params.sound !== undefined ? { sound: params.sound } : {}),
              });
              return makeCompactToolJsonResult(reminder);
            } catch (err) {
              return makeCompactToolJsonResult({
                error: "REMINDER_ERROR",
                message: err instanceof Error ? err.message : String(err),
              });
            }
          }
          if (params.action === "list") {
            return makeCompactToolJsonResult({
              reminders: reminders.listReminders({ includeDisabled: params.includeDisabled }),
            });
          }
          if (params.action === "cancel") {
            if (typeof params.idOrName !== "string" || params.idOrName.trim().length === 0) {
              return makeCompactToolJsonResult({
                error: "INVALID_PARAMS",
                message: "action='cancel' requires idOrName",
              });
            }
            const reminder = reminders.cancelReminder(params.idOrName);
            if (!reminder) {
              return makeCompactToolJsonResult({
                cancelled: false,
                error: `Reminder not found: ${params.idOrName}`,
              });
            }
            return makeCompactToolJsonResult({ cancelled: true, reminder });
          }
          return makeCompactToolJsonResult({
            error: "INVALID_PARAMS",
            message: "action must be 'schedule', 'list', or 'cancel'",
          });
        },
      });

      tools.push(reminderTool);
    }

    if (this.enablePtc) {
      const runCodeTool = defineTool({
        name: "run_code",
        label: "Run Code (PTC Sandbox)",
        description: [
          "Run persistent JS in QuickJS WASM sandbox (globalThis.$state persists; JSON <=4KB).",
          "Flat: memory_recall, graph_query(name,{asOf?,hops?}), obelisk_search, ledger_search/drilldown/failures/file_trails, tasks_list/inspect, worktrees_list, reminders_list.",
          "Progressive: discover(query?) -> .d.ts; use(ns) -> memory|graph|ledger|tasks|reminders.",
        ].join("\n"),
        parameters: Type.Object({
          code: Type.String({
            description: "Async JS body using await tools.<name>(...) returning JSON summary.",
          }),
        }),
        execute: async (_toolCallId, params) => this.runCodeToolExecute(params.code),
      });
      tools.push(runCodeTool);
    }

    const allowedCallbackTools = [...WORKER_CALLBACK_TOOL_NAMES];
    return tools.map((tool) => {
      const originalExecute = tool.execute;
      return {
        ...tool,
        execute: async (...args: Parameters<ToolDefinition["execute"]>) => {
          if (this.inWorkerCallback && !WORKER_CALLBACK_TOOL_NAMES.has(tool.name)) {
            return makeCompactToolJsonResult({
              error: "tool_disabled_during_worker_callback",
              allowedTools: allowedCallbackTools,
            });
          }
          const limitCheck = this.calm.checkToolCallLimit(this.turnToolCalls + 1);
          if (limitCheck.exceeded) {
            return makeCompactToolJsonResult({
              error: "max_tool_calls_per_turn_exceeded",
              limit: limitCheck.limit,
            });
          }
          this.turnToolCalls += 1;
          return originalExecute.apply(tool, args);
        },
      };
    });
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
   * Syncs the attached CascadeRouter's execution mode preset from persisted ProjectItemStore state.
   */
  syncExecutionMode(): ExecutionModePreset | null {
    if (!this.cascadeRouter || typeof this.memory.items?.getExecutionMode !== "function") {
      return null;
    }
    const mode = this.memory.items.getExecutionMode();
    this.cascadeRouter.setMode(mode);
    return mode;
  }

  /**
   * Evaluates adaptive cascade routing after syncing persisted execution mode.
   */
  async evaluateCascadeRoute(
    userMessage: string,
    opts?: {
      taintedByLocalOnly?: boolean;
      hasImages?: boolean;
      isHeartbeat?: boolean;
      isRework?: boolean;
      previousToolCalls?: number;
      retrievedTiers?: PrivacyTier[];
    },
  ): Promise<CascadeDecision | null> {
    if (!this.cascadeRouter) {
      return null;
    }
    const mode = this.syncExecutionMode();
    const retrievedTiers: PrivacyTier[] = [...(opts?.retrievedTiers ?? [])];
    if (opts?.taintedByLocalOnly && !retrievedTiers.includes("local_only_sensitive")) {
      retrievedTiers.push("local_only_sensitive");
    }
    return this.cascadeRouter.decide({
      userMessage,
      ...(mode ? { mode } : {}),
      ...(opts?.hasImages ? { hasImages: true } : {}),
      ...(opts?.isHeartbeat ? { isHeartbeat: true } : {}),
      ...(opts?.isRework ? { isRework: true } : {}),
      ...(opts?.previousToolCalls !== undefined
        ? { previousToolCalls: opts.previousToolCalls }
        : {}),
      ...(retrievedTiers.length > 0 ? { retrievedTiers } : {}),
    });
  }

  /**
   * Handles a user message via Fast Triage or worker dispatch.
   * Serializes overlapping turns so per-turn state is never clobbered.
   */
  handleMessage(
    userMessage: string,
    options?: {
      images?: RouterImageAttachment[];
      taintedByLocalOnly?: boolean;
      retrievedTiers?: PrivacyTier[];
    },
  ): Promise<RouterTurnResult> {
    const turnOpts =
      options?.images || options?.taintedByLocalOnly || options?.retrievedTiers
        ? {
            ...(options.images ? { images: options.images } : {}),
            ...(options.taintedByLocalOnly ? { taintedByLocalOnly: true } : {}),
            ...(options.retrievedTiers ? { retrievedTiers: options.retrievedTiers } : {}),
          }
        : undefined;
    const next = this.turnQueue.then(() => this.runSerializedTurn(userMessage, turnOpts));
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
    const maxChars = Math.min(
      WORKER_COMPLETION_BATCH_MAX_CHARS,
      WORKER_COMPLETION_BATCH_PER_TASK_MAX_CHARS * updates.length,
    );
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
      taintedByLocalOnly?: boolean;
      retrievedTiers?: PrivacyTier[];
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
    this.turnToolCalls = 0;
    this.turnProvenance.length = 0;
    this.turnDispatchedTaskIds.length = 0;
    this.turnDispatchedGoals.clear();
    this.turnDispatchedRecordIds.length = 0;
    this.activeTurnCount += 1;
    this.turnCounter += 1;

    const startedAt = Date.now();
    const traceId =
      isWorkerCallback && options?.primaryTaskId ? `task-${options.primaryTaskId}` : randomUUID();
    const operation: TelemetryOperation =
      this.channel === "heartbeat" || this.sessionId.startsWith("heartbeat")
        ? "heartbeat"
        : "router_turn";
    const systemPromptPrefix = this.buildSystemPromptPrefix();
    const { assembled, zoneB } = this.assembleBudgetedSystemPrompt();
    const systemPrompt = assembled.text;
    const promptPrefixSha256 = this.getPromptPrefixSha256(systemPrompt);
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

    // Zero-cache-break daily budget check (non-callback turns only)
    let budgetBlocked = false;
    if (!isWorkerCallback) {
      try {
        const todaySpendUsd = this.memory.telemetry.getTodaySpendUsd();
        const budget = this.calm.evaluateBudget(todaySpendUsd);
        if (budget.status === "soft_warn") {
          const pct = Math.round(budget.ratio * 100);
          console.warn(
            `[router] Daily budget soft warning: $${todaySpendUsd.toFixed(4)} / $${budget.dailyBudgetUsd?.toFixed(4)} (${pct}%)`,
          );
          messageSections.push(
            "",
            `[Budget Notice] Daily spend is at ${pct}% ($${todaySpendUsd.toFixed(4)} / $${budget.dailyBudgetUsd?.toFixed(2)}). Keep replies concise.`,
          );
        } else if (budget.status === "exceeded") {
          budgetBlocked = true;
          console.warn(
            `[router] Daily budget exceeded: $${todaySpendUsd.toFixed(4)} / $${budget.dailyBudgetUsd?.toFixed(4)}`,
          );
          messageSections.push(
            "",
            `[Budget Notice] Daily budget reached ($${todaySpendUsd.toFixed(4)} / $${budget.dailyBudgetUsd?.toFixed(2)}). Answer directly and concisely without expensive tool chains.`,
          );
        }
      } catch (err) {
        console.warn(`[router] Failed to evaluate daily budget: ${formatSafeErrorReason(err)}`);
      }
    }

    // Zero-cache-break local predictive prefetch (appended to modelUserMessage; Zone A/B/C untouched)
    const prefetchedProvenance: MemoryProvenance[] = [];
    if (!isWorkerCallback && userMessage.trim().length > 0) {
      try {
        const prefetched = this.memory.prefetch.prefetch({
          userMessage,
          pinnedZoneB: zoneB.text,
        });
        if (prefetched.text.length > 0) {
          messageSections.push("", prefetched.text);
          prefetchedProvenance.push(...prefetched.provenance);
        }
      } catch (err) {
        console.warn(`[router] Predictive prefetch failed: ${formatSafeErrorReason(err)}`);
      }
      try {
        const detection = this.memory.evals.detectImplicitCorrection(userMessage);
        if (detection.matched) {
          this.memory.evals.recordFeedbackSignal({
            category: "triage",
            signalType: "implicit_reask",
            sourceSessionId: this.sessionId,
            input: userMessage.trim(),
            antiPattern: detection.pattern,
          });
        }
      } catch (err) {
        console.warn(`[router] Implicit correction hook failed: ${formatSafeErrorReason(err)}`);
      }
    }

    const modelUserMessage = messageSections.join("\n");

    const cascadeMode = this.cascadeRouter ? this.syncExecutionMode() : null;
    const cascadeDecision = this.cascadeRouter
      ? await this.evaluateCascadeRoute(userMessage, {
          taintedByLocalOnly: options?.taintedByLocalOnly,
          hasImages: Boolean(images && images.length > 0),
          isHeartbeat: operation === "heartbeat",
          retrievedTiers: options?.retrievedTiers,
        })
      : null;
    const cascadeModeLabel = cascadeMode ?? this.cascadeRouter?.getMode() ?? "balanced";
    const cascadeReasonSuffix = cascadeDecision
      ? `|cascade=${cascadeDecision.tier},mode=${cascadeModeLabel}`
      : "";

    const buildBlockedTurnResult = (
      decision: CascadeDecision,
      reasonDetail: string,
    ): RouterTurnResult => {
      const blockedAt = new Date().toISOString();
      const blockedLatencyMs = Date.now() - startedAt;
      const blockedCard = LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "dialogue",
        title: "Router Reply",
        body: LOCAL_ONLY_BLOCKED_REPLY,
        provenance: [],
        createdAt: blockedAt,
      });
      this.emitCard(blockedCard);
      this.recordTurnTelemetrySpan({
        traceId,
        operation,
        status: "ok",
        latencyMs: blockedLatencyMs,
        promptPrefixSha256,
        createdAt: blockedAt,
        meta: {
          mode,
          cascadeTier: decision.tier,
          executionMode: cascadeModeLabel,
          privacyBlocked: true,
        },
      });
      this.memory.routing.record({
        sessionId: this.sessionId,
        channel: this.channel,
        promptSummary: options?.promptSummary ?? userMessage,
        routeType: "fast_triage",
        ...(isWorkerCallback ? { taskId: options?.primaryTaskId } : {}),
        reason: reasonDetail,
        outcome: "blocked",
        latencyMs: blockedLatencyMs,
      });
      return {
        reply: LOCAL_ONLY_BLOCKED_REPLY,
        cards: [blockedCard],
        systemPromptPrefix,
        systemPrompt,
        l0Sha256: this.l0Snapshot.sha256,
        dispatchedTaskIds: [],
        cascadeDecision: decision,
      };
    };

    if (cascadeDecision?.tier === "blocked_local_unavailable") {
      try {
        return buildBlockedTurnResult(
          cascadeDecision,
          `privacy_blocked${cascadeReasonSuffix}:${cascadeDecision.reasons.join(",")}`,
        );
      } finally {
        if (isWorkerCallback && options?.consumedTaskIds && options.consumedTaskIds.length > 0) {
          this.consumePendingWorkerUpdates(options.consumedTaskIds);
        }
        this.activeTurnCount -= 1;
      }
    }

    let response: RouterModelResponse;
    let cascadeLocalFallback = false;
    try {
      this.inWorkerCallback = isWorkerCallback;
      const localProvider = this.cascadeRouter?.localProvider ?? null;
      if (!isWorkerCallback && cascadeDecision?.tier === "local_mlx" && localProvider) {
        try {
          const localResult = await localProvider.completeText({
            system: systemPrompt,
            prompt: modelUserMessage,
          });
          response = {
            text: localResult.text,
            provider: "local_mlx",
            telemetry: {
              durationMs: localResult.latencyMs,
              model: localResult.model,
              ...(localResult.inputTokens !== undefined
                ? { inputTokens: localResult.inputTokens }
                : {}),
              ...(localResult.outputTokens !== undefined
                ? { outputTokens: localResult.outputTokens }
                : {}),
              promptPrefixSha256,
              costUsd: 0,
            },
          };
        } catch (localErr) {
          if (cascadeDecision.reasons.includes("local_only_memory_taint")) {
            return buildBlockedTurnResult(
              {
                ...cascadeDecision,
                tier: "blocked_local_unavailable",
                modelId: "",
                localAvailable: false,
                blocked: true,
                reasons: [...cascadeDecision.reasons, "local_execution_failed_blocked"],
              },
              `privacy_blocked|cascade=blocked_local_unavailable,mode=${cascadeModeLabel}:local_error`,
            );
          }
          console.warn(
            `[router] Local MLX turn failed, falling back to cloud backend: ${formatSafeErrorReason(localErr)}`,
          );
          cascadeLocalFallback = true;
          response = await this.backend.runTurn({
            userMessage: modelUserMessage,
            systemPrompt,
            systemPromptPrefix,
            l0: this.l0Snapshot,
            zoneB,
            tools,
            ...(images ? { images } : {}),
            memory: this.memory,
            supervisor: this.supervisor,
          });
        }
      } else {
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
      }
    } catch (err) {
      const turnLatencyMs = Date.now() - startedAt;
      this.recordTurnTelemetrySpan({
        traceId,
        operation,
        status: "error",
        latencyMs: turnLatencyMs,
        promptPrefixSha256,
        createdAt: new Date().toISOString(),
        meta: {
          mode,
          error: formatSafeErrorReason(err),
        },
      });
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
      this.inWorkerCallback = false;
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
      ? response.telemetry
        ? {
            ...response.telemetry,
            promptPrefixSha256: response.telemetry.promptPrefixSha256 ?? promptPrefixSha256,
          }
        : updates.length === 1
          ? updates[0]?.telemetry
          : undefined
      : response.telemetry
        ? {
            ...response.telemetry,
            promptPrefixSha256: response.telemetry.promptPrefixSha256 ?? promptPrefixSha256,
          }
        : undefined;

    this.recordTurnTelemetrySpan({
      traceId,
      operation,
      status: budgetBlocked ? "budget_blocked" : cascadeLocalFallback ? "fallback" : "ok",
      latencyMs,
      promptPrefixSha256,
      provider: response.provider,
      telemetry: response.telemetry,
      createdAt: now,
      meta: {
        mode,
        toolCalls: this.turnToolCalls,
        ...(cascadeDecision
          ? { cascadeTier: cascadeDecision.tier, executionMode: cascadeModeLabel }
          : {}),
        ...(isWorkerCallback && options?.primaryTaskId ? { taskId: options.primaryTaskId } : {}),
        ...(prefetchedProvenance.length > 0 ? { prefetchedRefs: prefetchedProvenance.length } : {}),
      },
    });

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

    const seenProvKeys = new Set<string>();
    const allProvenance: MemoryProvenance[] = [];
    for (const item of [
      ...this.turnProvenance,
      ...(response.provenance ?? []),
      ...prefetchedProvenance,
    ]) {
      const key = `${item.layer}:${item.refId}`;
      if (seenProvKeys.has(key)) {
        continue;
      }
      seenProvKeys.add(key);
      allProvenance.push(item);
    }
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
          reason: `worker_completion_callback${cascadeReasonSuffix}`,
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
        const baseReason =
          routeType === "worker_dispatch"
            ? "worker_dispatch_turn"
            : routeType === "memory_recall"
              ? "memory_recall_turn"
              : "fast_triage_reply";
        this.memory.routing.record({
          sessionId: this.sessionId,
          channel: this.channel,
          promptSummary: userMessage,
          routeType,
          taskId: dispatchedTaskIds[0],
          reason: `${baseReason}${cascadeReasonSuffix}${cascadeLocalFallback ? ",local_fallback" : ""}`,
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
            ...(cascadeReasonSuffix ? { reason: `${existing.reason}${cascadeReasonSuffix}` } : {}),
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
      ...(cascadeDecision ? { cascadeDecision } : {}),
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

    let specToDispatch: WorkerTaskSpec = spec;
    const itemSlug =
      spec.itemSlug ??
      (typeof spec.metadata?.itemSlug === "string" ? spec.metadata.itemSlug.trim() : undefined);
    const contextPrefixes: string[] = [];
    if (itemSlug) {
      try {
        const item = this.memory.items.getItem(itemSlug);
        if (item) {
          const itemBlock = formatProjectItemContextBlock(item, PROJECT_ITEM_CONTEXT_MAX_BYTES);
          if (itemBlock.length > 0) {
            contextPrefixes.push(itemBlock);
          }
        }
      } catch {
        // Non-fatal: item lookup must never block task dispatch
      }
    }
    try {
      const matched = this.memory.recipes.matchRecipes(spec.goal, {
        workerKind: spec.workerKind,
        status: "verified",
        limit: 1,
      });
      const topRecipe = matched[0];
      if (topRecipe) {
        const recipeBlock = formatLearnedRecipeBlock(topRecipe, LEARNED_RECIPE_MAX_BYTES);
        if (recipeBlock.length > 0) {
          contextPrefixes.push(recipeBlock);
        }
      }
    } catch {
      // Non-fatal: recipe lookup must never block task dispatch
    }
    if (contextPrefixes.length > 0) {
      specToDispatch = {
        ...spec,
        instructions: `${contextPrefixes.join("\n\n")}\n\n${spec.instructions}`,
      };
    }

    let record: TaskRecord;
    try {
      record = await this.supervisor.dispatch(specToDispatch);
    } catch (err) {
      this.memory.routing.updateOutcome(routingEntry.id, {
        outcome: "failed",
        reason: err instanceof Error ? err.message : "dispatch_failed",
      });
      this.dispatchRecordIdByTaskId.delete(spec.taskId);
      throw err;
    }
    if (record.taskId !== specToDispatch.taskId) {
      this.dispatchRecordIdByTaskId.delete(specToDispatch.taskId);
      this.dispatchRecordIdByTaskId.set(record.taskId, routingEntry.id);
      this.memory.routing.updateOutcome(routingEntry.id, {
        outcome: "pending",
        taskId: record.taskId,
      });
    }
    const dispatchedSpec =
      record.taskId !== specToDispatch.taskId
        ? { ...specToDispatch, taskId: record.taskId }
        : specToDispatch;
    this.onTaskDispatched?.(record, dispatchedSpec, this.asyncDeliveryEpoch);
    return record;
  }

  /**
   * Bunny-style review gate: transitions a completed worker task through `reviewing`,
   * performs deterministic receipt acceptance, archives verified artifacts into the
   * linked Project Item's `deliveries` + rolling `context.md`, and finalizes status.
   */
  reviewWorkerReceipt(
    taskId: string,
    goal: string,
    receipt: WorkerDoneReceipt,
    itemSlug?: string,
  ): WorkerReceiptReviewSummary {
    this.supervisor?.markTaskReviewing?.(taskId, `Reviewing receipt for: ${goal.slice(0, 80)}`);

    const { accepted, reason, status: finalStatus } = evaluateWorkerReceipt(receipt);

    let deliveredCount = 0;
    if (accepted && itemSlug) {
      const item = this.memory.items.getItem(itemSlug);
      if (item) {
        for (const art of receipt.artifacts) {
          this.memory.items.recordDelivery(item.slug, {
            location: art.location,
            description: art.description,
            taskId,
          });
          deliveredCount += 1;
        }
        const dateTag = new Date().toISOString().slice(0, 10);
        const note = `- [${dateTag}] (${taskId}) ${receipt.summary.trim().replace(/\s+/g, " ").slice(0, 180)}`;
        this.memory.items.updateContext(item.slug, note, { append: true });
      }
    }

    this.supervisor?.finishTaskReview?.(taskId, finalStatus, reason);
    return { accepted, reason, status: finalStatus, deliveredCount };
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

    let recalled = await this.memory.l1.recallHybrid(event.reason, { limit: 5 });
    let match = matchSlotForNeedInput(event.reason, event.choices, recalled.slots);

    if (!match) {
      const fallbackQuery = [...tokenizeMeaningful(event.reason), ...(event.choices ?? [])]
        .join(" ")
        .trim();
      if (fallbackQuery.length > 0 && fallbackQuery !== event.reason.trim()) {
        recalled = await this.memory.l1.recallHybrid(fallbackQuery, { limit: 5 });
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
    const nextAttempt = previous + 1;
    const itemSlug =
      opts?.originalSpec?.itemSlug ??
      (typeof opts?.originalSpec?.metadata?.itemSlug === "string"
        ? opts.originalSpec.metadata.itemSlug.trim() || undefined
        : undefined);
    const reviewGoal = opts?.originalSpec?.goal ?? receipt.summary;
    const taskBeforeReview = this.supervisor?.getTask?.(receipt.taskId);
    const isTerminal =
      taskBeforeReview !== undefined && TERMINAL_TASK_STATUSES.has(taskBeforeReview.status);
    const isLiveTask = taskBeforeReview !== undefined && !isTerminal;
    const preview = evaluateWorkerReceipt(receipt);
    const willSteerLiveTask =
      !preview.accepted && isLiveTask && nextAttempt <= maxAutoReworks && Boolean(this.supervisor);

    let review: WorkerReceiptReviewSummary;
    if (willSteerLiveTask) {
      // Defer markTaskReviewing/finishTaskReview while steering a live task:
      // TaskSupervisor.sendMessage only dispatches steeringHandler for running/queued/blocked
      // and rejects terminal statuses like "failed".
      review = { ...preview, deliveredCount: 0 };
    } else {
      review = this.reviewWorkerReceipt(receipt.taskId, reviewGoal, receipt, itemSlug);
    }

    if (review.accepted) {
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
        review,
        needsRework: false,
        reworkAttempt: previous,
        reworkMessageSent: false,
      };
    }

    if (nextAttempt <= maxAutoReworks && this.supervisor) {
      this.reworkAttempts.set(rootTaskId, nextAttempt);
      this.memory.routing.updateByTaskId(receipt.taskId, {
        outcome: "reworked",
        workerKind: receipt.workerKind,
        reason: `Rework attempt ${nextAttempt}/${maxAutoReworks}: ${(receipt.verification.evidence || review.reason).slice(0, 80)}`,
      });
      const goalLine = opts?.originalSpec?.goal ? `\nGoal: ${opts.originalSpec.goal}` : "";
      const nextLine =
        receipt.nextActions.length > 0 ? `\nNext actions: ${receipt.nextActions.join("; ")}` : "";
      const reworkMessage = [
        `Rework required for task ${receipt.taskId} (attempt ${nextAttempt}/${maxAutoReworks}).`,
        `Summary: ${receipt.summary}`,
        `Failed verification: ${receipt.verification.evidence || review.reason}${goalLine}${nextLine}`,
      ].join("\n");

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
            ...(itemSlug !== undefined ? { itemSlug } : {}),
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
        review,
        needsRework: true,
        reworkAttempt: nextAttempt,
        reworkMessageSent,
        ...(reworkTaskId ? { reworkTaskId } : {}),
      };
    }

    this.memory.routing.updateByTaskId(receipt.taskId, {
      outcome: "failed",
      workerKind: receipt.workerKind,
      reason: (receipt.verification.evidence || review.reason).slice(0, 120),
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
      review,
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
      sessionKey: input.sessionId,
      channel: input.channel,
      transcriptJsonl: input.transcriptJsonl,
      recap: input.recap,
    });
    this.pinnedZoneB = this.memory.renderZoneB(undefined, { sessionId: input.sessionId });
    return result;
  }

  private emitCard(card: LayeredCard): void {
    this.onCard?.(card);
  }
}
