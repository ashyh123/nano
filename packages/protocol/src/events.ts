import { z } from "zod";
import { WaveStatusSchema } from "./daemon.js";
import {
  HerdrAgentKindSchema,
  HerdrOverflowReasonSchema,
  WaveWakeModeSchema,
  WorkerDoneReceiptSchema,
  WorkerKindSchema,
} from "./receipts.js";

export const StateEventSchema = z.object({
  type: z.literal("state"),
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  phase: z.enum(["queued", "starting", "running", "verifying", "resumed"]),
  summary: z.string().min(1),
  waveId: z.string().optional(),
  herdrAgent: HerdrAgentKindSchema.optional(),
  herdrOverflowFrom: HerdrAgentKindSchema.optional(),
  herdrOverflowReason: HerdrOverflowReasonSchema.optional(),
  timestamp: z.string().min(1),
});
export type StateEvent = z.infer<typeof StateEventSchema>;

export const BlockEventSchema = z.object({
  type: z.literal("block"),
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  blockKind: z.enum([
    "sedna_handoff",
    "herdr_blocked",
    "approval_required",
    "missing_input",
    "need_input",
  ]),
  reason: z.string().min(1),
  choices: z.array(z.string().min(1)).max(6).optional(),
  spaceId: z.string().optional(),
  tabId: z.string().optional(),
  paneId: z.string().optional(),
  resumeHint: z.string().min(1),
  waveId: z.string().optional(),
  timestamp: z.string().min(1),
});
export type BlockEvent = z.infer<typeof BlockEventSchema>;

export const WorkerMessageDirectionSchema = z.enum(["router_to_worker", "worker_to_router"]);
export type WorkerMessageDirection = z.infer<typeof WorkerMessageDirectionSchema>;

export const WorkerMessageModeSchema = z.enum(["steer", "followup", "answer", "question"]);
export type WorkerMessageMode = z.infer<typeof WorkerMessageModeSchema>;

export const WorkerMessageSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  direction: WorkerMessageDirectionSchema,
  mode: WorkerMessageModeSchema,
  text: z.string().min(1),
  createdAt: z.string().min(1),
});
export type WorkerMessage = z.infer<typeof WorkerMessageSchema>;

export const WorkerInspectEventSchema = z.object({
  eventType: z.string(),
  summary: z.string(),
  createdAt: z.string(),
});
export type WorkerInspectEvent = z.infer<typeof WorkerInspectEventSchema>;

export const WorkerInspectResultSchema = z.object({
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  status: z.string().min(1),
  goal: z.string().min(1),
  blockKind: z.string().optional(),
  blockReason: z.string().optional(),
  recentEvents: z.array(WorkerInspectEventSchema).default([]),
  recentMessages: z.array(WorkerMessageSchema).default([]),
  outputTail: z.string().optional(),
  truncated: z.boolean().default(false),
});
export type WorkerInspectResult = z.infer<typeof WorkerInspectResultSchema>;

export const ProgressKindSchema = z.enum(["thinking", "tool", "output", "status"]);
export type ProgressKind = z.infer<typeof ProgressKindSchema>;

export const ProgressEventSchema = z.object({
  type: z.literal("progress"),
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  kind: ProgressKindSchema,
  text: z.string().min(1),
  waveId: z.string().optional(),
  herdrAgent: HerdrAgentKindSchema.optional(),
  herdrOverflowFrom: HerdrAgentKindSchema.optional(),
  herdrOverflowReason: HerdrOverflowReasonSchema.optional(),
  timestamp: z.string().min(1),
});
export type ProgressEvent = z.infer<typeof ProgressEventSchema>;

export const ExitEventSchema = z.object({
  type: z.literal("exit"),
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  exitCode: z.number().int(),
  receipt: WorkerDoneReceiptSchema.optional(),
  stderr: z.string().optional(),
  durationMs: z.number().nonnegative(),
  waveId: z.string().optional(),
  herdrAgent: HerdrAgentKindSchema.optional(),
  herdrOverflowFrom: HerdrAgentKindSchema.optional(),
  herdrOverflowReason: HerdrOverflowReasonSchema.optional(),
  timestamp: z.string().min(1),
});
export type ExitEvent = z.infer<typeof ExitEventSchema>;

export const WaveSettledEventSchema = z.object({
  type: z.literal("wave_settled"),
  waveId: z.string().min(1),
  wakeMode: WaveWakeModeSchema,
  status: WaveStatusSchema,
  goal: z.string().optional(),
  taskIds: z.array(z.string()),
  completedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  cancelledCount: z.number().int().nonnegative(),
  interruptedCount: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  timestamp: z.string(),
});
export type WaveSettledEvent = z.infer<typeof WaveSettledEventSchema>;

export const SocketEventSchema = z.discriminatedUnion("type", [
  StateEventSchema,
  BlockEventSchema,
  ProgressEventSchema,
  ExitEventSchema,
  WaveSettledEventSchema,
]);
export type SocketEvent = z.infer<typeof SocketEventSchema>;
