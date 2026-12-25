import { randomUUID } from "node:crypto";
import {
  type GraphEdge,
  GraphEdgeSchema,
  type GraphEntity,
  GraphEntitySchema,
  type MemoryProvenance,
  MemoryProvenanceSchema,
} from "@pa/protocol";
import type Database from "better-sqlite3";
import { buildFtsQueryCandidates } from "./db.js";

export interface UpsertGraphEntityInput {
  name: string;
  entityType?: string;
  aliases?: string[];
  summary?: string;
  now?: string;
}

export interface AddFactEdgeInput {
  srcName: string;
  predicate: string;
  dstName: string;
  factText: string;
  validFrom?: string;
  confidence?: number;
  sourceRef?: string;
  srcEntityType?: string;
  dstEntityType?: string;
  now?: string;
}

export interface AddFactEdgeResult {
  edge: GraphEdge;
  supersededEdgeIds: string[];
}

export interface QueryGraphEntityOptions {
  asOf?: string;
  hops?: 1 | 2;
}

export interface GraphEntityQueryResult {
  entity: GraphEntity;
  edges: GraphEdge[];
  neighbors: GraphEntity[];
}

export interface GraphPprOptions {
  limit?: number;
  asOf?: string;
  damping?: number;
  iterations?: number;
}

export interface GraphPprHit {
  edge: GraphEdge;
  score: number;
  provenance: MemoryProvenance;
}

interface EntityRow {
  id: string;
  name: string;
  normalized_name: string;
  entity_type: string;
  aliases_json: string;
  summary: string | null;
  created_at: string;
  updated_at: string;
}

interface EdgeRow {
  id: string;
  src_id: string;
  predicate: string;
  dst_id: string;
  fact_text: string;
  valid_from: string;
  valid_to: string | null;
  ingested_at: string;
  superseded_by: string | null;
  confidence: number;
  source_ref: string | null;
}

function normalizeEntityName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

