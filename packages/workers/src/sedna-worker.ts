import fs from "node:fs";
import path from "node:path";
import type { ThinkingLevel } from "@mariozechner/pi-agent-core";
import type { Api, Model } from "@mariozechner/pi-ai";
import {
  AuthStorage,
  createAgentSession,
  ModelRegistry,
  SessionManager,
  type ToolDefinition,
} from "@mariozechner/pi-coding-agent";
import {
  type ProgressKind,
  type TelemetrySummary,
  type WorkerArtifact,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerMessage,
  type WorkerTaskSpec,
} from "@pa/protocol";
import {
  type ApprovalPolicyConfig,
  requestApprovalIfNeeded,
  type WorkerContext,
  type WorkerRunner,
} from "@pa/supervisor";
import { DEFAULT_GOOGLE_HELIUM_MODEL_ID, registerGoogleGeminiModels } from "./google-models.js";
import { createAskRouterTool, sliceTailLines } from "./pi-worker.js";
import { subscribeSessionProgress } from "./progress.js";
import { createSednaTools } from "./sedna-pi-extension.js";
import { type SednaHandoffPayload, SednaRunner, type SednaRunResult } from "./sedna-runner.js";
import { createSessionTelemetryCollector } from "./telemetry.js";

const MAX_RUN_SUMMARY_LINES = 100;
const MAX_SCREENSHOT_ARTIFACTS = 4;
const SCREENSHOT_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const TEXT_IMAGE_PATH_RE = /(?:^|[\s"'`(=:,[])(\/[^\s"'`<>|(){}[\]]+\.(?:png|jpe?g|webp))/gi;
const MAX_IMAGE_SCAN_DEPTH = 6;
const MAX_IMAGE_SCAN_NODES = 200;

function isExistingLocalImageFile(candidate: string): string | undefined {
  const trimmed = candidate.trim();
  if (!trimmed || /^[a-z]+:\/\//i.test(trimmed) || !path.isAbsolute(trimmed)) {
    return undefined;
  }
  if (!SCREENSHOT_EXT_RE.test(trimmed)) {
    return undefined;
  }
  const resolved = path.resolve(trimmed);
  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return resolved;
    }
  } catch {
    // Ignore unreadable candidate paths.
  }
  return undefined;
}

function collectSednaScreenshotArtifacts(sources: {
  artifacts?: WorkerArtifact[];
  structuredValues?: unknown[];
  texts?: string[];
}): WorkerArtifact[] {
  const screenshots: WorkerArtifact[] = [];
  const seen = new Set<string>();

  const addCandidate = (rawPath: string, description?: string): void => {
    if (screenshots.length >= MAX_SCREENSHOT_ARTIFACTS) return;
    const resolved = isExistingLocalImageFile(rawPath);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    screenshots.push({
      kind: "screenshot",
      location: resolved,
      description: description?.trim() || `Screenshot: ${path.basename(resolved)}`,
    });
  };

  for (const artifact of sources.artifacts ?? []) {
    if (screenshots.length >= MAX_SCREENSHOT_ARTIFACTS) break;
    if (artifact.kind === "screenshot" || SCREENSHOT_EXT_RE.test(artifact.location)) {
      addCandidate(artifact.location, artifact.description);
    }
  }

  let visitedNodes = 0;
  const visitedObjects = new WeakSet<object>();
  const scanValue = (value: unknown, depth: number): void => {
    if (
      screenshots.length >= MAX_SCREENSHOT_ARTIFACTS ||
      depth > MAX_IMAGE_SCAN_DEPTH ||
      visitedNodes >= MAX_IMAGE_SCAN_NODES ||
      value === null ||
      value === undefined
    ) {
      return;
    }
    visitedNodes += 1;
    if (typeof value === "string") {
      addCandidate(value);
      if (screenshots.length < MAX_SCREENSHOT_ARTIFACTS) {
        TEXT_IMAGE_PATH_RE.lastIndex = 0;
        let match = TEXT_IMAGE_PATH_RE.exec(value);
        while (match && screenshots.length < MAX_SCREENSHOT_ARTIFACTS) {
          if (match[1]) addCandidate(match[1]);
          match = TEXT_IMAGE_PATH_RE.exec(value);
        }
      }
      return;
    }
    if (typeof value !== "object") return;
    if (visitedObjects.has(value)) return;
    visitedObjects.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        scanValue(item, depth + 1);
        if (screenshots.length >= MAX_SCREENSHOT_ARTIFACTS) break;
      }
      return;
    }
    for (const entry of Object.values(value)) {
      scanValue(entry, depth + 1);
      if (screenshots.length >= MAX_SCREENSHOT_ARTIFACTS) break;
    }
  };

  for (const value of sources.structuredValues ?? []) {
    scanValue(value, 0);
    if (screenshots.length >= MAX_SCREENSHOT_ARTIFACTS) break;
  }

  for (const text of sources.texts ?? []) {
    if (screenshots.length >= MAX_SCREENSHOT_ARTIFACTS) break;
    if (!text) continue;
    TEXT_IMAGE_PATH_RE.lastIndex = 0;
    let match = TEXT_IMAGE_PATH_RE.exec(text);
    while (match && screenshots.length < MAX_SCREENSHOT_ARTIFACTS) {
      if (match[1]) addCandidate(match[1]);
      match = TEXT_IMAGE_PATH_RE.exec(text);
    }
  }

  return screenshots;
}

