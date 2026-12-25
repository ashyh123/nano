import { execFile as nodeExecFile } from "node:child_process";
import { readMacOsFocusMode } from "@pa/router";

export type PopupDeliveryMode = "popup" | "notification" | "both";
export type PopupDisplayAction =
  "dismissed" | "snoozed" | "timed_out" | "notified" | "suppressed" | "failed";

export interface PopupDisplayResult {
  shown: boolean;
  action: PopupDisplayAction;
  reason?: string;
  buttonClicked?: string;
  snoozeMinutes?: number;
  error?: string;
}

export interface PopupDisplayRequest {
  title: string;
  message: string;
  sound?: string;
  delivery?: PopupDeliveryMode;
  snoozeMinutes?: number;
  timeoutSeconds?: number;
  urgent?: boolean;
}

export interface PopupRunner {
  show(request: PopupDisplayRequest, signal?: AbortSignal): Promise<PopupDisplayResult>;
}

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

export interface ExecFileOptions {
  signal?: AbortSignal;
  timeout?: number;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options?: ExecFileOptions,
) => Promise<ExecFileResult>;

export interface MacOsPopupRunnerOptions {
  platform?: NodeJS.Platform;
  execFile?: ExecFileLike;
  defaultSound?: string;
  respectFocusMode?: boolean;
  focusReader?: () => boolean;
}

const DEFAULT_SOUND = "Glass";
const DEFAULT_SNOOZE_MINUTES = 5;
const MIN_SNOOZE_MINUTES = 1;
const MAX_SNOOZE_MINUTES = 1440;
const DEFAULT_TIMEOUT_SECONDS = 120;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 86400;
const DISMISS_LABEL = "知道了";
const SOUND_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const SYSTEM_SOUNDS_DIR = "/System/Library/Sounds";

const NOTIFICATION_SCRIPT = [
  "on run argv",
  "  set ttl to item 1 of argv",
  "  set msg to item 2 of argv",
  "  set snd to item 3 of argv",
  '  if snd is "" then',
  "    display notification msg with title ttl",
  "  else",
  "    display notification msg with title ttl sound name snd",
  "  end if",
  "end run",
].join("\n");

const DIALOG_SCRIPT = [
  "on run argv",
  "  set ttl to item 1 of argv",
  "  set msg to item 2 of argv",
  "  set snoozeLbl to item 3 of argv",
  "  set dismissLbl to item 4 of argv",
  "  set timeoutSec to (item 5 of argv) as integer",
  "  set res to display dialog msg with title ttl buttons {snoozeLbl, dismissLbl} default button dismissLbl with icon note giving up after timeoutSec",
  "  if gave up of res then",
  '    return "gave up:true"',
  "  else",
  '    return "button returned:" & (button returned of res)',
  "  end if",
  "end run",
].join("\n");

function defaultExecFile(
  file: string,
  args: readonly string[],
  options?: ExecFileOptions,
): Promise<ExecFileResult> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      [...args],
      {
        signal: options?.signal,
        timeout: options?.timeout,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({
          stdout: typeof stdout === "string" ? stdout : String(stdout),
          stderr: typeof stderr === "string" ? stderr : String(stderr),
        });
      },
    );
  });
}

function clampInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  const rounded = Math.round(value);
  if (rounded < min) {
    return min;
  }
  if (rounded > max) {
    return max;
  }
  return rounded;
}

function sanitizeSoundName(sound: string | undefined, defaultSound: string): string {
  const candidate = sound === undefined ? defaultSound : sound;
  if (candidate === "") {
    return "";
  }
  return SOUND_NAME_PATTERN.test(candidate) ? candidate : "";
}

function getStringProp(value: unknown, key: "message" | "stderr"): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  if (key === "message" && "message" in value && typeof value.message === "string") {
    return value.message;
  }
  if (key === "stderr" && "stderr" in value && typeof value.stderr === "string") {
    return value.stderr;
  }
  return undefined;
}

