import type { StateSlot } from "@pa/memory";
import type { BlockEvent } from "@pa/protocol";

const NEED_INPUT_STOPWORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "what",
  "which",
  "where",
  "when",
  "who",
  "how",
  "why",
  "should",
  "would",
  "could",
  "will",
  "shall",
  "can",
  "may",
  "might",
  "use",
  "used",
  "using",
  "set",
  "get",
  "your",
  "our",
  "their",
  "have",
  "has",
  "had",
  "not",
  "are",
  "was",
  "were",
  "been",
  "being",
  "into",
  "about",
  "over",
  "under",
  "does",
  "did",
  "done",
  "please",
  "choose",
  "select",
  "pick",
  "option",
  "options",
  "answer",
  "input",
  "need",
  "needs",
  "want",
  "wants",
  "true",
  "false",
  "yes",
  "here",
  "there",
  "then",
  "than",
  "also",
  "just",
  "only",
  "user",
  "pref",
  "prefs",
  "config",
  "setting",
  "settings",
  "app",
  "active",
  "current",
  "default",
  "value",
  "values",
  "task",
  "worker",
]);

function normalizeTextTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function normalizePhrase(text: string): string {
  return normalizeTextTokens(text).join(" ");
}

export function tokenizeMeaningful(text: string): string[] {
  return normalizeTextTokens(text).filter(
    (token) => token.length >= 3 && !NEED_INPUT_STOPWORDS.has(token),
  );
}

export function matchSlotForNeedInput(
  reason: string,
  choices: string[] | undefined,
  slots: StateSlot[],
): { slot: StateSlot; answer: string } | null {
  if (slots.length === 0) {
    return null;
  }

  const normalizedReason = ` ${normalizePhrase(reason)} `;
  const meaningfulReasonTokens = new Set(tokenizeMeaningful(reason));
  const choiceMap = new Map<string, string>();
  if (choices) {
    for (const choice of choices) {
      const trimmed = choice.trim();
      if (trimmed.length > 0) {
        choiceMap.set(trimmed.toLowerCase(), trimmed);
      }
    }
  }
  const hasChoices = choiceMap.size > 0;

  const candidates: Array<{ slot: StateSlot; answer: string; score: number }> = [];
  for (const slot of slots) {
    const slotValueTrimmed = slot.value.trim();
    if (slotValueTrimmed.length === 0) {
      continue;
    }

    const keyTokens = normalizeTextTokens(slot.key);
    const normalizedKey = keyTokens.join(" ");
    const meaningfulKeySegments = keyTokens.filter(
      (seg) => seg.length >= 3 && !NEED_INPUT_STOPWORDS.has(seg),
    );
    const leafSegment = meaningfulKeySegments[meaningfulKeySegments.length - 1];

    const matchedChoice = choiceMap.get(slotValueTrimmed.toLowerCase());
    if (hasChoices && !matchedChoice) {
      continue;
    }

    let score = 0;
    if (normalizedKey.length >= 3 && normalizedReason.includes(` ${normalizedKey} `)) {
      score += 100;
    }
    if (matchedChoice) {
      score += 80;
    }
    for (const seg of meaningfulKeySegments) {
      if (meaningfulReasonTokens.has(seg)) {
        score += seg === leafSegment ? 30 : 20;
      }
    }

    if (score > 0) {
      candidates.push({
        slot,
        answer: matchedChoice ?? slotValueTrimmed,
        score,
      });
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => b.score - a.score);
  const [top, second] = candidates;
  if (!top) {
    return null;
  }
  if (
    second &&
    second.score === top.score &&
    second.answer.toLowerCase() !== top.answer.toLowerCase()
  ) {
    return null;
  }
  return { slot: top.slot, answer: top.answer };
}

export function formatBlockChoices(choices?: string[]): string {
  if (!choices || choices.length === 0) {
    return "";
  }
  return `\nOptions:\n${choices.map((choice, idx) => `${idx + 1}. ${choice}`).join("\n")}`;
}

export function formatNeedInputBody(event: BlockEvent): string {
  const choicesText = formatBlockChoices(event.choices);
  const replyHint = `/resume ${event.taskId} <answer> or /msg ${event.taskId} <answer>`;
  return `${event.reason}${choicesText}\nReply: ${replyHint}`;
}
