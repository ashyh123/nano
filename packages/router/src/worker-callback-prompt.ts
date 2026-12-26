import { formatAgentRef, type WorkerInspectQuery } from "@pa/protocol";
import { truncateMiddle } from "@pa/workers";
import {
  formatArtifactLabel,
  formatDuration,
  formatReportBasisLine,
  WORKER_CALLBACK_MAX_ARTIFACTS,
  WORKER_CALLBACK_MAX_FILE_TRAILS,
  WORKER_CALLBACK_PROMPT_MAX_BYTES,
  WORKER_CALLBACK_STDERR_MAX_CHARS,
} from "./completion-report.js";
import type { WaveCompletionMeta, WorkerCompletionUpdate } from "./router-types.js";

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function truncateUtf8Safe(text: string, maxBytes: number, ellipsis = "…"): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (utf8Bytes(text) <= maxBytes) {
    return text;
  }
  const ellipsisBytes = utf8Bytes(ellipsis);
  if (maxBytes <= ellipsisBytes) {
    let out = "";
    let used = 0;
    for (const ch of text) {
      const b = utf8Bytes(ch);
      if (used + b > maxBytes) {
        break;
      }
      out += ch;
      used += b;
    }
    return out;
  }
  const targetBytes = maxBytes - ellipsisBytes;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const b = utf8Bytes(ch);
    if (used + b > targetBytes) {
      break;
    }
    out += ch;
    used += b;
  }
  return `${out}${ellipsis}`;
}

function capCallbackText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return { text: trimmed, truncated: false };
  }
  return { text: truncateMiddle(trimmed, maxChars), truncated: true };
}

/**
 * Content fingerprint for `inspect_worker` change detection: the query mode/key,
 * the number of recent events, and the output snippet.
 */
export function inspectFingerprint(
  snapshot: {
    recentEvents: readonly unknown[];
    outputTail?: string;
    outputMeta?: { mode?: string };
  },
  queryKey = "tail",
): string {
  return `${queryKey}:${snapshot.recentEvents.length}:${snapshot.outputTail ?? ""}`;
}

export function buildInspectDrilldownQuery(params: {
  tailLines?: number;
  head?: number;
  range?: { startLine: number; endLine: number };
  grep?: string;
}): {
  explicit: boolean;
  queryKey: string;
  arg: number | WorkerInspectQuery;
} {
  const grep = typeof params.grep === "string" ? params.grep.trim() : undefined;
  const hasGrep = Boolean(grep && grep.length > 0);
  const hasRange =
    params.range !== undefined &&
    Number.isFinite(params.range.startLine) &&
    Number.isFinite(params.range.endLine);
  const hasHead = params.head !== undefined && Number.isFinite(params.head);

  if (!hasGrep && !hasRange && !hasHead) {
    return {
      explicit: false,
      queryKey: "tail",
      arg: params.tailLines ?? 30,
    };
  }

  const query: WorkerInspectQuery = {
    ...(params.tailLines !== undefined
      ? { tailLines: Math.max(1, Math.floor(params.tailLines)) }
      : {}),
    ...(hasHead ? { head: Math.max(1, Math.floor(params.head as number)) } : {}),
    ...(hasRange
      ? {
          range: {
            startLine: Math.max(1, Math.floor((params.range as { startLine: number }).startLine)),
            endLine: Math.max(1, Math.floor((params.range as { endLine: number }).endLine)),
          },
        }
      : {}),
    ...(hasGrep ? { grep } : {}),
  };

  const queryKey = hasGrep
    ? `grep:${grep}`
    : hasRange
      ? `range:${query.range?.startLine}-${query.range?.endLine}`
      : `head:${query.head}`;

  return {
    explicit: true,
    queryKey,
    arg: query,
  };
}

interface CallbackBlockRenderState {
  summaryText: string;
  evidenceText?: string;
  stderrText?: string;
  fileTrailCount: number;
  artifactCount: number;
  includeGoal: boolean;
  includeBasis: boolean;
  includeWorktree: boolean;
  includeNextActions: boolean;
  compactHeader: boolean;
  droppedNotice: boolean;
}

