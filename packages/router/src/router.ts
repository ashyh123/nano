import { createHash, randomUUID } from "node:crypto";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import {
  assembleSystemPrompt,
  type AssembleSystemPromptResult,
  type L0CoreResult,
  type MemoryStore,
  type RecordCompactionResult,
  type RenderDreamedZoneBResult,
  WriteBudgetTracker,
} from "@pa/memory";
import {
  type BlockEvent,
  type DreamRunRecord,
  type DurableTaskRecord,
  type ExecutionModePreset,
  type HerdrAgentKind,
  type HerdrAgentSelection,
  type LayeredCard,
  LayeredCardSchema,
  type MemoryProvenance,
  MemoryProvenanceSchema,
  type PrivacyTier,
  type RouteOutcome,
  type SocketEvent,
  type SystemPromptBudgetReport,
  type TelemetryOperation,
  type TelemetrySpanStatus,
  type TelemetrySummary,
  type WaveWakeMode,
  type WorkerDoneReceipt,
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
  DEFAULT_GOOGLE_HELIUM_MODEL_ID,
  GOOGLE_GEMINI_HELIUM_MODEL,
  registerGoogleGeminiModels,
} from "@pa/workers";
import { CalmGuard } from "./calm-guard.js";
import type { CascadeDecision, CascadeRouter } from "./cascade-router.js";
import {
  type CompletionReportConfig,
  DEFAULT_COMPLETION_REPORT_TITLE,
  type DispatchConfirmationConfig,
  extractCompletionCardImages,
  firstMeaningful,
  formatBeijingTime,
  formatCompletionReport,
  formatDispatchConfirmation,
  formatDuration,
  formatReportBasisLine,
  PENDING_WORKER_UPDATE_MAX_CHARS,
  presentTaskProgress,
  truncateTaskBody,
  WORKER_CALLBACK_TOOL_NAMES,
  WORKER_COMPLETION_BATCH_MAX_CHARS,
  WORKER_COMPLETION_BATCH_PER_TASK_MAX_CHARS,
} from "./completion-report.js";
import { formatDreamApprovalCard } from "./dream-approval-card.js";
import { formatBlockChoices } from "./need-input.js";
import { PiRouterModelBackend } from "./pi-router-backend.js";
import { PtcNamespaceRegistry } from "./ptc-registry.js";
import { PersistentPtcSessionManager, type PtcSandboxOptions } from "./ptc-sandbox.js";
import { evaluateWorkerReceipt } from "./receipt-evaluation.js";
import { formatSafeErrorReason } from "./router-models.js";
import {
  composeBoundedRuntimeSkeleton,
  formatLearnedRecipeBlock,
  formatProjectItemContextBlock,
  LEARNED_RECIPE_MAX_BYTES,
  PROJECT_ITEM_CONTEXT_MAX_BYTES,
} from "./router-prompt.js";
import {
  createPtcNamespaceRegistry,
  createPtcReadBindings,
  runCodeToolExecute,
} from "./router-ptc.js";
import { createRouterTools } from "./router-tools.js";
import { runSerializedTurn } from "./router-turn.js";
import type {
  BatchDispatchRejectedTask,
  CompactSessionInput,
  DreamCompletionResult,
  HandleWorkerCompletionOptions,
  RecordSupervisorExitOptions,
  ReminderController,
  RouterImageAttachment,
  RouterModelBackend,
  RouterModelResponse,
  RouterTurnResult,
  SupervisorExitOutcome,
  ThinRouterDispatchBatchInput,
  ThinRouterDispatchBatchResult,
  ThinRouterOptions,
  VerifyReceiptWithReworkOptions,
  VerifyReceiptWithReworkResult,
  WorkerCompletionUpdate,
  WorkerReceiptReviewSummary,
} from "./router-types.js";
import {
  type RecoverReviewingTaskResult,
  recoverReviewingTask,
  tryAutoAnswerNeedInput,
  verifyReceipt,
  verifyReceiptWithRework,
} from "./router-verification.js";
import { formatWorkerCompletionPrompt } from "./worker-callback-prompt.js";
import { buildWorkerTaskSpecFromParams, circuitKeyForWorker } from "./worker-dispatch.js";

