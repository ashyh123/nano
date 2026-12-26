import { MemoryStore, type OfflineRecallEvalResult } from "@pa/memory";

export interface EvalFeedbackSignalInput {
  category: "dream_conflict" | "worker_first_pass";
  signalType: string;
  sourceSessionId?: string;
  sourceTraceId?: string;
  input: string;
  expected?: string;
  antiPattern?: string;
}

export function recordEvalFeedbackSafe(
  memory: MemoryStore,
  input: EvalFeedbackSignalInput,
  log?: (msg: string) => void,
): void {
  try {
    const trimmedInput = input.input.trim();
    if (!trimmedInput) {
      return;
    }
    memory.evals.recordFeedbackSignal({
      ...input,
      input: trimmedInput,
    });
  } catch (err) {
    log?.(`eval feedback record error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function runOfflineRecallEvalForMemory(
  memory: MemoryStore,
): Promise<OfflineRecallEvalResult> {
  return memory.evals.runOfflineRecallEval(async (query) => {
    const res = await memory.l1.recallHybrid(query, { limit: 5 });
    return [
      ...res.slots.map((s) => `${s.key}: ${s.value}`),
      ...res.topics.map((t) => `${t.title}: ${t.summary}`),
      ...res.narratives.map((n) => n.content),
    ];
  });
}