export type SednaSteeringHandler = (
  msg: WorkerMessage,
) => Promise<boolean | undefined> | Promise<void> | boolean | undefined;

export interface SednaAgentRunInput {
  taskId: string;
  sessionId: string;
  goal: string;
  instructions: string;
  skillGuide: string;
  tools: ToolDefinition[];
  signal?: AbortSignal;
  onSteeringSubscribe?: (handler: SednaSteeringHandler) => (() => void) | undefined;
  onProgress?: (kind: ProgressKind, text: string) => void;
}

export interface SednaAgentRunOutput {
  ok: boolean;
  summary: string;
  evidence: string;
  spaceId?: string;
  artifacts?: WorkerArtifact[];
  telemetry?: TelemetrySummary;
}

export type SednaAgentRunner = (input: SednaAgentRunInput) => Promise<SednaAgentRunOutput>;

export interface SednaWorkerOptions {
  runner?: SednaRunner;
  agentRunner?: SednaAgentRunner;
  approvalConfig?: ApprovalPolicyConfig;
  scriptBuilder?: (spec: WorkerTaskSpec) => string;
  verifyScriptBuilder?: (
    spec: WorkerTaskSpec,
    resumePayload: unknown,
    handOff: SednaHandoffPayload,
  ) => string;
}

export function loadSednaSkillGuide(cwd: string = process.cwd()): string {
  const candidates = [
    path.resolve(cwd, "skills/sedna-browser/SKILL.md"),
    path.resolve(import.meta.dirname, "../../../skills/sedna-browser/SKILL.md"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, "utf8");
    }
  }
  return [
    "# Sedna Browser Skill",
    "Use sedna_run with sessionId to drive orbit.open / p.snapshot / p.read / p.click / p.fill.",
    "Always call orbit.release() when temporary tabs are no longer needed.",
    "On login/2FA/CAPTCHA/payment, call await orbit.handOff(reason).",
  ].join("\n");
}

