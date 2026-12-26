import type { TelemetryLedgerSummary } from "@pa/memory";
import type {
  ActivityLedgerEntry,
  AutonomyLevel,
  CrystallizedSkill,
  DigestItem,
  ProceduralRecipe,
  StagedDraft,
  TelemetrySpan,
  UndoTransactionRecord,
} from "@pa/protocol";
import type { UndoTaskResult } from "@pa/supervisor";
import type { CostWindow } from "./command-args.js";
import { CronScheduler } from "./cron-scheduler.js";

export function resolveCostWindowSinceIso(window: CostWindow, now: Date = new Date()): string {
  if (window === "today") {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  }
  const days = window === "7d" ? 7 : 30;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

export interface FormatCostSummaryOptions {
  window: CostWindow;
  dailyBudgetUsd?: number;
  todaySpendUsd?: number;
}

export function formatCostSummary(
  summary: TelemetryLedgerSummary,
  options: FormatCostSummaryOptions,
): string {
  const windowLabel =
    options.window === "today"
      ? "Today (local midnight → now)"
      : options.window === "7d"
        ? "Last 7d"
        : "Last 30d";

  const lines: string[] = [
    `Window: ${windowLabel}`,
    `Total Spend: $${summary.totalCostUsd.toFixed(4)}`,
  ];

  if (options.dailyBudgetUsd !== undefined && options.dailyBudgetUsd > 0) {
    const spend = options.todaySpendUsd ?? (options.window === "today" ? summary.totalCostUsd : 0);
    const ratio = spend / options.dailyBudgetUsd;
    const pct = (ratio * 100).toFixed(1);
    const status = ratio >= 1 ? "EXCEEDED" : ratio >= 0.8 ? "WARN" : "OK";
    lines.push(
      `Daily Budget: $${spend.toFixed(4)} / $${options.dailyBudgetUsd.toFixed(4)} (${pct}%, ${status})`,
    );
  }

  if (summary.spanCount === 0) {
    lines.push("Spans: 0");
    lines.push("No telemetry spans recorded in this window.");
    return lines.join("\n");
  }

  lines.push(`Spans: ${summary.spanCount}`);
  lines.push(
    `Tokens: input=${summary.inputTokens}, output=${summary.outputTokens}, cacheRead=${summary.cacheReadTokens}, cacheWrite=${summary.cacheWriteTokens}, thinking=${summary.thinkingTokens}`,
  );
  lines.push(
    `KV-Cache: hitRate=${(summary.cacheHitRate * 100).toFixed(1)}% | estSavings=$${summary.estimatedCacheSavingsUsd.toFixed(4)}`,
  );

  const opEntries = Object.entries(summary.byOperation).sort(
    (a, b) => b[1].costUsd - a[1].costUsd || b[1].spanCount - a[1].spanCount,
  );
  if (opEntries.length > 0) {
    lines.push("By Operation:");
    for (const [op, b] of opEntries) {
      lines.push(
        `- ${op}: $${b.costUsd.toFixed(4)} (${b.spanCount} spans, avg ${Math.round(b.avgLatencyMs)}ms)`,
      );
    }
  }

  const modelEntries = Object.entries(summary.byModel)
    .sort((a, b) => b[1].costUsd - a[1].costUsd || b[1].spanCount - a[1].spanCount)
    .slice(0, 5);
  if (modelEntries.length > 0) {
    lines.push("Top Models:");
    for (const [model, b] of modelEntries) {
      lines.push(
        `- ${model}: $${b.costUsd.toFixed(4)} (${b.spanCount} spans, in=${b.inputTokens}, out=${b.outputTokens}, cacheRead=${b.cacheReadTokens})`,
      );
    }
  }

  return lines.join("\n");
}

export function formatTraceSpans(target: string, spans: readonly TelemetrySpan[]): string {
  if (spans.length === 0) {
    return `No telemetry spans found for "${target}".`;
  }
  const lines: string[] = [
    `Trace ${target} (${spans.length} span${spans.length === 1 ? "" : "s"}):`,
  ];
  let totalCostUsd = 0;
  for (const span of spans) {
    totalCostUsd += span.costUsd;
    const model = span.model ?? "unknown";
    const tokenParts = [
      `in=${span.inputTokens}`,
      `out=${span.outputTokens}`,
      `cr=${span.cacheReadTokens}`,
      ...(span.cacheWriteTokens > 0 ? [`cw=${span.cacheWriteTokens}`] : []),
      ...(span.thinkingTokens > 0 ? [`th=${span.thinkingTokens}`] : []),
    ];
    const prefix = span.promptPrefixSha256
      ? ` | prefix=${span.promptPrefixSha256.slice(0, 8)}`
      : "";
    lines.push(
      `- [${span.status}] ${span.operation} | ${model} | ${Math.round(span.latencyMs)}ms | ${tokenParts.join(" ")} | $${span.costUsd.toFixed(4)}${prefix}`,
    );
  }
  if (spans.length > 1) {
    lines.push(`Total Cost: $${totalCostUsd.toFixed(4)}`);
  }
  return lines.join("\n");
}

export function truncateSingleLine(text: string, maxLen = 160): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

export function formatUndoList(records: readonly UndoTransactionRecord[]): string {
  if (records.length === 0) {
    return "No undo checkpoints recorded.";
  }
  const lines: string[] = [`Undo Checkpoints (${records.length}):`];
  for (const rec of records) {
    const state = rec.revertedAt ? "reverted" : "active";
    const extra = rec.revertedAt ? ` | reverted=${rec.revertedAt}` : "";
    lines.push(
      `- [${state}] ${rec.taskId} | ${rec.txId} | ${rec.targetPath} | created=${rec.createdAt} expires=${rec.expiresAt}${extra}`,
    );
  }
  return lines.join("\n");
}

export function formatUndoResult(result: UndoTaskResult): string {
  const lines: string[] = [`Undo Task: ${result.taskId}`, `Reverted: ${result.revertedCount}`];
  if (result.revertedCount === 0 && result.errors.length === 0) {
    lines.push("No active (unreverted) undo checkpoints found for this task.");
    return lines.join("\n");
  }
  if (result.restoredPaths.length > 0) {
    lines.push("Restored Paths:");
    for (const p of result.restoredPaths) {
      lines.push(`- ${p}`);
    }
  }
  if (result.errors.length > 0) {
    lines.push("Errors:");
    for (const err of result.errors) {
      lines.push(`- ${err.targetPath} (${err.txId}): ${err.message}`);
    }
  }
  return lines.join("\n");
}

export function formatDigestItems(items: readonly DigestItem[], flushed = false): string {
  if (items.length === 0) {
    return flushed ? "No pending digest items to flush." : "No pending digest items.";
  }
  const header = flushed
    ? `Flushed Digest Briefing (${items.length} item${items.length === 1 ? "" : "s"}):`
    : `Pending Digest Queue (${items.length} item${items.length === 1 ? "" : "s"}):`;
  const lines: string[] = [header];

  const grouped = new Map<string, DigestItem[]>();
  for (const item of items) {
    let bucket = grouped.get(item.source);
    if (!bucket) {
      bucket = [];
      grouped.set(item.source, bucket);
    }
    bucket.push(item);
  }

  for (const [source, sourceItems] of grouped) {
    lines.push(`\n**${source}** (${sourceItems.length})`);
    for (const item of sourceItems) {
      const preview = truncateSingleLine(item.body, 140);
      lines.push(`- [${item.urgency}, score=${item.score.toFixed(1)}] ${item.title} — ${preview}`);
    }
  }
  return lines.join("\n");
}

export function extractSuggestedCommand(actionPayloadJson: string): string | undefined {
  try {
    const parsed = JSON.parse(actionPayloadJson) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "suggestedCommand" in parsed &&
      typeof (parsed as { suggestedCommand?: unknown }).suggestedCommand === "string"
    ) {
      const cmd = (parsed as { suggestedCommand: string }).suggestedCommand.trim();
      return cmd.length > 0 ? cmd : undefined;
    }
  } catch {
    // Ignore malformed JSON payloads.
  }
  return undefined;
}

