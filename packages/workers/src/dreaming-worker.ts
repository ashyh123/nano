import type { DreamPatchGenerator, MemoryStore } from "@pa/memory";
import {
  type DreamRunRecord,
  type DreamTriggerMode,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerTaskSpec,
} from "@pa/protocol";
import type { WorkerContext, WorkerRunner } from "@pa/supervisor";

export type DreamingWorkerTriggerMode = DreamTriggerMode | "catch_up";

export interface DreamingWorkerOptions {
  memory: MemoryStore;
  generator: DreamPatchGenerator;
  triggerMode?: DreamTriggerMode;
}

type InspectorPhase = "starting" | "running" | "completed" | "skipped" | "failed";

interface DreamInspectorSnapshot {
  phase: InspectorPhase;
  status: string;
  triggerMode: DreamingWorkerTriggerMode;
  runId?: string;
  runDate?: string;
  zoneBBytes?: number;
  diffSummary?: string;
  pendingL0Proposals: number;
  error?: string;
}

interface ParsedDreamMetadata {
  requestedTriggerMode: DreamingWorkerTriggerMode;
  triggerMode: DreamTriggerMode;
  isCatchUp: boolean;
  force: boolean;
  runDateOverride?: string;
}

const MAX_INSPECT_DIFF_BYTES = 240;
const MAX_INSPECT_ERROR_BYTES = 320;
const MAX_INSPECT_JSON_BYTES = 1400;

function truncateUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  const buf = Buffer.from(input, "utf8");
  if (buf.length <= maxBytes) {
    return input;
  }
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function parseDreamMetadata(
  spec: WorkerTaskSpec,
  defaultTriggerMode: DreamTriggerMode,
): ParsedDreamMetadata {
  const rawMode = spec.metadata?.triggerMode;
  let requestedTriggerMode: DreamingWorkerTriggerMode = defaultTriggerMode;
  let triggerMode: DreamTriggerMode = defaultTriggerMode;
  let isCatchUp = false;

  if (rawMode === "manual") {
    requestedTriggerMode = "manual";
    triggerMode = "manual";
  } else if (rawMode === "scheduled") {
    requestedTriggerMode = "scheduled";
    triggerMode = "scheduled";
  } else if (rawMode === "catch_up") {
    requestedTriggerMode = "catch_up";
    triggerMode = "scheduled";
    isCatchUp = true;
  }

  const force = spec.metadata?.force === true;
  const rawRunDateOverride = spec.metadata?.runDateOverride;
  const runDateOverride =
    typeof rawRunDateOverride === "string" && rawRunDateOverride.trim().length > 0
      ? rawRunDateOverride.trim()
      : undefined;

  return {
    requestedTriggerMode,
    triggerMode,
    isCatchUp,
    force,
    runDateOverride,
  };
}

function getAbortMessage(signal: AbortSignal): string {
  if (signal.reason instanceof Error && signal.reason.message) {
    return signal.reason.message;
  }
  if (typeof signal.reason === "string" && signal.reason.length > 0) {
    return signal.reason;
  }
  return "Dreaming task aborted";
}

function formatInspectorSnapshot(snapshot: DreamInspectorSnapshot): string {
  const compact: DreamInspectorSnapshot = {
    phase: snapshot.phase,
    status: snapshot.status,
    triggerMode: snapshot.triggerMode,
    ...(snapshot.runId ? { runId: snapshot.runId } : {}),
    ...(snapshot.runDate ? { runDate: snapshot.runDate } : {}),
    ...(snapshot.zoneBBytes !== undefined ? { zoneBBytes: snapshot.zoneBBytes } : {}),
    ...(snapshot.diffSummary
      ? { diffSummary: truncateUtf8(snapshot.diffSummary, MAX_INSPECT_DIFF_BYTES) }
      : {}),
    pendingL0Proposals: snapshot.pendingL0Proposals,
    ...(snapshot.error ? { error: truncateUtf8(snapshot.error, MAX_INSPECT_ERROR_BYTES) } : {}),
  };

  let serialized = JSON.stringify(compact);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_INSPECT_JSON_BYTES) {
    return serialized;
  }

  if (compact.error) {
    compact.error = truncateUtf8(compact.error, 96);
    serialized = JSON.stringify(compact);
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_INSPECT_JSON_BYTES && compact.diffSummary) {
    compact.diffSummary = truncateUtf8(compact.diffSummary, 64);
    serialized = JSON.stringify(compact);
  }
  return Buffer.byteLength(serialized, "utf8") <= MAX_INSPECT_JSON_BYTES
    ? serialized
    : truncateUtf8(serialized, MAX_INSPECT_JSON_BYTES);
}

function countPendingL0Proposals(memory: MemoryStore): number {
  try {
    return memory.dream.listPendingL0Proposals().length;
  } catch {
    return 0;
  }
}

function toReceiptStatus(record: DreamRunRecord): "completed" | "failed" {
  return record.status === "completed" || record.status === "skipped" ? "completed" : "failed";
}

function toInspectorPhase(record: DreamRunRecord): InspectorPhase {
  if (record.status === "completed") return "completed";
  if (record.status === "skipped") return "skipped";
  return "failed";
}

function buildSummary(record: DreamRunRecord, pendingL0Proposals: number): string {
  const parts = [`Dream run ${record.status} (${record.runDate})`];
  if (record.zoneBBytes !== undefined) {
    parts.push(`zoneB=${record.zoneBBytes}B`);
  }
  parts.push(`pendingL0=${pendingL0Proposals}`);
  if (record.diffSummary) {
    parts.push(record.diffSummary);
  } else if (record.error) {
    parts.push(`error=${record.error}`);
  }
  return parts.join(" | ");
}

