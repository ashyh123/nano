import { randomUUID } from "node:crypto";
import {
  type DurableWaveRecord,
  type LayeredCard,
  LayeredCardSchema,
  type WorkerInspectResult,
  type WorktreeMergeResult,
  type WorktreeSummary,
} from "@pa/protocol";
import {
  type CancelWaveResult,
  type DiscardWorktreeResult,
  type HerdrPoolAgentStatus,
  type InstalledAgentCheck,
  type PruneOrphanWorktreesResult,
  type TaskStatus,
  TaskSupervisor,
  type TernSessionInfo,
  type TernStatus,
} from "@pa/supervisor";
import { makeSystemCard } from "./formatter.js";

export function formatTernStatusBody(params: {
  status: TernStatus;
  sessions: TernSessionInfo[];
  agents: InstalledAgentCheck[];
  pool: HerdrPoolAgentStatus[];
}): string {
  const { status, sessions, agents, pool } = params;
  const agentLines = agents.map(
    (a) => `  - ${a.kind}: ${a.installed ? `installed (${a.path})` : "missing"}`,
  );
  const poolLines = pool.map((entry) => {
    const cooldown = entry.coolingDown
      ? ` (cooldown ${Math.ceil(entry.cooldownRemainingMs / 1000)}s)`
      : "";
    return `  - ${entry.agent}: ${entry.active}/${entry.limit}${cooldown}`;
  });
  const lines = [
    `Tern Daemon Available: ${status.available}`,
    `Sessions: ${status.sessionCount} (listed: ${sessions.length}) | Panes: ${status.paneCount} | Clients: ${status.clientCount}`,
    "Installed CLIs:",
    ...agentLines,
  ];
  if (poolLines.length > 0) {
    lines.push("Overflow Pool:", ...poolLines);
  }
  return lines.join("\n");
}

export function formatWorktreesBody(items: WorktreeSummary[]): string {
  if (items.length === 0) {
    return "No active or managed worktrees found.";
  }
  return items
    .map(
      (item) =>
        `- [${item.state}] ${item.taskId ?? "(orphan)"} branch=${item.branch ?? "n/a"} ahead=${item.aheadCount} dirty=${item.dirty} files=${item.changedFilesCount} path=${item.worktreePath}`,
    )
    .join("\n");
}

export function formatPruneWorktreesBody(res: PruneOrphanWorktreesResult): string {
  if (res.pruned.length === 0 && res.skippedDirty.length === 0) {
    return "No orphan worktrees to prune.";
  }
  const lines: string[] = [];
  if (res.pruned.length > 0) {
    lines.push(`Pruned (${res.pruned.length}):`);
    for (const wtPath of res.pruned) {
      lines.push(`- ${wtPath}`);
    }
  } else {
    lines.push("Pruned (0): none");
  }
  if (res.skippedDirty.length > 0) {
    lines.push(
      `Skipped dirty (${res.skippedDirty.length}): (use /worktrees prune --force to remove)`,
    );
    for (const wtPath of res.skippedDirty) {
      lines.push(`- ${wtPath}`);
    }
  }
  return lines.join("\n");
}

