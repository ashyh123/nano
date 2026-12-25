import { performance } from "node:perf_hooks";
import {
  type MemoryProvenance,
  MemoryProvenanceSchema,
  type TopicEntry,
  TopicEntrySchema,
} from "@pa/protocol";
import { sanitizeFtsQuery } from "./db.js";
import type { L1ContextGraph } from "./l1-graph.js";
import {
  computeHalfLifeDecay,
  type L1RightBrain,
  type NarrativeEntry,
  type StateSlot,
} from "./l1-right-brain.js";
import type { L3PersonalVault } from "./l3-vault.js";
import { containsForbiddenPromptMarker, truncateUtf8 } from "./system-prompt-budget.js";

export const PREFETCH_MAX_BYTES = 1_200;
export const PREFETCH_SOFT_BUDGET_MS = 40;
const PREFETCH_HEADER = "[Prefetched Context]";

export interface PredictivePrefetcherOptions {
  maxBytes?: number;
  budgetMs?: number;
  maxTopics?: number;
  maxSlots?: number;
  maxNarratives?: number;
  maxGraphEdges?: number;
  maxVaultSnippets?: number;
}

export interface PrefetchInput {
  userMessage: string;
  pinnedZoneB?: string;
  now?: Date;
}

export interface PrefetchResult {
  text: string;
  bytes: number;
  provenance: MemoryProvenance[];
  elapsedMs: number;
  skippedDuplicates: number;
  budgetExceeded: boolean;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function isSlotPinned(slot: StateSlot, normalizedPinned: string): boolean {
  if (!normalizedPinned) {
    return false;
  }
  const colonForm = normalizeWhitespace(`${slot.key}: ${slot.value}`);
  const eqForm = normalizeWhitespace(`${slot.key}=${slot.value}`);
  return normalizedPinned.includes(colonForm) || normalizedPinned.includes(eqForm);
}

function isTopicPinned(topic: TopicEntry, normalizedPinned: string): boolean {
  if (!normalizedPinned) {
    return false;
  }
  const slugTag = `[${topic.slug.toLowerCase()}]`;
  const titleSummary = normalizeWhitespace(`${topic.title}: ${topic.summary}`);
  return normalizedPinned.includes(slugTag) || normalizedPinned.includes(titleSummary);
}

function isNarrativePinned(entry: NarrativeEntry, normalizedPinned: string): boolean {
  if (!normalizedPinned) {
    return false;
  }
  const normalizedContent = normalizeWhitespace(entry.content);
  if (!normalizedContent) {
    return true;
  }
  return normalizedPinned.includes(normalizedContent);
}

function extractQueryTerms(userMessage: string): string[] {
  const cleaned = userMessage.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, " ");
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of cleaned.split(/\s+/)) {
    if (!part || part.length < 2) {
      continue;
    }
    if (!seen.has(part)) {
      seen.add(part);
      terms.push(part);
    }
    if (terms.length >= 16) {
      break;
    }
  }
  return terms;
}

function buildOrFtsQuery(userMessage: string): string {
  const safe = sanitizeFtsQuery(userMessage);
  if (!safe) {
    return "";
  }
  const quotedTokens = safe.match(/"[^"]+"/g) ?? [];
  const uniqueTokens: string[] = [];
  const seen = new Set<string>();
  for (const tok of quotedTokens) {
    const lower = tok.toLowerCase();
    if (seen.has(lower)) {
      continue;
    }
    seen.add(lower);
    uniqueTokens.push(tok);
    if (uniqueTokens.length >= 16) {
      break;
    }
  }
  return uniqueTokens.join(" OR ");
}

interface TopicFtsRow {
  id: string;
  slug: string;
  title: string;
  summary: string;
  synonyms_json: string;
  ledger_refs_json: string;
  weight: number;
  status: string;
  updated_at: string;
  created_at: string;
}

interface NarrativeFtsRow {
  id: string;
  content: string;
  tags: string;
  importance: number;
  created_at: string;
  rank: number;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function formatSafeLine(raw: string, maxLineBytes: number): string {
  const singleLine = raw.replace(/[\r\n]+/g, " ").trim();
  return truncateUtf8(singleLine, maxLineBytes);
}

/**
 * Zero-cache-break local prefetcher (pure SQLite FTS5 + slot lookup, 0 LLM calls).
 * Runs under a soft 40ms budget and packs matched context not already pinned in Zone B
 * into a <= 1200-byte UTF-8 `[Prefetched Context]` envelope.
 */
export class PredictivePrefetcher {
  private readonly maxBytes: number;
  private readonly budgetMs: number;
  private readonly maxTopics: number;
  private readonly maxSlots: number;
  private readonly maxNarratives: number;
  private readonly maxGraphEdges: number;
  private readonly maxVaultSnippets: number;

