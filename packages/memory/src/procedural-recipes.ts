import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  type ProceduralRecipe,
  ProceduralRecipeSchema,
  type ProceduralRecipeStatus,
  ProceduralRecipeStatusSchema,
} from "@pa/protocol";
import type Database from "better-sqlite3";
import { buildFtsQueryCandidates } from "./db.js";
import {
  containsForbiddenPromptMarker,
  SystemPromptIntegrityError,
} from "./system-prompt-budget.js";

export const RECIPE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const RECIPE_AUTO_PROMOTE_MIN_SUCCESSES = 2;

export interface UpsertProceduralRecipeInput {
  id?: string;
  slug: string;
  version?: number;
  triggerSignature: string;
  workerKinds?: string[];
  preconditions?: string[];
  steps?: string[];
  pitfalls?: string[];
  successCount?: number;
  failureCount?: number;
  status?: ProceduralRecipeStatus;
  sourceRefs?: string[];
  now?: string;
}

export interface MatchRecipesOptions {
  workerKind?: string;
  status?: ProceduralRecipeStatus | "all";
  limit?: number;
}

export interface ListRecipesOptions {
  status?: ProceduralRecipeStatus;
  limit?: number;
}

export interface MaterializeSkillResult {
  slug: string;
  filePath: string;
}

interface RecipeRow {
  id: string;
  slug: string;
  version: number;
  trigger_signature: string;
  worker_kinds_json: string;
  preconditions_json: string;
  steps_json: string;
  pitfalls_json: string;
  success_count: number;
  failure_count: number;
  status: string;
  source_refs_json: string;
  created_at: string;
  updated_at: string;
}

