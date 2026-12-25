import { z } from "zod";
import { MemoryProvenanceSchema } from "./memory.js";
import { TelemetrySummarySchema } from "./receipts.js";

export const CardKindSchema = z.enum(["dialogue", "task", "system", "memory"]);
export type CardKind = z.infer<typeof CardKindSchema>;

export const CardActionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  command: z.string().min(1),
});
export type CardAction = z.infer<typeof CardActionSchema>;

export const CardImageSchema = z
  .object({
    localPath: z.string().min(1).optional(),
    imageKey: z.string().min(1).optional(),
    alt: z.string().optional(),
    mimeType: z.string().optional(),
  })
  .refine((v) => Boolean(v.localPath || v.imageKey), {
    message: "CardImage requires localPath or imageKey",
  });
export type CardImage = z.infer<typeof CardImageSchema>;

export const CollapsibleCardSectionSchema = z.object({
  title: z.string().min(1),
  body: z.string(),
  expanded: z.boolean().optional(),
});
export type CollapsibleCardSection = z.infer<typeof CollapsibleCardSectionSchema>;

export const LayeredCardSchema = z.object({
  id: z.string().min(1),
  kind: CardKindSchema,
  title: z.string().min(1),
  body: z.string(),
  taskId: z.string().optional(),
  status: z.string().optional(),
  provenance: z.array(MemoryProvenanceSchema).default([]),
  actions: z.array(CardActionSchema).optional(),
  images: z.array(CardImageSchema).max(4).optional(),
  collapsibleSections: z.array(CollapsibleCardSectionSchema).optional(),
  telemetry: TelemetrySummarySchema.optional(),
  createdAt: z.string().min(1),
});
export type LayeredCard = z.infer<typeof LayeredCardSchema>;
