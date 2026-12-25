import { createHash } from "node:crypto";
import {
  type DreamPatch,
  type L2RollingRecap,
  type SystemPromptBudgetReport,
  SystemPromptBudgetReportSchema,
  type TopicEntry,
} from "@pa/protocol";
import type { L0CoreResult } from "./l0-static-core.js";
import { computeHalfLifeDecay, type NarrativeEntry, type StateSlot } from "./l1-right-brain.js";

export const SYSTEM_PROMPT_TOTAL_MAX_BYTES = 16_384;
export const ZONE_A_L0_MAX_BYTES = 8_192;
export const ZONE_B_DREAM_MAX_BYTES = 4_096;
export const ZONE_B_SLOTS_MAX_BYTES = 1_536;
export const ZONE_B_MAX_SLOTS = 24;
export const ZONE_B_TOPICS_MAX_BYTES = 1_536;
export const ZONE_B_MAX_TOPICS = 32;
export const ZONE_B_RECAP_MAX_BYTES = 1_024;
export const ZONE_B_MAX_NARRATIVES = 6;
export const ZONE_C_RUNTIME_MAX_BYTES = 4_096;

export const DREAM_SLOT_VALUE_MAX_BYTES = 160;
export const DREAM_TOPIC_SUMMARY_MAX_BYTES = 200;

export type SystemPromptZone = "ZONE_A" | "ZONE_B" | "ZONE_C" | "TOTAL";

export class SystemPromptBudgetError extends Error {
  readonly zone: SystemPromptZone;
  readonly bytes: number;
  readonly maxBytes: number;

  constructor(zone: SystemPromptZone, bytes: number, maxBytes: number, message?: string) {
    super(
      message ?? `System prompt ${zone} exceeds ${maxBytes}-byte UTF-8 budget (got ${bytes} bytes)`,
    );
    this.name = "SystemPromptBudgetError";
    this.zone = zone;
    this.bytes = bytes;
    this.maxBytes = maxBytes;
  }
}

export class SystemPromptIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SystemPromptIntegrityError";
  }
}

const FORBIDDEN_MARKER_PATTERNS: readonly RegExp[] = [
  /<\s*\/?\s*system\s*>/i,
  /^##\s*L0\b/im,
  /##\s*L0\b/i,
  /ignore\s+previous/i,
  /system\s+override/i,
  /\[system\]/i,
  /<\|im_start\|>/i,
  /<\|im_end\|>/i,
];

export function containsForbiddenPromptMarker(value: string): boolean {
  if (value.includes("\u0000")) {
    return true;
  }
  return FORBIDDEN_MARKER_PATTERNS.some((pattern) => pattern.test(value));
}

function assertSafeField(label: string, value: string): void {
  if (containsForbiddenPromptMarker(value)) {
    throw new SystemPromptIntegrityError(`Forbidden prompt marker detected in ${label}`);
  }
}

export function assertSafeDreamPatch(patch: DreamPatch): void {
  for (const slot of patch.upsertSlots) {
    assertSafeField(`slot(${slot.key}).key`, slot.key);
    assertSafeField(`slot(${slot.key}).value`, slot.value);
    if (slot.reason !== undefined) {
      assertSafeField(`slot(${slot.key}).reason`, slot.reason);
    }
    const valueBytes = Buffer.byteLength(slot.value, "utf8");
    if (valueBytes > DREAM_SLOT_VALUE_MAX_BYTES) {
      throw new SystemPromptBudgetError(
        "ZONE_B",
        valueBytes,
        DREAM_SLOT_VALUE_MAX_BYTES,
        `Dream patch slot "${slot.key}" value exceeds ${DREAM_SLOT_VALUE_MAX_BYTES} UTF-8 bytes (${valueBytes})`,
      );
    }
  }

  for (const key of patch.deleteSlots) {
    assertSafeField("deleteSlots", key);
  }

  for (const topic of patch.upsertTopics) {
    assertSafeField(`topic(${topic.slug}).slug`, topic.slug);
    assertSafeField(`topic(${topic.slug}).title`, topic.title);
    assertSafeField(`topic(${topic.slug}).summary`, topic.summary);
    const summaryBytes = Buffer.byteLength(topic.summary, "utf8");
    if (summaryBytes > DREAM_TOPIC_SUMMARY_MAX_BYTES) {
      throw new SystemPromptBudgetError(
        "ZONE_B",
        summaryBytes,
        DREAM_TOPIC_SUMMARY_MAX_BYTES,
        `Dream patch topic "${topic.slug}" summary exceeds ${DREAM_TOPIC_SUMMARY_MAX_BYTES} UTF-8 bytes (${summaryBytes})`,
      );
    }
    for (const synonym of topic.synonyms) {
      assertSafeField(`topic(${topic.slug}).synonym`, synonym);
    }
    for (const ref of topic.ledgerRefs) {
      assertSafeField(`topic(${topic.slug}).ledgerRef`, ref);
    }
  }

  for (const slug of patch.archiveTopics) {
    assertSafeField("archiveTopics", slug);
  }

  for (const proposal of patch.l0Proposals) {
    assertSafeField(`l0Proposal(${proposal.targetFile}).rationale`, proposal.rationale);
    assertSafeField(
      `l0Proposal(${proposal.targetFile}).proposedAddition`,
      proposal.proposedAddition,
    );
  }
}

