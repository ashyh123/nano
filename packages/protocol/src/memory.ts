import { z } from "zod";
import { WorkerKindSchema } from "./receipts.js";

export const MemoryLayerSchema = z.enum([
  "L1_SLOT",
  "L1_NARRATIVE",
  "L1_TOPIC",
  "L1_VECTOR",
  "L1_GRAPH",
  "L2_RECAP",
  "L2_RECIPE",
  "L3_LEDGER",
  "OBELISK",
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
  goal: z.string().min(1).max(2048),
  decisions: z.array(z.string().max(512)).max(32).default([]),
  state: z.string().min(1).max(2048),
  artifacts: z.array(z.string().max(512)).max(32).default([]),
  risks: z.array(z.string().max(512)).max(32).default([]),
  next: z.array(z.string().max(512)).max(32).default([]),
  ledgerSessionId: z.string().min(1),
  createdAt: z.string().min(1),
});
export type L2RollingRecap = z.infer<typeof L2RollingRecapSchema>;

export const TopicStatusSchema = z.enum(["active", "archived"]);
export type TopicStatus = z.infer<typeof TopicStatusSchema>;

export const TopicEntrySchema = z.object({
  id: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9-]{1,48}$/),
  title: z.string().min(1).max(64),
  summary: z.string().min(1).max(200),
  synonyms: z.array(z.string().min(1).max(32)).max(8).default([]),
  ledgerRefs: z.array(z.string().min(1).max(64)).max(8).default([]),
  weight: z.number().min(0.1).max(5).default(1),
  status: TopicStatusSchema.default("active"),
  updatedAt: z.string().min(1),
  createdAt: z.string().min(1),
});
export type TopicEntry = z.infer<typeof TopicEntrySchema>;

export const L0ProposalTargetSchema = z.enum(["identity.md", "profile.md", "rules.md"]);
export type L0ProposalTarget = z.infer<typeof L0ProposalTargetSchema>;

export const L0ProposalStatusSchema = z.enum(["pending", "approved", "rejected"]);
export type L0ProposalStatus = z.infer<typeof L0ProposalStatusSchema>;

export const L0ProposalSchema = z.object({
  id: z.string().min(1),
  targetFile: L0ProposalTargetSchema,
  rationale: z.string().min(1).max(200),
  proposedAddition: z.string().min(1).max(240),
  status: L0ProposalStatusSchema.default("pending"),
  dreamRunId: z.string().min(1),
  createdAt: z.string().min(1),
});
export type L0Proposal = z.infer<typeof L0ProposalSchema>;

export const DreamSlotKeyRegex = /^[a-z0-9._-]{1,48}$/;
export const DreamTopicSlugRegex = /^[a-z0-9-]{1,48}$/;

export const DreamPatchUpsertSlotSchema = z.object({
  key: z.string().regex(DreamSlotKeyRegex),
  value: z.string().min(1).max(160),
  reason: z.string().max(120).optional(),
});

export const DreamPatchUpsertTopicSchema = z.object({
  slug: z.string().regex(DreamTopicSlugRegex),
  title: z.string().min(1).max(64),
  summary: z.string().min(1).max(200),
  synonyms: z.array(z.string().min(1).max(32)).max(8).default([]),
  ledgerRefs: z.array(z.string().min(1).max(64)).max(8).default([]),
  weight: z.number().min(0.1).max(5).default(1),
});

export const DreamPatchL0ProposalSchema = z.object({
  targetFile: L0ProposalTargetSchema,
  rationale: z.string().min(1).max(200),
  proposedAddition: z.string().min(1).max(240),
});

export const DreamPatchSchema = z.object({
  upsertSlots: z.array(DreamPatchUpsertSlotSchema).max(24).default([]),
  deleteSlots: z.array(z.string().regex(DreamSlotKeyRegex)).max(24).default([]),
  upsertTopics: z.array(DreamPatchUpsertTopicSchema).max(32).default([]),
  archiveTopics: z.array(z.string().regex(DreamTopicSlugRegex)).max(32).default([]),
  pruneNarrativeIds: z.array(z.string().min(1).max(64)).max(50).default([]),
  l0Proposals: z.array(DreamPatchL0ProposalSchema).max(3).default([]),
});
export type DreamPatch = z.infer<typeof DreamPatchSchema>;

export const DreamRunStatusSchema = z.enum([
  "running",
  "completed",
  "skipped",
  "rejected",
  "failed",
]);
export type DreamRunStatus = z.infer<typeof DreamRunStatusSchema>;

export const DreamTriggerModeSchema = z.enum(["scheduled", "manual"]);
export type DreamTriggerMode = z.infer<typeof DreamTriggerModeSchema>;