function getCodeProp(value: unknown): string | number | undefined {
  if (typeof value !== "object" || value === null || !("code" in value)) {
    return undefined;
  }
  const code = value.code;
  if (typeof code === "string" || typeof code === "number") {
    return code;
  }
  return undefined;
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  const msg = getStringProp(err, "message");
  if (msg !== undefined) {
    return msg;
  }
  return String(err);
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (err instanceof Error && err.name === "AbortError") {
    return true;
  }
  return getCodeProp(err) === "ABORT_ERR";
}

function isUserCanceledError(err: unknown): boolean {
  const code = getCodeProp(err);
  if (code === -128 || code === "-128") {
    return true;
  }
  const message = extractErrorMessage(err);
  const stderr = getStringProp(err, "stderr") ?? "";
  const combined = `${message}\n${stderr}`;
  return combined.includes("-128") || /user cancel(?:ed|led)/i.test(combined);
}

export function parseOsascriptDialogResult(
  stdout: string,
  snoozeLabel: string,
  dismissLabel: string,
  snoozeMinutes: number,
): PopupDisplayResult {
  const trimmed = stdout.trim();
  if (trimmed === "gave up:true" || trimmed.includes("gave up:true")) {
    return { shown: true, action: "timed_out" };
  }
  if (trimmed.startsWith("button returned:")) {
    const buttonClicked = trimmed.slice("button returned:".length);
    if (buttonClicked === snoozeLabel) {
      return { shown: true, action: "snoozed", buttonClicked, snoozeMinutes };
    }
    if (buttonClicked === dismissLabel) {
      return { shown: true, action: "dismissed", buttonClicked };
    }
    return { shown: true, action: "dismissed", buttonClicked };
  }
  return {
    shown: false,
    action: "failed",
    error: trimmed ? `Unexpected dialog output: ${trimmed}` : "Empty dialog output",
  };
}

export class MacOsPopupRunner implements PopupRunner {
  private readonly platform: NodeJS.Platform;
  private readonly execFileImpl: ExecFileLike;
  private readonly defaultSound: string;
  private readonly respectFocusMode: boolean;
  private readonly focusReader: () => boolean;

  constructor(options: MacOsPopupRunnerOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.execFileImpl = options.execFile ?? defaultExecFile;
    this.defaultSound = options.defaultSound ?? DEFAULT_SOUND;
    this.respectFocusMode = options.respectFocusMode ?? false;
    this.focusReader = options.focusReader ?? (() => readMacOsFocusMode());
  }

  async show(request: PopupDisplayRequest, signal?: AbortSignal): Promise<PopupDisplayResult> {
    if (this.platform !== "darwin") {
      return {
        shown: false,
        action: "failed",
        error: `macOS popup unavailable on platform: ${this.platform}`,
      };
    }

    if (signal?.aborted) {
      return { shown: false, action: "failed", error: "Popup aborted" };
    }

    if (this.respectFocusMode && !request.urgent) {
      let inFocusMode = false;
      try {
        inFocusMode = Boolean(this.focusReader());
      } catch {
        inFocusMode = false;
      }
      if (inFocusMode) {
        return { shown: false, action: "suppressed", reason: "focus_mode" };
      }
    }

    const delivery: PopupDeliveryMode = request.delivery ?? "popup";
    const snoozeMinutes = clampInteger(
      request.snoozeMinutes,
      DEFAULT_SNOOZE_MINUTES,
      MIN_SNOOZE_MINUTES,
      MAX_SNOOZE_MINUTES,
    );
    const timeoutSeconds = clampInteger(
      request.timeoutSeconds,
      DEFAULT_TIMEOUT_SECONDS,
      MIN_TIMEOUT_SECONDS,
      MAX_TIMEOUT_SECONDS,
    );
    const safeSound = sanitizeSoundName(request.sound, this.defaultSound);
    const snoozeLabel = `延后 ${snoozeMinutes} 分钟`;
    const dismissLabel = DISMISS_LABEL;

    switch (delivery) {
      case "notification":
        return this.showNotificationOnly(request.title, request.message, safeSound, signal);
      case "popup":
        this.playSoundNonBlocking(safeSound, signal);
        return this.runDialog(
          request.title,
          request.message,
          snoozeLabel,
          dismissLabel,
          snoozeMinutes,
          timeoutSeconds,
          signal,
        );
      case "both":
        try {
          await this.runNotification(request.title, request.message, safeSound, signal);
        } catch (err) {
          if (isAbortError(err, signal)) {
            return { shown: false, action: "failed", error: "Popup aborted" };
          }
          // Notification failure is non-fatal when delivery is "both".
        }
        if (signal?.aborted) {
          return { shown: false, action: "failed", error: "Popup aborted" };
        }
        return this.runDialog(
          request.title,
          request.message,
          snoozeLabel,
          dismissLabel,
          snoozeMinutes,
          timeoutSeconds,
          signal,
        );
      default: {
        const _exhaustive: never = delivery;
        return {
          shown: false,
          action: "failed",
          error: `Unsupported delivery mode: ${String(_exhaustive)}`,
        };
      }
    }
  }