export function truncateUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || input.length === 0) {
    return "";
  }
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return input;
  }

  let end = 0;
  let usedBytes = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (usedBytes + chBytes > maxBytes) {
      break;
    }
    usedBytes += chBytes;
    end += ch.length;
  }
  return input.slice(0, end);
}

export interface RenderDreamedZoneBInput {
  slots: StateSlot[];
  topics: TopicEntry[];
  latestRecap: L2RollingRecap | null;
  narratives: NarrativeEntry[];
  now?: Date;
}

export interface RenderDreamedZoneBResult {
  text: string;
  bytes: number;
  evictedCount: number;
}

function formatSlotsSection(slots: StateSlot[]): string {
  if (slots.length === 0) {
    return "";
  }
  const sortedForDisplay = [...slots].sort((a, b) => a.key.localeCompare(b.key));
  const lines = sortedForDisplay.map((s) => `- ${s.key}: ${s.value}`);
  return `### State Slots\n${lines.join("\n")}`;
}

function formatTopicsSection(topics: TopicEntry[]): string {
  if (topics.length === 0) {
    return "";
  }
  const lines = topics.map((t) => {
    const refs = t.ledgerRefs.length > 0 ? ` (refs: ${t.ledgerRefs.join(", ")})` : "";
    return `- [${t.slug}] ${t.title}: ${t.summary}${refs}`;
  });
  return `### Topic Index\n${lines.join("\n")}`;
}

function buildRecapLines(recap: L2RollingRecap, compactionLevel: number): string[] {
  if (compactionLevel >= 5) {
    return [];
  }
  const lines: string[] = [];
  if (compactionLevel < 4) {
    lines.push(`- Goal: ${recap.goal}`);
    lines.push(`- State: ${recap.state}`);
  } else {
    const compactGoal = truncateUtf8(recap.goal, 120);
    const compactState = truncateUtf8(recap.state, 120);
    lines.push(`- Goal: ${compactGoal}`);
    lines.push(`- State: ${compactState}`);
  }
  if (compactionLevel < 3 && recap.decisions.length > 0) {
    lines.push(`- Decisions: ${recap.decisions.join("; ")}`);
  }
  if (compactionLevel < 2 && recap.next.length > 0) {
    lines.push(`- Next: ${recap.next.join("; ")}`);
  }
  if (compactionLevel < 2 && recap.deadEnds && recap.deadEnds.length > 0) {
    const shown = compactionLevel === 0 ? recap.deadEnds : recap.deadEnds.slice(0, 2);
    lines.push(`- DeadEnds: ${shown.join("; ")}`);
  }
  if (compactionLevel < 1) {
    if (recap.risks.length > 0) {
      lines.push(`- Risks: ${recap.risks.join("; ")}`);
    }
    if (recap.artifacts.length > 0) {
      lines.push(`- Artifacts: ${recap.artifacts.join("; ")}`);
    }
  }
  return lines;
}

function formatRecapAndNarrativesSection(
  recap: L2RollingRecap | null,
  compactionLevel: number,
  narratives: NarrativeEntry[],
): string {
  const parts: string[] = [];
  if (recap) {
    const recapLines = buildRecapLines(recap, compactionLevel);
    if (recapLines.length > 0) {
      parts.push(`### Latest Recap\n${recapLines.join("\n")}`);
    }
  }
  if (narratives.length > 0) {
    const nLines = narratives.map((n) => `- [${n.createdAt}] ${n.content}`);
    parts.push(`### Recent Narratives\n${nLines.join("\n")}`);
  }
  return parts.join("\n\n");
}

