import { randomUUID } from "node:crypto";
import { type CardKind, type LayeredCard, LayeredCardSchema } from "@pa/protocol";

export function makeSystemCard(title: string, body: string): LayeredCard {
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "system",
    title,
    body,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

export interface FormatCardOptions {
  color?: boolean;
  showTimestamp?: boolean;
}

const CARD_LABEL: Record<CardKind, string> = {
  dialogue: "[Dialogue]",
  task: "[Task]",
  system: "[System]",
  memory: "[Memory Provenance]",
};

const ANSI_RESET = "\x1b[0m";
const CARD_COLOR: Record<CardKind, string> = {
  dialogue: "\x1b[36m", // cyan
  task: "\x1b[33m", // yellow
  system: "\x1b[35m", // magenta
  memory: "\x1b[32m", // green
};

function colorize(text: string, kind: CardKind, enabled: boolean): string {
  if (!enabled) return text;
  return `${CARD_COLOR[kind]}${text}${ANSI_RESET}`;
}

export function formatLayeredCard(card: LayeredCard, options: FormatCardOptions = {}): string {
  const color = options.color ?? false;
  const showTimestamp = options.showTimestamp ?? false;
  const tag = colorize(CARD_LABEL[card.kind], card.kind, color);

  const metaParts: string[] = [];
  if (card.taskId) {
    metaParts.push(`task=${card.taskId}`);
  }
  if (card.status) {
    metaParts.push(`status=${card.status}`);
  }
  if (showTimestamp) {
    metaParts.push(card.createdAt);
  }

  const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
  const lines: string[] = [`${tag} ${card.title}${metaSuffix}`];

  if (card.body.trim().length > 0) {
    for (const line of card.body.split("\n")) {
      lines.push(`  ${line}`);
    }
  }

  if (card.provenance.length > 0) {
    lines.push("  Provenance:");
    for (const p of card.provenance) {
      const scoreText = typeof p.score === "number" ? `, score=${p.score.toFixed(3)}` : "";
      lines.push(`    - [${p.layer}] ${p.label} (ref=${p.refId}${scoreText})`);
    }
  }

  if (card.actions && card.actions.length > 0) {
    lines.push("  Actions:");
    for (const action of card.actions) {
      lines.push(`    - ${action.label}: ${action.command}`);
    }
  }

  return lines.join("\n");
}

export function formatLayeredCards(cards: LayeredCard[], options: FormatCardOptions = {}): string {
  return cards.map((card) => formatLayeredCard(card, options)).join("\n\n");
}