  private execOptions(signal?: AbortSignal): ExecFileOptions | undefined {
    return signal ? { signal } : undefined;
  }

  private playSoundNonBlocking(soundName: string, signal?: AbortSignal): void {
    if (!soundName || !SOUND_NAME_PATTERN.test(soundName)) {
      return;
    }
    const soundPath = `${SYSTEM_SOUNDS_DIR}/${soundName}.aiff`;
    try {
      void this.execFileImpl("afplay", [soundPath], this.execOptions(signal)).catch(() => {
        // Missing or failed afplay is non-fatal.
      });
    } catch {
      // Synchronous invocation failure is also non-fatal.
    }
  }

  private async runNotification(
    title: string,
    message: string,
    safeSound: string,
    signal?: AbortSignal,
  ): Promise<ExecFileResult> {
    return this.execFileImpl(
      "osascript",
      ["-e", NOTIFICATION_SCRIPT, title, message, safeSound],
      this.execOptions(signal),
    );
  }

  private async showNotificationOnly(
    title: string,
    message: string,
    safeSound: string,
    signal?: AbortSignal,
  ): Promise<PopupDisplayResult> {
    try {
      await this.runNotification(title, message, safeSound, signal);
      if (signal?.aborted) {
        return { shown: false, action: "failed", error: "Popup aborted" };
      }
      return { shown: true, action: "notified" };
    } catch (err) {
      if (isAbortError(err, signal)) {
        return { shown: false, action: "failed", error: "Popup aborted" };
      }
      return { shown: false, action: "failed", error: extractErrorMessage(err) };
    }
  }

  private async runDialog(
    title: string,
    message: string,
    snoozeLabel: string,
    dismissLabel: string,
    snoozeMinutes: number,
    timeoutSeconds: number,
    signal?: AbortSignal,
  ): Promise<PopupDisplayResult> {
    try {
      const result = await this.execFileImpl(
        "osascript",
        ["-e", DIALOG_SCRIPT, title, message, snoozeLabel, dismissLabel, String(timeoutSeconds)],
        this.execOptions(signal),
      );
      if (signal?.aborted) {
        return { shown: false, action: "failed", error: "Popup aborted" };
      }
      return parseOsascriptDialogResult(result.stdout, snoozeLabel, dismissLabel, snoozeMinutes);
    } catch (err) {
      if (isAbortError(err, signal)) {
        return { shown: false, action: "failed", error: "Popup aborted" };
      }
      if (isUserCanceledError(err)) {
        return { shown: true, action: "dismissed", buttonClicked: "cancel" };
      }
      return { shown: false, action: "failed", error: extractErrorMessage(err) };
    }
  }
}
