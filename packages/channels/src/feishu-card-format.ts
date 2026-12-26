import { type LayeredCard, parseAgentRef, type TelemetrySummary } from "@pa/protocol";
import {
  FEISHU_HEADER_TEMPLATES,
  MAX_FEISHU_CARD_BODY_BYTES,
  MAX_FEISHU_OUTBOUND_IMAGES,
} from "./feishu-constants.js";
import type { FeishuCardFormatOptions } from "./feishu-types.js";

function formatTelemetryDuration(durationMs: number): string {
  const safeMs = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  if (safeMs < 1000) {
    return `${Math.round(safeMs)}ms`;
  }
  const totalSeconds = Math.round(safeMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
}

function formatCompactTokens(value: number): string {
  const safe = Math.max(0, Number.isFinite(value) ? value : 0);
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1)}M`;
  }
  if (safe >= 1_000) {
    return safe >= 10_000 ? `${Math.round(safe / 1_000)}k` : `${(safe / 1_000).toFixed(1)}k`;
  }
  return `${Math.round(safe)}`;
}

function formatShortTaskTag(taskId: string): string {
  const cleaned = parseAgentRef(taskId);
  if (!cleaned) {
    return "";
  }
  const segments = cleaned.split("-").filter(Boolean);
  const tail = segments.length > 1 ? (segments[segments.length - 1] ?? cleaned) : cleaned;
  const suffix = tail.length > 8 ? tail.slice(-6) : tail;
  return `#${suffix}`;
}

/**
 * Formats a compact gray-text telemetry footer for Feishu interactive card `note` elements.
 * Example: `53s · gemini-4-hydrogen (medium) · ↑164k ↓2.0k · ctx 156k/1.0M · tools 5 · #f77`
 * Automatically omits missing optional fields.
 */
export function formatTelemetryFooter(telemetry: TelemetrySummary, taskId?: string): string {
  const parts: string[] = [];

  if (typeof telemetry.durationMs === "number" && Number.isFinite(telemetry.durationMs)) {
    parts.push(formatTelemetryDuration(telemetry.durationMs));
  }

  const model = telemetry.model?.trim();
  const thinking = telemetry.thinkingLevel?.trim();
  if (model && thinking) {
    parts.push(`${model} (${thinking})`);
  } else if (model) {
    parts.push(model);
  } else if (thinking) {
    parts.push(`(${thinking})`);
  }

  const tokenParts: string[] = [];
  if (typeof telemetry.inputTokens === "number" && Number.isFinite(telemetry.inputTokens)) {
    tokenParts.push(`↑${formatCompactTokens(telemetry.inputTokens)}`);
  }
  if (typeof telemetry.outputTokens === "number" && Number.isFinite(telemetry.outputTokens)) {
    tokenParts.push(`↓${formatCompactTokens(telemetry.outputTokens)}`);
  }
  if (tokenParts.length > 0) {
    parts.push(tokenParts.join(" "));
  }

  if (typeof telemetry.contextTokens === "number" && Number.isFinite(telemetry.contextTokens)) {
    if (
      typeof telemetry.contextWindow === "number" &&
      Number.isFinite(telemetry.contextWindow) &&
      telemetry.contextWindow > 0
    ) {
      parts.push(
        `ctx ${formatCompactTokens(telemetry.contextTokens)}/${formatCompactTokens(telemetry.contextWindow)}`,
      );
    } else {
      parts.push(`ctx ${formatCompactTokens(telemetry.contextTokens)}`);
    }
  }

  if (typeof telemetry.toolCalls === "number" && Number.isFinite(telemetry.toolCalls)) {
    parts.push(`tools ${telemetry.toolCalls}`);
  }

  if (taskId) {
    const tag = formatShortTaskTag(taskId);
    if (tag) {
      parts.push(tag);
    }
  }

  return parts.join(" · ");
}

/**
 * Strips raw Markdown syntax that Feishu plain `text` messages do not render.
 */
