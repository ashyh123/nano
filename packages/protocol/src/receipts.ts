import { z } from "zod";

export const WorkerKindSchema = z.enum([
  "pi",
  "ego",
  "sedna",
  "headless",
  "herdr",
  "dreaming",
  "cua",
]);
export type WorkerKind = z.infer<typeof WorkerKindSchema>;

export const HerdrAgentKindSchema = z.enum(["gemini", "codex", "devin", "pi", "agy"]);
export type HerdrAgentKind = z.infer<typeof HerdrAgentKindSchema>;

export const HerdrOverflowReasonSchema = z.enum(["busy", "cooldown"]);
export type HerdrOverflowReason = z.infer<typeof HerdrOverflowReasonSchema>;

export const HerdrAgentSelectionSchema = z.union([HerdrAgentKindSchema, z.literal("auto")]);
export type HerdrAgentSelection = z.infer<typeof HerdrAgentSelectionSchema>;

export const WorktreeStateSchema = z.enum([
  "active",
  "pending_merge",
  "merged",
  "conflict",
  "discarded",
  "cleaned",
]);
export type WorktreeState = z.infer<typeof WorktreeStateSchema>;

export const WorktreeMergeStrategySchema = z.enum(["squash", "ff-only", "merge"]);
export type WorktreeMergeStrategy = z.infer<typeof WorktreeMergeStrategySchema>;

export const WaveWakeModeSchema = z.enum(["each", "all"]);
export type WaveWakeMode = z.infer<typeof WaveWakeModeSchema>;

export const CapabilityTierSchema = z.enum([
  "read_only",
  "reversible_local",
  "irreversible_external",
]);
export type CapabilityTier = z.infer<typeof CapabilityTierSchema>;

export const UndoTransactionKindSchema = z.enum(["apfs_clone", "git_commit", "macos_trash"]);
export type UndoTransactionKind = z.infer<typeof UndoTransactionKindSchema>;

export const UndoTransactionRecordSchema = z.object({
  txId: z.string().min(1),
  taskId: z.string().min(1),
  kind: UndoTransactionKindSchema,
  targetPath: z.string().min(1),
  snapshotPath: z.string().min(1),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1),
  revertedAt: z.string().min(1).optional(),
});
export type UndoTransactionRecord = z.infer<typeof UndoTransactionRecordSchema>;

export const TaskJoinPolicySchema = z.enum(["all_ok", "any_ok", "all_settled"]);
export type TaskJoinPolicy = z.infer<typeof TaskJoinPolicySchema>;

export const TaskRetryPolicySchema = z.object({
  maxAttempts: z.number().int().min(1).max(5),
  backoffMs: z.number().int().nonnegative().optional(),
  escalateAgent: HerdrAgentKindSchema.optional(),
});
export type TaskRetryPolicy = z.infer<typeof TaskRetryPolicySchema>;

export const TaskVerifierGateSchema = z.object({
  kind: z.enum(["headless", "pi"]),
  commandOrPrompt: z.string().min(1),
  maxFixCycles: z.number().int().min(0).max(3).optional(),
});
export type TaskVerifierGate = z.infer<typeof TaskVerifierGateSchema>;

