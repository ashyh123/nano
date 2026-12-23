import type { MemoryWriteBudgetConfig } from "@pa/protocol";
import type Database from "better-sqlite3";
import { openMemoryDb } from "./db.js";
import { DreamConsolidator } from "./dreaming.js";
import { type L0CoreResult, loadL0StaticCore } from "./l0-static-core.js";
import { L1RightBrain } from "./l1-right-brain.js";
import { type EmbeddingProvider, L1VectorStore } from "./l1-vector.js";
import { L2Compaction } from "./l2-compaction.js";
import { L3Ledger } from "./l3-ledger.js";
import { ObeliskAdapter, type ObeliskAdapterOptions } from "./obelisk-adapter.js";
import { RoutingRecordStore } from "./routing-records.js";
import { type RenderDreamedZoneBResult, renderDreamedZoneB } from "./system-prompt-budget.js";

export * from "./db.js";
export * from "./dreaming.js";
export * from "./l0-static-core.js";
export * from "./l1-right-brain.js";
export * from "./l1-vector.js";
export * from "./l2-compaction.js";
export * from "./l3-ledger.js";
export * from "./obelisk-adapter.js";
export * from "./routing-records.js";
export * from "./system-prompt-budget.js";
export type { Database };

export interface MemoryStoreOptions {
  dbPath: string;
  l0Dir: string;
  bootstrapL0FromDir?: string;
  obelisk?: ObeliskAdapterOptions;
  writeBudget?: Partial<MemoryWriteBudgetConfig>;
  embeddingProvider?: EmbeddingProvider | null;
}

/**
 * Facade combining all four memory layers (L0 static core, L1 right brain,
 * L2 rolling compaction, L3 lossless ledger), DreamConsolidator, RoutingRecordStore,
 * and ObeliskAdapter over a single SQLite database.
 */
export class MemoryStore {
  readonly db: Database.Database;
  readonly l0: L0CoreResult;
  readonly l1: L1RightBrain;
  readonly l2: L2Compaction;
  readonly l3: L3Ledger;
  readonly routing: RoutingRecordStore;
  readonly dream: DreamConsolidator;
  readonly obelisk: ObeliskAdapter;

  constructor(options: MemoryStoreOptions) {
    this.l0 = loadL0StaticCore(options.l0Dir, {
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
  }

  renderZoneB(now: Date = new Date()): RenderDreamedZoneBResult {
    return renderDreamedZoneB({
      slots: this.l1.slots.listSlots(),
      topics: this.l1.topics.listActive(100),
      latestRecap: this.l2.getLatestRecap(),
      narratives: this.l1.narratives.listRecent(50),
      now,
    });
  }

  close(): void {
    this.db.close();
  }
}
