import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  createEmbeddingProviderFromEnv,
  DEFAULT_DREAM_IDLE_MINUTES,
  DEFAULT_DREAM_SCHEDULE_HOUR,
  DEFAULT_DREAM_SCHEDULE_MINUTE,
  type DreamPatchGenerator,
  DreamScheduler,
  type EvalCaseCounts,
  evaluateDreamPatchShadow,
  type GraphEntityQueryResult,
  MemoryStore,
  type OfflineRecallEvalResult,
  type TelemetryLedgerSummary,
} from "@pa/memory";
import {
  type ActivityLedgerEntry,
  type AutonomyLevel,
  AutonomyLevelSchema,
  type CardImage,
  type CronJob,
  type CrystallizedSkill,
  type DigestItem,
  type DreamEvalResult,
  type DreamRunRecord,
  type DurableWaveRecord,
  type EvalCase,
  type EvalRun,
  type ExitEvent,
  type GraphEdge,
  type HerdrAgentKind,
  type HerdrAgentSelection,
  type HerdrOverflowReason,
  type LayeredCard,
  LayeredCardSchema,
  type MemoryProvenance,
  MemoryProvenanceSchema,
  type ProceduralRecipe,
  type ProgressEvent,
  type ProgressKind,
  parseAgentRef,
  type ReceiptWorktreeSummary,
  type RouteOutcome,
  type StagedDraft,
  type TelemetrySpan,
  type TelemetrySummary,
  type UndoTransactionRecord,
  type WaveStatus,
  type WaveWakeMode,
  type WorkerInspectResult,
  type WorkerTaskSpec,
  WorkerTaskSpecSchema,
  type WorktreeMergeResult,
  type WorktreeMergeStrategy,
  WorktreeMergeStrategySchema,
  type WorktreeSummary,
} from "@pa/protocol";
import {
  AttentionRouter,
  CalmGuard,
  createDeepSeekDreamPatchGenerator,
  ENV_LLM_API_KEYS,
  formatCompletionReport,
  hasConfiguredLlmKey,
  parseDailyBudgetUsd,
  parseMaxToolCallsPerTurn,
  presentTaskProgress,
  type RouterModelBackend,
  type SupervisorExitOutcome,
  ThinRouter,
  type WorkerCompletionUpdate,
} from "@pa/router";
import {
  type CancelWaveResult,
  type DiscardWorktreeResult,
  defaultSocketPath,
  type HerdrPoolAgentStatus,
  type InstalledAgentCheck,
  type PruneOrphanWorktreesResult,
  SocketBusClient,
  type TaskStatus,
  TaskSupervisor,
  TernAdapter,
  type TernSessionInfo,
  type TernStatus,
  type UndoTaskResult,
} from "@pa/supervisor";
import {
  CuaWorker,
  DreamingWorker,
  EgoBrowserWorker,
  HeadlessWorker,
  PiWorker,
  SednaRunner,
  TernAgentWorker,
} from "@pa/workers";
import { z } from "zod";
import type { ChannelAdapter, ChannelInboundMessage, ChannelMessageHandler } from "./adapter.js";
import {
  COMMAND_CENTER_STATE_FILENAME,
  CommandCenterManager,
  type CommandCenterSnapshot,
} from "./command-center.js";
import { CronScheduler, computeNextRunAt } from "./cron-scheduler.js";
import type { FeishuWsHealth } from "./feishu-adapter.js";
import { formatLayeredCard } from "./formatter.js";
import { extractMediaFromReceipt } from "./progress-tracker.js";
import { type PopupRunner, ReminderService, runRemindCommand } from "./reminder-service.js";

const CliCronRouterPromptPayloadSchema = z.object({
  prompt: z.string().min(1),
});

const CliCronHeartbeatPayloadSchema = z
  .object({
    message: z.string().optional(),
  })
  .default({});

const CliCronWorkerDispatchPayloadSchema = WorkerTaskSpecSchema.extend({
  taskId: z.string().min(1).optional(),
  instructions: z.string().min(1).optional(),
});

export function parseCronAddArgs(
  rawArgs: string,
): { name: string; expr: string; prompt: string } | null {
  const nameMatch = /^(\S+)\s+([\s\S]+)$/.exec(rawArgs.trim());
  if (!nameMatch) {
    return null;
  }
  const name = nameMatch[1] ?? "";
  const rest = (nameMatch[2] ?? "").trim();
  if (!name || !rest) {
    return null;
  }

  // Quoted schedule expression: /cron add <name> "<expr>" <prompt>
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0] ?? '"';
    const endQuoteIdx = rest.indexOf(quote, 1);
    if (endQuoteIdx <= 1) {
      return null;
    }
    const expr = rest.slice(1, endQuoteIdx).trim();
    const prompt = rest.slice(endQuoteIdx + 1).trim();
    if (!expr || !prompt) {
      return null;
    }
    return { name, expr, prompt };
  }

  const tokens = rest.split(/\s+/);
  // Try unquoted 5-field cron expression first when at least 6 tokens exist.
  if (tokens.length >= 6) {
    const fiveField = tokens.slice(0, 5).join(" ");
    try {
      computeNextRunAt(fiveField, new Date());
      const prompt = tokens.slice(5).join(" ").trim();
      if (prompt) {
        return { name, expr: fiveField, prompt };
      }
    } catch {
      // Fall back to single-token schedule expression.
    }
  }

  if (tokens.length >= 2) {
    const expr = tokens[0] ?? "";
    const prompt = tokens.slice(1).join(" ").trim();
    if (expr && prompt) {
      return { name, expr, prompt };
    }
  }

  return null;
}

const PROGRESS_ICONS: Record<ProgressKind, string> = {
  thinking: "💭",
  tool: "⚙️",
  output: "📤",
  status: "ℹ️",
};

export const DEFAULT_WORKER_COMPLETION_COALESCE_MS = 350;

const RAW_EXIT_TASK_TITLES: ReadonlySet<string> = new Set([
  "任务完成",
  "任务失败",
  "等你确认",
  "进行中",
]);

const SUPPRESSED_PROVENANCE_TITLES: ReadonlySet<string> = new Set([
  "Memory Provenance",
  "Worker Receipt Provenance",
  "已记录",
]);

function isRawExitOrReceiptCard(card: LayeredCard): boolean {
  if (card.kind === "memory" && SUPPRESSED_PROVENANCE_TITLES.has(card.title)) {
    return true;
  }
  return card.kind === "task" && Boolean(card.taskId) && RAW_EXIT_TASK_TITLES.has(card.title);
}

export function computeExitReason(event: ExitEvent): string {
  const summaryPart = event.receipt?.summary?.trim();
  const evidencePart = event.receipt?.verification.evidence?.trim();
  return summaryPart && evidencePart && summaryPart !== evidencePart
    ? `${summaryPart} | ${evidencePart}`
    : summaryPart || evidencePart || event.stderr?.trim() || `exitCode=${event.exitCode}`;
}

type HerdrExecutionMeta = {
  herdrAgent?: HerdrAgentKind;
  herdrOverflowFrom?: HerdrAgentKind;
  herdrOverflowReason?: HerdrOverflowReason;
};

type WorkerCompletionUpdateWithWorktree = WorkerCompletionUpdate & {
  worktree?: ReceiptWorktreeSummary;
  telemetry?: TelemetrySummary;
  images?: CardImage[];
} & HerdrExecutionMeta;

export function buildWorkerCompletionUpdate(
  event: ExitEvent,
  outcome: SupervisorExitOutcome,
  exitReason: string,
  goal?: string,
  herdrMeta?: HerdrExecutionMeta,
): WorkerCompletionUpdate {
  const artifacts = event.receipt?.artifacts.map((artifact) =>
    artifact.description.trim()
      ? `${artifact.location} — ${artifact.description.trim()}`
      : artifact.location,
  );
  const herdrAgent = event.receipt?.herdrAgent ?? event.herdrAgent ?? herdrMeta?.herdrAgent;
  const herdrOverflowFrom =
    event.receipt?.herdrOverflowFrom ?? event.herdrOverflowFrom ?? herdrMeta?.herdrOverflowFrom;
  const herdrOverflowReason =
    event.receipt?.herdrOverflowReason ??
    event.herdrOverflowReason ??
    herdrMeta?.herdrOverflowReason;
  const media = extractMediaFromReceipt(event.receipt);
  const update: WorkerCompletionUpdateWithWorktree = {
    taskId: event.taskId,
    workerKind: event.workerKind,
    ...(goal && goal.trim().length > 0 ? { goal: goal.trim() } : {}),
    outcome,
    durationMs: event.durationMs,
    summary: event.receipt?.summary ?? exitReason,
    ...(event.receipt?.verification.evidence
      ? { evidence: event.receipt.verification.evidence }
      : {}),
    ...(event.stderr?.trim() ? { stderr: event.stderr } : {}),
    ...(event.receipt?.fileTrails ? { fileTrails: event.receipt.fileTrails } : {}),
    ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
    ...(event.receipt?.nextActions && event.receipt.nextActions.length > 0
      ? { nextActions: event.receipt.nextActions }
      : {}),
    ...(event.receipt?.report ? { report: event.receipt.report } : {}),
    ...(event.receipt?.worktree ? { worktree: event.receipt.worktree } : {}),
    ...(media.telemetry ? { telemetry: media.telemetry } : {}),
    ...(media.images && media.images.length > 0 ? { images: media.images } : {}),
    ...(herdrAgent ? { herdrAgent } : {}),
    ...(herdrOverflowFrom ? { herdrOverflowFrom } : {}),
    ...(herdrOverflowReason ? { herdrOverflowReason } : {}),
  };
  return update;
}

export function buildWorkerCompletionFallbackCard(update: WorkerCompletionUpdate): LayeredCard {
  const statusForReceipt =
    update.outcome === "completed"
      ? "completed"
      : update.outcome === "blocked"
        ? "blocked"
        : "failed";
  const progress = presentTaskProgress({
    status: statusForReceipt,
    verification: {
      passed: update.outcome === "completed",
      evidence: update.evidence ?? update.stderr,
    },
    fileTrails: update.fileTrails ?? [],
    summary: update.summary,
  });

  const report =
    update.outcome === "completed"
      ? formatCompletionReport({
          taskId: update.taskId,
          summary: update.summary,
          fileTrails: update.fileTrails ?? [],
          report: update.report,
        })
      : null;

  const updateWithMedia = update as WorkerCompletionUpdateWithWorktree;
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title: report?.title ?? progress.title,
    body: report?.body ?? progress.body,
    taskId: update.taskId,
    status: statusForReceipt,
    provenance: [],
    ...(updateWithMedia.telemetry ? { telemetry: updateWithMedia.telemetry } : {}),
    ...(updateWithMedia.images && updateWithMedia.images.length > 0
      ? { images: updateWithMedia.images.slice(0, 4) }
      : {}),
    createdAt: new Date().toISOString(),
  });
}

export interface WorkerCompletionCoalescer<TTarget> {
  enqueue: (target: TTarget, update: WorkerCompletionUpdate) => void;
  close: () => void;
}

export function createWorkerCompletionCoalescer<TTarget>(options: {
  coalesceMs?: number;
  onFlush: (target: TTarget, batch: WorkerCompletionUpdate[]) => Promise<void>;
}): WorkerCompletionCoalescer<TTarget> {
  const coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_WORKER_COMPLETION_COALESCE_MS);
  const buffers = new Map<
    TTarget,
    { updates: WorkerCompletionUpdate[]; timer: ReturnType<typeof setTimeout> }
  >();
  let closed = false;

  const flush = (target: TTarget): void => {
    if (closed) {
      return;
    }
    const entry = buffers.get(target);
    if (!entry) {
      return;
    }
    clearTimeout(entry.timer);
    buffers.delete(target);
    if (entry.updates.length === 0) {
      return;
    }
    void options.onFlush(target, entry.updates);
  };

  return {
    enqueue(target, update) {
      if (closed) {
        return;
      }
      const existing = buffers.get(target);
      if (existing) {
        existing.updates.push(update);
        return;
      }
      const timer = setTimeout(() => {
        flush(target);
      }, coalesceMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      buffers.set(target, { updates: [update], timer });
    },
    close() {
      closed = true;
      for (const entry of buffers.values()) {
        clearTimeout(entry.timer);
      }
      buffers.clear();
    },
  };
}

export interface CliChannelOptions {
  dataDir?: string;
  dbPath?: string;
  l0Dir?: string;
  socketPath?: string;
  repoRoot?: string;
  routerSessionDir?: string;
  workerSessionDir?: string;
  color?: boolean;
  output?: (text: string) => void;
  onProgress?: (event: ProgressEvent) => void;
  enableDreamScheduler?: boolean;
  enableCronScheduler?: boolean;
  enableWorkerCompletionCallback?: boolean;
  workerCompletionCoalesceMs?: number;
  popupRunner?: PopupRunner;
  routerBackend?: RouterModelBackend;
  dreamGenerator?: DreamPatchGenerator;
  calmGuard?: CalmGuard;
}

export class CliChannel implements ChannelAdapter {
  readonly channelName = "cli";
  private readonly handlers: ChannelMessageHandler[] = [];
  private readonly color: boolean;
  private readonly output: (text: string) => void;

  constructor(options?: { color?: boolean; output?: (text: string) => void }) {
    this.color = options?.color ?? process.stdout.isTTY ?? false;
    this.output = options?.output ?? ((text) => console.log(text));
  }

  async start(): Promise<void> {
    // Lifecycle managed by runCli / readline loop.
  }

  async stop(): Promise<void> {
    // Lifecycle managed by runCli / readline loop.
  }

  async sendCard(card: LayeredCard): Promise<void> {
    this.output(formatLayeredCard(card, { color: this.color }));
  }

  onMessage(handler: ChannelMessageHandler): void {
    this.handlers.push(handler);
  }

  async emitInbound(text: string): Promise<void> {
    const msg: ChannelInboundMessage = {
      id: randomUUID(),
      channel: this.channelName,
      senderId: "local-user",
      text,
      receivedAt: new Date().toISOString(),
    };
    for (const handler of this.handlers) {
      await handler(msg);
    }
  }
}

function makeSystemCard(title: string, body: string): LayeredCard {
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "system",
    title,
    body,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

export function mapExitEventToRouteOutcome(
  event: ExitEvent,
  taskStatus?: TaskStatus,
): RouteOutcome | "cancelled" | "interrupted" {
  if (taskStatus === "cancelled" || taskStatus === "interrupted") {
    return taskStatus;
  }
  if (event.receipt) {
    if (event.receipt.status === "blocked") {
      return "blocked";
    }
    if (event.receipt.status === "failed" || !event.receipt.verification.passed) {
      return "failed";
    }
    return "completed";
  }
  return event.exitCode === 0 ? "completed" : "failed";
}

export function findDreamRunFromExit(memory: MemoryStore, event: ExitEvent): DreamRunRecord | null {
  const artifactLoc = event.receipt?.artifacts.find((a) =>
    a.location.startsWith("dream_run:"),
  )?.location;
  const runId = artifactLoc?.slice("dream_run:".length);
  if (runId) {
    return memory.dream.getRunById(runId);
  }
  return null;
}

export function formatDreamStatusBody(memory: MemoryStore, includeWatermarks = false): string {
  const status = memory.dream.getStatus();
  const latest = status.latestRun
    ? `${status.latestRun.id} (${status.latestRun.status}, mode=${status.latestRun.triggerMode}, diff=${status.latestRun.diffSummary ?? "none"}, zoneB=${status.latestRun.zoneBBytes ?? "n/a"}B)`
    : "none";
  const lines = [
    `RunDate: ${status.runDate}`,
    `CompletedToday: ${status.hasCompletedToday}`,
    `MissedRunDate: ${status.missedRunDate ?? "none"}`,
    `HasNewData: ${status.hasNewData}`,
    `PendingL0Proposals: ${status.pendingL0ProposalCount}`,
    `LatestRun: ${latest}`,
  ];
  if (includeWatermarks) {
    lines.push(
      `Watermarks: session=${status.watermarks.sessionId ?? "none"}, narrativeAt=${status.watermarks.narrativeAt ?? "none"}`,
    );
  }
  return lines.join("\n");
}

export function formatDreamDiffBody(memory: MemoryStore): string {
  const diff = memory.dream.getLatestDiff();
  if (!diff) {
    return "No completed dream runs yet.";
  }
  return [
    `RunId: ${diff.runId} (${diff.runDate})`,
    `Summary: ${diff.diffSummary}`,
    `ZoneBBytes: ${diff.zoneBBytes ?? "n/a"}`,
    `FinishedAt: ${diff.finishedAt ?? "n/a"}`,
    diff.patch ? `Patch:\n${JSON.stringify(diff.patch, null, 2)}` : "Patch: (none)",
  ].join("\n");
}

export function formatDreamProposalsBody(memory: MemoryStore): string {
  const proposals = memory.dream.listPendingL0Proposals();
  if (proposals.length === 0) {
    return "No pending L0 proposals.";
  }
  const lines: string[] = [`Pending L0 Proposals (${proposals.length}):`];
  for (const proposal of proposals) {
    lines.push(`- id=${proposal.id} targetFile=${proposal.targetFile}`);
    lines.push(`  proposedAddition: ${proposal.proposedAddition}`);
    lines.push(`  rationale: ${proposal.rationale}`);
  }
  lines.push("Use /dream approve <id> or /dream reject <id> to resolve.");
  return lines.join("\n");
}

export function parseRoutesLimit(rawArg: string, defaultLimit: number = 10): number | null {
  const trimmed = rawArg.trim();
  if (!trimmed) {
    return defaultLimit;
  }
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 1 || parsed > 100) {
    return null;
  }
  return parsed;
}

