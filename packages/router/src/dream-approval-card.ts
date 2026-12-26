import { randomUUID } from "node:crypto";
import type { DreamDiffSummary } from "@pa/memory";
import {
  type CardAction,
  type DreamRunRecord,
  type L0Proposal,
  type LayeredCard,
  LayeredCardSchema,
} from "@pa/protocol";

export interface FormatDreamApprovalCardInput {
  record: DreamRunRecord;
  latestDiff: DreamDiffSummary | null;
  pendingProposals: readonly L0Proposal[];
  reason?: string;
  createdAt?: string;
}

/**
 * Formats a Dreaming completion / approval card with additions, removals,
 * optional error info, and interactive CardAction commands (matching CardActionSchema).
 */
export function formatDreamApprovalCard(input: FormatDreamApprovalCardInput): LayeredCard {
  const { record, latestDiff, pendingProposals } = input;
  const now = input.createdAt ?? new Date().toISOString();
  const patch = latestDiff?.patch ?? null;
  const zoneBBytes = latestDiff?.zoneBBytes ?? record.zoneBBytes;
  const headerParts = [`状态: ${record.status}`, `日期: ${record.runDate}`];
  if (typeof zoneBBytes === "number") {
    headerParts.push(`Zone B: ${zoneBBytes} B`);
  }
  if (input.reason) {
    headerParts.push(`原因: ${input.reason}`);
  }
  const lines: string[] = [headerParts.join(" · ")];

  const slotUpdates = patch?.upsertSlots ?? [];
  const topicUpdates = patch?.upsertTopics ?? [];
  const patchL0Proposals = patch?.l0Proposals ?? [];
  const deleteSlots = patch?.deleteSlots ?? [];
  const archiveTopics = patch?.archiveTopics ?? [];
  const pruneNarrativeIds = patch?.pruneNarrativeIds ?? [];

  const hasAdditions =
    slotUpdates.length > 0 ||
    topicUpdates.length > 0 ||
    pendingProposals.length > 0 ||
    patchL0Proposals.length > 0;
  const hasRemovals =
    deleteSlots.length > 0 || archiveTopics.length > 0 || pruneNarrativeIds.length > 0;
  const hasAppliedChanges =
    slotUpdates.length +
      deleteSlots.length +
      topicUpdates.length +
      archiveTopics.length +
      pruneNarrativeIds.length >
    0;

  if (hasAdditions) {
    lines.push("", "➕ 加入 / 更新：");
    for (const slot of slotUpdates.slice(0, 6)) {
      lines.push(`- ${slot.key} = ${slot.value}`);
    }
    if (slotUpdates.length > 6) {
      lines.push(`- … 其余 ${slotUpdates.length - 6} 条 slot 更新`);
    }
    for (const topic of topicUpdates.slice(0, 6)) {
      const summary = topic.summary.trim().slice(0, 80);
      lines.push(`- ${topic.title || topic.slug} (${summary})`);
    }
    if (topicUpdates.length > 6) {
      lines.push(`- … 其余 ${topicUpdates.length - 6} 条 topic 更新`);
    }
    if (pendingProposals.length > 0) {
      lines.push(`待审批 L0 提议: ${pendingProposals.length} 条`);
      for (const prop of pendingProposals.slice(0, 3)) {
        const shortRationale = prop.rationale.trim().slice(0, 120);
        lines.push(
          `- [${prop.id}] ${prop.targetFile}: ${prop.proposedAddition} (${shortRationale})`,
        );
        lines.push(`  /dream approve ${prop.id} | /dream reject ${prop.id}`);
      }
    } else if (patchL0Proposals.length > 0) {
      for (const prop of patchL0Proposals.slice(0, 3)) {
        const shortRationale = prop.rationale.trim().slice(0, 120);
        lines.push(`- ${prop.targetFile}: ${prop.proposedAddition} (${shortRationale})`);
      }
    }
  }

  if (hasRemovals) {
    lines.push("", "➖ 减少 / 清理：");
    if (deleteSlots.length > 0) {
      const shown = deleteSlots.slice(0, 6).join(", ");
      const more = deleteSlots.length > 6 ? `… (+${deleteSlots.length - 6})` : "";
      lines.push(`- 删除 slot (${deleteSlots.length}): ${shown}${more}`);
    }
    if (archiveTopics.length > 0) {
      const shown = archiveTopics.slice(0, 6).join(", ");
      const more = archiveTopics.length > 6 ? `… (+${archiveTopics.length - 6})` : "";
      lines.push(`- 归档 topic (${archiveTopics.length}): ${shown}${more}`);
    }
    if (pruneNarrativeIds.length > 0) {
      const shortIds = pruneNarrativeIds.slice(0, 5).map((id) => id.slice(0, 8));
      const more = pruneNarrativeIds.length > 5 ? `… (+${pruneNarrativeIds.length - 5})` : "";
      lines.push(
        `- 清理 narrative (${pruneNarrativeIds.length} 条): ${shortIds.join(", ")}${more}`,
      );
    }
  }

  if (!hasAdditions && !hasRemovals && !record.error) {
    lines.push("", "本次无新增或删减项。");
  }

  if (record.error) {
    lines.push("", `错误: ${record.error}`);
  }

  const actions: CardAction[] = [];
  for (const prop of pendingProposals.slice(0, 2)) {
    actions.push(
      {
        id: `dream-approve-${prop.id.slice(0, 8)}`,
        label: `批准 L0 (${prop.id.slice(0, 6)})`,
        command: `/dream approve ${prop.id}`,
      },
      {
        id: `dream-reject-${prop.id.slice(0, 8)}`,
        label: `拒绝 L0 (${prop.id.slice(0, 6)})`,
        command: `/dream reject ${prop.id}`,
      },
    );
  }
  if (hasAppliedChanges) {
    actions.push({
      id: `dream-rollback-${record.id.slice(0, 8)}`,
      label: "回滚本次 Dreaming",
      command: "/dream rollback",
    });
  }
  actions.push({
    id: `dream-diff-${record.id.slice(0, 8)}`,
    label: "查看完整 Diff",
    command: "/dream diff",
  });

  const isFailure = Boolean(
    record.error || record.status === "failed" || record.status === "rejected",
  );
  const title = isFailure
    ? `Dreaming ${record.status}`
    : pendingProposals.length > 0
      ? `Dreaming 审批 · 待确认 ${pendingProposals.length} 条 L0 提议`
      : "Dreaming 记忆整理报告";

  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "memory",
    title,
    body: lines.join("\n"),
    provenance: [],
    actions,
    createdAt: now,
  });
}
