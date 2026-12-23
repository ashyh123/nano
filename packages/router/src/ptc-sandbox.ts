import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten";

export type PtcToolHandler = (...args: unknown[]) => Promise<unknown> | unknown;
export type PtcToolBindings = Record<string, PtcToolHandler>;

export interface PtcSandboxOptions {
  timeoutMs?: number;
  memoryLimitBytes?: number;
  maxStackSizeBytes?: number;
  maxToolCalls?: number;
  maxOutputBytes?: number;
  maxLogs?: number;
}

export interface PtcExecutionResult {
  ok: boolean;
  value?: unknown;
  logs: string[];
  toolCalls: number;
  toolBreakdown: Record<string, number>;
  truncated: boolean;
  durationMs: number;
  error?: string;
}

export const DEFAULT_PTC_OPTIONS: Readonly<Required<PtcSandboxOptions>> = {
  timeoutMs: 10_000,
  memoryLimitBytes: 64 * 1024 * 1024,
  maxStackSizeBytes: 512 * 1024,
  maxToolCalls: 20,
  maxOutputBytes: 4096,
  maxLogs: 50,
};

let quickJsPromise: Promise<QuickJSWASMModule> | undefined;

function getCachedQuickJS(): Promise<QuickJSWASMModule> {
  if (!quickJsPromise) {
    quickJsPromise = getQuickJS().catch((error: unknown) => {
      quickJsPromise = undefined;
      throw error;
    });
  }
  return quickJsPromise;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    return String(error);
  } catch {
    return "Unknown error";
  }
}

function safeDump(vm: QuickJSContext, handle: QuickJSHandle): unknown {
  try {
    return vm.dump(handle);
  } catch {
    try {
      return vm.getString(handle);
    } catch {
      return "[Unserializable]";
    }
  }
}

function extractVmErrorMessage(vm: QuickJSContext, errorHandle: QuickJSHandle): string {
  const dumped = safeDump(vm, errorHandle);
  if (typeof dumped === "string") {
    return dumped;
  }
  if (dumped && typeof dumped === "object") {
    const name = "name" in dumped && typeof dumped.name === "string" ? dumped.name : undefined;
    const message =
      "message" in dumped && typeof dumped.message === "string" ? dumped.message : undefined;
    if (name && message) {
      return `${name}: ${message}`;
    }
    if (message) {
      return message;
    }
    if (name) {
      return name;
    }
  }
  return toErrorMessage(dumped);
}

function formatLogArg(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    typeof value === "symbol"
  ) {
    return String(value);
  }
  try {
    const json = JSON.stringify(value);
    return json ?? String(value);
  } catch {
    return "[Unserializable]";
  }
}

function truncateUtf8(input: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: "", truncated: input.length > 0 };
  }
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return { text: input, truncated: false };
  }
  let bytes = 0;
  let end = 0;
  for (const char of input) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > maxBytes) {
      break;
    }
    bytes += charBytes;
    end += char.length;
  }
  return { text: input.slice(0, end), truncated: true };
}

function finalizeOutput(
  value: unknown,
  maxOutputBytes: number,
): { value: unknown; truncated: boolean } {
  if (value === undefined) {
    return { value: undefined, truncated: false };
  }
  if (typeof value === "string") {
    const { text, truncated } = truncateUtf8(value, maxOutputBytes);
    return { value: text, truncated };
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    const { text, truncated } = truncateUtf8(String(value), maxOutputBytes);
    return { value: text, truncated };
  }
  if (serialized === undefined) {
    return { value: undefined, truncated: false };
  }
  if (Buffer.byteLength(serialized, "utf8") <= maxOutputBytes) {
    return { value, truncated: false };
  }
  const { text } = truncateUtf8(serialized, maxOutputBytes);
  return { value: text, truncated: true };
}

function isTimeoutErrorMessage(message: string): boolean {
  return message.toLowerCase().includes("interrupted");
}

function hostValueToHandle(
  vm: QuickJSContext,
  jsonParseHandle: QuickJSHandle,
  value: unknown,
): { handle: QuickJSHandle; owned: boolean } {
  if (value === undefined) {
    return { handle: vm.undefined, owned: false };
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    return { handle: vm.undefined, owned: false };
  }
  const strHandle = vm.newString(serialized);
  try {
    const parseResult = vm.callFunction(jsonParseHandle, vm.undefined, strHandle);
    if (parseResult.error) {
      const message = extractVmErrorMessage(vm, parseResult.error);
      parseResult.error.dispose();
      throw new Error(message);
    }
    return { handle: parseResult.value, owned: true };
  } finally {
    strHandle.dispose();
  }
}

function raceWithDeadline(
  promise: Promise<unknown>,
  remainingMs: number,
): Promise<"settled" | "timeout"> {
  return new Promise((resolve) => {
    if (remainingMs <= 0) {
      resolve("timeout");
      return;
    }
    const timer = setTimeout(() => {
      resolve("timeout");
    }, remainingMs);
    timer.unref?.();
    promise.then(
      () => {
        clearTimeout(timer);
        resolve("settled");
      },
      () => {
        clearTimeout(timer);
        resolve("settled");
      },
    );
  });
}