export function formatFeishuPlainText(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inCodeBlock = false;

  for (const rawLine of lines) {
    if (rawLine.trimStart().startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) {
      out.push(rawLine);
      continue;
    }

    let line = rawLine;
    // Strip heading markers (# / ## / ### ...)
    line = line.replace(/^\s{0,3}#{1,6}\s+/, "");
    // Convert markdown bullets (- / *) to clean dot bullets
    line = line.replace(/^(\s*)[-*]\s+/, "$1• ");
    // Strip inline bold/code markers while preserving inner text
    line = line.replace(/\*\*([^*]+)\*\*/g, "$1");
    line = line.replace(/__([^_]+)__/g, "$1");
    line = line.replace(/`([^`]+)`/g, "$1");
    out.push(line);
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitGfmTableRow(line: string): string[] | null {
  if (!line.includes("|")) {
    return null;
  }
  const trimmed = line.trim();
  const rawCells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      rawCells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  rawCells.push(current.trim());
  if (trimmed.startsWith("|") && rawCells[0] === "") {
    rawCells.shift();
  }
  if (trimmed.endsWith("|") && rawCells[rawCells.length - 1] === "") {
    rawCells.pop();
  }
  return rawCells.length > 0 ? rawCells : null;
}

function isGfmTableSeparatorRow(line: string, expectedCols: number): boolean {
  const cells = splitGfmTableRow(line);
  if (!cells || cells.length !== expectedCols) {
    return false;
  }
  return cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function formatGfmTableAsBullets(headers: string[], dataRows: string[][]): string[] {
  if (dataRows.length === 0) {
    const headerSummary = headers
      .filter((h) => h.length > 0)
      .map((h) => `**${h}**`)
      .join(" · ");
    return headerSummary.length > 0 ? [`- ${headerSummary}`] : [];
  }
  const out: string[] = [];
  for (const row of dataRows) {
    const colCount = Math.max(headers.length, row.length);
    const pairs: string[] = [];
    for (let c = 0; c < colCount; c += 1) {
      const key = headers[c] ?? "";
      const val = row[c] ?? "";
      if (key && val) {
        pairs.push(`**${key}**: ${val}`);
      } else if (key) {
        pairs.push(`**${key}**: -`);
      } else if (val) {
        pairs.push(val);
      }
    }
    if (pairs.length > 0) {
      out.push(`- ${pairs.join(" · ")}`);
    }
  }
  return out;
}

/**
 * Converts Markdown headings and GFM tables unsupported by Feishu interactive
 * card v1 markdown into bold/bullet lines so card content renders cleanly.
 */
export function sanitizeFeishuCardMarkdown(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inCodeBlock = false;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    if (rawLine.trimStart().startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      out.push(rawLine);
      continue;
    }
    if (inCodeBlock) {
      out.push(rawLine);
      continue;
    }

    const nextLine = lines[i + 1];
    if (nextLine !== undefined) {
      const headerCells = splitGfmTableRow(rawLine);
      if (headerCells && isGfmTableSeparatorRow(nextLine, headerCells.length)) {
        const dataRows: string[][] = [];
        let j = i + 2;
        while (j < lines.length) {
          const rowLine = lines[j] ?? "";
          if (rowLine.trim().length === 0 || rowLine.trimStart().startsWith("```")) {
            break;
          }
          const cells = splitGfmTableRow(rowLine);
          if (!cells) {
            break;
          }
          dataRows.push(cells);
          j += 1;
        }
        out.push(...formatGfmTableAsBullets(headerCells, dataRows));
        i = j - 1;
        continue;
      }
    }

    const headingMatch = rawLine.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch?.[1]) {
      out.push(`**${headingMatch[1]}**`);
      continue;
    }
    out.push(rawLine);
  }

  return out.join("\n").trim();
}

function splitLineByUtf8CodePoints(line: string, maxBytes: number): string[] {
  const limit = Math.max(1, maxBytes);
  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (current.length > 0 && currentBytes + chBytes > limit) {
      parts.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0 || parts.length === 0) {
    parts.push(current);
  }
  return parts;
}

/**
 * Splits a card body into UTF-8-safe chunks not exceeding `maxBytes`, preferring
 * paragraph and line boundaries, preserving multi-byte UTF-8 characters, and
 * closing/reopening fenced code blocks across chunk boundaries.
 */