export function formatRoutesBody(memory: MemoryStore, limit: number): string {
  const stats = memory.routing.getStats();
  const records = memory.routing.listRecent(limit);
  const routeTypes = Object.entries(stats.byRouteType)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  const outcomes = Object.entries(stats.byOutcome)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  const workers = Object.entries(stats.byWorkerKind)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

  const lines: string[] = [
    `Total: ${stats.total} | Reworks: ${stats.totalReworks} | AvgLatencyMs: ${stats.avgLatencyMs !== null ? Math.round(stats.avgLatencyMs) : "n/a"}`,
    `ByRouteType: ${routeTypes}`,
    `ByOutcome: ${outcomes}`,
  ];
  if (workers) {
    lines.push(`ByWorkerKind: ${workers}`);
  }
  if (records.length === 0) {
    lines.push("No routing records yet.");
    return lines.join("\n");
  }
  lines.push(`Recent (${records.length}):`);
  for (const rec of records) {
    const workerTag = rec.workerKind ? `[${rec.workerKind}] ` : "";
    const taskTag = rec.taskId ? `task=${rec.taskId} ` : "";
    const latency = rec.latencyMs !== undefined ? `${Math.round(rec.latencyMs)}ms` : "n/a";
    lines.push(
      `- [${rec.routeType}/${rec.outcome}] ${workerTag}${taskTag}reworks=${rec.reworkCount} latency=${latency} — ${rec.promptSummary} (${rec.reason})`,
    );
  }
  return lines.join("\n");
}

export type ParsedDispatchCommand =
  | { ok: true; spec: WorkerTaskSpec; summarySuffix?: string }
  | { ok: false; title: string; message: string };

export interface ResolvedSessionDirs {
  routerSessionDir: string;
  workerSessionDir?: string;
}

/**
 * Resolves Pi session directories for ThinRouter and Pi/CUA workers.
 *
 * - Live mode (`dataDir` omitted): defaults to `~/.pi/agent/sessions/--nano-router--`
 *   and `~/.pi/agent/sessions/--nano-workers--` (overridable via explicit options or
 *   `PA_ROUTER_SESSION_DIR` / `PA_WORKER_SESSION_DIR`) so Obelisk's native `pi`
 *   provider indexes Nano Router + worker sessions.
 * - Isolated/test mode (`dataDir` explicitly provided): defaults router sessions to
 *   `<dataDir>/sessions/router` and leaves worker sessions unset unless explicitly
 *   passed, keeping tests out of `~/.pi/agent/sessions/`.
 */
export function resolveSessionDirs(options: {
  dataDir?: string;
  routerSessionDir?: string;
  workerSessionDir?: string;
}): ResolvedSessionDirs {
  const explicitRouterDir = options.routerSessionDir?.trim();
  const explicitWorkerDir = options.workerSessionDir?.trim();

  if (options.dataDir !== undefined) {
    return {
      routerSessionDir: explicitRouterDir || path.join(options.dataDir, "sessions", "router"),
      ...(explicitWorkerDir ? { workerSessionDir: explicitWorkerDir } : {}),
    };
  }

  const envRouterDir = process.env.PA_ROUTER_SESSION_DIR?.trim();
  const envWorkerDir = process.env.PA_WORKER_SESSION_DIR?.trim();
  return {
    routerSessionDir:
      explicitRouterDir ||
      envRouterDir ||
      path.join(os.homedir(), ".pi", "agent", "sessions", "--nano-router--"),
    workerSessionDir:
      explicitWorkerDir ||
      envWorkerDir ||
      path.join(os.homedir(), ".pi", "agent", "sessions", "--nano-workers--"),
  };
}

export type ParsedWorktreesCommand =
  | { ok: true; action: "list" }
  | { ok: true; action: "prune"; force: boolean }
  | { ok: false; title: string; message: string };

export function parseWorktreesCommand(line: string): ParsedWorktreesCommand {
  const trimmed = line.trim();
  const rest =
    trimmed === "/worktrees"
      ? ""
      : trimmed.startsWith("/worktrees ")
        ? trimmed.slice("/worktrees".length).trim()
        : trimmed;
  if (!rest) {
    return { ok: true, action: "list" };
  }
  const tokens = rest.split(/\s+/).filter(Boolean);
  if (tokens[0] === "prune") {
    if (tokens.length === 1) {
      return { ok: true, action: "prune", force: false };
    }
    if (tokens.length === 2 && tokens[1] === "--force") {
      return { ok: true, action: "prune", force: true };
    }
  }
  return {
    ok: false,
    title: "Usage",
    message: "Usage: /worktrees [prune [--force]]",
  };
}

export interface BuildDoctorCardOptions {
  memory: MemoryStore;
  supervisor: TaskSupervisor;
  reminderService: ReminderService;
  cronScheduler: CronScheduler;
  feishuHealth?: FeishuWsHealth | null;
  repoRoot?: string;
  activeRouterSessions?: number;
  env?: Record<string, string | undefined>;
}

/**
 * Builds a fast, read-only health self-check `[System]` card without leaking any secrets.
 */
export type CostWindow = "today" | "7d" | "30d";

export function parseCostWindow(rawArg: string): CostWindow | null {
  const trimmed = rawArg.trim().toLowerCase();
  if (!trimmed || trimmed === "today") {
    return "today";
  }
  if (trimmed === "7d" || trimmed === "30d") {
    return trimmed;
  }
  return null;
}

export function resolveCostWindowSinceIso(window: CostWindow, now: Date = new Date()): string {
  if (window === "today") {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  }
  const days = window === "7d" ? 7 : 30;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

export interface FormatCostSummaryOptions {
  window: CostWindow;
  dailyBudgetUsd?: number;
  todaySpendUsd?: number;
}

export function formatCostSummary(
  summary: TelemetryLedgerSummary,
  options: FormatCostSummaryOptions,
): string {
  const windowLabel =
    options.window === "today"
      ? "Today (local midnight → now)"
      : options.window === "7d"
        ? "Last 7d"
        : "Last 30d";

  const lines: string[] = [
    `Window: ${windowLabel}`,
    `Total Spend: $${summary.totalCostUsd.toFixed(4)}`,
  ];

  if (options.dailyBudgetUsd !== undefined && options.dailyBudgetUsd > 0) {
    const spend = options.todaySpendUsd ?? (options.window === "today" ? summary.totalCostUsd : 0);
    const ratio = spend / options.dailyBudgetUsd;
    const pct = (ratio * 100).toFixed(1);
    const status = ratio >= 1 ? "EXCEEDED" : ratio >= 0.8 ? "WARN" : "OK";
    lines.push(
      `Daily Budget: $${spend.toFixed(4)} / $${options.dailyBudgetUsd.toFixed(4)} (${pct}%, ${status})`,
    );
  }

  if (summary.spanCount === 0) {
    lines.push("Spans: 0");
    lines.push("No telemetry spans recorded in this window.");
    return lines.join("\n");
  }

  lines.push(`Spans: ${summary.spanCount}`);
  lines.push(
    `Tokens: input=${summary.inputTokens}, output=${summary.outputTokens}, cacheRead=${summary.cacheReadTokens}, cacheWrite=${summary.cacheWriteTokens}, thinking=${summary.thinkingTokens}`,
  );
  lines.push(
    `KV-Cache: hitRate=${(summary.cacheHitRate * 100).toFixed(1)}% | estSavings=$${summary.estimatedCacheSavingsUsd.toFixed(4)}`,
  );

  const opEntries = Object.entries(summary.byOperation).sort(
    (a, b) => b[1].costUsd - a[1].costUsd || b[1].spanCount - a[1].spanCount,
  );
  if (opEntries.length > 0) {
    lines.push("By Operation:");
    for (const [op, b] of opEntries) {
      lines.push(
        `- ${op}: $${b.costUsd.toFixed(4)} (${b.spanCount} spans, avg ${Math.round(b.avgLatencyMs)}ms)`,
      );
    }
  }

  const modelEntries = Object.entries(summary.byModel)
    .sort((a, b) => b[1].costUsd - a[1].costUsd || b[1].spanCount - a[1].spanCount)
    .slice(0, 5);
  if (modelEntries.length > 0) {
    lines.push("Top Models:");
    for (const [model, b] of modelEntries) {
      lines.push(
        `- ${model}: $${b.costUsd.toFixed(4)} (${b.spanCount} spans, in=${b.inputTokens}, out=${b.outputTokens}, cacheRead=${b.cacheReadTokens})`,
      );
    }
  }

  return lines.join("\n");
}

export function formatTraceSpans(target: string, spans: readonly TelemetrySpan[]): string {
  if (spans.length === 0) {
    return `No telemetry spans found for "${target}".`;
  }
  const lines: string[] = [
    `Trace ${target} (${spans.length} span${spans.length === 1 ? "" : "s"}):`,
  ];
  let totalCostUsd = 0;
  for (const span of spans) {
    totalCostUsd += span.costUsd;
    const model = span.model ?? "unknown";
    const tokenParts = [
      `in=${span.inputTokens}`,
      `out=${span.outputTokens}`,
      `cr=${span.cacheReadTokens}`,
      ...(span.cacheWriteTokens > 0 ? [`cw=${span.cacheWriteTokens}`] : []),
      ...(span.thinkingTokens > 0 ? [`th=${span.thinkingTokens}`] : []),
    ];
    const prefix = span.promptPrefixSha256
      ? ` | prefix=${span.promptPrefixSha256.slice(0, 8)}`
      : "";
    lines.push(
      `- [${span.status}] ${span.operation} | ${model} | ${Math.round(span.latencyMs)}ms | ${tokenParts.join(" ")} | $${span.costUsd.toFixed(4)}${prefix}`,
    );
  }
  if (spans.length > 1) {
    lines.push(`Total Cost: $${totalCostUsd.toFixed(4)}`);
  }
  return lines.join("\n");
}

function truncateSingleLine(text: string, maxLen = 160): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

export function formatUndoList(records: readonly UndoTransactionRecord[]): string {
  if (records.length === 0) {
    return "No undo checkpoints recorded.";
  }
  const lines: string[] = [`Undo Checkpoints (${records.length}):`];
  for (const rec of records) {
    const state = rec.revertedAt ? "reverted" : "active";
    const extra = rec.revertedAt ? ` | reverted=${rec.revertedAt}` : "";
    lines.push(
      `- [${state}] ${rec.taskId} | ${rec.txId} | ${rec.targetPath} | created=${rec.createdAt} expires=${rec.expiresAt}${extra}`,
    );
  }
  return lines.join("\n");
}

export function formatUndoResult(result: UndoTaskResult): string {
  const lines: string[] = [`Undo Task: ${result.taskId}`, `Reverted: ${result.revertedCount}`];
  if (result.revertedCount === 0 && result.errors.length === 0) {
    lines.push("No active (unreverted) undo checkpoints found for this task.");
    return lines.join("\n");
  }
  if (result.restoredPaths.length > 0) {
    lines.push("Restored Paths:");
    for (const p of result.restoredPaths) {
      lines.push(`- ${p}`);
    }
  }
  if (result.errors.length > 0) {
    lines.push("Errors:");
    for (const err of result.errors) {
      lines.push(`- ${err.targetPath} (${err.txId}): ${err.message}`);
    }
  }
  return lines.join("\n");
}

export function formatDigestItems(items: readonly DigestItem[], flushed = false): string {
  if (items.length === 0) {
    return flushed ? "No pending digest items to flush." : "No pending digest items.";
  }
  const header = flushed
    ? `Flushed Digest Briefing (${items.length} item${items.length === 1 ? "" : "s"}):`
    : `Pending Digest Queue (${items.length} item${items.length === 1 ? "" : "s"}):`;
  const lines: string[] = [header];

  const grouped = new Map<string, DigestItem[]>();
  for (const item of items) {
    let bucket = grouped.get(item.source);
    if (!bucket) {
      bucket = [];
      grouped.set(item.source, bucket);
    }
    bucket.push(item);
  }

  for (const [source, sourceItems] of grouped) {
    lines.push(`\n**${source}** (${sourceItems.length})`);
    for (const item of sourceItems) {
      const preview = truncateSingleLine(item.body, 140);
      lines.push(`- [${item.urgency}, score=${item.score.toFixed(1)}] ${item.title} — ${preview}`);
    }
  }
  return lines.join("\n");
}

export function extractSuggestedCommand(actionPayloadJson: string): string | undefined {
  try {
    const parsed = JSON.parse(actionPayloadJson) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "suggestedCommand" in parsed &&
      typeof (parsed as { suggestedCommand?: unknown }).suggestedCommand === "string"
    ) {
      const cmd = (parsed as { suggestedCommand: string }).suggestedCommand.trim();
      return cmd.length > 0 ? cmd : undefined;
    }
  } catch {
    // Ignore malformed JSON payloads.
  }
  return undefined;
}

export function formatDraftList(drafts: readonly StagedDraft[]): string {
  if (drafts.length === 0) {
    return "No pending staged drafts.";
  }
  const lines: string[] = [`Staged Drafts (${drafts.length}):`];
  for (const draft of drafts) {
    const preview = truncateSingleLine(draft.preview, 140);
    const suggestedCmd = extractSuggestedCommand(draft.actionPayloadJson);
    lines.push(
      `- [${draft.status}] ${draft.id} | ${draft.source} | ${draft.actionKind} | autonomy=${draft.autonomyLevel} | ${draft.title}`,
    );
    lines.push(`  ${preview}`);
    if (suggestedCmd) {
      lines.push(`  suggestedCommand: ${suggestedCmd}`);
    }
  }
  lines.push("Use /draft approve <id> or /draft dismiss <id> to resolve.");
  return lines.join("\n");
}

export function formatRecipeList(recipes: readonly ProceduralRecipe[]): string {
  if (recipes.length === 0) {
    return "No procedural recipes recorded.";
  }
  const lines: string[] = [`Procedural Recipes (${recipes.length}):`];
  for (const recipe of recipes) {
    const workers =
      recipe.workerKinds.length > 0 ? ` workers=[${recipe.workerKinds.join(",")}]` : "";
    const trigger = truncateSingleLine(recipe.triggerSignature, 120);
    lines.push(
      `- [${recipe.status}] ${recipe.slug} (v${recipe.version}) ok=${recipe.successCount} fail=${recipe.failureCount} steps=${recipe.steps.length}${workers} — ${trigger}`,
    );
  }
  lines.push("Use /recipes materialize <slug> to export a SKILL.md file.");
  return lines.join("\n");
}

export function formatSkillList(skills: readonly CrystallizedSkill[]): string {
  if (skills.length === 0) {
    return "No crystallized skills recorded.";
  }
  const lines: string[] = [`Crystallized Skills (${skills.length}):`];
  for (const skill of skills) {
    const lastUsed = skill.lastUsedAt ? `, last=${skill.lastUsedAt}` : "";
    const desc = truncateSingleLine(skill.description, 120);
    lines.push(
      `- [${skill.status}] ${skill.slug} (replays=${skill.verifiedReplayCount}, uses=${skill.usageCount}${lastUsed}) — ${desc}`,
    );
  }
  lines.push("Use /evo approve <slug> or /evo disable <slug> to update status.");
  return lines.join("\n");
}

export function formatDreamEvalResult(result: DreamEvalResult): string {
  const verdict = result.passed ? "PASS" : "FAIL";
  const lines: string[] = [
    `Memory CI: ${verdict} (${result.reason})`,
    `Sampled Queries: ${result.sampledQueries}`,
    `Hits: baseline=${result.baselineHits} -> candidate=${result.candidateHits}`,
    `Regressions: ${result.regressionCount}`,
  ];
  if (result.details.length > 0) {
    lines.push("Details:");
    for (const detail of result.details.slice(0, 20)) {
      lines.push(`- ${detail}`);
    }
    if (result.details.length > 20) {
      lines.push(`- ... (${result.details.length - 20} more)`);
    }
  }
  return lines.join("\n");
}

