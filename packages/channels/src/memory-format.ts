import { randomUUID } from "node:crypto";
import { type EvalCaseCounts, type GraphEntityQueryResult, MemoryStore } from "@pa/memory";
import {
  type DreamEvalResult,
  type EvalCase,
  type EvalRun,
  type GraphEdge,
  type LayeredCard,
  LayeredCardSchema,
  type MemoryProvenance,
  MemoryProvenanceSchema,
} from "@pa/protocol";
import { ThinRouter } from "@pa/router";
import { truncateSingleLine } from "./report-format.js";

export function formatDreamStatusBody(memory: MemoryStore, includeWatermarks = false): string {
  const status = memory.dream.getStatus();
  const latest = status.latestRun
    ? `${status.latestRun.id} (${status.latestRun.status}, mode=${status.latestRun.triggerMode}, diff=${status.latestRun.diffSummary ?? "none"}, zoneB=${status.latestRun.zoneBBytes ?? "n/a"}B)`
    : "none";
  const lines = [
    `RunDate: ${status.runDate}`,
    `CompletedToday: ${status.hasCompletedToday}`,
    `MissedRunDate: ${status.missedRunDate ?? "none"}`,
    `HasNewData: ${status.hasNewData}`,
    `PendingL0Proposals: ${status.pendingL0ProposalCount}`,
    `LatestRun: ${latest}`,
  ];
  if (includeWatermarks) {
    lines.push(
      `Watermarks: session=${status.watermarks.sessionId ?? "none"}, narrativeAt=${status.watermarks.narrativeAt ?? "none"}`,
    );
  }
  return lines.join("\n");
}

export function formatDreamDiffBody(memory: MemoryStore): string {
  const diff = memory.dream.getLatestDiff();
  if (!diff) {
    return "No completed dream runs yet.";
  }
  return [
    `RunId: ${diff.runId} (${diff.runDate})`,
    `Summary: ${diff.diffSummary}`,
    `ZoneBBytes: ${diff.zoneBBytes ?? "n/a"}`,
    `FinishedAt: ${diff.finishedAt ?? "n/a"}`,
    diff.patch ? `Patch:\n${JSON.stringify(diff.patch, null, 2)}` : "Patch: (none)",
  ].join("\n");
}

export function formatDreamProposalsBody(memory: MemoryStore): string {
  const proposals = memory.dream.listPendingL0Proposals();
  if (proposals.length === 0) {
    return "No pending L0 proposals.";
  }
  const lines: string[] = [`Pending L0 Proposals (${proposals.length}):`];
  for (const proposal of proposals) {
    lines.push(`- id=${proposal.id} targetFile=${proposal.targetFile}`);
    lines.push(`  proposedAddition: ${proposal.proposedAddition}`);
    lines.push(`  rationale: ${proposal.rationale}`);
  }
  lines.push("Use /dream approve <id> or /dream reject <id> to resolve.");
  return lines.join("\n");
}

export function formatRoutesBody(memory: MemoryStore, limit: number): string {
  const stats = memory.routing.getStats();
  const records = memory.routing.listRecent(limit);
  const routeTypes = Object.entries(stats.byRouteType)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  const outcomes = Object.entries(stats.byOutcome)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  const workers = Object.entries(stats.byWorkerKind)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

  const lines: string[] = [
    `Total: ${stats.total} | Reworks: ${stats.totalReworks} | AvgLatencyMs: ${stats.avgLatencyMs !== null ? Math.round(stats.avgLatencyMs) : "n/a"}`,
    `ByRouteType: ${routeTypes}`,
    `ByOutcome: ${outcomes}`,
  ];
  if (workers) {
    lines.push(`ByWorkerKind: ${workers}`);
  }
  if (records.length === 0) {
    lines.push("No routing records yet.");
    return lines.join("\n");
  }
  lines.push(`Recent (${records.length}):`);
  for (const rec of records) {
    const workerTag = rec.workerKind ? `[${rec.workerKind}] ` : "";
    const taskTag = rec.taskId ? `task=${rec.taskId} ` : "";
    const latency = rec.latencyMs !== undefined ? `${Math.round(rec.latencyMs)}ms` : "n/a";
    lines.push(
      `- [${rec.routeType}/${rec.outcome}] ${workerTag}${taskTag}reworks=${rec.reworkCount} latency=${latency} — ${rec.promptSummary} (${rec.reason})`,
    );
  }
  return lines.join("\n");
}

