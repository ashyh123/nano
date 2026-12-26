import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ResolvedSessionDirs {
  routerSessionDir: string;
  workerSessionDir?: string;
}

/**
 * Resolves Pi session directories for ThinRouter and Pi/CUA workers.
 *
 * - Live mode (`dataDir` omitted): defaults to `~/.pi/agent/sessions/--nano-router--`
 *   and `~/.pi/agent/sessions/--nano-workers--` (overridable via explicit options or
 *   `PA_ROUTER_SESSION_DIR` / `PA_WORKER_SESSION_DIR`) so Obelisk's native `pi`
 *   provider indexes Nano Router + worker sessions.
 * - Isolated/test mode (`dataDir` explicitly provided): defaults router sessions to
 *   `<dataDir>/sessions/router` and leaves worker sessions unset unless explicitly
 *   passed, keeping tests out of `~/.pi/agent/sessions/`.
 */
export function resolveSessionDirs(options: {
  dataDir?: string;
  routerSessionDir?: string;
  workerSessionDir?: string;
}): ResolvedSessionDirs {
  const explicitRouterDir = options.routerSessionDir?.trim();
  const explicitWorkerDir = options.workerSessionDir?.trim();

  if (options.dataDir !== undefined) {
    return {
      routerSessionDir: explicitRouterDir || path.join(options.dataDir, "sessions", "router"),
      ...(explicitWorkerDir ? { workerSessionDir: explicitWorkerDir } : {}),
    };
  }

  const envRouterDir = process.env.PA_ROUTER_SESSION_DIR?.trim();
  const envWorkerDir = process.env.PA_WORKER_SESSION_DIR?.trim();
  return {
    routerSessionDir:
      explicitRouterDir ||
      envRouterDir ||
      path.join(os.homedir(), ".pi", "agent", "sessions", "--nano-router--"),
    workerSessionDir:
      explicitWorkerDir ||
      envWorkerDir ||
      path.join(os.homedir(), ".pi", "agent", "sessions", "--nano-workers--"),
  };
}

/**
 * Loads `.env` from `cwd` into `process.env` without overwriting existing variables
 * and without ever logging secret values.
 */
export function loadDotEnv(cwd: string = process.cwd()): void {
  const envPath = path.join(cwd, ".env");
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
