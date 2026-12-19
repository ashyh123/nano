#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openMemoryDb } from "./db.js";
import { L3Ledger } from "./l3-ledger.js";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

interface ParsedArgs {
  command: string | undefined;
  positionals: string[];
  dbPath: string;
  json: boolean;
  path?: string;
  task?: string;
  help: boolean;
}

const USAGE = `Usage: pa-ledger <command> [options]

Commands:
  search <query>                 Search archived L3 sessions
  drilldown <sessionId>          Inspect full transcript of an L3 session
  trails [--path <p>] [--task <id>]  List file change trails
  failures <query>               Search L3 failure ledger

Options:
  --db <path>                    Path to SQLite memory database (default: $PA_MEMORY_DB or ./data/memory.db)
  --json                         Output JSON
  -h, --help                     Show help`;

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  let dbPath = process.env.PA_MEMORY_DB ?? "./data/memory.db";
  let json = false;
  let pathFilter: string | undefined;
  let taskFilter: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--json") {
      json = true;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--db") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--db requires a path argument");
      }
      dbPath = next;
    } else if (arg.startsWith("--db=")) {
      dbPath = arg.slice("--db=".length);
    } else if (arg === "--path") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--path requires a value");
      }
      pathFilter = next;
    } else if (arg.startsWith("--path=")) {
      pathFilter = arg.slice("--path=".length);
    } else if (arg === "--task") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--task requires a value");
      }
      taskFilter = next;
    } else if (arg.startsWith("--task=")) {
      taskFilter = arg.slice("--task=".length);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  const [command, ...rest] = positionals;
  return {
    command,
    positionals: rest,
    dbPath,
    json,
    path: pathFilter,
    task: taskFilter,
    help,
  };
}

export function runCli(
  argv: string[],
  io: CliIo = {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
  },
): number {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (parsed.help || !parsed.command) {
    io.stdout(USAGE);
    return parsed.help ? 0 : 1;
  }

  if (parsed.dbPath !== ":memory:" && !existsSync(parsed.dbPath)) {
    io.stderr(`Database not found: ${parsed.dbPath}`);
    return 1;
  }

  const db = openMemoryDb(parsed.dbPath, { readonly: true });
  try {
    const ledger = new L3Ledger(db);

    switch (parsed.command) {
      case "search": {
        const query = parsed.positionals.join(" ").trim();
        const sessions = ledger.searchSessions(query);
        if (parsed.json) {
          io.stdout(JSON.stringify(sessions, null, 2));
        } else if (sessions.length === 0) {
          io.stdout("No matching sessions.");
        } else {
          for (const s of sessions) {
            io.stdout(
              `[${s.createdAt}] ${s.id} (${s.channel ?? "unknown"}) ${s.summary ?? ""}`.trim(),
            );
          }
        }
        return 0;
      }

      case "drilldown": {
        const sessionId = parsed.positionals[0];
        if (!sessionId) {
          io.stderr("drilldown requires <sessionId>");
          return 1;
        }
        const session = ledger.drilldown(sessionId);
        if (!session) {
          if (parsed.json) {
            io.stdout("null");
          } else {
            io.stderr(`Session not found: ${sessionId}`);
          }
          return 1;
        }
        if (parsed.json) {
          io.stdout(JSON.stringify(session, null, 2));
        } else {
          io.stdout(`Session: ${session.id}`);
          io.stdout(`Channel: ${session.channel ?? "unknown"}`);
          io.stdout(`Created: ${session.createdAt}`);
          if (session.summary) {
            io.stdout(`Summary: ${session.summary}`);
          }
          io.stdout("--- Transcript ---");
          io.stdout(session.transcriptJsonl);
        }
        return 0;
      }

      case "trails": {
        const trails = ledger.listFileTrails({
          path: parsed.path,
          taskId: parsed.task,
        });
        if (parsed.json) {
          io.stdout(JSON.stringify(trails, null, 2));
        } else if (trails.length === 0) {
          io.stdout("No file trails found.");
        } else {
          for (const t of trails) {
            io.stdout(
              `[${t.createdAt}] ${t.changeType} ${t.filePath} (task=${t.taskId ?? "-"}): ${t.diffSummary}`,
            );
          }
        }
        return 0;
      }

      case "failures": {
        const query = parsed.positionals.join(" ").trim();
        const failures = ledger.searchFailures(query);
        if (parsed.json) {
          io.stdout(JSON.stringify(failures, null, 2));
        } else if (failures.length === 0) {
          io.stdout("No matching failures.");
        } else {
          for (const f of failures) {
            io.stdout(
              `[${f.createdAt}] #${f.id} (${f.workerKind}, exit=${f.exitCode}) ${f.commandOrAction} | ${f.stderr}`,
            );
          }
        }
        return 0;
      }

      default:
        io.stderr(`Unknown command: ${parsed.command}`);
        io.stdout(USAGE);
        return 1;
    }
  } finally {
    db.close();
  }
}

function isMainEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  process.exitCode = runCli(process.argv.slice(2));
}
