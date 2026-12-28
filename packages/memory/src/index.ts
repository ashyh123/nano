import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { ForgetResult, L0Proposal, MemoryWriteBudgetConfig } from "@pa/protocol";
import { ActivityLedger } from "./activity-ledger.js";
import { CrystallizedSkillStore } from "./crystallized-skills.js";
import { type Database, openMemoryDb } from "./db.js";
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
import {
  type EmbeddingProvider,
  L1VectorStore,
  OpenAiCompatEmbeddingProvider,
} from "./l1-vector.js";
import { L2Compaction } from "./l2-compaction.js";
import { L3Ledger } from "./l3-ledger.js";
import { L3PersonalVault, migrateChatChunks } from "./l3-vault.js";
import { ObeliskAdapter, type ObeliskAdapterOptions } from "./obelisk-adapter.js";
import { PredictivePrefetcher, type PredictivePrefetcherOptions } from "./prefetch.js";
import { ProceduralRecipeStore } from "./procedural-recipes.js";
import { ProjectItemStore } from "./project-items.js";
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
export * from "./l3-vault.js";
export * from "./obelisk-adapter.js";
export * from "./prefetch.js";
export * from "./procedural-recipes.js";
export * from "./project-items.js";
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
  itemsDir?: string;
  bootstrapL0FromDir?: string;
  obelisk?: ObeliskAdapterOptions;
  writeBudget?: Partial<MemoryWriteBudgetConfig>;
  embeddingProvider?: EmbeddingProvider | null;
  localEmbeddingProvider?: EmbeddingProvider | null;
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
  readonly vault: L3PersonalVault;
  readonly routing: RoutingRecordStore;
  readonly dream: DreamConsolidator;
  readonly obelisk: ObeliskAdapter;
  readonly graph: L1ContextGraph;
  readonly evals: EvalFlywheel;
  readonly digestQueue: DigestQueue;
  readonly recipes: ProceduralRecipeStore;
  readonly items: ProjectItemStore;
  readonly skills: CrystallizedSkillStore;
  readonly drafts: StagedDraftStore;
  readonly activity: ActivityLedger;
  readonly prefetch: PredictivePrefetcher;
  readonly telemetry: TelemetryLedger;
  private readonly l1VectorStore: L1VectorStore;

  constructor(options: MemoryStoreOptions) {
    this.l0Dir = options.l0Dir;
    this.bootstrapL0FromDir = options.bootstrapL0FromDir;
    this._l0 = loadL0StaticCore(options.l0Dir, {
      bootstrapFromDir: options.bootstrapL0FromDir,
    });
    this.db = openMemoryDb(options.dbPath);
    migrateChatChunks(this.db);
    const vectorStore = new L1VectorStore(this.db, options.embeddingProvider ?? null);
    this.l1VectorStore = vectorStore;
    this.l1 = new L1RightBrain(this.db, options.writeBudget, vectorStore);
    this.l2 = new L2Compaction(this.db);
    this.l3 = new L3Ledger(this.db);
    const inferredLocalProvider =
      options.localEmbeddingProvider !== undefined
        ? options.localEmbeddingProvider
        : options.embeddingProvider instanceof OpenAiCompatEmbeddingProvider &&
            options.embeddingProvider.isLoopback
          ? options.embeddingProvider
          : null;
    const cloudProvider =
      options.embeddingProvider instanceof OpenAiCompatEmbeddingProvider &&
      options.embeddingProvider.isLoopback
        ? null
        : (options.embeddingProvider ?? null);
    this.vault = new L3PersonalVault(this.db, {
      cloudEmbeddingProvider: cloudProvider,
      localEmbeddingProvider: inferredLocalProvider,
    });
    this.routing = new RoutingRecordStore(this.db);
    const itemsDir =
      options.itemsDir ??
      (options.dbPath !== ":memory:" ? join(dirname(options.dbPath), "items") : undefined);
    this.items = new ProjectItemStore(this.db, { itemsDir });
    this.dream = new DreamConsolidator(
      this.db,
      this.l1,
      this.l2,
      this.l3,
      this.routing,
      this.items,
      this.vault,
    );
    this.obelisk = new ObeliskAdapter(this.l3, options.obelisk);
    this.graph = new L1ContextGraph(this.db);
    this.evals = new EvalFlywheel(this.db);
    this.digestQueue = new DigestQueue(this.db);
    this.recipes = new ProceduralRecipeStore(this.db);
    this.skills = new CrystallizedSkillStore(this.db);
    this.drafts = new StagedDraftStore(this.db);
    this.activity = new ActivityLedger(this.db);
    this.prefetch = new PredictivePrefetcher(this.l1, options.prefetch, this.graph, this.vault);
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

  /**
   * Cascading forget across Vault + L1 narratives/topics/slots + L1.5 graph + L1 embeddings
   * + L0 proposals + dream_runs snapshots (anti-resurrection) + forget_blocklist.
   * Defaults to `dry_run` so callers must explicitly confirm before deleting data.
   */
  forget(options: { selector: string; mode?: "dry_run" | "execute" }): ForgetResult {
    const selector = options.selector.trim();
    const mode = options.mode ?? "dry_run";
    if (!selector) {
      return {
        selector,
        mode,
        vaultItems: 0,
        vaultChunks: 0,
        l1Narratives: 0,
        l1Topics: 0,
        l1Slots: 0,
        l1GraphEdges: 0,
        l1GraphEntities: 0,
        l1Embeddings: 0,
        l0Proposals: 0,
        dreamSnapshotsScrubbed: 0,
        blockedEntriesAdded: 0,
        totalAffected: 0,
      };
    }

    const escapeLike = (raw: string): string => raw.replace(/[\\%_]/g, "\\$&");
    const likeTerm = `%${escapeLike(selector)}%`;

    const runForget = (): ForgetResult => {
      const vaultCounts = this.vault.forgetByQuery(selector, mode);

      const narrativeRows = this.db
        .prepare(
          `SELECT id FROM l1_narrative_stream
           WHERE id = ? OR content LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\'`,
        )
        .all(selector, likeTerm, likeTerm) as Array<{ id: string }>;
      const narrativeIds = narrativeRows.map((r) => r.id);

      const topicRows = this.db
        .prepare(
          `SELECT id FROM l1_topic_index
           WHERE id = ? OR slug = ? OR title LIKE ? ESCAPE '\\'
              OR summary LIKE ? ESCAPE '\\' OR ledger_refs_json LIKE ? ESCAPE '\\'`,
        )
        .all(selector, selector, likeTerm, likeTerm, likeTerm) as Array<{ id: string }>;
      const topicIds = topicRows.map((r) => r.id);

      const slotRows = this.db
        .prepare(
          `SELECT key FROM l1_state_slots
           WHERE key = ? OR value LIKE ? ESCAPE '\\' OR COALESCE(source, '') LIKE ? ESCAPE '\\'`,
        )
        .all(selector, likeTerm, likeTerm) as Array<{ key: string }>;
      const slotKeys = slotRows.map((r) => r.key);

      const edgeRows = this.db
        .prepare(
          `SELECT id FROM l1_edges
           WHERE id = ? OR fact_text LIKE ? ESCAPE '\\' OR COALESCE(source_ref, '') LIKE ? ESCAPE '\\'`,
        )
        .all(selector, likeTerm, likeTerm) as Array<{ id: string }>;
      const edgeIds = edgeRows.map((r) => r.id);

      const entityRows = this.db
        .prepare(
          `SELECT id FROM l1_entities
           WHERE id = ? OR name LIKE ? ESCAPE '\\' OR COALESCE(summary, '') LIKE ? ESCAPE '\\'
              OR aliases_json LIKE ? ESCAPE '\\'`,
        )
        .all(selector, likeTerm, likeTerm, likeTerm) as Array<{ id: string }>;
      const entityIds = entityRows.map((r) => r.id);

      const proposalRows = this.db
        .prepare(
          `SELECT id FROM l0_proposals
           WHERE id = ? OR rationale LIKE ? ESCAPE '\\' OR proposed_addition LIKE ? ESCAPE '\\'`,
        )
        .all(selector, likeTerm, likeTerm) as Array<{ id: string }>;
      const proposalIds = proposalRows.map((r) => r.id);

      const dreamRows = this.db
        .prepare(
          `SELECT id FROM dream_runs
           WHERE snapshot_json IS NOT NULL AND snapshot_json LIKE ? ESCAPE '\\'`,
        )
        .all(likeTerm) as Array<{ id: string }>;
      const dreamIds = dreamRows.map((r) => r.id);

      let l1Embeddings = 0;
      const countEmbeddings = (entityType: string, ids: string[]): number => {
        if (ids.length === 0) return 0;
        const ph = ids.map(() => "?").join(", ");
        const row = this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM l1_embeddings WHERE entity_type = ? AND entity_id IN (${ph})`,
          )
          .get(entityType, ...ids) as { cnt: number };
        return row.cnt;
      };
      l1Embeddings += countEmbeddings("narrative", narrativeIds);
      l1Embeddings += countEmbeddings("topic", topicIds);
      l1Embeddings += countEmbeddings("slot", slotKeys);

      if (mode === "execute") {
        if (narrativeIds.length > 0) {
          const ph = narrativeIds.map(() => "?").join(", ");
          this.db
            .prepare(`DELETE FROM l1_narrative_stream WHERE id IN (${ph})`)
            .run(...narrativeIds);
          this.l1VectorStore.deleteMany("narrative", narrativeIds);
        }
        if (topicIds.length > 0) {
          const ph = topicIds.map(() => "?").join(", ");
          this.db.prepare(`DELETE FROM l1_topic_index WHERE id IN (${ph})`).run(...topicIds);
          this.l1VectorStore.deleteMany("topic", topicIds);
        }
        if (slotKeys.length > 0) {
          const ph = slotKeys.map(() => "?").join(", ");
          this.db.prepare(`DELETE FROM l1_state_slots WHERE key IN (${ph})`).run(...slotKeys);
          this.l1VectorStore.deleteMany("slot", slotKeys);
        }
        if (edgeIds.length > 0) {
          const ph = edgeIds.map(() => "?").join(", ");
          this.db.prepare(`DELETE FROM l1_edges WHERE id IN (${ph})`).run(...edgeIds);
        }
        if (entityIds.length > 0) {
          const ph = entityIds.map(() => "?").join(", ");
          this.db
            .prepare(`DELETE FROM l1_edges WHERE src_id IN (${ph}) OR dst_id IN (${ph})`)
            .run(...entityIds, ...entityIds);
          this.db.prepare(`DELETE FROM l1_entities WHERE id IN (${ph})`).run(...entityIds);
        }
        if (proposalIds.length > 0) {
          const ph = proposalIds.map(() => "?").join(", ");
          this.db.prepare(`DELETE FROM l0_proposals WHERE id IN (${ph})`).run(...proposalIds);
        }
        if (dreamIds.length > 0) {
          const ph = dreamIds.map(() => "?").join(", ");
          this.db
            .prepare(`UPDATE dream_runs SET snapshot_json = NULL WHERE id IN (${ph})`)
            .run(...dreamIds);
        }

        this.l1VectorStore.clearQueryCache();

        const selectorHash = createHash("sha256")
          .update(selector, "utf8")
          .digest("hex")
          .slice(0, 12);
        this.activity.record({
          trigger: "forget",
          decision: "executed",
          rationale: `sha256:${selectorHash} vault=${vaultCounts.items} l1=${narrativeIds.length + topicIds.length + slotKeys.length} graph=${edgeIds.length + entityIds.length} proposals=${proposalIds.length} dreams=${dreamIds.length}`,
          autonomyLevel: "autonomous",
        });
      }

      const totalAffected =
        vaultCounts.items +
        narrativeIds.length +
        topicIds.length +
        slotKeys.length +
        edgeIds.length +
        entityIds.length +
        proposalIds.length +
        dreamIds.length;

      return {
        selector,
        mode,
        vaultItems: vaultCounts.items,
        vaultChunks: vaultCounts.chunks,
        l1Narratives: narrativeIds.length,
        l1Topics: topicIds.length,
        l1Slots: slotKeys.length,
        l1GraphEdges: edgeIds.length,
        l1GraphEntities: entityIds.length,
        l1Embeddings: l1Embeddings + vaultCounts.embeddings,
        l0Proposals: proposalIds.length,
        dreamSnapshotsScrubbed: dreamIds.length,
        blockedEntriesAdded: vaultCounts.blockedAdded,
        totalAffected,
      };
    };

    const tx = this.db.transaction(runForget);
    return tx();
  }

  close(): void {
    this.db.close();
  }
}