export function looksLikeRawJsScript(instructions: string): boolean {
  const trimmed = instructions.trim();
  if (!trimmed) return false;
  return (
    /^\s*await\s+/.test(trimmed) ||
    /\borbit\./.test(trimmed) ||
    /\bawait\s+p\./.test(trimmed) ||
    /\b(const|let)\s+\w+\s*=/.test(trimmed) ||
    /\breturn\s+/.test(trimmed) ||
    /\(\s*(?:async\s*)?\(\s*\)\s*=>/.test(trimmed)
  );
}

export const SEDNA_DEEPSEEK_V41_FLASH_MODEL = {
  id: "deepseek-flash",
  name: "DeepSeek V4.1 Flash",
  api: "openai-completions" as const,
  baseUrl: "https://api.deepseek.com",
  reasoning: true,
  thinkingLevelMap: {
    minimal: null,
    low: null,
    medium: null,
    high: "high",
    xhigh: "max",
  } as const,
  input: ["text", "image"] as ("text" | "image")[],
  cost: {
    input: 0.15,
    output: 0.6,
    cacheRead: 0.003,
    cacheWrite: 0,
  },
  contextWindow: 1_000_000,
  maxTokens: 384_000,
  compat: {
    requiresReasoningContentOnAssistantMessages: true,
    thinkingFormat: "deepseek" as const,
  },
};

export function registerSednaDeepSeekModels(modelRegistry: ModelRegistry): void {
  modelRegistry.registerProvider("deepseek", {
    baseUrl: "https://api.deepseek.com",
    apiKey: "DEEPSEEK_API_KEY",
    api: "openai-completions",
    models: [
      SEDNA_DEEPSEEK_V41_FLASH_MODEL,
      {
        id: "deepseek-v4-flash",
        name: "DeepSeek V4 Flash",
        api: "openai-completions",
        baseUrl: "https://api.deepseek.com",
        reasoning: true,
        thinkingLevelMap: SEDNA_DEEPSEEK_V41_FLASH_MODEL.thinkingLevelMap,
        input: ["text"],
        cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        compat: SEDNA_DEEPSEEK_V41_FLASH_MODEL.compat,
      },
      {
        id: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        api: "openai-completions",
        baseUrl: "https://api.deepseek.com",
        reasoning: true,
        thinkingLevelMap: SEDNA_DEEPSEEK_V41_FLASH_MODEL.thinkingLevelMap,
        input: ["text"],
        cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        compat: SEDNA_DEEPSEEK_V41_FLASH_MODEL.compat,
      },
    ],
  });
}

const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export function resolveSednaAgentModelConfig(
  modelRegistry: ModelRegistry,
  env: Record<string, string | undefined> = process.env,
): { model?: Model<Api>; thinkingLevel: ThinkingLevel } {
  const provider =
    env.PA_PROVIDER?.trim() ||
    (env.GEMINI_API_KEY?.trim() ? "google" : env.DEEPSEEK_API_KEY?.trim() ? "deepseek" : undefined);
  const modelId =
    env.PA_MODEL?.trim() ||
    (provider === "google"
      ? DEFAULT_GOOGLE_HELIUM_MODEL_ID
      : provider === "deepseek"
        ? "deepseek-flash"
        : undefined);

  const rawThinking = env.PA_THINKING_LEVEL?.trim();
  const thinkingLevel: ThinkingLevel =
    rawThinking && VALID_THINKING_LEVELS.has(rawThinking) ? (rawThinking as ThinkingLevel) : "off";

  let model: Model<Api> | undefined;
  if (provider && modelId) {
    model = modelRegistry.find(provider, modelId);
  }
  if (!model && modelId) {
    model = modelRegistry.getAll().find((m) => m.id === modelId);
  }
  return { model, thinkingLevel };
}

function getAbortReasonMessage(signal: AbortSignal, fallback: string): string {
  if (signal.reason instanceof Error && signal.reason.message) {
    return signal.reason.message;
  }
  if (typeof signal.reason === "string" && signal.reason.length > 0) {
    return signal.reason;
  }
  return fallback;
}

export async function defaultSednaAgentRunner(
  input: SednaAgentRunInput,
): Promise<SednaAgentRunOutput> {
  if (input.signal?.aborted) {
    const msg = getAbortReasonMessage(input.signal, "Agentic Sedna task aborted");
    return {
      ok: false,
      summary: `Agentic Sedna task aborted: ${msg}`,
      evidence: msg,
    };
  }

  const authStorage = AuthStorage.create();
  const modelRegistry = ModelRegistry.create(authStorage);
  registerSednaDeepSeekModels(modelRegistry);
  registerGoogleGeminiModels(modelRegistry);
  const { model, thinkingLevel } = resolveSednaAgentModelConfig(modelRegistry);

  const startedAt = Date.now();
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    authStorage,
    modelRegistry,
    ...(model ? { model } : {}),
    thinkingLevel,
    noTools: "builtin",
    customTools: input.tools,
    sessionManager: SessionManager.inMemory(),
  });

  const telemetryCollector =
    typeof session.subscribe === "function" ? createSessionTelemetryCollector(session) : undefined;

  let disposed = false;
  let promptActive = false;
  const pendingFallbackPrompts: string[] = [];
  const sessionWithSteering = session as typeof session & {
    steer?: (text: string) => Promise<void>;
    followUp?: (text: string) => Promise<void>;
  };

  const progressSubscription = subscribeSessionProgress(session, {
    onProgress: input.onProgress,
  });

  let unsubscribeSteering: (() => void) | undefined;
  const cleanupSteering = (): void => {
    const unsub = unsubscribeSteering;
    unsubscribeSteering = undefined;
    unsub?.();
  };

  const forwardSteering = async (msg: WorkerMessage): Promise<boolean> => {
    if (disposed) return false;
    if (msg.mode === "steer") {
      if (typeof sessionWithSteering.steer === "function") {
        await sessionWithSteering.steer(msg.text);
        return true;
      }
      if (promptActive) {
        pendingFallbackPrompts.push(msg.text);
        return true;
      }
      await session.prompt(msg.text);
      return true;
    }
    if (msg.mode === "followup") {
      if (typeof sessionWithSteering.followUp === "function") {
        await sessionWithSteering.followUp(msg.text);
        return true;
      }
      if (promptActive) {
        pendingFallbackPrompts.push(msg.text);
        return true;
      }
      await session.prompt(msg.text);
      return true;
    }
    return false;
  };

  let abortListenerAttached = false;
  const onAbort = (): void => {
    disposed = true;
    cleanupSteering();
    const maybeAbort = (session as { abort?: () => Promise<void> | void }).abort;
    if (typeof maybeAbort === "function") {
      try {
        void Promise.resolve(maybeAbort.call(session)).catch(() => {});
      } catch {
        // Best-effort abort during cancellation.
      }
    }
  };

  try {
    if (input.signal?.aborted) {
      const msg = getAbortReasonMessage(input.signal, "Agentic Sedna task aborted");
      return {
        ok: false,
        summary: `Agentic Sedna task aborted: ${msg}`,
        evidence: msg,
        ...(telemetryCollector ? { telemetry: telemetryCollector.finish(startedAt) } : {}),
      };
    }
    if (input.signal) {
      input.signal.addEventListener("abort", onAbort, { once: true });
      abortListenerAttached = true;
    }

    promptActive = true;
    const maybeUnsubscribe = input.onSteeringSubscribe?.(forwardSteering);
    if (typeof maybeUnsubscribe === "function") {
      unsubscribeSteering = maybeUnsubscribe;
    }

    const prompt = [
      input.skillGuide,
      "",
      `You are the Sedna Browser Worker for session "${input.sessionId}".`,
      `Always pass sessionId="${input.sessionId}" when calling sedna_run.`,
      `Goal: ${input.goal}`,
      `Instructions: ${input.instructions}`,
      "When finished, summarize what you observed and verified.",
    ].join("\n");

    await session.prompt(prompt);
    while (pendingFallbackPrompts.length > 0 && !disposed) {
      if (input.signal?.aborted) {
        break;
      }
      const nextPrompt = pendingFallbackPrompts.shift();
      if (nextPrompt !== undefined) {
        await session.prompt(nextPrompt);
      }
    }
    promptActive = false;
    if (input.signal?.aborted) {
      const msg = getAbortReasonMessage(input.signal, "Agentic Sedna task aborted");
      return {
        ok: false,
        summary: `Agentic Sedna task aborted: ${msg}`,
        evidence: msg,
        ...(telemetryCollector ? { telemetry: telemetryCollector.finish(startedAt) } : {}),
      };
    }
    const text = session.getLastAssistantText() ?? "";
    return {
      ok: text.trim().length > 0,
      summary: text.slice(0, 240) || `Agentic Sedna task completed in ${input.sessionId}`,
      evidence: text || `Completed in session ${input.sessionId}`,
      ...(telemetryCollector ? { telemetry: telemetryCollector.finish(startedAt) } : {}),
    };
  } catch (err) {
    if (input.signal?.aborted) {
      const msg = getAbortReasonMessage(input.signal, "Agentic Sedna task aborted");
      return {
        ok: false,
        summary: `Agentic Sedna task aborted: ${msg}`,
        evidence: msg,
        ...(telemetryCollector ? { telemetry: telemetryCollector.finish(startedAt) } : {}),
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      summary: `Agentic Sedna task failed: ${msg}`,
      evidence: msg,
      ...(telemetryCollector ? { telemetry: telemetryCollector.finish(startedAt) } : {}),
    };
  } finally {
    promptActive = false;
    disposed = true;
    cleanupSteering();
    if (abortListenerAttached && input.signal) {
      input.signal.removeEventListener("abort", onAbort);
    }
    progressSubscription.dispose();
    telemetryCollector?.dispose();
    session.dispose();
  }
}

