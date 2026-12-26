import { WorkerTaskSpecSchema } from "@pa/protocol";
import { z } from "zod";

export const CliCronRouterPromptPayloadSchema = z.object({
  prompt: z.string().min(1),
});

export const CliCronHeartbeatPayloadSchema = z
  .object({
    message: z.string().optional(),
  })
  .default({});

export const CliCronWorkerDispatchPayloadSchema = WorkerTaskSpecSchema.extend({
  taskId: z.string().min(1).optional(),
  instructions: z.string().min(1).optional(),
});
