import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  type ExecutionModePreset,
  ExecutionModePresetSchema,
  type ProjectItem,
  type ProjectItemArtifact,
  ProjectItemSchema,
  ProjectItemSlugRegex,
  type ProjectItemStatus,
} from "@pa/protocol";
import type { Database } from "./db.js";
import { MemoryWriteBoundError } from "./l1-right-brain.js";
import { truncateUtf8 } from "./system-prompt-budget.js";
import { assertSafeText } from "./utils.js";

export const MAX_ITEM_CONTEXT_BYTES = 2_048;
export const MAX_ITEM_ARTIFACTS = 64;
const EXECUTION_MODE_KEY = "execution_mode";

export interface UpsertProjectItemInput {
  slug: string;
  title: string;
  goal: string;
  status?: ProjectItemStatus;
  workspacePath?: string;
  contextMd?: string;
}

export interface ProjectItemStoreOptions {
  itemsDir?: string;
}

interface ItemRow {
  slug: string;
  title: string;
  goal: string;
  status: string;
  workspace_path: string | null;
  context_md: string;
  materials_json: string;
  deliveries_json: string;
  created_at: string;
  updated_at: string;
}

function parseArtifacts(raw: string): ProjectItemArtifact[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ProjectItemArtifact[]) : [];
  } catch {
    return [];
  }
}

function throwItemMarkerError(message: string): Error {
  return new MemoryWriteBoundError("FORBIDDEN_PROMPT_MARKER", message);
}

function truncateTailUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || input.length === 0) {
    return "";
  }
  const buf = Buffer.from(input, "utf8");
  if (buf.byteLength <= maxBytes) {
    return input;
  }
  let start = buf.byteLength - maxBytes;
  // Advance past UTF-8 continuation bytes (0b10xxxxxx) to keep valid char boundary.
  while (start < buf.byteLength && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  const tail = buf.subarray(start).toString("utf8");
  const nlIdx = tail.indexOf("\n");
  return nlIdx >= 0 && nlIdx < tail.length - 1 ? tail.slice(nlIdx + 1) : tail;
}

