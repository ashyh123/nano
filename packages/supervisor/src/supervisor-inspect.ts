import {
  type WorkerInspectEvent,
  type WorkerInspectOutputMeta,
  type WorkerInspectQuery,
  WorkerInspectQuerySchema,
  type WorkerInspectResult,
  WorkerInspectResultSchema,
  type WorkerMessage,
} from "@pa/protocol";
import {
  DEFAULT_INSPECT_TAIL_LINES,
  findWorkerOutputArtifactPath,
  hasExplicitDrilldownQuery,
  queryOutputFile,
  queryOutputText,
  resolveInspectMode,
  truncateUtf8Head,
  truncateUtf8Tail,
} from "./output-artifacts.js";
import {
  durableRecordToTaskRecord,
  MAX_INSPECT_ITEMS,
  MAX_INSPECT_OUTPUT_BYTES,
  MAX_INSPECT_TOTAL_BYTES,
  summarizeEventPayload,
} from "./supervisor-config.js";
import type { TaskSupervisor } from "./supervisor.js";

export async function inspectTask(
  self: TaskSupervisor,
  taskId: string,
  tailLinesOrQuery: number | WorkerInspectQuery = DEFAULT_INSPECT_TAIL_LINES,
): Promise<WorkerInspectResult> {
  const state = self.tasks.get(taskId);
  const persisted = !state ? self.durableStore?.getTask(taskId) : undefined;
  const record = state?.record ?? (persisted ? durableRecordToTaskRecord(persisted) : undefined);
  if (!record) {
    throw new Error(`Unknown taskId: ${taskId}`);
  }

  const query: WorkerInspectQuery =
    typeof tailLinesOrQuery === "number"
      ? { tailLines: Math.max(1, Math.floor(tailLinesOrQuery)) }
      : WorkerInspectQuerySchema.parse(tailLinesOrQuery);
  const safeTailLines = Math.max(1, Math.floor(query.tailLines ?? DEFAULT_INSPECT_TAIL_LINES));
  const mode = resolveInspectMode(query);
  const explicitDrilldown = hasExplicitDrilldownQuery(query);
  const capOutput = (text: string, maxBytes: number) =>
    mode === "tail" ? truncateUtf8Tail(text, maxBytes) : truncateUtf8Head(text, maxBytes);

  const recentEvents: WorkerInspectEvent[] = self.durableStore
    ? self.durableStore
        .listEvents(taskId, 200)
        .slice(-MAX_INSPECT_ITEMS)
        .map((ev) => ({
          eventType: ev.eventType,
          summary: summarizeEventPayload(ev.eventType, ev.payload),
          createdAt: ev.createdAt,
        }))
    : (state?.events ?? []).slice(-MAX_INSPECT_ITEMS).map((ev) => ({ ...ev }));

  const recentMessages: WorkerMessage[] = self.durableStore
    ? self.durableStore.listMessages(taskId, MAX_INSPECT_ITEMS)
    : (state?.messages ?? []).slice(-MAX_INSPECT_ITEMS).map((msg) => ({ ...msg }));

  let outputTail: string | undefined;
  let outputMeta: WorkerInspectOutputMeta | undefined;
  let truncated = false;

  const receiptArtifactPath = findWorkerOutputArtifactPath(record.receipt);

  if (state?.inspector) {
    try {
      const raw = await state.inspector(safeTailLines, query);
      if (raw && typeof raw === "object" && "text" in raw && typeof raw.text === "string") {
        outputTail = raw.text;
        outputMeta = raw.meta;
        if (raw.truncated) {
          truncated = true;
        }
        const capped = capOutput(outputTail, MAX_INSPECT_OUTPUT_BYTES);
        outputTail = capped.value;
        if (capped.truncated) {
          truncated = true;
        }
      } else {
        const text = typeof raw === "string" ? raw : String(raw ?? "");
        if (explicitDrilldown) {
          const fromArtifact = receiptArtifactPath
            ? queryOutputFile(receiptArtifactPath, query, MAX_INSPECT_OUTPUT_BYTES)
            : null;
          if (fromArtifact) {
            outputTail = fromArtifact.text;
            outputMeta = fromArtifact.meta;
            truncated = fromArtifact.truncated;
          } else {
            const queried = queryOutputText(text, query, MAX_INSPECT_OUTPUT_BYTES);
            outputTail = queried.text;
            outputMeta = queried.meta;
            truncated = queried.truncated;
          }
        } else {
          const capped = capOutput(text, MAX_INSPECT_OUTPUT_BYTES);
          outputTail = capped.value;
          if (capped.truncated) {
            truncated = true;
          }
        }
      }
    } catch (err) {
      outputTail = `[inspector error: ${err instanceof Error ? err.message : String(err)}]`;
      const capped = capOutput(outputTail, MAX_INSPECT_OUTPUT_BYTES);
      outputTail = capped.value;
      if (capped.truncated) {
        truncated = true;
      }
    }
  }

  if (outputTail === undefined && receiptArtifactPath) {
    const fromArtifact = queryOutputFile(receiptArtifactPath, query, MAX_INSPECT_OUTPUT_BYTES);
    if (fromArtifact) {
      outputTail = fromArtifact.text;
      outputMeta = fromArtifact.meta;
      truncated = fromArtifact.truncated;
    }
  }

  if (outputTail === undefined || (!explicitDrilldown && outputTail.trim().length === 0)) {
    const fallbackParts: string[] = [];
    if (record.receipt) {
      fallbackParts.push(record.receipt.summary);
      const evidence = record.receipt.verification.evidence.trim();
      if (evidence.length > 0 && evidence !== record.receipt.summary.trim()) {
        fallbackParts.push(`Evidence: ${evidence}`);
      }
    } else if (record.error && record.error.trim().length > 0) {
      fallbackParts.push(`Error: ${record.error.trim()}`);
    }
    if (fallbackParts.length > 0) {
      const joinedFallback = fallbackParts.join("\n");
      if (explicitDrilldown) {
        const queried = queryOutputText(joinedFallback, query, MAX_INSPECT_OUTPUT_BYTES);
        outputTail = queried.text;
        outputMeta = queried.meta;
        if (queried.truncated) {
          truncated = true;
        }
      } else {
        const capped = capOutput(joinedFallback, MAX_INSPECT_OUTPUT_BYTES);
        outputTail = capped.value;
        if (capped.truncated) {
          truncated = true;
        }
      }
    }
  }

  const result: WorkerInspectResult = {
    taskId: record.taskId,
    workerKind: record.workerKind,
    status: record.status,
    goal: record.goal,
    blockKind: record.blockKind,
    blockReason: record.blockReason,
    recentEvents,
    recentMessages,
    outputTail,
    ...(outputMeta ? { outputMeta } : {}),
    truncated,
  };

  while (Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_INSPECT_TOTAL_BYTES) {
    result.truncated = true;
    if (result.recentMessages.length > 0) {
      result.recentMessages.shift();
    } else if (result.recentEvents.length > 0) {
      result.recentEvents.shift();
    } else if (result.outputMeta?.artifactPath) {
      result.outputMeta = { ...result.outputMeta, artifactPath: undefined };
    } else if (result.outputTail !== undefined && result.outputTail.length > 0) {
      const currentBytes = Buffer.byteLength(result.outputTail, "utf8");
      const nextBytes = Math.max(0, Math.floor(currentBytes / 2) - 1);
      const trimmed = capOutput(result.outputTail, nextBytes);
      result.outputTail = trimmed.value.length > 0 ? trimmed.value : undefined;
    } else if (result.outputMeta !== undefined) {
      result.outputMeta = undefined;
    } else if (result.blockReason && result.blockReason.length > 16) {
      const currentBytes = Buffer.byteLength(result.blockReason, "utf8");
      const nextBytes = Math.max(16, Math.floor(currentBytes / 2));
      result.blockReason = truncateUtf8Head(result.blockReason, nextBytes).value;
    } else if (result.goal.length > 16) {
      const currentBytes = Buffer.byteLength(result.goal, "utf8");
      const nextBytes = Math.max(16, Math.floor(currentBytes / 2));
      result.goal = truncateUtf8Head(result.goal, nextBytes).value;
    } else {
      break;
    }
  }

  return WorkerInspectResultSchema.parse(result);
}
