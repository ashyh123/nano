import { MemoryStore } from "@pa/memory";
import { AttentionRouter } from "@pa/router";
import { TaskSupervisor } from "@pa/supervisor";
import { resolveCostWindowSinceIso } from "./report-format.js";

/**
 * Builds the loopback Mission Control snapshot including execution mode,
 * bounded Project Item summaries, and strictly aggregate-only Personal Vault stats
 * (never raw URLs, titles, excerpts, or message bodies).
 */
export function buildMissionSnapshot(params: {
  memory: MemoryStore;
  supervisor: Pick<TaskSupervisor, "listTasks">;
  attentionRouter: Pick<AttentionRouter, "getMuteUntil">;
  todayStart?: string;
}): Record<string, unknown> {
  const todayStart = params.todayStart ?? resolveCostWindowSinceIso("today");
  const vaultStats = params.memory.vault.getStats();
  const items = params.memory.items.listItems({ limit: 30 }).map((item) => ({
    slug: item.slug,
    title: item.title,
    status: item.status,
    contextBytes: Buffer.byteLength(item.contextMd, "utf8"),
    materialsCount: item.materials.length,
    deliveriesCount: item.deliveries.length,
    materials: item.materials.slice(-5),
    deliveries: item.deliveries.slice(-5),
    updatedAt: item.updatedAt,
  }));
  return {
    ok: true,
    executionMode: params.memory.items.getExecutionMode(),
    tasks: params.supervisor.listTasks(),
    drafts: params.memory.drafts.listDrafts({ limit: 50 }),
    activity: params.memory.activity.listRecent(50),
    autonomy: params.memory.activity.listAutonomySettings(),
    muteUntil: params.attentionRouter.getMuteUntil(),
    telemetry: params.memory.telemetry.summarize({ sinceIso: todayStart }),
    items,
    vault: {
      totalItems: vaultStats.totalItems,
      totalChunks: vaultStats.totalChunks,
      totalBytes: vaultStats.totalBytes,
      byDomain: { ...vaultStats.byDomain },
      byPrivacyTier: { ...vaultStats.byPrivacyTier },
      sources: vaultStats.bySource.map((src) => ({
        sourceId: src.sourceId,
        domain: src.domain,
        privacyTier: src.privacyTier,
        itemCount: src.itemCount,
        bytes: src.bytes,
        ...(src.lastSyncedAt ? { lastSyncedAt: src.lastSyncedAt } : {}),
      })),
    },
  };
}
