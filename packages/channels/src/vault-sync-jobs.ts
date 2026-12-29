import type { MemoryStore } from "@pa/memory";
import type { LayeredCard } from "@pa/protocol";
import type { AttentionRouter } from "@pa/router";
import { syncAllBrowserProfiles } from "./browser-collector.js";
import { fetchBrowserPages } from "./browser-pages.js";
import { makeSystemCard } from "./formatter.js";
import {
  matchQqAlertRules,
  parseQqAlertConfig,
  type QqAlertMatch,
  type QqSshSyncOptions,
  syncQqViaSsh,
} from "./qq-ssh-collector.js";
import { parseQqAllowlist } from "./qq-webhook.js";

const DEFAULT_SYNC_INTERVAL_MIN = 1440;
const MAX_INDIVIDUAL_QQ_ALERTS = 3;

export interface VaultSyncJob {
  stop(): void;
}

export interface BrowserSyncJobDeps {
  memory: MemoryStore;
  log: (message: string) => void;
}

export interface QqAlertDeps {
  memory: MemoryStore;
  attentionRouter: AttentionRouter;
  broadcast: (card: LayeredCard) => Promise<void>;
  log: (message: string) => void;
}

export interface QqSyncJobDeps extends QqAlertDeps {
  emitMissionEvent: (event: string, data: unknown) => void;
  fetchRows?: QqSshSyncOptions["fetchRows"];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseIntervalMs(raw: string | undefined, minMinutes: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  const minutes = Number.isFinite(parsed) ? parsed : DEFAULT_SYNC_INTERVAL_MIN;
  return Math.max(minMinutes, minutes) * 60_000;
}

function isStale(lastSyncedAt: string | null | undefined, intervalMs: number): boolean {
  const ms = lastSyncedAt ? Date.parse(lastSyncedAt) : Number.NaN;
  return !Number.isFinite(ms) || Date.now() - ms >= intervalMs;
}

/** Runs `run` every `intervalMs`, plus once after `catchUpDelayMs` when `catchUp` is set. */
function startJob(
  run: () => void,
  options: { intervalMs: number; catchUp: boolean; catchUpDelayMs: number },
): VaultSyncJob {
  const startupTimer = options.catchUp ? setTimeout(run, options.catchUpDelayMs) : undefined;
  startupTimer?.unref?.();
  const timer = setInterval(run, options.intervalMs);
  timer.unref?.();
  return {
    stop: () => {
      clearTimeout(startupTimer);
      clearInterval(timer);
    },
  };
}

/** Starts the periodic browser history/bookmark sync when `PA_BROWSER_SYNC_ENABLED=1`. */
export function startBrowserSyncJob(deps: BrowserSyncJobDeps): VaultSyncJob | null {
  if (process.env.PA_BROWSER_SYNC_ENABLED !== "1") {
    return null;
  }
  const { memory, log } = deps;
  const intervalMs = parseIntervalMs(process.env.PA_BROWSER_SYNC_INTERVAL_MIN, 5);
  let running = false;

  const run = (): void => {
    if (running) return;
    running = true;
    void syncAllBrowserProfiles(memory.vault, { privacyTier: "local_only_sensitive" })
      .then(async (summaries) => {
        const added = summaries.reduce(
          (acc, s) => acc + s.historyInserted + s.bookmarksInserted,
          0,
        );
        const updated = summaries.reduce((acc, s) => acc + s.historyUpdated, 0);
        log(
          `browser sync completed profiles=${summaries.length} inserted=${added} updated=${updated}`,
        );
        if (process.env.PA_BROWSER_PAGE_FETCH === "1") {
          const stats = await fetchBrowserPages(memory.vault, { maxPerRun: 100 });
          log(`browser page fetch ${JSON.stringify(stats)}`);
        }
      })
      .catch((err) => {
        log(`browser sync error: ${errorText(err)}`);
      })
      .finally(() => {
        running = false;
      });
  };

  const sources = memory.vault.listSources().filter((s) => s.connectorKind.startsWith("chromium_"));
  const catchUp = sources.length === 0 || sources.some((s) => isStale(s.lastSyncedAt, intervalMs));
  return startJob(run, { intervalMs, catchUp, catchUpDelayMs: 3_000 });
}

/**
 * Periodically embeds Vault chunks that still lack a vector (history imported before an embedder
 * was configured, or after the embedding model changed). Ingest embeds new chunks itself; this
 * only catches up. Ticks never overlap, and each tick is capped so the embedder is not saturated.
 */
export function startVaultEmbeddingBackfillJob(deps: BrowserSyncJobDeps): VaultSyncJob {
  const { memory, log } = deps;
  const perTick = 1_000;
  let running = false;

  const run = (): void => {
    if (running) {
      return;
    }
    running = true;
    void memory.vault
      .backfillEmbeddings(perTick)
      .then(({ embedded, remaining }) => {
        if (embedded > 0) {
          log(`vault embedding backfill embedded=${embedded} remaining=${remaining}`);
        }
      })
      .catch((err) => {
        log(`vault embedding backfill error: ${errorText(err)}`);
      })
      .finally(() => {
        running = false;
      });
  };

  return startJob(run, { intervalMs: 5 * 60_000, catchUp: true, catchUpDelayMs: 30_000 });
}

/**
 * Pushes QQ keyword/group alerts to IM. Every match is reported: the first few individually, the
 * rest in one summary card, because their groups have already entered the alert cooldown.
 *
 * QQ messages are `local_only_sensitive` and IM channels are cloud services, so cards name only
 * the group and rule unless `PA_QQ_NOTIFY_INCLUDE_TEXT=1` explicitly opts in to message text.
 */
export function deliverQqAlerts(matches: readonly QqAlertMatch[], deps: QqAlertDeps): void {
  if (matches.length === 0) {
    return;
  }
  const { memory, attentionRouter, broadcast, log } = deps;
  const includeText = process.env.PA_QQ_NOTIFY_INCLUDE_TEXT === "1";
  const autonomyLevel = memory.activity.getAutonomyLevel("qq:ssh_alert", "assist");

  const deliver = (group: readonly QqAlertMatch[], title: string, cardBody: string): void => {
    const decision = attentionRouter.route({
      source: "qq:ssh_alert",
      title,
      body: group.map((m) => `group=${m.item.groupId} rule=${m.reason}`).join("\n"),
      urgency: "high",
    });
    for (const { item, reason } of group) {
      memory.activity.record({
        trigger: "qq:ssh_alert",
        decision: decision.decision,
        rationale: `group=${item.groupId} reason=${reason}`,
        autonomyLevel,
        artifactsJson: JSON.stringify({
          groupId: item.groupId,
          seq: item.seq,
          reason,
          score: decision.score,
          attentionReason: decision.reason,
        }),
      });
    }
    if (decision.decision === "immediate") {
      void broadcast(makeSystemCard(title, cardBody)).catch((err) => {
        log(`qq alert broadcast error: ${errorText(err)}`);
      });
    }
  };

  for (const match of matches.slice(0, MAX_INDIVIDUAL_QQ_ALERTS)) {
    const { item, reason } = match;
    const text = includeText
      ? `${item.author}: ${item.text.slice(0, 160)}`
      : "有新消息命中提醒规则，内容仅保存在本地。";
    deliver([match], `QQ 群提醒 (${item.groupId})`, `${text}\n[规则: ${reason}]`);
  }

  const rest = matches.slice(MAX_INDIVIDUAL_QQ_ALERTS);
  if (rest.length > 0) {
    deliver(
      rest,
      `QQ 群提醒 (另有 ${rest.length} 条)`,
      rest.map((m) => `- ${m.item.groupId} [规则: ${m.reason}]`).join("\n"),
    );
  }
}

/** Starts the periodic read-only QQ sync over SSH when `PA_QQ_SYNC_ENABLED=1`. */
export function startQqSyncJob(deps: QqSyncJobDeps): VaultSyncJob | null {
  if (process.env.PA_QQ_SYNC_ENABLED !== "1") {
    return null;
  }
  const { memory, emitMissionEvent, log } = deps;
  const sshHost = process.env.PA_QQ_SSH_HOST?.trim() || "qqbot-vps";
  const intervalMs = parseIntervalMs(process.env.PA_QQ_SYNC_INTERVAL_MIN, 1);
  const alertCooldowns = new Map<string, number>();
  let inFlight = false;

  const run = (): void => {
    if (inFlight) {
      return;
    }
    inFlight = true;
    void syncQqViaSsh(memory.vault, {
      sshHost,
      allowGroups: parseQqAllowlist(process.env.PA_QQ_ALLOW_GROUPS),
      privacyTier: "local_only_sensitive",
      ...(deps.fetchRows ? { fetchRows: deps.fetchRows } : {}),
    })
      .then((summary) => {
        if (summary.error) {
          log(`qq sync error host=${summary.host}: ${summary.error}`);
          return;
        }
        log(
          `qq sync completed host=${summary.host} fetched=${summary.fetched} inserted=${summary.inserted} seq=${summary.fromSeq}->${summary.toSeq}`,
        );
        if (summary.inserted > 0) {
          emitMissionEvent("mission", {
            type: "qq_sync",
            inserted: summary.inserted,
            fromSeq: summary.fromSeq,
            toSeq: summary.toSeq,
          });
        }
        deliverQqAlerts(
          matchQqAlertRules(
            summary.insertedItems ?? [],
            parseQqAlertConfig(process.env),
            alertCooldowns,
          ),
          deps,
        );
      })
      .catch((err) => {
        log(`qq sync error: ${errorText(err)}`);
      })
      .finally(() => {
        inFlight = false;
      });
  };

  const catchUp = isStale(memory.vault.getSource(`qq:ssh:${sshHost}`)?.lastSyncedAt, intervalMs);
  return startJob(run, { intervalMs, catchUp, catchUpDelayMs: 5_000 });
}
