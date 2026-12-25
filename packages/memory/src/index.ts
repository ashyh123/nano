import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { L0Proposal, MemoryWriteBudgetConfig } from "@pa/protocol";
import type Database from "better-sqlite3";
import { ActivityLedger } from "./activity-ledger.js";
import { CrystallizedSkillStore } from "./crystallized-skills.js";
import { openMemoryDb } from "./db.js";
import { DigestQueue } from "./digest-queue.js";
import { DreamConsolidator } from "./dreaming.js";
import { EvalFlywheel } from "./eval-flywheel.js";
import {
  L0_FILE_ORDER,
  L0_MAX_BYTES,
  L0BudgetExceededError,
  type L0CoreResult,
  loadL0StaticCore,
} from "./l0-static-core.js";
import { L1ContextGraph } from "./l1-graph.js";
import { L1RightBrain } from "./l1-right-brain.js";
import { type EmbeddingProvider, L1VectorStore } from "./l1-vector.js";
import { L2Compaction } from "./l2-compaction.js";
import { L3Ledger } from "./l3-ledger.js";
import { ObeliskAdapter, type ObeliskAdapterOptions } from "./obelisk-adapter.js";
import { PredictivePrefetcher, type PredictivePrefetcherOptions } from "./prefetch.js";
import { ProceduralRecipeStore } from "./procedural-recipes.js";
import { RoutingRecordStore } from "./routing-records.js";
import { StagedDraftStore } from "./staged-drafts.js";
import {
  containsForbiddenPromptMarker,
  type RenderDreamedZoneBResult,
  renderDreamedZoneB,
  SystemPromptIntegrityError,
} from "./system-prompt-budget.js";
import { TelemetryLedger } from "./telemetry-ledger.js";

export * from "./activity-ledger.js";
export * from "./crystallized-skills.js";
export * from "./db.js";
export * from "./digest-queue.js";
export * from "./dream-eval.js";
export * from "./dreaming.js";
export * from "./eval-flywheel.js";
export * from "./l0-static-core.js";
export * from "./l1-graph.js";
export * from "./l1-right-brain.js";
export * from "./l1-vector.js";
export * from "./l2-compaction.js";
export * from "./l3-ledger.js";
export * from "./obelisk-adapter.js";
export * from "./prefetch.js";
export * from "./procedural-recipes.js";
export * from "./routing-records.js";
export * from "./staged-drafts.js";
export * from "./system-prompt-budget.js";
export * from "./telemetry-ledger.js";
export type { Database };

const ALLOWED_L0_FILES = new Set<string>(L0_FILE_ORDER);

export interface ApproveL0ProposalResult {
  proposal: L0Proposal;
  targetPath: string;
  l0: L0CoreResult;
}

export interface MemoryStoreOptions {
  dbPath: string;
  l0Dir: string;
  bootstrapL0FromDir?: string;
  obelisk?: ObeliskAdapterOptions;
  writeBudget?: Partial<MemoryWriteBudgetConfig>;
  embeddingProvider?: EmbeddingProvider | null;
  prefetch?: PredictivePrefetcherOptions;
}

/**
 * Facade combining all four memory layers (L0 static core, L1 right brain,
 * L2 rolling compaction, L3 lossless ledger), DreamConsolidator, RoutingRecordStore,
 * ObeliskAdapter, PredictivePrefetcher, and TelemetryLedger over a single SQLite database.
 */
export class MemoryStore {
  readonly db: Database.Database;
  private readonly l0Dir: string;
  private readonly bootstrapL0FromDir?: string;
  private _l0: L0CoreResult;
  readonly l1: L1RightBrain;
  readonly l2: L2Compaction;
  readonly l3: L3Ledger;
  readonly routing: RoutingRecordStore;
  readonly dream: DreamConsolidator;
  readonly obelisk: ObeliskAdapter;
  readonly graph: L1ContextGraph;
  readonly evals: EvalFlywheel;
  readonly digestQueue: DigestQueue;
  readonly recipes: ProceduralRecipeStore;
  readonly skills: CrystallizedSkillStore;
  readonly drafts: StagedDraftStore;
  readonly activity: ActivityLedger;
  readonly prefetch: PredictivePrefetcher;
  readonly telemetry: TelemetryLedger;

