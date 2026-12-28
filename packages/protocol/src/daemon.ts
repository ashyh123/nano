import { z } from "zod";
import {
  HerdrAgentKindSchema,
  type WaveWakeMode,
  WaveWakeModeSchema,
  WorkerKindSchema,
  type WorktreeMergeStrategy,
  WorktreeMergeStrategySchema,
  type WorktreeState,
  WorktreeStateSchema,
} from "./receipts.js";

export {
  type WaveWakeMode,
  WaveWakeModeSchema,
  type WorktreeMergeStrategy,
  WorktreeMergeStrategySchema,
  type WorktreeState,
  WorktreeStateSchema,
};

export const WorktreeMergeStatusSchema = z.enum([
  "merged",
  "no_changes",
  "conflict",
  "dirty_main_repo",
  "missing_worktree",
  "error",
]);
export type WorktreeMergeStatus = z.infer<typeof WorktreeMergeStatusSchema>;

export const WorktreeMergeResultSchema = z.object({
  taskId: z.string(),
  ok: z.boolean(),
  status: WorktreeMergeStatusSchema,
  strategy: WorktreeMergeStrategySchema.optional(),
  repoRoot: z.string().optional(),
  worktreePath: z.string().optional(),
  branch: z.string().optional(),
  targetBranch: z.string().optional(),
  commitSha: z.string().optional(),
  autoCommitted: z.boolean().optional(),
  conflictedFiles: z.array(z.string()).default([]),
  cleaned: z.boolean().default(false),
  message: z.string(),
});
export type WorktreeMergeResult = z.infer<typeof WorktreeMergeResultSchema>;

export const WorktreeSummarySchema = z.object({
  taskId: z.string().optional(),
  repoRoot: z.string(),
  worktreePath: z.string(),
  branch: z.string().optional(),
  state: z.union([WorktreeStateSchema, z.literal("orphan")]),
  dirty: z.boolean(),
  aheadCount: z.number().int().nonnegative(),
  changedFilesCount: z.number().int().nonnegative(),
  updatedAt: z.string().optional(),
});
export type WorktreeSummary = z.infer<typeof WorktreeSummarySchema>;

