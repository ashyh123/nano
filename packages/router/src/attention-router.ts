import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CalmGuard } from "./calm-guard.js";

export const DEFAULT_DAILY_NUDGE_CAP = 6;
export const IMMEDIATE_SCORE_THRESHOLD = 7;
export const DIGEST_SCORE_THRESHOLD = 3;

export interface QuietHoursWindow {
  startHour: number;
  startMinute: number;
  endHour: number;
  endMinute: number;
  startMinutes: number;
  endMinutes: number;
  raw: string;
}

export type AttentionUrgency = number | "low" | "normal" | "high" | "critical";
export type AttentionDecisionKind = "immediate" | "digest" | "silent";

export interface AttentionEvent {
  source: string;
  title: string;
  body: string;
  urgency: AttentionUrgency;
  urgentBypass?: boolean;
}

export interface AttentionDecision {
  decision: AttentionDecisionKind;
  score: number;
  effectiveUrgency: number;
  interruptibility: number;
  reason: string;
  inFocusMode: boolean;
  inQuietHours: boolean;
  dailyImmediateCount: number;
  dailyNudgeCap: number;
}

export interface AttentionRouterOptions {
  calmGuard?: CalmGuard;
  quietHours?: QuietHoursWindow | string | null;
  dailyNudgeCap?: number;
  getSourceWeight?: (source: string) => number;
  focusReader?: () => boolean;
  now?: () => Date;
}

const QUIET_HOURS_REGEX = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;

const URGENCY_MAP: Readonly<Record<Exclude<AttentionUrgency, number>, number>> = {
  low: 2,
  normal: 5,
  high: 7.5,
  critical: 10,
};

/**
 * Parses a quiet-hours window like `"23:00-08:00"` (supports overnight wrap).
 * Returns `null` when unset, `"off"`/`"none"`, or malformed.
 */
export function parseQuietHours(raw?: string): QuietHoursWindow | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const lowered = trimmed.toLowerCase();
  if (lowered === "off" || lowered === "none" || lowered === "disabled") {
    return null;
  }
  const match = QUIET_HOURS_REGEX.exec(trimmed);
  if (!match) {
    return null;
  }
  const startHour = Number(match[1]);
  const startMinute = Number(match[2]);
  const endHour = Number(match[3]);
  const endMinute = Number(match[4]);
  if (
    startHour < 0 ||
    startHour > 23 ||
    startMinute < 0 ||
    startMinute > 59 ||
    endHour < 0 ||
    endHour > 23 ||
    endMinute < 0 ||
    endMinute > 59
  ) {
    return null;
  }
  return {
    startHour,
    startMinute,
    endHour,
    endMinute,
    startMinutes: startHour * 60 + startMinute,
    endMinutes: endHour * 60 + endMinute,
    raw: trimmed,
  };
}

/**
 * Returns `true` if `date` (local time) falls within `window`, handling overnight wrap.
 */
export function isWithinQuietHours(
  window: QuietHoursWindow | null | undefined,
  date: Date = new Date(),
): boolean {
  if (!window) {
    return false;
  }
  if (window.startMinutes === window.endMinutes) {
    return false;
  }
  const currentMinutes = date.getHours() * 60 + date.getMinutes();
  if (window.startMinutes < window.endMinutes) {
    return currentMinutes >= window.startMinutes && currentMinutes < window.endMinutes;
  }
  // Overnight wrap (e.g. 23:00-08:00)
  return currentMinutes >= window.startMinutes || currentMinutes < window.endMinutes;
}

/**
 * Parses `PA_DAILY_NUDGE_CAP` style string into a non-negative integer cap.
 */
export function parseDailyNudgeCap(raw?: string): number {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return DEFAULT_DAILY_NUDGE_CAP;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_DAILY_NUDGE_CAP;
  }
  return Math.floor(parsed);
}

/**
 * Safely checks whether macOS Do Not Disturb / Focus Mode is currently active
 * by inspecting `~/Library/DoNotDisturb/DB/Assertions.json`.
 * Returns `false` on non-macOS platforms, missing files, permission errors, or parse errors.
 */
export function readMacOsFocusMode(assertionsPath?: string): boolean {
  if (assertionsPath === undefined && process.platform !== "darwin") {
    return false;
  }
  const targetPath =
    assertionsPath ?? path.join(os.homedir(), "Library", "DoNotDisturb", "DB", "Assertions.json");
  try {
    const raw = readFileSync(targetPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return false;
    }
    const data = (parsed as { data?: unknown }).data;
    if (!Array.isArray(data)) {
      return false;
    }
    return data.some((entry) => {
      if (!entry || typeof entry !== "object") {
        return false;
      }
      const records = (entry as { storeAssertionRecords?: unknown }).storeAssertionRecords;
      return Array.isArray(records) && records.length > 0;
    });
  } catch {
    return false;
  }
}

function toNumericUrgency(urgency: AttentionUrgency): number {
  if (typeof urgency === "number") {
    if (!Number.isFinite(urgency)) {
      return URGENCY_MAP.normal;
    }
    return Math.min(10, Math.max(0, urgency));
  }
  return URGENCY_MAP[urgency] ?? URGENCY_MAP.normal;
}

function formatLocalDayKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Attention Budget & Interruptibility Engine.
 * Routes proactive notifications to `"immediate"`, `"digest"`, or `"silent"`
 * based on urgency, adaptive source weight, macOS Focus Mode, quiet hours,
 * and a per-local-day immediate nudge cap.
 */
export class AttentionRouter {
  readonly calmGuard?: CalmGuard;
  readonly quietHours: QuietHoursWindow | null;
  readonly dailyNudgeCap: number;
  private readonly getSourceWeight: (source: string) => number;
  private readonly focusReader: () => boolean;
  private readonly nowFn: () => Date;
  private dailyImmediateCount = 0;
  private currentDayKey: string;
  private muteUntilMs: number | null = null;

  constructor(options?: AttentionRouterOptions) {
    this.calmGuard = options?.calmGuard;
    if (options && "quietHours" in options) {
      this.quietHours =
        typeof options.quietHours === "string"
          ? parseQuietHours(options.quietHours)
          : (options.quietHours ?? null);
    } else {
      this.quietHours = parseQuietHours(process.env.PA_QUIET_HOURS);
    }
    if (options?.dailyNudgeCap !== undefined) {
      this.dailyNudgeCap =
        Number.isFinite(options.dailyNudgeCap) && options.dailyNudgeCap >= 0
          ? Math.floor(options.dailyNudgeCap)
          : DEFAULT_DAILY_NUDGE_CAP;
    } else {
      this.dailyNudgeCap = parseDailyNudgeCap(process.env.PA_DAILY_NUDGE_CAP);
    }
    this.getSourceWeight = options?.getSourceWeight ?? (() => 1.0);
    this.focusReader = options?.focusReader ?? (() => readMacOsFocusMode());
    this.nowFn = options?.now ?? (() => new Date());
    this.currentDayKey = formatLocalDayKey(this.nowFn());
  }

  private syncDay(now: Date): void {
    const key = formatLocalDayKey(now);
    if (key !== this.currentDayKey) {
      this.currentDayKey = key;
      this.dailyImmediateCount = 0;
    }
  }

  getDailyImmediateCount(): number {
    this.syncDay(this.nowFn());
    return this.dailyImmediateCount;
  }

  resetDailyCount(): void {
    this.dailyImmediateCount = 0;
    this.currentDayKey = formatLocalDayKey(this.nowFn());
  }

  muteFor(durationMs: number, now?: Date): string {
    const baseMs = (now ?? this.nowFn()).getTime();
    const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
    this.muteUntilMs = safeDuration > 0 ? baseMs + safeDuration : null;
    return new Date(baseMs + safeDuration).toISOString();
  }

  unmute(): void {
    this.muteUntilMs = null;
  }

  getMuteUntil(): string | null {
    return this.muteUntilMs === null ? null : new Date(this.muteUntilMs).toISOString();
  }

  isMuted(now?: Date): boolean {
    if (this.muteUntilMs === null) {
      return false;
    }
    return (now ?? this.nowFn()).getTime() < this.muteUntilMs;
  }

  route(event: AttentionEvent): AttentionDecision {
    const now = this.nowFn();
    this.syncDay(now);

    const numericUrgency = toNumericUrgency(event.urgency);
    let rawWeight = 1.0;
    try {
      const w = this.getSourceWeight(event.source);
      rawWeight = Number.isFinite(w) ? Math.max(0, w) : 1.0;
    } catch {
      rawWeight = 1.0;
    }
    const effectiveUrgency = numericUrgency * rawWeight;

    let inFocusMode = false;
    try {
      inFocusMode = Boolean(this.focusReader());
    } catch {
      inFocusMode = false;
    }
    const inQuietHours = isWithinQuietHours(this.quietHours, now);
    const capReached = this.dailyImmediateCount >= this.dailyNudgeCap;

    const interruptibility = inFocusMode || inQuietHours ? 0.2 : capReached ? 0.5 : 1.0;
    const score = effectiveUrgency * interruptibility;

    let decision: AttentionDecisionKind;
    let reason: string;

    if (event.urgentBypass) {
      decision = "immediate";
      reason = "urgent_bypass";
    } else if (this.isMuted(now)) {
      decision = "digest";
      reason = "muted";
    } else if (score >= IMMEDIATE_SCORE_THRESHOLD) {
      decision = "immediate";
      reason = "score_immediate";
    } else if (score >= DIGEST_SCORE_THRESHOLD) {
      decision = "digest";
      if (inFocusMode) {
        reason = "throttled_focus_mode";
      } else if (inQuietHours) {
        reason = "throttled_quiet_hours";
      } else if (capReached) {
        reason = "throttled_daily_cap";
      } else {
        reason = "score_digest";
      }
    } else {
      decision = "silent";
      if (inFocusMode) {
        reason = "throttled_focus_mode";
      } else if (inQuietHours) {
        reason = "throttled_quiet_hours";
      } else if (capReached) {
        reason = "throttled_daily_cap";
      } else {
        reason = "score_silent";
      }
    }

    if (decision === "immediate") {
      this.dailyImmediateCount += 1;
    }

    return {
      decision,
      score,
      effectiveUrgency,
      interruptibility,
      reason,
      inFocusMode,
      inQuietHours,
      dailyImmediateCount: this.dailyImmediateCount,
      dailyNudgeCap: this.dailyNudgeCap,
    };
  }
}
