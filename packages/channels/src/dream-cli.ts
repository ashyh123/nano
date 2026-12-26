#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DreamScheduler, evaluateDreamSchedule, MemoryStore } from "@pa/memory";
import { createDeepSeekDreamPatchGenerator } from "@pa/router";
import { loadDotEnv } from "./runtime-env.js";

export interface DreamCliArgs {
  mode: "scheduled" | "now" | "status" | "diff" | "rollback";
  force: boolean;
  json: boolean;
  dataDir: string;
}

export function parseDreamCliArgs(argv: readonly string[]): DreamCliArgs {
  let mode: DreamCliArgs["mode"] = "status";
  let force = false;
  let json = false;
  let dataDir = path.resolve(process.cwd(), "data");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--scheduled") {
      mode = "scheduled";
    } else if (arg === "--now") {
      mode = "now";
    } else if (arg === "--status") {
      mode = "status";
    } else if (arg === "--diff") {
      mode = "diff";
    } else if (arg === "--rollback") {
      mode = "rollback";
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--data-dir") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("--data-dir requires a path argument");
      }
      dataDir = path.resolve(next);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: pa-dream [options]",
          "",
          "Options:",
          "  --scheduled          Run via DreamScheduler (23:00 daily check)",
          "  --now                Run manual dreaming consolidation now",
          "  --force              Override no-new-data or daily quota limits",
          "  --status             Show dreaming status and watermarks (default)",
          "  --diff               Show latest completed dreaming diff",
          "  --rollback           Roll back the latest completed dreaming run",
          "  --data-dir <path>    Data directory (default: ./data)",
          "  --json               Output machine-readable JSON",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { mode, force, json, dataDir };
}

function formatOutput(data: unknown, json: boolean): string {
  if (json) {
    return JSON.stringify(data, null, 2);
  }
  if (typeof data === "string") {
    return data;
  }
  return JSON.stringify(data, null, 2);
}

export async function runDreamCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  loadDotEnv(process.cwd());
  const args = parseDreamCliArgs(argv);
  const dbPath = path.join(args.dataDir, "memory.db");
  const l0Dir = path.join(args.dataDir, "l0");

  const memory = new MemoryStore({ dbPath, l0Dir });
  try {
    if (args.mode === "status") {
      const status = memory.dream.getStatus();
      const pendingProposals = memory.dream.listPendingL0Proposals();
      console.log(formatOutput({ ...status, pendingProposals }, args.json));
      return;
    }

    if (args.mode === "diff") {
      const diff = memory.dream.getLatestDiff();
      console.log(formatOutput(diff ?? { message: "No completed dream runs yet." }, args.json));
      return;
    }

    if (args.mode === "rollback") {
      const result = memory.dream.rollback();
      console.log(formatOutput(result, args.json));
      return;
    }

    const generator = createDeepSeekDreamPatchGenerator();

    if (args.mode === "now") {
      const record = await memory.dream.run({
        triggerMode: "manual",
        force: args.force,
        generator,
      });
      console.log(formatOutput(record, args.json));
      return;
    }

    // --scheduled
    if (args.force) {
      const record = await memory.dream.run({
        triggerMode: "scheduled",
        force: true,
        generator,
      });
      console.log(formatOutput(record, args.json));
      return;
    }

    const now = new Date();
    const scheduler = new DreamScheduler({
      consolidator: memory.dream,
      generator,
    });
    // Standalone CLI invocation is already outside an interactive turn; allow idle check to pass
    scheduler.recordUserActivity(new Date(0));
    const record = (await scheduler.tick(now)) ?? (await scheduler.runStartupCatchUp(now));

    if (record) {
      console.log(formatOutput(record, args.json));
      return;
    }

    const status = memory.dream.getStatus(now);
    const decision = evaluateDreamSchedule({
      now,
      lastUserActivityAt: new Date(0),
      hasActiveTasks: false,
      hasCompletedToday: status.hasCompletedToday,
      hasNewData: status.hasNewData,
    });
    console.log(
      formatOutput(
        {
          status: "skipped",
          reason: decision.reason,
          logicalRunDate: decision.logicalRunDate,
        },
        args.json,
      ),
    );
  } finally {
    memory.close();
  }
}

const isMain =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  runDreamCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
