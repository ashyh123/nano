import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const L0_FILE_ORDER = ["identity.md", "profile.md", "rules.md"] as const;
export const L0_MAX_BYTES = 8192;

export class L0BudgetExceededError extends Error {
  readonly bytes: number;
  readonly maxBytes: number;

  constructor(bytes: number, maxBytes: number = L0_MAX_BYTES) {
    super(`L0 static core exceeds ${maxBytes}-byte UTF-8 budget (got ${bytes} bytes)`);
    this.name = "L0BudgetExceededError";
    this.bytes = bytes;
    this.maxBytes = maxBytes;
  }
}

export interface L0CoreResult {
  readonly text: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly frozen: true;
}

export interface LoadL0Options {
  bootstrapFromDir?: string;
  maxBytes?: number;
}

function resolveDefaultBootstrapDir(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const fallback = resolve(moduleDir, "../../../data.example/l0");
  const candidates = [fallback, resolve(process.cwd(), "data.example/l0")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return fallback;
}

/**
 * Load identity.md, profile.md, and rules.md in fixed order from l0Dir.
 * Auto-bootstraps missing files from data.example/l0 (or options.bootstrapFromDir).
 * Enforces the 8KB UTF-8 byte budget and returns a frozen snapshot with SHA-256 hash.
 */
export function loadL0StaticCore(l0Dir: string, options?: LoadL0Options): L0CoreResult {
  const maxBytes = options?.maxBytes ?? L0_MAX_BYTES;
  const bootstrapDir = options?.bootstrapFromDir ?? resolveDefaultBootstrapDir();

  mkdirSync(l0Dir, { recursive: true });

  const sections: string[] = [];
  for (const filename of L0_FILE_ORDER) {
    const targetPath = join(l0Dir, filename);
    if (!existsSync(targetPath)) {
      const seedPath = join(bootstrapDir, filename);
      if (!existsSync(seedPath)) {
        throw new Error(
          `Missing L0 file "${filename}" in "${l0Dir}" and bootstrap seed not found at "${seedPath}"`,
        );
      }
      copyFileSync(seedPath, targetPath);
    }
    const content = readFileSync(targetPath, "utf8").trim();
    sections.push(content);
  }

  const text = sections.join("\n\n");
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    throw new L0BudgetExceededError(bytes, maxBytes);
  }

  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");

  return Object.freeze({
    text,
    bytes,
    sha256,
    frozen: true as const,
  });
}