export function formatDraftList(drafts: readonly StagedDraft[]): string {
  if (drafts.length === 0) {
    return "No pending staged drafts.";
  }
  const lines: string[] = [`Staged Drafts (${drafts.length}):`];
  for (const draft of drafts) {
    const preview = truncateSingleLine(draft.preview, 140);
    const suggestedCmd = extractSuggestedCommand(draft.actionPayloadJson);
    lines.push(
      `- [${draft.status}] ${draft.id} | ${draft.source} | ${draft.actionKind} | autonomy=${draft.autonomyLevel} | ${draft.title}`,
    );
    lines.push(`  ${preview}`);
    if (suggestedCmd) {
      lines.push(`  suggestedCommand: ${suggestedCmd}`);
    }
  }
  lines.push("Use /draft approve <id> or /draft dismiss <id> to resolve.");
  return lines.join("\n");
}

export function formatRecipeList(recipes: readonly ProceduralRecipe[]): string {
  if (recipes.length === 0) {
    return "No procedural recipes recorded.";
  }
  const lines: string[] = [`Procedural Recipes (${recipes.length}):`];
  for (const recipe of recipes) {
    const workers =
      recipe.workerKinds.length > 0 ? ` workers=[${recipe.workerKinds.join(",")}]` : "";
    const trigger = truncateSingleLine(recipe.triggerSignature, 120);
    lines.push(
      `- [${recipe.status}] ${recipe.slug} (v${recipe.version}) ok=${recipe.successCount} fail=${recipe.failureCount} steps=${recipe.steps.length}${workers} — ${trigger}`,
    );
  }
  lines.push("Use /recipes materialize <slug> to export a SKILL.md file.");
  return lines.join("\n");
}