export {
  DEEPSEEK_V41_FLASH_MODEL,
  ENV_LLM_API_KEYS,
  hasConfiguredLlmKey,
  isRetryableUpstreamError,
  registerDeepSeekV41Flash,
  resolveRouterFallbackModels,
  resolveRouterModelConfig,
} from "./router-models.js";
export {
  type BatchDispatchRejectedTask,
  type CompactSessionInput,
  type CreateReminderInput,
  type DispatchWorkerTaskParams,
  type DreamCompletionResult,
  type HandleWorkerCompletionOptions,
  type RecordSupervisorExitOptions,
  type ReminderController,
  type RouterImageAttachment,
  type RouterModelBackend,
  type RouterModelResponse,
  type RouterTurnContext,
  type RouterTurnResult,
  type SupervisorExitOutcome,
  type ThinRouterDispatchBatchInput,
  type ThinRouterDispatchBatchResult,
  type ThinRouterOptions,
  type VerifyReceiptWithReworkOptions,
  type VerifyReceiptWithReworkResult,
  type WaveCompletionMeta,
  type WorkerCompletionUpdate,
  type WorkerReceiptReviewSummary,
} from "./router-types.js";
export {
  DEFAULT_ROUTER_RUNTIME_SKELETON,
  formatProjectItemContextBlock,
  PROJECT_ITEM_CONTEXT_MAX_BYTES,
} from "./router-prompt.js";
export {
  buildAutoCompactionRecap,
  PiRouterModelBackend,
  type PiRouterModelBackendOptions,
  serializeSessionEntries,
} from "./pi-router-backend.js";
export {
  LEDGER_DRILLDOWN_MAX_BYTES,
  LEDGER_SEARCH_SNIPPET_MAX_CHARS,
} from "./router-tool-results.js";
export {
  type CompletionReportConfig,
  type DispatchConfirmationConfig,
  type DispatchConfirmationDedupeMode,
  type DispatchConfirmationEntry,
  extractCompletionCardImages,
  formatBeijingTime,
  formatCompletionReport,
  type FormatCompletionReportInput,
  formatDispatchConfirmation,
  type FormatDispatchConfirmationOptions,
  formatReportBasisLine,
  presentTaskProgress,
  TASK_BODY_MAX_CHARS,
  WORKER_CALLBACK_PROMPT_MAX_BYTES,
  WORKER_CALLBACK_STDERR_MAX_CHARS,
  WORKER_CALLBACK_TOOL_NAMES,
  WORKER_COMPLETION_BATCH_MAX_CHARS,
  WORKER_COMPLETION_BATCH_PER_TASK_MAX_CHARS,
} from "./completion-report.js";
export {
  formatWorkerCompletionPrompt,
} from "./worker-callback-prompt.js";
export {
  formatDreamApprovalCard,
  type FormatDreamApprovalCardInput,
} from "./dream-approval-card.js";

export { DEFAULT_GOOGLE_HELIUM_MODEL_ID, GOOGLE_GEMINI_HELIUM_MODEL, registerGoogleGeminiModels };