function rowToItem(row: ItemRow): ProjectItem {
  return ProjectItemSchema.parse({
    slug: row.slug,
    title: row.title,
    goal: row.goal,
    status: row.status,
    workspacePath: row.workspace_path ?? undefined,
    contextMd: row.context_md,
    materials: parseArtifacts(row.materials_json),
    deliveries: parseArtifacts(row.deliveries_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

/**
 * Persistent project "Item" spaces inspired by MiniMax Bunny:
 * - Outlives individual ephemeral Worker tasks
 * - Maintains a living `context.md` brief (<= 2048B) mirrored to disk when `itemsDir` is set
 * - Separates raw `materials` (imported references) from `deliveries` (verified task outputs)
 * - Persists runtime settings such as `execution_mode` (`fast` | `balanced` | `ultimate`)
 */
export class ProjectItemStore {
  private readonly itemsDir?: string;

  constructor(
    private readonly db: Database.Database,
    options?: ProjectItemStoreOptions,
  ) {
    this.itemsDir = options?.itemsDir;
  }

  private mirrorContextToDisk(slug: string, contextMd: string): void {
    if (!this.itemsDir) {
      return;
    }
    try {
      const root = resolve(this.itemsDir);
      const dir = resolve(join(root, slug));
      if (!dir.startsWith(`${root}${sep}`)) {
        return;
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "context.md"), contextMd, "utf8");
    } catch {
      // Non-fatal: SQLite remains the authoritative store.
    }
  }

  upsertItem(input: UpsertProjectItemInput): ProjectItem {
    const slug = input.slug.trim().toLowerCase();
    if (!ProjectItemSlugRegex.test(slug)) {
      throw new Error(
        `Invalid item slug "${input.slug}"; must match ${ProjectItemSlugRegex.source}`,
      );
    }
    const title = input.title.trim();
    const goal = input.goal.trim();
    assertSafeText("project item title", title, throwItemMarkerError);
    assertSafeText("project item goal", goal, throwItemMarkerError);
    const contextRaw = input.contextMd ?? "";
    assertSafeText("project item contextMd", contextRaw, throwItemMarkerError);
    const contextMd = truncateUtf8(contextRaw, MAX_ITEM_CONTEXT_BYTES);
    const status: ProjectItemStatus = input.status ?? "in_progress";
    const now = new Date().toISOString();

    const existing = this.getItem(slug);
    if (existing) {
      const nextContext = input.contextMd !== undefined ? contextMd : existing.contextMd;
      this.db
        .prepare(
          `UPDATE pa_items
           SET title = ?, goal = ?, status = ?, workspace_path = ?, context_md = ?, updated_at = ?
           WHERE slug = ?`,
        )
        .run(
          title,
          goal,
          status,
          input.workspacePath ?? existing.workspacePath ?? null,
          nextContext,
          now,
          slug,
        );
      this.mirrorContextToDisk(slug, nextContext);
      return this.getItem(slug) as ProjectItem;
    }

    this.db
      .prepare(
        `INSERT INTO pa_items
           (slug, title, goal, status, workspace_path, context_md, materials_json, deliveries_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', ?, ?)`,
      )
      .run(slug, title, goal, status, input.workspacePath ?? null, contextMd, now, now);
    this.mirrorContextToDisk(slug, contextMd);
    return this.getItem(slug) as ProjectItem;
  }

  getItem(slug: string): ProjectItem | null {
    const normalized = slug.trim().toLowerCase();
    const row = this.db
      .prepare(
        `SELECT slug, title, goal, status, workspace_path, context_md,
                materials_json, deliveries_json, created_at, updated_at
         FROM pa_items WHERE slug = ?`,
      )
      .get(normalized) as ItemRow | undefined;
    return row ? rowToItem(row) : null;
  }

  listItems(options?: { status?: ProjectItemStatus; limit?: number }): ProjectItem[] {
    const limit = Math.min(100, Math.max(1, options?.limit ?? 50));
    const rows = options?.status
      ? (this.db
          .prepare(
            `SELECT slug, title, goal, status, workspace_path, context_md,
                    materials_json, deliveries_json, created_at, updated_at
             FROM pa_items WHERE status = ? ORDER BY updated_at DESC, slug ASC LIMIT ?`,
          )
          .all(options.status, limit) as ItemRow[])
      : (this.db
          .prepare(
            `SELECT slug, title, goal, status, workspace_path, context_md,
                    materials_json, deliveries_json, created_at, updated_at
             FROM pa_items ORDER BY updated_at DESC, slug ASC LIMIT ?`,
          )
          .all(limit) as ItemRow[]);
    return rows.map(rowToItem);
  }

  setStatus(slug: string, status: ProjectItemStatus): ProjectItem | null {
    const normalized = slug.trim().toLowerCase();
    const now = new Date().toISOString();
    const res = this.db
      .prepare("UPDATE pa_items SET status = ?, updated_at = ? WHERE slug = ?")
      .run(status, now, normalized);
    return res.changes > 0 ? this.getItem(normalized) : null;
  }

  deleteItem(slug: string): boolean {
    const normalized = slug.trim().toLowerCase();
    const res = this.db.prepare("DELETE FROM pa_items WHERE slug = ?").run(normalized);
    return res.changes > 0;
  }

  updateContext(slug: string, content: string, options?: { append?: boolean }): ProjectItem | null {
    const item = this.getItem(slug);
    if (!item) {
      return null;
    }
    assertSafeText("project item contextMd", content, throwItemMarkerError);
    const trimmed = content.trim();
    const combined = options?.append
      ? item.contextMd.trim()
        ? `${item.contextMd.trim()}\n${trimmed}`
        : trimmed
      : trimmed;
    const bounded = options?.append
      ? truncateTailUtf8(combined, MAX_ITEM_CONTEXT_BYTES)
      : truncateUtf8(combined, MAX_ITEM_CONTEXT_BYTES);
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE pa_items SET context_md = ?, updated_at = ? WHERE slug = ?")
      .run(bounded, now, item.slug);
    this.mirrorContextToDisk(item.slug, bounded);
    return this.getItem(item.slug);
  }

  private pushArtifact(
    slug: string,
    column: "materials_json" | "deliveries_json",
    artifact: ProjectItemArtifact,
  ): ProjectItem | null {
    const item = this.getItem(slug);
    if (!item) {
      return null;
    }
    assertSafeText("project item artifact.description", artifact.description, throwItemMarkerError);
    const existing = column === "materials_json" ? item.materials : item.deliveries;
    const filtered = existing.filter((a) => a.location !== artifact.location);
    const next = [...filtered, artifact].slice(-MAX_ITEM_ARTIFACTS);
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE pa_items SET ${column} = ?, updated_at = ? WHERE slug = ?`)
      .run(JSON.stringify(next), now, item.slug);
    return this.getItem(item.slug);
  }

  addMaterial(slug: string, input: { location: string; description: string }): ProjectItem | null {
    return this.pushArtifact(slug, "materials_json", {
      kind: "imported",
      location: input.location.trim(),
      description: input.description.trim().slice(0, 300),
      addedAt: new Date().toISOString(),
    });
  }

  recordDelivery(
    slug: string,
    input: { location: string; description: string; taskId?: string },
  ): ProjectItem | null {
    return this.pushArtifact(slug, "deliveries_json", {
      kind: "delivery",
      location: input.location.trim(),
      description: input.description.trim().slice(0, 300),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      addedAt: new Date().toISOString(),
    });
  }

  getRuntimeSetting(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM pa_runtime_settings WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setRuntimeSetting(key: string, value: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO pa_runtime_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, now);
  }

  getExecutionMode(): ExecutionModePreset {
    const raw = this.getRuntimeSetting(EXECUTION_MODE_KEY);
    const parsed = ExecutionModePresetSchema.safeParse(raw);
    return parsed.success ? parsed.data : "balanced";
  }

  setExecutionMode(mode: ExecutionModePreset): ExecutionModePreset {
    const validated = ExecutionModePresetSchema.parse(mode);
    this.setRuntimeSetting(EXECUTION_MODE_KEY, validated);
    return validated;
  }
}
