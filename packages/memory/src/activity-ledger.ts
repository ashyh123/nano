import { randomUUID } from "node:crypto";
import {
  type ActivityLedgerEntry,
  ActivityLedgerEntrySchema,
  type AutonomyLevel,
  AutonomyLevelSchema,
} from "@pa/protocol";
import type Database from "better-sqlite3";

export interface RecordActivityInput {
  id?: string;
  trigger: string;
  decision: string;
  rationale: string;
  autonomyLevel: AutonomyLevel;
  artifactsJson?: string;
  undoTaskId?: string;
  now?: string;
}

export interface AutonomySetting {
  capability: string;
  level: AutonomyLevel;
  updatedAt: string;
}

interface ActivityLedgerRow {
  id: string;
  trigger: string;
  decision: string;
  rationale: string;
  autonomy_level: string;
  artifacts_json: string | null;
  undo_task_id: string | null;
  created_at: string;
}

interface AutonomySettingRow {
  capability: string;
  level: string;
  updated_at: string;
}

function mapActivityRow(row: ActivityLedgerRow): ActivityLedgerEntry {
  return ActivityLedgerEntrySchema.parse({
    id: row.id,
    trigger: row.trigger,
    decision: row.decision,
    rationale: row.rationale,
    autonomyLevel: row.autonomy_level,
    artifactsJson: row.artifacts_json ?? undefined,
    undoTaskId: row.undo_task_id ?? undefined,
    createdAt: row.created_at,
  });
}

/**
 * Proactive activity ledger and per-capability autonomy settings backed by
 * `pa_activity_ledger` and `pa_autonomy_settings`.
 */
export class ActivityLedger {
  constructor(private readonly db: Database.Database) {}

  record(entry: RecordActivityInput): ActivityLedgerEntry {
    const now = entry.now ?? new Date().toISOString();
    const record = ActivityLedgerEntrySchema.parse({
      id: entry.id ?? `act_${randomUUID()}`,
      trigger: entry.trigger,
      decision: entry.decision,
      rationale: entry.rationale,
      autonomyLevel: AutonomyLevelSchema.parse(entry.autonomyLevel),
      artifactsJson: entry.artifactsJson,
      undoTaskId: entry.undoTaskId,
      createdAt: now,
    });

    this.db
      .prepare(
        `INSERT INTO pa_activity_ledger (
           id, trigger, decision, rationale, autonomy_level,
           artifacts_json, undo_task_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.trigger,
        record.decision,
        record.rationale,
        record.autonomyLevel,
        record.artifactsJson ?? null,
        record.undoTaskId ?? null,
        record.createdAt,
      );

    return record;
  }

  listRecent(limit = 30): ActivityLedgerEntry[] {
    const rows = this.db
      .prepare(
        `SELECT id, trigger, decision, rationale, autonomy_level,
                artifacts_json, undo_task_id, created_at
         FROM pa_activity_ledger
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(Math.max(1, limit)) as ActivityLedgerRow[];
    return rows.map(mapActivityRow);
  }

  getAutonomyLevel(capability: string, defaultLevel: AutonomyLevel = "assist"): AutonomyLevel {
    const row = this.db
      .prepare("SELECT level FROM pa_autonomy_settings WHERE capability = ?")
      .get(capability) as { level: string } | undefined;
    if (!row) {
      return AutonomyLevelSchema.parse(defaultLevel);
    }
    return AutonomyLevelSchema.parse(row.level);
  }

  setAutonomyLevel(
    capability: string,
    level: AutonomyLevel,
    now: string = new Date().toISOString(),
  ): AutonomyLevel {
    const parsedLevel = AutonomyLevelSchema.parse(level);
    this.db
      .prepare(
        `INSERT INTO pa_autonomy_settings (capability, level, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(capability) DO UPDATE SET
           level = excluded.level,
           updated_at = excluded.updated_at`,
      )
      .run(capability, parsedLevel, now);
    return parsedLevel;
  }

  listAutonomySettings(): AutonomySetting[] {
    const rows = this.db
      .prepare(
        `SELECT capability, level, updated_at
         FROM pa_autonomy_settings
         ORDER BY capability ASC`,
      )
      .all() as AutonomySettingRow[];
    return rows.map((row) => ({
      capability: row.capability,
      level: AutonomyLevelSchema.parse(row.level),
      updatedAt: row.updated_at,
    }));
  }
}