export function splitFeishuCardBody(body: string, maxBytes = MAX_FEISHU_CARD_BODY_BYTES): string[] {
  const normalized = body.replace(/\r\n/g, "\n");
  if (Buffer.byteLength(normalized, "utf8") <= maxBytes) {
    return [normalized];
  }

  const lines = normalized.split("\n");
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let currentBytes = 0;
  let openFence: string | null = null;
  const closingFenceBytes = Buffer.byteLength("\n```", "utf8");

  const flushChunk = (closeOpenFence: boolean): void => {
    if (currentLines.length === 0) {
      return;
    }
    const content =
      closeOpenFence && openFence !== null
        ? [...currentLines, "```"].join("\n")
        : currentLines.join("\n");
    chunks.push(content);
    if (closeOpenFence && openFence !== null) {
      currentLines = [openFence];
      currentBytes = Buffer.byteLength(openFence, "utf8");
    } else {
      currentLines = [];
      currentBytes = 0;
    }
  };

  const findPreferredParagraphBreak = (): number => {
    if (openFence !== null || currentLines.length < 3) {
      return -1;
    }
    const minIndex = Math.floor(currentLines.length * 0.4);
    for (let k = currentLines.length - 1; k >= minIndex; k -= 1) {
      if ((currentLines[k] ?? "").trim().length === 0) {
        return k;
      }
    }
    return -1;
  };

  for (const line of lines) {
    const trimmedStart = line.trimStart();
    const isFenceLine = trimmedStart.startsWith("```");
    const lineBytes = Buffer.byteLength(line, "utf8");
    const nextFence = isFenceLine ? (openFence === null ? trimmedStart : null) : openFence;
    const reserve = nextFence !== null ? closingFenceBytes : 0;
    const sepBytes = currentLines.length > 0 ? 1 : 0;

    if (currentLines.length > 0 && currentBytes + sepBytes + lineBytes + reserve > maxBytes) {
      // Avoid leaving a bare opening fence at the end of a chunk.
      if (openFence !== null && currentLines.length === 1 && currentLines[0] === openFence) {
        // Fall through to split this oversized line inside the open fence.
      } else if (
        openFence !== null &&
        currentLines[currentLines.length - 1] === openFence &&
        currentLines.length > 1
      ) {
        const savedFence: string = openFence;
        const reopened: string = currentLines.pop() ?? savedFence;
        openFence = null;
        flushChunk(false);
        openFence = reopened;
        currentLines = [reopened];
        currentBytes = Buffer.byteLength(reopened, "utf8");
      } else {
        const breakIdx = findPreferredParagraphBreak();
        if (breakIdx >= 0) {
          const head = currentLines.slice(0, breakIdx);
          const tail = currentLines.slice(breakIdx + 1);
          if (head.length > 0) {
            chunks.push(head.join("\n"));
          }
          currentLines = tail;
          currentBytes = tail.length > 0 ? Buffer.byteLength(tail.join("\n"), "utf8") : 0;
        } else {
          flushChunk(openFence !== null);
        }
      }
    }

    const updatedSepBytes = currentLines.length > 0 ? 1 : 0;
    if (
      currentBytes + updatedSepBytes + lineBytes + reserve > maxBytes &&
      !isFenceLine &&
      lineBytes > 0
    ) {
      const availableForLine = Math.max(1, maxBytes - currentBytes - updatedSepBytes - reserve);
      const freshAvailable = Math.max(
        1,
        maxBytes -
          (openFence !== null ? Buffer.byteLength(openFence, "utf8") + 1 + closingFenceBytes : 0),
      );
      const parts = splitLineByUtf8CodePoints(
        line,
        currentLines.length > 0 && availableForLine >= Math.min(16, freshAvailable)
          ? availableForLine
          : freshAvailable,
      );
      for (let p = 0; p < parts.length; p += 1) {
        const part = parts[p] ?? "";
        const partBytes = Buffer.byteLength(part, "utf8");
        const pSep = currentLines.length > 0 ? 1 : 0;
        if (
          currentLines.length > 0 &&
          !(openFence !== null && currentLines.length === 1 && currentLines[0] === openFence) &&
          currentBytes + pSep + partBytes + reserve > maxBytes
        ) {
          flushChunk(openFence !== null);
        }
        const finalSep = currentLines.length > 0 ? 1 : 0;
        currentLines.push(part);
        currentBytes += finalSep + partBytes;
      }
      continue;
    }

    currentLines.push(line);
    currentBytes += updatedSepBytes + lineBytes;
    if (isFenceLine) {
      openFence = nextFence;
    }
  }

  flushChunk(false);
  return chunks.filter((c) => c.length > 0).length > 0 ? chunks : [normalized];
}

