import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_STRIPPED_CHANNEL_SECRET_KEYS = [
  "FEISHU_APP_SECRET",
  "FEISHU_APP_ID",
  "FEISHU_VERIFICATION_TOKEN",
  "FEISHU_ENCRYPT_KEY",
  "TELEGRAM_BOT_TOKEN",
  "PA_WEBHOOK_SECRET",
  "PA_INGEST_SECRET",
] as const;

export const DEFAULT_STRIPPED_LLM_SECRET_KEYS = [
  "GEMINI_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

export type WorkerSandboxMode = "off" | "seatbelt";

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

function canonicalizePath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Target may not exist yet; canonicalize the deepest existing ancestor.
  }

  let current = resolved;
  const tailSegments: string[] = [];
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    tailSegments.unshift(path.basename(current));
    current = parent;
    try {
      const realAncestor = fs.realpathSync(current);
      return path.join(realAncestor, ...tailSegments);
    } catch {
      // Keep walking up.
    }
  }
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

export function resolveWorkerSandboxMode(env: NodeJS.ProcessEnv = process.env): WorkerSandboxMode {
  return env.PA_WORKER_SANDBOX?.trim().toLowerCase() === "seatbelt" ? "seatbelt" : "off";
}

export interface BuildSeatbeltProfileOptions {
  homeDir?: string;
  l0Dir?: string;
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
  ].join("\n");
}

export interface WrapCommandWithSeatbeltOptions {
  workdir: string;
  mode?: WorkerSandboxMode;
  extraWriteRoots?: readonly string[];
  l0Dir?: string;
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
  if (mode !== "seatbelt" || process.platform !== "darwin") {
    return { command, args: [...args], sandboxed: false };
  }

  const sandboxExecBin = options.sandboxExecBin ?? "/usr/bin/sandbox-exec";
  try {
    fs.accessSync(sandboxExecBin, fs.constants.X_OK);
  } catch {
    return { command, args: [...args], sandboxed: false };
  }

  const allowedWriteRoots = [options.workdir, ...(options.extraWriteRoots ?? [])];
  const profile = buildMacOsSeatbeltProfile(allowedWriteRoots, {
    ...(options.l0Dir ? { l0Dir: options.l0Dir } : {}),
  });

  return {
    command: sandboxExecBin,
    args: ["-p", profile, command, ...args],
    sandboxed: true,
  };
}
