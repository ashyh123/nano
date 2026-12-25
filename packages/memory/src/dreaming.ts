import { randomUUID } from "node:crypto";
import {
  type DreamPatch,
  DreamPatchSchema,
  type DreamRunRecord,
  DreamRunRecordSchema,
  type DreamRunStatus,
  type DreamTriggerMode,
  type L0Proposal,
  L0ProposalSchema,
  L0ProposalStatusSchema,
  type L2RollingRecap,
  type RoutingRecord,
  type TopicEntry,
} from "@pa/protocol";
import { ZodError } from "zod";
import type { Database } from "./db.js";
import { evaluateDreamPatchShadow } from "./dream-eval.js";
import {
  type L1RightBrain,
  MemoryWriteBoundError,
  type NarrativeEntry,
  type StateSlot,
} from "./l1-right-brain.js";
import type { L2Compaction } from "./l2-compaction.js";
import type { L3Ledger, L3Session } from "./l3-ledger.js";
import type { L3PersonalVault } from "./l3-vault.js";
import type { ProjectItemStore } from "./project-items.js";
import { RoutingRecordStore } from "./routing-records.js";
import {
  assertSafeDreamPatch,
  containsForbiddenPromptMarker,
  DREAM_SLOT_VALUE_MAX_BYTES,
  DREAM_TOPIC_SUMMARY_MAX_BYTES,
  renderDreamedZoneB,
  SystemPromptBudgetError,
  SystemPromptIntegrityError,
  truncateUtf8,
  ZONE_B_DREAM_MAX_BYTES,
} from "./system-prompt-budget.js";

export type DreamExternalSession = L3Session;

export const MAX_AUTO_DREAM_RUNS_PER_DAY = 1;
export const DEFAULT_DREAM_SCHEDULE_HOUR = 23;
export const DEFAULT_DREAM_SCHEDULE_MINUTE = 0;
export const DEFAULT_DREAM_IDLE_MINUTES = 10;
export const DEFAULT_DREAM_WINDOW_END_HOUR = 5;
export const DEFAULT_DREAM_MAX_FAILED_ATTEMPTS_PER_DAY = 3;
export const DEFAULT_DREAM_FAILURE_COOLDOWN_MS = 15 * 60_000;

const META_WATERMARK_SESSION_ID = "watermark_session_id";
const META_WATERMARK_SESSION_AT = "watermark_session_at";
const META_WATERMARK_NARRATIVE_AT = "watermark_narrative_at";
const META_WATERMARK_OBELISK_AT = "watermark_obelisk_at";
const META_MISSED_RUN_DATE = "missed_run_date";

export function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export interface DreamProjectItemSummary {
  slug: string;
  title: string;
  status: string;
  contextExcerpt: string;
}

export interface DreamVaultHighlight {
  domain: string;
  title: string;
  excerpt: string;
  privacyTier: "public" | "personal_cloud_ok";
}

export interface DreamInputBundle {
  runDate: string;
  sessions: L3Session[];
  narratives: NarrativeEntry[];
  currentSlots: StateSlot[];
  currentTopics: TopicEntry[];
  latestRecap: L2RollingRecap | null;
  routingRecords?: RoutingRecord[];
  projectItems?: DreamProjectItemSummary[];
  vaultHighlights?: DreamVaultHighlight[];
}

export type DreamPatchGenerator = (input: DreamInputBundle) => Promise<DreamPatch>;

export interface DreamRunOptions {
  triggerMode: DreamTriggerMode;
  force?: boolean;
  now?: Date;
  runDateOverride?: string;
  externalSessions?: L3Session[];
  shadowEval?: {
    enabled?: boolean;
    maxAllowedRegressions?: number;
  };
  generator: DreamPatchGenerator;
}

interface DreamSnapshot {
  slots: StateSlot[];
  topics: TopicEntry[];
  narratives: NarrativeEntry[];
}