function defaultVerifyScript(): string {
  return [
    `(async () => {`,
    `  if (typeof orbit !== "undefined" && typeof orbit.waitForControl === "function") {`,
    `    await orbit.waitForControl({ timeoutMs: 30000 });`,
    `  }`,
    `  return { resumed: true, verified: true };`,
    `})()`,
  ].join("\n");
}

function summarizeRunResult(result: SednaRunResult): string {
  if (result.value !== undefined) {
    return typeof result.value === "string" ? result.value : JSON.stringify(result.value);
  }
  if (result.stdout.trim().length > 0) {
    return result.stdout.trim();
  }
  return result.stderr.trim() || `exitCode=${result.exitCode}`;
}

export class SednaWorker implements WorkerRunner {
  readonly workerKind = "sedna" as const;
  private readonly runner: SednaRunner;
  private readonly agentRunner?: SednaAgentRunner;
  private readonly approvalConfig?: ApprovalPolicyConfig;
  private readonly scriptBuilder?: (spec: WorkerTaskSpec) => string;
  private readonly verifyScriptBuilder?: (
    spec: WorkerTaskSpec,
    resumePayload: unknown,
    handOff: SednaHandoffPayload,
  ) => string;

  constructor(options: SednaWorkerOptions = {}) {
    this.runner = options.runner ?? new SednaRunner();
    this.agentRunner = options.agentRunner;
    this.approvalConfig = options.approvalConfig;
    this.scriptBuilder = options.scriptBuilder;
    this.verifyScriptBuilder = options.verifyScriptBuilder;
  }