  constructor(options: MemoryStoreOptions) {
    this.l0Dir = options.l0Dir;
    this.bootstrapL0FromDir = options.bootstrapL0FromDir;
    this._l0 = loadL0StaticCore(options.l0Dir, {
      bootstrapFromDir: options.bootstrapL0FromDir,
    });
    this.db = openMemoryDb(options.dbPath);
    const vectorStore = new L1VectorStore(this.db, options.embeddingProvider ?? null);
    this.l1 = new L1RightBrain(this.db, options.writeBudget, vectorStore);
    this.l2 = new L2Compaction(this.db);
    this.l3 = new L3Ledger(this.db);
    this.routing = new RoutingRecordStore(this.db);
    this.dream = new DreamConsolidator(this.db, this.l1, this.l2, this.l3, this.routing);
    this.obelisk = new ObeliskAdapter(this.l3, options.obelisk);
    this.graph = new L1ContextGraph(this.db);
    this.evals = new EvalFlywheel(this.db);
    this.digestQueue = new DigestQueue(this.db);
    this.recipes = new ProceduralRecipeStore(this.db);
    this.skills = new CrystallizedSkillStore(this.db);
    this.drafts = new StagedDraftStore(this.db);
    this.activity = new ActivityLedger(this.db);
    this.prefetch = new PredictivePrefetcher(this.l1, options.prefetch, this.graph);
    this.telemetry = new TelemetryLedger(this.db);
  }

  get l0(): L0CoreResult {
    return this._l0;
  }

  reloadL0(): L0CoreResult {
    this._l0 = loadL0StaticCore(this.l0Dir, {
      bootstrapFromDir: this.bootstrapL0FromDir,
    });
    return this._l0;
  }

  approveL0Proposal(id: string): ApproveL0ProposalResult {
    const raw = this.db
      .prepare(
        `SELECT id, target_file, rationale, proposed_addition, status, dream_run_id, created_at
         FROM l0_proposals
         WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          target_file: string;
          rationale: string;
          proposed_addition: string;
          status: string;
          dream_run_id: string;
          created_at: string;
        }
      | undefined;

    if (!raw) {
      throw new Error(`L0 proposal "${id}" not found`);
    }
    if (raw.status !== "pending") {
      throw new Error(`L0 proposal "${id}" is not pending (status: ${raw.status})`);
    }
    if (!ALLOWED_L0_FILES.has(raw.target_file)) {
      throw new Error(
        `Invalid L0 proposal target file "${raw.target_file}"; allowed: ${L0_FILE_ORDER.join(", ")}`,
      );
    }

    const addition = raw.proposed_addition.trim();
    if (!addition) {
      throw new Error(`L0 proposal "${id}" has an empty addition`);
    }
    if (containsForbiddenPromptMarker(addition)) {
      throw new SystemPromptIntegrityError(
        `Forbidden prompt marker detected in L0 proposal "${id}"`,
      );
    }

    const resolvedL0Dir = resolve(this.l0Dir);
    const targetPath = join(this.l0Dir, raw.target_file);
    const resolvedTarget = resolve(targetPath);
    if (!resolvedTarget.startsWith(`${resolvedL0Dir}${sep}`)) {
      throw new Error(`L0 proposal target path escapes l0Dir: "${raw.target_file}"`);
    }

    const existingSections: string[] = [];
    let existingTargetContent = "";
    for (const filename of L0_FILE_ORDER) {
      const filePath = join(this.l0Dir, filename);
      let content: string;
      try {
        content = readFileSync(filePath, "utf8");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to read L0 file "${filename}" at "${filePath}": ${message}`);
      }
      if (filename === raw.target_file) {
        existingTargetContent = content;
        const projected = `${content.trimEnd()}\n\n${addition}\n`;
        existingSections.push(projected.trim());
      } else {
        existingSections.push(content.trim());
      }
    }

    const projectedText = existingSections.join("\n\n");
    const projectedBytes = Buffer.byteLength(projectedText, "utf8");
    if (projectedBytes > L0_MAX_BYTES) {
      throw new L0BudgetExceededError(projectedBytes, L0_MAX_BYTES);
    }

    const nextContent = `${existingTargetContent.trimEnd()}\n\n${addition}\n`;
    writeFileSync(targetPath, nextContent, "utf8");
    try {
      const proposal = this.dream.resolveL0Proposal(id, "approved");
      if (!proposal) {
        throw new Error(`L0 proposal "${id}" could not be marked approved (no longer pending)`);
      }
      const l0 = this.reloadL0();
      return { proposal, targetPath, l0 };
    } catch (err) {
      writeFileSync(targetPath, existingTargetContent, "utf8");
      throw err;
    }
  }

  renderZoneB(
    now: Date = new Date(),
    options?: { sessionId?: string; fallbackToGlobal?: boolean },
  ): RenderDreamedZoneBResult {
    return renderDreamedZoneB({
      slots: this.l1.slots.listSlots(),
      topics: this.l1.topics.listActive(100),
      latestRecap: this.l2.getLatestRecap(options?.sessionId, {
        fallbackToGlobal: options?.fallbackToGlobal,
      }),
      narratives: this.l1.narratives.listRecent(50),
      now,
    });
  }

  close(): void {
    this.db.close();
  }
}
