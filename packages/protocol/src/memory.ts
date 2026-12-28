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
  "L3_VAULT",
  "OBELISK",
]);
export type MemoryLayer = z.infer<typeof MemoryLayerSchema>;

export const PrivacyTierSchema = z.enum([
  "public",
  "personal_cloud_ok",
  "local_only_sensitive",
  "never_ingest",
]);
export type PrivacyTier = z.infer<typeof PrivacyTierSchema>;

export const PRIVACY_TIER_RANK: Record<PrivacyTier, number> = {
  public: 0,
  personal_cloud_ok: 1,
  local_only_sensitive: 2,
  never_ingest: 3,
};

export function isPrivacyTierAllowed(tier: PrivacyTier, maxTier: PrivacyTier): boolean {
  return PRIVACY_TIER_RANK[tier] <= PRIVACY_TIER_RANK[maxTier];
}

export const VaultDomainSchema = z.enum([
  "browser",
  "qq",
  "notes",
  "email",
  "calendar",
  "docs",
  "highlights",
  "daily_log",
  "contacts",
  "health",
  "finance",
  "other",
]);
export type VaultDomain = z.infer<typeof VaultDomainSchema>;

export const VaultSourceSchema = z.object({
  id: z.string().min(1),
  connectorKind: z.string().min(1),
  domain: VaultDomainSchema,
  defaultPrivacyTier: PrivacyTierSchema.default("local_only_sensitive"),
  cursorJson: z.string().optional(),
  lastSyncedAt: z.string().optional(),
  status: z.enum(["active", "paused", "error"]).default("active"),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type VaultSource = z.infer<typeof VaultSourceSchema>;

export const VaultItemInputSchema = z.object({
  sourceId: z.string().min(1),
  connectorKind: z.string().min(1).optional(),
  externalId: z.string().min(1),
  domain: VaultDomainSchema.default("other"),
  title: z.string().max(512).default(""),
  rawText: z.string(),
  sourceUri: z.string().max(2048).optional(),
  author: z.string().max(256).optional(),
  participants: z.array(z.string().max(256)).max(64).default([]),
  tags: z.array(z.string().max(128)).max(32).default([]),
  meta: z.record(z.unknown()).default({}),
  privacyTier: PrivacyTierSchema.default("local_only_sensitive"),
  occurredAt: z.string().min(1).optional(),
  expiresAt: z.string().min(1).optional(),
});
export type VaultItemInput = z.input<typeof VaultItemInputSchema>;

export const VaultItemSchema = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  externalId: z.string().min(1),
  domain: VaultDomainSchema,
  title: z.string(),
  rawText: z.string(),
  contentHash: z.string().min(1),
  sourceUri: z.string().optional(),
  author: z.string().optional(),
  participants: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  meta: z.record(z.unknown()).default({}),
  privacyTier: PrivacyTierSchema,
  occurredAt: z.string().min(1),
  ingestedAt: z.string().min(1),
  updatedAt: z.string().min(1),
  expiresAt: z.string().optional(),
  deletedAt: z.string().optional(),
});
export type VaultItem = z.infer<typeof VaultItemSchema>;

export const VaultSearchFilterSchema = z.object({
  domain: VaultDomainSchema.optional(),
  sourceId: z.string().min(1).optional(),
  since: z.string().min(1).optional(),
  until: z.string().min(1).optional(),
  maxPrivacyTier: PrivacyTierSchema.default("personal_cloud_ok"),
  limit: z.number().int().positive().max(50).default(10),
});
export type VaultSearchFilter = z.input<typeof VaultSearchFilterSchema>;

export const VaultSearchHitSchema = z.object({
  chunkId: z.string().min(1),
  itemId: z.string().min(1),
  sourceId: z.string().min(1),
  domain: VaultDomainSchema,
  title: z.string(),
  snippet: z.string(),
  sourceUri: z.string().optional(),
  author: z.string().optional(),
  privacyTier: PrivacyTierSchema,
  occurredAt: z.string().min(1),
  score: z.number(),
});
export type VaultSearchHit = z.infer<typeof VaultSearchHitSchema>;

