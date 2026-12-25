import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/**
 * Operating mode for the optional macOS shadow virtual display.
 * Defaults strictly to `"off"` unless explicitly opted in via `PA_SHADOW_DISPLAY=1`.
 */
export type ShadowDisplayMode = "off" | "virtual" | "unavailable";

export interface ShadowDisplayBounds {
  width: number;
  height: number;
  scale: number;
}

export interface ShadowDisplayStatus {
  mode: ShadowDisplayMode;
  active: boolean;
  displayId?: number;
  bounds?: ShadowDisplayBounds;
  peeking: boolean;
  reason?: string;
}

export interface ShadowDisplayAvailability {
  available: boolean;
  reason: string;
}

export interface ShadowDisplayHelperRunner {
  probe(): Promise<ShadowDisplayAvailability>;
  create(bounds: ShadowDisplayBounds): Promise<{ displayId: number; bounds: ShadowDisplayBounds }>;
  destroy(displayId: number): Promise<void>;
}

export interface ShadowDisplayManagerOptions {
  enabled?: boolean;
  platform?: NodeJS.Platform;
  helperScriptPath?: string;
  defaultBounds?: ShadowDisplayBounds;
  runner?: ShadowDisplayHelperRunner;
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_SHADOW_DISPLAY_BOUNDS: Readonly<ShadowDisplayBounds> = {
  width: 1920,
  height: 1080,
  scale: 2,
};

const DEFAULT_HELPER_SCRIPT_PATH = fileURLToPath(
  new URL("../../../scripts/shadow-display.swift", import.meta.url),
);

function cloneBounds(bounds: ShadowDisplayBounds): ShadowDisplayBounds {
  return {
    width: bounds.width,
    height: bounds.height,
    scale: bounds.scale,
  };
}

function cloneStatus(status: ShadowDisplayStatus): ShadowDisplayStatus {
  const cloned: ShadowDisplayStatus = {
    mode: status.mode,
    active: status.active,
    peeking: status.peeking,
  };
  if (status.displayId !== undefined) {
    cloned.displayId = status.displayId;
  }
  if (status.bounds !== undefined) {
    cloned.bounds = cloneBounds(status.bounds);
  }
  if (status.reason !== undefined) {
    cloned.reason = status.reason;
  }
  return cloned;
}

function formatErrorReason(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }
  return "shadow_display_error";
}

function isValidBounds(bounds: ShadowDisplayBounds): boolean {
  return (
    Number.isFinite(bounds.width) &&
    bounds.width > 0 &&
    Number.isFinite(bounds.height) &&
    bounds.height > 0 &&
    Number.isFinite(bounds.scale) &&
    bounds.scale > 0
  );
}

/**
 * Manages an opt-in macOS virtual shadow display scaffold (`CGVirtualDisplay`).
 *
 * Safety invariants:
 * - Defaults strictly to `mode: "off"` (`enabled = env.PA_SHADOW_DISPLAY === "1"`).
 * - Never spawns GUI windows or invokes live virtual-display APIs on its own;
 *   creation/destruction is strictly delegated to an injected `ShadowDisplayHelperRunner`.
 * - Degrades cleanly to `mode: "unavailable"` on non-darwin hosts, missing helpers,
 *   unwired runners, or helper errors.
 */
export class ShadowDisplayManager {
  private readonly enabled: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly helperScriptPath: string;
  private readonly defaultBounds: ShadowDisplayBounds;
  private readonly runner?: ShadowDisplayHelperRunner;
  private status: ShadowDisplayStatus;

  constructor(options: ShadowDisplayManagerOptions = {}) {
    const env = options.env ?? process.env;
    this.enabled = options.enabled ?? env.PA_SHADOW_DISPLAY === "1";
    this.platform = options.platform ?? process.platform;
    this.helperScriptPath = options.helperScriptPath ?? DEFAULT_HELPER_SCRIPT_PATH;
    this.defaultBounds = cloneBounds(options.defaultBounds ?? DEFAULT_SHADOW_DISPLAY_BOUNDS);
    this.runner = options.runner;
    this.status = this.enabled
      ? {
          mode: "off",
          active: false,
          peeking: false,
        }
      : {
          mode: "off",
          active: false,
          peeking: false,
          reason: "disabled",
        };
  }

  async probeAvailability(): Promise<ShadowDisplayAvailability> {
    if (this.platform !== "darwin") {
      return { available: false, reason: "non_darwin" };
    }
    if (this.runner) {
      return this.runner.probe();
    }
    try {
      await access(this.helperScriptPath, constants.R_OK);
      return { available: true, reason: "helper_script_present" };
    } catch {
      return { available: false, reason: "helper_script_missing" };
    }
  }

  async ensureDisplay(bounds?: ShadowDisplayBounds): Promise<ShadowDisplayStatus> {
    if (!this.enabled) {
      this.status = {
        mode: "off",
        active: false,
        peeking: false,
        reason: "disabled",
      };
      return this.getStatus();
    }

    if (this.status.active) {
      return this.getStatus();
    }

    const targetBounds = cloneBounds(bounds ?? this.defaultBounds);
    if (!isValidBounds(targetBounds)) {
      this.status = {
        mode: "unavailable",
        active: false,
        peeking: false,
        reason: "invalid_bounds",
      };
      return this.getStatus();
    }

    try {
      const availability = await this.probeAvailability();
      if (!availability.available) {
        this.status = {
          mode: "unavailable",
          active: false,
          peeking: false,
          reason: availability.reason,
        };
        return this.getStatus();
      }

      if (!this.runner) {
        this.status = {
          mode: "unavailable",
          active: false,
          peeking: false,
          reason: "helper_not_wired",
        };
        return this.getStatus();
      }

      const created = await this.runner.create(targetBounds);
      this.status = {
        mode: "virtual",
        active: true,
        displayId: created.displayId,
        bounds: cloneBounds(created.bounds),
        peeking: this.status.peeking,
      };
      return this.getStatus();
    } catch (error) {
      this.status = {
        mode: "unavailable",
        active: false,
        peeking: false,
        reason: formatErrorReason(error),
      };
      return this.getStatus();
    }
  }

  setPeeking(peeking: boolean): ShadowDisplayStatus {
    this.status = {
      ...this.status,
      peeking,
    };
    return this.getStatus();
  }

  getStatus(): ShadowDisplayStatus {
    return cloneStatus(this.status);
  }

  async release(): Promise<void> {
    const activeDisplayId = this.status.active ? this.status.displayId : undefined;
    const baseInactiveStatus: ShadowDisplayStatus = this.enabled
      ? {
          mode: "off",
          active: false,
          peeking: false,
        }
      : {
          mode: "off",
          active: false,
          peeking: false,
          reason: "disabled",
        };

    if (activeDisplayId === undefined || !this.runner) {
      this.status = baseInactiveStatus;
      return;
    }

    try {
      await this.runner.destroy(activeDisplayId);
      this.status = baseInactiveStatus;
    } catch (error) {
      this.status = {
        mode: "unavailable",
        active: false,
        peeking: false,
        reason: formatErrorReason(error),
      };
    }
  }
}