function safeDisposeHandle(handle: QuickJSHandle | undefined): void {
  if (handle?.alive) {
    handle.dispose();
  }
}

export async function runPtcCode(
  code: string,
  bindings: PtcToolBindings,
  options?: PtcSandboxOptions,
): Promise<PtcExecutionResult> {
  const startedAt = Date.now();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_PTC_OPTIONS.timeoutMs;
  const memoryLimitBytes = options?.memoryLimitBytes ?? DEFAULT_PTC_OPTIONS.memoryLimitBytes;
  const maxStackSizeBytes = options?.maxStackSizeBytes ?? DEFAULT_PTC_OPTIONS.maxStackSizeBytes;
  const maxToolCalls = options?.maxToolCalls ?? DEFAULT_PTC_OPTIONS.maxToolCalls;
  const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_PTC_OPTIONS.maxOutputBytes;
  const maxLogs = options?.maxLogs ?? DEFAULT_PTC_OPTIONS.maxLogs;
  const maxTotalLogBytes = Math.max(maxOutputBytes, 4096) * 4;
  const deadline = startedAt + timeoutMs;

  const logs: string[] = [];
  let totalLogBytes = 0;
  let toolCalls = 0;
  const toolBreakdown: Record<string, number> = {};

  const makeFailure = (error: string): PtcExecutionResult => ({
    ok: false,
    logs,
    toolCalls,
    toolBreakdown,
    truncated: false,
    durationMs: Date.now() - startedAt,
    error,
  });

  const makeTimeoutFailure = (): PtcExecutionResult =>
    makeFailure(`PTC execution timed out after ${timeoutMs}ms`);

  let runtime: QuickJSRuntime | undefined;
  let vm: QuickJSContext | undefined;
  let disposed = false;
  let jsonHandle: QuickJSHandle | undefined;
  let jsonParseHandle: QuickJSHandle | undefined;
  let objectHandle: QuickJSHandle | undefined;
  let objectFreezeHandle: QuickJSHandle | undefined;
  let outerPromiseHandle: QuickJSHandle | undefined;
  const activeDeferreds = new Set<QuickJSDeferredPromise>();
  const pendingHostPromises = new Set<Promise<void>>();
  let jobFailureMessage: string | undefined;

  const pumpJobs = (): void => {
    if (disposed || !runtime || !vm) {
      return;
    }
    while (!disposed) {
      if (Date.now() >= deadline) {
        jobFailureMessage ??= `PTC execution timed out after ${timeoutMs}ms`;
        return;
      }
      const result = runtime.executePendingJobs();
      if (result.error) {
        const message = extractVmErrorMessage(result.error.context, result.error);
        result.error.dispose();
        jobFailureMessage ??=
          Date.now() >= deadline || isTimeoutErrorMessage(message)
            ? `PTC execution timed out after ${timeoutMs}ms`
            : message;
        return;
      }
      if (result.value === 0) {
        return;
      }
    }
  };

  try {
    const QuickJS = await getCachedQuickJS();
    if (Date.now() >= deadline) {
      return makeTimeoutFailure();
    }

    runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(memoryLimitBytes);
    runtime.setMaxStackSize(maxStackSizeBytes);
    runtime.setInterruptHandler(() => disposed || Date.now() >= deadline);

    vm = runtime.newContext();
    const ctx = vm;

    // Capture intrinsic helpers before user code runs so guest code cannot tamper with them.
    jsonHandle = ctx.getProp(ctx.global, "JSON");
    jsonParseHandle = ctx.getProp(jsonHandle, "parse");
    objectHandle = ctx.getProp(ctx.global, "Object");
    objectFreezeHandle = ctx.getProp(objectHandle, "freeze");
    const safeJsonParse = jsonParseHandle;
    const safeObject = objectHandle;
    const safeObjectFreeze = objectFreezeHandle;

    const freezeObject = (target: QuickJSHandle): void => {
      const frozen = ctx.callFunction(safeObjectFreeze, safeObject, target);
      if (frozen.error) {
        const message = extractVmErrorMessage(ctx, frozen.error);
        frozen.error.dispose();
        throw new Error(message);
      }
      frozen.value.dispose();
    };

    // Inject bounded console.log helper.
    const consoleObj = ctx.newObject();
    const logFn = ctx.newFunction("log", (...argHandles) => {
      if (logs.length >= maxLogs || totalLogBytes >= maxTotalLogBytes) {
        return ctx.undefined;
      }
      const line = argHandles.map((handle) => formatLogArg(safeDump(ctx, handle))).join(" ");
      const remainingLogBytes = maxTotalLogBytes - totalLogBytes;
      const { text } = truncateUtf8(line, remainingLogBytes);
      totalLogBytes += Buffer.byteLength(text, "utf8");
      logs.push(text);
      return ctx.undefined;
    });
    ctx.defineProp(consoleObj, "log", {
      value: logFn,
      configurable: false,
      enumerable: true,
    });
    logFn.dispose();
    freezeObject(consoleObj);
    ctx.defineProp(ctx.global, "console", {
      value: consoleObj,
      configurable: false,
      enumerable: true,
    });
    consoleObj.dispose();

    // Inject frozen globalThis.tools object wrapping each host binding.
    const toolsObj = ctx.newObject();
    for (const [name, handler] of Object.entries(bindings)) {
      const toolFn = ctx.newFunction(name, (...argHandles) => {
        const deferred = ctx.newPromise();

        if (disposed || Date.now() >= deadline) {
          const errHandle = ctx.newError(`PTC execution timed out after ${timeoutMs}ms`);
          deferred.reject(errHandle);
          errHandle.dispose();
          return deferred.handle;
        }

        if (toolCalls >= maxToolCalls) {
          const errHandle = ctx.newError(`PTC tool call limit exceeded (max ${maxToolCalls})`);
          deferred.reject(errHandle);
          errHandle.dispose();
          return deferred.handle;
        }

        toolCalls += 1;
        toolBreakdown[name] = (toolBreakdown[name] ?? 0) + 1;

        const args = argHandles.map((handle) => safeDump(ctx, handle));
        activeDeferreds.add(deferred);

        const hostPromise: Promise<void> = Promise.resolve()
          .then(() => handler(...args))
          .then(
            (value) => {
              if (disposed) {
                return;
              }
              try {
                const { handle, owned } = hostValueToHandle(ctx, safeJsonParse, value);
                try {
                  deferred.resolve(handle);
                } finally {
                  if (owned) {
                    safeDisposeHandle(handle);
                  }
                }
              } catch (convertError) {
                const errHandle = ctx.newError(
                  `Failed to serialize tool result for "${name}": ${toErrorMessage(convertError)}`,
                );
                deferred.reject(errHandle);
                errHandle.dispose();
              } finally {
                activeDeferreds.delete(deferred);
              }
              pumpJobs();
            },
            (toolError: unknown) => {
              if (disposed) {
                return;
              }
              try {
                const errHandle = ctx.newError(toErrorMessage(toolError));
                deferred.reject(errHandle);
                errHandle.dispose();
              } finally {
                activeDeferreds.delete(deferred);
              }
              pumpJobs();
            },
          )
          .finally(() => {
            pendingHostPromises.delete(hostPromise);
          });

        pendingHostPromises.add(hostPromise);
        return deferred.handle;
      });

      ctx.defineProp(toolsObj, name, {
        value: toolFn,
        configurable: false,
        enumerable: true,
      });
      toolFn.dispose();
    }

    freezeObject(toolsObj);
    ctx.defineProp(ctx.global, "tools", {
      value: toolsObj,
      configurable: false,
      enumerable: true,
    });
    toolsObj.dispose();

    const wrappedCode = `(async () => {\n${code}\n})()`;
    const evalResult = ctx.evalCode(wrappedCode, "ptc.js");
    if (evalResult.error) {
      const message = extractVmErrorMessage(ctx, evalResult.error);
      evalResult.error.dispose();
      if (Date.now() >= deadline || isTimeoutErrorMessage(message)) {
        return makeTimeoutFailure();
      }
      return makeFailure(message);
    }

    outerPromiseHandle = evalResult.value;

    while (true) {
      pumpJobs();

      const state = ctx.getPromiseState(outerPromiseHandle);
      if (state.type === "fulfilled") {
        const dumped = safeDump(ctx, state.value);
        state.value.dispose();
        const { value, truncated } = finalizeOutput(dumped, maxOutputBytes);
        return {
          ok: true,
          value,
          logs,
          toolCalls,
          toolBreakdown,
          truncated,
          durationMs: Date.now() - startedAt,
        };
      }

      if (state.type === "rejected") {
        const message = extractVmErrorMessage(ctx, state.error);
        state.error.dispose();
        if (Date.now() >= deadline || isTimeoutErrorMessage(message)) {
          return makeTimeoutFailure();
        }
        return makeFailure(message);
      }

      if (jobFailureMessage) {
        return makeFailure(jobFailureMessage);
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return makeTimeoutFailure();
      }

      if (pendingHostPromises.size === 0) {
        return makeFailure("PTC execution returned a promise that never settled");
      }

      const outcome = await raceWithDeadline(Promise.race(pendingHostPromises), remainingMs);
      if (outcome === "timeout") {
        return makeTimeoutFailure();
      }
    }
  } catch (error) {
    const message = toErrorMessage(error);
    if (Date.now() >= deadline || isTimeoutErrorMessage(message)) {
      return makeTimeoutFailure();
    }
    return makeFailure(message);
  } finally {
    disposed = true;
    for (const deferred of activeDeferreds) {
      deferred.dispose();
    }
    activeDeferreds.clear();
    safeDisposeHandle(outerPromiseHandle);
    safeDisposeHandle(objectFreezeHandle);
    safeDisposeHandle(objectHandle);
    safeDisposeHandle(jsonParseHandle);
    safeDisposeHandle(jsonHandle);
    if (vm?.alive) {
      vm.dispose();
    }
    if (runtime?.alive) {
      runtime.dispose();
    }
  }
}