export const VaultStatsSchema = z.object({
  totalItems: z.number().int().nonnegative(),
  totalChunks: z.number().int().nonnegative(),
  totalEmbeddings: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  bySource: z.array(
    z.object({
      sourceId: z.string(),
      domain: VaultDomainSchema,
      privacyTier: PrivacyTierSchema,
      itemCount: z.number().int().nonnegative(),
      bytes: z.number().int().nonnegative(),
      lastSyncedAt: z.string().optional(),
    }),
  ),
  byDomain: z.record(z.number().int().nonnegative()),
  byPrivacyTier: z.record(z.number().int().nonnegative()),
});
export type VaultStats = z.infer<typeof VaultStatsSchema>;

export const ForgetResultSchema = z.object({
  selector: z.string().min(1),
  mode: z.enum(["dry_run", "execute"]),
  vaultItems: z.number().int().nonnegative(),
  vaultChunks: z.number().int().nonnegative(),
  l1Narratives: z.number().int().nonnegative(),
  l1Topics: z.number().int().nonnegative(),
  l1Slots: z.number().int().nonnegative(),
  l1GraphEdges: z.number().int().nonnegative(),
  l1GraphEntities: z.number().int().nonnegative(),
  l1Embeddings: z.number().int().nonnegative(),
  l0Proposals: z.number().int().nonnegative(),
  dreamSnapshotsScrubbed: z.number().int().nonnegative(),
  blockedEntriesAdded: z.number().int().nonnegative(),
  totalAffected: z.number().int().nonnegative(),
});
export type ForgetResult = z.infer<typeof ForgetResultSchema>;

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
  deadEnds: z.array(z.string().max(240)).max(16).default([]),
  next: z.array(z.string().max(512)).max(32).default([]),
  ledgerSessionId: z.string().min(1),
  createdAt: z.string().min(1),
});
export type L2RollingRecap = z.infer<typeof L2RollingRecapSchema>;

export const ExecutionModePresetSchema = z.enum(["fast", "balanced", "ultimate"]);
export type ExecutionModePreset = z.infer<typeof ExecutionModePresetSchema>;

export const ProjectItemStatusSchema = z.enum(["todo", "in_progress", "completed", "archived"]);
export type ProjectItemStatus = z.infer<typeof ProjectItemStatusSchema>;

export const ProjectItemArtifactSchema = z.object({
  kind: z.enum(["imported", "delivery"]),
  location: z.string().min(1),
  description: z.string().min(1),
  taskId: z.string().min(1).optional(),
  addedAt: z.string().min(1),
});
export type ProjectItemArtifact = z.infer<typeof ProjectItemArtifactSchema>;

export const ProjectItemSlugRegex = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const ProjectItemSchema = z.object({
  slug: z.string().regex(ProjectItemSlugRegex),
  title: z.string().min(1).max(160),
  goal: z.string().min(1).max(1024),
  status: ProjectItemStatusSchema.default("in_progress"),
  workspacePath: z.string().min(1).optional(),
  contextMd: z.string().default(""),
  materials: z.array(ProjectItemArtifactSchema).default([]),
  deliveries: z.array(ProjectItemArtifactSchema).default([]),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type ProjectItem = z.infer<typeof ProjectItemSchema>;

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

/** One claim in a `/ask` answer, tied to a numbered piece of evidence. */
export const VaultAskPointSchema = z.object({
  ref: z.number().int().positive(),
  point: z.string().trim().min(1).max(400),
});
export type VaultAskPoint = z.infer<typeof VaultAskPointSchema>;

/** What the model may reply during `/ask`: search again, or give the final judgement. */
export const VaultAskReplySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("search"),
    queries: z.array(z.string().trim().min(1).max(80)).min(1).max(5),
    since: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullish(),
    until: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullish(),
  }),
  z.object({
    action: z.literal("answer"),
    verdict: z.string().trim().min(1).max(2_000),
    confidence: z.enum(["high", "medium", "low", "unknown"]),
    support: z.array(VaultAskPointSchema).max(10).default([]),
    against: z.array(VaultAskPointSchema).max(10).default([]),
    freshness: z.string().trim().max(400).default(""),
    missing: z.array(z.string().trim().min(1).max(200)).max(6).default([]),
  }),
]);
export type VaultAskReply = z.infer<typeof VaultAskReplySchema>;
export type VaultAskAnswer = Extract<VaultAskReply, { action: "answer" }>;