  private buildScript(spec: WorkerTaskSpec): string {
    const fromMeta = spec.metadata?.sednaScript;
    if (typeof fromMeta === "string" && fromMeta.trim().length > 0) {
      return fromMeta;
    }
    if (this.scriptBuilder) {
      return this.scriptBuilder(spec);
    }
    return spec.instructions;
  }

  private buildVerifyScript(
    spec: WorkerTaskSpec,
    resumePayload: unknown,
    handOff: SednaHandoffPayload,
  ): string {
    const fromMeta = spec.metadata?.verifyScript;
    if (typeof fromMeta === "string" && fromMeta.trim().length > 0) {
      return fromMeta;
    }
    if (this.verifyScriptBuilder) {
      return this.verifyScriptBuilder(spec, resumePayload, handOff);
    }
    return defaultVerifyScript();
  }

  private shouldUseScriptMode(spec: WorkerTaskSpec): boolean {
    if (typeof spec.metadata?.sednaScript === "string" && spec.metadata.sednaScript.trim()) {
      return true;
    }
    if (spec.metadata?.mode === "script") return true;
    if (spec.metadata?.mode === "agentic") return false;
    if (this.scriptBuilder) return true;
    if (!this.agentRunner && looksLikeRawJsScript(spec.instructions)) {
      return true;
    }
    return false;
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt> {
    const sessionId = ctx.sednaSessionId ?? spec.sednaSessionId ?? `pa-${spec.taskId}`;
    const steeringNotes: Array<{ msg: WorkerMessage; entry: string }> = [];
    const runSummaries: string[] = [];
    let liveSteeringHandler: SednaSteeringHandler | undefined;
    const appendSummary = (line: string): void => {
      const cleaned = line.trim();
      if (!cleaned) return;
      runSummaries.push(cleaned);
      if (runSummaries.length > MAX_RUN_SUMMARY_LINES) {
        runSummaries.splice(0, runSummaries.length - MAX_RUN_SUMMARY_LINES);
      }
    };
    const drainSteeringNotes = (): string[] =>
      steeringNotes.splice(0, steeringNotes.length).map((n) => n.entry);
    const dispatchToLiveHandler = async (
      handler: SednaSteeringHandler,
      note: { msg: WorkerMessage; entry: string },
    ): Promise<void> => {
      try {
        const handled = await handler(note.msg);
        if (handled === false) {
          steeringNotes.push(note);
        }
      } catch {
        steeringNotes.push(note);
      }
    };

    ctx.onSteeringMessage((msg) => {
      const entry = `[${msg.mode}] ${msg.text}`;
      const note = { msg, entry };
      appendSummary(`steering ${entry}`);
      if (liveSteeringHandler) {
        return dispatchToLiveHandler(liveSteeringHandler, note);
      }
      steeringNotes.push(note);
    });
    ctx.registerInspector((tailLines) => sliceTailLines(runSummaries.join("\n"), tailLines));

    ctx.emitState("starting", `Initializing Sedna session ${sessionId}`);

    const approval = await requestApprovalIfNeeded(
      ctx,
      {
        kind: "browser",
        summary: spec.goal,
        detail: spec.instructions,
      },
      this.approvalConfig,
    );
    if (!approval.approved) {
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "sedna",
        status: "failed",
        summary: `Sedna task denied by approval policy: ${spec.goal}`,
        artifacts: [],
        verification: {
          passed: false,
          evidence: "Action denied by user approval policy",
        },
        fileTrails: [],
        nextActions: ["Re-dispatch with explicit user approval if intended."],
      });
    }