export function formatMergeResultCard(result: WorktreeMergeResult): LayeredCard {
  let title: string;
  let status: string;
  const lines: string[] = [result.message];

  switch (result.status) {
    case "merged": {
      const isAlreadyMerged = result.message.toLowerCase().includes("already merged");
      title = isAlreadyMerged ? "Worktree Already Merged" : "Worktree Merged";
      status = "completed";
      if (result.strategy) lines.push(`Strategy: ${result.strategy}`);
      if (result.branch) lines.push(`Branch: ${result.branch}`);
      if (result.targetBranch) lines.push(`Target: ${result.targetBranch}`);
      if (result.commitSha) lines.push(`Commit: ${result.commitSha}`);
      lines.push(`Cleaned: ${result.cleaned}`);
      break;
    }
    case "no_changes":
      title = "Worktree Has No Changes";
      status = "completed";
      lines.push(`Cleaned: ${result.cleaned}`);
      break;
    case "conflict":
      title = "Worktree Merge Conflict";
      status = "blocked";
      if (result.conflictedFiles.length > 0) {
        lines.push("Conflicted files:");
        for (const file of result.conflictedFiles) {
          lines.push(`- ${file}`);
        }
      }
      lines.push(`Resolve conflicts in the worktree or run /discard ${result.taskId}.`);
      break;
    case "dirty_main_repo":
      title = "Main Repo Dirty";
      status = "blocked";
      lines.push("Commit or stash changes in the main repo before merging.");
      break;
    case "missing_worktree":
      title = result.message.toLowerCase().includes("already discarded")
        ? "Worktree Already Discarded"
        : "Worktree Not Found";
      status = "failed";
      break;
    case "error":
      title = "Worktree Merge Failed";
      status = "failed";
      break;
    default: {
      const _exhaustive: never = result.status;
      return _exhaustive;
    }
  }

  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title,
    body: lines.join("\n"),
    taskId: result.taskId,
    status,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

export function formatCancelWaveCard(result: CancelWaveResult): LayeredCard {
  const lines = [
    `WaveId: ${result.waveId}`,
    `Status: ${result.status}`,
    result.cancelledTaskIds.length > 0
      ? `CancelledTasks (${result.cancelledTaskIds.length}): ${result.cancelledTaskIds.join(", ")}`
      : "CancelledTasks: none",
  ];
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title:
      result.status === "cancelled"
        ? `Wave Cancelled (${result.waveId})`
        : `Wave Cancel Result (${result.waveId})`,
    body: lines.join("\n"),
    status: result.status,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

export function formatSettledInterruptedWavesCard(
  waves: DurableWaveRecord[],
  getTaskStatus: (taskId: string) => TaskStatus | undefined,
): LayeredCard {
  const lines = waves.map((wave) => {
    let completed = 0;
    let interrupted = 0;
    let failed = 0;
    let cancelled = 0;
    for (const taskId of wave.taskIds) {
      const status = getTaskStatus(taskId);
      if (status === "completed") completed += 1;
      else if (status === "interrupted") interrupted += 1;
      else if (status === "failed") failed += 1;
      else if (status === "cancelled") cancelled += 1;
    }
    const extraParts: string[] = [];
    if (failed > 0) extraParts.push(`失败 ${failed}`);
    if (cancelled > 0) extraParts.push(`已取消 ${cancelled}`);
    const extra = extraParts.length > 0 ? `，${extraParts.join("，")}` : "";
    const goalSuffix = wave.goal ? ` — ${wave.goal}` : "";
    return `- ${wave.waveId} [${wave.status}] 已完成 ${completed}/${wave.totalCount}，中断 ${interrupted}${extra}${goalSuffix}`;
  });
  return makeSystemCard(`Recovered ${waves.length} Interrupted Wave(s)`, lines.join("\n"));
}

export function formatDiscardResultCard(result: DiscardWorktreeResult): LayeredCard {
  let title: string;
  let status: string;

  switch (result.status) {
    case "discarded":
      title = "Worktree Discarded";
      status = "discarded";
      break;
    case "already_discarded":
      title = "Worktree Already Discarded";
      status = "discarded";
      break;
    case "already_merged":
      title = "Worktree Already Merged";
      status = "merged";
      break;
    case "missing_worktree":
      title = "Worktree Not Found";
      status = "failed";
      break;
    case "error":
      title = "Worktree Discard Failed";
      status = "failed";
      break;
    default: {
      const _exhaustive: never = result.status;
      return _exhaustive;
    }
  }

  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title,
    body: result.message,
    taskId: result.taskId,
    status,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

export function formatTasksBody(supervisor: TaskSupervisor): string {
  const tasks = supervisor.listTasks();
  if (tasks.length === 0) {
    return "No tasks dispatched yet.";
  }
  return tasks
    .map(
      (t) =>
        `${t.taskId} [${t.workerKind}] status=${t.status} goal="${t.goal}"${t.blockReason ? ` (${t.blockReason})` : ""}`,
    )
    .join("\n");
}

export function formatInspectBody(snapshot: WorkerInspectResult): string {
  const lines: string[] = [
    `Worker: ${snapshot.workerKind} | Status: ${snapshot.status}`,
    `Goal: ${snapshot.goal}`,
  ];
  if (snapshot.blockKind || snapshot.blockReason) {
    lines.push(
      `Block: ${snapshot.blockKind ?? "blocked"}${snapshot.blockReason ? ` — ${snapshot.blockReason}` : ""}`,
    );
  }
  if (snapshot.recentEvents.length > 0) {
    lines.push("Recent Events:");
    for (const ev of snapshot.recentEvents) {
      lines.push(`  - [${ev.eventType}] ${ev.summary}`);
    }
  } else {
    lines.push("Recent Events: none");
  }
  if (snapshot.recentMessages.length > 0) {
    lines.push("Recent Messages:");
    for (const msg of snapshot.recentMessages) {
      lines.push(`  - [${msg.direction}/${msg.mode}] ${msg.text}`);
    }
  } else {
    lines.push("Recent Messages: none");
  }
  if (snapshot.outputMeta) {
    const metaParts: string[] = [
      `total=${snapshot.outputMeta.totalLines} lines / ${snapshot.outputMeta.totalBytes} bytes`,
    ];
    if (snapshot.outputMeta.mode) {
      metaParts.push(`mode=${snapshot.outputMeta.mode}`);
    }
    if (snapshot.outputMeta.matchCount !== undefined) {
      metaParts.push(`matches=${snapshot.outputMeta.matchCount}`);
    }
    if (snapshot.outputMeta.artifactPath) {
      metaParts.push(`artifact=${snapshot.outputMeta.artifactPath}`);
    }
    lines.push(`Output Meta: ${metaParts.join(" | ")}`);
  }
  if (snapshot.outputTail !== undefined) {
    lines.push(`Output Tail (truncated=${snapshot.truncated}):`);
    lines.push(snapshot.outputTail.trimEnd() || "(empty)");
  } else {
    lines.push(`Output Tail: (none, truncated=${snapshot.truncated})`);
  }
  return lines.join("\n");
}
