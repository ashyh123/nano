import { createHash } from "node:crypto";
import {
  containsForbiddenPromptMarker,
  SystemPromptIntegrityError,
} from "./system-prompt-budget.js";

export interface ParseStringArrayOptions {
  /** Re-throw JSON parse errors instead of returning an empty array. Default: false. */
  strict?: boolean;
}

export function parseStringArray(raw: string, options?: ParseStringArrayOptions): string[] {
  let parsed: unknown;
  if (options?.strict) {
    parsed = JSON.parse(raw);
  } else {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

export function assertValidSlug(slug: string, regex: RegExp, label: string): void {
  if (!regex.test(slug)) {
    throw new Error(`Invalid ${label} "${slug}"; must match ${regex.source}`);
  }
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function assertSafeText(
  label: string,
  value: string,
  createError: (message: string) => Error = (message) => new SystemPromptIntegrityError(message),
): void {
  if (containsForbiddenPromptMarker(value)) {
    throw createError(`Forbidden prompt marker detected in ${label}`);
  }
}