export const WorkerTaskSpecSchema = z.object({
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  herdrAgent: HerdrAgentSelectionSchema.optional(),
  goal: z.string().min(1),
  instructions: z.string().min(1),
  cwd: z.string().optional(),
  repoRoot: z.string().optional(),
  branchBase: z.string().optional(),
  autoMerge: z.boolean().optional(),
  mergeStrategy: WorktreeMergeStrategySchema.optional(),
  sednaSessionId: z.string().optional(),
  sednaSpace: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  waveId: z.string().min(1).optional(),
  wakeMode: WaveWakeModeSchema.optional(),
  waveIndex: z.number().int().nonnegative().optional(),
  waveTotal: z.number().int().positive().optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  joinPolicy: TaskJoinPolicySchema.optional(),
  retryPolicy: TaskRetryPolicySchema.optional(),
  verifierGate: TaskVerifierGateSchema.optional(),
  itemSlug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
    .optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type WorkerTaskSpec = z.infer<typeof WorkerTaskSpecSchema>;

export const BatchDispatchSpecSchema = z.object({
  waveId: z.string().min(1).optional(),
  goal: z.string().optional(),
  wakeMode: WaveWakeModeSchema.default("all"),
  tasks: z.array(WorkerTaskSpecSchema).min(1).max(20),
});
export type BatchDispatchSpec = z.infer<typeof BatchDispatchSpecSchema>;

export const ArtifactSchema = z.object({
  kind: z.enum(["file", "git_branch", "ego_space", "sedna_space", "url", "data", "screenshot"]),
  location: z.string().min(1),
  description: z.string().min(1),
});
export type WorkerArtifact = z.infer<typeof ArtifactSchema>;

export const TelemetryOperationSchema = z.enum([
  "router_turn",
  "worker_run",
  "dreaming",
  "heartbeat",
  "embedding",
  "tool_call",
]);
export type TelemetryOperation = z.infer<typeof TelemetryOperationSchema>;

export const TelemetrySpanStatusSchema = z.enum(["ok", "error", "fallback", "budget_blocked"]);
export type TelemetrySpanStatus = z.infer<typeof TelemetrySpanStatusSchema>;

export const TelemetrySpanSchema = z.object({
  spanId: z.string().min(1),
  traceId: z.string().min(1),
  parentSpanId: z.string().min(1).optional(),
  operation: TelemetryOperationSchema,
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  thinkingLevel: z.string().min(1).optional(),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  cacheWriteTokens: z.number().int().nonnegative().default(0),
  thinkingTokens: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().default(0),
  latencyMs: z.number().nonnegative().default(0),
  promptPrefixSha256: z.string().min(1).optional(),
  status: TelemetrySpanStatusSchema,
  metaJson: z.string().optional(),
  createdAt: z.string().min(1),
});
export type TelemetrySpan = z.infer<typeof TelemetrySpanSchema>;

export const TelemetrySummarySchema = z.object({
  durationMs: z.number().nonnegative(),
  model: z.string().optional(),
  thinkingLevel: z.string().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  thinkingTokens: z.number().int().nonnegative().optional(),
  promptPrefixSha256: z.string().min(1).optional(),
  contextTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().optional(),
  toolCalls: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
});
export type TelemetrySummary = z.infer<typeof TelemetrySummarySchema>;

export function formatAgentRef(taskId: string): string {
  const trimmed = taskId.trim();
  return trimmed.startsWith("agent://") ? trimmed : `agent://${trimmed}`;
}

export function parseAgentRef(refOrId: string): string {
  const trimmed = refOrId.trim();
  return trimmed.replace(/^agent:\/\//, "").trim();
}

export const FileTrailSchema = z.object({
  path: z.string().min(1),
  changeType: z.enum(["create", "modify", "delete"]),
  diffSummary: z.string(),
});
export type FileTrail = z.infer<typeof FileTrailSchema>;

/**
 * Structured completion-report fields for the fixed「核验汇报」template.
 * Filled by the reporting LLM (or worker) via structured output, not free text.
 * All fields are optional: tasks without numeric data may leave them empty.
 */
export const CompletionReportSchema = z.object({
  /** 口径名称 — data source / metric definition (e.g. "本周提交数"). */
  metricName: z.string().optional(),
  /** 对比基线 — comparison baseline (e.g. "上周同期"). */
  baseline: z.string().optional(),
  /** 变化 — delta vs baseline (e.g. "+12%"). */
  change: z.string().optional(),
});
export type CompletionReport = z.infer<typeof CompletionReportSchema>;

export const ReceiptWorktreeSummarySchema = z.object({
  path: z.string(),
  branch: z.string().optional(),
  baseRef: z.string().optional(),
  headSha: z.string().optional(),
  dirty: z.boolean(),
  aheadCount: z.number().int().nonnegative(),
  state: WorktreeStateSchema.optional(),
});
export type ReceiptWorktreeSummary = z.infer<typeof ReceiptWorktreeSummarySchema>;

export const WorkerDoneReceiptSchema = z.object({
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  status: z.enum(["completed", "partial", "failed", "blocked"]),
  summary: z.string().min(1),
  artifacts: z.array(ArtifactSchema).default([]),
  verification: z.object({
    passed: z.boolean(),
    evidence: z.string(),
  }),
  fileTrails: z.array(FileTrailSchema).default([]),
  ledgerSessionId: z.string().optional(),
  nextActions: z.array(z.string()).default([]),
  report: CompletionReportSchema.optional(),
  worktree: ReceiptWorktreeSummarySchema.optional(),
  herdrAgent: HerdrAgentKindSchema.optional(),
  herdrOverflowFrom: HerdrAgentKindSchema.optional(),
  herdrOverflowReason: HerdrOverflowReasonSchema.optional(),
  telemetry: TelemetrySummarySchema.optional(),
});
export type WorkerDoneReceipt = z.infer<typeof WorkerDoneReceiptSchema>;