export const DreamRunRecordSchema = z.object({
  id: z.string().min(1),
  runDate: z.string().min(1),
  triggerMode: DreamTriggerModeSchema,
  status: DreamRunStatusSchema,
  watermarkSessionId: z.string().optional(),
  watermarkNarrativeAt: z.string().optional(),
  diffSummary: z.string().optional(),
  zoneBBytes: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  startedAt: z.string().min(1),
  finishedAt: z.string().optional(),
});
export type DreamRunRecord = z.infer<typeof DreamRunRecordSchema>;

export const SystemPromptBudgetReportSchema = z.object({
  totalBytes: z.number().int().nonnegative(),
  maxTotalBytes: z.number().int().positive(),
  zoneABytes: z.number().int().nonnegative(),
  maxZoneABytes: z.number().int().positive(),
  zoneBBytes: z.number().int().nonnegative(),
  maxZoneBBytes: z.number().int().positive(),
  zoneCBytes: z.number().int().nonnegative(),
  maxZoneCBytes: z.number().int().positive(),
  l0Sha256: z.string().min(1),
  evictedCount: z.number().int().nonnegative(),
});
export type SystemPromptBudgetReport = z.infer<typeof SystemPromptBudgetReportSchema>;

export const MemoryWriteBudgetConfigSchema = z.object({
  slotKeyMaxBytes: z.number().int().positive().default(128),
  slotValueMaxBytes: z.number().int().positive().default(512),
  maxSlots: z.number().int().positive().default(128),
  maxTotalSlotsBytes: z.number().int().positive().default(32_768),
  narrativeMaxBytes: z.number().int().positive().default(1024),
  maxNarrativeTags: z.number().int().nonnegative().default(8),
  narrativeTagMaxBytes: z.number().int().positive().default(64),
  maxNarratives: z.number().int().positive().default(500),
  maxOnlineWritesPerTurn: z.number().int().positive().default(6),
});
export type MemoryWriteBudgetConfig = z.infer<typeof MemoryWriteBudgetConfigSchema>;

export const RouteTypeSchema = z.enum([
  "fast_triage",
  "worker_dispatch",
  "memory_recall",
  "blocked_resume",
]);
export type RouteType = z.infer<typeof RouteTypeSchema>;

export const RouteOutcomeSchema = z.enum(["pending", "completed", "failed", "reworked", "blocked"]);
export type RouteOutcome = z.infer<typeof RouteOutcomeSchema>;

const utf8Encoder = new TextEncoder();

export const RoutingRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  channel: z.string().min(1),
  promptSummary: z.string().refine((value) => utf8Encoder.encode(value).byteLength <= 240, {
    message: "promptSummary must be <= 240 UTF-8 bytes",
  }),
  routeType: RouteTypeSchema,
  workerKind: WorkerKindSchema.optional(),
  taskId: z.string().min(1).optional(),
  reason: z.string().min(1),
  outcome: RouteOutcomeSchema,
  reworkCount: z.number().int().nonnegative().default(0),
  latencyMs: z.number().nonnegative().optional(),
  createdAt: z.string().min(1),
  completedAt: z.string().min(1).optional(),
});
export type RoutingRecord = z.infer<typeof RoutingRecordSchema>;

export const GraphEntitySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  entityType: z.string().min(1).default("concept"),
  aliases: z.array(z.string().min(1)).default([]),
  summary: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type GraphEntity = z.infer<typeof GraphEntitySchema>;

export const GraphEdgeSchema = z.object({
  id: z.string().min(1),
  srcId: z.string().min(1),
  predicate: z.string().min(1),
  dstId: z.string().min(1),
  factText: z.string().min(1),
  validFrom: z.string().min(1),
  validTo: z.string().min(1).optional(),
  ingestedAt: z.string().min(1),
  supersededBy: z.string().min(1).optional(),
  confidence: z.number().min(0).max(1).default(1),
  sourceRef: z.string().optional(),
});
export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

export const EvalCaseCategorySchema = z.enum([
  "triage",
  "l1_recall",
  "worker_first_pass",
  "dream_conflict",
]);
export type EvalCaseCategory = z.infer<typeof EvalCaseCategorySchema>;

export const EvalCaseStatusSchema = z.enum(["candidate", "active", "retired"]);
export type EvalCaseStatus = z.infer<typeof EvalCaseStatusSchema>;

