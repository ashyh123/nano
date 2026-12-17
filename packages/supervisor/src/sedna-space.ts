import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExecFileFn } from "./herdr-adapter.js";

const execFileAsync = promisify(execFile);

export interface SednaContextOptions {
  sednaBin?: string;
  profile?: string;
  domain?: string;
  limit?: number;
  exec?: ExecFileFn;
}

export interface SednaContextSnapshot {
  available: boolean;
  raw: unknown;
}

export function buildSessionId(taskId: string): string {
  return `pa-${taskId}`;
}

export function buildWarmSpaceScript(spaceName: string, url?: string): string {
  const safeSpace = JSON.stringify(spaceName);
  const safeUrl = url ? JSON.stringify(url) : "null";
  return [
    `const targetSpace = ${safeSpace};`,
    `const targetUrl = ${safeUrl};`,
    `const spaceList = typeof spaces !== "undefined" && spaces.list ? await spaces.list() : [];`,
    `const matched = Array.isArray(spaceList) ? spaceList.find((s) => s.name === targetSpace || s.id === targetSpace) : null;`,
    `if (targetUrl && typeof tabs !== "undefined" && tabs.open) {`,
    `  await tabs.open(targetUrl, matched ? { spaceId: matched.id } : undefined);`,
    `}`,
    `JSON.stringify({ warmed: true, targetSpace, matchedSpaceId: matched?.id ?? null });`,
  ].join("\n");
}

export function buildReleaseScript(spaceId?: string): string {
  const safeSpaceId = spaceId ? JSON.stringify(spaceId) : "null";
  return [
    `const spaceId = ${safeSpaceId};`,
    `if (typeof orbit !== "undefined" && orbit.release) {`,
    `  await orbit.release(spaceId ?? undefined);`,
    `}`,
    `JSON.stringify({ released: true, spaceId });`,
  ].join("\n");
}

export async function inspectContext(
  options: SednaContextOptions = {},
): Promise<SednaContextSnapshot> {
  const sednaBin = options.sednaBin ?? "sedna";
  const exec: ExecFileFn =
    options.exec ??
    (async (file, args, opts) => {
      const res = await execFileAsync(file, args, { ...opts, encoding: "utf8" });
      return { stdout: res.stdout, stderr: res.stderr };
    });

  const args = ["context", "--json"];
  if (options.profile) args.push("--profile", options.profile);
  if (options.domain) args.push("--domain", options.domain);
  if (typeof options.limit === "number") args.push("--limit", String(options.limit));

  try {
    const { stdout } = await exec(sednaBin, args, { timeout: 5000 });
    return {
      available: true,
      raw: JSON.parse(stdout),
    };
  } catch (err) {
    return {
      available: false,
      raw: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}