function formatCallbackSkeletonLine(u: WorkerCompletionUpdate, idx: number): string {
  const indexLabel = u.waveIndex !== undefined ? ` #${u.waveIndex}` : "";
  return `### Task ${idx + 1}${indexLabel} [${u.workerKind}] ${u.outcome} (taskId: ${u.taskId})`;
}

function renderCallbackTaskBlock(
  u: WorkerCompletionUpdate,
  idx: number,
  state: CallbackBlockRenderState,
): string {
  const lines: string[] = [
    state.compactHeader ? formatCallbackSkeletonLine(u, idx) : `### Task ${idx + 1}`,
  ];
  if (state.includeGoal && u.goal?.trim()) {
    lines.push(`- Goal: ${u.goal.trim()}`);
  }
  if (!state.compactHeader) {
    lines.push(`- Worker: ${u.workerKind}`);
    lines.push(`- Outcome: ${u.outcome}`);
  }
  if (u.durationMs !== undefined && Number.isFinite(u.durationMs) && u.durationMs >= 0) {
    lines.push(`- Duration: ${formatDuration(u.durationMs)}`);
  }
  lines.push(`- Summary: ${state.summaryText}`);
  if (state.includeBasis && u.report) {
    const basisLine = formatReportBasisLine(u.report);
    if (basisLine.length > 0) {
      lines.push(`- ${basisLine}`);
    }
  }
  if (state.evidenceText) {
    lines.push(`- Evidence:\n${state.evidenceText}`);
  }
  if (state.stderrText) {
    lines.push(`- Stderr:\n${state.stderrText}`);
  }
  if (u.fileTrails && u.fileTrails.length > 0 && state.fileTrailCount > 0) {
    const trails = u.fileTrails
      .slice(0, state.fileTrailCount)
      .map((t) => `${t.path} (${t.changeType})`);
    const extraCount = u.fileTrails.length - trails.length;
    lines.push(`- Files: ${trails.join(", ")}${extraCount > 0 ? ` (+${extraCount} more)` : ""}`);
  }
  if (u.artifacts && u.artifacts.length > 0 && state.artifactCount > 0) {
    const arts = u.artifacts.slice(0, state.artifactCount).map(formatArtifactLabel);
    const extraCount = u.artifacts.length - arts.length;
    lines.push(`- Artifacts: ${arts.join(", ")}${extraCount > 0 ? ` (+${extraCount} more)` : ""}`);
  }
  if (state.includeWorktree && u.worktree?.state === "pending_merge") {
    const branchInfo = u.worktree.branch ? ` (branch: ${u.worktree.branch})` : "";
    lines.push(
      `- Worktree: pending_merge${branchInfo}; worktree 已保留，可提示用户使用 /merge ${u.taskId} 合并到主分支或 /discard ${u.taskId} 丢弃改动。`,
    );
  } else if (state.includeWorktree && u.worktree?.state === "conflict") {
    const branchInfo = u.worktree.branch ? ` (branch: ${u.worktree.branch})` : "";
    lines.push(
      `- Worktree: conflict${branchInfo}; 存在合并冲突且已保留现场，请提醒用户手动解决或使用 /discard ${u.taskId} 丢弃改动。`,
    );
  }
  if (state.includeNextActions && u.nextActions && u.nextActions.length > 0) {
    lines.push(`- NextActions: ${u.nextActions.join("; ")}`);
  }
  if (state.droppedNotice) {
    lines.push(`- (已裁剪部分详情，可用 inspect_worker("${formatAgentRef(u.taskId)}") 下钻查看)`);
  }
  return lines.join("\n");
}