export function formatDreamEvalResult(result: DreamEvalResult): string {
  const verdict = result.passed ? "PASS" : "FAIL";
  const lines: string[] = [
    `Memory CI: ${verdict} (${result.reason})`,
    `Sampled Queries: ${result.sampledQueries}`,
    `Hits: baseline=${result.baselineHits} -> candidate=${result.candidateHits}`,
    `Regressions: ${result.regressionCount}`,
  ];
  if (result.details.length > 0) {
    lines.push("Details:");
    for (const detail of result.details.slice(0, 20)) {
      lines.push(`- ${detail}`);
    }
    if (result.details.length > 20) {
      lines.push(`- ... (${result.details.length - 20} more)`);
    }
  }
  return lines.join("\n");
}

export function formatEvalSummary(
  counts: EvalCaseCounts,
  runs?: readonly EvalRun[],
  cases?: readonly EvalCase[],
): string {
  const lines: string[] = [
    `Cases: total=${counts.total} (candidate=${counts.candidate}, active=${counts.active}, retired=${counts.retired})`,
  ];

  if (runs !== undefined) {
    if (runs.length === 0) {
      lines.push("Recent Runs: none");
    } else {
      lines.push(`Recent Runs (${runs.length}):`);
      for (const run of runs) {
        lines.push(
          `- ${run.id} | L1 Recall@5: ${(run.l1RecallAt5 * 100).toFixed(1)}% (${run.passed}/${run.total}) | ${run.createdAt}`,
        );
      }
    }
  }

  if (cases !== undefined) {
    if (cases.length === 0) {
      lines.push("No matching eval cases found.");
    } else {
      lines.push(`Listed Cases (${cases.length}):`);
      for (const c of cases) {
        const meta: string[] = [];
        if (c.expected) {
          meta.push(`expected=${truncateSingleLine(c.expected, 60)}`);
        }
        if (c.antiPattern) {
          meta.push(`anti=${truncateSingleLine(c.antiPattern, 60)}`);
        }
        const suffix = meta.length > 0 ? ` | ${meta.join(", ")}` : "";
        lines.push(
          `- [${c.status}/${c.category}] ${c.signalType} | ${c.id} | ${truncateSingleLine(c.input, 100)}${suffix}`,
        );
      }
    }
  }

  return lines.join("\n");
}

function formatGraphEdgeLine(
  edge: GraphEdge,
  entityNames: ReadonlyMap<string, string>,
  superseded: boolean,
): string {
  const srcName = entityNames.get(edge.srcId) ?? edge.srcId;
  const dstName = entityNames.get(edge.dstId) ?? edge.dstId;
  if (superseded) {
    const by = edge.supersededBy ? `, by ${edge.supersededBy}` : "";
    return `- [superseded] ${srcName} --[${edge.predicate}]--> ${dstName}: ${edge.factText} (${edge.validFrom} → ${edge.validTo ?? "unknown"}${by})`;
  }
  return `- ${srcName} --[${edge.predicate}]--> ${dstName}: ${edge.factText} (since ${edge.validFrom}, conf=${edge.confidence.toFixed(2)})`;
}