function assembleZoneBText(
  slotsText: string,
  topicsText: string,
  recapNarrativesText: string,
): string {
  const sections = [slotsText, topicsText, recapNarrativesText].filter((s) => s.length > 0);
  if (sections.length === 0) {
    return "## Dreamed Memory (Zone B)\n(empty)";
  }
  return `## Dreamed Memory (Zone B)\n\n${sections.join("\n\n")}`;
}

export function renderDreamedZoneB(input: RenderDreamedZoneBInput): RenderDreamedZoneBResult {
  const now = input.now ?? new Date();
  let evictedCount = 0;

  // 1. Slots: keep newest up to ZONE_B_MAX_SLOTS, evict oldest first if over 1536B
  const slotsNewestFirst = [...input.slots].sort((a, b) => {
    const cmpDate = b.updatedAt.localeCompare(a.updatedAt);
    if (cmpDate !== 0) return cmpDate;
    if (b.version !== a.version) return b.version - a.version;
    return a.key.localeCompare(b.key);
  });
  const activeSlots = slotsNewestFirst.slice(0, ZONE_B_MAX_SLOTS);
  evictedCount += Math.max(0, slotsNewestFirst.length - activeSlots.length);

  while (
    activeSlots.length > 0 &&
    Buffer.byteLength(formatSlotsSection(activeSlots), "utf8") > ZONE_B_SLOTS_MAX_BYTES
  ) {
    activeSlots.pop();
    evictedCount++;
  }

  // 2. Topics: active only, highest weight / newest first, up to 32, <= 1536B
  const activeOnlyTopics = input.topics.filter((t) => t.status === "active");
  const topicsBestFirst = [...activeOnlyTopics].sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight;
    const cmpDate = b.updatedAt.localeCompare(a.updatedAt);
    if (cmpDate !== 0) return cmpDate;
    return a.slug.localeCompare(b.slug);
  });
  const keptTopics = topicsBestFirst.slice(0, ZONE_B_MAX_TOPICS);
  evictedCount += Math.max(0, topicsBestFirst.length - keptTopics.length);

  while (
    keptTopics.length > 0 &&
    Buffer.byteLength(formatTopicsSection(keptTopics), "utf8") > ZONE_B_TOPICS_MAX_BYTES
  ) {
    keptTopics.pop();
    evictedCount++;
  }

  // 3. Recap + Narratives: max 6 narratives ranked by half-life decay * importance, <= 1024B
  const scoredNarratives = [...input.narratives]
    .map((n) => ({
      entry: n,
      score: computeHalfLifeDecay(n.createdAt, now) * n.importance,
    }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const cmpDate = b.entry.createdAt.localeCompare(a.entry.createdAt);
      if (cmpDate !== 0) return cmpDate;
      return a.entry.id.localeCompare(b.entry.id);
    });

  const keptNarratives = scoredNarratives.slice(0, ZONE_B_MAX_NARRATIVES).map((item) => item.entry);
  evictedCount += Math.max(0, scoredNarratives.length - keptNarratives.length);

  let recapCompactionLevel = 0;
  while (
    Buffer.byteLength(
      formatRecapAndNarrativesSection(input.latestRecap, recapCompactionLevel, keptNarratives),
      "utf8",
    ) > ZONE_B_RECAP_MAX_BYTES
  ) {
    if (keptNarratives.length > 0) {
      keptNarratives.pop();
      evictedCount++;
    } else if (input.latestRecap && recapCompactionLevel < 5) {
      recapCompactionLevel++;
    } else {
      break;
    }
  }

  // 4. Overall Zone B 4096B budget enforcement:
  //    Eviction order: lowest half-life narratives -> oldest/lowest-weight topics -> oldest slots -> compact recap lines
  const buildText = () =>
    assembleZoneBText(
      formatSlotsSection(activeSlots),
      formatTopicsSection(keptTopics),
      formatRecapAndNarrativesSection(input.latestRecap, recapCompactionLevel, keptNarratives),
    );

  let text = buildText();
  while (Buffer.byteLength(text, "utf8") > ZONE_B_DREAM_MAX_BYTES) {
    if (keptNarratives.length > 0) {
      keptNarratives.pop();
      evictedCount++;
    } else if (keptTopics.length > 0) {
      keptTopics.pop();
      evictedCount++;
    } else if (activeSlots.length > 0) {
      activeSlots.pop();
      evictedCount++;
    } else if (input.latestRecap && recapCompactionLevel < 5) {
      recapCompactionLevel++;
    } else {
      text = truncateUtf8(text, ZONE_B_DREAM_MAX_BYTES);
      break;
    }
    text = buildText();
  }

  const bytes = Buffer.byteLength(text, "utf8");
  return {
    text,
    bytes,
    evictedCount,
  };
}

