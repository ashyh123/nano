import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildDataBoundaryRules,
  canonicalizePath,
  type WorkerDataBoundary,
} from "./data-boundary.js";

export const DEFAULT_STRIPPED_CHANNEL_SECRET_KEYS = [
  "FEISHU_APP_SECRET",
  "FEISHU_APP_ID",
  "FEISHU_VERIFICATION_TOKEN",
  "FEISHU_ENCRYPT_KEY",
  "TELEGRAM_BOT_TOKEN",
  "PA_WEBHOOK_SECRET",
  "PA_INGEST_SECRET",
  "PA_MISSION_TOKEN",
] as const;

export const DEFAULT_STRIPPED_LLM_SECRET_KEYS = [
  "GEMINI_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "PA_LOCAL_LLM_API_KEY",
  "PA_LOCAL_EMBEDDING_API_KEY",
] as const;

/**
 * - `private`: only Nano's private data and secrets are off limits.
 * - `seatbelt`: additionally confines writes to the work directory.
 */
export type WorkerSandboxMode = "off" | "private" | "seatbelt";

export interface SanitizeWorkerEnvOptions {
  stripLlmKeys?: boolean;
  extraStripKeys?: readonly string[];
}

export function buildSanitizedWorkerEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: SanitizeWorkerEnvOptions,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of DEFAULT_STRIPPED_CHANNEL_SECRET_KEYS) {
    delete sanitized[key];
  }
  if (options?.stripLlmKeys) {
    for (const key of DEFAULT_STRIPPED_LLM_SECRET_KEYS) {
      delete sanitized[key];
    }
  }
  if (options?.extraStripKeys) {
    for (const key of options.extraStripKeys) {
      delete sanitized[key];
    }
  }
  return sanitized;
}

function expandHomePrefix(targetPath: string, homeDir: string): string {
  if (targetPath === "~") {
    return homeDir;
  }
  if (targetPath.startsWith("~/")) {
    return path.join(homeDir, targetPath.slice(2));
  }
  return targetPath;
}

function uniquePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const p of paths) {
    const trimmed = p.trim();
    if (!trimmed) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function isWithinDir(targetPosix: string, dirPosix: string): boolean {
  const normalizedDir =
    dirPosix.length > 1 && dirPosix.endsWith("/") ? dirPosix.slice(0, -1) : dirPosix;
  return targetPosix === normalizedDir || targetPosix.startsWith(`${normalizedDir}/`);
}

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export interface CheckSensitiveWritePathOptions {
  workdir?: string;
  l0Dir?: string;
  homeDir?: string;
}

export interface SensitiveWriteCheckResult {
  blocked: boolean;
  reason?: string;
}

export function checkSensitiveWritePath(
  targetPath: string,
  options?: CheckSensitiveWritePathOptions,
): SensitiveWriteCheckResult {
  const trimmed = targetPath.trim();
  if (!trimmed) {
    return { blocked: false };
  }

  const workdir = options?.workdir ?? process.cwd();
  const homeDir = options?.homeDir ?? os.homedir();
  const expanded = expandHomePrefix(trimmed, homeDir);
  const resolved = path.resolve(workdir, expanded);
  const canonical = canonicalizePath(resolved);
  const candidates = uniquePaths([resolved, canonical]);

  const homeVariants = uniquePaths([path.resolve(homeDir), canonicalizePath(homeDir)]);
  const blockedHomeSubdirs: Array<{ label: string; dirs: string[] }> = [
    ".ssh",
    ".aws",
    ".gnupg",
    path.join(".config", "gh"),
  ].map((rel) => ({
    label: `~/${toPosixPath(rel)}`,
    dirs: homeVariants.map((h) => toPosixPath(path.join(h, rel))),
  }));

  const l0Variants = options?.l0Dir
    ? uniquePaths([
        path.resolve(workdir, expandHomePrefix(options.l0Dir, homeDir)),
        canonicalizePath(path.resolve(workdir, expandHomePrefix(options.l0Dir, homeDir))),
      ]).map(toPosixPath)
    : [];

  for (const candidate of candidates) {
    const posix = toPosixPath(candidate);
    const baseLower = path.basename(candidate).toLowerCase();

    if (baseLower === ".env" || (baseLower.startsWith(".env.") && baseLower !== ".env.example")) {
      return {
        blocked: true,
        reason: `Blocked write to sensitive environment file: ${targetPath}`,
      };
    }

    if (isWithinDir(posix, "/etc") || isWithinDir(posix, "/private/etc")) {
      return {
        blocked: true,
        reason: `Blocked write to system configuration path: ${targetPath}`,
      };
    }

    for (const entry of blockedHomeSubdirs) {
      if (entry.dirs.some((dir) => isWithinDir(posix, dir))) {
        return {
          blocked: true,
          reason: `Blocked write to sensitive user directory (${entry.label}): ${targetPath}`,
        };
      }
    }

    if (l0Variants.some((dir) => isWithinDir(posix, dir))) {
      return {
        blocked: true,
        reason: `Blocked write to immutable L0 directory: ${targetPath}`,
      };
    }

    if (posix.includes("/data/l0/") || posix.endsWith("/data/l0")) {
      return {
        blocked: true,
        reason: `Blocked write to immutable L0 memory store (/data/l0/): ${targetPath}`,
      };
    }
  }

  return { blocked: false };
}

export const DEFAULT_DENIED_CREDENTIAL_SUBDIRS = [".ssh", ".aws", ".gnupg", ".config/gh"] as const;

export const DEFAULT_TERN_CLI_STATE_DIRS = [
  ".codex",
  ".gemini",
  ".devin",
  ".pi",
  ".config/devin",
  ".cache/antigravity",
  ".cache/codex-runtimes",
  ".cache/devin",
  ".cache/node",
  "Library/Application Support/Antigravity",
  "Library/Application Support/Codex",
  "Library/Application Support/Devin",
  "Library/Caches/Codex",
  "Library/Caches/com.openai.codex",
  "Library/Caches/com.google.antigravity",
] as const;

/** Defaults to `private`; unknown values do too, so a typo never removes the protection. */
export function resolveWorkerSandboxMode(env: NodeJS.ProcessEnv = process.env): WorkerSandboxMode {
  const raw = env.PA_WORKER_SANDBOX?.trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false" || raw === "none") return "off";
  return raw === "seatbelt" ? "seatbelt" : "private";
}

function isSandboxExecAvailable(sandboxExecBin = "/usr/bin/sandbox-exec"): boolean {
  if (process.platform !== "darwin") {
    return false;
  }
  try {
    fs.accessSync(sandboxExecBin, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveTernSandboxMode(
  env: NodeJS.ProcessEnv = process.env,
  sandboxExecBin = "/usr/bin/sandbox-exec",
): WorkerSandboxMode {
  const raw = env.PA_TERN_SANDBOX?.trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false" || raw === "none") {
    return "off";
  }
  if (raw === "seatbelt") {
    return isSandboxExecAvailable(sandboxExecBin) ? "seatbelt" : "off";
  }
  return isSandboxExecAvailable(sandboxExecBin) ? "seatbelt" : "off";
}

export interface BuildSeatbeltProfileOptions {
  homeDir?: string;
  l0Dir?: string;
  boundary?: WorkerDataBoundary;
}

export interface BuildTernSeatbeltProfileOptions {
  worktreePath: string;
  tmpDir?: string;
  cliStateDirs?: readonly string[];
  extraWriteRoots?: readonly string[];
  l0Dir?: string;
  repoRoot?: string;
  homeDir?: string;
  boundary?: WorkerDataBoundary;
}

function expandWithCanonicalVariants(rawPaths: readonly string[], homeDir: string): string[] {
  const expanded: string[] = [];
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(expandHomePrefix(trimmed, homeDir));
    expanded.push(resolved, canonicalizePath(resolved));
  }
  return uniquePaths(expanded);
}

/**
 * Builds a Seatbelt profile tailored for YOLO-mode coding CLIs invoked by `TernAgentWorker`.
 * - Allows reading workspace & standard tool paths.
 * - Allows writing to `[worktreePath, tmpDir, safe CLI state/cache dirs]` plus stdio/tty devices.
 * - Hard-denies writes to `data/l0/` (via regex and explicit subpaths when known).
 * - Hard-denies reads and writes to `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`.
 * - Hard-denies Nano's private data and secrets when `boundary` is given.
 */
export function buildTernSeatbeltProfile(options: BuildTernSeatbeltProfileOptions): string {
  const homeDir = options.homeDir ?? os.homedir();
  const tmpDir = options.tmpDir ?? os.tmpdir();
  const cliStateDirs = options.cliStateDirs ?? DEFAULT_TERN_CLI_STATE_DIRS;

  const resolvedCliStateRoots = cliStateDirs.map((entry) => {
    const trimmed = entry.trim();
    if (!trimmed) return "";
    if (path.isAbsolute(trimmed) || trimmed === "~" || trimmed.startsWith("~/")) {
      return expandHomePrefix(trimmed, homeDir);
    }
    return path.join(homeDir, trimmed);
  });

  const allowedWriteRoots = expandWithCanonicalVariants(
    [options.worktreePath, tmpDir, ...resolvedCliStateRoots, ...(options.extraWriteRoots ?? [])],
    homeDir,
  );

  const allowClauses = [
    '  (literal "/dev/null")',
    '  (literal "/dev/zero")',
    '  (literal "/dev/tty")',
    '  (regex #"^/dev/ttys[0-9]+$")',
    ...allowedWriteRoots.map((root) => `  (subpath "${escapeSeatbeltString(root)}")`),
  ];

  const rawL0DenyPaths: string[] = [path.join(options.worktreePath, "data", "l0")];
  if (options.repoRoot?.trim()) {
    rawL0DenyPaths.push(path.join(options.repoRoot.trim(), "data", "l0"));
  }
  if (options.l0Dir?.trim()) {
    rawL0DenyPaths.push(options.l0Dir.trim());
  }
  const l0DenyPaths = expandWithCanonicalVariants(rawL0DenyPaths, homeDir);
  const l0DenyClauses = [
    '  (regex #".*/data/l0(/|$)")',
    ...l0DenyPaths.map((p) => `  (subpath "${escapeSeatbeltString(p)}")`),
  ];

  const credentialDenyPaths = expandWithCanonicalVariants(
    DEFAULT_DENIED_CREDENTIAL_SUBDIRS.map((rel) => path.join(homeDir, rel)),
    homeDir,
  );
  const credentialDenyClauses = credentialDenyPaths.map(
    (p) => `  (subpath "${escapeSeatbeltString(p)}")`,
  );

  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write*",
    ...allowClauses,
    ")",
    "(deny file-write*",
    ...l0DenyClauses,
    ")",
    "(deny file-read* file-write*",
    ...credentialDenyClauses,
    ")",
    ...(options.boundary ? buildDataBoundaryRules(options.boundary) : []),
  ].join("\n");
}

export function buildMacOsSeatbeltProfile(
  allowedWriteRoots: readonly string[],
  options?: BuildSeatbeltProfileOptions,
): string {
  const homeDir = options?.homeDir ?? os.homedir();
  const expandedRoots: string[] = [];
  for (const rawRoot of allowedWriteRoots) {
    const trimmed = rawRoot.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(expandHomePrefix(trimmed, homeDir));
    expandedRoots.push(resolved, canonicalizePath(resolved));
  }
  const uniqueRoots = uniquePaths(expandedRoots);

  const allowClauses = [
    '  (literal "/dev/null")',
    ...uniqueRoots.map((root) => `  (subpath "${escapeSeatbeltString(root)}")`),
  ];

  const homeVariants = uniquePaths([path.resolve(homeDir), canonicalizePath(homeDir)]);
  const denyPaths: string[] = [];
  for (const rel of [".ssh", ".aws", ".gnupg"]) {
    for (const h of homeVariants) {
      denyPaths.push(path.join(h, rel));
    }
  }
  if (options?.l0Dir?.trim()) {
    const resolvedL0 = path.resolve(expandHomePrefix(options.l0Dir.trim(), homeDir));
    denyPaths.push(resolvedL0, canonicalizePath(resolvedL0));
  }
  const uniqueDenyPaths = uniquePaths(denyPaths);
  const denyClauses = uniqueDenyPaths.map((p) => `  (subpath "${escapeSeatbeltString(p)}")`);

  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write*",
    ...allowClauses,
    ")",
    "(deny file-write*",
    ...denyClauses,
    ")",
    ...(options?.boundary ? buildDataBoundaryRules(options.boundary) : []),
  ].join("\n");
}