export interface MissionStatusInput {
  missionUrl?: string;
  muteUntil?: string | null;
  autonomy: Array<{ capability: string; level: AutonomyLevel }>;
  activity: ActivityLedgerEntry[];
  todaySpendUsd?: number;
  cacheHitRate?: number;
  pendingDraftCount?: number;
}

export function formatMissionStatus(input: MissionStatusInput): string {
  const lines: string[] = [];
  if (input.missionUrl) {
    lines.push(`Mission Control: ${input.missionUrl}`);
  }
  lines.push(
    input.muteUntil
      ? `Notifications: muted until ${input.muteUntil}`
      : "Notifications: active (unmuted)",
  );
  if (input.pendingDraftCount !== undefined) {
    lines.push(`Pending Drafts: ${input.pendingDraftCount}`);
  }
  if (input.todaySpendUsd !== undefined || input.cacheHitRate !== undefined) {
    const parts: string[] = [];
    if (input.todaySpendUsd !== undefined) {
      parts.push(`todaySpend=$${input.todaySpendUsd.toFixed(4)}`);
    }
    if (input.cacheHitRate !== undefined) {
      parts.push(`cacheHitRate=${(input.cacheHitRate * 100).toFixed(1)}%`);
    }
    lines.push(`Telemetry: ${parts.join(" | ")}`);
  }

  if (input.autonomy.length === 0) {
    lines.push("Autonomy: (default: assist)");
  } else {
    lines.push("Autonomy:");
    for (const item of input.autonomy) {
      lines.push(`- ${item.capability}: ${item.level}`);
    }
  }

  if (input.activity.length === 0) {
    lines.push("Recent Activity: none");
  } else {
    lines.push(`Recent Activity (${input.activity.length}):`);
    for (const entry of input.activity.slice(0, 10)) {
      const rationale = truncateSingleLine(entry.rationale, 120);
      lines.push(
        `- [${entry.autonomyLevel}] ${entry.trigger} -> ${entry.decision} | ${rationale} (${entry.createdAt})`,
      );
    }
  }

  return lines.join("\n");
}

export function formatEvalSummary(
  counts: EvalCaseCounts,
  runs?: readonly EvalRun[],
  cases?: readonly EvalCase[],
): string {
  const lines: string[] = [
    `Cases: total=${counts.total} (candidate=${counts.candidate}, active=${counts.active}, retired=${counts.retired})`,
  ];

  if (runs !== undefined) {
    if (runs.length === 0) {
      lines.push("Recent Runs: none");
    } else {
      lines.push(`Recent Runs (${runs.length}):`);
      for (const run of runs) {
        lines.push(
          `- ${run.id} | L1 Recall@5: ${(run.l1RecallAt5 * 100).toFixed(1)}% (${run.passed}/${run.total}) | ${run.createdAt}`,
        );
      }
    }
  }

  if (cases !== undefined) {
    if (cases.length === 0) {
      lines.push("No matching eval cases found.");
    } else {
      lines.push(`Listed Cases (${cases.length}):`);
      for (const c of cases) {
        const meta: string[] = [];
        if (c.expected) {
          meta.push(`expected=${truncateSingleLine(c.expected, 60)}`);
        }
        if (c.antiPattern) {
          meta.push(`anti=${truncateSingleLine(c.antiPattern, 60)}`);
        }
        const suffix = meta.length > 0 ? ` | ${meta.join(", ")}` : "";
        lines.push(
          `- [${c.status}/${c.category}] ${c.signalType} | ${c.id} | ${truncateSingleLine(c.input, 100)}${suffix}`,
        );
      }
    }
  }

  return lines.join("\n");
}

function formatGraphEdgeLine(
  edge: GraphEdge,
  entityNames: ReadonlyMap<string, string>,
  superseded: boolean,
): string {
  const srcName = entityNames.get(edge.srcId) ?? edge.srcId;
  const dstName = entityNames.get(edge.dstId) ?? edge.dstId;
  if (superseded) {
    const by = edge.supersededBy ? `, by ${edge.supersededBy}` : "";
    return `- [superseded] ${srcName} --[${edge.predicate}]--> ${dstName}: ${edge.factText} (${edge.validFrom} → ${edge.validTo ?? "unknown"}${by})`;
  }
  return `- ${srcName} --[${edge.predicate}]--> ${dstName}: ${edge.factText} (since ${edge.validFrom}, conf=${edge.confidence.toFixed(2)})`;
}

export function formatGraphEntity(
  queryResult: GraphEntityQueryResult | null,
  history?: GraphEntityQueryResult | null,
): string {
  const primary = queryResult ?? history ?? null;
  if (!primary) {
    return "Entity not found in L1 Context Graph.";
  }

  const { entity } = primary;
  const entityNames = new Map<string, string>([[entity.id, entity.name]]);
  for (const neighbor of queryResult?.neighbors ?? []) {
    entityNames.set(neighbor.id, neighbor.name);
  }
  for (const neighbor of history?.neighbors ?? []) {
    entityNames.set(neighbor.id, neighbor.name);
  }

  const activeEdges = queryResult
    ? queryResult.edges
    : (history?.edges ?? []).filter((edge) => !edge.validTo);
  const supersededEdges = (history?.edges ?? []).filter((edge) => Boolean(edge.validTo));

  const lines: string[] = [`Entity: ${entity.name} (${entity.entityType}) [id=${entity.id}]`];
  if (entity.aliases.length > 0) {
    lines.push(`Aliases: ${entity.aliases.join(", ")}`);
  }
  if (entity.summary) {
    lines.push(`Summary: ${entity.summary}`);
  }
  lines.push(`Timeline: ${activeEdges.length} active, ${supersededEdges.length} superseded`);

  if (activeEdges.length === 0) {
    lines.push("Active Edges: none");
  } else {
    lines.push(`Active Edges (${activeEdges.length}):`);
    for (const edge of activeEdges) {
      lines.push(formatGraphEdgeLine(edge, entityNames, false));
    }
  }

  if (supersededEdges.length > 0) {
    lines.push(`Superseded History (${supersededEdges.length}):`);
    for (const edge of supersededEdges) {
      lines.push(formatGraphEdgeLine(edge, entityNames, true));
    }
  }

  return lines.join("\n");
}

export interface EvalFeedbackSignalInput {
  category: "dream_conflict" | "worker_first_pass";
  signalType: string;
  sourceSessionId?: string;
  sourceTraceId?: string;
  input: string;
  expected?: string;
  antiPattern?: string;
}