function createInitialCallbackBlockState(
  u: WorkerCompletionUpdate,
  compactHeader: boolean,
): CallbackBlockRenderState {
  const trimmedEvidence = u.evidence?.trim();
  const cappedStderr =
    u.outcome === "failed" && u.stderr?.trim()
      ? capCallbackText(u.stderr, WORKER_CALLBACK_STDERR_MAX_CHARS)
      : undefined;
  return {
    summaryText: u.summary.trim() || u.outcome,
    evidenceText: trimmedEvidence && trimmedEvidence.length > 0 ? trimmedEvidence : undefined,
    stderrText: cappedStderr?.text,
    fileTrailCount: u.fileTrails
      ? Math.min(u.fileTrails.length, WORKER_CALLBACK_MAX_FILE_TRAILS)
      : 0,
    artifactCount: u.artifacts ? Math.min(u.artifacts.length, WORKER_CALLBACK_MAX_ARTIFACTS) : 0,
    includeGoal: Boolean(u.goal?.trim()),
    includeBasis: Boolean(u.report),
    includeWorktree: Boolean(
      u.worktree?.state === "pending_merge" || u.worktree?.state === "conflict",
    ),
    includeNextActions: Boolean(u.nextActions && u.nextActions.length > 0),
    compactHeader,
    droppedNotice: Boolean(cappedStderr?.truncated),
  };
}

function shrinkFieldToFit(
  u: WorkerCompletionUpdate,
  idx: number,
  state: CallbackBlockRenderState,
  field: "evidenceText" | "stderrText" | "summaryText",
  budget: number,
): boolean {
  const original = state[field];
  if (!original) {
    return false;
  }
  const withoutField = { ...state, [field]: field === "summaryText" ? "" : undefined };
  const baseBytes = utf8Bytes(renderCallbackTaskBlock(u, idx, withoutField));
  const fieldLabelBytes =
    field === "evidenceText"
      ? utf8Bytes("\n- Evidence:\n")
      : field === "stderrText"
        ? utf8Bytes("\n- Stderr:\n")
        : 0;
  const available = budget - baseBytes - fieldLabelBytes;
  if (available <= 0) {
    return false;
  }
  if ((field === "evidenceText" || field === "stderrText") && available < 16) {
    return false;
  }
  const candidate =
    field === "evidenceText" || field === "stderrText"
      ? truncateMiddle(original, { maxChars: available, maxBytes: available })
      : truncateUtf8Safe(original, available);
  if (candidate.length === 0) {
    return false;
  }
  const nextState = { ...state, [field]: candidate };
  const nextRendered = renderCallbackTaskBlock(u, idx, nextState);
  if (utf8Bytes(nextRendered) <= budget) {
    state[field] = candidate;
    return true;
  }
  return false;
}

function trimCallbackBlockToBudget(u: WorkerCompletionUpdate, idx: number, budget: number): string {
  const state = createInitialCallbackBlockState(u, true);
  let rendered = renderCallbackTaskBlock(u, idx, state);
  if (utf8Bytes(rendered) <= budget) {
    return rendered;
  }

  const fits = () => {
    rendered = renderCallbackTaskBlock(u, idx, state);
    return utf8Bytes(rendered) <= budget;
  };

  // Strict degradation order: evidence -> stderr -> fileTrails -> artifacts -> summary
  if (state.evidenceText) {
    state.droppedNotice = true;
    if (shrinkFieldToFit(u, idx, state, "evidenceText", budget) && fits()) {
      return rendered;
    }
    state.evidenceText = undefined;
    if (fits()) {
      return rendered;
    }
  }

  if (state.stderrText) {
    state.droppedNotice = true;
    if (shrinkFieldToFit(u, idx, state, "stderrText", budget) && fits()) {
      return rendered;
    }
    state.stderrText = undefined;
    if (fits()) {
      return rendered;
    }
  }

  while (state.fileTrailCount > 0) {
    state.droppedNotice = true;
    state.fileTrailCount -= 1;
    if (fits()) {
      return rendered;
    }
  }

  while (state.artifactCount > 0) {
    state.droppedNotice = true;
    state.artifactCount -= 1;
    if (fits()) {
      return rendered;
    }
  }

  state.droppedNotice = true;
  if (shrinkFieldToFit(u, idx, state, "summaryText", budget) && fits()) {
    return rendered;
  }

  // Drop lower-priority metadata lines before losing the summary or skeleton
  for (const key of [
    "includeNextActions",
    "includeBasis",
    "includeGoal",
    "includeWorktree",
    "droppedNotice",
  ] as const) {
    if (state[key]) {
      state[key] = false;
      if (fits()) {
        return rendered;
      }
    }
  }

  if (shrinkFieldToFit(u, idx, state, "summaryText", budget) && fits()) {
    return rendered;
  }

  const skeleton = formatCallbackSkeletonLine(u, idx);
  return truncateUtf8Safe(skeleton, budget);
}

