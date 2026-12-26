import type { LayeredCard } from "@pa/protocol";

const SUPPRESSED_IM_MEMORY_TITLES: ReadonlySet<string> = new Set([
  "Memory Provenance",
  "Worker Receipt Provenance",
  "已记录",
]);

export function isSuppressedImMemoryCard(card: LayeredCard): boolean {
  return card.kind === "memory" && SUPPRESSED_IM_MEMORY_TITLES.has(card.title);
}

export function isNeedInputDecisionCard(card: LayeredCard): boolean {
  return (
    Boolean(card.taskId) &&
    ((card.kind === "memory" && card.title === "Auto-Answered Worker Input") ||
      (card.kind === "task" && card.title === "Task Blocked (need_input)"))
  );
}
