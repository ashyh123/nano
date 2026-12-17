import { z } from "zod";

export const MemoryLayerSchema = z.enum([
  "L1_SLOT",
  "L1_NARRATIVE",
  "L1_VECTOR",
  "L2_RECAP",
  "L3_LEDGER",
]);
export type MemoryLayer = z.infer<typeof MemoryLayerSchema>;

export const MemoryProvenanceSchema = z.object({
  layer: MemoryLayerSchema,
  refId: z.string().min(1),
  label: z.string().min(1),
  score: z.number().optional(),
  timestamp: z.string().min(1),
});
export type MemoryProvenance = z.infer<typeof MemoryProvenanceSchema>;

export const L2RollingRecapSchema = z.object({
  goal: z.string().min(1),
  decisions: z.array(z.string()).default([]),
  state: z.string().min(1),
  artifacts: z.array(z.string()).default([]),
  risks: z.array(z.string()).default([]),
  next: z.array(z.string()).default([]),
  ledgerSessionId: z.string().min(1),
  createdAt: z.string().min(1),
});
export type L2RollingRecap = z.infer<typeof L2RollingRecapSchema>;