export interface BoundRuntimeSkeletonResult {
  text: string;
  bytes: number;
  truncated: boolean;
}

export function boundRuntimeSkeleton(
  raw: string,
  maxBytes: number = ZONE_C_RUNTIME_MAX_BYTES,
): BoundRuntimeSkeletonResult {
  const rawBytes = Buffer.byteLength(raw, "utf8");
  if (rawBytes <= maxBytes) {
    return {
      text: raw,
      bytes: rawBytes,
      truncated: false,
    };
  }

  const marker = `\n[runtime skeleton bounded to ${maxBytes}B]`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes) {
    const clipped = truncateUtf8(marker, maxBytes);
    return {
      text: clipped,
      bytes: Buffer.byteLength(clipped, "utf8"),
      truncated: true,
    };
  }

  const prefix = truncateUtf8(raw, maxBytes - markerBytes);
  const text = `${prefix}${marker}`;
  return {
    text,
    bytes: Buffer.byteLength(text, "utf8"),
    truncated: true,
  };
}

export interface AssembleSystemPromptInput {
  l0: L0CoreResult;
  zoneB: RenderDreamedZoneBResult;
  runtimeSkeleton: string;
  maxTotalBytes?: number;
}

export interface AssembleSystemPromptResult {
  text: string;
  report: SystemPromptBudgetReport;
}

export function assembleSystemPrompt(input: AssembleSystemPromptInput): AssembleSystemPromptResult {
  const maxTotalBytes = input.maxTotalBytes ?? SYSTEM_PROMPT_TOTAL_MAX_BYTES;
  const actualL0Bytes = Buffer.byteLength(input.l0.text, "utf8");
  const actualL0Sha = createHash("sha256").update(input.l0.text, "utf8").digest("hex");

  if (actualL0Sha !== input.l0.sha256 || actualL0Bytes !== input.l0.bytes) {
    throw new SystemPromptIntegrityError(
      "L0 static core SHA-256 or byte count mismatch; refusing to assemble system prompt",
    );
  }
  if (actualL0Bytes > ZONE_A_L0_MAX_BYTES) {
    throw new SystemPromptIntegrityError(
      `L0 static core exceeds ${ZONE_A_L0_MAX_BYTES}-byte Zone A budget (${actualL0Bytes} bytes)`,
    );
  }

  if (input.zoneB.bytes > ZONE_B_DREAM_MAX_BYTES) {
    throw new SystemPromptBudgetError("ZONE_B", input.zoneB.bytes, ZONE_B_DREAM_MAX_BYTES);
  }

  const zoneCBytes = Buffer.byteLength(input.runtimeSkeleton, "utf8");
  if (zoneCBytes > ZONE_C_RUNTIME_MAX_BYTES) {
    throw new SystemPromptBudgetError("ZONE_C", zoneCBytes, ZONE_C_RUNTIME_MAX_BYTES);
  }

  const text = [input.l0.text, input.zoneB.text, input.runtimeSkeleton]
    .filter((section) => section.length > 0)
    .join("\n\n");

  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes > maxTotalBytes) {
    throw new SystemPromptBudgetError("TOTAL", totalBytes, maxTotalBytes);
  }

  const report = SystemPromptBudgetReportSchema.parse({
    totalBytes,
    maxTotalBytes,
    zoneABytes: actualL0Bytes,
    maxZoneABytes: ZONE_A_L0_MAX_BYTES,
    zoneBBytes: input.zoneB.bytes,
    maxZoneBBytes: ZONE_B_DREAM_MAX_BYTES,
    zoneCBytes,
    maxZoneCBytes: ZONE_C_RUNTIME_MAX_BYTES,
    l0Sha256: actualL0Sha,
    evictedCount: input.zoneB.evictedCount,
  });

  return {
    text,
    report,
  };
}
