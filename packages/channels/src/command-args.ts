import { randomUUID } from "node:crypto";
import {
  type HerdrAgentSelection,
  parseAgentRef,
  type WorkerTaskSpec,
  type WorktreeMergeStrategy,
  WorktreeMergeStrategySchema,
} from "@pa/protocol";
import { computeNextRunAt } from "./cron-scheduler.js";

export function parseCronAddArgs(
  rawArgs: string,
): { name: string; expr: string; prompt: string } | null {
  const nameMatch = /^(\S+)\s+([\s\S]+)$/.exec(rawArgs.trim());
  if (!nameMatch) {
    return null;
  }
  const name = nameMatch[1] ?? "";
  const rest = (nameMatch[2] ?? "").trim();
  if (!name || !rest) {
    return null;
  }

  // Quoted schedule expression: /cron add <name> "<expr>" <prompt>
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0] ?? '"';
    const endQuoteIdx = rest.indexOf(quote, 1);
    if (endQuoteIdx <= 1) {
      return null;
    }
    const expr = rest.slice(1, endQuoteIdx).trim();
    const prompt = rest.slice(endQuoteIdx + 1).trim();
    if (!expr || !prompt) {
      return null;
    }
    return { name, expr, prompt };
  }

  const tokens = rest.split(/\s+/);
  // Try unquoted 5-field cron expression first when at least 6 tokens exist.
  if (tokens.length >= 6) {
    const fiveField = tokens.slice(0, 5).join(" ");
    try {
      computeNextRunAt(fiveField, new Date());
      const prompt = tokens.slice(5).join(" ").trim();
      if (prompt) {
        return { name, expr: fiveField, prompt };
      }
    } catch {
      // Fall back to single-token schedule expression.
    }
  }

  if (tokens.length >= 2) {
    const expr = tokens[0] ?? "";
    const prompt = tokens.slice(1).join(" ").trim();
    if (expr && prompt) {
      return { name, expr, prompt };
    }
  }

  return null;
}

export function parseRoutesLimit(rawArg: string, defaultLimit: number = 10): number | null {
  const trimmed = rawArg.trim();
  if (!trimmed) {
    return defaultLimit;
  }
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 1 || parsed > 100) {
    return null;
  }
  return parsed;
}

export type ParsedDispatchCommand =
  | { ok: true; spec: WorkerTaskSpec; summarySuffix?: string }
  | { ok: false; title: string; message: string };

export type ParsedWorktreesCommand =
  | { ok: true; action: "list" }
  | { ok: true; action: "prune"; force: boolean }
  | { ok: false; title: string; message: string };

export function parseWorktreesCommand(line: string): ParsedWorktreesCommand {
  const trimmed = line.trim();
  const rest =
    trimmed === "/worktrees"
      ? ""
      : trimmed.startsWith("/worktrees ")
        ? trimmed.slice("/worktrees".length).trim()
        : trimmed;
  if (!rest) {
    return { ok: true, action: "list" };
  }
  const tokens = rest.split(/\s+/).filter(Boolean);
  if (tokens[0] === "prune") {
    if (tokens.length === 1) {
      return { ok: true, action: "prune", force: false };
    }
    if (tokens.length === 2 && tokens[1] === "--force") {
      return { ok: true, action: "prune", force: true };
    }
  }
  return {
    ok: false,
    title: "Usage",
    message: "Usage: /worktrees [prune [--force]]",
  };
}

/**
 * Builds a fast, read-only health self-check `[System]` card without leaking any secrets.
 */
export type CostWindow = "today" | "7d" | "30d";

export function parseCostWindow(rawArg: string): CostWindow | null {
  const trimmed = rawArg.trim().toLowerCase();
  if (!trimmed || trimmed === "today") {
    return "today";
  }
  if (trimmed === "7d" || trimmed === "30d") {
    return trimmed;
  }
  return null;
}

export type ParsedMergeCommand =
  | { ok: true; taskId: string; strategy?: WorktreeMergeStrategy }
  | { ok: false; title: string; message: string };