function parseStringArray(raw: string): string[] {
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function mapRecipeRow(row: RecipeRow): ProceduralRecipe {
  return ProceduralRecipeSchema.parse({
    id: row.id,
    slug: row.slug,
    version: row.version,
    triggerSignature: row.trigger_signature,
    workerKinds: parseStringArray(row.worker_kinds_json),
    preconditions: parseStringArray(row.preconditions_json),
    steps: parseStringArray(row.steps_json),
    pitfalls: parseStringArray(row.pitfalls_json),
    successCount: row.success_count,
    failureCount: row.failure_count,
    status: row.status,
    sourceRefs: parseStringArray(row.source_refs_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function assertValidSlug(slug: string): void {
  if (!RECIPE_SLUG_REGEX.test(slug)) {
    throw new Error(
      `Invalid procedural recipe slug "${slug}"; must match ${RECIPE_SLUG_REGEX.source}`,
    );
  }
}

function assertSafeText(label: string, value: string): void {
  if (containsForbiddenPromptMarker(value)) {
    throw new SystemPromptIntegrityError(`Forbidden prompt marker detected in ${label}`);
  }
}

function assertSafeRecipeFields(recipe: {
  slug: string;
  triggerSignature: string;
  workerKinds: string[];
  preconditions: string[];
  steps: string[];
  pitfalls: string[];
  sourceRefs: string[];
}): void {
  assertSafeText("recipe.slug", recipe.slug);
  assertSafeText("recipe.triggerSignature", recipe.triggerSignature);
  for (const kind of recipe.workerKinds) {
    assertSafeText(`recipe(${recipe.slug}).workerKind`, kind);
  }
  for (const item of recipe.preconditions) {
    assertSafeText(`recipe(${recipe.slug}).precondition`, item);
  }
  for (const step of recipe.steps) {
    assertSafeText(`recipe(${recipe.slug}).step`, step);
  }
  for (const pitfall of recipe.pitfalls) {
    assertSafeText(`recipe(${recipe.slug}).pitfall`, pitfall);
  }
  for (const ref of recipe.sourceRefs) {
    assertSafeText(`recipe(${recipe.slug}).sourceRef`, ref);
  }
}

function matchesWorkerKind(recipe: ProceduralRecipe, workerKind?: string): boolean {
  if (!workerKind) {
    return true;
  }
  if (recipe.workerKinds.length === 0) {
    return true;
  }
  return recipe.workerKinds.includes(workerKind);
}

function renderSkillMarkdown(recipe: ProceduralRecipe): string {
  const singleLineDesc = recipe.triggerSignature.replace(/\s+/g, " ").trim();
  const lines: string[] = [
    "---",
    `name: ${recipe.slug}`,
    `description: ${JSON.stringify(singleLineDesc)}`,
    "---",
    "",
    `# ${recipe.slug}`,
    "",
    `Trigger: ${singleLineDesc}`,
    "",
  ];

  if (recipe.workerKinds.length > 0) {
    lines.push(`Worker kinds: ${recipe.workerKinds.join(", ")}`, "");
  }

  lines.push("## Preconditions", "");
  if (recipe.preconditions.length === 0) {
    lines.push("- None specified.");
  } else {
    for (const item of recipe.preconditions) {
      lines.push(`- ${item}`);
    }
  }
  lines.push("");

  lines.push("## Steps", "");
  if (recipe.steps.length === 0) {
    lines.push("1. Follow the trigger instructions carefully.");
  } else {
    for (let i = 0; i < recipe.steps.length; i++) {
      lines.push(`${i + 1}. ${recipe.steps[i]}`);
    }
  }
  lines.push("");

  lines.push("## Pitfalls", "");
  if (recipe.pitfalls.length === 0) {
    lines.push("- None recorded yet.");
  } else {
    for (const item of recipe.pitfalls) {
      lines.push(`- ${item}`);
    }
  }
  lines.push("");

  if (recipe.sourceRefs.length > 0) {
    lines.push("## Sources", "");
    for (const ref of recipe.sourceRefs) {
      lines.push(`- ${ref}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

const SELECT_RECIPE_COLUMNS = `id, slug, version, trigger_signature, worker_kinds_json, preconditions_json, steps_json, pitfalls_json, success_count, failure_count, status, source_refs_json, created_at, updated_at`;

/**
 * Procedural recipe store backed by `l2_recipes` and `l2_recipes_fts`.
 */
export class ProceduralRecipeStore {
  constructor(private readonly db: Database.Database) {}

  upsertRecipe(input: UpsertProceduralRecipeInput): ProceduralRecipe {
    assertValidSlug(input.slug);
    const now = input.now ?? new Date().toISOString();

    const existingRow = this.db
      .prepare(`SELECT ${SELECT_RECIPE_COLUMNS} FROM l2_recipes WHERE slug = ?`)
      .get(input.slug) as RecipeRow | undefined;
    const existing = existingRow ? mapRecipeRow(existingRow) : null;

    const recipe = ProceduralRecipeSchema.parse({
      id: existing?.id ?? input.id ?? `rec_${randomUUID()}`,
      slug: input.slug,
      version: input.version ?? (existing ? existing.version + 1 : 1),
      triggerSignature: input.triggerSignature,
      workerKinds: input.workerKinds ?? existing?.workerKinds ?? [],
      preconditions: input.preconditions ?? existing?.preconditions ?? [],
      steps: input.steps ?? existing?.steps ?? [],
      pitfalls: input.pitfalls ?? existing?.pitfalls ?? [],
      successCount: input.successCount ?? existing?.successCount ?? 0,
      failureCount: input.failureCount ?? existing?.failureCount ?? 0,
      status: input.status
        ? ProceduralRecipeStatusSchema.parse(input.status)
        : (existing?.status ?? "candidate"),
      sourceRefs: input.sourceRefs ?? existing?.sourceRefs ?? [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    assertSafeRecipeFields(recipe);

    this.db
      .prepare(
        `INSERT INTO l2_recipes (
           id, slug, version, trigger_signature, worker_kinds_json, preconditions_json,
           steps_json, pitfalls_json, success_count, failure_count, status,
           source_refs_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           version = excluded.version,
           trigger_signature = excluded.trigger_signature,
           worker_kinds_json = excluded.worker_kinds_json,
           preconditions_json = excluded.preconditions_json,
           steps_json = excluded.steps_json,
           pitfalls_json = excluded.pitfalls_json,
           success_count = excluded.success_count,
           failure_count = excluded.failure_count,
           status = excluded.status,
           source_refs_json = excluded.source_refs_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        recipe.id,
        recipe.slug,
        recipe.version,
        recipe.triggerSignature,
        JSON.stringify(recipe.workerKinds),
        JSON.stringify(recipe.preconditions),
        JSON.stringify(recipe.steps),
        JSON.stringify(recipe.pitfalls),
        recipe.successCount,
        recipe.failureCount,
        recipe.status,
        JSON.stringify(recipe.sourceRefs),
        recipe.createdAt,
        recipe.updatedAt,
      );

    return recipe;
  }

  getRecipe(slugOrId: string): ProceduralRecipe | null {
    const row = this.db
      .prepare(`SELECT ${SELECT_RECIPE_COLUMNS} FROM l2_recipes WHERE slug = ? OR id = ? LIMIT 1`)
      .get(slugOrId, slugOrId) as RecipeRow | undefined;
    return row ? mapRecipeRow(row) : null;
  }

  listRecipes(options?: ListRecipesOptions): ProceduralRecipe[] {
    const limit = Math.max(1, options?.limit ?? 50);
    if (options?.status) {
      const status = ProceduralRecipeStatusSchema.parse(options.status);
      const rows = this.db
        .prepare(
          `SELECT ${SELECT_RECIPE_COLUMNS}
           FROM l2_recipes
           WHERE status = ?
           ORDER BY updated_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(status, limit) as RecipeRow[];
      return rows.map(mapRecipeRow);
    }

    const rows = this.db
      .prepare(
        `SELECT ${SELECT_RECIPE_COLUMNS}
         FROM l2_recipes
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(limit) as RecipeRow[];
    return rows.map(mapRecipeRow);
  }

  matchRecipes(query: string, options?: MatchRecipesOptions): ProceduralRecipe[] {
    const status = options?.status ?? "verified";
    const limit = Math.max(1, options?.limit ?? 5);
    const ftsCandidates = buildFtsQueryCandidates(query);
    const fetchLimit = Math.max(limit * 5, 25);

    const matched: ProceduralRecipe[] = [];
    const seenIds = new Set<string>();
    const appendRows = (rows: RecipeRow[]): void => {
      for (const row of rows) {
        if (seenIds.has(row.id)) {
          continue;
        }
        seenIds.add(row.id);
        const recipe = mapRecipeRow(row);
        if (!matchesWorkerKind(recipe, options?.workerKind)) {
          continue;
        }
        matched.push(recipe);
        if (matched.length >= limit) {
          break;
        }
      }
    };

    if (ftsCandidates.length > 0) {
      const ftsAllStmt = this.db.prepare(
        `SELECT r.id, r.slug, r.version, r.trigger_signature, r.worker_kinds_json,
                r.preconditions_json, r.steps_json, r.pitfalls_json,
                r.success_count, r.failure_count, r.status, r.source_refs_json,
                r.created_at, r.updated_at
         FROM l2_recipes_fts f
         JOIN l2_recipes r ON r.rowid = f.rowid
         WHERE l2_recipes_fts MATCH ?
         ORDER BY bm25(l2_recipes_fts) ASC, (r.success_count - r.failure_count) DESC, r.updated_at DESC
         LIMIT ?`,
      );
      const parsedStatus = status === "all" ? null : ProceduralRecipeStatusSchema.parse(status);
      const ftsStatusStmt = parsedStatus
        ? this.db.prepare(
            `SELECT r.id, r.slug, r.version, r.trigger_signature, r.worker_kinds_json,
                    r.preconditions_json, r.steps_json, r.pitfalls_json,
                    r.success_count, r.failure_count, r.status, r.source_refs_json,
                    r.created_at, r.updated_at
             FROM l2_recipes_fts f
             JOIN l2_recipes r ON r.rowid = f.rowid
             WHERE l2_recipes_fts MATCH ? AND r.status = ?
             ORDER BY bm25(l2_recipes_fts) ASC, (r.success_count - r.failure_count) DESC, r.updated_at DESC
             LIMIT ?`,
          )
        : null;

      for (const candidate of ftsCandidates) {
        const rows = ftsStatusStmt
          ? (ftsStatusStmt.all(candidate, parsedStatus, fetchLimit) as RecipeRow[])
          : (ftsAllStmt.all(candidate, fetchLimit) as RecipeRow[]);
        appendRows(rows);
        if (matched.length >= limit) {
          break;
        }
      }
      return matched;
    }

    const rows =
      status === "all"
        ? (this.db
            .prepare(
              `SELECT ${SELECT_RECIPE_COLUMNS}
               FROM l2_recipes
               ORDER BY (success_count - failure_count) DESC, updated_at DESC, rowid DESC
               LIMIT ?`,
            )
            .all(fetchLimit) as RecipeRow[])
        : (this.db
            .prepare(
              `SELECT ${SELECT_RECIPE_COLUMNS}
               FROM l2_recipes
               WHERE status = ?
               ORDER BY (success_count - failure_count) DESC, updated_at DESC, rowid DESC
               LIMIT ?`,
            )
            .all(ProceduralRecipeStatusSchema.parse(status), fetchLimit) as RecipeRow[]);
    appendRows(rows);
    return matched;
  }

  recordOutcome(
    slugOrId: string,
    passed: boolean,
    now: string = new Date().toISOString(),
  ): ProceduralRecipe | null {
    const existing = this.getRecipe(slugOrId);
    if (!existing) {
      return null;
    }

    const nextSuccess = existing.successCount + (passed ? 1 : 0);
    const nextFailure = existing.failureCount + (passed ? 0 : 1);
    const shouldPromote =
      existing.status === "candidate" &&
      nextSuccess >= RECIPE_AUTO_PROMOTE_MIN_SUCCESSES &&
      nextSuccess > nextFailure;
    const nextStatus: ProceduralRecipeStatus = shouldPromote ? "verified" : existing.status;

    this.db
      .prepare(
        `UPDATE l2_recipes
         SET success_count = ?, failure_count = ?, status = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextSuccess, nextFailure, nextStatus, now, existing.id);

    return ProceduralRecipeSchema.parse({
      ...existing,
      successCount: nextSuccess,
      failureCount: nextFailure,
      status: nextStatus,
      updatedAt: now,
    });
  }

  materializeSkillFile(slugOrId: string, skillsRoot: string): MaterializeSkillResult {
    const recipe = this.getRecipe(slugOrId);
    if (!recipe) {
      throw new Error(`Procedural recipe "${slugOrId}" not found`);
    }
    assertValidSlug(recipe.slug);
    assertSafeRecipeFields(recipe);

    const content = renderSkillMarkdown(recipe);
    if (containsForbiddenPromptMarker(content)) {
      throw new SystemPromptIntegrityError(
        `Forbidden prompt marker detected in materialized SKILL.md for "${recipe.slug}"`,
      );
    }

    const resolvedRoot = resolve(skillsRoot);
    const skillDir = join(resolvedRoot, recipe.slug);
    const filePath = join(skillDir, "SKILL.md");
    const resolvedFilePath = resolve(filePath);
    if (!resolvedFilePath.startsWith(`${resolvedRoot}${sep}`)) {
      throw new Error(`Materialized skill path escapes skillsRoot: "${recipe.slug}"`);
    }

    mkdirSync(skillDir, { recursive: true });
    writeFileSync(resolvedFilePath, content, "utf8");
    return { slug: recipe.slug, filePath: resolvedFilePath };
  }
}