interface DreamRunRow {
  id: string;
  run_date: string;
  trigger_mode: string;
  status: string;
  watermark_session_id: string | null;
  watermark_narrative_at: string | null;
  patch_json: string | null;
  diff_summary: string | null;
  snapshot_json: string | null;
  zone_b_bytes: number | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

function mapDreamRunRow(row: DreamRunRow): DreamRunRecord {
  return DreamRunRecordSchema.parse({
    id: row.id,
    runDate: row.run_date,
    triggerMode: row.trigger_mode,
    status: row.status,
    watermarkSessionId: row.watermark_session_id ?? undefined,
    watermarkNarrativeAt: row.watermark_narrative_at ?? undefined,
    diffSummary: row.diff_summary ?? undefined,
    zoneBBytes: row.zone_b_bytes ?? undefined,
    error: row.error ?? undefined,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
  });
}

interface L0ProposalRow {
  id: string;
  target_file: string;
  rationale: string;
  proposed_addition: string;
  status: string;
  dream_run_id: string;
  created_at: string;
}

function mapL0ProposalRow(row: L0ProposalRow): L0Proposal {
  return L0ProposalSchema.parse({
    id: row.id,
    targetFile: row.target_file,
    rationale: row.rationale,
    proposedAddition: row.proposed_addition,
    status: row.status,
    dreamRunId: row.dream_run_id,
    createdAt: row.created_at,
  });
}

export interface DreamStatus {
  runDate: string;
  hasCompletedToday: boolean;
  hasNewData: boolean;
  missedRunDate: string | null;
  latestRun: DreamRunRecord | null;
  pendingL0ProposalCount: number;
  watermarks: {
    sessionId: string | null;
    sessionAt: string | null;
    narrativeAt: string | null;
  };
}

export interface DreamDiffSummary {
  runId: string;
  runDate: string;
  diffSummary: string;
  zoneBBytes: number | null;
  patch: DreamPatch | null;
  finishedAt: string | null;
}

export interface DreamRollbackResult {
  rolledBackRunId: string;
  restoredSlots: number;
  restoredTopics: number;
  restoredNarratives: number;
}

function resolveYesterdayDate(now: Date): string {
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return formatLocalDate(yesterday);
}

function sanitizeDreamPatch(
  patch: DreamPatch,
  slotValueMaxBytes: number,
  topicSummaryMaxBytes: number,
): DreamPatch {
  return {
    ...patch,
    upsertSlots: patch.upsertSlots.map((slot) => {
      if (containsForbiddenPromptMarker(slot.value)) {
        throw new SystemPromptIntegrityError(
          `Forbidden prompt marker detected in slot(${slot.key}).value`,
        );
      }
      return {
        ...slot,
        value: truncateUtf8(slot.value, slotValueMaxBytes),
      };
    }),
    upsertTopics: patch.upsertTopics.map((topic) => {
      if (containsForbiddenPromptMarker(topic.summary)) {
        throw new SystemPromptIntegrityError(
          `Forbidden prompt marker detected in topic(${topic.slug}).summary`,
        );
      }
      return {
        ...topic,
        summary: truncateUtf8(topic.summary, topicSummaryMaxBytes),
      };
    }),
  };
}

function resolveLogicalRunDate(now: Date, triggerMode: DreamTriggerMode): string {
  if (triggerMode === "scheduled" && now.getHours() < DEFAULT_DREAM_WINDOW_END_HOUR) {
    return resolveYesterdayDate(now);
  }
  return formatLocalDate(now);
}

export class DreamConsolidator {
  private readonly routing: RoutingRecordStore;

  constructor(
    private readonly db: Database.Database,
    private readonly l1: L1RightBrain,
    private readonly l2: L2Compaction,
    _l3?: L3Ledger,
    routing?: RoutingRecordStore,
    private readonly items?: ProjectItemStore,
    private readonly vault?: L3PersonalVault,
  ) {
    this.routing = routing ?? new RoutingRecordStore(db);
  }

  private collectActiveProjectItems(): DreamProjectItemSummary[] {
    if (!this.items) {
      return [];
    }
    const inProgress = this.items.listItems({ status: "in_progress", limit: 10 });
    const todo = this.items.listItems({ status: "todo", limit: 10 });
    const merged = [...inProgress, ...todo]
      .sort((a, b) => {
        if (a.updatedAt !== b.updatedAt) {
          return a.updatedAt > b.updatedAt ? -1 : 1;
        }
        return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
      })
      .slice(0, 10);
    return merged.map((item) => ({
      slug: item.slug,
      title: item.title,
      status: item.status,
      contextExcerpt: truncateUtf8(item.contextMd.trim(), 400),
    }));
  }

  private collectSafeVaultHighlights(now: Date): DreamVaultHighlight[] {
    if (!this.vault) {
      return [];
    }
    const raw = this.vault.listRecentHighlights({
      maxPrivacyTier: "personal_cloud_ok",
      limit: 10,
      excerptMaxBytes: 300,
      now,
    });
    const safe: DreamVaultHighlight[] = [];
    for (const item of raw) {
      // Defensive hard boundary: never forward local_only_sensitive or never_ingest into DreamInputBundle.
      if (item.privacyTier !== "public" && item.privacyTier !== "personal_cloud_ok") {
        continue;
      }
      safe.push({
        domain: item.domain,
        title: item.title,
        excerpt: truncateUtf8(item.excerpt, 300),
        privacyTier: item.privacyTier,
      });
      if (safe.length >= 10) {
        break;
      }
    }
    return safe;
  }