export function recordEvalFeedbackSafe(
  memory: MemoryStore,
  input: EvalFeedbackSignalInput,
  log?: (msg: string) => void,
): void {
  try {
    const trimmedInput = input.input.trim();
    if (!trimmedInput) {
      return;
    }
    memory.evals.recordFeedbackSignal({
      ...input,
      input: trimmedInput,
    });
  } catch (err) {
    log?.(`eval feedback record error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function runOfflineRecallEvalForMemory(
  memory: MemoryStore,
): Promise<OfflineRecallEvalResult> {
  return memory.evals.runOfflineRecallEval(async (query) => {
    const res = await memory.l1.recallHybrid(query, { limit: 5 });
    return [
      ...res.slots.map((s) => `${s.key}: ${s.value}`),
      ...res.topics.map((t) => `${t.title}: ${t.summary}`),
      ...res.narratives.map((n) => n.content),
    ];
  });
}

export function buildHelpCard(): LayeredCard {
  return makeSystemCard(
    "Nano 常用指令 (/help)",
    [
      "**诊断与会话**",
      "- `/doctor` — 系统健康自检（LLM / 飞书 WS / 会话池 / L1 Vector / Worktrees / 定时）",
      "- `/new` — 重置当前话题会话上下文",
      "- `/compact` — 压缩当前会话并写入 L2 摘要与 L3 归档",
      "- `/prompt-budget` — 查看 16KB 三区 System Prompt 预算占用",
      "- `/cost [today|7d|30d]` — 查看 LLM Token 用量、费用、KV-Cache 命中率与预算状态",
      "- `/trace <id>` — 按 traceId 或 sessionId 查看调用链 Span 明细",
      "- `/eval [status|run|failures]` — 查看反馈评估集统计、运行离线 Recall@5 评测或列出候选失败用例",
      "",
      "**记忆与 Dreaming**",
      "- `/slots` — 查看 L1 State Slots 当前权威状态",
      "- `/recap` — 查看最新 L2 Rolling Recap",
      "- `/graph <entity>` — 查询 L1 双时态上下文图谱实体及活跃/历史边",
      "- `/obelisk <关键词>` — 检索 Obelisk / L3 历史工程账本",
      "- `/dream [status|diff|rollback|now [--force]|proposals|approve <id>|reject <id>]`",
      "",
      "**任务与 Worktrees**",
      "- `/tasks` — 查看任务状态",
      "- `/dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <目标>`",
      "- `/approve <id>` / `/deny <id>` / `/resume <id> [回答]` — 审批或恢复阻塞任务",
      "- `/msg <id> <内容>` / `/inspect <id>` — 向运行中 Worker 发指令或查看尾部输出",
      "- `/cancel-wave <waveId>` — 取消并行波次",
      "- `/worktrees [prune [--force]]` / `/merge <taskId>` / `/discard <taskId>`",
      "- `/undo [list|<taskId>]` — 查看可撤销快照检查点或回滚指定任务的文件变更",
      "- `/routes [limit]` / `/tern` (`/herdr`)",
      "",
      "**提醒与定时**",
      "- `/digest [flush]` — 查看待推送摘要队列或立即打包刷出简报",
      "- `/remind <时间> <内容>` / `/reminders [--all]` / `/remind snooze <id> [分钟]` / `/remind del <id>` / `/remind test`",
      "- `/cron [list|add|del]`",
      "",
      "**自治与 Mission Control**",
      "- `/center [refresh|reset]` — 刷新或重置 Today's Command Center 实时看板卡片",
      "- `/evo [skills|approve <slug>|disable <slug>|memory-ci]` — 管理结晶技能或运行 Memory CI 影子评测",
      "- `/draft [list|approve <id>|dismiss <id>]` — 查看、批准或忽略 Draft-First 待确认草稿",
      "- `/recipes [list|materialize <slug>]` — 查看程序化配方或导出 SKILL.md",
      "- `/mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>]` — 查看 Mission Control 状态、静音通知或调整自治等级",
    ].join("\n"),
  );
}

export async function buildDoctorCard(options: BuildDoctorCardOptions): Promise<LayeredCard> {
  const env = options.env ?? process.env;
  const sections: string[] = [];

  // 1. LLM 模型
  try {
    const detectedKeys = ENV_LLM_API_KEYS.filter((k) => {
      const value = env[k];
      return typeof value === "string" && value.trim().length > 0;
    });
    const provider =
      env.PA_PROVIDER?.trim() ||
      (env.GEMINI_API_KEY?.trim()
        ? "google"
        : env.DEEPSEEK_API_KEY?.trim()
          ? "deepseek"
          : "未设置");
    const model =
      env.PA_MODEL?.trim() ||
      (provider === "google"
        ? "gemini-4-helium"
        : provider === "deepseek"
          ? "deepseek-flash"
          : "未设置");
    const thinking = env.PA_THINKING_LEVEL?.trim() || "off";
    const fallback = env.PA_FALLBACK_MODELS?.trim() || "auto";
    sections.push(
      [
        "**LLM 模型**",
        `- Provider: ${provider} | Model: ${model} | Thinking: ${thinking}`,
        `- 已检测 Key: ${detectedKeys.length > 0 ? detectedKeys.join(", ") : "无"}`,
        `- Fallback: ${fallback}`,
      ].join("\n"),
    );
  } catch (err) {
    sections.push(`**LLM 模型**\n- 检查失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. 飞书连接
  if (options.feishuHealth) {
    const h = options.feishuHealth;
    const lines = [
      "**飞书连接**",
      `- 模式: ${h.mode} | 状态: ${h.state}`,
      `- WS 错误: ${h.wsErrorCount} (连续 ${h.consecutiveErrors}) | 重连次数: ${h.reconnectCount}`,
      `- 最近入站: ${h.lastInboundAt ?? "无"}`,
    ];
    if (h.lastError) {
      const shortErr = h.lastError.replace(/\s+/g, " ").trim().slice(0, 120);
      lines.push(`- 最近错误: ${shortErr}`);
    }
    sections.push(lines.join("\n"));
  } else {
    sections.push("**飞书连接**\n- 未启用");
  }

  // 3. Tern / Herdr (fast fs.existsSync only)
  try {
    const ternSock =
      env.TERN_SOCKET_PATH?.trim() ||
      env.TERN_DAEMON_SOCKET?.trim() ||
      path.join(os.homedir(), ".config", "tern", "tern.sock");
    const herdrSock =
      env.HERDR_SOCKET_PATH?.trim() || path.join(os.homedir(), ".config", "herdr", "herdr.sock");
    const ternExists = fs.existsSync(ternSock);
    const herdrExists = fs.existsSync(herdrSock);
    const ternStatus = ternExists ? "存在" : "未找到（direct spawn 自动降级已启用）";
    const herdrStatus = herdrExists ? "存在" : "未找到";
    sections.push(
      [
        "**Tern / Herdr**",
        `- Tern Socket: ${ternStatus} (${ternSock})`,
        `- Herdr Socket: ${herdrStatus} (${herdrSock})`,
      ].join("\n"),
    );
  } catch (err) {
    sections.push(
      `**Tern / Herdr**\n- 检查失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Run async read-only probes in parallel
  const [obeliskResult, worktreesResult] = await Promise.allSettled([
    options.memory.obelisk.status(),
    options.supervisor.listWorktrees(options.repoRoot),
  ]);

  // 4. Obelisk 账本
  if (obeliskResult.status === "fulfilled") {
    const st = obeliskResult.value;
    const shortDetail = st.detail.replace(/\s+/g, " ").trim().slice(0, 140);
    sections.push(
      [
        "**Obelisk 账本**",
        `- Available: ${st.available} | Source: ${st.source}`,
        `- 详情: ${shortDetail || "无"}`,
      ].join("\n"),
    );
  } else {
    const reason =
      obeliskResult.reason instanceof Error
        ? obeliskResult.reason.message
        : String(obeliskResult.reason);
    sections.push(`**Obelisk 账本**\n- 检查失败: ${reason}`);
  }

  // 5. 任务状态
  try {
    const tasks = options.supervisor.listTasks();
    const blocked = tasks.filter((t) => t.status === "blocked");
    const queued = tasks.filter((t) => t.status === "queued");
    const failed = tasks.filter((t) => t.status === "failed");
    const active = tasks.filter(
      (t) => t.status === "running" || t.status === "blocked" || t.status === "queued",
    );
    const lines = [
      "**任务状态**",
      `- 活跃: ${active.length} | 阻塞: ${blocked.length} | 排队: ${queued.length} | 失败: ${failed.length}`,
    ];
    if (options.activeRouterSessions !== undefined) {
      lines.push(`- Router 会话池: ${options.activeRouterSessions} 个活跃会话`);
    }
    if (blocked.length > 0) {
      const ids = blocked
        .slice(0, 5)
        .map((t) => t.taskId)
        .join(", ");
      const more = blocked.length > 5 ? ` 等 ${blocked.length} 个` : "";
      lines.push(`- 阻塞任务: ${ids}${more}（可用 /approve <id> 或 /deny <id> 处理）`);
    }
    sections.push(lines.join("\n"));
  } catch (err) {
    sections.push(`**任务状态**\n- 检查失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 6. Worktrees
  if (worktreesResult.status === "fulfilled") {
    const orphans = worktreesResult.value.filter((wt) => wt.state === "orphan");
    const hint = orphans.length > 0 ? "（可运行 /worktrees prune 清理）" : "";
    sections.push(`**Worktrees**\n- Orphan: ${orphans.length}${hint}`);
  } else {
    const reason =
      worktreesResult.reason instanceof Error
        ? worktreesResult.reason.message
        : String(worktreesResult.reason);
    sections.push(`**Worktrees**\n- 检查失败: ${reason}`);
  }

  // 7. 定时与记忆
  try {
    const enabledReminders = options.reminderService.listReminders({
      includeDisabled: false,
    }).length;
    const cronCount = options.cronScheduler.listJobs().length;
    const dream = options.memory.dream.getStatus();
    const lastRunDate = dream.latestRun?.runDate ?? "无";
    const proposalHint = dream.pendingL0ProposalCount > 0 ? "（可用 /dream proposals 查看）" : "";
    const vecStats = options.memory.l1.vectors.stats();
    const vecProvider = vecStats.providerModel
      ? `${vecStats.providerModel} (${vecStats.dims}d)`
      : "disabled";
    sections.push(
      [
        "**定时与记忆**",
        `- 启用提醒: ${enabledReminders} | Cron 任务: ${cronCount}`,
        `- Dreaming: 最近运行 ${lastRunDate} | 待审批 L0 提案: ${dream.pendingL0ProposalCount}${proposalHint}`,
        `- L1 Vector: sqlite-vec=${vecStats.vec0Available ? "ready" : "fallback"} | model=${vecProvider} | indexed=${vecStats.indexedCount}`,
      ].join("\n"),
    );
  } catch (err) {
    sections.push(
      `**定时与记忆**\n- 检查失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return makeSystemCard("Nano 健康自检 (/doctor)", sections.join("\n\n"));
}

export function formatTernStatusBody(params: {
  status: TernStatus;
  sessions: TernSessionInfo[];
  agents: InstalledAgentCheck[];
  pool: HerdrPoolAgentStatus[];
}): string {
  const { status, sessions, agents, pool } = params;
  const agentLines = agents.map(
    (a) => `  - ${a.kind}: ${a.installed ? `installed (${a.path})` : "missing"}`,
  );
  const poolLines = pool.map((entry) => {
    const cooldown = entry.coolingDown
      ? ` (cooldown ${Math.ceil(entry.cooldownRemainingMs / 1000)}s)`
      : "";
    return `  - ${entry.agent}: ${entry.active}/${entry.limit}${cooldown}`;
  });
  const lines = [
    `Tern Daemon Available: ${status.available}`,
    `Sessions: ${status.sessionCount} (listed: ${sessions.length}) | Panes: ${status.paneCount} | Clients: ${status.clientCount}`,
    "Installed CLIs:",
    ...agentLines,
  ];
  if (poolLines.length > 0) {
    lines.push("Overflow Pool:", ...poolLines);
  }
  return lines.join("\n");
}

export function formatWorktreesBody(items: WorktreeSummary[]): string {
  if (items.length === 0) {
    return "No active or managed worktrees found.";
  }
  return items
    .map(
      (item) =>
        `- [${item.state}] ${item.taskId ?? "(orphan)"} branch=${item.branch ?? "n/a"} ahead=${item.aheadCount} dirty=${item.dirty} files=${item.changedFilesCount} path=${item.worktreePath}`,
    )
    .join("\n");
}

export function formatPruneWorktreesBody(res: PruneOrphanWorktreesResult): string {
  if (res.pruned.length === 0 && res.skippedDirty.length === 0) {
    return "No orphan worktrees to prune.";
  }
  const lines: string[] = [];
  if (res.pruned.length > 0) {
    lines.push(`Pruned (${res.pruned.length}):`);
    for (const wtPath of res.pruned) {
      lines.push(`- ${wtPath}`);
    }
  } else {
    lines.push("Pruned (0): none");
  }
  if (res.skippedDirty.length > 0) {
    lines.push(
      `Skipped dirty (${res.skippedDirty.length}): (use /worktrees prune --force to remove)`,
    );
    for (const wtPath of res.skippedDirty) {
      lines.push(`- ${wtPath}`);
    }
  }
  return lines.join("\n");
}

export type ParsedMergeCommand =
  | { ok: true; taskId: string; strategy?: WorktreeMergeStrategy }
  | { ok: false; title: string; message: string };

export function parseMergeCommand(line: string): ParsedMergeCommand {
  const usage: ParsedMergeCommand = {
    ok: false,
    title: "Usage",
    message: "Usage: /merge <taskId> [--strategy=squash|ff-only|merge]",
  };
  const trimmed = line.trim();
  const rest =
    trimmed === "/merge"
      ? ""
      : trimmed.startsWith("/merge ")
        ? trimmed.slice("/merge".length).trim()
        : trimmed;
  if (!rest) {
    return usage;
  }

  const tokens = rest.split(/\s+/).filter(Boolean);
  let taskId: string | undefined;
  let strategy: WorktreeMergeStrategy | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith("--strategy=")) {
      const rawStrategy = token.slice("--strategy=".length);
      const parsedStrategy = WorktreeMergeStrategySchema.safeParse(rawStrategy);
      if (!parsedStrategy.success) {
        return {
          ok: false,
          title: "Invalid Strategy",
          message: `Unsupported merge strategy "${rawStrategy}". Use squash, ff-only, or merge.`,
        };
      }
      strategy = parsedStrategy.data;
      continue;
    }
    if (token === "--strategy") {
      const rawStrategy = tokens[i + 1];
      if (!rawStrategy) {
        return usage;
      }
      const parsedStrategy = WorktreeMergeStrategySchema.safeParse(rawStrategy);
      if (!parsedStrategy.success) {
        return {
          ok: false,
          title: "Invalid Strategy",
          message: `Unsupported merge strategy "${rawStrategy}". Use squash, ff-only, or merge.`,
        };
      }
      strategy = parsedStrategy.data;
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      return usage;
    }
    if (taskId !== undefined) {
      return usage;
    }
    taskId = token;
  }

  if (!taskId) {
    return usage;
  }
  const normalizedTaskId = parseAgentRef(taskId);
  if (!normalizedTaskId) {
    return usage;
  }
  return strategy
    ? { ok: true, taskId: normalizedTaskId, strategy }
    : { ok: true, taskId: normalizedTaskId };
}

export function formatMergeResultCard(result: WorktreeMergeResult): LayeredCard {
  let title: string;
  let status: string;
  const lines: string[] = [result.message];

  switch (result.status) {
    case "merged": {
      const isAlreadyMerged = result.message.toLowerCase().includes("already merged");
      title = isAlreadyMerged ? "Worktree Already Merged" : "Worktree Merged";
      status = "completed";
      if (result.strategy) lines.push(`Strategy: ${result.strategy}`);
      if (result.branch) lines.push(`Branch: ${result.branch}`);
      if (result.targetBranch) lines.push(`Target: ${result.targetBranch}`);
      if (result.commitSha) lines.push(`Commit: ${result.commitSha}`);
      lines.push(`Cleaned: ${result.cleaned}`);
      break;
    }
    case "no_changes":
      title = "Worktree Has No Changes";
      status = "completed";
      lines.push(`Cleaned: ${result.cleaned}`);
      break;
    case "conflict":
      title = "Worktree Merge Conflict";
      status = "blocked";
      if (result.conflictedFiles.length > 0) {
        lines.push("Conflicted files:");
        for (const file of result.conflictedFiles) {
          lines.push(`- ${file}`);
        }
      }
      lines.push(`Resolve conflicts in the worktree or run /discard ${result.taskId}.`);
      break;
    case "dirty_main_repo":
      title = "Main Repo Dirty";
      status = "blocked";
      lines.push("Commit or stash changes in the main repo before merging.");
      break;
    case "missing_worktree":
      title = result.message.toLowerCase().includes("already discarded")
        ? "Worktree Already Discarded"
        : "Worktree Not Found";
      status = "failed";
      break;
    case "error":
      title = "Worktree Merge Failed";
      status = "failed";
      break;
    default: {
      const _exhaustive: never = result.status;
      return _exhaustive;
    }
  }

  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title,
    body: lines.join("\n"),
    taskId: result.taskId,
    status,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

export type ParsedCancelWaveCommand =
  { ok: true; waveId: string } | { ok: false; title: string; message: string };

export function parseCancelWaveCommand(line: string): ParsedCancelWaveCommand {
  const usage: ParsedCancelWaveCommand = {
    ok: false,
    title: "Usage",
    message: "Usage: /cancel-wave <waveId>",
  };
  const trimmed = line.trim();
  const rest =
    trimmed === "/cancel-wave"
      ? ""
      : trimmed.startsWith("/cancel-wave ")
        ? trimmed.slice("/cancel-wave".length).trim()
        : trimmed;
  if (!rest) {
    return usage;
  }
  const tokens = rest.split(/\s+/).filter(Boolean);
  if (tokens.length !== 1 || !tokens[0]) {
    return usage;
  }
  return { ok: true, waveId: tokens[0] };
}

export function formatCancelWaveCard(result: CancelWaveResult): LayeredCard {
  const lines = [
    `WaveId: ${result.waveId}`,
    `Status: ${result.status}`,
    result.cancelledTaskIds.length > 0
      ? `CancelledTasks (${result.cancelledTaskIds.length}): ${result.cancelledTaskIds.join(", ")}`
      : "CancelledTasks: none",
  ];
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title:
      result.status === "cancelled"
        ? `Wave Cancelled (${result.waveId})`
        : `Wave Cancel Result (${result.waveId})`,
    body: lines.join("\n"),
    status: result.status,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

export function formatSettledInterruptedWavesCard(
  waves: DurableWaveRecord[],
  getTaskStatus: (taskId: string) => TaskStatus | undefined,
): LayeredCard {
  const lines = waves.map((wave) => {
    let completed = 0;
    let interrupted = 0;
    let failed = 0;
    let cancelled = 0;
    for (const taskId of wave.taskIds) {
      const status = getTaskStatus(taskId);
      if (status === "completed") completed += 1;
      else if (status === "interrupted") interrupted += 1;
      else if (status === "failed") failed += 1;
      else if (status === "cancelled") cancelled += 1;
    }
    const extraParts: string[] = [];
    if (failed > 0) extraParts.push(`失败 ${failed}`);
    if (cancelled > 0) extraParts.push(`已取消 ${cancelled}`);
    const extra = extraParts.length > 0 ? `，${extraParts.join("，")}` : "";
    const goalSuffix = wave.goal ? ` — ${wave.goal}` : "";
    return `- ${wave.waveId} [${wave.status}] 已完成 ${completed}/${wave.totalCount}，中断 ${interrupted}${extra}${goalSuffix}`;
  });
  return makeSystemCard(`Recovered ${waves.length} Interrupted Wave(s)`, lines.join("\n"));
}

export function formatDiscardResultCard(result: DiscardWorktreeResult): LayeredCard {
  let title: string;
  let status: string;

  switch (result.status) {
    case "discarded":
      title = "Worktree Discarded";
      status = "discarded";
      break;
    case "already_discarded":
      title = "Worktree Already Discarded";
      status = "discarded";
      break;
    case "already_merged":
      title = "Worktree Already Merged";
      status = "merged";
      break;
    case "missing_worktree":
      title = "Worktree Not Found";
      status = "failed";
      break;
    case "error":
      title = "Worktree Discard Failed";
      status = "failed";
      break;
    default: {
      const _exhaustive: never = result.status;
      return _exhaustive;
    }
  }

  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title,
    body: result.message,
    taskId: result.taskId,
    status,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

export function parseDispatchArgs(
  rawRest: string,
  cwd: string = process.cwd(),
  repoRoot?: string,
): ParsedDispatchCommand {
  const rest = rawRest.trim();
  const spaceIdx = rest.indexOf(" ");
  const kind = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).trim();

  if (kind === "dreaming") {
    const tail = spaceIdx === -1 ? "" : rest.slice(spaceIdx + 1).trim();
    const force = tail === "force" || tail === "--force";
    const goal = tail && !force ? tail : "Run dreaming memory consolidation";
    const taskId = `dreaming-${randomUUID().slice(0, 8)}`;
    return {
      ok: true,
      spec: {
        taskId,
        workerKind: "dreaming",
        goal,
        instructions: goal,
        metadata: { triggerMode: "manual", force },
      },
      ...(force ? { summarySuffix: " (force=true)" } : {}),
    };
  }

  if (spaceIdx === -1) {
    return {
      ok: false,
      title: "Usage",
      message:
        "/dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <goal>",
    };
  }

  let goal = rest.slice(spaceIdx + 1).trim();
  let herdrAgent: HerdrAgentSelection | undefined;
  if (kind === "herdr") {
    const nextSpace = goal.indexOf(" ");
    const maybeAgent = nextSpace === -1 ? goal : goal.slice(0, nextSpace);
    if (
      maybeAgent === "auto" ||
      maybeAgent === "agy" ||
      maybeAgent === "codex" ||
      maybeAgent === "devin" ||
      maybeAgent === "gemini" ||
      maybeAgent === "pi"
    ) {
      herdrAgent = maybeAgent;
      goal = nextSpace === -1 ? "" : goal.slice(nextSpace + 1).trim();
    } else {
      herdrAgent = "auto";
    }
    if (!goal) {
      return {
        ok: false,
        title: "Usage",
        message: "/dispatch herdr [auto|agy|codex|devin|gemini|pi] <goal>",
      };
    }
  }

  if (
    kind !== "pi" &&
    kind !== "headless" &&
    kind !== "ego" &&
    kind !== "sedna" &&
    kind !== "cua" &&
    kind !== "herdr"
  ) {
    return {
      ok: false,
      title: "Invalid Worker",
      message: `Unsupported workerKind "${kind}". Use "pi", "headless", "ego", "sedna", "cua", "herdr", or "dreaming".`,
    };
  }

  const taskId = `${kind}-${randomUUID().slice(0, 8)}`;
  const normalizedRepoRoot = repoRoot?.trim() || undefined;
  return {
    ok: true,
    spec: {
      taskId,
      workerKind: kind,
      ...(herdrAgent ? { herdrAgent } : {}),
      goal,
      instructions: goal,
      cwd,
      ...(normalizedRepoRoot && (kind === "pi" || kind === "herdr")
        ? { repoRoot: normalizedRepoRoot }
        : {}),
    },
  };
}

export function formatSlotsCard(memory: MemoryStore): LayeredCard {
  const slots = memory.l1.slots.listSlots();
  const body =
    slots.length === 0
      ? "No L1 state slots set."
      : slots
          .map((s) => `${s.key} = ${s.value} (v${s.version}, source=${s.source ?? "none"})`)
          .join("\n");
  const provenance: MemoryProvenance[] = slots.map((s) =>
    MemoryProvenanceSchema.parse({
      layer: "L1_SLOT",
      refId: s.key,
      label: `${s.key}=${s.value}`,
      timestamp: s.updatedAt,
    }),
  );
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "memory",
    title: "L1 State Slots",
    body,
    provenance,
    createdAt: new Date().toISOString(),
  });
}

export function formatRecapBody(memory: MemoryStore): string {
  const recap = memory.l2.getLatestRecap();
  if (!recap) {
    return "No L2 rolling recap recorded yet.";
  }
  return [
    `Goal: ${recap.goal}`,
    `State: ${recap.state}`,
    `Decisions: ${recap.decisions.join("; ") || "none"}`,
    `Artifacts: ${recap.artifacts.join("; ") || "none"}`,
    `Risks: ${recap.risks.join("; ") || "none"}`,
    `Next: ${recap.next.join("; ") || "none"}`,
    `LedgerSession: ${recap.ledgerSessionId}`,
  ].join("\n");
}

export function formatTasksBody(supervisor: TaskSupervisor): string {
  const tasks = supervisor.listTasks();
  if (tasks.length === 0) {
    return "No tasks dispatched yet.";
  }
  return tasks
    .map(
      (t) =>
        `${t.taskId} [${t.workerKind}] status=${t.status} goal="${t.goal}"${t.blockReason ? ` (${t.blockReason})` : ""}`,
    )
    .join("\n");
}

export function formatCronJobsBody(cronScheduler: CronScheduler): string {
  const jobs = cronScheduler.listJobs();
  if (jobs.length === 0) {
    return "No cron jobs scheduled.";
  }
  return jobs
    .map(
      (job) =>
        `${job.name} [${job.actionKind}] expr="${job.scheduleExpr}" enabled=${job.enabled} next=${job.nextRunAt ?? "none"} last=${job.lastStatus ?? "never"}`,
    )
    .join("\n");
}

export function formatPromptBudgetBody(router: ThinRouter): string {
  const report = router.getSystemPromptBudgetReport();
  return [
    `Total: ${report.totalBytes} / ${report.maxTotalBytes} B`,
    `Zone A (L0): ${report.zoneABytes} / ${report.maxZoneABytes} B (sha256=${report.l0Sha256.slice(0, 12)}...)`,
    `Zone B (Dreamed): ${report.zoneBBytes} / ${report.maxZoneBBytes} B (evicted=${report.evictedCount})`,
    `Zone C (Runtime): ${report.zoneCBytes} / ${report.maxZoneCBytes} B`,
  ].join("\n");
}

export function formatObeliskSearchCard(
  query: string,
  result: Awaited<ReturnType<MemoryStore["obelisk"]["search"]>>,
): LayeredCard {
  const body =
    result.hits.length === 0
      ? `No Obelisk/L3 hits matched "${query}" (source=${result.source}).`
      : [
          `Source: ${result.source}`,
          ...result.hits.map((h) => `- ${h.id} (${h.createdAt}): ${h.title} — ${h.snippet}`),
        ].join("\n");
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "memory",
    title: "Obelisk Search",
    body,
    provenance: result.provenance,
    createdAt: new Date().toISOString(),
  });
}

export function formatInspectBody(snapshot: WorkerInspectResult): string {
  const lines: string[] = [
    `Worker: ${snapshot.workerKind} | Status: ${snapshot.status}`,
    `Goal: ${snapshot.goal}`,
  ];
  if (snapshot.blockKind || snapshot.blockReason) {
    lines.push(
      `Block: ${snapshot.blockKind ?? "blocked"}${snapshot.blockReason ? ` — ${snapshot.blockReason}` : ""}`,
    );
  }
  if (snapshot.recentEvents.length > 0) {
    lines.push("Recent Events:");
    for (const ev of snapshot.recentEvents) {
      lines.push(`  - [${ev.eventType}] ${ev.summary}`);
    }
  } else {
    lines.push("Recent Events: none");
  }
  if (snapshot.recentMessages.length > 0) {
    lines.push("Recent Messages:");
    for (const msg of snapshot.recentMessages) {
      lines.push(`  - [${msg.direction}/${msg.mode}] ${msg.text}`);
    }
  } else {
    lines.push("Recent Messages: none");
  }
  if (snapshot.outputMeta) {
    const metaParts: string[] = [
      `total=${snapshot.outputMeta.totalLines} lines / ${snapshot.outputMeta.totalBytes} bytes`,
    ];
    if (snapshot.outputMeta.mode) {
      metaParts.push(`mode=${snapshot.outputMeta.mode}`);
    }
    if (snapshot.outputMeta.matchCount !== undefined) {
      metaParts.push(`matches=${snapshot.outputMeta.matchCount}`);
    }
    if (snapshot.outputMeta.artifactPath) {
      metaParts.push(`artifact=${snapshot.outputMeta.artifactPath}`);
    }
    lines.push(`Output Meta: ${metaParts.join(" | ")}`);
  }
  if (snapshot.outputTail !== undefined) {
    lines.push(`Output Tail (truncated=${snapshot.truncated}):`);
    lines.push(snapshot.outputTail.trimEnd() || "(empty)");
  } else {
    lines.push(`Output Tail: (none, truncated=${snapshot.truncated})`);
  }
  return lines.join("\n");
}

export interface CliRuntime {
  memory: MemoryStore;
  supervisor: TaskSupervisor;
  router: ThinRouter;
  dreamScheduler: DreamScheduler;
  cronScheduler: CronScheduler;
  reminderService: ReminderService;
  startupCatchUpPromise?: Promise<DreamRunRecord | null>;
  socketClient: SocketBusClient;
  channel: CliChannel;
  handleLine: (line: string) => Promise<boolean>;
  close: () => Promise<void>;
}

/**
 * Loads `.env` from `cwd` into `process.env` without overwriting existing variables
 * and without ever logging secret values.
 */
export function loadDotEnv(cwd: string = process.cwd()): void {
  const envPath = path.join(cwd, ".env");
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export async function createCliRuntime(options: CliChannelOptions = {}): Promise<CliRuntime> {
  loadDotEnv(process.cwd());
  const dataDir = options.dataDir ?? path.resolve(process.cwd(), "data");
  const dbPath = options.dbPath ?? path.join(dataDir, "memory.db");
  const l0Dir = options.l0Dir ?? path.join(dataDir, "l0");
  const socketPath = options.socketPath ?? defaultSocketPath("pa-cli");
  const repoRoot = options.repoRoot?.trim() || undefined;

  const { routerSessionDir, workerSessionDir } = resolveSessionDirs({
    dataDir: options.dataDir,
    routerSessionDir: options.routerSessionDir,
    workerSessionDir: options.workerSessionDir,
  });

  const memory = new MemoryStore({
    dbPath,
    l0Dir,
    embeddingProvider: createEmbeddingProviderFromEnv(),
  });
  const dreamGenerator = options.dreamGenerator ?? createDeepSeekDreamPatchGenerator();
  const tern = new TernAdapter();
  const artifactDir = path.join(dataDir, "artifacts");
  const supervisor = new TaskSupervisor({
    socketPath,
    ledger: memory.l3,
    tern,
    storePath: path.join(dataDir, "supervisor.db"),
    artifactDir,
  });
  supervisor.registerRunner(
    "pi",
    new PiWorker(workerSessionDir ? { sessionDir: workerSessionDir } : {}),
  );
  supervisor.registerRunner("headless", new HeadlessWorker({ artifactDir }));
  supervisor.registerRunner("ego", new EgoBrowserWorker({ workerKind: "ego" }));
  supervisor.registerRunner("sedna", new EgoBrowserWorker({ workerKind: "sedna" }));
  supervisor.registerRunner(
    "cua",
    new CuaWorker(workerSessionDir ? { sessionDir: workerSessionDir } : {}),
  );
  supervisor.registerRunner("herdr", new TernAgentWorker({ tern }));
  supervisor.registerRunner("dreaming", new DreamingWorker({ memory, generator: dreamGenerator }));
  const recovery = supervisor.recover();
  await supervisor.start();

  const channel = new CliChannel({
    color: options.color,
    output: options.output,
  });

  if (recovery.recoveredBlocked.length > 0) {
    const lines = recovery.recoveredBlocked.map(
      (t) =>
        `- ${t.taskId} [${t.workerKind}] ${t.blockReason ?? "blocked"} — /approve ${t.taskId} | /deny ${t.taskId} | /resume ${t.taskId}`,
    );
    await channel.sendCard(
      makeSystemCard(
        `Recovered ${recovery.recoveredBlocked.length} Blocked Task(s)`,
        lines.join("\n"),
      ),
    );
  }
  if (recovery.settledInterruptedWaves.length > 0) {
    await channel.sendCard(
      formatSettledInterruptedWavesCard(
        recovery.settledInterruptedWaves,
        (taskId) => supervisor.getTask(taskId)?.status,
      ),
    );
  }

  const dailyBudgetUsd = parseDailyBudgetUsd(process.env);
  const maxToolCallsPerTurn = parseMaxToolCallsPerTurn(process.env);
  const calmGuard =
    options.calmGuard ??
    new CalmGuard({
      ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
      maxToolCallsPerTurn,
    });
  const attentionRouter = new AttentionRouter({
    calmGuard,
    getSourceWeight: (src) => memory.digestQueue.getSourceWeight(src),
  });
  let dreamScheduler!: DreamScheduler;
  let suppressRawExitDepth = 0;
  const forwardedRouterCardIds = new Set<string>();

  interface WaveDispatchedInfo {
    waveId: string;
    goal?: string;
    wakeMode: WaveWakeMode;
    taskIds: string[];
    specs: WorkerTaskSpec[];
  }
  interface WaveCompletionMeta {
    waveId: string;
    goal?: string;
    status?: WaveStatus;
  }
  interface WorkerCompletionOptions {
    consumedTaskIds?: string[];
    waveMeta?: WaveCompletionMeta;
  }
  type WorkerCompletionUpdateWithWave = WorkerCompletionUpdate & {
    waveIndex?: number;
    worktree?: ReceiptWorktreeSummary;
  };
  type ThinRouterOptionsWithWave = ConstructorParameters<typeof ThinRouter>[0] & {
    onWaveDispatched?: (info: WaveDispatchedInfo) => void;
  };
  type ThinRouterWithWaveCompletion = {
    handleWorkerCompletion: (
      updates: WorkerCompletionUpdate[],
      options?: WorkerCompletionOptions,
    ) => ReturnType<ThinRouter["handleWorkerCompletion"]>;
  };

  const MAX_SETTLED_WAVES = 200;
  const waveUpdates = new Map<string, Map<string, WorkerCompletionUpdateWithWave>>();
  const waveTaskIdHistory = new Map<string, Set<string>>();
  const settledWaveIds = new Set<string>();
  const dispatchedSpecs = new Map<string, WorkerTaskSpec>();

  const markWaveSettled = (waveId: string): void => {
    if (settledWaveIds.has(waveId)) {
      settledWaveIds.delete(waveId);
    }
    settledWaveIds.add(waveId);
    while (settledWaveIds.size > MAX_SETTLED_WAVES) {
      const oldest = settledWaveIds.values().next().value;
      if (oldest === undefined) {
        break;
      }
      settledWaveIds.delete(oldest);
    }
  };

  const recordWaveTaskHistory = (waveId: string, taskId: string): void => {
    let set = waveTaskIdHistory.get(waveId);
    if (!set) {
      set = new Set();
      waveTaskIdHistory.set(waveId, set);
    }
    set.add(taskId);
  };

  const storeWaveUpdate = (waveId: string, update: WorkerCompletionUpdateWithWave): void => {
    let map = waveUpdates.get(waveId);
    if (!map) {
      map = new Map();
      waveUpdates.set(waveId, map);
    }
    map.set(update.taskId, update);
    recordWaveTaskHistory(waveId, update.taskId);
  };

  const canRunWorkerCompletionCallback = (): boolean =>
    Boolean(options.enableWorkerCompletionCallback ?? true) &&
    (Boolean(options.routerBackend) || hasConfiguredLlmKey());

  const cronScheduler = new CronScheduler({
    dbPath: path.join(dataDir, "cron.db"),
    onTrigger: executeCronJob,
  });

  const reminderService = new ReminderService({
    cronScheduler,
    popupRunner: options.popupRunner,
    onCard: (card) => channel.sendCard(card),
  });

  const routerOptions: ThinRouterOptionsWithWave = {
    memory,
    supervisor,
    reminders: reminderService,
    ...(options.routerBackend ? { backend: options.routerBackend } : {}),
    sessionDir: routerSessionDir,
    persistSession: true,
    calmGuard,
    ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
    maxToolCallsPerTurn,
    channel: "cli",
    onActivity: () => {
      dreamScheduler?.recordUserActivity();
    },
    onWaveDispatched: (info) => {
      for (const taskId of info.taskIds) {
        recordWaveTaskHistory(info.waveId, taskId);
      }
    },
    onTaskDispatched: (record, spec) => {
      dispatchedSpecs.set(record.taskId, spec);
      const waveId = spec.waveId ?? record.waveId;
      if (waveId) {
        recordWaveTaskHistory(waveId, record.taskId);
      }
    },
    onCard: (card) => {
      if (suppressRawExitDepth > 0 && isRawExitOrReceiptCard(card)) {
        return;
      }
      if (card.kind === "dialogue" && !card.body.trim()) {
        return;
      }
      forwardedRouterCardIds.add(card.id);
      if (forwardedRouterCardIds.size > 200) {
        const oldest = forwardedRouterCardIds.values().next().value;
        if (oldest !== undefined) {
          forwardedRouterCardIds.delete(oldest);
        }
      }
      void channel.sendCard(card);
    },
  };
  const router = new ThinRouter(routerOptions);

  async function deliverWorkerCompletionBatch(
    batch: WorkerCompletionUpdate[],
    completionOptions?: WorkerCompletionOptions,
  ): Promise<void> {
    const sendFallback = async (): Promise<void> => {
      for (const update of batch) {
        try {
          await channel.sendCard(buildWorkerCompletionFallbackCard(update));
        } catch {
          // Best-effort fallback delivery.
        }
      }
    };

    try {
      const result = await (router as ThinRouterWithWaveCompletion).handleWorkerCompletion(
        batch,
        completionOptions,
      );
      if (!result?.reply.trim()) {
        await sendFallback();
        return;
      }
      for (const card of result.cards) {
        if (card.kind === "memory" && SUPPRESSED_PROVENANCE_TITLES.has(card.title)) {
          continue;
        }
        if (forwardedRouterCardIds.has(card.id)) {
          forwardedRouterCardIds.delete(card.id);
          continue;
        }
        try {
          await channel.sendCard(card);
        } catch {
          // Best-effort card delivery.
        }
      }
    } catch {
      await sendFallback();
    }
  }

  const completionCoalescer = createWorkerCompletionCoalescer<"cli">({
    coalesceMs: options.workerCompletionCoalesceMs,
    onFlush: async (_target, batch) => {
      await deliverWorkerCompletionBatch(batch);
    },
  });

  dreamScheduler = new DreamScheduler({
    consolidator: memory.dream,
    generator: dreamGenerator,
    prepareExternalSessions: async () => {
      try {
        await memory.obelisk.rebuildIndex();
      } catch {
        // Best-effort index refresh; ignore failures and continue dreaming.
      }
      return memory.obelisk
        .listSessionsAfter(memory.dream.getObeliskWatermark() ?? undefined)
        .catch(() => []);
    },
    canRun: () => Boolean(options.dreamGenerator || hasConfiguredLlmKey()),
    hasActiveTasks: () =>
      supervisor
        .listTasks()
        .some((t) => t.status === "running" || t.status === "blocked" || t.status === "queued"),
    config: {
      scheduleHour: DEFAULT_DREAM_SCHEDULE_HOUR,
      scheduleMinute: DEFAULT_DREAM_SCHEDULE_MINUTE,
      idleMinutes: DEFAULT_DREAM_IDLE_MINUTES,
    },
    onRunComplete: (record, ctx) => {
      const res = router.notifyDreamCompleted(record);
      if (ctx.isCatchUp && record.status === "completed" && !res.shouldSurface) {
        // Keep local interactive CLI notice for startup catch-up when clean.
        void channel.sendCard(
          makeSystemCard(
            "Dream Catch-Up Completed",
            [
              `RunDate: ${record.runDate}`,
              `Diff: ${record.diffSummary ?? "none"}`,
              `ZoneBBytes: ${record.zoneBBytes ?? "n/a"}`,
            ].join("\n"),
          ),
        );
      }
    },
  });

  let startupCatchUpPromise: Promise<DreamRunRecord | null> | undefined;
  if (options.enableDreamScheduler) {
    dreamScheduler.start();
    if (options.dreamGenerator || hasConfiguredLlmKey()) {
      startupCatchUpPromise = dreamScheduler.runStartupCatchUp().catch((err) => {
        void channel.sendCard(
          makeSystemCard("Dream Catch-Up Error", err instanceof Error ? err.message : String(err)),
        );
        return null;
      });
    }
  }

  async function executeCronJob(job: CronJob): Promise<void> {
    if (job.actionKind === "popup_reminder") {
      reminderService.triggerReminderJob(job);
      return;
    }

    const rawPayload = job.payloadJson.trim() ? JSON.parse(job.payloadJson) : {};
    if (job.actionKind === "heartbeat") {
      const payload = CliCronHeartbeatPayloadSchema.parse(rawPayload);
      const activeCount = supervisor
        .listTasks()
        .filter(
          (t) => t.status === "running" || t.status === "blocked" || t.status === "queued",
        ).length;
      const lines = [
        `Job: ${job.name}`,
        `Timestamp: ${new Date().toISOString()}`,
        `ActiveTasks: ${activeCount}`,
        ...(payload.message ? [`Message: ${payload.message}`] : []),
      ];
      await channel.sendCard(makeSystemCard("Cron Heartbeat", lines.join("\n")));
      return;
    }

    if (job.actionKind === "router_prompt") {
      const payload = CliCronRouterPromptPayloadSchema.parse(rawPayload);
      if (!options.routerBackend && !hasConfiguredLlmKey()) {
        await channel.sendCard(
          makeSystemCard(
            `Cron Skipped (${job.name})`,
            `No LLM API key configured for prompt: "${payload.prompt}"`,
          ),
        );
        return;
      }
      router.refreshMemorySnapshotIfIdle();
      await router.handleMessage(payload.prompt);
      return;
    }

    const parsedSpec = CliCronWorkerDispatchPayloadSchema.parse(rawPayload);
    const taskId = parsedSpec.taskId ?? `${parsedSpec.workerKind}-${randomUUID().slice(0, 8)}`;
    const spec: WorkerTaskSpec = {
      ...parsedSpec,
      taskId,
      instructions: parsedSpec.instructions ?? parsedSpec.goal,
      cwd: parsedSpec.cwd ?? process.cwd(),
    };
    let record: Awaited<ReturnType<typeof router.dispatchTask>>;
    try {
      record = await router.dispatchTask(spec);
    } catch (err) {
      await channel.sendCard(
        makeSystemCard(
          `Cron Worker Dispatch Blocked (${job.name})`,
          err instanceof Error ? err.message : String(err),
        ),
      );
      return;
    }
    dispatchedSpecs.set(record.taskId, { ...spec, taskId: record.taskId });
    await channel.sendCard(
      LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: `Cron Worker Dispatched (${job.name})`,
        body: `Dispatched ${record.taskId} [${record.workerKind}]: ${record.goal}`,
        taskId: record.taskId,
        status: record.status,
        provenance: [],
        createdAt: new Date().toISOString(),
      }),
    );
  }

  if (options.enableCronScheduler) {
    cronScheduler.start();
  }

  const socketClient = new SocketBusClient(supervisor.socketPath);
  socketClient.onEvent((event) => {
    if (event.type === "wave_settled") {
      if (settledWaveIds.has(event.waveId)) {
        return;
      }
      markWaveSettled(event.waveId);

      const updatesMap = waveUpdates.get(event.waveId);
      const historyIds = waveTaskIdHistory.get(event.waveId);

      waveUpdates.delete(event.waveId);
      waveTaskIdHistory.delete(event.waveId);

      if (event.wakeMode !== "all") {
        return;
      }

      const taskOrderIndex = new Map<string, number>();
      event.taskIds.forEach((taskId, idx) => {
        taskOrderIndex.set(taskId, idx);
      });

      const batch: WorkerCompletionUpdateWithWave[] = event.taskIds.map((taskId, idx) => {
        const recorded = updatesMap?.get(taskId);
        if (recorded) {
          return recorded.waveIndex !== undefined ? recorded : { ...recorded, waveIndex: idx };
        }
        const task = supervisor.getTask(taskId);
        const outcome =
          task?.status === "completed"
            ? "completed"
            : task?.status === "blocked"
              ? "blocked"
              : task?.status === "cancelled"
                ? "cancelled"
                : task?.status === "interrupted"
                  ? "interrupted"
                  : "failed";
        const fallbackUpdate: WorkerCompletionUpdateWithWave = {
          taskId,
          workerKind: task?.workerKind ?? "headless",
          ...(task?.goal ? { goal: task.goal } : {}),
          outcome,
          durationMs: 0,
          summary:
            task?.receipt?.summary ??
            task?.error ??
            (task ? `Task status: ${task.status}` : `Task ${taskId} settled`),
          waveIndex: task?.waveIndex ?? idx,
          ...(task?.receipt?.verification.evidence
            ? { evidence: task.receipt.verification.evidence }
            : {}),
          ...(task?.receipt?.fileTrails ? { fileTrails: task.receipt.fileTrails } : {}),
          ...(task?.receipt?.worktree ? { worktree: task.receipt.worktree } : {}),
        };
        return fallbackUpdate;
      });

      batch.sort((a, b) => {
        const idxA = a.waveIndex ?? taskOrderIndex.get(a.taskId) ?? Number.MAX_SAFE_INTEGER;
        const idxB = b.waveIndex ?? taskOrderIndex.get(b.taskId) ?? Number.MAX_SAFE_INTEGER;
        return idxA - idxB;
      });

      const consumedSet = new Set<string>(event.taskIds);
      if (historyIds) {
        for (const id of historyIds) {
          consumedSet.add(id);
        }
      }
      const consumedTaskIds = Array.from(consumedSet);
      const waveMeta: WaveCompletionMeta = {
        waveId: event.waveId,
        ...(event.goal ? { goal: event.goal } : {}),
        status: event.status,
      };

      if (canRunWorkerCompletionCallback()) {
        void deliverWorkerCompletionBatch(batch, { consumedTaskIds, waveMeta });
      } else {
        const lines = [
          event.goal ? `目标：${event.goal}` : undefined,
          `状态：${event.status}（完成 ${event.completedCount} · 失败 ${event.failedCount} · 取消 ${event.cancelledCount} · 中断 ${event.interruptedCount}）`,
          ...batch.map((u) => `- ${u.taskId} [${u.outcome}]: ${u.summary}`),
        ].filter((line): line is string => Boolean(line));
        const summaryCard = LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: `批次任务${event.status === "completed" ? "完成" : "结束"} (${event.completedCount}/${event.taskIds.length})`,
          body: lines.join("\n"),
          taskId: event.waveId,
          status: event.status,
          provenance: [],
          createdAt: new Date().toISOString(),
        });
        void channel.sendCard(summaryCard).catch(() => {
          // Best-effort wave summary delivery.
        });
      }
      return;
    }
    if (event.type === "progress") {
      if (options.onProgress) {
        options.onProgress(event);
      } else if (!options.output) {
        const icon = PROGRESS_ICONS[event.kind];
        process.stdout.write(`[progress:${event.taskId}] ${icon} ${event.text}\n`);
      }
      return;
    }
    if (event.type === "block" && event.blockKind === "need_input") {
      void router.tryAutoAnswerNeedInput(event).catch((err) => {
        void channel.sendCard(
          makeSystemCard("Auto-Answer Error", err instanceof Error ? err.message : String(err)),
        );
      });
      return;
    }
    if (event.type === "exit") {
      const taskRecord = supervisor.getTask(event.taskId);
      const taskStatus = taskRecord?.status;
      const taskGoal = taskRecord?.goal;
      const outcome = mapExitEventToRouteOutcome(event, taskStatus);
      const originalSpec =
        dispatchedSpecs.get(event.taskId) ?? supervisor.getTaskSpec(event.taskId);
      dispatchedSpecs.delete(event.taskId);
      const waveId = event.waveId ?? taskRecord?.waveId ?? originalSpec?.waveId;
      const waveRecord = waveId ? supervisor.getWave(waveId) : undefined;
      const wakeMode = taskRecord?.wakeMode ?? originalSpec?.wakeMode ?? waveRecord?.wakeMode;
      const isWaveAll = Boolean(waveId && wakeMode === "all");
      const waveIndex = taskRecord?.waveIndex ?? originalSpec?.waveIndex;
      const exitReason = computeExitReason(event);
      const isCancelledOrInterrupted = outcome === "cancelled" || outcome === "interrupted";
      const callbackEnabled = canRunWorkerCompletionCallback() && !isCancelledOrInterrupted;
      const buildWaveUpdate = (): WorkerCompletionUpdateWithWave => {
        const base = buildWorkerCompletionUpdate(
          event,
          outcome,
          exitReason,
          taskGoal,
        ) as WorkerCompletionUpdateWithWave;
        if (waveIndex !== undefined) {
          base.waveIndex = waveIndex;
        }
        return base;
      };
      router.recordSupervisorExit(event.taskId, outcome, {
        workerKind: event.workerKind,
        latencyMs: event.durationMs,
        reason: exitReason,
      });
      if (event.workerKind === "dreaming") {
        const dreamRecord = findDreamRunFromExit(memory, event);
        if (dreamRecord) {
          router.notifyDreamCompleted(dreamRecord);
          return;
        }
        const decision = router.calm.shouldSurfaceBackgroundEvent({
          kind: "dreaming",
          status: outcome,
          error: outcome === "failed" ? exitReason : undefined,
        });
        if (decision.surface || outcome === "failed") {
          void channel.sendCard(
            LayeredCardSchema.parse({
              id: randomUUID(),
              kind: "memory",
              title: "Dreaming Failed",
              body: `Task ${event.taskId} exited without a dream run artifact (${outcome}): ${exitReason}`,
              taskId: event.taskId,
              status: outcome === "failed" ? "failed" : outcome,
              provenance: [],
              createdAt: new Date().toISOString(),
            }),
          );
        }
        return;
      }
      if (isWaveAll && waveId) {
        // Record update immediately so a concurrent wave_settled never misses this task's receipt.
        storeWaveUpdate(waveId, buildWaveUpdate());
      }
      if (
        event.receipt &&
        !isCancelledOrInterrupted &&
        (event.receipt.verification.passed ||
          (originalSpec !== undefined && event.receipt.status === "completed"))
      ) {
        const receipt = event.receipt;
        const suppressRaw = callbackEnabled || isWaveAll;
        if (suppressRaw) {
          suppressRawExitDepth += 1;
        }
        let verifyPromise: ReturnType<typeof router.verifyReceiptWithRework>;
        try {
          verifyPromise = router.verifyReceiptWithRework(
            receipt,
            originalSpec && !receipt.verification.passed ? { originalSpec } : undefined,
          );
        } finally {
          if (suppressRaw) {
            suppressRawExitDepth -= 1;
          }
        }
        void verifyPromise
          .then((res) => {
            if (res.reworkTaskId && originalSpec) {
              dispatchedSpecs.set(res.reworkTaskId, {
                ...originalSpec,
                taskId: res.reworkTaskId,
                ...(waveId ? { waveId } : {}),
                ...(wakeMode ? { wakeMode } : {}),
                ...(waveIndex !== undefined ? { waveIndex } : {}),
              });
            }
            const isReworking =
              res.needsRework && Boolean(res.reworkTaskId || res.reworkMessageSent);
            if (isReworking) {
              if (isWaveAll && waveId) {
                recordWaveTaskHistory(waveId, event.taskId);
                if (res.reworkTaskId) {
                  waveUpdates.get(waveId)?.delete(event.taskId);
                  recordWaveTaskHistory(waveId, res.reworkTaskId);
                  supervisor.ackTaskSettled(event.taskId, {
                    replacedByTaskId: res.reworkTaskId,
                  });
                } else {
                  supervisor.ackTaskSettled(event.taskId);
                }
              }
              return;
            }
            if (isWaveAll && waveId) {
              supervisor.ackTaskSettled(event.taskId);
              return;
            }
            if (callbackEnabled) {
              completionCoalescer.enqueue(
                "cli",
                buildWorkerCompletionUpdate(event, outcome, exitReason, taskGoal),
              );
            }
          })
          .catch((err) => {
            if (isWaveAll && waveId) {
              supervisor.ackTaskSettled(event.taskId);
              return;
            }
            if (callbackEnabled) {
              completionCoalescer.enqueue(
                "cli",
                buildWorkerCompletionUpdate(event, outcome, exitReason, taskGoal),
              );
              return;
            }
            void channel.sendCard(
              makeSystemCard(
                "Receipt Verification Error",
                err instanceof Error ? err.message : String(err),
              ),
            );
          });
        return;
      }
      if (isWaveAll && waveId) {
        supervisor.ackTaskSettled(event.taskId);
        return;
      }
      if (callbackEnabled) {
        completionCoalescer.enqueue(
          "cli",
          buildWorkerCompletionUpdate(event, outcome, exitReason, taskGoal),
        );
        return;
      }
    }
    // Note: router.socketEventToCards already applies router.calm.shouldNotifyState on "state" events.
    router.socketEventToCards(event);
  });
  await socketClient.connect();

  const sednaRunner = new SednaRunner();

  async function handleLine(rawLine: string): Promise<boolean> {
    dreamScheduler.recordUserActivity();
    const line = rawLine.trim();
    if (!line) return true;

    if (line === "/quit" || line === "/exit") {
      await channel.sendCard(makeSystemCard("Goodbye", "Shutting down CLI session."));
      return false;
    }

    if (line === "/slots") {
      await channel.sendCard(formatSlotsCard(memory));
      return true;
    }

    if (line === "/recap") {
      await channel.sendCard(makeSystemCard("L2 Rolling Recap", formatRecapBody(memory)));
      return true;
    }

    if (line === "/tasks") {
      await channel.sendCard(
        LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: "Supervisor Tasks",
          body: formatTasksBody(supervisor),
          provenance: [],
          createdAt: new Date().toISOString(),
        }),
      );
      return true;
    }

    if (line === "/new") {
      await router.newSession();
      await channel.sendCard(
        makeSystemCard("New Session", "Started a fresh persistent Router session."),
      );
      return true;
    }

    if (line === "/compact") {
      const compacted = await router.triggerAutoCompaction();
      if (!compacted) {
        await channel.sendCard(
          makeSystemCard("Compaction Skipped", "No active Pi session to compact yet."),
        );
      }
      return true;
    }

    if (line.startsWith("/approve ") || line.startsWith("/deny ")) {
      const isApprove = line.startsWith("/approve ");
      const taskId = parseAgentRef(line.slice(isApprove ? "/approve ".length : "/deny ".length));
      if (!taskId) {
        await channel.sendCard(
          makeSystemCard("Usage", isApprove ? "/approve <taskId>" : "/deny <taskId>"),
        );
        return true;
      }
      try {
        supervisor.resumeTask(taskId, { approved: isApprove });
        if (!isApprove) {
          recordEvalFeedbackSafe(memory, {
            category: "worker_first_pass",
            signalType: "approval_denied",
            input: `Denied blocked task ${taskId}`,
          });
        }
        await channel.sendCard(
          LayeredCardSchema.parse({
            id: randomUUID(),
            kind: "task",
            title: isApprove ? "Task Approved" : "Task Denied",
            body: `${isApprove ? "Approved" : "Denied"} blocked task ${taskId}.`,
            taskId,
            status: "running",
            provenance: [],
            createdAt: new Date().toISOString(),
          }),
        );
      } catch (err) {
        await channel.sendCard(
          makeSystemCard(
            isApprove ? "Approve Failed" : "Deny Failed",
            err instanceof Error ? err.message : String(err),
          ),
        );
      }
      return true;
    }

    if (line === "/resume" || line.startsWith("/resume ")) {
      const rest = line.slice("/resume".length).trim();
      const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(rest);
      const taskId = parseAgentRef(match?.[1] ?? "");
      const answer = match?.[2]?.trim() ?? "";
      if (!taskId) {
        await channel.sendCard(makeSystemCard("Usage", "/resume <taskId> [answer...]"));
        return true;
      }
      try {
        if (answer.length > 0) {
          supervisor.resumeTask(taskId, { answer });
        } else {
          supervisor.resumeTask(taskId);
        }
        await channel.sendCard(
          LayeredCardSchema.parse({
            id: randomUUID(),
            kind: "task",
            title: "Task Resumed",
            body:
              answer.length > 0
                ? `Resumed blocked task ${taskId} with answer: ${answer}`
                : `Resumed blocked task ${taskId}.`,
            taskId,
            status: "running",
            provenance: [],
            createdAt: new Date().toISOString(),
          }),
        );
      } catch (err) {
        await channel.sendCard(
          makeSystemCard("Resume Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    if (line === "/msg" || line.startsWith("/msg ")) {
      const rest = line.slice("/msg".length).trim();
      const match = /^(\S+)\s+([\s\S]+)$/.exec(rest);
      const taskId = parseAgentRef(match?.[1] ?? "");
      const text = match?.[2]?.trim() ?? "";
      if (!taskId || !text) {
        await channel.sendCard(makeSystemCard("Usage", "/msg <taskId> <text>"));
        return true;
      }
      try {
        await supervisor.sendMessage(taskId, text, "steer");
        const taskStatus = supervisor.getTask(taskId)?.status;
        await channel.sendCard(
          LayeredCardSchema.parse({
            id: randomUUID(),
            kind: "task",
            title: "Message Sent to Worker",
            body: `Sent steer message to ${taskId}: ${text}`,
            taskId,
            ...(taskStatus ? { status: taskStatus } : {}),
            provenance: [],
            createdAt: new Date().toISOString(),
          }),
        );
      } catch (err) {
        await channel.sendCard(
          makeSystemCard("Message Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    if (line === "/inspect" || line.startsWith("/inspect ")) {
      const taskId = parseAgentRef(line.slice("/inspect".length));
      if (!taskId) {
        await channel.sendCard(makeSystemCard("Usage", "/inspect <taskId>"));
        return true;
      }
      try {
        const snapshot = await supervisor.inspectTask(taskId);
        await channel.sendCard(
          LayeredCardSchema.parse({
            id: randomUUID(),
            kind: "task",
            title: `Task Snapshot (${snapshot.taskId})`,
            body: formatInspectBody(snapshot),
            taskId: snapshot.taskId,
            status: snapshot.status,
            provenance: [],
            createdAt: new Date().toISOString(),
          }),
        );
      } catch (err) {
        await channel.sendCard(
          makeSystemCard("Inspect Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    if (line === "/sedna" || line.startsWith("/sedna ")) {
      const arg = line.slice("/sedna".length).trim();
      if (!arg) {
        try {
          const ctx = await sednaRunner.context();
          await channel.sendCard(
            makeSystemCard(
              "Sedna Context",
              ctx.stdout.trim() || ctx.stderr.trim() || "Sedna context retrieved.",
            ),
          );
        } catch (err) {
          await channel.sendCard(
            makeSystemCard("Sedna Unavailable", err instanceof Error ? err.message : String(err)),
          );
        }
        return true;
      }

      const taskId = `sedna-${randomUUID().slice(0, 8)}`;
      const spec: WorkerTaskSpec = {
        taskId,
        workerKind: "sedna",
        goal: arg,
        instructions: arg,
      };
      let record: Awaited<ReturnType<typeof router.dispatchTask>>;
      try {
        record = await router.dispatchTask(spec);
      } catch (err) {
        await channel.sendCard(
          makeSystemCard(
            "Worker Dispatch Blocked",
            err instanceof Error ? err.message : String(err),
          ),
        );
        return true;
      }
      dispatchedSpecs.set(record.taskId, { ...spec, taskId: record.taskId });
      await channel.sendCard(
        LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: "Sedna Task Dispatched",
          body: `Dispatched ${record.taskId}: ${arg}`,
          taskId: record.taskId,
          status: record.status,
          provenance: [],
          createdAt: new Date().toISOString(),
        }),
      );
      return true;
    }

    if (line.startsWith("/ledger")) {
      const query = line.slice("/ledger".length).trim() || "*";
      const sessions = memory.l3.searchSessions(query, 10);
      const body =
        sessions.length === 0
          ? `No L3 sessions matched "${query}".`
          : sessions
              .map((s) => `${s.id} (${s.createdAt}): ${s.summary ?? "(no summary)"}`)
              .join("\n");
      const provenance: MemoryProvenance[] = sessions.map((s) =>
        MemoryProvenanceSchema.parse({
          layer: "L3_LEDGER",
          refId: s.id,
          label: s.summary ?? s.id,
          timestamp: s.createdAt,
        }),
      );
      await channel.sendCard(
        LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "memory",
          title: "L3 Ledger Search",
          body,
          provenance,
          createdAt: new Date().toISOString(),
        }),
      );
      return true;
    }

    if (line === "/dream" || line.startsWith("/dream ")) {
      const arg = line.slice("/dream".length).trim();

      if (arg === "" || arg === "status") {
        await channel.sendCard(makeSystemCard("Dream Status", formatDreamStatusBody(memory, true)));
        return true;
      }

      if (arg === "diff") {
        await channel.sendCard(makeSystemCard("Dream Diff", formatDreamDiffBody(memory)));
        return true;
      }

      if (arg === "proposals") {
        await channel.sendCard(
          makeSystemCard("Dream L0 Proposals", formatDreamProposalsBody(memory)),
        );
        return true;
      }

      if (arg === "approve" || arg.startsWith("approve ")) {
        const id = arg.slice("approve".length).trim();
        if (!id) {
          await channel.sendCard(makeSystemCard("Usage", "/dream approve <id>"));
          return true;
        }
        try {
          const approved = memory.approveL0Proposal(id);
          router.refreshL0Snapshot();
          await channel.sendCard(
            makeSystemCard(
              "Dream L0 Proposal Approved",
              `Approved and applied proposal ${approved.proposal.id} to ${approved.proposal.targetFile} (L0 total ${approved.l0.bytes}/8192 B): ${approved.proposal.proposedAddition}`,
            ),
          );
        } catch (err) {
          await channel.sendCard(
            makeSystemCard(
              "Dream L0 Proposal Approve Failed",
              err instanceof Error ? err.message : String(err),
            ),
          );
        }
        return true;
      }

      if (arg === "reject" || arg.startsWith("reject ")) {
        const id = arg.slice("reject".length).trim();
        if (!id) {
          await channel.sendCard(makeSystemCard("Usage", "/dream reject <id>"));
          return true;
        }
        const resolved = memory.dream.resolveL0Proposal(id, "rejected");
        if (resolved) {
          recordEvalFeedbackSafe(memory, {
            category: "dream_conflict",
            signalType: "dream_reject",
            input: `Rejected dream L0 proposal ${resolved.id} (${resolved.targetFile}): ${resolved.proposedAddition}`,
            antiPattern: resolved.proposedAddition,
          });
        }
        await channel.sendCard(
          makeSystemCard(
            resolved ? "Dream L0 Proposal Rejected" : "Dream L0 Proposal Not Found",
            resolved
              ? `Rejected proposal ${resolved.id} (${resolved.targetFile}): ${resolved.proposedAddition}`
              : `No pending L0 proposal found with id "${id}".`,
          ),
        );
        return true;
      }

      if (arg === "rollback") {
        try {
          const result = memory.dream.rollback();
          recordEvalFeedbackSafe(memory, {
            category: "dream_conflict",
            signalType: "dream_rollback",
            input: `Rolled back dream run ${result.rolledBackRunId}`,
          });
          await channel.sendCard(
            makeSystemCard(
              "Dream Rollback",
              [
                `RolledBackRunId: ${result.rolledBackRunId}`,
                `RestoredSlots: ${result.restoredSlots}`,
                `RestoredTopics: ${result.restoredTopics}`,
                `RestoredNarratives: ${result.restoredNarratives}`,
              ].join("\n"),
            ),
          );
        } catch (err) {
          await channel.sendCard(
            makeSystemCard(
              "Dream Rollback Failed",
              err instanceof Error ? err.message : String(err),
            ),
          );
        }
        return true;
      }

      if (arg === "now" || arg === "now --force") {
        if (!options.dreamGenerator && !hasConfiguredLlmKey()) {
          await channel.sendCard(
            makeSystemCard(
              "No LLM API Key Configured",
              "Set DEEPSEEK_API_KEY (or another configured LLM key) to run Dream consolidation.",
            ),
          );
          return true;
        }
        const force = arg.includes("--force");
        try {
          await memory.obelisk.rebuildIndex();
        } catch {
          // Best-effort index refresh; ignore failures and continue dreaming.
        }
        const obeliskSessions = await memory.obelisk
          .listSessionsAfter(memory.dream.getObeliskWatermark() ?? undefined)
          .catch(() => []);
        const record = await memory.dream.run({
          triggerMode: "manual",
          force,
          externalSessions: obeliskSessions,
          generator: dreamGenerator,
        });
        router.notifyDreamCompleted(record);
        await channel.sendCard(
          makeSystemCard(
            `Dream Run (${record.status})`,
            [
              `RunId: ${record.id}`,
              `RunDate: ${record.runDate}`,
              `Status: ${record.status}`,
              `Diff: ${record.diffSummary ?? "none"}`,
              `ZoneBBytes: ${record.zoneBBytes ?? "n/a"}`,
              ...(record.error ? [`Error: ${record.error}`] : []),
            ].join("\n"),
          ),
        );
        return true;
      }

      await channel.sendCard(
        makeSystemCard(
          "Usage",
          "Usage: /dream [status | diff | rollback | now [--force] | proposals | approve <id> | reject <id>]",
        ),
      );
      return true;
    }

    if (line === "/cron" || line.startsWith("/cron ")) {
      const arg = line.slice("/cron".length).trim();

      if (arg === "" || arg === "list") {
        await channel.sendCard(makeSystemCard("Cron Jobs", formatCronJobsBody(cronScheduler)));
        return true;
      }

      if (arg.startsWith("add ")) {
        const parsed = parseCronAddArgs(arg.slice("add ".length));
        if (!parsed) {
          await channel.sendCard(makeSystemCard("Usage", "/cron add <name> <expr> <prompt>"));
          return true;
        }
        try {
          const job = cronScheduler.addJob({
            name: parsed.name,
            scheduleExpr: parsed.expr,
            actionKind: "router_prompt",
            payload: { prompt: parsed.prompt },
          });
          await channel.sendCard(
            makeSystemCard(
              "Cron Job Added",
              `Added ${job.name} (${job.scheduleExpr}), nextRunAt=${job.nextRunAt ?? "none"}`,
            ),
          );
        } catch (err) {
          await channel.sendCard(
            makeSystemCard("Cron Add Failed", err instanceof Error ? err.message : String(err)),
          );
        }
        return true;
      }

      if (arg.startsWith("del ")) {
        const name = arg.slice("del ".length).trim();
        if (!name) {
          await channel.sendCard(makeSystemCard("Usage", "/cron del <name>"));
          return true;
        }
        const removed = cronScheduler.removeJob(name);
        await channel.sendCard(
          makeSystemCard(
            removed ? "Cron Job Deleted" : "Cron Job Not Found",
            removed ? `Deleted cron job "${name}".` : `No cron job named "${name}".`,
          ),
        );
        return true;
      }

      await channel.sendCard(
        makeSystemCard("Usage", "Usage: /cron [list | add <name> <expr> <prompt> | del <name>]"),
      );
      return true;
    }

    if (
      line === "/remind" ||
      line.startsWith("/remind ") ||
      line === "/reminders" ||
      line.startsWith("/reminders ")
    ) {
      await channel.sendCard(await runRemindCommand(reminderService, line));
      return true;
    }

    if (line === "/routes" || line.startsWith("/routes ")) {
      const limit = parseRoutesLimit(line.slice("/routes".length));
      if (limit === null) {
        await channel.sendCard(makeSystemCard("Usage", "/routes [limit] (1-100)"));
        return true;
      }
      await channel.sendCard(makeSystemCard("Routing Records", formatRoutesBody(memory, limit)));
      return true;
    }

    if (line === "/prompt-budget") {
      await channel.sendCard(
        makeSystemCard("System Prompt Budget", formatPromptBudgetBody(router)),
      );
      return true;
    }

    if (line === "/cost" || line.startsWith("/cost ")) {
      const costWindow = parseCostWindow(line.slice("/cost".length));
      if (!costWindow) {
        await channel.sendCard(makeSystemCard("Usage", "/cost [today|7d|30d]"));
        return true;
      }
      const sinceIso = resolveCostWindowSinceIso(costWindow);
      const summary = memory.telemetry.summarize({ sinceIso });
      const configuredBudget = parseDailyBudgetUsd(process.env);
      const todaySpendUsd =
        configuredBudget !== undefined ? memory.telemetry.getTodaySpendUsd() : undefined;
      await channel.sendCard(
        makeSystemCard(
          `LLM Cost (${costWindow})`,
          formatCostSummary(summary, {
            window: costWindow,
            ...(configuredBudget !== undefined ? { dailyBudgetUsd: configuredBudget } : {}),
            ...(todaySpendUsd !== undefined ? { todaySpendUsd } : {}),
          }),
        ),
      );
      return true;
    }

    if (line === "/trace" || line.startsWith("/trace ")) {
      const target = line.slice("/trace".length).trim();
      if (!target) {
        await channel.sendCard(makeSystemCard("Usage", "/trace <traceId|sessionId>"));
        return true;
      }
      const spans = memory.telemetry.getTrace(target);
      await channel.sendCard(makeSystemCard(`Trace (${target})`, formatTraceSpans(target, spans)));
      return true;
    }

    if (line === "/undo" || line.startsWith("/undo ")) {
      const arg = line.slice("/undo".length).trim();
      if (!arg || arg === "list") {
        const records = supervisor.undoLedger.listRecent(20);
        await channel.sendCard(makeSystemCard("Undo Checkpoints", formatUndoList(records)));
        return true;
      }
      const taskId = parseAgentRef(arg) ?? arg;
      try {
        const result = await supervisor.undoLedger.undoTask(taskId);
        await channel.sendCard(makeSystemCard(`Undo (${taskId})`, formatUndoResult(result)));
      } catch (err) {
        await channel.sendCard(
          makeSystemCard("Undo Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    if (line === "/digest" || line.startsWith("/digest ")) {
      const arg = line.slice("/digest".length).trim().toLowerCase();
      if (!arg || arg === "list") {
        const items = memory.digestQueue.listPending();
        await channel.sendCard(makeSystemCard("Digest Queue", formatDigestItems(items, false)));
        return true;
      }
      if (arg === "flush") {
        const flushed = memory.digestQueue.flushPending();
        await channel.sendCard(makeSystemCard("Digest Briefing", formatDigestItems(flushed, true)));
        return true;
      }
      await channel.sendCard(makeSystemCard("Usage", "/digest [flush]"));
      return true;
    }

    if (line === "/eval" || line.startsWith("/eval ")) {
      const arg = line.slice("/eval".length).trim().toLowerCase();
      if (!arg || arg === "status") {
        const counts = memory.evals.getCounts();
        const runs = memory.evals.listRuns(10);
        await channel.sendCard(makeSystemCard("Eval Status", formatEvalSummary(counts, runs)));
        return true;
      }
      if (arg === "run") {
        try {
          const result = await runOfflineRecallEvalForMemory(memory);
          const counts = memory.evals.getCounts();
          await channel.sendCard(
            makeSystemCard("Eval Run", formatEvalSummary(counts, [result.run])),
          );
        } catch (err) {
          await channel.sendCard(
            makeSystemCard("Eval Run Failed", err instanceof Error ? err.message : String(err)),
          );
        }
        return true;
      }
      if (arg === "failures") {
        const counts = memory.evals.getCounts();
        const cases = memory.evals.listCases({ status: "candidate", limit: 20 });
        await channel.sendCard(
          makeSystemCard(
            "Eval Candidate / Failed Cases",
            formatEvalSummary(counts, undefined, cases),
          ),
        );
        return true;
      }
      await channel.sendCard(makeSystemCard("Usage", "/eval [status|run|failures]"));
      return true;
    }

    if (line === "/center" || line.startsWith("/center ")) {
      const arg = line.slice("/center".length).trim().toLowerCase();
      if (arg === "reset") {
        try {
          fs.rmSync(path.join(dataDir, COMMAND_CENTER_STATE_FILENAME), { force: true });
        } catch {
          // Ignore unlink failures.
        }
        await channel.sendCard(
          makeSystemCard("Command Center Reset", "Cleared saved command-center.json state."),
        );
        return true;
      }
      if (!arg || arg === "refresh") {
        const active = supervisor
          .listTasks()
          .filter((t) => t.status === "running" || t.status === "blocked" || t.status === "queued");
        const telemetrySummary = memory.telemetry.summarize({
          sinceIso: resolveCostWindowSinceIso("today"),
        });
        const snapshot: CommandCenterSnapshot = {
          activeTasks: active.length,
          activeTaskTitles: active.slice(0, 5).map((t) => t.goal),
          pendingDrafts: memory.drafts
            .listDrafts({ status: "pending", limit: 10 })
            .map((d) => ({ id: d.id, title: d.title })),
          pendingDigestCount: memory.digestQueue.listPending(100).length,
          todaySpendUsd: telemetrySummary.totalCostUsd,
          cacheHitRate: telemetrySummary.cacheHitRate,
          muteUntil: attentionRouter.getMuteUntil(),
          activeSkillCount: memory.skills.listSkills({ status: "active", limit: 200 }).length,
          updatedAt: new Date().toISOString(),
        };
        await channel.sendCard(CommandCenterManager.buildCard(snapshot));
        return true;
      }
      await channel.sendCard(makeSystemCard("Usage", "/center [refresh|reset]"));
      return true;
    }

    if (line === "/evo" || line.startsWith("/evo ")) {
      const arg = line.slice("/evo".length).trim();
      const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
      const sub = (tokens[0] ?? "skills").toLowerCase();
      if (sub === "skills" && tokens.length <= 1) {
        const skills = memory.skills.listSkills({ limit: 30 });
        await channel.sendCard(makeSystemCard("Crystallized Skills", formatSkillList(skills)));
        return true;
      }
      if ((sub === "approve" || sub === "disable") && tokens.length === 2 && tokens[1]) {
        const slug = tokens[1];
        const updated =
          sub === "approve" ? memory.skills.approveSkill(slug) : memory.skills.disableSkill(slug);
        if (!updated) {
          await channel.sendCard(
            makeSystemCard("Skill Not Found", `No crystallized skill found with slug: ${slug}`),
          );
          return true;
        }
        await channel.sendCard(
          makeSystemCard(
            sub === "approve" ? "Skill Approved" : "Skill Disabled",
            `Slug: ${updated.slug}\nStatus: ${updated.status}`,
          ),
        );
        return true;
      }
      if (sub === "memory-ci" && tokens.length === 1) {
        const result = evaluateDreamPatchShadow(memory.db, memory.l1, {
          upsertSlots: [],
          deleteSlots: [],
          upsertTopics: [],
          archiveTopics: [],
          pruneNarrativeIds: [],
          l0Proposals: [],
        });
        await channel.sendCard(makeSystemCard("Memory CI", formatDreamEvalResult(result)));
        return true;
      }
      await channel.sendCard(
        makeSystemCard("Usage", "/evo [skills|approve <slug>|disable <slug>|memory-ci]"),
      );
      return true;
    }

    if (line === "/draft" || line.startsWith("/draft ")) {
      const arg = line.slice("/draft".length).trim();
      const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
      const sub = (tokens[0] ?? "list").toLowerCase();
      if (sub === "list" && tokens.length <= 1) {
        const drafts = memory.drafts.listDrafts({ status: "pending", limit: 20 });
        await channel.sendCard(makeSystemCard("Staged Drafts", formatDraftList(drafts)));
        return true;
      }
      if ((sub === "approve" || sub === "dismiss") && tokens[1]) {
        const id = tokens[1];
        const draft = memory.drafts.getDraft(id);
        if (!draft) {
          await channel.sendCard(
            makeSystemCard("Draft Not Found", `No draft found with id: ${id}`),
          );
          return true;
        }
        const nextStatus = sub === "approve" ? "approved" : "dismissed";
        const updated = memory.drafts.updateStatus(id, nextStatus) ?? draft;
        memory.activity.record({
          trigger: `draft:${sub}:${draft.source}`,
          decision: nextStatus,
          rationale: `${sub === "approve" ? "Approved" : "Dismissed"} staged draft ${draft.id} (${draft.title})`,
          autonomyLevel: draft.autonomyLevel,
          artifactsJson: JSON.stringify({ draftId: draft.id, actionKind: draft.actionKind }),
        });
        const suggestedCommand =
          sub === "approve" ? extractSuggestedCommand(draft.actionPayloadJson) : undefined;
        const lines = [
          `Draft: ${updated.id}`,
          `Title: ${updated.title}`,
          `Status: ${updated.status}`,
          `ActionKind: ${updated.actionKind}`,
        ];
        if (suggestedCommand) {
          lines.push(`SuggestedCommand: ${suggestedCommand}`);
        }
        await channel.sendCard(
          makeSystemCard(
            sub === "approve" ? "Draft Approved" : "Draft Dismissed",
            lines.join("\n"),
          ),
        );
        return true;
      }
      await channel.sendCard(makeSystemCard("Usage", "/draft [list|approve <id>|dismiss <id>]"));
      return true;
    }

    if (line === "/recipes" || line.startsWith("/recipes ")) {
      const arg = line.slice("/recipes".length).trim();
      const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
      const sub = (tokens[0] ?? "list").toLowerCase();
      if (sub === "list" && tokens.length <= 1) {
        const recipes = memory.recipes.listRecipes({ limit: 30 });
        await channel.sendCard(makeSystemCard("Procedural Recipes", formatRecipeList(recipes)));
        return true;
      }
      if (sub === "materialize" && tokens[1]) {
        const slug = tokens[1];
        try {
          const skillsRoot = path.join(dataDir, "skills", "learned");
          const materialized = memory.recipes.materializeSkillFile(slug, skillsRoot);
          await channel.sendCard(
            makeSystemCard(
              "Recipe Materialized",
              `Slug: ${materialized.slug}\nFile: ${materialized.filePath}`,
            ),
          );
        } catch (err) {
          await channel.sendCard(
            makeSystemCard("Materialize Failed", err instanceof Error ? err.message : String(err)),
          );
        }
        return true;
      }
      await channel.sendCard(makeSystemCard("Usage", "/recipes [list|materialize <slug>]"));
      return true;
    }

    if (line === "/mission" || line.startsWith("/mission ")) {
      const arg = line.slice("/mission".length).trim();
      const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
      if (tokens.length === 0) {
        const telemetrySummary = memory.telemetry.summarize({
          sinceIso: resolveCostWindowSinceIso("today"),
        });
        const pendingDraftCount = memory.drafts.listDrafts({
          status: "pending",
          limit: 100,
        }).length;
        await channel.sendCard(
          makeSystemCard(
            "Mission Control",
            formatMissionStatus({
              muteUntil: attentionRouter.getMuteUntil(),
              autonomy: memory.activity.listAutonomySettings(),
              activity: memory.activity.listRecent(10),
              todaySpendUsd: telemetrySummary.totalCostUsd,
              cacheHitRate: telemetrySummary.cacheHitRate,
              pendingDraftCount,
            }),
          ),
        );
        return true;
      }
      const sub = (tokens[0] ?? "").toLowerCase();
      if (sub === "mute" && tokens.length === 2) {
        const minutes = Number(tokens[1]);
        if (!Number.isFinite(minutes) || minutes <= 0) {
          await channel.sendCard(makeSystemCard("Usage", "/mission mute <minutes>"));
          return true;
        }
        const muteUntil = attentionRouter.muteFor(minutes * 60_000);
        memory.activity.record({
          trigger: "mission:mute",
          decision: "muted",
          rationale: `Muted proactive notifications for ${minutes}m until ${muteUntil}`,
          autonomyLevel: "assist",
        });
        await channel.sendCard(
          makeSystemCard(
            "Mission Muted",
            `Muted proactive notifications for ${minutes}m until ${muteUntil}`,
          ),
        );
        return true;
      }
      if (sub === "unmute" && tokens.length === 1) {
        attentionRouter.unmute();
        memory.activity.record({
          trigger: "mission:unmute",
          decision: "unmuted",
          rationale: "Unmuted proactive notifications",
          autonomyLevel: "assist",
        });
        await channel.sendCard(
          makeSystemCard("Mission Unmuted", "Proactive notifications are active again."),
        );
        return true;
      }
      if (sub === "autonomy" && tokens.length === 3) {
        const capability = tokens[1] ?? "";
        const parsedLevel = AutonomyLevelSchema.safeParse(tokens[2]);
        if (!capability || !parsedLevel.success) {
          await channel.sendCard(
            makeSystemCard("Usage", "/mission autonomy <capability> <watch|assist|autonomous>"),
          );
          return true;
        }
        const saved = memory.activity.setAutonomyLevel(capability, parsedLevel.data);
        memory.activity.record({
          trigger: `mission:autonomy:${capability}`,
          decision: `set:${saved}`,
          rationale: `Set autonomy level for capability "${capability}" to "${saved}"`,
          autonomyLevel: saved,
        });
        await channel.sendCard(
          makeSystemCard("Autonomy Updated", `Capability: ${capability}\nLevel: ${saved}`),
        );
        return true;
      }
      await channel.sendCard(
        makeSystemCard(
          "Usage",
          "/mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>]",
        ),
      );
      return true;
    }

    if (line === "/graph" || line.startsWith("/graph ")) {
      const entity = line.slice("/graph".length).trim();
      if (!entity) {
        await channel.sendCard(makeSystemCard("Usage", "/graph <entity>"));
        return true;
      }
      const active = memory.graph.queryEntity(entity, { hops: 1 });
      const history = memory.graph.listHistoryForEntity(entity);
      await channel.sendCard(
        makeSystemCard(`Graph (${entity})`, formatGraphEntity(active, history)),
      );
      return true;
    }

    if (line === "/obelisk" || line.startsWith("/obelisk ")) {
      const query = line.slice("/obelisk".length).trim();
      if (!query) {
        await channel.sendCard(makeSystemCard("Usage", "/obelisk <query>"));
        return true;
      }
      const result = await memory.obelisk.search(query, 10);
      await channel.sendCard(formatObeliskSearchCard(query, result));
      return true;
    }

    if (line === "/help") {
      await channel.sendCard(buildHelpCard());
      return true;
    }

    if (line === "/doctor") {
      await channel.sendCard(
        await buildDoctorCard({
          memory,
          supervisor,
          reminderService,
          cronScheduler,
          repoRoot,
        }),
      );
      return true;
    }

    if (line === "/tern" || line === "/herdr") {
      try {
        const [st, agents] = await Promise.all([
          tern.status(),
          tern.checkInstalledAgents(["gemini", "codex", "devin", "pi", "agy"]),
        ]);
        const sessions = st.available ? await tern.listSessions().catch(() => []) : [];
        const pool = supervisor.getHerdrPoolStatus();
        await channel.sendCard(
          makeSystemCard(
            "Tern Status",
            formatTernStatusBody({ status: st, sessions, agents, pool }),
          ),
        );
      } catch (err) {
        await channel.sendCard(
          makeSystemCard("Tern Unavailable", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    if (line === "/worktrees" || line.startsWith("/worktrees ")) {
      const parsed = parseWorktreesCommand(line);
      if (!parsed.ok) {
        await channel.sendCard(makeSystemCard(parsed.title, parsed.message));
        return true;
      }
      if (parsed.action === "list") {
        try {
          const items = await supervisor.listWorktrees(repoRoot);
          await channel.sendCard(makeSystemCard("Worktrees", formatWorktreesBody(items)));
        } catch (err) {
          await channel.sendCard(
            makeSystemCard(
              "Worktrees List Failed",
              err instanceof Error ? err.message : String(err),
            ),
          );
        }
        return true;
      }
      if (!repoRoot) {
        await channel.sendCard(
          makeSystemCard(
            "Worktree Prune Unavailable",
            "No repoRoot configured. Set options.repoRoot before running /worktrees prune.",
          ),
        );
        return true;
      }
      try {
        const res = await supervisor.pruneWorktrees(repoRoot, { force: parsed.force });
        await channel.sendCard(makeSystemCard("Worktrees Pruned", formatPruneWorktreesBody(res)));
      } catch (err) {
        await channel.sendCard(
          makeSystemCard("Worktree Prune Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    if (line === "/merge" || line.startsWith("/merge ")) {
      const parsed = parseMergeCommand(line);
      if (!parsed.ok) {
        await channel.sendCard(makeSystemCard(parsed.title, parsed.message));
        return true;
      }
      try {
        const result = await supervisor.mergeWorktree(
          parsed.taskId,
          parsed.strategy ? { strategy: parsed.strategy } : {},
        );
        await channel.sendCard(formatMergeResultCard(result));
      } catch (err) {
        await channel.sendCard(
          makeSystemCard("Worktree Merge Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    if (line === "/cancel-wave" || line.startsWith("/cancel-wave ")) {
      const parsed = parseCancelWaveCommand(line);
      if (!parsed.ok) {
        await channel.sendCard(makeSystemCard(parsed.title, parsed.message));
        return true;
      }
      try {
        const result = supervisor.cancelWave(parsed.waveId);
        recordEvalFeedbackSafe(memory, {
          category: "worker_first_pass",
          signalType: "cancel_wave",
          input: `Cancelled wave ${parsed.waveId}`,
        });
        await channel.sendCard(formatCancelWaveCard(result));
      } catch (err) {
        await channel.sendCard(
          makeSystemCard("Cancel Wave Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    if (line === "/discard" || line.startsWith("/discard ")) {
      const taskId = parseAgentRef(line.slice("/discard".length));
      if (!taskId) {
        await channel.sendCard(makeSystemCard("Usage", "/discard <taskId>"));
        return true;
      }
      try {
        const result = await supervisor.discardWorktree(taskId);
        if (result.ok) {
          recordEvalFeedbackSafe(memory, {
            category: "worker_first_pass",
            signalType: "worktree_discard",
            input: `Discarded worktree for task ${taskId}`,
          });
        }
        await channel.sendCard(formatDiscardResultCard(result));
      } catch (err) {
        await channel.sendCard(
          makeSystemCard(
            "Worktree Discard Failed",
            err instanceof Error ? err.message : String(err),
          ),
        );
      }
      return true;
    }

    if (line === "/dispatch" || line.startsWith("/dispatch ")) {
      const parsed = parseDispatchArgs(line.slice("/dispatch".length), process.cwd(), repoRoot);
      if (!parsed.ok) {
        await channel.sendCard(makeSystemCard(parsed.title, parsed.message));
        return true;
      }
      if (
        parsed.spec.workerKind === "dreaming" &&
        !options.dreamGenerator &&
        !hasConfiguredLlmKey()
      ) {
        await channel.sendCard(
          makeSystemCard(
            "No LLM API Key Configured",
            "Set DEEPSEEK_API_KEY (or another configured LLM key) to run Dream consolidation.",
          ),
        );
        return true;
      }
      let record: Awaited<ReturnType<typeof router.dispatchTask>>;
      try {
        record = await router.dispatchTask(parsed.spec);
      } catch (err) {
        await channel.sendCard(
          makeSystemCard(
            "Worker Dispatch Blocked",
            err instanceof Error ? err.message : String(err),
          ),
        );
        return true;
      }
      dispatchedSpecs.set(record.taskId, { ...parsed.spec, taskId: record.taskId });
      await channel.sendCard(
        LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: "Worker Dispatched",
          body: `Dispatched ${record.taskId} [${parsed.spec.workerKind}]: ${parsed.spec.goal}${parsed.summarySuffix ?? ""}`,
          taskId: record.taskId,
          status: record.status,
          provenance: [],
          createdAt: new Date().toISOString(),
        }),
      );
      return true;
    }

    if (!options.routerBackend && !hasConfiguredLlmKey()) {
      await channel.sendCard(
        makeSystemCard(
          "No LLM API Key Configured",
          "Set DEEPSEEK_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY for natural-language Router triage.\nYou can still use /doctor, /slots, /recap, /cost [today|7d|30d], /trace <id>, /center [refresh|reset], /evo [skills|approve <slug>|disable <slug>|memory-ci], /draft [list|approve <id>|dismiss <id>], /recipes [list|materialize <slug>], /mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>], /tasks, /cancel-wave <waveId>, /worktrees [prune [--force]], /merge <taskId> [--strategy=squash|ff-only|merge], /discard <taskId>, /routes [limit], /dream, /cron, /remind <when> <msg>, /reminders [--all], /prompt-budget, /obelisk <query>, /resume <taskId> [answer...], /msg <id> <text>, /inspect <id>, /tern (/herdr), /sedna, /ledger <query>, /dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <goal>, and /quit.",
        ),
      );
      return true;
    }

    try {
      await router.handleMessage(line);
    } catch (err) {
      await channel.sendCard(
        makeSystemCard("Router Error", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  async function close(): Promise<void> {
    completionCoalescer.close();
    waveUpdates.clear();
    waveTaskIdHistory.clear();
    cronScheduler.stop();
    dreamScheduler.stop();
    await router.dispose();
    await socketClient.close();
    await supervisor.stop();
    reminderService.close();
    cronScheduler.close();
    memory.close();
  }

  return {
    memory,
    supervisor,
    router,
    dreamScheduler,
    cronScheduler,
    reminderService,
    startupCatchUpPromise,
    socketClient,
    channel,
    handleLine,
    close,
  };
}

export async function runCli(options: CliChannelOptions = {}): Promise<void> {
  const runtime = await createCliRuntime({
    enableDreamScheduler: true,
    enableCronScheduler: true,
    ...options,
  });

  if (!hasConfiguredLlmKey()) {
    await runtime.channel.sendCard(
      makeSystemCard(
        "Personal Agent CLI (Offline Triage Mode)",
        "No LLM API key detected (DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY).\nCommands available: /doctor, /slots, /recap, /graph <entity>, /cost [today|7d|30d], /trace <id>, /eval [status|run|failures], /digest [flush], /undo [list|<taskId>], /center [refresh|reset], /evo [skills|approve <slug>|disable <slug>|memory-ci], /draft [list|approve <id>|dismiss <id>], /recipes [list|materialize <slug>], /mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>], /tasks, /cancel-wave <waveId>, /worktrees [prune [--force]], /merge <taskId> [--strategy=squash|ff-only|merge], /discard <taskId>, /routes [limit], /new, /compact, /dream [status|diff|rollback|now|proposals|approve|reject], /cron [list|add|del], /remind <when> <msg>, /reminders [--all], /prompt-budget, /obelisk <query>, /approve <id>, /deny <id>, /resume <id> [answer...], /msg <id> <text>, /inspect <id>, /tern (/herdr), /sedna, /ledger <query>, /dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <goal>, /quit.",
      ),
    );
  } else {
    await runtime.channel.sendCard(
      makeSystemCard(
        "Personal Agent CLI Ready",
        "Commands: /doctor, /slots, /recap, /graph <entity>, /cost [today|7d|30d], /trace <id>, /eval [status|run|failures], /digest [flush], /undo [list|<taskId>], /center [refresh|reset], /evo [skills|approve <slug>|disable <slug>|memory-ci], /draft [list|approve <id>|dismiss <id>], /recipes [list|materialize <slug>], /mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>], /tasks, /cancel-wave <waveId>, /worktrees [prune [--force]], /merge <taskId> [--strategy=squash|ff-only|merge], /discard <taskId>, /routes [limit], /new, /compact, /dream [status|diff|rollback|now|proposals|approve|reject], /cron [list|add|del], /remind <when> <msg>, /reminders [--all], /prompt-budget, /obelisk <query>, /approve <id>, /deny <id>, /resume <id> [answer...], /msg <id> <text>, /inspect <id>, /tern (/herdr), /sedna, /ledger <query>, /dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <goal>, /quit.",
      ),
    );
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "pa> ",
  });

  rl.prompt();

  for await (const line of rl) {
    const shouldContinue = await runtime.handleLine(line);
    if (!shouldContinue) {
      break;
    }
    rl.prompt();
  }

  rl.close();
  await runtime.close();
}

const isMain =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  runCli().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