export function formatWorkerCompletionPrompt(
  updates: readonly WorkerCompletionUpdate[],
  waveMeta?: WaveCompletionMeta,
): string {
  const shouldSortByWaveIndex =
    waveMeta !== undefined || updates.some((u) => u.waveIndex !== undefined);
  const orderedUpdates = shouldSortByWaveIndex
    ? updates
        .map((u, originalIdx) => ({ u, originalIdx }))
        .sort((a, b) => {
          const ai = a.u.waveIndex ?? Number.POSITIVE_INFINITY;
          const bi = b.u.waveIndex ?? Number.POSITIVE_INFINITY;
          if (ai !== bi) {
            return ai - bi;
          }
          return a.originalIdx - b.originalIdx;
        })
        .map((entry) => entry.u)
    : [...updates];

  let header: string;
  if (waveMeta) {
    const completedCount = orderedUpdates.filter((u) => u.outcome === "completed").length;
    const failedCount = orderedUpdates.length - completedCount;
    const goalTrimmed = waveMeta.goal?.trim();
    const goalPart = goalTrimmed ? ` | goal: ${goalTrimmed}` : "";
    const statusPart = waveMeta.status ? ` | status: ${waveMeta.status}` : "";
    header = `[后台任务波次完成通知 (${orderedUpdates.length} 项) | waveId: ${waveMeta.waveId}${goalPart}${statusPart} | 成功 ${completedCount} / 失败 ${failedCount} / Worker Completion Callback]`;
  } else {
    header =
      orderedUpdates.length === 1
        ? "[后台任务完成通知 / Worker Completion Callback]"
        : `[后台任务批量完成通知 (${orderedUpdates.length} 项) / Worker Completion Callback]`;
  }

  const instructions = [
    "请直接向用户汇报以下后台任务结果，使用简洁、口语化的中文（如果用户上下文是英文则匹配其语言）。",
    "要求：",
    "- 直接说清结果、关键发现或改动；不要输出原始 JSON、内部术语（worker、receipt 等）或工具名，除非排查问题需要否则不要堆砌原始 taskId。",
    "- 如果任务失败、超时、被取消或被中断，请清楚说明原因，并询问用户是否需要重试或调整方案。",
    "- 如果有多项任务完成，请合并为一条条理清晰的回复覆盖全部任务。",
    '- 只需输出一条简短的结论（数据要点/结论）；若任务产出了数值/指标类结果，请在结论后追加一个 JSON 块声明口径与基线：{"metricName":"口径名称","baseline":"对比基线","change":"变化"}；无数值数据则不要输出 JSON。',
    "- 如需补充上下文，仅可使用只读工具查询记忆或任务状态，不要再次派发任务或向 worker 发消息。",
  ].join("\n");

  const fullBlocks = orderedUpdates.map((u, idx) =>
    renderCallbackTaskBlock(u, idx, createInitialCallbackBlockState(u, false)),
  );
  const fullPrompt = [header, "", instructions, "", ...fullBlocks].join("\n");
  if (utf8Bytes(fullPrompt) <= WORKER_CALLBACK_PROMPT_MAX_BYTES) {
    return fullPrompt;
  }

  if (orderedUpdates.length === 0) {
    return truncateUtf8Safe(fullPrompt, WORKER_CALLBACK_PROMPT_MAX_BYTES);
  }

  const primaryRef = orderedUpdates[0]?.taskId
    ? formatAgentRef(orderedUpdates[0].taskId)
    : "agent://<taskId>";
  const budgetKb = Math.round(WORKER_CALLBACK_PROMPT_MAX_BYTES / 1024);
  const truncationNotice =
    orderedUpdates.length === 1
      ? `[提示：回调总内容超过 ${budgetKb}KB 预算，部分详情已按优先级裁剪；如需查看完整内容请调用 inspect_worker("${primaryRef}") 下钻。]`
      : `[提示：回调总内容超过 ${budgetKb}KB 预算，部分详情已按优先级裁剪；如需查看完整内容请调用 inspect_worker("${primaryRef}") 等按 taskId 下钻。]`;
  const skeletons = orderedUpdates.map((u, idx) => formatCallbackSkeletonLine(u, idx));
  const skeletonBytes = skeletons.map((s) => utf8Bytes(s));
  const totalSkeletonBytes = skeletonBytes.reduce((sum, n) => sum + n, 0);

  let preamble = [header, "", instructions, ""].join("\n");
  // Reserve separator bytes for joining [preamble, ...blocks, truncationNotice] with "\n"
  const joinOverhead = orderedUpdates.length + 1;
  const minNoticeAndSkeletonBytes = utf8Bytes(truncationNotice) + totalSkeletonBytes + joinOverhead;
  const maxPreambleBytes = Math.max(
    0,
    WORKER_CALLBACK_PROMPT_MAX_BYTES - minNoticeAndSkeletonBytes,
  );
  if (utf8Bytes(preamble) > maxPreambleBytes) {
    preamble = truncateUtf8Safe(preamble, maxPreambleBytes);
  }

  const fixedBytes = utf8Bytes(preamble) + minNoticeAndSkeletonBytes;
  const remainingBytes = Math.max(0, WORKER_CALLBACK_PROMPT_MAX_BYTES - fixedBytes);

  const compactFullBlocks = orderedUpdates.map((u, idx) =>
    renderCallbackTaskBlock(u, idx, createInitialCallbackBlockState(u, true)),
  );
  const fullNeeds = compactFullBlocks.map((b, i) =>
    Math.max(0, utf8Bytes(b) - (skeletonBytes[i] ?? 0)),
  );
  const weights = orderedUpdates.map((u) => (u.outcome !== "completed" ? 1.5 : 1));
  const extraBudgets = new Array<number>(orderedUpdates.length).fill(0);
  const active = new Set<number>(orderedUpdates.map((_, i) => i));
  let pool = remainingBytes;

  while (active.size > 0 && pool > 0) {
    let totalWeight = 0;
    for (const i of active) {
      totalWeight += weights[i] ?? 1;
    }
    let settledAny = false;
    for (const i of [...active]) {
      const w = weights[i] ?? 1;
      const share = Math.floor((pool * w) / totalWeight);
      const need = fullNeeds[i] ?? 0;
      if (need <= share) {
        extraBudgets[i] = need;
        pool -= need;
        active.delete(i);
        settledAny = true;
      }
    }
    if (!settledAny) {
      let allocated = 0;
      const activeList = [...active];
      for (let k = 0; k < activeList.length; k += 1) {
        const i = activeList[k] as number;
        const w = weights[i] ?? 1;
        const share =
          k === activeList.length - 1 ? pool - allocated : Math.floor((pool * w) / totalWeight);
        extraBudgets[i] = Math.max(0, share);
        allocated += extraBudgets[i] ?? 0;
      }
      break;
    }
  }

  const trimmedBlocks = orderedUpdates.map((u, idx) =>
    trimCallbackBlockToBudget(u, idx, (skeletonBytes[idx] ?? 0) + (extraBudgets[idx] ?? 0)),
  );

  const assembled = [preamble, ...trimmedBlocks, truncationNotice].join("\n");
  if (utf8Bytes(assembled) <= WORKER_CALLBACK_PROMPT_MAX_BYTES) {
    return assembled;
  }
  return truncateUtf8Safe(assembled, WORKER_CALLBACK_PROMPT_MAX_BYTES);
}