function parseAliases(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

function mergeAliases(existing: string[], incoming?: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...existing, ...(incoming ?? [])]) {
    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function mapEntityRow(row: EntityRow): GraphEntity {
  return GraphEntitySchema.parse({
    id: row.id,
    name: row.name,
    entityType: row.entity_type,
    aliases: parseAliases(row.aliases_json),
    summary: row.summary ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function mapEdgeRow(row: EdgeRow): GraphEdge {
  return GraphEdgeSchema.parse({
    id: row.id,
    srcId: row.src_id,
    predicate: row.predicate,
    dstId: row.dst_id,
    factText: row.fact_text,
    validFrom: row.valid_from,
    validTo: row.valid_to ?? undefined,
    ingestedAt: row.ingested_at,
    supersededBy: row.superseded_by ?? undefined,
    confidence: row.confidence,
    sourceRef: row.source_ref ?? undefined,
  });
}

function buildValidityClause(asOf?: string): { sql: string; params: string[] } {
  if (asOf) {
    return {
      sql: "(valid_from <= ? AND (valid_to IS NULL OR valid_to > ?))",
      params: [asOf, asOf],
    };
  }
  return {
    sql: "valid_to IS NULL",
    params: [],
  };
}

/**
 * Bi-temporal L1 Context Graph backed by SQLite (`l1_entities`, `l1_edges`) + FTS5
 * with in-process 2-hop sparse Personalized PageRank retrieval.
 */
export class L1ContextGraph {
  constructor(private readonly db: Database.Database) {}

  upsertEntity(input: UpsertGraphEntityInput): GraphEntity {
    const name = input.name.trim();
    if (!name) {
      throw new Error("Entity name must be non-empty");
    }
    const normalized = normalizeEntityName(name);
    const now = input.now ?? new Date().toISOString();

    const existing = this.db
      .prepare(
        `SELECT id, name, normalized_name, entity_type, aliases_json, summary, created_at, updated_at
         FROM l1_entities
         WHERE normalized_name = ?`,
      )
      .get(normalized) as EntityRow | undefined;

    if (existing) {
      const mergedAliases = mergeAliases(parseAliases(existing.aliases_json), input.aliases);
      const nextType = input.entityType?.trim() || existing.entity_type;
      const nextSummary =
        input.summary !== undefined ? input.summary.trim() || null : existing.summary;
      this.db
        .prepare(
          `UPDATE l1_entities
           SET entity_type = ?, aliases_json = ?, summary = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nextType, JSON.stringify(mergedAliases), nextSummary, now, existing.id);

      return GraphEntitySchema.parse({
        id: existing.id,
        name: existing.name,
        entityType: nextType,
        aliases: mergedAliases,
        summary: nextSummary ?? undefined,
        createdAt: existing.created_at,
        updatedAt: now,
      });
    }

    const id = `ent_${randomUUID()}`;
    const entityType = input.entityType?.trim() || "concept";
    const aliases = mergeAliases([], input.aliases);
    const summary = input.summary?.trim() || null;

    this.db
      .prepare(
        `INSERT INTO l1_entities (
           id, name, normalized_name, entity_type, aliases_json, summary, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, name, normalized, entityType, JSON.stringify(aliases), summary, now, now);

    return GraphEntitySchema.parse({
      id,
      name,
      entityType,
      aliases,
      summary: summary ?? undefined,
      createdAt: now,
      updatedAt: now,
    });
  }

  addFactEdge(input: AddFactEdgeInput): AddFactEdgeResult {
    const predicate = input.predicate.trim();
    const factText = input.factText.trim();
    if (!predicate) {
      throw new Error("Edge predicate must be non-empty");
    }
    if (!factText) {
      throw new Error("Edge factText must be non-empty");
    }

    const confidence = input.confidence ?? 1.0;
    if (confidence < 0 || confidence > 1) {
      throw new Error(`Edge confidence must be in [0, 1], got ${confidence}`);
    }

    const now = input.now ?? new Date().toISOString();
    const validFrom = input.validFrom ?? now;

    const tx = this.db.transaction((): AddFactEdgeResult => {
      const src = this.upsertEntity({
        name: input.srcName,
        entityType: input.srcEntityType,
        now,
      });
      const dst = this.upsertEntity({
        name: input.dstName,
        entityType: input.dstEntityType,
        now,
      });

      const activeRows = this.db
        .prepare(
          `SELECT id, src_id, predicate, dst_id, fact_text, valid_from, valid_to,
                  ingested_at, superseded_by, confidence, source_ref
           FROM l1_edges
           WHERE src_id = ? AND LOWER(predicate) = LOWER(?) AND valid_to IS NULL`,
        )
        .all(src.id, predicate) as EdgeRow[];

      const identical = activeRows.find(
        (row) => row.dst_id === dst.id && row.fact_text === factText,
      );
      if (identical && activeRows.length === 1) {
        return {
          edge: mapEdgeRow(identical),
          supersededEdgeIds: [],
        };
      }

      const newEdgeId = `edge_${randomUUID()}`;
      const supersededEdgeIds: string[] = [];
      const closeStmt = this.db.prepare(
        `UPDATE l1_edges
         SET valid_to = ?, superseded_by = ?
         WHERE id = ?`,
      );

      for (const row of activeRows) {
        if (row.dst_id !== dst.id || row.fact_text !== factText || activeRows.length > 1) {
          closeStmt.run(now, newEdgeId, row.id);
          supersededEdgeIds.push(row.id);
        }
      }

      this.db
        .prepare(
          `INSERT INTO l1_edges (
             id, src_id, predicate, dst_id, fact_text, valid_from, valid_to,
             ingested_at, superseded_by, confidence, source_ref
           ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
        )
        .run(
          newEdgeId,
          src.id,
          predicate,
          dst.id,
          factText,
          validFrom,
          now,
          confidence,
          input.sourceRef ?? null,
        );

      const edge = GraphEdgeSchema.parse({
        id: newEdgeId,
        srcId: src.id,
        predicate,
        dstId: dst.id,
        factText,
        validFrom,
        ingestedAt: now,
        confidence,
        sourceRef: input.sourceRef ?? undefined,
      });

      return { edge, supersededEdgeIds };
    });

    return tx();
  }

  findEntity(nameOrId: string): GraphEntity | null {
    const trimmed = nameOrId.trim();
    if (!trimmed) {
      return null;
    }

    const byId = this.db
      .prepare(
        `SELECT id, name, normalized_name, entity_type, aliases_json, summary, created_at, updated_at
         FROM l1_entities
         WHERE id = ?`,
      )
      .get(trimmed) as EntityRow | undefined;
    if (byId) {
      return mapEntityRow(byId);
    }

    const normalized = normalizeEntityName(trimmed);
    const byName = this.db
      .prepare(
        `SELECT id, name, normalized_name, entity_type, aliases_json, summary, created_at, updated_at
         FROM l1_entities
         WHERE normalized_name = ?`,
      )
      .get(normalized) as EntityRow | undefined;
    if (byName) {
      return mapEntityRow(byName);
    }

    // Fallback alias lookup via FTS5 so alias matching avoids full scans.
    const ftsCandidates = buildFtsQueryCandidates(trimmed, 16);
    if (ftsCandidates.length === 0) {
      return null;
    }
    const aliasStmt = this.db.prepare(
      `SELECT e.id, e.name, e.normalized_name, e.entity_type, e.aliases_json, e.summary,
              e.created_at, e.updated_at
       FROM l1_entities_fts
       JOIN l1_entities e ON e.rowid = l1_entities_fts.rowid
       WHERE l1_entities_fts MATCH ?
       LIMIT 20`,
    );
    const seenEntityIds = new Set<string>();
    for (const candidate of ftsCandidates) {
      const aliasRows = aliasStmt.all(candidate) as EntityRow[];
      for (const row of aliasRows) {
        if (seenEntityIds.has(row.id)) {
          continue;
        }
        seenEntityIds.add(row.id);
        const aliases = parseAliases(row.aliases_json);
        if (aliases.some((alias) => normalizeEntityName(alias) === normalized)) {
          return mapEntityRow(row);
        }
      }
    }

    return null;
  }

  queryEntity(nameOrId: string, options?: QueryGraphEntityOptions): GraphEntityQueryResult | null {
    const entity = this.findEntity(nameOrId);
    if (!entity) {
      return null;
    }
    const hops = options?.hops ?? 1;
    const { sql: validSql, params: validParams } = buildValidityClause(options?.asOf);

    const visitedNodes = new Set<string>([entity.id]);
    const edgeMap = new Map<string, GraphEdge>();
    let frontier = [entity.id];

    for (let depth = 0; depth < hops; depth += 1) {
      if (frontier.length === 0) {
        break;
      }
      const rows = this.fetchIncidentEdges(frontier, validSql, validParams);
      const nextFrontier: string[] = [];
      for (const row of rows) {
        if (!edgeMap.has(row.id)) {
          edgeMap.set(row.id, mapEdgeRow(row));
        }
        if (!visitedNodes.has(row.src_id)) {
          visitedNodes.add(row.src_id);
          nextFrontier.push(row.src_id);
        }
        if (!visitedNodes.has(row.dst_id)) {
          visitedNodes.add(row.dst_id);
          nextFrontier.push(row.dst_id);
        }
      }
      frontier = nextFrontier;
    }

    visitedNodes.delete(entity.id);
    const neighbors = this.fetchEntitiesByIds(Array.from(visitedNodes));

    return {
      entity,
      edges: Array.from(edgeMap.values()),
      neighbors,
    };
  }

  listHistoryForEntity(nameOrId: string): GraphEntityQueryResult | null {
    const entity = this.findEntity(nameOrId);
    if (!entity) {
      return null;
    }

    const rows = this.db
      .prepare(
        `SELECT id, src_id, predicate, dst_id, fact_text, valid_from, valid_to,
                ingested_at, superseded_by, confidence, source_ref
         FROM l1_edges
         WHERE src_id = ? OR dst_id = ?
         ORDER BY valid_from DESC, ingested_at DESC`,
      )
      .all(entity.id, entity.id) as EdgeRow[];

    const neighborIds = new Set<string>();
    const edges = rows.map((row) => {
      if (row.src_id !== entity.id) {
        neighborIds.add(row.src_id);
      }
      if (row.dst_id !== entity.id) {
        neighborIds.add(row.dst_id);
      }
      return mapEdgeRow(row);
    });

    return {
      entity,
      edges,
      neighbors: this.fetchEntitiesByIds(Array.from(neighborIds)),
    };
  }

  searchPpr(queryText: string, options?: GraphPprOptions): GraphPprHit[] {
    const ftsCandidates = buildFtsQueryCandidates(queryText, 16);
    if (ftsCandidates.length === 0) {
      return [];
    }

    const limit = Math.max(1, options?.limit ?? 8);
    const damping = options?.damping ?? 0.85;
    const iterations = options?.iterations ?? 10;
    const { sql: validSql, params: validParams } = buildValidityClause(options?.asOf);

    const seedEntityIds = new Set<string>();
    const seedEdgeIds = new Set<string>();

    const entitySeedLimit = 12;
    const entitySeedStmt = this.db.prepare(
      `SELECT e.id
       FROM l1_entities_fts
       JOIN l1_entities e ON e.rowid = l1_entities_fts.rowid
       WHERE l1_entities_fts MATCH ?
       ORDER BY bm25(l1_entities_fts) ASC
       LIMIT ?`,
    );
    const matchedEntitySeedIds = new Set<string>();
    for (const candidate of ftsCandidates) {
      const entitySeedRows = entitySeedStmt.all(candidate, entitySeedLimit) as Array<{
        id: string;
      }>;
      for (const row of entitySeedRows) {
        matchedEntitySeedIds.add(row.id);
        seedEntityIds.add(row.id);
        if (matchedEntitySeedIds.size >= entitySeedLimit) {
          break;
        }
      }
      if (matchedEntitySeedIds.size >= entitySeedLimit) {
        break;
      }
    }

    const edgeSeedLimit = 16;
    const edgeSeedStmt = this.db.prepare(
      `SELECT ed.id, ed.src_id, ed.dst_id
       FROM l1_edges_fts
       JOIN l1_edges ed ON ed.rowid = l1_edges_fts.rowid
       WHERE l1_edges_fts MATCH ? AND ${validSql}
       ORDER BY bm25(l1_edges_fts) ASC
       LIMIT ?`,
    );
    for (const candidate of ftsCandidates) {
      const edgeSeedRows = edgeSeedStmt.all(candidate, ...validParams, edgeSeedLimit) as Array<{
        id: string;
        src_id: string;
        dst_id: string;
      }>;
      for (const row of edgeSeedRows) {
        seedEdgeIds.add(row.id);
        seedEntityIds.add(row.src_id);
        seedEntityIds.add(row.dst_id);
        if (seedEdgeIds.size >= edgeSeedLimit) {
          break;
        }
      }
      if (seedEdgeIds.size >= edgeSeedLimit) {
        break;
      }
    }

    if (seedEntityIds.size === 0) {
      return [];
    }

    // Load 2-hop valid subgraph around seed nodes.
    const subgraphNodes = new Set<string>(seedEntityIds);
    const subgraphEdges = new Map<string, EdgeRow>();
    let frontier = Array.from(seedEntityIds);

    for (let depth = 0; depth < 2; depth += 1) {
      if (frontier.length === 0) {
        break;
      }
      const rows = this.fetchIncidentEdges(frontier, validSql, validParams);
      const nextFrontier: string[] = [];
      for (const row of rows) {
        if (!subgraphEdges.has(row.id)) {
          subgraphEdges.set(row.id, row);
        }
        if (!subgraphNodes.has(row.src_id)) {
          subgraphNodes.add(row.src_id);
          nextFrontier.push(row.src_id);
        }
        if (!subgraphNodes.has(row.dst_id)) {
          subgraphNodes.add(row.dst_id);
          nextFrontier.push(row.dst_id);
        }
      }
      frontier = nextFrontier;
    }

    if (subgraphEdges.size === 0) {
      return [];
    }

    // Build weighted undirected adjacency lists.
    const adjacency = new Map<string, Array<{ to: string; weight: number }>>();
    const weightSums = new Map<string, number>();

    const addDirected = (from: string, to: string, weight: number): void => {
      let list = adjacency.get(from);
      if (!list) {
        list = [];
        adjacency.set(from, list);
      }
      list.push({ to, weight });
      weightSums.set(from, (weightSums.get(from) ?? 0) + weight);
    };

    for (const row of subgraphEdges.values()) {
      const w = Math.max(0.1, row.confidence);
      addDirected(row.src_id, row.dst_id, w);
      addDirected(row.dst_id, row.src_id, w);
    }

    // Initialize personalized teleport vector over seed nodes.
    const seedProb = 1 / seedEntityIds.size;
    let rank = new Map<string, number>();
    for (const nodeId of subgraphNodes) {
      rank.set(nodeId, seedEntityIds.has(nodeId) ? seedProb : 0);
    }

    for (let iter = 0; iter < iterations; iter += 1) {
      const nextRank = new Map<string, number>();
      for (const nodeId of subgraphNodes) {
        nextRank.set(nodeId, seedEntityIds.has(nodeId) ? (1 - damping) * seedProb : 0);
      }

      for (const [nodeId, current] of rank) {
        if (current === 0) {
          continue;
        }
        const neighbors = adjacency.get(nodeId);
        const totalWeight = weightSums.get(nodeId) ?? 0;
        if (!neighbors || totalWeight <= 0) {
          for (const seedId of seedEntityIds) {
            nextRank.set(seedId, (nextRank.get(seedId) ?? 0) + damping * current * seedProb);
          }
          continue;
        }
        for (const neighbor of neighbors) {
          const share = damping * current * (neighbor.weight / totalWeight);
          nextRank.set(neighbor.to, (nextRank.get(neighbor.to) ?? 0) + share);
        }
      }

      rank = nextRank;
    }

    const seedBoost = seedEdgeIds.size > 0 ? 0.25 / seedEdgeIds.size : 0;
    const scored: GraphPprHit[] = [];

    for (const row of subgraphEdges.values()) {
      const edge = mapEdgeRow(row);
      const srcScore = rank.get(edge.srcId) ?? 0;
      const dstScore = rank.get(edge.dstId) ?? 0;
      const directBoost = seedEdgeIds.has(edge.id) ? seedBoost : 0;
      const score = ((srcScore + dstScore) / 2 + directBoost) * Math.max(0.1, edge.confidence);
      const provenance = MemoryProvenanceSchema.parse({
        layer: "L1_GRAPH",
        refId: edge.id,
        label: edge.factText.slice(0, 80),
        score,
        timestamp: edge.validFrom,
      });
      scored.push({ edge, score, provenance });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }

  getStats(): { entityCount: number; activeEdgeCount: number; supersededEdgeCount: number } {
    const entRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM l1_entities").get() as {
      cnt: number;
    };
    const activeRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM l1_edges WHERE valid_to IS NULL")
      .get() as { cnt: number };
    const supersededRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM l1_edges WHERE valid_to IS NOT NULL")
      .get() as { cnt: number };

    return {
      entityCount: entRow.cnt,
      activeEdgeCount: activeRow.cnt,
      supersededEdgeCount: supersededRow.cnt,
    };
  }

  private fetchIncidentEdges(
    nodeIds: string[],
    validSql: string,
    validParams: string[],
  ): EdgeRow[] {
    if (nodeIds.length === 0) {
      return [];
    }
    const results = new Map<string, EdgeRow>();
    const chunkSize = 200;
    for (let i = 0; i < nodeIds.length; i += chunkSize) {
      const chunk = nodeIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT id, src_id, predicate, dst_id, fact_text, valid_from, valid_to,
                  ingested_at, superseded_by, confidence, source_ref
           FROM l1_edges
           WHERE (src_id IN (${placeholders}) OR dst_id IN (${placeholders}))
             AND ${validSql}`,
        )
        .all(...chunk, ...chunk, ...validParams) as EdgeRow[];
      for (const row of rows) {
        results.set(row.id, row);
      }
    }
    return Array.from(results.values());
  }

  private fetchEntitiesByIds(ids: string[]): GraphEntity[] {
    if (ids.length === 0) {
      return [];
    }
    const entities: GraphEntity[] = [];
    const chunkSize = 200;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT id, name, normalized_name, entity_type, aliases_json, summary, created_at, updated_at
           FROM l1_entities
           WHERE id IN (${placeholders})`,
        )
        .all(...chunk) as EntityRow[];
      for (const row of rows) {
        entities.push(mapEntityRow(row));
      }
    }
    return entities;
  }
}