export function formatGraphEntity(
  queryResult: GraphEntityQueryResult | null,
  history?: GraphEntityQueryResult | null,
): string {
  const primary = queryResult ?? history ?? null;
  if (!primary) {
    return "Entity not found in L1 Context Graph.";
  }

  const { entity } = primary;
  const entityNames = new Map<string, string>([[entity.id, entity.name]]);
  for (const neighbor of queryResult?.neighbors ?? []) {
    entityNames.set(neighbor.id, neighbor.name);
  }
  for (const neighbor of history?.neighbors ?? []) {
    entityNames.set(neighbor.id, neighbor.name);
  }

  const activeEdges = queryResult
    ? queryResult.edges
    : (history?.edges ?? []).filter((edge) => !edge.validTo);
  const supersededEdges = (history?.edges ?? []).filter((edge) => Boolean(edge.validTo));

  const lines: string[] = [`Entity: ${entity.name} (${entity.entityType}) [id=${entity.id}]`];
  if (entity.aliases.length > 0) {
    lines.push(`Aliases: ${entity.aliases.join(", ")}`);
  }
  if (entity.summary) {
    lines.push(`Summary: ${entity.summary}`);
  }
  lines.push(`Timeline: ${activeEdges.length} active, ${supersededEdges.length} superseded`);

  if (activeEdges.length === 0) {
    lines.push("Active Edges: none");
  } else {
    lines.push(`Active Edges (${activeEdges.length}):`);
    for (const edge of activeEdges) {
      lines.push(formatGraphEdgeLine(edge, entityNames, false));
    }
  }

  if (supersededEdges.length > 0) {
    lines.push(`Superseded History (${supersededEdges.length}):`);
    for (const edge of supersededEdges) {
      lines.push(formatGraphEdgeLine(edge, entityNames, true));
    }
  }

  return lines.join("\n");
}

export function formatSlotsCard(memory: MemoryStore): LayeredCard {
  const slots = memory.l1.slots.listSlots();
  const body =
    slots.length === 0
      ? "No L1 state slots set."
      : slots
          .map((s) => `${s.key} = ${s.value} (v${s.version}, source=${s.source ?? "none"})`)
          .join("\n");
  const provenance: MemoryProvenance[] = slots.map((s) =>
    MemoryProvenanceSchema.parse({
      layer: "L1_SLOT",
      refId: s.key,
      label: `${s.key}=${s.value}`,
      timestamp: s.updatedAt,
    }),
  );
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "memory",
    title: "L1 State Slots",
    body,
    provenance,
    createdAt: new Date().toISOString(),
  });
}

export function formatRecapBody(memory: MemoryStore): string {
  const recap = memory.l2.getLatestRecap();
  if (!recap) {
    return "No L2 rolling recap recorded yet.";
  }
  return [
    `Goal: ${recap.goal}`,
    `State: ${recap.state}`,
    `Decisions: ${recap.decisions.join("; ") || "none"}`,
    `Artifacts: ${recap.artifacts.join("; ") || "none"}`,
    `Risks: ${recap.risks.join("; ") || "none"}`,
    `Next: ${recap.next.join("; ") || "none"}`,
    `LedgerSession: ${recap.ledgerSessionId}`,
  ].join("\n");
}

export function formatPromptBudgetBody(router: ThinRouter): string {
  const report = router.getSystemPromptBudgetReport();
  return [
    `Total: ${report.totalBytes} / ${report.maxTotalBytes} B`,
    `Zone A (L0): ${report.zoneABytes} / ${report.maxZoneABytes} B (sha256=${report.l0Sha256.slice(0, 12)}...)`,
    `Zone B (Dreamed): ${report.zoneBBytes} / ${report.maxZoneBBytes} B (evicted=${report.evictedCount})`,
    `Zone C (Runtime): ${report.zoneCBytes} / ${report.maxZoneCBytes} B`,
  ].join("\n");
}

export function formatObeliskSearchCard(
  query: string,
  result: Awaited<ReturnType<MemoryStore["obelisk"]["search"]>>,
): LayeredCard {
  const body =
    result.hits.length === 0
      ? `No Obelisk/L3 hits matched "${query}" (source=${result.source}).`
      : [
          `Source: ${result.source}`,
          ...result.hits.map((h) => `- ${h.id} (${h.createdAt}): ${h.title} — ${h.snippet}`),
        ].join("\n");
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "memory",
    title: "Obelisk Search",
    body,
    provenance: result.provenance,
    createdAt: new Date().toISOString(),
  });
}
