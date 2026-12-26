import { randomUUID } from "node:crypto";
import {
  type CardAction,
  type LayeredCard,
  LayeredCardSchema,
  type MemoryProvenance,
  type PrivacyTier,
  type RouteType,
  type TelemetryOperation,
} from "@pa/protocol";
import type { CascadeDecision } from "./cascade-router.js";
import {
  extractCompletionCardImages,
  formatDispatchConfirmation,
  WORKER_CALLBACK_TOOL_NAMES,
} from "./completion-report.js";
import { formatAttachedImagesBlock } from "./pi-router-backend.js";
import { LOCAL_ONLY_BLOCKED_REPLY } from "./receipt-evaluation.js";
import { formatSafeErrorReason } from "./router-models.js";
import { buildWorktreePendingMergeActions } from "./router-tool-results.js";
import type {
  RouterImageAttachment,
  RouterModelResponse,
  RouterTurnResult,
  WorkerCompletionUpdate,
} from "./router-types.js";
import type { ThinRouter } from "./router.js";

export async function runSerializedTurn(
  self: ThinRouter,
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

  self.onActivity?.();
  self.refreshMemorySnapshotIfIdle();
  self.writeBudgetTracker.resetTurn();
  self.turnUsedMemoryRecall = false;
  self.turnToolCalls = 0;
  self.turnProvenance.length = 0;
  self.turnDispatchedTaskIds.length = 0;
  self.turnDispatchedGoals.clear();
  self.turnDispatchedRecordIds.length = 0;
  self.activeTurnCount += 1;
  self.turnCounter += 1;

  const startedAt = Date.now();
  const traceId =
    isWorkerCallback && options?.primaryTaskId ? `task-${options.primaryTaskId}` : randomUUID();
  const operation: TelemetryOperation =
    self.channel === "heartbeat" || self.sessionId.startsWith("heartbeat")
      ? "heartbeat"
      : "router_turn";
  const systemPromptPrefix = self.buildSystemPromptPrefix();
  const { assembled, zoneB } = self.assembleBudgetedSystemPrompt();
  const systemPrompt = assembled.text;
  const promptPrefixSha256 = self.getPromptPrefixSha256(systemPrompt);
  const allTools = self.createRouterTools();
  const tools = isWorkerCallback
    ? allTools.filter((tool) => WORKER_CALLBACK_TOOL_NAMES.has(tool.name))
    : allTools;

  if (options?.consumedTaskIds && options.consumedTaskIds.length > 0) {
    self.consumePendingWorkerUpdates(options.consumedTaskIds);
  }
  const drainedUpdates = self.pendingWorkerUpdates.splice(0, self.pendingWorkerUpdates.length);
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
      const todaySpendUsd = self.memory.telemetry.getTodaySpendUsd();
      const budget = self.calm.evaluateBudget(todaySpendUsd);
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
      const prefetched = self.memory.prefetch.prefetch({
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
      const detection = self.memory.evals.detectImplicitCorrection(userMessage);
      if (detection.matched) {
        self.memory.evals.recordFeedbackSignal({
          category: "triage",
          signalType: "implicit_reask",
          sourceSessionId: self.sessionId,
          input: userMessage.trim(),
          antiPattern: detection.pattern,
        });
      }
    } catch (err) {
      console.warn(`[router] Implicit correction hook failed: ${formatSafeErrorReason(err)}`);
    }
  }

  const modelUserMessage = messageSections.join("\n");

  const cascadeMode = self.cascadeRouter ? self.syncExecutionMode() : null;
  const cascadeDecision = self.cascadeRouter
    ? await self.evaluateCascadeRoute(userMessage, {
        taintedByLocalOnly: options?.taintedByLocalOnly,
        hasImages: Boolean(images && images.length > 0),
        isHeartbeat: operation === "heartbeat",
        retrievedTiers: options?.retrievedTiers,
      })
    : null;
  const cascadeModeLabel = cascadeMode ?? self.cascadeRouter?.getMode() ?? "balanced";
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
    self.emitCard(blockedCard);
    self.recordTurnTelemetrySpan({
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
    self.memory.routing.record({
      sessionId: self.sessionId,
      channel: self.channel,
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
      l0Sha256: self.l0Snapshot.sha256,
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
        self.consumePendingWorkerUpdates(options.consumedTaskIds);
      }
      self.activeTurnCount -= 1;
    }
  }

  let response: RouterModelResponse;
  let cascadeLocalFallback = false;
  try {
    self.inWorkerCallback = isWorkerCallback;
    const localProvider = self.cascadeRouter?.localProvider ?? null;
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
        response = await self.backend.runTurn({
          userMessage: modelUserMessage,
          systemPrompt,
          systemPromptPrefix,
          l0: self.l0Snapshot,
          zoneB,
          tools,
          ...(images ? { images } : {}),
          memory: self.memory,
          supervisor: self.supervisor,
        });
      }
    } else {
      response = await self.backend.runTurn({
        userMessage: modelUserMessage,
        systemPrompt,
        systemPromptPrefix,
        l0: self.l0Snapshot,
        zoneB,
        tools,
        ...(isWorkerCallback ? { registeredTools: allTools } : {}),
        ...(images ? { images } : {}),
        memory: self.memory,
        supervisor: self.supervisor,
      });
    }
  } catch (err) {
    const turnLatencyMs = Date.now() - startedAt;
    self.recordTurnTelemetrySpan({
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
    if (self.turnDispatchedRecordIds.length > 0) {
      for (const recId of self.turnDispatchedRecordIds) {
        const existing = self.memory.routing.getById(recId);
        if (existing && existing.latencyMs === undefined && !existing.completedAt) {
          self.memory.routing.updateOutcome(recId, {
            outcome: existing.outcome,
            latencyMs: turnLatencyMs,
          });
        }
      }
    } else {
      self.memory.routing.record({
        sessionId: self.sessionId,
        channel: self.channel,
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
    self.inWorkerCallback = false;
    if (isWorkerCallback && options?.consumedTaskIds && options.consumedTaskIds.length > 0) {
      self.consumePendingWorkerUpdates(options.consumedTaskIds);
    }
    self.activeTurnCount -= 1;
  }

  const latencyMs = Date.now() - startedAt;
  const cards: LayeredCard[] = [];
  const now = new Date().toISOString();

  const dispatchedTaskIds = Array.from(
    new Set([...self.turnDispatchedTaskIds, ...(response.dispatchedTaskIds ?? [])]),
  );

  let reply = response.text;
  if (dispatchedTaskIds.length > 0 && self.isDispatchConfirmationEnabled()) {
    reply = formatDispatchConfirmation(
      dispatchedTaskIds.map((taskId) => ({
        taskId,
        goal: self.turnDispatchedGoals.get(taskId),
      })),
      { ...self.dispatchConfirmation, llmText: response.text },
    );
  } else if (isWorkerCallback && self.isCompletionReportEnabled()) {
    reply = self.renderWorkerCompletionReport(updates, response, now, options?.primaryTaskId);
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

  self.recordTurnTelemetrySpan({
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
      toolCalls: self.turnToolCalls,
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
  self.emitCard(dialogueCard);

  const seenProvKeys = new Set<string>();
  const allProvenance: MemoryProvenance[] = [];
  for (const item of [
    ...self.turnProvenance,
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
    self.emitCard(memoryCard);
  }

  if (self.turnDispatchedRecordIds.length === 0) {
    if (isWorkerCallback) {
      self.memory.routing.record({
        sessionId: self.sessionId,
        channel: self.channel,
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
          : self.turnUsedMemoryRecall
            ? "memory_recall"
            : "fast_triage";
      const baseReason =
        routeType === "worker_dispatch"
          ? "worker_dispatch_turn"
          : routeType === "memory_recall"
            ? "memory_recall_turn"
            : "fast_triage_reply";
      self.memory.routing.record({
        sessionId: self.sessionId,
        channel: self.channel,
        promptSummary: userMessage,
        routeType,
        taskId: dispatchedTaskIds[0],
        reason: `${baseReason}${cascadeReasonSuffix}${cascadeLocalFallback ? ",local_fallback" : ""}`,
        outcome: "completed",
        latencyMs,
      });
    }
  } else {
    for (const recId of self.turnDispatchedRecordIds) {
      const existing = self.memory.routing.getById(recId);
      if (existing && existing.latencyMs === undefined && !existing.completedAt) {
        self.memory.routing.updateOutcome(recId, {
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
    l0Sha256: self.l0Snapshot.sha256,
    dispatchedTaskIds,
    ...(cascadeDecision ? { cascadeDecision } : {}),
  };
}
