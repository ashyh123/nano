import { randomUUID } from "node:crypto";
import { LayeredCardSchema, type SednaWebhookEvent } from "@pa/protocol";
import type { DaemonContext } from "./daemon-context.js";
import { makeSystemCard } from "./formatter.js";
import { buildMissionSnapshot } from "./mission-snapshot.js";
import { normalizeQqWebhookToVaultItem, parseQqAllowlist } from "./qq-webhook.js";
import { DEFAULT_SESSION_KEY } from "./router-pool.js";
import type {
  IngestEvent,
  QuickCapturePayload,
  SednaWebhookServerOptions,
} from "./webhook-server.js";

export async function handleSednaWebhookEvent(
  ctx: DaemonContext,
  event: SednaWebhookEvent,
): Promise<void> {
  const { broadcastCard, supervisor } = ctx;

  let resumeNote = "";
  let status: string | undefined;

  if (event.eventType === "handoff_resumed" && event.taskId) {
    try {
      supervisor.resumeTask(event.taskId, event.payload);
      resumeNote = `\nResumed task: ${event.taskId}`;
      status = "running";
    } catch (err) {
      resumeNote = `\nResume skipped: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const details = [
    `EventId: ${event.eventId}`,
    `EventType: ${event.eventType}`,
    ...(event.taskId ? [`TaskId: ${event.taskId}`] : []),
    ...(event.sessionId ? [`SessionId: ${event.sessionId}`] : []),
    ...(event.spaceId ? [`SpaceId: ${event.spaceId}`] : []),
    ...(event.tabId ? [`TabId: ${event.tabId}`] : []),
  ].join("\n");

  const card = event.taskId
    ? LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: `Sedna Webhook (${event.eventType})`,
        body: `${details}${resumeNote}`,
        taskId: event.taskId,
        ...(status ? { status } : {}),
        provenance: [],
        createdAt: event.timestamp,
      })
    : makeSystemCard(`Sedna Webhook (${event.eventType})`, `${details}${resumeNote}`);

  await broadcastCard(card);
}

export function buildDaemonWebhookOptions(
  ctx: DaemonContext,
  listen: Pick<SednaWebhookServerOptions, "host" | "port" | "secret">,
): SednaWebhookServerOptions {
  const {
    attentionRouter,
    broadcastToIm,
    cronScheduler,
    emitMissionEvent,
    feishu,
    log,
    memory,
    missionListeners,
    options,
    routerPool,
    scheduleCommandCenterRefresh,
    supervisor,
    telegram,
  } = ctx;

  return {
    ...listen,
    onSednaEvent: (event) => handleSednaWebhookEvent(ctx, event),
    onIngestEvent: async (event: IngestEvent) => {
      const privacyTier = event.privacyTier ?? "personal_cloud_ok";
      if (privacyTier === "never_ingest") {
        log(`ingest skipped (never_ingest) source=${event.source} title=${event.title}`);
        return;
      }

      // Persist full body in L3 Personal Vault first (persistent dedup across restarts, no 900-char loss)
      const vaultRes = await memory.vault
        .ingestItem({
          sourceId: `ingest:${event.source}`,
          connectorKind: "webhook_ingest",
          externalId:
            event.externalId ??
            event.id ??
            `${event.source}:${event.title}:${event.timestamp ?? ""}`,
          domain: event.domain ?? "other",
          title: event.title,
          rawText: event.body || event.title,
          sourceUri: event.sourceUri,
          author: event.author,
          participants: event.participants ?? [],
          tags: Array.from(new Set(["ingest", event.source, ...event.tags])).slice(0, 16),
          meta: event.metadata ?? {},
          privacyTier,
          occurredAt: event.occurredAt ?? event.timestamp,
        })
        .catch((err) => {
          log(`ingest vault write error: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        });

      if (vaultRes?.status === "unchanged" || vaultRes?.status === "skipped_blocked") {
        log(`ingest vault ${vaultRes.status} source=${event.source}`);
        return;
      }

      // Only mirror non-sensitive items into L1 Narrative Stream (cloud-visible memory).
      if (privacyTier !== "local_only_sensitive") {
        const summary = `[${event.source}] ${event.title}\n${event.body}`.slice(0, 900);
        const importance = event.priority === "high" ? 2.0 : event.priority === "low" ? 0.5 : 1.0;
        const tags = Array.from(new Set(["ingest", event.source, ...event.tags])).slice(0, 8);
        await memory.l1.appendNarrativeSmart(summary, tags, importance).catch((err) => {
          log(`ingest memory write error: ${err instanceof Error ? err.message : String(err)}`);
        });
      }

      const urgentBypass =
        event.metadata?.urgent === true || event.metadata?.urgentBypass === true;
      const decision = attentionRouter.route({
        source: event.source,
        title: event.title,
        body: event.body,
        urgency: event.priority,
        urgentBypass,
      });

      const autonomyLevel = memory.activity.getAutonomyLevel(event.source, "assist");
      const activityEntry = memory.activity.record({
        trigger: `ingest:${event.source}`,
        decision: decision.decision,
        rationale: decision.reason,
        autonomyLevel,
        artifactsJson: JSON.stringify({
          eventId: event.id ?? null,
          title: event.title,
          priority: event.priority,
          score: decision.score,
        }),
      });

      const draftPreviewRaw =
        typeof event.metadata?.draftPreview === "string"
          ? event.metadata.draftPreview.trim()
          : undefined;
      const suggestedCommandRaw =
        typeof event.metadata?.suggestedCommand === "string"
          ? event.metadata.suggestedCommand.trim()
          : undefined;
      const draftFirstTags = new Set(["draft", "ci_failed", "meeting_imminent"]);
      const isDraftFirst = Boolean(
        draftPreviewRaw || suggestedCommandRaw || event.tags.some((t) => draftFirstTags.has(t)),
      );

      let createdDraft: ReturnType<typeof memory.drafts.createDraft> | null = null;
      if (isDraftFirst) {
        const actionKind = suggestedCommandRaw ? "suggested_command" : "review_draft";
        const preview = (
          draftPreviewRaw ||
          suggestedCommandRaw ||
          event.body.trim() ||
          event.title
        ).slice(0, 2_000);
        try {
          createdDraft = memory.drafts.createDraft({
            source: event.source,
            triggerSummary: `[${event.source}] ${event.title}`.slice(0, 300),
            title: event.title,
            preview,
            actionKind,
            actionPayloadJson: JSON.stringify({
              ...(suggestedCommandRaw ? { suggestedCommand: suggestedCommandRaw } : {}),
              ...(draftPreviewRaw ? { draftPreview: draftPreviewRaw } : {}),
              ...(event.metadata ? { metadata: event.metadata } : {}),
              tags: event.tags,
            }),
            autonomyLevel,
          });
        } catch (err) {
          log(`ingest draft create error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      emitMissionEvent("mission", {
        type: "ingest",
        source: event.source,
        decision: decision.decision,
        activity: activityEntry,
        ...(createdDraft ? { draft: createdDraft } : {}),
      });
      scheduleCommandCenterRefresh();

      if (decision.decision === "immediate") {
        const card = createdDraft
          ? LayeredCardSchema.parse({
              id: randomUUID(),
              kind: "system",
              title: `待确认草稿 · ${event.source}: ${event.title}`,
              body: [
                createdDraft.preview,
                ...(suggestedCommandRaw ? ["", `建议命令：\`${suggestedCommandRaw}\``] : []),
                "",
                `Draft ID: \`${createdDraft.id}\``,
              ].join("\n"),
              provenance: [],
              actions: [
                {
                  id: `draft-approve-${createdDraft.id}`,
                  label: "✅ 批准执行",
                  command: `/draft approve ${createdDraft.id}`,
                },
                {
                  id: `draft-dismiss-${createdDraft.id}`,
                  label: "🗑 忽略",
                  command: `/draft dismiss ${createdDraft.id}`,
                },
              ],
              createdAt: new Date().toISOString(),
            })
          : makeSystemCard(
              `外部事件 · ${event.source}: ${event.title}`,
              event.body.slice(0, 2_000),
            );
        options.onCard?.(card);
        await broadcastToIm(card);
      } else if (decision.decision === "digest") {
        try {
          memory.digestQueue.enqueue({
            source: event.source,
            title: event.title,
            body: (event.body.trim() || event.title).slice(0, 2_000),
            urgency: event.priority,
            score: decision.score,
            ...(event.metadata ? { metaJson: JSON.stringify(event.metadata) } : {}),
          });
        } catch (err) {
          log(`ingest digest enqueue error: ${err instanceof Error ? err.message : String(err)}`);
        }
        log(
          `ingest routed to digest source=${event.source} score=${decision.score.toFixed(2)} reason=${decision.reason}`,
        );
      } else {
        log(
          `ingest routed to silent source=${event.source} score=${decision.score.toFixed(2)} reason=${decision.reason}`,
        );
      }
    },
    getMissionSnapshot: () => buildMissionSnapshot({ memory, supervisor, attentionRouter }),
    onSetExecutionMode: (mode) => {
      const saved = memory.items.setExecutionMode(mode);
      const activityEntry = memory.activity.record({
        trigger: "mission:mode",
        decision: `set:${saved}`,
        rationale: `Updated execution mode to "${saved}" via Mission Control`,
        autonomyLevel: "assist",
      });
      emitMissionEvent("mission", {
        type: "execution_mode",
        mode: saved,
        activity: activityEntry,
      });
    },
    onSetAutonomy: (capability, level) => {
      const saved = memory.activity.setAutonomyLevel(capability, level);
      const activityEntry = memory.activity.record({
        trigger: `mission:autonomy:${capability}`,
        decision: `set:${saved}`,
        rationale: `Updated autonomy level for capability "${capability}" to "${saved}" via Mission Control`,
        autonomyLevel: saved,
      });
      emitMissionEvent("mission", {
        type: "autonomy",
        capability,
        level: saved,
        activity: activityEntry,
      });
    },
    onSetMute: (minutes) => {
      let muteUntil: string | null = null;
      if (minutes <= 0) {
        attentionRouter.unmute();
      } else {
        muteUntil = attentionRouter.muteFor(minutes * 60_000);
      }
      const activityEntry = memory.activity.record({
        trigger: minutes <= 0 ? "mission:unmute" : "mission:mute",
        decision: minutes <= 0 ? "unmuted" : "muted",
        rationale:
          minutes <= 0
            ? "Unmuted proactive notifications via Mission Control"
            : `Muted proactive notifications for ${minutes}m until ${muteUntil} via Mission Control`,
        autonomyLevel: "assist",
      });
      emitMissionEvent("mission", { type: "mute", muteUntil, activity: activityEntry });
      scheduleCommandCenterRefresh();
      return { muteUntil };
    },
    onQqEvent: async (payload) => {
      const allowGroups = parseQqAllowlist(process.env.PA_QQ_ALLOW_GROUPS);
      const allowUsers = parseQqAllowlist(process.env.PA_QQ_ALLOW_USERS);
      const item = normalizeQqWebhookToVaultItem(payload, {
        allowGroups,
        allowUsers,
        privacyTier: "local_only_sensitive",
      });
      if (!item) {
        return { status: "ignored" as const };
      }
      const res = await memory.vault.ingestItem(item);
      emitMissionEvent("mission", {
        type: "qq_ingest",
        sourceId: item.sourceId,
        status: res.status,
        privacyTier: item.privacyTier,
      });
      return {
        status: res.status,
        ...(res.itemId ? { itemId: res.itemId } : {}),
        ...(res.reason ? { reason: res.reason } : {}),
        privacyTier: item.privacyTier,
      };
    },
    onQuickCapture: async (payload: QuickCapturePayload) => {
      if (payload.mode === "store") {
        const privacyTier = payload.privacyTier ?? "local_only_sensitive";
        const contextLines: string[] = [];
        if (payload.activeApp) contextLines.push(`App: ${payload.activeApp}`);
        if (payload.activeUrl) contextLines.push(`URL: ${payload.activeUrl}`);
        if (payload.filePath) contextLines.push(`File: ${payload.filePath}`);
        const rawText =
          contextLines.length > 0
            ? `${payload.text}\n\n${contextLines.join("\n")}`
            : payload.text;
        const res = await memory.vault.ingestItem({
          sourceId: "capture:quick",
          connectorKind: "quick_capture",
          externalId: `cap_${randomUUID()}`,
          domain: payload.domain ?? "notes",
          title: payload.text.trim().slice(0, 120),
          rawText,
          sourceUri: payload.activeUrl ?? payload.filePath,
          tags: Array.from(new Set(["capture", ...(payload.tags ?? [])])).slice(0, 16),
          meta: {
            ...(payload.activeApp ? { activeApp: payload.activeApp } : {}),
            ...(payload.activeUrl ? { activeUrl: payload.activeUrl } : {}),
            ...(payload.filePath ? { filePath: payload.filePath } : {}),
          },
          privacyTier,
        });
        emitMissionEvent("mission", {
          type: "capture_store",
          status: res.status,
          itemId: res.itemId,
          privacyTier,
        });
        return {
          ok: true,
          mode: "store" as const,
          status: res.status,
          ...(res.itemId ? { itemId: res.itemId } : {}),
        };
      }

      const sessionKey = payload.sessionKey ?? DEFAULT_SESSION_KEY;
      const contextLines: string[] = [];
      if (payload.activeApp) {
        contextLines.push(`Active App: ${payload.activeApp}`);
      }
      if (payload.activeUrl) {
        contextLines.push(`Active URL: ${payload.activeUrl}`);
      }
      if (payload.filePath) {
        contextLines.push(`File: ${payload.filePath}`);
      }
      const prompt =
        contextLines.length > 0
          ? `[Quick Capture]\n${contextLines.join("\n")}\n\n${payload.text}`
          : payload.text;

      const result = await routerPool.runOnSessionQueue(sessionKey, (sessionRouter) =>
        sessionRouter.handleMessage(prompt),
      );

      let mirroredToFeishu = false;
      if (payload.mirrorToFeishu) {
        const card = makeSystemCard("Quick Capture Reply", result.reply);
        options.onCard?.(card);
        await broadcastToIm(card);
        mirroredToFeishu = Boolean(feishu);
      }

      emitMissionEvent("mission", { type: "capture", sessionKey, mirroredToFeishu });
      return {
        ok: true,
        reply: result.reply,
        sessionKey,
        mirroredToFeishu,
      };
    },
    missionSubscribe: (send) => {
      missionListeners.add(send);
      return () => {
        missionListeners.delete(send);
      };
    },
    ...(feishu && feishu.getConnectionMode() === "webhook"
      ? {
          feishuWebhookPath: feishu.getWebhookPath(),
          onFeishuWebhook: (body) => feishu.handleWebhookEvent(body),
        }
      : {}),
    getHealth: () => ({
      status: "ok",
      tasks: supervisor.listTasks().length,
      cronJobs: cronScheduler.listJobs().length,
      channels: {
        telegram: Boolean(telegram),
        feishu: Boolean(feishu),
      },
    }),
  };
}
