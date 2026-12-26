import path from "node:path";
import { evaluateDreamPatchShadow, type MemoryStore } from "@pa/memory";
import { AutonomyLevelSchema, type LayeredCard, parseAgentRef } from "@pa/protocol";
import { type AttentionRouter, parseDailyBudgetUsd } from "@pa/router";
import type { TaskSupervisor } from "@pa/supervisor";
import {
  parseCancelWaveCommand,
  parseCostWindow,
  parseMergeCommand,
  parseRoutesLimit,
  parseWorktreesCommand,
} from "./command-args.js";
import { recordEvalFeedbackSafe, runOfflineRecallEvalForMemory } from "./eval-feedback.js";
import { makeSystemCard } from "./formatter.js";
import {
  formatDreamEvalResult,
  formatEvalSummary,
  formatGraphEntity,
  formatObeliskSearchCard,
  formatRecapBody,
  formatRoutesBody,
  formatSlotsCard,
} from "./memory-format.js";
import {
  extractSuggestedCommand,
  formatCostSummary,
  formatDigestItems,
  formatDraftList,
  formatMissionStatus,
  formatRecipeList,
  formatSkillList,
  formatTraceSpans,
  formatUndoList,
  formatUndoResult,
  resolveCostWindowSinceIso,
} from "./report-format.js";
import {
  formatCancelWaveCard,
  formatDiscardResultCard,
  formatMergeResultCard,
  formatPruneWorktreesBody,
  formatWorktreesBody,
} from "./task-format.js";

export interface SharedSlashCommandContext {
  memory: MemoryStore;
  supervisor: TaskSupervisor;
  attentionRouter: AttentionRouter;
  dataDir: string;
  repoRoot?: string;
  sendCard: (card: LayeredCard) => Promise<void>;
  getPromptBudgetBody: () => Promise<string> | string;
  missionUrl?: string;
  emitMissionEvent?: (event: string, data: unknown) => void;
  scheduleCommandCenterRefresh?: () => void;
  sessionKey?: string;
  log?: (msg: string) => void;
}

/**
 * Handles the slash commands shared between the CLI and Daemon runtimes.
 * Returns `true` when `line` matched and was handled, `false` otherwise.
 */
