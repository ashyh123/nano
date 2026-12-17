import type Database from "better-sqlite3";
import { openMemoryDb } from "./db.js";
import { type L0CoreResult, loadL0StaticCore } from "./l0-static-core.js";
import { L1RightBrain, type SemanticVectorAdapter } from "./l1-right-brain.js";
import { L2Compaction } from "./l2-compaction.js";
import { L3Ledger } from "./l3-ledger.js";

export * from "./db.js";
export * from "./l0-static-core.js";
export * from "./l1-right-brain.js";
export * from "./l2-compaction.js";
export * from "./l3-ledger.js";

export interface MemoryStoreOptions {
  dbPath: string;
  l0Dir: string;
  bootstrapL0FromDir?: string;
  vectorAdapter?: SemanticVectorAdapter;
}

/**
 * Facade combining all four memory layers (L0 static core, L1 right brain,
 * L2 rolling compaction, L3 lossless ledger) over a single SQLite database.
 */
export class MemoryStore {
  readonly db: Database.Database;
  readonly l0: L0CoreResult;
  readonly l1: L1RightBrain;
  readonly l2: L2Compaction;
  readonly l3: L3Ledger;

  constructor(options: MemoryStoreOptions) {
    this.l0 = loadL0StaticCore(options.l0Dir, {
      bootstrapFromDir: options.bootstrapL0FromDir,
    });
    this.db = openMemoryDb(options.dbPath);
    this.l1 = new L1RightBrain(this.db, options.vectorAdapter);
    this.l2 = new L2Compaction(this.db);
    this.l3 = new L3Ledger(this.db);
  }

  close(): void {
    this.db.close();
  }
}