export function formatSkillList(skills: readonly CrystallizedSkill[]): string {
  if (skills.length === 0) {
    return "No crystallized skills recorded.";
  }
  const lines: string[] = [`Crystallized Skills (${skills.length}):`];
  for (const skill of skills) {
    const lastUsed = skill.lastUsedAt ? `, last=${skill.lastUsedAt}` : "";
    const desc = truncateSingleLine(skill.description, 120);
    lines.push(
      `- [${skill.status}] ${skill.slug} (replays=${skill.verifiedReplayCount}, uses=${skill.usageCount}${lastUsed}) — ${desc}`,
    );
  }
  lines.push("Use /evo approve <slug> or /evo disable <slug> to update status.");
  return lines.join("\n");
}

export interface MissionStatusInput {
  missionUrl?: string;
  muteUntil?: string | null;
  autonomy: Array<{ capability: string; level: AutonomyLevel }>;
  activity: ActivityLedgerEntry[];
  todaySpendUsd?: number;
  cacheHitRate?: number;
  pendingDraftCount?: number;
}

export function formatMissionStatus(input: MissionStatusInput): string {
  const lines: string[] = [];
  if (input.missionUrl) {
    lines.push(`Mission Control: ${input.missionUrl}`);
  }
  lines.push(
    input.muteUntil
      ? `Notifications: muted until ${input.muteUntil}`
      : "Notifications: active (unmuted)",
  );
  if (input.pendingDraftCount !== undefined) {
    lines.push(`Pending Drafts: ${input.pendingDraftCount}`);
  }
  if (input.todaySpendUsd !== undefined || input.cacheHitRate !== undefined) {
    const parts: string[] = [];
    if (input.todaySpendUsd !== undefined) {
      parts.push(`todaySpend=$${input.todaySpendUsd.toFixed(4)}`);
    }
    if (input.cacheHitRate !== undefined) {
      parts.push(`cacheHitRate=${(input.cacheHitRate * 100).toFixed(1)}%`);
    }
    lines.push(`Telemetry: ${parts.join(" | ")}`);
  }

  if (input.autonomy.length === 0) {
    lines.push("Autonomy: (default: assist)");
  } else {
    lines.push("Autonomy:");
    for (const item of input.autonomy) {
      lines.push(`- ${item.capability}: ${item.level}`);
    }
  }

  if (input.activity.length === 0) {
    lines.push("Recent Activity: none");
  } else {
    lines.push(`Recent Activity (${input.activity.length}):`);
    for (const entry of input.activity.slice(0, 10)) {
      const rationale = truncateSingleLine(entry.rationale, 120);
      lines.push(
        `- [${entry.autonomyLevel}] ${entry.trigger} -> ${entry.decision} | ${rationale} (${entry.createdAt})`,
      );
    }
  }

  return lines.join("\n");
}

export function formatCronJobsBody(cronScheduler: CronScheduler): string {
  const jobs = cronScheduler.listJobs();
  if (jobs.length === 0) {
    return "No cron jobs scheduled.";
  }
  return jobs
    .map(
      (job) =>
        `${job.name} [${job.actionKind}] expr="${job.scheduleExpr}" enabled=${job.enabled} next=${job.nextRunAt ?? "none"} last=${job.lastStatus ?? "never"}`,
    )
    .join("\n");
}
