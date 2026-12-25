import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import type { PtcNamespaceRegistry } from "./ptc-registry.js";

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

export interface PtcSessionManagerOptions extends PtcSandboxOptions {
  /** Idle TTL before a persistent session runtime is evicted (default 10 minutes). */
  idleTtlMs?: number;
  /** Default namespace registry exposed via `tools.use(namespace)` when not overridden per call. */
  namespaceRegistry?: PtcNamespaceRegistry;
}

export interface PtcSessionRunOptions extends PtcSandboxOptions {
  /** Optional namespace registry exposed via `tools.use(namespace)` for this call. */
  namespaceRegistry?: PtcNamespaceRegistry;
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

export const DEFAULT_PTC_SESSION_TTL_MS = 10 * 60 * 1000;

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

function isOutOfMemoryMessage(message: string): boolean {
  return message.toLowerCase().includes("out of memory");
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

function freezeObjectInContext(
  ctx: QuickJSContext,
  safeObject: QuickJSHandle,
  safeObjectFreeze: QuickJSHandle,
  target: QuickJSHandle,
): void {
  const frozen = ctx.callFunction(safeObjectFreeze, safeObject, target);
  if (frozen.error) {
    const message = extractVmErrorMessage(ctx, frozen.error);
    frozen.error.dispose();
    throw new Error(message);
  }
  frozen.value.dispose();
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
    freezeObjectInContext(ctx, safeObject, safeObjectFreeze, consoleObj);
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

    freezeObjectInContext(ctx, safeObject, safeObjectFreeze, toolsObj);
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

interface ActiveCallState {
  timeoutMs: number;
  deadline: number;
  maxToolCalls: number;
  maxLogs: number;
  maxTotalLogBytes: number;
  logs: string[];
  totalLogBytes: number;
  toolCalls: number;
  toolBreakdown: Record<string, number>;
  bindings: PtcToolBindings;
  namespaceRegistry?: PtcNamespaceRegistry;
  activeDeferreds: Set<QuickJSDeferredPromise>;
  pendingHostPromises: Set<Promise<void>>;
  jobFailureMessage?: string;
  aborted: boolean;
}

interface PersistentSessionEntry {
  runtime: QuickJSRuntime;
  vm: QuickJSContext;
  jsonHandle: QuickJSHandle;
  jsonParseHandle: QuickJSHandle;
  objectHandle: QuickJSHandle;
  objectFreezeHandle: QuickJSHandle;
  currentToolsHandle?: QuickJSHandle;
  disposed: boolean;
  lastUsedAt: number;
  activeCall: ActiveCallState | null;
}

/**
 * Manages persistent per-session QuickJS WASM runtimes so `globalThis.$state`
 * (and user-defined globals) persist across `run_code` calls within a session.
 * Enforces memory cap, per-call interrupt deadline, max tool calls, and idle TTL eviction.
 */
export class PersistentPtcSessionManager {
  private readonly defaults: Required<PtcSandboxOptions>;
  private readonly idleTtlMs: number;
  private readonly defaultNamespaceRegistry?: PtcNamespaceRegistry;
  private readonly sessions = new Map<string, PersistentSessionEntry>();
  private readonly sessionLocks = new Map<string, Promise<unknown>>();

  constructor(options?: PtcSessionManagerOptions) {
    this.defaults = {
      timeoutMs: options?.timeoutMs ?? DEFAULT_PTC_OPTIONS.timeoutMs,
      memoryLimitBytes: options?.memoryLimitBytes ?? DEFAULT_PTC_OPTIONS.memoryLimitBytes,
      maxStackSizeBytes: options?.maxStackSizeBytes ?? DEFAULT_PTC_OPTIONS.maxStackSizeBytes,
      maxToolCalls: options?.maxToolCalls ?? DEFAULT_PTC_OPTIONS.maxToolCalls,
      maxOutputBytes: options?.maxOutputBytes ?? DEFAULT_PTC_OPTIONS.maxOutputBytes,
      maxLogs: options?.maxLogs ?? DEFAULT_PTC_OPTIONS.maxLogs,
    };
    this.idleTtlMs = options?.idleTtlMs ?? DEFAULT_PTC_SESSION_TTL_MS;
    this.defaultNamespaceRegistry = options?.namespaceRegistry;
  }

  getSessionCount(): number {
    return this.sessions.size;
  }

  disposeSession(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      return false;
    }
    this.sessions.delete(sessionId);
    this.destroyEntry(entry);
    return true;
  }

  disposeAll(): void {
    const entries = Array.from(this.sessions.values());
    this.sessions.clear();
    for (const entry of entries) {
      this.destroyEntry(entry);
    }
  }

  evictIdle(now: number = Date.now()): number {
    let evicted = 0;
    for (const [sessionId, entry] of Array.from(this.sessions.entries())) {
      if (entry.activeCall !== null) {
        continue;
      }
      if (now - entry.lastUsedAt >= this.idleTtlMs) {
        this.sessions.delete(sessionId);
        this.destroyEntry(entry);
        evicted += 1;
      }
    }
    return evicted;
  }

  runInSession(
    sessionId: string,
    code: string,
    bindings: PtcToolBindings,
    options?: PtcSessionRunOptions,
  ): Promise<PtcExecutionResult> {
    const prev = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => this.executeInSession(sessionId, code, bindings, options));
    this.sessionLocks.set(sessionId, run);
    run.finally(() => {
      if (this.sessionLocks.get(sessionId) === run) {
        this.sessionLocks.delete(sessionId);
      }
    });
    return run;
  }

  private destroyEntry(entry: PersistentSessionEntry): void {
    entry.disposed = true;
    const call = entry.activeCall;
    if (call) {
      call.aborted = true;
      for (const deferred of call.activeDeferreds) {
        deferred.dispose();
      }
      call.activeDeferreds.clear();
      entry.activeCall = null;
    }
    safeDisposeHandle(entry.currentToolsHandle);
    entry.currentToolsHandle = undefined;
    safeDisposeHandle(entry.objectFreezeHandle);
    safeDisposeHandle(entry.objectHandle);
    safeDisposeHandle(entry.jsonParseHandle);
    safeDisposeHandle(entry.jsonHandle);
    if (entry.vm.alive) {
      entry.vm.dispose();
    }
    if (entry.runtime.alive) {
      entry.runtime.dispose();
    }
  }

  private pumpJobs(entry: PersistentSessionEntry, call: ActiveCallState): void {
    if (entry.disposed || call.aborted) {
      return;
    }
    while (!entry.disposed && !call.aborted) {
      if (Date.now() >= call.deadline) {
        call.jobFailureMessage ??= `PTC execution timed out after ${call.timeoutMs}ms`;
        return;
      }
      const result = entry.runtime.executePendingJobs();
      if (result.error) {
        const message = extractVmErrorMessage(result.error.context, result.error);
        result.error.dispose();
        call.jobFailureMessage ??=
          Date.now() >= call.deadline || isTimeoutErrorMessage(message)
            ? `PTC execution timed out after ${call.timeoutMs}ms`
            : message;
        return;
      }
      if (result.value === 0) {
        return;
      }
    }
  }

  private invokeHostTool(
    entry: PersistentSessionEntry,
    breakdownKey: string,
    resolveHandler: (call: ActiveCallState) => PtcToolHandler | undefined,
    argHandles: QuickJSHandle[],
  ): QuickJSHandle {
    const ctx = entry.vm;
    const call = entry.activeCall;
    const deferred = ctx.newPromise();

    if (!call || call.aborted || entry.disposed || Date.now() >= call.deadline) {
      const errHandle = ctx.newError(
        call ? `PTC execution timed out after ${call.timeoutMs}ms` : "PTC session is not active",
      );
      deferred.reject(errHandle);
      errHandle.dispose();
      return deferred.handle;
    }

    if (call.toolCalls >= call.maxToolCalls) {
      const errHandle = ctx.newError(`PTC tool call limit exceeded (max ${call.maxToolCalls})`);
      deferred.reject(errHandle);
      errHandle.dispose();
      return deferred.handle;
    }

    const handler = resolveHandler(call);
    if (!handler) {
      const errHandle = ctx.newError(`PTC tool "${breakdownKey}" is not available`);
      deferred.reject(errHandle);
      errHandle.dispose();
      return deferred.handle;
    }

    call.toolCalls += 1;
    call.toolBreakdown[breakdownKey] = (call.toolBreakdown[breakdownKey] ?? 0) + 1;

    const args = argHandles.map((handle) => safeDump(ctx, handle));
    call.activeDeferreds.add(deferred);

    const hostPromise: Promise<void> = Promise.resolve()
      .then(() => handler(...args))
      .then(
        (value) => {
          if (entry.disposed || call.aborted) {
            return;
          }
          try {
            const { handle, owned } = hostValueToHandle(ctx, entry.jsonParseHandle, value);
            try {
              deferred.resolve(handle);
            } finally {
              if (owned) {
                safeDisposeHandle(handle);
              }
            }
          } catch (convertError) {
            const errHandle = ctx.newError(
              `Failed to serialize tool result for "${breakdownKey}": ${toErrorMessage(convertError)}`,
            );
            deferred.reject(errHandle);
            errHandle.dispose();
          } finally {
            call.activeDeferreds.delete(deferred);
          }
          this.pumpJobs(entry, call);
        },
        (toolError: unknown) => {
          if (entry.disposed || call.aborted) {
            return;
          }
          try {
            const errHandle = ctx.newError(toErrorMessage(toolError));
            deferred.reject(errHandle);
            errHandle.dispose();
          } finally {
            call.activeDeferreds.delete(deferred);
          }
          this.pumpJobs(entry, call);
        },
      )
      .finally(() => {
        call.pendingHostPromises.delete(hostPromise);
      });

    call.pendingHostPromises.add(hostPromise);
    return deferred.handle;
  }

  private buildToolsHandle(
    entry: PersistentSessionEntry,
    bindings: PtcToolBindings,
    namespaceRegistry?: PtcNamespaceRegistry,
  ): QuickJSHandle {
    const ctx = entry.vm;
    const toolsObj = ctx.newObject();

    for (const name of Object.keys(bindings)) {
      const toolFn = ctx.newFunction(name, (...argHandles) =>
        this.invokeHostTool(entry, name, (call) => call.bindings[name], argHandles),
      );
      ctx.defineProp(toolsObj, name, {
        value: toolFn,
        configurable: false,
        enumerable: true,
      });
      toolFn.dispose();
    }

    if (namespaceRegistry && !Object.hasOwn(bindings, "use")) {
      const useFn = ctx.newFunction("use", (nsHandle) => {
        const call = entry.activeCall;
        const registry = call?.namespaceRegistry ?? namespaceRegistry;
        const ns = nsHandle ? safeDump(ctx, nsHandle) : undefined;
        if (typeof ns !== "string" || ns.trim().length === 0) {
          throw new Error("tools.use(namespace) requires a non-empty string");
        }
        const trimmed = ns.trim();
        const boundMap = registry.use(trimmed);
        const nsObj = ctx.newObject();
        for (const methodName of Object.keys(boundMap)) {
          const breakdownKey = `${trimmed}.${methodName}`;
          const methodFn = ctx.newFunction(methodName, (...argHandles) =>
            this.invokeHostTool(
              entry,
              breakdownKey,
              (activeCall) => {
                const activeRegistry = activeCall.namespaceRegistry ?? registry;
                return activeRegistry.use(trimmed)[methodName];
              },
              argHandles,
            ),
          );
          ctx.defineProp(nsObj, methodName, {
            value: methodFn,
            configurable: false,
            enumerable: true,
          });
          methodFn.dispose();
        }
        freezeObjectInContext(ctx, entry.objectHandle, entry.objectFreezeHandle, nsObj);
        return nsObj;
      });

      ctx.defineProp(toolsObj, "use", {
        value: useFn,
        configurable: false,
        enumerable: true,
      });
      useFn.dispose();
    }

    freezeObjectInContext(ctx, entry.objectHandle, entry.objectFreezeHandle, toolsObj);
    return toolsObj;
  }

  private async getOrCreateSession(
    sessionId: string,
    memoryLimitBytes: number,
    maxStackSizeBytes: number,
    now: number,
  ): Promise<PersistentSessionEntry> {
    const existing = this.sessions.get(sessionId);
    if (existing && !existing.disposed && existing.vm.alive && existing.runtime.alive) {
      return existing;
    }
    if (existing) {
      this.disposeSession(sessionId);
    }

    const QuickJS = await getCachedQuickJS();
    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(memoryLimitBytes);
    runtime.setMaxStackSize(maxStackSizeBytes);

    const vm = runtime.newContext();
    const jsonHandle = vm.getProp(vm.global, "JSON");
    const jsonParseHandle = vm.getProp(jsonHandle, "parse");
    const objectHandle = vm.getProp(vm.global, "Object");
    const objectFreezeHandle = vm.getProp(objectHandle, "freeze");

    const entry: PersistentSessionEntry = {
      runtime,
      vm,
      jsonHandle,
      jsonParseHandle,
      objectHandle,
      objectFreezeHandle,
      disposed: false,
      lastUsedAt: now,
      activeCall: null,
    };

    runtime.setInterruptHandler(
      () =>
        entry.disposed || (entry.activeCall !== null && Date.now() >= entry.activeCall.deadline),
    );

    // Inject bounded console.log delegating to whichever call is active.
    const consoleObj = vm.newObject();
    const logFn = vm.newFunction("log", (...argHandles) => {
      const call = entry.activeCall;
      if (!call || call.aborted || call.logs.length >= call.maxLogs) {
        return vm.undefined;
      }
      if (call.totalLogBytes >= call.maxTotalLogBytes) {
        return vm.undefined;
      }
      const line = argHandles.map((handle) => formatLogArg(safeDump(vm, handle))).join(" ");
      const remainingLogBytes = call.maxTotalLogBytes - call.totalLogBytes;
      const { text } = truncateUtf8(line, remainingLogBytes);
      call.totalLogBytes += Buffer.byteLength(text, "utf8");
      call.logs.push(text);
      return vm.undefined;
    });
    vm.defineProp(consoleObj, "log", {
      value: logFn,
      configurable: false,
      enumerable: true,
    });
    logFn.dispose();
    freezeObjectInContext(vm, objectHandle, objectFreezeHandle, consoleObj);
    vm.defineProp(vm.global, "console", {
      value: consoleObj,
      configurable: false,
      enumerable: true,
    });
    consoleObj.dispose();

    // Expose non-configurable getter for `globalThis.tools` so guest code cannot tamper
    // with it while each turn swaps in a fresh frozen binding map without losing $state.
    vm.defineProp(vm.global, "tools", {
      get: () => {
        if (entry.currentToolsHandle?.alive) {
          return entry.currentToolsHandle.dup();
        }
        return vm.undefined;
      },
      configurable: false,
      enumerable: true,
    });

    this.sessions.set(sessionId, entry);
    return entry;
  }

  private async executeInSession(
    sessionId: string,
    code: string,
    bindings: PtcToolBindings,
    options?: PtcSessionRunOptions,
  ): Promise<PtcExecutionResult> {
    const startedAt = Date.now();
    this.evictIdle(startedAt);

    const timeoutMs = options?.timeoutMs ?? this.defaults.timeoutMs;
    const memoryLimitBytes = options?.memoryLimitBytes ?? this.defaults.memoryLimitBytes;
    const maxStackSizeBytes = options?.maxStackSizeBytes ?? this.defaults.maxStackSizeBytes;
    const maxToolCalls = options?.maxToolCalls ?? this.defaults.maxToolCalls;
    const maxOutputBytes = options?.maxOutputBytes ?? this.defaults.maxOutputBytes;
    const maxLogs = options?.maxLogs ?? this.defaults.maxLogs;
    const maxTotalLogBytes = Math.max(maxOutputBytes, 4096) * 4;
    const namespaceRegistry = options?.namespaceRegistry ?? this.defaultNamespaceRegistry;
    const deadline = startedAt + timeoutMs;

    const call: ActiveCallState = {
      timeoutMs,
      deadline,
      maxToolCalls,
      maxLogs,
      maxTotalLogBytes,
      logs: [],
      totalLogBytes: 0,
      toolCalls: 0,
      toolBreakdown: {},
      bindings,
      namespaceRegistry,
      activeDeferreds: new Set(),
      pendingHostPromises: new Set(),
      aborted: false,
    };

    const makeFailure = (error: string): PtcExecutionResult => ({
      ok: false,
      logs: call.logs,
      toolCalls: call.toolCalls,
      toolBreakdown: call.toolBreakdown,
      truncated: false,
      durationMs: Date.now() - startedAt,
      error,
    });

    const makeTimeoutFailure = (): PtcExecutionResult =>
      makeFailure(`PTC execution timed out after ${timeoutMs}ms`);

    let entry: PersistentSessionEntry | undefined;
    let outerPromiseHandle: QuickJSHandle | undefined;
    let shouldDestroySession = false;

    try {
      entry = await this.getOrCreateSession(
        sessionId,
        memoryLimitBytes,
        maxStackSizeBytes,
        startedAt,
      );
      if (Date.now() >= deadline) {
        return makeTimeoutFailure();
      }

      entry.activeCall = call;
      entry.lastUsedAt = startedAt;

      const nextToolsHandle = this.buildToolsHandle(entry, bindings, namespaceRegistry);
      safeDisposeHandle(entry.currentToolsHandle);
      entry.currentToolsHandle = nextToolsHandle;

      const wrappedCode = `(async () => {\n${code}\n})()`;
      const evalResult = entry.vm.evalCode(wrappedCode, "ptc.js");
      if (evalResult.error) {
        const message = extractVmErrorMessage(entry.vm, evalResult.error);
        evalResult.error.dispose();
        if (isOutOfMemoryMessage(message)) {
          shouldDestroySession = true;
        }
        if (Date.now() >= deadline || isTimeoutErrorMessage(message)) {
          return makeTimeoutFailure();
        }
        return makeFailure(message);
      }

      outerPromiseHandle = evalResult.value;

      while (true) {
        this.pumpJobs(entry, call);

        const state = entry.vm.getPromiseState(outerPromiseHandle);
        if (state.type === "fulfilled") {
          const dumped = safeDump(entry.vm, state.value);
          state.value.dispose();
          const { value, truncated } = finalizeOutput(dumped, maxOutputBytes);
          return {
            ok: true,
            value,
            logs: call.logs,
            toolCalls: call.toolCalls,
            toolBreakdown: call.toolBreakdown,
            truncated,
            durationMs: Date.now() - startedAt,
          };
        }

        if (state.type === "rejected") {
          const message = extractVmErrorMessage(entry.vm, state.error);
          state.error.dispose();
          if (isOutOfMemoryMessage(message)) {
            shouldDestroySession = true;
          }
          if (Date.now() >= deadline || isTimeoutErrorMessage(message)) {
            if (call.pendingHostPromises.size > 0) {
              shouldDestroySession = true;
            }
            return makeTimeoutFailure();
          }
          return makeFailure(message);
        }

        if (call.jobFailureMessage) {
          if (isOutOfMemoryMessage(call.jobFailureMessage)) {
            shouldDestroySession = true;
          }
          if (
            isTimeoutErrorMessage(call.jobFailureMessage) ||
            call.jobFailureMessage.includes("timed out")
          ) {
            if (call.pendingHostPromises.size > 0) {
              shouldDestroySession = true;
            }
          }
          return makeFailure(call.jobFailureMessage);
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          shouldDestroySession = call.pendingHostPromises.size > 0;
          return makeTimeoutFailure();
        }

        if (call.pendingHostPromises.size === 0) {
          return makeFailure("PTC execution returned a promise that never settled");
        }

        const outcome = await raceWithDeadline(Promise.race(call.pendingHostPromises), remainingMs);
        if (outcome === "timeout") {
          shouldDestroySession = true;
          return makeTimeoutFailure();
        }
      }
    } catch (error) {
      const message = toErrorMessage(error);
      shouldDestroySession = true;
      if (Date.now() >= deadline || isTimeoutErrorMessage(message)) {
        return makeTimeoutFailure();
      }
      return makeFailure(message);
    } finally {
      call.aborted = true;
      for (const deferred of call.activeDeferreds) {
        deferred.dispose();
      }
      call.activeDeferreds.clear();
      safeDisposeHandle(outerPromiseHandle);
      if (entry) {
        if (entry.activeCall === call) {
          entry.activeCall = null;
        }
        entry.lastUsedAt = Date.now();
        if (shouldDestroySession) {
          this.disposeSession(sessionId);
        } else {
          // Probe VM health after errors only? Avoid overhead; OOM/throws already flagged above.
          safeDisposeHandle(entry.currentToolsHandle);
          entry.currentToolsHandle = undefined;
        }
      }
    }
  }
}
