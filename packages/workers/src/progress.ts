import type { AgentSessionEvent } from "@mariozechner/pi-coding-agent";
import type { ProgressKind } from "@pa/protocol";

export const DEFAULT_PROGRESS_THROTTLE_MS = 700;
export const THINKING_FLUSH_CHARS = 120;
export const OUTPUT_FLUSH_CHARS = 160;

export interface ProgressBufferOptions {
  kind: ProgressKind;
  emit: (kind: ProgressKind, text: string) => void;
  throttleMs?: number;
  maxChars?: number;
  flushOnNewline?: boolean;
}

export interface ProgressBuffer {
  push(chunk: string): void;
  flush(): void;
  clearTimer(): void;
}

export function createProgressBuffer(options: ProgressBufferOptions): ProgressBuffer {
  const throttleMs = options.throttleMs ?? DEFAULT_PROGRESS_THROTTLE_MS;
  const maxChars = options.maxChars ?? OUTPUT_FLUSH_CHARS;
  const flushOnNewline = options.flushOnNewline ?? true;

  let buffer = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const flush = (): void => {
    clearTimer();
    const text = buffer.trim();
    buffer = "";
    if (text.length > 0) {
      options.emit(options.kind, text);
    }
  };

  const push = (chunk: string): void => {
    if (!chunk) return;
    buffer += chunk;
    if ((flushOnNewline && chunk.includes("\n")) || buffer.length >= maxChars) {
      flush();
      return;
    }
    if (timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        flush();
      }, throttleMs);
      timer.unref?.();
    }
  };

  return { push, flush, clearTimer };
}

export interface SessionProgressSubscriptionOptions {
  onOutputChunk?: (chunk: string) => void;
  onProgress?: (kind: ProgressKind, text: string) => void;
  onTurnStart?: () => void;
  throttleMs?: number;
}

export interface SessionProgressSubscription {
  flush(): void;
  dispose(): void;
}

export function subscribeSessionProgress(
  session: { subscribe?: (listener: (event: AgentSessionEvent) => void) => () => void },
  options: SessionProgressSubscriptionOptions,
): SessionProgressSubscription {
  const hasOutputChunk = typeof options.onOutputChunk === "function";
  const hasProgress = typeof options.onProgress === "function";
  const hasTurnStart = typeof options.onTurnStart === "function";

  if (
    (!hasOutputChunk && !hasProgress && !hasTurnStart) ||
    typeof session.subscribe !== "function"
  ) {
    return {
      flush: () => {},
      dispose: () => {},
    };
  }

  const thinkingBuffer = options.onProgress
    ? createProgressBuffer({
        kind: "thinking",
        emit: options.onProgress,
        throttleMs: options.throttleMs,
        maxChars: THINKING_FLUSH_CHARS,
      })
    : undefined;

  const outputBuffer = options.onProgress
    ? createProgressBuffer({
        kind: "output",
        emit: options.onProgress,
        throttleMs: options.throttleMs,
        maxChars: OUTPUT_FLUSH_CHARS,
      })
    : undefined;

  const flush = (): void => {
    thinkingBuffer?.flush();
    outputBuffer?.flush();
  };

  const unsubscribe = session.subscribe((event) => {
    if (event.type === "turn_start") {
      options.onTurnStart?.();
      return;
    }

    if (event.type === "message_update") {
      const msgEvent = event.assistantMessageEvent;
      if (msgEvent.type === "thinking_delta") {
        thinkingBuffer?.push(msgEvent.delta);
      } else if (msgEvent.type === "text_delta") {
        options.onOutputChunk?.(msgEvent.delta);
        outputBuffer?.push(msgEvent.delta);
      }
      return;
    }

    if (event.type === "tool_execution_start") {
      options.onOutputChunk?.(`\n[tool:${event.toolName}]\n`);
      if (options.onProgress) {
        flush();
        options.onProgress("tool", `调用工具: ${event.toolName}`);
      }
      return;
    }

    if (event.type === "message_end") {
      flush();
    }
  });

  let disposed = false;
  return {
    flush,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      flush();
      thinkingBuffer?.clearTimer();
      outputBuffer?.clearTimer();
      unsubscribe?.();
    },
  };
}
