import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Entries of the data directory that workers may read (never write). */
const WORKER_READABLE_DATA_ENTRIES = ["artifacts", "feishu-media", "skills", "worker-ledger"];

const ENV_FILE_RE = /^\.env(?:\..+)?$/;
const ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template)$/;
const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Files that hold Nano's private memory and secrets. Workers feed cloud models, so
 * neither their child processes nor their in-process file tools may open them.
 */
export interface WorkerDataBoundary {
  /** Files or directories that are neither readable nor writable. */
  denyPaths: string[];
  /** Exceptions below `denyPaths` that stay readable. */
  readablePaths: string[];
  /** Refreshes the worker-safe `pa-ledger` database and returns its path. */
  resolveLedgerDb?: () => string | undefined;
}

export interface CreateWorkerDataBoundaryOptions {
  dataDir?: string;
  /** Memory database, when it may live outside `dataDir`. */
  dbPath?: string;
  /** Directory whose `.env*` files hold Nano's secrets. */
  envDir?: string;
  resolveLedgerDb?: () => string | undefined;
}

function listEnvFiles(envDir: string): string[] {
  const names = new Set([".env", ".env.local"]);
  try {
    for (const name of fs.readdirSync(envDir)) {
      if (ENV_FILE_RE.test(name) && !ENV_TEMPLATE_RE.test(name)) names.add(name);
    }
  } catch {
    // The default names still apply when the directory cannot be listed.
  }
  return [...names].map((name) => path.join(envDir, name));
}

export function createWorkerDataBoundary(
  options: CreateWorkerDataBoundaryOptions = {},
): WorkerDataBoundary {
  const envDir = path.resolve(options.envDir ?? process.cwd());
  const dataDir = path.resolve(options.dataDir ?? path.join(envDir, "data"));
  const dbPath = options.dbPath ?? process.env.PA_MEMORY_DB?.trim();
  const dbFiles =
    dbPath && dbPath !== ":memory:"
      ? ["", "-wal", "-shm"].map((suffix) => `${path.resolve(dbPath)}${suffix}`)
      : [];
  return {
    denyPaths: [dataDir, ...dbFiles, ...listEnvFiles(envDir)],
    readablePaths: WORKER_READABLE_DATA_ENTRIES.map((entry) => path.join(dataDir, entry)),
    ...(options.resolveLedgerDb ? { resolveLedgerDb: options.resolveLedgerDb } : {}),
  };
}

/** Resolves symlinks in the deepest existing ancestor; the target itself may not exist. */
export function canonicalizePath(inputPath: string): string {
  let current = path.resolve(inputPath);
  const tail: string[] = [];
  while (true) {
    try {
      return path.join(fs.realpathSync(current), ...tail);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(inputPath);
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function pathVariants(inputPath: string): string[] {
  return [...new Set([path.resolve(inputPath), canonicalizePath(inputPath)])];
}

/** Compares case-insensitively because the default macOS file system does. */
function isWithin(target: string, dir: string): boolean {
  const relative = path.relative(dir.toLowerCase(), target.toLowerCase());
  return !(relative === ".." || relative.startsWith("../") || path.isAbsolute(relative));
}

/** Expands a path the way pi's file tools do (`@` prefix, unicode spaces, `~`). */
export function expandToolPath(rawPath: string, homeDir: string = os.homedir()): string {
  const normalized = rawPath.replace(/^@/, "").replace(UNICODE_SPACES_RE, " ");
  if (normalized === "~") return homeDir;
  return normalized.startsWith("~/") ? path.join(homeDir, normalized.slice(2)) : normalized;
}

/** Whether an in-process file tool must be refused access to `targetPath`. */
export function isPrivateDataPath(
  targetPath: string,
  boundary: WorkerDataBoundary,
  options: { workdir: string; homeDir?: string },
): boolean {
  const resolved = path.resolve(
    options.workdir,
    expandToolPath(targetPath, options.homeDir ?? os.homedir()),
  );
  const denied = boundary.denyPaths.flatMap(pathVariants);
  const readable = boundary.readablePaths.flatMap(pathVariants);
  // Every variant must be allowed: a link inside a readable directory may point outside it.
  return pathVariants(resolved).some(
    (candidate) =>
      denied.some((dir) => isWithin(candidate, dir)) &&
      !readable.some((dir) => isWithin(candidate, dir)),
  );
}

function pathClauses(filter: "subpath" | "literal", paths: readonly string[]): string[] {
  const unique = new Set(paths.flatMap(pathVariants));
  return [...unique].map((p) => `  (${filter} "${p.replace(/["\\]/g, "\\$&")}")`);
}

/** Seatbelt rules for the boundary. Append them last: the last matching rule wins. */
export function buildDataBoundaryRules(boundary: WorkerDataBoundary): string[] {
  if (boundary.denyPaths.length === 0) return [];
  const rules = [
    "(deny file-read* file-write*",
    ...pathClauses("subpath", boundary.denyPaths),
    ")",
  ];
  if (boundary.readablePaths.length > 0) {
    rules.push(
      "(allow file-read*",
      ...pathClauses("subpath", boundary.readablePaths),
      ")",
      // Programs that resolve paths stat every parent directory.
      "(allow file-read-metadata",
      ...pathClauses(
        "literal",
        boundary.readablePaths.map((p) => path.dirname(p)),
      ),
      ")",
    );
  }
  return rules;
}

/** Points `pa-ledger` at the worker-safe copy, since the real database is unreadable. */
export function applyLedgerEnv(
  env: NodeJS.ProcessEnv,
  boundary: WorkerDataBoundary,
): NodeJS.ProcessEnv {
  let ledgerDb: string | undefined;
  try {
    ledgerDb = boundary.resolveLedgerDb?.();
  } catch (err) {
    console.warn(
      `[workers] pa-ledger copy unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return ledgerDb ? { ...env, PA_MEMORY_DB: ledgerDb } : env;
}