export const DurableTaskStatusSchema = z.enum([
  "queued",
  "running",
  "reviewing",
  "blocked",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type DurableTaskStatus = z.infer<typeof DurableTaskStatusSchema>;

export const DurableTaskRecordSchema = z.object({
  taskId: z.string().min(1),
  idempotencyKey: z.string().min(1).optional(),
  workerKind: WorkerKindSchema,
  herdrAgent: HerdrAgentKindSchema.optional(),
  goal: z.string().min(1),
  status: DurableTaskStatusSchema,
  blockKind: z.string().min(1).optional(),
  blockReason: z.string().optional(),
  worktreePath: z.string().optional(),
  worktreeBranch: z.string().optional(),
  repoRoot: z.string().optional(),
  worktreeBackend: z.enum(["herdr", "git"]).optional(),
  worktreeWorkspaceId: z.string().optional(),
  worktreeState: WorktreeStateSchema.optional(),
  worktreeBaseRef: z.string().optional(),
  worktreeMergedCommit: z.string().optional(),
  sednaSessionId: z.string().optional(),
  waveId: z.string().min(1).optional(),
  wakeMode: WaveWakeModeSchema.optional(),
  waveIndex: z.number().int().nonnegative().optional(),
  waveTotal: z.number().int().positive().optional(),
  specJson: z.string().optional(),
  receiptJson: z.string().optional(),
  sessionFile: z.string().optional(),
  consecutiveCrashes: z.number().int().nonnegative().optional(),
  reworkAttempts: z.number().int().nonnegative().optional(),
  replyBindingJson: z.string().optional(),
  lastCheckpointAt: z.string().optional(),
  error: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type DurableTaskRecord = z.infer<typeof DurableTaskRecordSchema>;

export const WaveStatusSchema = z.enum([
  "active",
  "completed",
  "partial_failed",
  "cancelled",
  "interrupted",
]);
export type WaveStatus = z.infer<typeof WaveStatusSchema>;

export const DurableWaveRecordSchema = z.object({
  waveId: z.string().min(1),
  goal: z.string().optional(),
  wakeMode: WaveWakeModeSchema,
  totalCount: z.number().int().positive(),
  status: WaveStatusSchema,
  taskIds: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
  settledAt: z.string().optional(),
});
export type DurableWaveRecord = z.infer<typeof DurableWaveRecordSchema>;

export const CronActionKindSchema = z.enum([
  "router_prompt",
  "worker_dispatch",
  "heartbeat",
  "popup_reminder",
]);
export type CronActionKind = z.infer<typeof CronActionKindSchema>;

export const PopupReminderDeliverySchema = z.enum(["popup", "notification", "both"]);
export type PopupReminderDelivery = z.infer<typeof PopupReminderDeliverySchema>;

export const PopupReminderPayloadSchema = z.object({
  title: z.string().min(1),
  message: z.string().min(1),
  sound: z.string().min(1).optional(),
  delivery: PopupReminderDeliverySchema.default("popup"),
  snoozeMinutes: z.number().int().positive().default(5),
  timeoutSeconds: z.number().int().positive().default(120),
  syncFeishu: z.boolean().default(true),
  oneShot: z.boolean().default(false),
});
export type PopupReminderPayload = z.infer<typeof PopupReminderPayloadSchema>;

export const ReminderRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  title: z.string().min(1),
  message: z.string().min(1),
  scheduleExpr: z.string().min(1),
  oneShot: z.boolean(),
  enabled: z.boolean(),
  nextRunAt: z.string().optional(),
  lastRunAt: z.string().optional(),
  lastStatus: z.string().optional(),
  delivery: PopupReminderDeliverySchema,
  snoozeMinutes: z.number().int().positive(),
  syncFeishu: z.boolean(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type ReminderRecord = z.infer<typeof ReminderRecordSchema>;

export const PopupDisplayActionSchema = z.enum([
  "dismissed",
  "snoozed",
  "timed_out",
  "notified",
  "failed",
]);
export type PopupDisplayAction = z.infer<typeof PopupDisplayActionSchema>;

export const PopupDisplayResultSchema = z.object({
  shown: z.boolean(),
  action: PopupDisplayActionSchema,
  buttonClicked: z.string().optional(),
  snoozeMinutes: z.number().int().positive().optional(),
  error: z.string().optional(),
});
export type PopupDisplayResult = z.infer<typeof PopupDisplayResultSchema>;

export const CronJobSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  scheduleExpr: z.string().min(1),
  actionKind: CronActionKindSchema,
  payloadJson: z.string(),
  enabled: z.boolean().default(true),
  lastRunAt: z.string().optional(),
  nextRunAt: z.string().optional(),
  lastStatus: z.string().optional(),
  lastError: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type CronJob = z.infer<typeof CronJobSchema>;

export const SednaWebhookEventSchema = z.object({
  eventId: z.string().min(1),
  eventType: z.string().min(1),
  sessionId: z.string().optional(),
  spaceId: z.string().optional(),
  tabId: z.string().optional(),
  taskId: z.string().optional(),
  payload: z.record(z.unknown()).default({}),
  timestamp: z.string().min(1),
});
export type SednaWebhookEvent = z.infer<typeof SednaWebhookEventSchema>;

export const OneBotMessageSegmentSchema = z.object({
  type: z.string().min(1),
  data: z.record(z.unknown()).default({}),
});
export type OneBotMessageSegment = z.infer<typeof OneBotMessageSegmentSchema>;

export const OneBotMessageEventSchema = z.object({
  post_type: z.string().default("message"),
  message_type: z.enum(["private", "group"]).optional(),
  sub_type: z.string().optional(),
  message_id: z.union([z.string(), z.number()]).optional(),
  self_id: z.union([z.string(), z.number()]).optional(),
  user_id: z.union([z.string(), z.number()]).optional(),
  group_id: z.union([z.string(), z.number()]).optional(),
  raw_message: z.string().optional(),
  message: z.union([z.string(), z.array(OneBotMessageSegmentSchema)]).optional(),
  sender: z
    .object({
      user_id: z.union([z.string(), z.number()]).optional(),
      nickname: z.string().optional(),
      card: z.string().optional(),
    })
    .passthrough()
    .optional(),
  time: z.number().optional(),
});
export type OneBotMessageEvent = z.infer<typeof OneBotMessageEventSchema>;

export const GenericQqWebhookEventSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  chatType: z.enum(["private", "group"]).default("private"),
  chatId: z.union([z.string(), z.number()]).optional(),
  senderId: z.union([z.string(), z.number()]).optional(),
  senderName: z.string().optional(),
  text: z.string().min(1),
  timestamp: z.string().optional(),
  tags: z.array(z.string()).optional(),
});
export type GenericQqWebhookEvent = z.infer<typeof GenericQqWebhookEventSchema>;

export const QqWebhookPayloadSchema = z.union([
  OneBotMessageEventSchema,
  GenericQqWebhookEventSchema,
]);
export type QqWebhookPayload = z.infer<typeof QqWebhookPayloadSchema>;

// ─── NanoDurable v1 Schemas ───────────────────────────────────────────────────

export const DEFAULT_RESTART_LIMIT = 5;

export const ToolReplayPolicySchema = z.enum(["safe", "handoff_to_llm", "never"]);
export type ToolReplayPolicy = z.infer<typeof ToolReplayPolicySchema>;

export const DurableStepStatusSchema = z.enum(["running", "completed", "interrupted", "failed"]);
export type DurableStepStatus = z.infer<typeof DurableStepStatusSchema>;

export const DurableStepRecordSchema = z.object({
  taskId: z.string().min(1),
  stepKey: z.string().min(1),
  status: DurableStepStatusSchema,
  replayPolicy: ToolReplayPolicySchema,
  outputJson: z.string().optional(),
  errorJson: z.string().optional(),
  updatedAt: z.string().min(1),
});
export type DurableStepRecord = z.infer<typeof DurableStepRecordSchema>;

export const DurableSignalRecordSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  signalName: z.string().min(1),
  payloadJson: z.string().optional(),
  consumedAt: z.string().optional(),
  createdAt: z.string().min(1),
});
export type DurableSignalRecord = z.infer<typeof DurableSignalRecordSchema>;

export const DurableTimerRecordSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  wakeAt: z.string().min(1),
  reason: z.string().min(1),
  firedAt: z.string().optional(),
  createdAt: z.string().min(1),
});
export type DurableTimerRecord = z.infer<typeof DurableTimerRecordSchema>;

export const EffectLedgerStatusSchema = z.enum(["committed", "compensated"]);
export type EffectLedgerStatus = z.infer<typeof EffectLedgerStatusSchema>;

export const EffectLedgerRecordSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  effectFingerprint: z.string().min(1),
  kind: z.string().min(1),
  status: EffectLedgerStatusSchema,
  approvalNonce: z.string().optional(),
  createdAt: z.string().min(1),
});
export type EffectLedgerRecord = z.infer<typeof EffectLedgerRecordSchema>;

export const TaskReplyBindingSchema = z.object({
  channel: z.string().min(1),
  chatId: z.string().optional(),
  threadId: z.string().optional(),
  replyToMessageId: z.string().optional(),
  sessionKey: z.string().optional(),
});
export type TaskReplyBinding = z.infer<typeof TaskReplyBindingSchema>;
