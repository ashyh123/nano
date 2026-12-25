import {
  type CrystallizedSkill,
  CrystallizedSkillSchema,
  type CrystallizedSkillStatus,
  CrystallizedSkillStatusSchema,
} from "@pa/protocol";
import type Database from "better-sqlite3";
import {
  containsForbiddenPromptMarker,
  SystemPromptIntegrityError,
} from "./system-prompt-budget.js";

export const CRYSTALLIZED_SKILL_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface ProposeCrystallizedSkillInput {
  slug: string;
  description: string;
  inputSchemaJson?: string;
  jsCode: string;
  sourceSessionIds?: string[];
  verifiedReplayCount?: number;
  now?: string;
}

export interface ListCrystallizedSkillsOptions {
  status?: CrystallizedSkillStatus;
  limit?: number;
}

interface CrystallizedSkillRow {
  slug: string;
  description: string;
  input_schema_json: string;
  js_code: string;
  source_session_ids_json: string;
  verified_replay_count: number;
  status: string;
  usage_count: number;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function mapSkillRow(row: CrystallizedSkillRow): CrystallizedSkill {
  return CrystallizedSkillSchema.parse({
    slug: row.slug,
    description: row.description,
    inputSchemaJson: row.input_schema_json,
    jsCode: row.js_code,
    sourceSessionIds: parseStringArray(row.source_session_ids_json),
    verifiedReplayCount: row.verified_replay_count,
    status: row.status,
    usageCount: row.usage_count,
    lastUsedAt: row.last_used_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function assertValidSlug(slug: string): void {
  if (!CRYSTALLIZED_SKILL_SLUG_REGEX.test(slug)) {
    throw new Error(
      `Invalid crystallized skill slug "${slug}"; must match ${CRYSTALLIZED_SKILL_SLUG_REGEX.source}`,
    );
  }
}

const SELECT_SKILL_COLUMNS = `slug, description, input_schema_json, js_code, source_session_ids_json, verified_replay_count, status, usage_count, last_used_at, created_at, updated_at`;

/**
 * Store for crystallized QuickJS skills awaiting or holding approval in `crystallized_skills`.
 */
export class CrystallizedSkillStore {
  constructor(private readonly db: Database.Database) {}

  proposeSkill(input: ProposeCrystallizedSkillInput): CrystallizedSkill {
    assertValidSlug(input.slug);
    if (containsForbiddenPromptMarker(input.slug)) {
      throw new SystemPromptIntegrityError(
        `Forbidden prompt marker detected in crystallized skill slug "${input.slug}"`,
      );
    }
    if (containsForbiddenPromptMarker(input.description)) {
      throw new SystemPromptIntegrityError(
        `Forbidden prompt marker detected in crystallized skill "${input.slug}" description`,
      );
    }

    const description = input.description.trim();
    const jsCode = input.jsCode.trim();
    if (!description) {
      throw new Error(`Crystallized skill "${input.slug}" description must be non-empty`);
    }
    if (!jsCode) {
      throw new Error(`Crystallized skill "${input.slug}" jsCode must be non-empty`);
    }

    const now = input.now ?? new Date().toISOString();
    const existing = this.getSkill(input.slug);
    const skill = CrystallizedSkillSchema.parse({
      slug: input.slug,
      description,
      inputSchemaJson: input.inputSchemaJson ?? "{}",
      jsCode,
      sourceSessionIds: input.sourceSessionIds ?? existing?.sourceSessionIds ?? [],
      verifiedReplayCount: input.verifiedReplayCount ?? existing?.verifiedReplayCount ?? 0,
      status: "pending",
      usageCount: existing?.usageCount ?? 0,
      lastUsedAt: existing?.lastUsedAt,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    this.db
      .prepare(
        `INSERT INTO crystallized_skills (
           slug, description, input_schema_json, js_code, source_session_ids_json,
           verified_replay_count, status, usage_count, last_used_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           description = excluded.description,
           input_schema_json = excluded.input_schema_json,
           js_code = excluded.js_code,
           source_session_ids_json = excluded.source_session_ids_json,
           verified_replay_count = excluded.verified_replay_count,
           status = 'pending',
           updated_at = excluded.updated_at`,
      )
      .run(
        skill.slug,
        skill.description,
        skill.inputSchemaJson,
        skill.jsCode,
        JSON.stringify(skill.sourceSessionIds),
        skill.verifiedReplayCount,
        skill.status,
        skill.usageCount,
        skill.lastUsedAt ?? null,
        skill.createdAt,
        skill.updatedAt,
      );

    return skill;
  }

  getSkill(slug: string): CrystallizedSkill | null {
    const row = this.db
      .prepare(`SELECT ${SELECT_SKILL_COLUMNS} FROM crystallized_skills WHERE slug = ?`)
      .get(slug) as CrystallizedSkillRow | undefined;
    return row ? mapSkillRow(row) : null;
  }

  listSkills(options?: ListCrystallizedSkillsOptions): CrystallizedSkill[] {
    const limit = Math.max(1, options?.limit ?? 50);
    if (options?.status) {
      const status = CrystallizedSkillStatusSchema.parse(options.status);
      const rows = this.db
        .prepare(
          `SELECT ${SELECT_SKILL_COLUMNS}
           FROM crystallized_skills
           WHERE status = ?
           ORDER BY updated_at DESC, slug ASC
           LIMIT ?`,
        )
        .all(status, limit) as CrystallizedSkillRow[];
      return rows.map(mapSkillRow);
    }

    const rows = this.db
      .prepare(
        `SELECT ${SELECT_SKILL_COLUMNS}
         FROM crystallized_skills
         ORDER BY updated_at DESC, slug ASC
         LIMIT ?`,
      )
      .all(limit) as CrystallizedSkillRow[];
    return rows.map(mapSkillRow);
  }

  approveSkill(slug: string, now: string = new Date().toISOString()): CrystallizedSkill | null {
    return this.updateStatus(slug, "active", now);
  }

  disableSkill(slug: string, now: string = new Date().toISOString()): CrystallizedSkill | null {
    return this.updateStatus(slug, "disabled", now);
  }

  recordUsage(slug: string, now: string = new Date().toISOString()): CrystallizedSkill | null {
    const row = this.db
      .prepare(
        `UPDATE crystallized_skills
         SET usage_count = usage_count + 1, last_used_at = ?, updated_at = ?
         WHERE slug = ?
         RETURNING ${SELECT_SKILL_COLUMNS}`,
      )
      .get(now, now, slug) as CrystallizedSkillRow | undefined;
    return row ? mapSkillRow(row) : null;
  }

  private updateStatus(
    slug: string,
    status: CrystallizedSkillStatus,
    now: string,
  ): CrystallizedSkill | null {
    const parsedStatus = CrystallizedSkillStatusSchema.parse(status);
    const row = this.db
      .prepare(
        `UPDATE crystallized_skills
         SET status = ?, updated_at = ?
         WHERE slug = ?
         RETURNING ${SELECT_SKILL_COLUMNS}`,
      )
      .get(parsedStatus, now, slug) as CrystallizedSkillRow | undefined;
    return row ? mapSkillRow(row) : null;
  }
}
