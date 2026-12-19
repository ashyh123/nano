import { z } from "zod";
import { HerdrAgentKindSchema, WorkerKindSchema } from "./receipts.js";

export const DurableTaskStatusSchema = z.enum([
  "queued",
  "running",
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
  sednaSessionId: z.string().optional(),
  specJson: z.string().optional(),
  receiptJson: z.string().optional(),
  error: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type DurableTaskRecord = z.infer<typeof DurableTaskRecordSchema>;

export const CronActionKindSchema = z.enum(["router_prompt", "worker_dispatch", "heartbeat"]);
export type CronActionKind = z.infer<typeof CronActionKindSchema>;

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