export class ThinRouter {
  readonly memory: MemoryStore;
  readonly supervisor?: TaskSupervisor;
  readonly calm: CalmGuard;
  readonly cascadeRouter?: CascadeRouter;
  /** @internal */
  readonly backend: RouterModelBackend;
  /** @internal */
  readonly reminders?: ReminderController;
  /** @internal */
  l0Snapshot: L0CoreResult;
  private readonly onCard?: (card: LayeredCard) => void;
  /** @internal */
  readonly onActivity?: () => void;
  /** @internal */
  readonly onTaskDispatched?: (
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
  /** @internal */
  readonly writeBudgetTracker: WriteBudgetTracker;
  /** @internal */
  readonly channel: string;
  /** @internal */
  readonly dispatchConfirmation: DispatchConfirmationConfig;
  /** @internal */
  readonly completionReport: CompletionReportConfig;
  /** @internal */
  readonly enablePtc: boolean;
  /** @internal */
  readonly vaultAllowLocalOnly: boolean;
  /** @internal */
  readonly ptcOptions?: PtcSandboxOptions;
  /** @internal */
  readonly ptcSessions: PersistentPtcSessionManager;
  /** @internal */
  readonly ptcRegistry: PtcNamespaceRegistry;
  /** @internal */
  ptcProvenanceSink?: (items: readonly MemoryProvenance[]) => void;
  private readonly alwaysSurfaceDreamCard: boolean;
  /** @internal */
  sessionId: string;
  /** @internal */
  asyncDeliveryEpoch = 0;
  private pinnedZoneB: RenderDreamedZoneBResult;
  /** @internal */
  pendingMemoryRefresh = false;
  /** @internal */
  activeTurnCount = 0;
  private turnQueue: Promise<unknown> = Promise.resolve();
  /** @internal */
  turnUsedMemoryRecall = false;
  /** @internal */
  turnToolCalls = 0;
  /** @internal */
  inWorkerCallback = false;
  private cachedPromptPrefixKey?: string;
  private cachedPromptPrefixSha256?: string;
  /** @internal */
  readonly turnProvenance: MemoryProvenance[] = [];
  /** @internal */
  readonly turnDispatchedTaskIds: string[] = [];
  /** @internal */
  readonly turnDispatchedGoals = new Map<string, string>();
  /** @internal */
  readonly turnDispatchedRecordIds: string[] = [];
  /** @internal */
  readonly reworkAttempts = new Map<string, number>();
  /** @internal */
  readonly reworkRootByTaskId = new Map<string, string>();
  /** @internal */
  readonly pendingWorkerUpdates: Array<{
    taskId: string;
    workerKind: string;
    outcome: string;
    summary: string;
    timestamp: string;
  }> = [];
  /** @internal */
  readonly dispatchRecordIdByTaskId = new Map<string, string>();
  /** @internal */
  turnCounter = 0;
  /** @internal */
  readonly inspectState = new Map<
    string,
    { lastTurn: number; lastAt: number; lastFingerprint: string }
  >();
  /** @internal */
  readonly drilldownCountByTurn = new Map<string, { turn: number; count: number }>();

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

  /** @internal */
  isDispatchConfirmationEnabled(): boolean {
    return this.dispatchConfirmation.enabled !== false;
  }

  /** @internal */
  isCompletionReportEnabled(): boolean {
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

  /** @internal */
  getPromptPrefixSha256(systemPrompt: string): string {
    if (this.cachedPromptPrefixKey === systemPrompt && this.cachedPromptPrefixSha256) {
      return this.cachedPromptPrefixSha256;
    }
    const sha = createHash("sha256").update(systemPrompt, "utf8").digest("hex");
    this.cachedPromptPrefixKey = systemPrompt;
    this.cachedPromptPrefixSha256 = sha;
    return sha;
  }

  /** @internal */
  recordTurnTelemetrySpan(input: {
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
  createPtcReadBindings() {
    return createPtcReadBindings(this);
  }

  private createPtcNamespaceRegistry(): PtcNamespaceRegistry {
    return createPtcNamespaceRegistry(this);
  }

  /** @internal */
  runCodeToolExecute(code: string) {
    return runCodeToolExecute(this, code);
  }

  createRouterTools(): ToolDefinition[] {
    return createRouterTools(this);
  }

  /** @internal */
  consumePendingWorkerUpdates(taskIds: readonly string[]): void {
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
  renderWorkerCompletionReport(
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

  private runSerializedTurn(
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
    return runSerializedTurn(this, userMessage, options);
  }

  /** @internal */
  resolveHerdrCircuitKey(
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
  checkDispatchSafety(params: {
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
    return verifyReceipt(this, rawReceipt);
  }

  /**
   * Attempts to auto-answer a `need_input` worker block from authoritative L1 slots.
   * Escalates with a `[Task]` card (formatting numbered choices when present) on miss.
   */
  tryAutoAnswerNeedInput(
    event: BlockEvent,
  ): Promise<{ answered: boolean; answer?: string; provenance: MemoryProvenance[] }> {
    return tryAutoAnswerNeedInput(this, event);
  }

  /**
   * Verifies a `WorkerDoneReceipt` and either steers a live task with a follow-up
   * rework message or re-dispatches a rework task when the original task has
   * already exited and `originalSpec` is supplied. Capped at `maxAutoReworks`
   * (default `2`) per root `taskId`.
   */
  verifyReceiptWithRework(
    receipt: WorkerDoneReceipt,
    opts?: VerifyReceiptWithReworkOptions,
  ): Promise<VerifyReceiptWithReworkResult> {
    return verifyReceiptWithRework(this, receipt, opts);
  }

  /**
   * Recovers a crashed task left in `reviewing` status by re-running receipt
   * verification (archiving deliveries/context on approval, triggering rework
   * or marking failed on rejection/corruption/missing receipt).
   */
  recoverReviewingTask(record: DurableTaskRecord): Promise<RecoverReviewingTaskResult> {
    return recoverReviewingTask(this, record);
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

  /** @internal */
  emitCard(card: LayeredCard): void {
    this.onCard?.(card);
  }
}