export async function handleSharedSlashCommand(
  line: string,
  ctx: SharedSlashCommandContext,
): Promise<boolean> {
  const { memory, supervisor, attentionRouter, dataDir, repoRoot, sendCard } = ctx;

  if (line === "/slots") {
    await sendCard(formatSlotsCard(memory));
    return true;
  }

  if (line === "/recap") {
    await sendCard(makeSystemCard("L2 Rolling Recap", formatRecapBody(memory)));
    return true;
  }

  if (line === "/prompt-budget") {
    await sendCard(makeSystemCard("System Prompt Budget", await ctx.getPromptBudgetBody()));
    return true;
  }

  if (line === "/cost" || line.startsWith("/cost ")) {
    const costWindow = parseCostWindow(line.slice("/cost".length));
    if (!costWindow) {
      await sendCard(makeSystemCard("Usage", "/cost [today|7d|30d]"));
      return true;
    }
    const sinceIso = resolveCostWindowSinceIso(costWindow);
    const summary = memory.telemetry.summarize({ sinceIso });
    const configuredBudget = parseDailyBudgetUsd(process.env);
    const todaySpendUsd =
      configuredBudget !== undefined ? memory.telemetry.getTodaySpendUsd() : undefined;
    await sendCard(
      makeSystemCard(
        `LLM Cost (${costWindow})`,
        formatCostSummary(summary, {
          window: costWindow,
          ...(configuredBudget !== undefined ? { dailyBudgetUsd: configuredBudget } : {}),
          ...(todaySpendUsd !== undefined ? { todaySpendUsd } : {}),
        }),
      ),
    );
    return true;
  }

  if (line === "/trace" || line.startsWith("/trace ")) {
    const target = line.slice("/trace".length).trim();
    if (!target) {
      await sendCard(makeSystemCard("Usage", "/trace <traceId|sessionId>"));
      return true;
    }
    const spans = memory.telemetry.getTrace(target);
    await sendCard(makeSystemCard(`Trace (${target})`, formatTraceSpans(target, spans)));
    return true;
  }

  if (line === "/undo" || line.startsWith("/undo ")) {
    const arg = line.slice("/undo".length).trim();
    if (!arg || arg === "list") {
      const records = supervisor.undoLedger.listRecent(20);
      await sendCard(makeSystemCard("Undo Checkpoints", formatUndoList(records)));
      return true;
    }
    const taskId = parseAgentRef(arg) ?? arg;
    try {
      const result = await supervisor.undoLedger.undoTask(taskId);
      await sendCard(makeSystemCard(`Undo (${taskId})`, formatUndoResult(result)));
    } catch (err) {
      await sendCard(
        makeSystemCard("Undo Failed", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  if (line === "/digest" || line.startsWith("/digest ")) {
    const arg = line.slice("/digest".length).trim().toLowerCase();
    if (!arg || arg === "list") {
      const items = memory.digestQueue.listPending();
      await sendCard(makeSystemCard("Digest Queue", formatDigestItems(items, false)));
      return true;
    }
    if (arg === "flush") {
      const flushed = memory.digestQueue.flushPending();
      ctx.scheduleCommandCenterRefresh?.();
      await sendCard(makeSystemCard("Digest Briefing", formatDigestItems(flushed, true)));
      return true;
    }
    await sendCard(makeSystemCard("Usage", "/digest [flush]"));
    return true;
  }

  if (line === "/eval" || line.startsWith("/eval ")) {
    const arg = line.slice("/eval".length).trim().toLowerCase();
    if (!arg || arg === "status") {
      const counts = memory.evals.getCounts();
      const runs = memory.evals.listRuns(10);
      await sendCard(makeSystemCard("Eval Status", formatEvalSummary(counts, runs)));
      return true;
    }
    if (arg === "run") {
      try {
        const result = await runOfflineRecallEvalForMemory(memory);
        const counts = memory.evals.getCounts();
        await sendCard(makeSystemCard("Eval Run", formatEvalSummary(counts, [result.run])));
      } catch (err) {
        await sendCard(
          makeSystemCard("Eval Run Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }
    if (arg === "failures") {
      const counts = memory.evals.getCounts();
      const cases = memory.evals.listCases({ status: "candidate", limit: 20 });
      await sendCard(
        makeSystemCard(
          "Eval Candidate / Failed Cases",
          formatEvalSummary(counts, undefined, cases),
        ),
      );
      return true;
    }
    await sendCard(makeSystemCard("Usage", "/eval [status|run|failures]"));
    return true;
  }

  if (line === "/evo" || line.startsWith("/evo ")) {
    const arg = line.slice("/evo".length).trim();
    const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
    const sub = (tokens[0] ?? "skills").toLowerCase();
    if (sub === "skills" && tokens.length <= 1) {
      const skills = memory.skills.listSkills({ limit: 30 });
      await sendCard(makeSystemCard("Crystallized Skills", formatSkillList(skills)));
      return true;
    }
    if ((sub === "approve" || sub === "disable") && tokens.length === 2 && tokens[1]) {
      const slug = tokens[1];
      const updated =
        sub === "approve" ? memory.skills.approveSkill(slug) : memory.skills.disableSkill(slug);
      if (!updated) {
        await sendCard(
          makeSystemCard("Skill Not Found", `No crystallized skill found with slug: ${slug}`),
        );
        return true;
      }
      ctx.scheduleCommandCenterRefresh?.();
      await sendCard(
        makeSystemCard(
          sub === "approve" ? "Skill Approved" : "Skill Disabled",
          `Slug: ${updated.slug}\nStatus: ${updated.status}`,
        ),
      );
      return true;
    }
    if (sub === "memory-ci" && tokens.length === 1) {
      const result = evaluateDreamPatchShadow(memory.db, memory.l1, {
        upsertSlots: [],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [],
      });
      await sendCard(makeSystemCard("Memory CI", formatDreamEvalResult(result)));
      return true;
    }
    await sendCard(
      makeSystemCard("Usage", "/evo [skills|approve <slug>|disable <slug>|memory-ci]"),
    );
    return true;
  }

  if (line === "/draft" || line.startsWith("/draft ")) {
    const arg = line.slice("/draft".length).trim();
    const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
    const sub = (tokens[0] ?? "list").toLowerCase();
    if (sub === "list" && tokens.length <= 1) {
      const drafts = memory.drafts.listDrafts({ status: "pending", limit: 20 });
      await sendCard(makeSystemCard("Staged Drafts", formatDraftList(drafts)));
      return true;
    }
    if ((sub === "approve" || sub === "dismiss") && tokens[1]) {
      const id = tokens[1];
      const draft = memory.drafts.getDraft(id);
      if (!draft) {
        await sendCard(makeSystemCard("Draft Not Found", `No draft found with id: ${id}`));
        return true;
      }
      const nextStatus = sub === "approve" ? "approved" : "dismissed";
      const updated = memory.drafts.updateStatus(id, nextStatus) ?? draft;
      const activityEntry = memory.activity.record({
        trigger: `draft:${sub}:${draft.source}`,
        decision: nextStatus,
        rationale: `${sub === "approve" ? "Approved" : "Dismissed"} staged draft ${draft.id} (${draft.title})`,
        autonomyLevel: draft.autonomyLevel,
        artifactsJson: JSON.stringify({ draftId: draft.id, actionKind: draft.actionKind }),
      });
      ctx.emitMissionEvent?.("mission", {
        type: "draft",
        action: nextStatus,
        draft: updated,
        activity: activityEntry,
      });
      ctx.scheduleCommandCenterRefresh?.();
      const suggestedCommand =
        sub === "approve" ? extractSuggestedCommand(draft.actionPayloadJson) : undefined;
      const lines = [
        `Draft: ${updated.id}`,
        `Title: ${updated.title}`,
        `Status: ${updated.status}`,
        `ActionKind: ${updated.actionKind}`,
      ];
      if (suggestedCommand) {
        lines.push(`SuggestedCommand: ${suggestedCommand}`);
      }
      await sendCard(
        makeSystemCard(sub === "approve" ? "Draft Approved" : "Draft Dismissed", lines.join("\n")),
      );
      return true;
    }
    await sendCard(makeSystemCard("Usage", "/draft [list|approve <id>|dismiss <id>]"));
    return true;
  }

  if (line === "/recipes" || line.startsWith("/recipes ")) {
    const arg = line.slice("/recipes".length).trim();
    const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
    const sub = (tokens[0] ?? "list").toLowerCase();
    if (sub === "list" && tokens.length <= 1) {
      const recipes = memory.recipes.listRecipes({ limit: 30 });
      await sendCard(makeSystemCard("Procedural Recipes", formatRecipeList(recipes)));
      return true;
    }
    if (sub === "materialize" && tokens[1]) {
      const slug = tokens[1];
      try {
        const skillsRoot = path.join(dataDir, "skills", "learned");
        const materialized = memory.recipes.materializeSkillFile(slug, skillsRoot);
        await sendCard(
          makeSystemCard(
            "Recipe Materialized",
            `Slug: ${materialized.slug}\nFile: ${materialized.filePath}`,
          ),
        );
      } catch (err) {
        await sendCard(
          makeSystemCard("Materialize Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }
    await sendCard(makeSystemCard("Usage", "/recipes [list|materialize <slug>]"));
    return true;
  }

  if (line === "/mission" || line.startsWith("/mission ")) {
    const arg = line.slice("/mission".length).trim();
    const tokens = arg.length > 0 ? arg.split(/\s+/) : [];
    if (tokens.length === 0) {
      const telemetrySummary = memory.telemetry.summarize({
        sinceIso: resolveCostWindowSinceIso("today"),
      });
      const pendingDraftCount = memory.drafts.listDrafts({
        status: "pending",
        limit: 100,
      }).length;
      await sendCard(
        makeSystemCard(
          "Mission Control",
          formatMissionStatus({
            ...(ctx.missionUrl ? { missionUrl: ctx.missionUrl } : {}),
            muteUntil: attentionRouter.getMuteUntil(),
            autonomy: memory.activity.listAutonomySettings(),
            activity: memory.activity.listRecent(10),
            todaySpendUsd: telemetrySummary.totalCostUsd,
            cacheHitRate: telemetrySummary.cacheHitRate,
            pendingDraftCount,
          }),
        ),
      );
      return true;
    }
    const sub = (tokens[0] ?? "").toLowerCase();
    if (sub === "mute" && tokens.length === 2) {
      const minutes = Number(tokens[1]);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        await sendCard(makeSystemCard("Usage", "/mission mute <minutes>"));
        return true;
      }
      const muteUntil = attentionRouter.muteFor(minutes * 60_000);
      const activityEntry = memory.activity.record({
        trigger: "mission:mute",
        decision: "muted",
        rationale: `Muted proactive notifications for ${minutes}m until ${muteUntil}`,
        autonomyLevel: "assist",
      });
      ctx.emitMissionEvent?.("mission", { type: "mute", muteUntil, activity: activityEntry });
      ctx.scheduleCommandCenterRefresh?.();
      await sendCard(
        makeSystemCard(
          "Mission Muted",
          `Muted proactive notifications for ${minutes}m until ${muteUntil}`,
        ),
      );
      return true;
    }
    if (sub === "unmute" && tokens.length === 1) {
      attentionRouter.unmute();
      const activityEntry = memory.activity.record({
        trigger: "mission:unmute",
        decision: "unmuted",
        rationale: "Unmuted proactive notifications",
        autonomyLevel: "assist",
      });
      ctx.emitMissionEvent?.("mission", { type: "mute", muteUntil: null, activity: activityEntry });
      ctx.scheduleCommandCenterRefresh?.();
      await sendCard(
        makeSystemCard("Mission Unmuted", "Proactive notifications are active again."),
      );
      return true;
    }
    if (sub === "autonomy" && tokens.length === 3) {
      const capability = tokens[1] ?? "";
      const parsedLevel = AutonomyLevelSchema.safeParse(tokens[2]);
      if (!capability || !parsedLevel.success) {
        await sendCard(
          makeSystemCard("Usage", "/mission autonomy <capability> <watch|assist|autonomous>"),
        );
        return true;
      }
      const saved = memory.activity.setAutonomyLevel(capability, parsedLevel.data);
      const activityEntry = memory.activity.record({
        trigger: `mission:autonomy:${capability}`,
        decision: `set:${saved}`,
        rationale: `Set autonomy level for capability "${capability}" to "${saved}"`,
        autonomyLevel: saved,
      });
      ctx.emitMissionEvent?.("mission", {
        type: "autonomy",
        capability,
        level: saved,
        activity: activityEntry,
      });
      await sendCard(
        makeSystemCard("Autonomy Updated", `Capability: ${capability}\nLevel: ${saved}`),
      );
      return true;
    }
    await sendCard(
      makeSystemCard(
        "Usage",
        "/mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>]",
      ),
    );
    return true;
  }

  if (line === "/graph" || line.startsWith("/graph ")) {
    const entity = line.slice("/graph".length).trim();
    if (!entity) {
      await sendCard(makeSystemCard("Usage", "/graph <entity>"));
      return true;
    }
    const active = memory.graph.queryEntity(entity, { hops: 1 });
    const history = memory.graph.listHistoryForEntity(entity);
    await sendCard(makeSystemCard(`Graph (${entity})`, formatGraphEntity(active, history)));
    return true;
  }

  if (line === "/obelisk" || line.startsWith("/obelisk ")) {
    const query = line.slice("/obelisk".length).trim();
    if (!query) {
      await sendCard(makeSystemCard("Usage", "/obelisk <query>"));
      return true;
    }
    const result = await memory.obelisk.search(query, 10);
    await sendCard(formatObeliskSearchCard(query, result));
    return true;
  }

  if (line === "/routes" || line.startsWith("/routes ")) {
    const limit = parseRoutesLimit(line.slice("/routes".length));
    if (limit === null) {
      await sendCard(makeSystemCard("Usage", "/routes [limit] (1-100)"));
      return true;
    }
    await sendCard(makeSystemCard("Routing Records", formatRoutesBody(memory, limit)));
    return true;
  }

  if (line === "/worktrees" || line.startsWith("/worktrees ")) {
    const parsed = parseWorktreesCommand(line);
    if (!parsed.ok) {
      await sendCard(makeSystemCard(parsed.title, parsed.message));
      return true;
    }
    if (parsed.action === "list") {
      try {
        const items = await supervisor.listWorktrees(repoRoot);
        await sendCard(makeSystemCard("Worktrees", formatWorktreesBody(items)));
      } catch (err) {
        await sendCard(
          makeSystemCard("Worktrees List Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }
    if (!repoRoot) {
      await sendCard(
        makeSystemCard(
          "Worktree Prune Unavailable",
          "No repoRoot configured. Set options.repoRoot before running /worktrees prune.",
        ),
      );
      return true;
    }
    try {
      const res = await supervisor.pruneWorktrees(repoRoot, { force: parsed.force });
      await sendCard(makeSystemCard("Worktrees Pruned", formatPruneWorktreesBody(res)));
    } catch (err) {
      await sendCard(
        makeSystemCard("Worktree Prune Failed", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  if (line === "/merge" || line.startsWith("/merge ")) {
    const parsed = parseMergeCommand(line);
    if (!parsed.ok) {
      await sendCard(makeSystemCard(parsed.title, parsed.message));
      return true;
    }
    try {
      const result = await supervisor.mergeWorktree(
        parsed.taskId,
        parsed.strategy ? { strategy: parsed.strategy } : {},
      );
      await sendCard(formatMergeResultCard(result));
    } catch (err) {
      await sendCard(
        makeSystemCard("Worktree Merge Failed", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  if (line === "/cancel-wave" || line.startsWith("/cancel-wave ")) {
    const parsed = parseCancelWaveCommand(line);
    if (!parsed.ok) {
      await sendCard(makeSystemCard(parsed.title, parsed.message));
      return true;
    }
    try {
      const result = supervisor.cancelWave(parsed.waveId);
      recordEvalFeedbackSafe(
        memory,
        {
          category: "worker_first_pass",
          signalType: "cancel_wave",
          ...(ctx.sessionKey !== undefined ? { sourceSessionId: ctx.sessionKey } : {}),
          input: `Cancelled wave ${parsed.waveId}`,
        },
        ctx.log,
      );
      await sendCard(formatCancelWaveCard(result));
    } catch (err) {
      await sendCard(
        makeSystemCard("Cancel Wave Failed", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  if (line === "/discard" || line.startsWith("/discard ")) {
    const taskId = parseAgentRef(line.slice("/discard".length));
    if (!taskId) {
      await sendCard(makeSystemCard("Usage", "/discard <taskId>"));
      return true;
    }
    try {
      const result = await supervisor.discardWorktree(taskId);
      if (result.ok) {
        recordEvalFeedbackSafe(
          memory,
          {
            category: "worker_first_pass",
            signalType: "worktree_discard",
            ...(ctx.sessionKey !== undefined ? { sourceSessionId: ctx.sessionKey } : {}),
            input: `Discarded worktree for task ${taskId}`,
          },
          ctx.log,
        );
      }
      await sendCard(formatDiscardResultCard(result));
    } catch (err) {
      await sendCard(
        makeSystemCard("Worktree Discard Failed", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  return false;
}
