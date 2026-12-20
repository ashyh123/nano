import { z } from "zod";

export const WorkerKindSchema = z.enum(["pi", "sedna", "headless", "herdr", "dreaming", "cua"]);
export type WorkerKind = z.infer<typeof WorkerKindSchema>;

export const HerdrAgentKindSchema = z.enum(["gemini", "codex", "devin", "pi", "agy"]);
export type HerdrAgentKind = z.infer<typeof HerdrAgentKindSchema>;

export const WorkerTaskSpecSchema = z.object({
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  herdrAgent: HerdrAgentKindSchema.optional(),
  goal: z.string().min(1),
  instructions: z.string().min(1),
  cwd: z.string().optional(),
  repoRoot: z.string().optional(),
  branchBase: z.string().optional(),
  sednaSessionId: z.string().optional(),
  sednaSpace: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type WorkerTaskSpec = z.infer<typeof WorkerTaskSpecSchema>;

export const ArtifactSchema = z.object({
  kind: z.enum(["file", "git_branch", "sedna_space", "url", "data"]),
  location: z.string().min(1),
  description: z.string().min(1),
});
export type WorkerArtifact = z.infer<typeof ArtifactSchema>;

export const FileTrailSchema = z.object({
  path: z.string().min(1),
  changeType: z.enum(["create", "modify", "delete"]),
  diffSummary: z.string(),
});
export type FileTrail = z.infer<typeof FileTrailSchema>;

export const WorkerDoneReceiptSchema = z.object({
  taskId: z.string().min(1),
  workerKind: WorkerKindSchema,
  status: z.enum(["completed", "partial", "failed", "blocked"]),
  summary: z.string().min(1),
  artifacts: z.array(ArtifactSchema).default([]),
  verification: z.object({
    passed: z.boolean(),
    evidence: z.string(),
  }),
  fileTrails: z.array(FileTrailSchema).default([]),
  ledgerSessionId: z.string().optional(),
  nextActions: z.array(z.string()).default([]),
});
export type WorkerDoneReceipt = z.infer<typeof WorkerDoneReceiptSchema>;
