import { z } from "zod";
import { WorkerDoneReceiptSchema, WorkerKindSchema } from "./receipts.js";

export const StateEventSchema = z.object({
  type: z.literal("state"),
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  phase: z.enum(["queued", "starting", "running", "verifying", "resumed"]),
  summary: z.string().min(1),
  timestamp: z.string().min(1),
});
export type StateEvent = z.infer<typeof StateEventSchema>;

export const BlockEventSchema = z.object({
  type: z.literal("block"),
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  blockKind: z.enum(["sedna_handoff", "herdr_blocked", "approval_required", "missing_input"]),
  reason: z.string().min(1),
  spaceId: z.string().optional(),
  tabId: z.string().optional(),
  paneId: z.string().optional(),
  resumeHint: z.string().min(1),
  timestamp: z.string().min(1),
});
export type BlockEvent = z.infer<typeof BlockEventSchema>;

export const ExitEventSchema = z.object({
  type: z.literal("exit"),
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  exitCode: z.number().int(),
  receipt: WorkerDoneReceiptSchema.optional(),
  stderr: z.string().optional(),
  durationMs: z.number().nonnegative(),
  timestamp: z.string().min(1),
});
export type ExitEvent = z.infer<typeof ExitEventSchema>;

export const SocketEventSchema = z.discriminatedUnion("type", [
  StateEventSchema,
  BlockEventSchema,
  ExitEventSchema,
]);
export type SocketEvent = z.infer<typeof SocketEventSchema>;
