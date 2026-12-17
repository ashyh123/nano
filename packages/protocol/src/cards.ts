import { z } from "zod";
import { MemoryProvenanceSchema } from "./memory.js";

export const CardKindSchema = z.enum(["dialogue", "task", "system", "memory"]);
export type CardKind = z.infer<typeof CardKindSchema>;

export const CardActionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  command: z.string().min(1),
});
export type CardAction = z.infer<typeof CardActionSchema>;

export const LayeredCardSchema = z.object({
  id: z.string().min(1),
  kind: CardKindSchema,
  title: z.string().min(1),
  body: z.string(),
  taskId: z.string().optional(),
  status: z.string().optional(),
  provenance: z.array(MemoryProvenanceSchema).default([]),
  actions: z.array(CardActionSchema).optional(),
  createdAt: z.string().min(1),
});
export type LayeredCard = z.infer<typeof LayeredCardSchema>;
