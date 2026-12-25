import { randomBytes } from "node:crypto";
import { type DreamEvalResult, DreamEvalResultSchema, type DreamPatch } from "@pa/protocol";
import type Database from "better-sqlite3";
import type { L1RightBrain } from "./l1-right-brain.js";

export interface DreamEvalOptions {
  sampleQueries?: string[];
  maxSamples?: number;
  maxAllowedRegressions?: number;
}

function normalizeSampleQueries(raw: readonly string[], maxSamples: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxSamples) {
      break;
    }
  }
  return out;
}

function collectSampleQueries(db: Database.Database, options?: DreamEvalOptions): string[] {
  const maxSamples = options?.maxSamples ?? 15;
  if (maxSamples <= 0) {
    return [];
  }

  if (options?.sampleQueries !== undefined) {
    return normalizeSampleQueries(options.sampleQueries, maxSamples);
  }

  const evalRows = db
    .prepare(
      `SELECT input
       FROM eval_cases
       WHERE category = 'l1_recall' AND status != 'retired'
       ORDER BY updated_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(maxSamples * 2) as Array<{ input: string }>;
  const evalQueries = normalizeSampleQueries(
    evalRows.map((row) => row.input),
    maxSamples,
  );
  if (evalQueries.length > 0) {
    return evalQueries;
  }

  const routingRows = db
    .prepare(
      `SELECT prompt_summary
       FROM routing_records
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(maxSamples * 2) as Array<{ prompt_summary: string }>;
  return normalizeSampleQueries(
    routingRows.map((row) => row.prompt_summary),
    maxSamples,
  );
}

function countRecallHits(l1: L1RightBrain, query: string): number {
  const result = l1.recall(query, { limit: 10 });
  return result.slots.length + result.topics.length + result.narratives.length;
}

function applyDreamPatch(l1: L1RightBrain, patch: DreamPatch): void {
  for (const key of patch.deleteSlots) {
    l1.slots.deleteSlot(key);
  }
  for (const slot of patch.upsertSlots) {
    const source = slot.reason ? `dream:${slot.reason}` : "dream";
    l1.slots.setSlot(slot.key, slot.value, source);
  }
  for (const slug of patch.archiveTopics) {
    l1.topics.archiveTopic(slug);
  }
  for (const topic of patch.upsertTopics) {
    l1.topics.upsertTopic({
      slug: topic.slug,
      title: topic.title,
      summary: topic.summary,
      synonyms: topic.synonyms,
      ledgerRefs: topic.ledgerRefs,
      weight: topic.weight,
      status: "active",
    });
  }
  if (patch.pruneNarrativeIds.length > 0) {
    l1.narratives.deleteByIds(patch.pruneNarrativeIds);
  }
}

/**
 * Shadow-evaluate a candidate DreamPatch inside an isolated SQLite SAVEPOINT.
 * Always rolls back and releases the savepoint so database state is untouched.
 */
export function evaluateDreamPatchShadow(
  db: Database.Database,
  l1: L1RightBrain,
  patch: DreamPatch,
  options?: DreamEvalOptions,
): DreamEvalResult {
  const queries = collectSampleQueries(db, options);
  if (queries.length === 0) {
    return DreamEvalResultSchema.parse({
      passed: true,
      sampledQueries: 0,
      baselineHits: 0,
      candidateHits: 0,
      regressionCount: 0,
      reason: "no_sample_queries",
      details: [],
    });
  }

  const baselineCounts = queries.map((query) => countRecallHits(l1, query));
  const baselineHits = baselineCounts.reduce((sum, count) => sum + count, 0);

  const maxAllowedRegressions = Math.max(0, options?.maxAllowedRegressions ?? 0);
  const savepoint = `dream_ci_shadow_${randomBytes(6).toString("hex")}`;
  let savepointActive = false;

  try {
    db.exec(`SAVEPOINT ${savepoint}`);
    savepointActive = true;

    try {
      applyDreamPatch(l1, patch);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return DreamEvalResultSchema.parse({
        passed: false,
        sampledQueries: queries.length,
        baselineHits,
        candidateHits: 0,
        regressionCount: queries.length,
        reason: "patch_apply_failed",
        details: [message],
      });
    }

    const candidateCounts = queries.map((query) => countRecallHits(l1, query));
    const candidateHits = candidateCounts.reduce((sum, count) => sum + count, 0);

    let regressionCount = 0;
    const details: string[] = [];
    for (let i = 0; i < queries.length; i += 1) {
      const base = baselineCounts[i] ?? 0;
      const cand = candidateCounts[i] ?? 0;
      const query = queries[i] ?? "";
      if (cand < base) {
        regressionCount += 1;
        details.push(`regression: "${query}" hits ${base} -> ${cand}`);
      } else if (cand > base) {
        details.push(`improvement: "${query}" hits ${base} -> ${cand}`);
      }
    }

    const passed = regressionCount <= maxAllowedRegressions;
    const reason = passed
      ? "shadow_eval_passed"
      : `regression_detected:${regressionCount}>${maxAllowedRegressions}`;

    return DreamEvalResultSchema.parse({
      passed,
      sampledQueries: queries.length,
      baselineHits,
      candidateHits,
      regressionCount,
      reason,
      details,
    });
  } finally {
    if (savepointActive) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      } finally {
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
    }
  }
}