function buildPrivateDataProfile(boundary: WorkerDataBoundary | undefined): string {
  return [
    "(version 1)",
    "(allow default)",
    ...(boundary ? buildDataBoundaryRules(boundary) : []),
  ].join("\n");
}

export interface WrapCommandWithSeatbeltOptions {
  workdir: string;
  mode?: WorkerSandboxMode;
  extraWriteRoots?: readonly string[];
  l0Dir?: string;
  boundary?: WorkerDataBoundary;
  profile?: string;
  sandboxExecBin?: string;
}

export interface WrappedCommand {
  command: string;
  args: string[];
  sandboxed: boolean;
}

export function wrapCommandWithSeatbelt(
  command: string,
  args: readonly string[],
  options: WrapCommandWithSeatbeltOptions,
): WrappedCommand {
  const mode = options.mode ?? "off";
  if (mode === "off" || process.platform !== "darwin") {
    return { command, args: [...args], sandboxed: false };
  }

  const sandboxExecBin = options.sandboxExecBin ?? "/usr/bin/sandbox-exec";
  try {
    fs.accessSync(sandboxExecBin, fs.constants.X_OK);
  } catch {
    return { command, args: [...args], sandboxed: false };
  }

  const profile =
    options.profile ??
    (mode === "private"
      ? buildPrivateDataProfile(options.boundary)
      : buildMacOsSeatbeltProfile([options.workdir, ...(options.extraWriteRoots ?? [])], {
          ...(options.l0Dir ? { l0Dir: options.l0Dir } : {}),
          ...(options.boundary ? { boundary: options.boundary } : {}),
        }));

  return {
    command: sandboxExecBin,
    args: ["-p", profile, command, ...args],
    sandboxed: true,
  };
}