  constructor(
    private readonly l1: L1RightBrain,
    options?: PredictivePrefetcherOptions,
    private readonly graph?: L1ContextGraph,
    private readonly vault?: L3PersonalVault,
  ) {
    this.maxBytes = options?.maxBytes ?? PREFETCH_MAX_BYTES;
    this.budgetMs = options?.budgetMs ?? PREFETCH_SOFT_BUDGET_MS;
    this.maxTopics = options?.maxTopics ?? 5;
    this.maxSlots = options?.maxSlots ?? 6;
    this.maxNarratives = options?.maxNarratives ?? 4;
    this.maxGraphEdges = options?.maxGraphEdges ?? 3;
    this.maxVaultSnippets = options?.maxVaultSnippets ?? 2;
  }

  prefetch(input: PrefetchInput): PrefetchResult {
    const startMs = performance.now();
    const userMessage = input.userMessage.trim();
    if (!userMessage || this.maxBytes <= 0) {
      return {
        text: "",
        bytes: 0,
        provenance: [],
        elapsedMs: performance.now() - startMs,
        skippedDuplicates: 0,
        budgetExceeded: false,
      };
    }

    const normalizedPinned = normalizeWhitespace(input.pinnedZoneB ?? "");
    const lines: string[] = [];
    const provenance: MemoryProvenance[] = [];
    let skippedDuplicates = 0;
    let budgetExceeded = false;

    const headerBytes = Buffer.byteLength(PREFETCH_HEADER, "utf8");
    let usedBytes = headerBytes;

    const tryAppend = (lineText: string, prov: MemoryProvenance): boolean => {
      if (containsForbiddenPromptMarker(lineText)) {
        return false;
      }
      const lineBytes = 1 + Buffer.byteLength(lineText, "utf8"); // leading '\n'
      if (usedBytes + lineBytes > this.maxBytes) {
        return false;
      }
      lines.push(lineText);
      provenance.push(prov);
      usedBytes += lineBytes;
      return true;
    };

    const isOverBudget = (): boolean => performance.now() - startMs >= this.budgetMs;

    // 1. State slots lookup (fast in-SQLite scan + term substring match)
    if (!isOverBudget()) {
      const terms = extractQueryTerms(userMessage);
      if (terms.length > 0) {
        const allSlots = this.l1.slots.listSlots();
        let addedSlots = 0;
        for (const slot of allSlots) {
          if (isOverBudget()) {
            budgetExceeded = true;
            break;
          }
          if (addedSlots >= this.maxSlots) {
            break;
          }
          const haystack = `${slot.key} ${slot.value}`.toLowerCase();
          if (!terms.some((term) => haystack.includes(term))) {
            continue;
          }
          if (isSlotPinned(slot, normalizedPinned)) {
            skippedDuplicates += 1;
            continue;
          }
          const line = formatSafeLine(`- [slot] ${slot.key}: ${slot.value}`, 240);
          const prov = MemoryProvenanceSchema.parse({
            layer: "L1_SLOT",
            refId: slot.key,
            label: `${slot.key}=${slot.value}`.slice(0, 80),
            timestamp: slot.updatedAt,
          });
          if (tryAppend(line, prov)) {
            addedSlots += 1;
          } else {
            break;
          }
        }
      }
    } else {
      budgetExceeded = true;
    }

    const orFtsQuery = buildOrFtsQuery(userMessage);

    // 2. Topic index FTS5 lookup (OR-joined safe terms so multi-word prompts match relevant topics)
    if (!budgetExceeded && !isOverBudget() && orFtsQuery) {
      const topicRows = this.l1.db
        .prepare(
          `SELECT t.id, t.slug, t.title, t.summary, t.synonyms_json, t.ledger_refs_json,
                  t.weight, t.status, t.updated_at, t.created_at
           FROM l1_topic_fts
           JOIN l1_topic_index t ON t.rowid = l1_topic_fts.rowid
           WHERE l1_topic_fts MATCH ? AND t.status = 'active'
           ORDER BY bm25(l1_topic_fts) ASC, t.weight DESC, t.updated_at DESC
           LIMIT ?`,
        )
        .all(orFtsQuery, this.maxTopics) as TopicFtsRow[];

      for (const row of topicRows) {
        if (isOverBudget()) {
          budgetExceeded = true;
          break;
        }
        const topic = TopicEntrySchema.parse({
          id: row.id,
          slug: row.slug,
          title: row.title,
          summary: row.summary,
          synonyms: parseJsonStringArray(row.synonyms_json),
          ledgerRefs: parseJsonStringArray(row.ledger_refs_json),
          weight: row.weight,
          status: row.status,
          updatedAt: row.updated_at,
          createdAt: row.created_at,
        });
        if (isTopicPinned(topic, normalizedPinned)) {
          skippedDuplicates += 1;
          continue;
        }
        const line = formatSafeLine(
          `- [topic:${topic.slug}] ${topic.title}: ${topic.summary}`,
          280,
        );
        const prov = MemoryProvenanceSchema.parse({
          layer: "L1_TOPIC",
          refId: topic.slug,
          label: `${topic.title}: ${topic.summary}`.slice(0, 80),
          score: topic.weight,
          timestamp: topic.updatedAt,
        });
        if (!tryAppend(line, prov)) {
          break;
        }
      }
    } else if (!budgetExceeded && !orFtsQuery) {
      // No searchable FTS tokens
    } else if (!budgetExceeded) {
      budgetExceeded = true;
    }

    // 3. Narrative stream FTS5 lookup (OR-joined safe terms ranked by bm25 * importance * decay)
    if (!budgetExceeded && !isOverBudget() && orFtsQuery) {
      const now = input.now ?? new Date();
      const candidateLimit = Math.max(this.maxNarratives * 3, 20);
      const narrativeRows = this.l1.db
        .prepare(
          `SELECT n.id, n.content, n.tags, n.importance, n.created_at, bm25(l1_narrative_fts) AS rank
           FROM l1_narrative_fts
           JOIN l1_narrative_stream n ON n.rowid = l1_narrative_fts.rowid
           WHERE l1_narrative_fts MATCH ?
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(orFtsQuery, candidateLimit) as NarrativeFtsRow[];

      const scored = narrativeRows
        .map((row) => {
          const decay = computeHalfLifeDecay(row.created_at, now);
          const relevance = 1 + Math.max(0, -row.rank);
          return {
            entry: {
              id: row.id,
              content: row.content,
              tags: parseJsonStringArray(row.tags),
              importance: row.importance,
              createdAt: row.created_at,
            } satisfies NarrativeEntry,
            score: relevance * row.importance * decay,
          };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, this.maxNarratives);

      for (const { entry, score } of scored) {
        if (isOverBudget()) {
          budgetExceeded = true;
          break;
        }
        if (isNarrativePinned(entry, normalizedPinned)) {
          skippedDuplicates += 1;
          continue;
        }
        const line = formatSafeLine(`- [note] ${entry.content}`, 300);
        const prov = MemoryProvenanceSchema.parse({
          layer: "L1_NARRATIVE",
          refId: entry.id,
          label: entry.content.slice(0, 80),
          score,
          timestamp: entry.createdAt,
        });
        if (!tryAppend(line, prov)) {
          break;
        }
      }
    } else if (!budgetExceeded && !orFtsQuery) {
      // No searchable FTS tokens
    } else if (!budgetExceeded) {
      budgetExceeded = true;
    }

    // 4. L1 Context Graph 2-hop PPR lookup (non-fatal, strictly within remaining budget)
    if (this.graph && !budgetExceeded && !isOverBudget()) {
      try {
        const graphHits = this.graph.searchPpr(userMessage, { limit: this.maxGraphEdges });
        for (const hit of graphHits) {
          if (isOverBudget()) {
            budgetExceeded = true;
            break;
          }
          const normalizedFact = normalizeWhitespace(hit.edge.factText);
          if (normalizedPinned && normalizedFact && normalizedPinned.includes(normalizedFact)) {
            skippedDuplicates += 1;
            continue;
          }
          const line = formatSafeLine(`- [graph] ${hit.edge.factText}`, 260);
          if (!tryAppend(line, hit.provenance)) {
            break;
          }
        }
      } catch {
        // Non-fatal: graph lookup failures must not break turn prefetch.
      }
    }

    // 5. L3 Personal Vault FTS5 lookup (STRICTLY maxPrivacyTier = "personal_cloud_ok")
    if (
      this.vault &&
      !budgetExceeded &&
      performance.now() - startMs < Math.max(10, this.budgetMs - 5)
    ) {
      try {
        const vaultHits = this.vault.searchFtsSync(userMessage, {
          maxPrivacyTier: "personal_cloud_ok",
          limit: this.maxVaultSnippets,
        });
        for (const hit of vaultHits) {
          if (isOverBudget()) {
            budgetExceeded = true;
            break;
          }
          const normalizedSnippet = normalizeWhitespace(hit.snippet);
          if (
            normalizedPinned &&
            normalizedSnippet &&
            normalizedPinned.includes(normalizedSnippet)
          ) {
            skippedDuplicates += 1;
            continue;
          }
          const prefix = hit.title ? `${hit.title}: ` : "";
          const line = formatSafeLine(`- [vault:${hit.domain}] ${prefix}${hit.snippet}`, 220);
          const prov = MemoryProvenanceSchema.parse({
            layer: "L3_VAULT",
            refId: hit.itemId,
            label: `${hit.domain}:${hit.title || hit.sourceId}`.slice(0, 80),
            score: hit.score,
            timestamp: hit.occurredAt,
          });
          if (!tryAppend(line, prov)) {
            break;
          }
        }
      } catch {
        // Non-fatal: vault lookup failures must not break turn prefetch.
      }
    }

    const elapsedMs = performance.now() - startMs;
    if (lines.length === 0) {
      return {
        text: "",
        bytes: 0,
        provenance: [],
        elapsedMs,
        skippedDuplicates,
        budgetExceeded,
      };
    }

    const text = truncateUtf8(`${PREFETCH_HEADER}\n${lines.join("\n")}`, this.maxBytes);
    const bytes = Buffer.byteLength(text, "utf8");
    return {
      text,
      bytes,
      provenance,
      elapsedMs,
      skippedDuplicates,
      budgetExceeded,
    };
  }
}