export const EvalCaseSchema = z.object({
  id: z.string().min(1),
  category: EvalCaseCategorySchema,
  status: EvalCaseStatusSchema.default("candidate"),
  signalType: z.string().min(1),
  sourceSessionId: z.string().optional(),
  sourceTraceId: z.string().optional(),
  input: z.string().min(1),
  expected: z.string().optional(),
  antiPattern: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type EvalCase = z.infer<typeof EvalCaseSchema>;

export const EvalRunSchema = z.object({
  id: z.string().min(1),
  l1RecallAt5: z.number().min(0).max(1),
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  detailsJson: z.string().optional(),
  createdAt: z.string().min(1),
});
export type EvalRun = z.infer<typeof EvalRunSchema>;

export const DigestUrgencySchema = z.enum(["low", "normal", "high", "critical"]);
export type DigestUrgency = z.infer<typeof DigestUrgencySchema>;

export const DigestItemStatusSchema = z.enum(["pending", "delivered", "dismissed"]);
export type DigestItemStatus = z.infer<typeof DigestItemStatusSchema>;

export const DigestItemSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  title: z.string().min(1),
  body: z.string().min(1),
  urgency: DigestUrgencySchema.default("normal"),
  score: z.number().default(0),
  metaJson: z.string().optional(),
  status: DigestItemStatusSchema.default("pending"),
  createdAt: z.string().min(1),
  deliveredAt: z.string().min(1).optional(),
});
export type DigestItem = z.infer<typeof DigestItemSchema>;

export const ProceduralRecipeStatusSchema = z.enum(["candidate", "verified", "deprecated"]);
export type ProceduralRecipeStatus = z.infer<typeof ProceduralRecipeStatusSchema>;

export const ProceduralRecipeSchema = z.object({
  id: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  version: z.number().int().positive().default(1),
  triggerSignature: z.string().min(1),
  workerKinds: z.array(z.string()).default([]),
  preconditions: z.array(z.string()).default([]),
  steps: z.array(z.string()).default([]),
  pitfalls: z.array(z.string()).default([]),
  successCount: z.number().int().nonnegative().default(0),
  failureCount: z.number().int().nonnegative().default(0),
  status: ProceduralRecipeStatusSchema.default("candidate"),
  sourceRefs: z.array(z.string()).default([]),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type ProceduralRecipe = z.infer<typeof ProceduralRecipeSchema>;

export const AutonomyLevelSchema = z.enum(["watch", "assist", "autonomous"]);
export type AutonomyLevel = z.infer<typeof AutonomyLevelSchema>;

export const StagedDraftStatusSchema = z.enum(["pending", "approved", "dismissed", "executed"]);
export type StagedDraftStatus = z.infer<typeof StagedDraftStatusSchema>;

export const StagedDraftSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  triggerSummary: z.string().min(1),
  title: z.string().min(1),
  preview: z.string().min(1),
  actionKind: z.string().min(1),
  actionPayloadJson: z.string().default("{}"),
  autonomyLevel: AutonomyLevelSchema.default("assist"),
  status: StagedDraftStatusSchema.default("pending"),
  createdAt: z.string().min(1),
  resolvedAt: z.string().min(1).optional(),
});
export type StagedDraft = z.infer<typeof StagedDraftSchema>;

export const ActivityLedgerEntrySchema = z.object({
  id: z.string().min(1),
  trigger: z.string().min(1),
  decision: z.string().min(1),
  rationale: z.string().min(1),
  autonomyLevel: AutonomyLevelSchema,
  artifactsJson: z.string().optional(),
  undoTaskId: z.string().min(1).optional(),
  createdAt: z.string().min(1),
});
export type ActivityLedgerEntry = z.infer<typeof ActivityLedgerEntrySchema>;

export const CrystallizedSkillStatusSchema = z.enum(["pending", "active", "disabled"]);
export type CrystallizedSkillStatus = z.infer<typeof CrystallizedSkillStatusSchema>;

export const CrystallizedSkillSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  description: z.string().min(1),
  inputSchemaJson: z.string().default("{}"),
  jsCode: z.string().min(1),
  sourceSessionIds: z.array(z.string()).default([]),
  verifiedReplayCount: z.number().int().nonnegative().default(0),
  status: CrystallizedSkillStatusSchema.default("pending"),
  usageCount: z.number().int().nonnegative().default(0),
  lastUsedAt: z.string().min(1).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type CrystallizedSkill = z.infer<typeof CrystallizedSkillSchema>;

export const DreamEvalResultSchema = z.object({
  passed: z.boolean(),
  sampledQueries: z.number().int().nonnegative(),
  baselineHits: z.number().int().nonnegative(),
  candidateHits: z.number().int().nonnegative(),
  regressionCount: z.number().int().nonnegative(),
  reason: z.string().min(1),
  details: z.array(z.string()).default([]),
});
export type DreamEvalResult = z.infer<typeof DreamEvalResultSchema>;
