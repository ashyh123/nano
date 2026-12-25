import { randomUUID } from "node:crypto";
import {
  type AutonomyLevel,
  AutonomyLevelSchema,
  type StagedDraft,
  StagedDraftSchema,
  type StagedDraftStatus,
  StagedDraftStatusSchema,
} from "@pa/protocol";
import type Database from "better-sqlite3";

export interface CreateStagedDraftInput {
  id?: string;
  source: string;
  triggerSummary: string;
  title: string;
  preview: string;
  actionKind: string;
  actionPayloadJson?: string;
  autonomyLevel?: AutonomyLevel;
  now?: string;
}

export interface ListStagedDraftsOptions {
  status?: StagedDraftStatus;
  limit?: number;
}

interface StagedDraftRow {
  id: string;
  source: string;
  trigger_summary: string;
  title: string;
  preview: string;
  action_kind: string;
  action_payload_json: string;
  autonomy_level: string;
  status: string;
  created_at: string;
  resolved_at: string | null;
}

function mapDraftRow(row: StagedDraftRow): StagedDraft {
  return StagedDraftSchema.parse({
    id: row.id,
    source: row.source,
    triggerSummary: row.trigger_summary,
    title: row.title,
    preview: row.preview,
    actionKind: row.action_kind,
    actionPayloadJson: row.action_payload_json,
    autonomyLevel: row.autonomy_level,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? undefined,
  });
}

const SELECT_DRAFT_COLUMNS = `id, source, trigger_summary, title, preview, action_kind, action_payload_json, autonomy_level, status, created_at, resolved_at`;

/**
 * Staged draft store backed by `pa_staged_drafts`.
 */
export class StagedDraftStore {
  constructor(private readonly db: Database.Database) {}

  createDraft(input: CreateStagedDraftInput): StagedDraft {
    const now = input.now ?? new Date().toISOString();
    const draft = StagedDraftSchema.parse({
      id: input.id ?? `draft_${randomUUID()}`,
      source: input.source,
      triggerSummary: input.triggerSummary,
      title: input.title,
      preview: input.preview,
      actionKind: input.actionKind,
      actionPayloadJson: input.actionPayloadJson ?? "{}",
      autonomyLevel: AutonomyLevelSchema.parse(input.autonomyLevel ?? "assist"),
      status: "pending",
      createdAt: now,
    });

    this.db
      .prepare(
        `INSERT INTO pa_staged_drafts (
           id, source, trigger_summary, title, preview, action_kind,
           action_payload_json, autonomy_level, status, created_at, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        draft.id,
        draft.source,
        draft.triggerSummary,
        draft.title,
        draft.preview,
        draft.actionKind,
        draft.actionPayloadJson,
        draft.autonomyLevel,
        draft.status,
        draft.createdAt,
      );

    return draft;
  }

  getDraft(id: string): StagedDraft | null {
    const row = this.db
      .prepare(`SELECT ${SELECT_DRAFT_COLUMNS} FROM pa_staged_drafts WHERE id = ?`)
      .get(id) as StagedDraftRow | undefined;
    return row ? mapDraftRow(row) : null;
  }

  listDrafts(options?: ListStagedDraftsOptions): StagedDraft[] {
    const limit = Math.max(1, options?.limit ?? 50);
    if (options?.status) {
      const status = StagedDraftStatusSchema.parse(options.status);
      const rows = this.db
        .prepare(
          `SELECT ${SELECT_DRAFT_COLUMNS}
           FROM pa_staged_drafts
           WHERE status = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(status, limit) as StagedDraftRow[];
      return rows.map(mapDraftRow);
    }

    const rows = this.db
      .prepare(
        `SELECT ${SELECT_DRAFT_COLUMNS}
         FROM pa_staged_drafts
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(limit) as StagedDraftRow[];
    return rows.map(mapDraftRow);
  }

  updateStatus(
    id: string,
    status: StagedDraftStatus,
    now: string = new Date().toISOString(),
  ): StagedDraft | null {
    const nextStatus = StagedDraftStatusSchema.parse(status);
    const existing = this.getDraft(id);
    if (!existing) {
      return null;
    }

    const resolvedAt = nextStatus === "pending" ? null : now;
    this.db
      .prepare("UPDATE pa_staged_drafts SET status = ?, resolved_at = ? WHERE id = ?")
      .run(nextStatus, resolvedAt, id);

    return StagedDraftSchema.parse({
      ...existing,
      status: nextStatus,
      resolvedAt: resolvedAt ?? undefined,
    });
  }
}