    if (!this.shouldUseScriptMode(spec)) {
      ctx.emitState("running", `Starting agentic Sedna browser loop in ${sessionId}`);
      const sednaTools = createSednaTools(this.runner, {
        defaultSessionId: sessionId,
        drainSteeringNotes,
        onRunSummary: appendSummary,
        onToolAction: (label) => ctx.emitProgress("tool", label),
        onHandOff: async (handOff) => {
          const spaceId = handOff.spaceId ?? spec.sednaSpace;
          ctx.emitBlock({
            blockKind: "sedna_handoff",
            reason: handOff.reason,
            ...(spaceId !== undefined ? { spaceId } : {}),
            ...(handOff.tabId !== undefined ? { tabId: handOff.tabId } : {}),
            resumeHint: handOff.resumeHint,
          });
          const resumePayload = await ctx.waitForResume();
          ctx.emitState("resumed", `Resumed Sedna session ${sessionId} after human handoff`);
          const pendingNotes = drainSteeringNotes();
          if (pendingNotes.length > 0) {
            appendSummary(`resume steering notes: ${pendingNotes.join(" | ")}`);
          }
          const verifyScript = this.buildVerifyScript(spec, resumePayload, handOff);
          const verifyRes = await this.runner.run(sessionId, verifyScript, {
            timeoutMs: spec.timeoutMs,
            signal: ctx.signal,
          });
          appendSummary(
            `verify(${sessionId}): ok=${verifyRes.ok} ${summarizeRunResult(verifyRes).slice(0, 160)}`,
          );
          if (pendingNotes.length > 0) {
            return { ...verifyRes, steeringNotes: pendingNotes };
          }
          return verifyRes;
        },
      });
      const tools: ToolDefinition[] = [...sednaTools, createAskRouterTool(ctx)];

      const runAgent = this.agentRunner ?? defaultSednaAgentRunner;
      let agentOut: SednaAgentRunOutput;
      try {
        agentOut = await runAgent({
          taskId: spec.taskId,
          sessionId,
          goal: spec.goal,
          instructions: spec.instructions,
          skillGuide: loadSednaSkillGuide(spec.cwd),
          tools,
          signal: ctx.signal,
          onProgress: (kind, text) => ctx.emitProgress(kind, text),
          onSteeringSubscribe: (handler) => {
            liveSteeringHandler = handler;
            if (steeringNotes.length > 0) {
              const pending = steeringNotes.splice(0, steeringNotes.length);
              void (async () => {
                for (const note of pending) {
                  if (liveSteeringHandler !== handler) {
                    steeringNotes.push(note);
                    continue;
                  }
                  await dispatchToLiveHandler(handler, note);
                }
              })();
            }
            return () => {
              if (liveSteeringHandler === handler) {
                liveSteeringHandler = undefined;
              }
            };
          },
        });
      } finally {
        liveSteeringHandler = undefined;
      }
      appendSummary(`agent(${sessionId}): ok=${agentOut.ok} ${agentOut.summary}`);
      const screenshotArtifacts = collectSednaScreenshotArtifacts({
        artifacts: agentOut.artifacts,
        texts: [agentOut.summary, agentOut.evidence, ...runSummaries],
      });

      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "sedna",
        status: agentOut.ok ? "completed" : "failed",
        summary: agentOut.summary,
        artifacts: [
          {
            kind: "sedna_space",
            location: agentOut.spaceId ?? spec.sednaSpace ?? sessionId,
            description: `Sedna isolated session ${sessionId}`,
          },
          ...screenshotArtifacts,
        ],
        verification: {
          passed: agentOut.ok,
          evidence: agentOut.evidence,
        },
        fileTrails: [],
        ...(agentOut.telemetry ? { telemetry: agentOut.telemetry } : {}),
        nextActions: agentOut.ok ? [] : ["Check Sedna status and retry"],
      });
    }

    const script = this.buildScript(spec);
    ctx.emitState("running", `Executing Sedna workflow in session ${sessionId}`);
    ctx.emitProgress("tool", `调用工具: sedna_run (${sessionId})`);

    const initial = await this.runner.run(sessionId, script, {
      timeoutMs: spec.timeoutMs,
      signal: ctx.signal,
    });
    appendSummary(
      `run(${sessionId}): ok=${initial.ok} ${summarizeRunResult(initial).slice(0, 160)}`,
    );

    if (initial.handOff) {
      const spaceId = initial.handOff.spaceId ?? spec.sednaSpace;
      ctx.emitBlock({
        blockKind: "sedna_handoff",
        reason: initial.handOff.reason,
        ...(spaceId !== undefined ? { spaceId } : {}),
        ...(initial.handOff.tabId !== undefined ? { tabId: initial.handOff.tabId } : {}),
        resumeHint: initial.handOff.resumeHint,
      });

      const resumePayload = await ctx.waitForResume();
      ctx.emitState("resumed", `Resumed Sedna session ${sessionId} after human handoff`);
      ctx.emitState("verifying", `Running orbit.waitForControl verification in ${sessionId}`);

      const pendingNotes = drainSteeringNotes();
      if (pendingNotes.length > 0) {
        appendSummary(`resume steering notes: ${pendingNotes.join(" | ")}`);
      }
      const verifyScript = this.buildVerifyScript(spec, resumePayload, initial.handOff);
      ctx.emitProgress("tool", `调用工具: sedna_run (${sessionId})`);
      const followUp = await this.runner.run(sessionId, verifyScript, {
        timeoutMs: spec.timeoutMs,
        signal: ctx.signal,
      });

      const baseEvidence = summarizeRunResult(followUp);
      appendSummary(`verify(${sessionId}): ok=${followUp.ok} ${baseEvidence.slice(0, 160)}`);
      const evidence =
        pendingNotes.length > 0
          ? `${baseEvidence}\nSteering notes:\n${pendingNotes.join("\n")}`
          : baseEvidence;
      const screenshotArtifacts = collectSednaScreenshotArtifacts({
        structuredValues: [initial.value, followUp.value],
        texts: [baseEvidence, ...runSummaries],
      });
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: "sedna",
        status: followUp.ok ? "completed" : "failed",
        summary: followUp.ok
          ? `Sedna task completed after handoff in session ${sessionId}`
          : `Sedna follow-up verification failed in session ${sessionId}: ${evidence}`,
        artifacts: [
          {
            kind: "sedna_space",
            location: spaceId ?? sessionId,
            description: `Sedna isolated session ${sessionId}`,
          },
          ...screenshotArtifacts,
        ],
        verification: {
          passed: followUp.ok,
          evidence,
        },
        fileTrails: [],
        nextActions: followUp.ok ? [] : ["Inspect Sedna session logs and retry verification"],
      });
    }

    const pendingNotes = drainSteeringNotes();
    const baseEvidence = summarizeRunResult(initial);
    const evidence =
      pendingNotes.length > 0
        ? `${baseEvidence}\nSteering notes:\n${pendingNotes.join("\n")}`
        : baseEvidence;
    const screenshotArtifacts = collectSednaScreenshotArtifacts({
      structuredValues: [initial.value],
      texts: [baseEvidence, ...runSummaries],
    });
    return WorkerDoneReceiptSchema.parse({
      taskId: spec.taskId,
      workerKind: "sedna",
      status: initial.ok ? "completed" : "failed",
      summary: initial.ok
        ? `Sedna task completed in session ${sessionId}`
        : `Sedna task failed in session ${sessionId}: ${evidence}`,
      artifacts: [
        {
          kind: "sedna_space",
          location: spec.sednaSpace ?? sessionId,
          description: `Sedna isolated session ${sessionId}`,
        },
        ...screenshotArtifacts,
      ],
      verification: {
        passed: initial.ok,
        evidence,
      },
      fileTrails: [],
      nextActions: initial.ok ? [] : ["Check Sedna status and stderr"],
    });
  }
}