/**
 * Formats a `LayeredCard` as a Feishu CardKit JSON 2.0 interactive card payload.
 */
export function formatFeishuInteractiveCard(
  card: LayeredCard,
  options?: FeishuCardFormatOptions,
): Record<string, unknown> {
  const statusSuffix =
    card.status && !card.title.toLowerCase().includes(card.status.toLowerCase())
      ? ` (${card.status})`
      : "";
  const titleText = `${card.title}${statusSuffix}`;

  const elements: Record<string, unknown>[] = [];
  const cleanedBody = sanitizeFeishuCardMarkdown(card.body);
  const imageNotes = (options?.imageNotes ?? []).map((n) => n.trim()).filter((n) => n.length > 0);
  const combinedBody = [cleanedBody, ...imageNotes].filter((s) => s.length > 0).join("\n\n");
  if (combinedBody.length > 0) {
    const markdownEl: Record<string, unknown> = {
      tag: "markdown",
      content: combinedBody,
    };
    if (options?.bodyElementId) {
      markdownEl.element_id = options.bodyElementId;
    } else if (options?.streamingMode) {
      markdownEl.element_id = "body_md";
    }
    elements.push(markdownEl);
  }

  if (card.collapsibleSections && card.collapsibleSections.length > 0) {
    for (const section of card.collapsibleSections) {
      const sectionBody = sanitizeFeishuCardMarkdown(section.body);
      elements.push({
        tag: "collapsible_panel",
        expanded: Boolean(section.expanded),
        header: {
          title: {
            tag: "plain_text",
            content: section.title,
          },
        },
        elements: [
          {
            tag: "markdown",
            content: sectionBody.length > 0 ? sectionBody : "…",
          },
        ],
      });
    }
  }

  if (card.images && card.images.length > 0) {
    for (const img of card.images.slice(0, MAX_FEISHU_OUTBOUND_IMAGES)) {
      if (img.imageKey) {
        elements.push({
          tag: "img",
          img_key: img.imageKey,
          alt: {
            tag: "plain_text",
            content: img.alt?.trim() || "screenshot",
          },
        });
      }
    }
  }

  if (card.actions && card.actions.length > 0) {
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "small",
      columns: card.actions.map((action) => ({
        tag: "column",
        width: "auto",
        elements: [
          {
            tag: "button",
            text: {
              tag: "plain_text",
              content: action.label,
            },
            type: "default",
            behaviors: [
              {
                type: "callback",
                value: {
                  id: action.id,
                  command: action.command,
                },
              },
            ],
          },
        ],
      })),
    });
  }

  if (card.telemetry) {
    const footer = formatTelemetryFooter(card.telemetry, card.taskId);
    if (footer.length > 0) {
      elements.push({
        tag: "markdown",
        content: `<font color='grey'>${footer}</font>`,
        text_size: "notation",
      });
    }
  }

  if (elements.length === 0) {
    const fallbackEl: Record<string, unknown> = {
      tag: "markdown",
      content: card.title.trim() || "…",
    };
    if (options?.bodyElementId) {
      fallbackEl.element_id = options.bodyElementId;
    } else if (options?.streamingMode) {
      fallbackEl.element_id = "body_md";
    }
    elements.push(fallbackEl);
  }

  return {
    schema: "2.0",
    config: {
      wide_screen_mode: true,
      ...(options?.streamingMode ? { streaming_mode: true } : {}),
    },
    header: {
      template: FEISHU_HEADER_TEMPLATES[card.kind],
      title: {
        tag: "plain_text",
        content: titleText,
      },
    },
    body: {
      elements,
    },
  };
}

export const buildFeishuInteractiveCard = formatFeishuInteractiveCard;