export function parseMergeCommand(line: string): ParsedMergeCommand {
  const usage: ParsedMergeCommand = {
    ok: false,
    title: "Usage",
    message: "Usage: /merge <taskId> [--strategy=squash|ff-only|merge]",
  };
  const trimmed = line.trim();
  const rest =
    trimmed === "/merge"
      ? ""
      : trimmed.startsWith("/merge ")
        ? trimmed.slice("/merge".length).trim()
        : trimmed;
  if (!rest) {
    return usage;
  }

  const tokens = rest.split(/\s+/).filter(Boolean);
  let taskId: string | undefined;
  let strategy: WorktreeMergeStrategy | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith("--strategy=")) {
      const rawStrategy = token.slice("--strategy=".length);
      const parsedStrategy = WorktreeMergeStrategySchema.safeParse(rawStrategy);
      if (!parsedStrategy.success) {
        return {
          ok: false,
          title: "Invalid Strategy",
          message: `Unsupported merge strategy "${rawStrategy}". Use squash, ff-only, or merge.`,
        };
      }
      strategy = parsedStrategy.data;
      continue;
    }
    if (token === "--strategy") {
      const rawStrategy = tokens[i + 1];
      if (!rawStrategy) {
        return usage;
      }
      const parsedStrategy = WorktreeMergeStrategySchema.safeParse(rawStrategy);
      if (!parsedStrategy.success) {
        return {
          ok: false,
          title: "Invalid Strategy",
          message: `Unsupported merge strategy "${rawStrategy}". Use squash, ff-only, or merge.`,
        };
      }
      strategy = parsedStrategy.data;
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      return usage;
    }
    if (taskId !== undefined) {
      return usage;
    }
    taskId = token;
  }

  if (!taskId) {
    return usage;
  }
  const normalizedTaskId = parseAgentRef(taskId);
  if (!normalizedTaskId) {
    return usage;
  }
  return strategy
    ? { ok: true, taskId: normalizedTaskId, strategy }
    : { ok: true, taskId: normalizedTaskId };
}

export type ParsedCancelWaveCommand =
  { ok: true; waveId: string } | { ok: false; title: string; message: string };

export function parseCancelWaveCommand(line: string): ParsedCancelWaveCommand {
  const usage: ParsedCancelWaveCommand = {
    ok: false,
    title: "Usage",
    message: "Usage: /cancel-wave <waveId>",
  };
  const trimmed = line.trim();
  const rest =
    trimmed === "/cancel-wave"
      ? ""
      : trimmed.startsWith("/cancel-wave ")
        ? trimmed.slice("/cancel-wave".length).trim()
        : trimmed;
  if (!rest) {
    return usage;
  }
  const tokens = rest.split(/\s+/).filter(Boolean);
  if (tokens.length !== 1 || !tokens[0]) {
    return usage;
  }
  return { ok: true, waveId: tokens[0] };
}

export function parseDispatchArgs(
  rawRest: string,
  cwd: string = process.cwd(),
  repoRoot?: string,
): ParsedDispatchCommand {
  const rest = rawRest.trim();
  const spaceIdx = rest.indexOf(" ");
  const kind = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).trim();

  if (kind === "dreaming") {
    const tail = spaceIdx === -1 ? "" : rest.slice(spaceIdx + 1).trim();
    const force = tail === "force" || tail === "--force";
    const goal = tail && !force ? tail : "Run dreaming memory consolidation";
    const taskId = `dreaming-${randomUUID().slice(0, 8)}`;
    return {
      ok: true,
      spec: {
        taskId,
        workerKind: "dreaming",
        goal,
        instructions: goal,
        metadata: { triggerMode: "manual", force },
      },
      ...(force ? { summarySuffix: " (force=true)" } : {}),
    };
  }

  if (spaceIdx === -1) {
    return {
      ok: false,
      title: "Usage",
      message:
        "/dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <goal>",
    };
  }

  let goal = rest.slice(spaceIdx + 1).trim();
  let herdrAgent: HerdrAgentSelection | undefined;
  if (kind === "herdr") {
    const nextSpace = goal.indexOf(" ");
    const maybeAgent = nextSpace === -1 ? goal : goal.slice(0, nextSpace);
    if (
      maybeAgent === "auto" ||
      maybeAgent === "agy" ||
      maybeAgent === "codex" ||
      maybeAgent === "devin" ||
      maybeAgent === "gemini" ||
      maybeAgent === "pi"
    ) {
      herdrAgent = maybeAgent;
      goal = nextSpace === -1 ? "" : goal.slice(nextSpace + 1).trim();
    } else {
      herdrAgent = "auto";
    }
    if (!goal) {
      return {
        ok: false,
        title: "Usage",
        message: "/dispatch herdr [auto|agy|codex|devin|gemini|pi] <goal>",
      };
    }
  }

  if (
    kind !== "pi" &&
    kind !== "headless" &&
    kind !== "ego" &&
    kind !== "sedna" &&
    kind !== "cua" &&
    kind !== "herdr"
  ) {
    return {
      ok: false,
      title: "Invalid Worker",
      message: `Unsupported workerKind "${kind}". Use "pi", "headless", "ego", "sedna", "cua", "herdr", or "dreaming".`,
    };
  }

  const taskId = `${kind}-${randomUUID().slice(0, 8)}`;
  const normalizedRepoRoot = repoRoot?.trim() || undefined;
  return {
    ok: true,
    spec: {
      taskId,
      workerKind: kind,
      ...(herdrAgent ? { herdrAgent } : {}),
      goal,
      instructions: goal,
      cwd,
      ...(normalizedRepoRoot && (kind === "pi" || kind === "herdr")
        ? { repoRoot: normalizedRepoRoot }
        : {}),
    },
  };
}