  private getLastCompletedFinishedAt(): string | null {
    const row = this.db
      .prepare(
        `SELECT finished_at FROM dream_runs
         WHERE status = 'completed' AND finished_at IS NOT NULL
         ORDER BY finished_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get() as { finished_at: string } | undefined;
    return row?.finished_at ?? null;
  }

  private getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM dream_meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  private setMeta(key: string, value: string, updatedAt: string): void {
    this.db
      .prepare(
        `INSERT INTO dream_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(key, value, updatedAt);
  }

  private deleteMeta(key: string): void {
    this.db.prepare("DELETE FROM dream_meta WHERE key = ?").run(key);
  }

  private getYesterdayDate(now: Date): string {
    return resolveYesterdayDate(now);
  }

  private getCompletedScheduledCount(runDate: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM dream_runs
         WHERE run_date = ? AND trigger_mode = 'scheduled' AND status = 'completed'`,
      )
      .get(runDate) as { cnt: number };
    return row.cnt;
  }

  hasCompletedForDate(runDate: string): boolean {
    return this.getCompletedScheduledCount(runDate) >= MAX_AUTO_DREAM_RUNS_PER_DAY;
  }

  private listDeltaSessions(afterAt: string | null, afterId: string | null): L3Session[] {
    if (!afterAt) {
      const rows = this.db
        .prepare(
          `SELECT id, channel, transcript_jsonl, summary, created_at
           FROM l3_sessions
           ORDER BY created_at ASC, id ASC
           LIMIT 50`,
        )
        .all() as Array<{
        id: string;
        channel: string | null;
        transcript_jsonl: string;
        summary: string | null;
        created_at: string;
      }>;
      return rows.map((r) => ({
        id: r.id,
        channel: r.channel,
        transcriptJsonl: r.transcript_jsonl,
        summary: r.summary,
        createdAt: r.created_at,
      }));
    }

    const rows = this.db
      .prepare(
        `SELECT id, channel, transcript_jsonl, summary, created_at
         FROM l3_sessions
         WHERE created_at > ? OR (created_at = ? AND id > ?)
         ORDER BY created_at ASC, id ASC
         LIMIT 50`,
      )
      .all(afterAt, afterAt, afterId ?? "") as Array<{
      id: string;
      channel: string | null;
      transcript_jsonl: string;
      summary: string | null;
      created_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      channel: r.channel,
      transcriptJsonl: r.transcript_jsonl,
      summary: r.summary,
      createdAt: r.created_at,
    }));
  }

  getObeliskWatermark(): string | null {
    return this.getMeta(META_WATERMARK_OBELISK_AT);
  }

  hasNewData(externalSessions?: readonly L3Session[]): boolean {
    if (externalSessions && externalSessions.length > 0) {
      return true;
    }
    const sessionAt = this.getMeta(META_WATERMARK_SESSION_AT);
    const sessionId = this.getMeta(META_WATERMARK_SESSION_ID);
    const narrativeAt = this.getMeta(META_WATERMARK_NARRATIVE_AT);

    const deltaSessions = this.listDeltaSessions(sessionAt, sessionId);
    if (deltaSessions.length > 0) {
      return true;
    }
    const deltaNarratives = this.l1.narratives.listSince(narrativeAt ?? undefined, 1);
    return deltaNarratives.length > 0;
  }

  private recordTerminalRun(params: {
    id: string;
    runDate: string;
    triggerMode: DreamTriggerMode;
    status: DreamRunStatus;
    watermarkSessionId: string | null;
    watermarkNarrativeAt: string | null;
    diffSummary?: string;
    error?: string;
    startedAt: string;
    finishedAt: string;
  }): DreamRunRecord {
    this.db
      .prepare(
        `INSERT INTO dream_runs (
           id, run_date, trigger_mode, status,
           watermark_session_id, watermark_narrative_at,
           diff_summary, error, started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.runDate,
        params.triggerMode,
        params.status,
        params.watermarkSessionId,
        params.watermarkNarrativeAt,
        params.diffSummary ?? null,
        params.error ?? null,
        params.startedAt,
        params.finishedAt,
      );

    return DreamRunRecordSchema.parse({
      id: params.id,
      runDate: params.runDate,
      triggerMode: params.triggerMode,
      status: params.status,
      watermarkSessionId: params.watermarkSessionId ?? undefined,
      watermarkNarrativeAt: params.watermarkNarrativeAt ?? undefined,
      diffSummary: params.diffSummary,
      error: params.error,
      startedAt: params.startedAt,
      finishedAt: params.finishedAt,
    });
  }

  async run(options: DreamRunOptions): Promise<DreamRunRecord> {
    const now = options.now ?? new Date();
    const force = options.force ?? false;
    const runId = randomUUID();
    const runDate = options.runDateOverride ?? resolveLogicalRunDate(now, options.triggerMode);
    const startedAt = now.toISOString();

    const prevSessionId = this.getMeta(META_WATERMARK_SESSION_ID);
    const prevSessionAt = this.getMeta(META_WATERMARK_SESSION_AT);
    const prevNarrativeAt = this.getMeta(META_WATERMARK_NARRATIVE_AT);
    const prevObeliskAt = this.getMeta(META_WATERMARK_OBELISK_AT);

    if (
      options.triggerMode === "scheduled" &&
      !force &&
      this.getCompletedScheduledCount(runDate) >= MAX_AUTO_DREAM_RUNS_PER_DAY
    ) {
      return this.recordTerminalRun({
        id: runId,
        runDate,
        triggerMode: options.triggerMode,
        status: "skipped",
        watermarkSessionId: prevSessionId,
        watermarkNarrativeAt: prevNarrativeAt,
        diffSummary: "daily_auto_quota_reached",
        startedAt,
        finishedAt: new Date().toISOString(),
      });
    }

    const localDeltaSessions = this.listDeltaSessions(prevSessionAt, prevSessionId);
    const externalSessions = options.externalSessions ?? [];
    const localIds = new Set(localDeltaSessions.map((s) => s.id));
    const mergedById = new Map<string, L3Session>();
    for (const session of localDeltaSessions) {
      mergedById.set(session.id, session);
    }
    for (const session of externalSessions) {
      if (!mergedById.has(session.id)) {
        mergedById.set(session.id, session);
      }
    }
    const deltaSessions = [...mergedById.values()]
      .sort((a, b) => {
        if (a.createdAt !== b.createdAt) {
          return a.createdAt < b.createdAt ? -1 : 1;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      })
      .slice(0, 50);

    const deltaNarratives = this.l1.narratives.listSince(prevNarrativeAt ?? undefined, 100);
    const hasDelta = deltaSessions.length > 0 || deltaNarratives.length > 0;

    if (!hasDelta && !force) {
      return this.recordTerminalRun({
        id: runId,
        runDate,
        triggerMode: options.triggerMode,
        status: "skipped",
        watermarkSessionId: prevSessionId,
        watermarkNarrativeAt: prevNarrativeAt,
        diffSummary: "no_new_data",
        startedAt,
        finishedAt: new Date().toISOString(),
      });
    }

    const currentSlots = this.l1.slots.listSlots();
    const currentTopics = this.l1.topics.listAll(200);
    const latestRecap = this.l2.getLatestRecap();
    const lastFinishedAt = this.getLastCompletedFinishedAt();
    const routingRecords = lastFinishedAt
      ? this.routing.listSince(lastFinishedAt, 50)
      : this.routing.listRecent(50);
    const projectItems = this.items ? this.collectActiveProjectItems() : undefined;
    const vaultHighlights = this.vault ? this.collectSafeVaultHighlights(now) : undefined;

    const finishedAt = options.now ? options.now.toISOString() : new Date().toISOString();
    let validatedPatch: DreamPatch;
    try {
      const rawPatch = await options.generator({
        runDate,
        sessions: deltaSessions,
        narratives: deltaNarratives,
        currentSlots,
        currentTopics,
        latestRecap,
        routingRecords,
        ...(projectItems !== undefined ? { projectItems } : {}),
        ...(vaultHighlights !== undefined ? { vaultHighlights } : {}),
      });
      const parsedPatch = DreamPatchSchema.parse(rawPatch);
      const slotValueMaxBytes = Math.min(
        DREAM_SLOT_VALUE_MAX_BYTES,
        this.l1.slots.guard.config.slotValueMaxBytes,
      );
      validatedPatch = sanitizeDreamPatch(
        parsedPatch,
        slotValueMaxBytes,
        DREAM_TOPIC_SUMMARY_MAX_BYTES,
      );
      assertSafeDreamPatch(validatedPatch);
    } catch (err) {
      const isRejection =
        err instanceof ZodError ||
        err instanceof SystemPromptIntegrityError ||
        err instanceof SystemPromptBudgetError ||
        err instanceof MemoryWriteBoundError;
      const message = err instanceof Error ? err.message : String(err);
      return this.recordTerminalRun({
        id: runId,
        runDate,
        triggerMode: options.triggerMode,
        status: isRejection ? "rejected" : "failed",
        watermarkSessionId: prevSessionId,
        watermarkNarrativeAt: prevNarrativeAt,
        error: message,
        startedAt,
        finishedAt,
      });
    }

    if (options.shadowEval?.enabled !== false) {
      const evalResult = evaluateDreamPatchShadow(this.db, this.l1, validatedPatch, {
        maxAllowedRegressions: options.shadowEval?.maxAllowedRegressions ?? 0,
      });
      if (!evalResult.passed) {
        return this.recordTerminalRun({
          id: runId,
          runDate,
          triggerMode: options.triggerMode,
          status: "rejected",
          watermarkSessionId: prevSessionId,
          watermarkNarrativeAt: prevNarrativeAt,
          error: `shadow_eval_regression: ${evalResult.reason} (${evalResult.regressionCount} regressions)`,
          startedAt,
          finishedAt,
        });
      }
    }

    let nextLocalSession: L3Session | undefined;
    for (const session of deltaSessions) {
      if (localIds.has(session.id)) {
        nextLocalSession = session;
      }
    }
    const nextNarrative = deltaNarratives[deltaNarratives.length - 1];
    const nextSessionId = nextLocalSession?.id ?? prevSessionId;
    const nextSessionAt = nextLocalSession?.createdAt ?? prevSessionAt;
    const nextNarrativeAt = nextNarrative?.createdAt ?? prevNarrativeAt;

    let nextObeliskAt = prevObeliskAt;
    if (externalSessions.length > 0) {
      let maxExternalAt: string | null = null;
      for (const session of externalSessions) {
        if (maxExternalAt === null || session.createdAt > maxExternalAt) {
          maxExternalAt = session.createdAt;
        }
      }
      if (maxExternalAt !== null && (prevObeliskAt === null || maxExternalAt > prevObeliskAt)) {
        nextObeliskAt = maxExternalAt;
      }
    }

    try {
      let zoneBBytes = 0;
      let diffSummary = "";

      const applyTransaction = this.db.transaction(() => {
        const snapshot: DreamSnapshot = {
          slots: this.l1.slots.listSlots(),
          topics: this.l1.topics.listAll(500),
          narratives: this.l1.narratives.listRecent(500),
        };

        let deletedSlots = 0;
        for (const key of validatedPatch.deleteSlots) {
          if (this.l1.slots.deleteSlot(key)) {
            deletedSlots++;
          }
        }
        for (const slot of validatedPatch.upsertSlots) {
          const source = slot.reason ? `dream:${slot.reason}` : "dream";
          this.l1.slots.setSlot(slot.key, slot.value, source);
        }

        let archivedTopics = 0;
        for (const slug of validatedPatch.archiveTopics) {
          if (this.l1.topics.archiveTopic(slug)) {
            archivedTopics++;
          }
        }
        for (const topic of validatedPatch.upsertTopics) {
          this.l1.topics.upsertTopic({
            slug: topic.slug,
            title: topic.title,
            summary: topic.summary,
            synonyms: topic.synonyms,
            ledgerRefs: topic.ledgerRefs,
            weight: topic.weight,
            status: "active",
            now: finishedAt,
          });
        }

        const prunedNarratives = this.l1.narratives.deleteByIds(validatedPatch.pruneNarrativeIds);

        const insertProposal = this.db.prepare(
          `INSERT INTO l0_proposals (
             id, target_file, rationale, proposed_addition, status, dream_run_id, created_at
           ) VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
        );
        for (const proposal of validatedPatch.l0Proposals) {
          insertProposal.run(
            randomUUID(),
            proposal.targetFile,
            proposal.rationale,
            proposal.proposedAddition,
            runId,
            finishedAt,
          );
        }

        const zoneB = renderDreamedZoneB({
          slots: this.l1.slots.listSlots(),
          topics: this.l1.topics.listActive(100),
          latestRecap,
          narratives: this.l1.narratives.listRecent(50),
          now,
        });
        if (zoneB.bytes > ZONE_B_DREAM_MAX_BYTES) {
          throw new SystemPromptBudgetError("ZONE_B", zoneB.bytes, ZONE_B_DREAM_MAX_BYTES);
        }
        zoneBBytes = zoneB.bytes;

        diffSummary = [
          `+slots:${validatedPatch.upsertSlots.length}`,
          `-slots:${deletedSlots}`,
          `+topics:${validatedPatch.upsertTopics.length}`,
          `~archivedTopics:${archivedTopics}`,
          `-narratives:${prunedNarratives}`,
          `+l0Proposals:${validatedPatch.l0Proposals.length}`,
        ].join(" ");

        this.db
          .prepare(
            `INSERT INTO dream_runs (
               id, run_date, trigger_mode, status,
               watermark_session_id, watermark_narrative_at,
               patch_json, diff_summary, snapshot_json, zone_b_bytes,
               started_at, finished_at
             ) VALUES (?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            runId,
            runDate,
            options.triggerMode,
            nextSessionId,
            nextNarrativeAt,
            JSON.stringify(validatedPatch),
            diffSummary,
            JSON.stringify(snapshot),
            zoneBBytes,
            startedAt,
            finishedAt,
          );

        if (nextSessionId) {
          this.setMeta(META_WATERMARK_SESSION_ID, nextSessionId, finishedAt);
        }
        if (nextSessionAt) {
          this.setMeta(META_WATERMARK_SESSION_AT, nextSessionAt, finishedAt);
        }
        if (nextNarrativeAt) {
          this.setMeta(META_WATERMARK_NARRATIVE_AT, nextNarrativeAt, finishedAt);
        }
        if (nextObeliskAt && nextObeliskAt !== prevObeliskAt) {
          this.setMeta(META_WATERMARK_OBELISK_AT, nextObeliskAt, finishedAt);
        }
        this.deleteMeta(META_MISSED_RUN_DATE);
      });

      applyTransaction();

      if (validatedPatch.upsertSlots.length > 0 || validatedPatch.upsertTopics.length > 0) {
        void this.l1.backfillEmbeddings(100).catch(() => {});
      }

      return DreamRunRecordSchema.parse({
        id: runId,
        runDate,
        triggerMode: options.triggerMode,
        status: "completed",
        watermarkSessionId: nextSessionId ?? undefined,
        watermarkNarrativeAt: nextNarrativeAt ?? undefined,
        diffSummary,
        zoneBBytes,
        startedAt,
        finishedAt,
      });
    } catch (err) {
      const isRejection =
        err instanceof SystemPromptBudgetError ||
        err instanceof SystemPromptIntegrityError ||
        err instanceof MemoryWriteBoundError;
      const message = err instanceof Error ? err.message : String(err);
      return this.recordTerminalRun({
        id: runId,
        runDate,
        triggerMode: options.triggerMode,
        status: isRejection ? "rejected" : "failed",
        watermarkSessionId: prevSessionId,
        watermarkNarrativeAt: prevNarrativeAt,
        error: message,
        startedAt,
        finishedAt,
      });
    }
  }

  detectMissedRun(now: Date = new Date(), externalSessions?: readonly L3Session[]): string | null {
    if (!this.hasNewData(externalSessions)) {
      this.deleteMeta(META_MISSED_RUN_DATE);
      return null;
    }

    const yesterday = this.getYesterdayDate(now);
    const afterGraceWindow = now.getHours() >= DEFAULT_DREAM_WINDOW_END_HOUR;
    const recorded = this.getMeta(META_MISSED_RUN_DATE);

    if (recorded) {
      if (this.getCompletedScheduledCount(recorded) > 0) {
        this.deleteMeta(META_MISSED_RUN_DATE);
      } else {
        if (
          afterGraceWindow &&
          yesterday > recorded &&
          this.getCompletedScheduledCount(yesterday) === 0
        ) {
          this.setMeta(META_MISSED_RUN_DATE, yesterday, now.toISOString());
          return yesterday;
        }
        return recorded;
      }
    }

    if (afterGraceWindow && this.getCompletedScheduledCount(yesterday) === 0) {
      this.setMeta(META_MISSED_RUN_DATE, yesterday, now.toISOString());
      return yesterday;
    }

    return null;
  }

  getStatus(now: Date = new Date()): DreamStatus {
    const runDate = resolveLogicalRunDate(now, "scheduled");
    const hasCompletedToday =
      this.getCompletedScheduledCount(runDate) >= MAX_AUTO_DREAM_RUNS_PER_DAY;
    const missedRunDate = this.detectMissedRun(now);
    const latestRow = this.db
      .prepare("SELECT * FROM dream_runs ORDER BY started_at DESC, rowid DESC LIMIT 1")
      .get() as DreamRunRow | undefined;
    const pendingRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM l0_proposals WHERE status = 'pending'")
      .get() as { cnt: number };

    return {
      runDate,
      hasCompletedToday,
      hasNewData: this.hasNewData(),
      missedRunDate,
      latestRun: latestRow ? mapDreamRunRow(latestRow) : null,
      pendingL0ProposalCount: pendingRow.cnt,
      watermarks: {
        sessionId: this.getMeta(META_WATERMARK_SESSION_ID),
        sessionAt: this.getMeta(META_WATERMARK_SESSION_AT),
        narrativeAt: this.getMeta(META_WATERMARK_NARRATIVE_AT),
      },
    };
  }

  getLatestDiff(): DreamDiffSummary | null {
    const row = this.db
      .prepare(
        `SELECT id, run_date, patch_json, diff_summary, zone_b_bytes, finished_at
         FROM dream_runs
         WHERE status = 'completed'
         ORDER BY started_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get() as
      | {
          id: string;
          run_date: string;
          patch_json: string | null;
          diff_summary: string | null;
          zone_b_bytes: number | null;
          finished_at: string | null;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return {
      runId: row.id,
      runDate: row.run_date,
      diffSummary: row.diff_summary ?? "",
      zoneBBytes: row.zone_b_bytes,
      patch: row.patch_json ? DreamPatchSchema.parse(JSON.parse(row.patch_json)) : null,
      finishedAt: row.finished_at,
    };
  }

  getRunById(id: string): DreamRunRecord | null {
    const row = this.db.prepare("SELECT * FROM dream_runs WHERE id = ?").get(id) as
      | DreamRunRow
      | undefined;
    return row ? mapDreamRunRow(row) : null;
  }

  getFailureStatsForDate(runDate: string): { count: number; lastFinishedAt: string | null } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, MAX(COALESCE(finished_at, started_at)) AS last_at
         FROM dream_runs
         WHERE run_date = ? AND trigger_mode = 'scheduled' AND status IN ('failed', 'rejected')`,
      )
      .get(runDate) as { cnt: number; last_at: string | null };
    return {
      count: row.cnt,
      lastFinishedAt: row.last_at,
    };
  }

  listRuns(limit: number = 20): DreamRunRecord[] {
    const safeLimit = Math.max(1, limit);
    const rows = this.db
      .prepare("SELECT * FROM dream_runs ORDER BY started_at DESC, rowid DESC LIMIT ?")
      .all(safeLimit) as DreamRunRow[];
    return rows.map(mapDreamRunRow);
  }

  getL0ProposalById(id: string): L0Proposal | null {
    const row = this.db
      .prepare(
        `SELECT id, target_file, rationale, proposed_addition, status, dream_run_id, created_at
         FROM l0_proposals
         WHERE id = ?`,
      )
      .get(id) as L0ProposalRow | undefined;
    return row ? mapL0ProposalRow(row) : null;
  }

  listPendingL0Proposals(): L0Proposal[] {
    const rows = this.db
      .prepare(
        `SELECT id, target_file, rationale, proposed_addition, status, dream_run_id, created_at
         FROM l0_proposals
         WHERE status = 'pending'
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all() as L0ProposalRow[];
    return rows.map(mapL0ProposalRow);
  }

  resolveL0Proposal(id: string, status: "approved" | "rejected"): L0Proposal | null {
    const validatedStatus = L0ProposalStatusSchema.extract(["approved", "rejected"]).parse(status);
    const row = this.db
      .prepare(
        `UPDATE l0_proposals
         SET status = ?
         WHERE id = ? AND status = 'pending'
         RETURNING id, target_file, rationale, proposed_addition, status, dream_run_id, created_at`,
      )
      .get(validatedStatus, id) as L0ProposalRow | undefined;
    return row ? mapL0ProposalRow(row) : null;
  }

  rollback(runId?: string): DreamRollbackResult {
    const row = runId
      ? (this.db
          .prepare("SELECT id, snapshot_json FROM dream_runs WHERE id = ? AND status = 'completed'")
          .get(runId) as { id: string; snapshot_json: string | null } | undefined)
      : (this.db
          .prepare(
            `SELECT id, snapshot_json
             FROM dream_runs
             WHERE status = 'completed' AND snapshot_json IS NOT NULL
             ORDER BY started_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get() as { id: string; snapshot_json: string | null } | undefined);

    if (!row?.snapshot_json) {
      throw new Error(
        runId
          ? `Completed dream run "${runId}" with snapshot not found`
          : "No completed dream run with snapshot found to roll back",
      );
    }

    const snapshot = JSON.parse(row.snapshot_json) as DreamSnapshot;

    const runRollback = this.db.transaction(() => {
      this.l1.slots.replaceAllSlots(snapshot.slots);
      this.l1.topics.replaceAllTopics(snapshot.topics);
      this.l1.narratives.replaceAllNarratives(snapshot.narratives);
      this.db.prepare("DELETE FROM l0_proposals WHERE dream_run_id = ?").run(row.id);
    });

    runRollback();

    void this.l1.backfillEmbeddings(200).catch(() => {});

    return {
      rolledBackRunId: row.id,
      restoredSlots: snapshot.slots.length,
      restoredTopics: snapshot.topics.length,
      restoredNarratives: snapshot.narratives.length,
    };
  }
}

export interface DreamScheduleConfig {
  scheduleHour?: number;
  scheduleMinute?: number;
  idleMinutes?: number;
  windowEndHour?: number;
}

export interface EvaluateDreamScheduleInput {
  now: Date;
  lastUserActivityAt: Date;
  hasActiveTasks: boolean;
  hasCompletedToday: boolean;
  hasNewData: boolean;
  config?: DreamScheduleConfig;
}

export interface EvaluateDreamScheduleResult {
  shouldRun: boolean;
  reason: string;
  logicalRunDate: string;
}

export function evaluateDreamSchedule(
  input: EvaluateDreamScheduleInput,
): EvaluateDreamScheduleResult {
  const scheduleHour = input.config?.scheduleHour ?? DEFAULT_DREAM_SCHEDULE_HOUR;
  const scheduleMinute = input.config?.scheduleMinute ?? DEFAULT_DREAM_SCHEDULE_MINUTE;
  const idleMinutes = input.config?.idleMinutes ?? DEFAULT_DREAM_IDLE_MINUTES;
  const windowEndHour = input.config?.windowEndHour ?? DEFAULT_DREAM_WINDOW_END_HOUR;

  const hour = input.now.getHours();
  const minute = input.now.getMinutes();

  let inWindow = false;
  let logicalRunDate = formatLocalDate(input.now);

  if (hour > scheduleHour || (hour === scheduleHour && minute >= scheduleMinute)) {
    inWindow = true;
    logicalRunDate = formatLocalDate(input.now);
  } else if (hour < windowEndHour) {
    inWindow = true;
    const yesterday = new Date(input.now);
    yesterday.setDate(yesterday.getDate() - 1);
    logicalRunDate = formatLocalDate(yesterday);
  }

  if (!inWindow) {
    return { shouldRun: false, reason: "outside_schedule_window", logicalRunDate };
  }
  if (input.hasCompletedToday) {
    return { shouldRun: false, reason: "already_completed_today", logicalRunDate };
  }
  if (input.hasActiveTasks) {
    return { shouldRun: false, reason: "active_tasks_running", logicalRunDate };
  }

  const idleMs = input.now.getTime() - input.lastUserActivityAt.getTime();
  if (idleMs < idleMinutes * 60_000) {
    return { shouldRun: false, reason: "user_not_idle", logicalRunDate };
  }

  if (!input.hasNewData) {
    return { shouldRun: false, reason: "no_new_data", logicalRunDate };
  }

  return { shouldRun: true, reason: "eligible", logicalRunDate };
}

export interface DreamSchedulerOptions {
  consolidator: DreamConsolidator;
  generator: DreamPatchGenerator;
  prepareExternalSessions?: () => Promise<DreamExternalSession[]>;
  hasActiveTasks?: () => boolean;
  canRun?: () => boolean;
  config?: DreamScheduleConfig;
  pollIntervalMs?: number;
  maxFailedAttemptsPerDay?: number;
  failureCooldownMs?: number;
  onRunComplete?: (record: DreamRunRecord, context: { isCatchUp: boolean }) => void;
}

export class DreamScheduler {
  private lastUserActivityAt: Date = new Date();
  private isRunning = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: DreamSchedulerOptions) {}

  recordUserActivity(at: Date = new Date()): void {
    this.lastUserActivityAt = at;
  }

  private shouldBackOff(runDate: string, now: Date): boolean {
    const maxFailedAttempts =
      this.options.maxFailedAttemptsPerDay ?? DEFAULT_DREAM_MAX_FAILED_ATTEMPTS_PER_DAY;
    const failureCooldownMs = this.options.failureCooldownMs ?? DEFAULT_DREAM_FAILURE_COOLDOWN_MS;
    const failures = this.options.consolidator.getFailureStatsForDate(runDate);
    if (failures.count >= maxFailedAttempts) {
      return true;
    }
    if (failures.lastFinishedAt) {
      const lastFailedMs = Date.parse(failures.lastFinishedAt);
      const elapsedMs = now.getTime() - lastFailedMs;
      if (Number.isFinite(lastFailedMs) && elapsedMs >= 0 && elapsedMs < failureCooldownMs) {
        return true;
      }
    }
    return false;
  }

  private async loadExternalSessions(): Promise<DreamExternalSession[]> {
    if (!this.options.prepareExternalSessions) {
      return [];
    }
    try {
      return await this.options.prepareExternalSessions();
    } catch {
      return [];
    }
  }

  async tick(now: Date = new Date()): Promise<DreamRunRecord | null> {
    if (this.isRunning) {
      return null;
    }

    if (this.options.canRun && !this.options.canRun()) {
      return null;
    }

    const hasActiveTasks = this.options.hasActiveTasks?.() ?? false;
    const status = this.options.consolidator.getStatus(now);
    const decision = evaluateDreamSchedule({
      now,
      lastUserActivityAt: this.lastUserActivityAt,
      hasActiveTasks,
      hasCompletedToday: status.hasCompletedToday,
      hasNewData: true,
      config: this.options.config,
    });

    if (decision.reason === "outside_schedule_window") {
      if (hasActiveTasks) {
        return null;
      }
      const yesterday = resolveYesterdayDate(now);
      if (
        this.options.consolidator.hasCompletedForDate(yesterday) ||
        this.shouldBackOff(yesterday, now)
      ) {
        return null;
      }

      this.isRunning = true;
      try {
        const externalSessions = await this.loadExternalSessions();
        const missedDate = this.options.consolidator.detectMissedRun(now, externalSessions);
        if (!missedDate || this.shouldBackOff(missedDate, now)) {
          return null;
        }
        const record = await this.options.consolidator.run({
          triggerMode: "scheduled",
          runDateOverride: missedDate,
          now,
          externalSessions,
          generator: this.options.generator,
        });
        this.options.onRunComplete?.(record, { isCatchUp: true });
        return record;
      } finally {
        this.isRunning = false;
      }
    }

    if (!decision.shouldRun || this.shouldBackOff(decision.logicalRunDate, now)) {
      return null;
    }

    this.isRunning = true;
    try {
      const externalSessions = await this.loadExternalSessions();
      if (!this.options.consolidator.hasNewData(externalSessions)) {
        return null;
      }
      const record = await this.options.consolidator.run({
        triggerMode: "scheduled",
        now,
        externalSessions,
        generator: this.options.generator,
      });
      this.options.onRunComplete?.(record, { isCatchUp: false });
      return record;
    } finally {
      this.isRunning = false;
    }
  }

  async runStartupCatchUp(now: Date = new Date()): Promise<DreamRunRecord | null> {
    if (
      this.isRunning ||
      (this.options.hasActiveTasks?.() ?? false) ||
      (this.options.canRun && !this.options.canRun())
    ) {
      return null;
    }

    this.isRunning = true;
    try {
      const externalSessions = await this.loadExternalSessions();
      const missedDate = this.options.consolidator.detectMissedRun(now, externalSessions);
      if (!missedDate || this.shouldBackOff(missedDate, now)) {
        return null;
      }
      const record = await this.options.consolidator.run({
        triggerMode: "scheduled",
        runDateOverride: missedDate,
        now,
        externalSessions,
        generator: this.options.generator,
      });
      this.options.onRunComplete?.(record, { isCatchUp: true });
      return record;
    } finally {
      this.isRunning = false;
    }
  }

  start(): void {
    if (this.timer) {
      return;
    }
    const intervalMs = this.options.pollIntervalMs ?? 60_000;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