export class DreamingWorker implements WorkerRunner {
  readonly workerKind = "dreaming" as const;
  private readonly memory: MemoryStore;
  private readonly generator: DreamPatchGenerator;
  private readonly defaultTriggerMode: DreamTriggerMode;

  constructor(options: DreamingWorkerOptions) {
    this.memory = options.memory;
    this.generator = options.generator;
    this.defaultTriggerMode = options.triggerMode ?? "manual";
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt> {
    const meta = parseDreamMetadata(spec, this.defaultTriggerMode);
    const snapshot: DreamInspectorSnapshot = {
      phase: "starting",
      status: "starting",
      triggerMode: meta.requestedTriggerMode,
      ...(meta.runDateOverride ? { runDate: meta.runDateOverride } : {}),
      pendingL0Proposals: countPendingL0Proposals(this.memory),
    };

    ctx.registerInspector(() => formatInspectorSnapshot(snapshot));
    ctx.emitState("starting", `Preparing dream run (mode=${meta.requestedTriggerMode})`);

    if (ctx.signal.aborted) {
      const error = getAbortMessage(ctx.signal);
      snapshot.phase = "failed";
      snapshot.status = "failed";
      snapshot.error = error;
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "dreaming",
        status: "failed",
        summary: `Dream run aborted before start | error=${error}`,
        artifacts: [],
        verification: {
          passed: false,
          evidence: error,
        },
        fileTrails: [],
        nextActions: ["Re-dispatch the dream run when ready."],
      });
    }

    snapshot.phase = "running";
    snapshot.status = "running";
    ctx.emitState(
      "running",
      `Executing dream consolidation (mode=${meta.triggerMode}${meta.isCatchUp ? ", catch_up" : ""}, force=${meta.force})`,
    );

    const guardedGenerator: DreamPatchGenerator = async (input) => {
      if (ctx.signal.aborted) {
        throw new Error(getAbortMessage(ctx.signal));
      }
      const patch = await this.generator(input);
      if (ctx.signal.aborted) {
        throw new Error(getAbortMessage(ctx.signal));
      }
      return patch;
    };

    let record: DreamRunRecord;
    try {
      try {
        await this.memory.obelisk.rebuildIndex();
      } catch {
        // Best-effort index refresh; ignore failures and continue dreaming.
      }
      const obeliskSessions = await this.memory.obelisk
        .listSessionsAfter(this.memory.dream.getObeliskWatermark() ?? undefined)
        .catch(() => []);

      record = await this.memory.dream.run({
        triggerMode: meta.triggerMode,
        force: meta.force,
        ...(meta.runDateOverride ? { runDateOverride: meta.runDateOverride } : {}),
        externalSessions: obeliskSessions,
        generator: guardedGenerator,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      snapshot.phase = "failed";
      snapshot.status = "failed";
      snapshot.error = error;
      snapshot.pendingL0Proposals = countPendingL0Proposals(this.memory);
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "dreaming",
        status: "failed",
        summary: `Dream run failed | pendingL0=${snapshot.pendingL0Proposals} | error=${error}`,
        artifacts: [],
        verification: {
          passed: false,
          evidence: error,
        },
        fileTrails: [],
        nextActions: ["Inspect dream run error and retry manually if needed."],
      });
    }

    ctx.emitState("verifying", `Finalizing dream run ${record.id} (${record.status})`);

    const pendingL0Proposals = countPendingL0Proposals(this.memory);
    const receiptStatus = toReceiptStatus(record);
    const passed = receiptStatus === "completed";

    snapshot.phase = toInspectorPhase(record);
    snapshot.status = record.status;
    snapshot.runId = record.id;
    snapshot.runDate = record.runDate;
    snapshot.zoneBBytes = record.zoneBBytes;
    snapshot.diffSummary = record.diffSummary;
    snapshot.pendingL0Proposals = pendingL0Proposals;
    snapshot.error = record.error;

    const summary = buildSummary(record, pendingL0Proposals);
    const evidence = passed
      ? [
          `runId=${record.id}`,
          `runDate=${record.runDate}`,
          `status=${record.status}`,
          `triggerMode=${record.triggerMode}`,
          ...(record.zoneBBytes !== undefined ? [`zoneBBytes=${record.zoneBBytes}`] : []),
          `pendingL0Proposals=${pendingL0Proposals}`,
          ...(record.diffSummary ? [`diff=${record.diffSummary}`] : []),
        ].join(" ")
      : record.error || `Dream run ended with status=${record.status}`;

    const structuredDetails = {
      runId: record.id,
      runDate: record.runDate,
      status: record.status,
      triggerMode: record.triggerMode,
      ...(meta.isCatchUp ? { isCatchUp: true } : {}),
      ...(record.zoneBBytes !== undefined ? { zoneBBytes: record.zoneBBytes } : {}),
      pendingL0Proposals,
      ...(record.diffSummary ? { diffSummary: record.diffSummary } : {}),
      ...(record.error ? { error: record.error } : {}),
    };

    const nextActions: string[] = [];
    if (!passed) {
      nextActions.push("Inspect dream run error and retry manually if needed.");
    } else if (pendingL0Proposals > 0) {
      nextActions.push(`Review ${pendingL0Proposals} pending L0 proposal(s).`);
    }

    return WorkerDoneReceiptSchema.parse({
      taskId: spec.taskId,
      workerKind: "dreaming",
      status: receiptStatus,
      summary,
      artifacts: [
        {
          kind: "data",
          location: `dream_run:${record.id}`,
          description: JSON.stringify(structuredDetails),
        },
      ],
      verification: {
        passed,
        evidence,
      },
      fileTrails: [],
      nextActions,
    });
  }
}
