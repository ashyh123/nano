import fs from "node:fs";
import path from "node:path";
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
import {
  type EgoBrowserHandoffPayload,
  EgoBrowserRunner,
  type EgoBrowserRunResult,
} from "./ego-browser-runner.js";
import { createEgoBrowserTools } from "./ego-pi-extension.js";
import { registerGoogleGeminiModels } from "./google-models.js";
import { createAskRouterTool, sliceTailLines } from "./pi-worker.js";
import { subscribeSessionProgress } from "./progress.js";
import { registerSednaDeepSeekModels, resolveSednaAgentModelConfig } from "./sedna-worker.js";
import { createSessionTelemetryCollector } from "./telemetry.js";

const MAX_RUN_SUMMARY_LINES = 100;
const MAX_SCREENSHOT_ARTIFACTS = 4;
const SCREENSHOT_EXT_RE = /\.(?:png|jpe?g|webp)$/i;
const TEXT_IMAGE_PATH_RE = /(?:^|[\s"'`(=:,[])(\/[^\s"'`<>|(){}[\]]+\.(?:png|jpe?g|webp))/gi;

function isExistingLocalImageFile(candidate: string): string | undefined {
  const trimmed = candidate.trim();
  if (!trimmed || /^[a-z]+:\/\//i.test(trimmed) || !path.isAbsolute(trimmed)) {
    return undefined;
  }
  if (!SCREENSHOT_EXT_RE.test(trimmed)) return undefined;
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

function collectEgoScreenshotArtifacts(sources: {
  artifacts?: WorkerArtifact[];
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
    if (artifact.kind === "screenshot" || SCREENSHOT_EXT_RE.test(artifact.location)) {
      addCandidate(artifact.location, artifact.description);
    }
  }
  for (const text of sources.texts ?? []) {
    if (screenshots.length >= MAX_SCREENSHOT_ARTIFACTS || !text) continue;
    TEXT_IMAGE_PATH_RE.lastIndex = 0;
    let match = TEXT_IMAGE_PATH_RE.exec(text);
    while (match && screenshots.length < MAX_SCREENSHOT_ARTIFACTS) {
      if (match[1]) addCandidate(match[1]);
      match = TEXT_IMAGE_PATH_RE.exec(text);
    }
  }
  return screenshots;
}

export type EgoSteeringHandler = (
  msg: WorkerMessage,
) => Promise<boolean | undefined> | Promise<void> | boolean | undefined;

export interface EgoBrowserAgentRunInput {
  taskId: string;
  spaceName: string;
  goal: string;
  instructions: string;
  skillGuide: string;
  tools: ToolDefinition[];
  signal?: AbortSignal;
  onSteeringSubscribe?: (handler: EgoSteeringHandler) => (() => void) | undefined;
  onProgress?: (kind: ProgressKind, text: string) => void;
}

export interface EgoBrowserAgentRunOutput {
  ok: boolean;
  summary: string;
  evidence: string;
  spaceId?: string;
  artifacts?: WorkerArtifact[];
  telemetry?: TelemetrySummary;
}

export type EgoBrowserAgentRunner = (
  input: EgoBrowserAgentRunInput,
) => Promise<EgoBrowserAgentRunOutput>;

export interface EgoBrowserWorkerOptions {
  runner?: EgoBrowserRunner;
  agentRunner?: EgoBrowserAgentRunner;
  approvalConfig?: ApprovalPolicyConfig;
  workerKind?: "ego" | "sedna";
  scriptBuilder?: (spec: WorkerTaskSpec) => string;
  verifyScriptBuilder?: (
    spec: WorkerTaskSpec,
    resumePayload: unknown,
    handOff: EgoBrowserHandoffPayload,
  ) => string;
}

export function loadEgoBrowserSkillGuide(cwd: string = process.cwd()): string {
  const candidates = [
    path.resolve(cwd, "skills/ego-browser/SKILL.md"),
    path.resolve(import.meta.dirname, "../../../skills/ego-browser/SKILL.md"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, "utf8");
    }
  }
  return [
    "# EgoLite Browser Skill",
    "Use `ego_browser_run` with JavaScript executed via `ego-browser nodejs`.",
    "Use `createTaskSpace(name)` / `useTaskSpace(name)` and `task.page('p1')`.",
    "Call `await task.handOff()` on login, 2FA, CAPTCHA, or payment blocks.",
    "Call `await task.finish({ keep: [] })` when the goal is complete.",
  ].join("\n");
}

function looksLikeRawEgoScript(instructions: string): boolean {
  const trimmed = instructions.trim();
  if (!trimmed) return false;
  return (
    /\bcreateTaskSpace\s*\(/.test(trimmed) ||
    /\buseTaskSpace\s*\(/.test(trimmed) ||
    /\blistTaskSpaces\s*\(/.test(trimmed) ||
    /\bclaimTaskSpace\s*\(/.test(trimmed) ||
    /\btakeOverTaskSpace\s*\(/.test(trimmed)
  );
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

export async function defaultEgoBrowserAgentRunner(
  input: EgoBrowserAgentRunInput,
): Promise<EgoBrowserAgentRunOutput> {
  if (input.signal?.aborted) {
    const msg = getAbortReasonMessage(input.signal, "Agentic EgoLite task aborted");
    return { ok: false, summary: `Agentic EgoLite task aborted: ${msg}`, evidence: msg };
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
      const msg = getAbortReasonMessage(input.signal, "Agentic EgoLite task aborted");
      return {
        ok: false,
        summary: `Agentic EgoLite task aborted: ${msg}`,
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
      `You are the EgoLite Browser Worker for task space "${input.spaceName}".`,
      `Use createTaskSpace("${input.spaceName}") on the first round, then useTaskSpace("${input.spaceName}") on subsequent rounds.`,
      "Call `await task.handOff()` if login, 2FA, CAPTCHA, or payment blocks progress.",
      "Call `await task.finish({ keep: [] })` in a final round when the goal is complete.",
      `Goal: ${input.goal}`,
      `Instructions: ${input.instructions}`,
      "When finished, summarize what you observed and verified.",
    ].join("\n");

    await session.prompt(prompt);
    while (pendingFallbackPrompts.length > 0 && !disposed) {
      if (input.signal?.aborted) break;
      const nextPrompt = pendingFallbackPrompts.shift();
      if (nextPrompt !== undefined) {
        await session.prompt(nextPrompt);
      }
    }
    promptActive = false;
    if (input.signal?.aborted) {
      const msg = getAbortReasonMessage(input.signal, "Agentic EgoLite task aborted");
      return {
        ok: false,
        summary: `Agentic EgoLite task aborted: ${msg}`,
        evidence: msg,
        ...(telemetryCollector ? { telemetry: telemetryCollector.finish(startedAt) } : {}),
      };
    }
    const text = session.getLastAssistantText() ?? "";
    return {
      ok: text.trim().length > 0,
      summary: text.slice(0, 240) || `Agentic EgoLite task completed in ${input.spaceName}`,
      evidence: text || `Completed in task space ${input.spaceName}`,
      ...(telemetryCollector ? { telemetry: telemetryCollector.finish(startedAt) } : {}),
    };
  } catch (err) {
    if (input.signal?.aborted) {
      const msg = getAbortReasonMessage(input.signal, "Agentic EgoLite task aborted");
      return {
        ok: false,
        summary: `Agentic EgoLite task aborted: ${msg}`,
        evidence: msg,
        ...(telemetryCollector ? { telemetry: telemetryCollector.finish(startedAt) } : {}),
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      summary: `Agentic EgoLite task failed: ${msg}`,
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

function defaultEgoVerifyScript(spaceName: string): string {
  const escaped = JSON.stringify(spaceName);
  return [
    `const task = await takeOverTaskSpace(${escaped});`,
    `const page = task.userPage();`,
    `console.log(JSON.stringify({ resumed: true, verified: true, url: await page.url() }));`,
  ].join("\n");
}

function summarizeEgoResult(result: EgoBrowserRunResult): string {
  if (result.value !== undefined) {
    return typeof result.value === "string" ? result.value : JSON.stringify(result.value);
  }
  if (result.stdout.trim().length > 0) {
    return result.stdout.trim();
  }
  return result.stderr.trim() || `exitCode=${result.exitCode}`;
}

export class EgoBrowserWorker implements WorkerRunner {
  readonly workerKind: "ego" | "sedna";
  private readonly runner: EgoBrowserRunner;
  private readonly agentRunner?: EgoBrowserAgentRunner;
  private readonly approvalConfig?: ApprovalPolicyConfig;
  private readonly scriptBuilder?: (spec: WorkerTaskSpec) => string;
  private readonly verifyScriptBuilder?: (
    spec: WorkerTaskSpec,
    resumePayload: unknown,
    handOff: EgoBrowserHandoffPayload,
  ) => string;

  constructor(options: EgoBrowserWorkerOptions = {}) {
    this.workerKind = options.workerKind ?? "ego";
    this.runner = options.runner ?? new EgoBrowserRunner();
    this.agentRunner = options.agentRunner;
    this.approvalConfig = options.approvalConfig;
    this.scriptBuilder = options.scriptBuilder;
    this.verifyScriptBuilder = options.verifyScriptBuilder;
  }

  private resolveSpaceName(spec: WorkerTaskSpec, ctx: WorkerContext): string {
    return ctx.sednaSessionId ?? spec.sednaSessionId ?? spec.sednaSpace ?? `pa-${spec.taskId}`;
  }

  private buildScript(spec: WorkerTaskSpec): string {
    const fromMeta = spec.metadata?.egoScript ?? spec.metadata?.sednaScript;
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
    spaceName: string,
    resumePayload: unknown,
    handOff: EgoBrowserHandoffPayload,
  ): string {
    const fromMeta = spec.metadata?.verifyScript;
    if (typeof fromMeta === "string" && fromMeta.trim().length > 0) {
      return fromMeta;
    }
    if (this.verifyScriptBuilder) {
      return this.verifyScriptBuilder(spec, resumePayload, handOff);
    }
    return defaultEgoVerifyScript(handOff.spaceName ?? spaceName);
  }

  private shouldUseScriptMode(spec: WorkerTaskSpec): boolean {
    if (
      (typeof spec.metadata?.egoScript === "string" && spec.metadata.egoScript.trim()) ||
      (typeof spec.metadata?.sednaScript === "string" && spec.metadata.sednaScript.trim())
    ) {
      return true;
    }
    if (spec.metadata?.mode === "script") return true;
    if (spec.metadata?.mode === "agentic") return false;
    if (this.scriptBuilder) return true;
    if (!this.agentRunner && looksLikeRawEgoScript(spec.instructions)) {
      return true;
    }
    return false;
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerContext): Promise<WorkerDoneReceipt> {
    const spaceName = this.resolveSpaceName(spec, ctx);
    const steeringNotes: Array<{ msg: WorkerMessage; entry: string }> = [];
    const runSummaries: string[] = [];
    let liveSteeringHandler: EgoSteeringHandler | undefined;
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
      handler: EgoSteeringHandler,
      note: { msg: WorkerMessage; entry: string },
    ): Promise<void> => {
      try {
        const handled = await handler(note.msg);
        if (handled === false) steeringNotes.push(note);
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

    ctx.emitState("starting", `Initializing EgoLite task space ${spaceName}`);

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
        workerKind: this.workerKind,
        status: "failed",
        summary: `EgoLite task denied by approval policy: ${spec.goal}`,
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
      ctx.emitState("running", `Starting agentic EgoLite browser loop in ${spaceName}`);
      const egoTools = createEgoBrowserTools(this.runner, {
        defaultSpaceName: spaceName,
        drainSteeringNotes,
        onRunSummary: appendSummary,
        onToolAction: (label) => ctx.emitProgress("tool", label),
        onHandOff: async (handOff) => {
          const spaceId = handOff.spaceId ?? handOff.spaceName ?? spaceName;
          ctx.emitBlock({
            blockKind: "ego_handoff",
            reason: handOff.reason,
            spaceId,
            ...(handOff.tabId !== undefined ? { tabId: handOff.tabId } : {}),
            resumeHint: handOff.resumeHint,
          });
          const resumePayload = await ctx.waitForResume();
          ctx.emitState("resumed", `Resumed EgoLite task space ${spaceName} after human handoff`);
          const pendingNotes = drainSteeringNotes();
          if (pendingNotes.length > 0) {
            appendSummary(`resume steering notes: ${pendingNotes.join(" | ")}`);
          }
          const verifyScript = this.buildVerifyScript(spec, spaceName, resumePayload, handOff);
          const verifyRes = await this.runner.run(verifyScript, {
            timeoutMs: spec.timeoutMs,
            signal: ctx.signal,
          });
          appendSummary(
            `verify(${spaceName}): ok=${verifyRes.ok} ${summarizeEgoResult(verifyRes).slice(0, 160)}`,
          );
          if (pendingNotes.length > 0) {
            return { ...verifyRes, steeringNotes: pendingNotes };
          }
          return verifyRes;
        },
      });
      const tools: ToolDefinition[] = [...egoTools, createAskRouterTool(ctx)];

      const runAgent = this.agentRunner ?? defaultEgoBrowserAgentRunner;
      let agentOut: EgoBrowserAgentRunOutput;
      try {
        agentOut = await runAgent({
          taskId: spec.taskId,
          spaceName,
          goal: spec.goal,
          instructions: spec.instructions,
          skillGuide: loadEgoBrowserSkillGuide(spec.cwd),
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
      appendSummary(`agent(${spaceName}): ok=${agentOut.ok} ${agentOut.summary}`);
      const screenshotArtifacts = collectEgoScreenshotArtifacts({
        artifacts: agentOut.artifacts,
        texts: [agentOut.summary, agentOut.evidence, ...runSummaries],
      });

      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: this.workerKind,
        status: agentOut.ok ? "completed" : "failed",
        summary: agentOut.summary,
        artifacts: [
          {
            kind: "ego_space",
            location: agentOut.spaceId ?? spaceName,
            description: `EgoLite task space ${spaceName}`,
          },
          ...screenshotArtifacts,
        ],
        verification: {
          passed: agentOut.ok,
          evidence: agentOut.evidence,
        },
        fileTrails: [],
        ...(agentOut.telemetry ? { telemetry: agentOut.telemetry } : {}),
        nextActions: agentOut.ok ? [] : ["Check EgoLite status and retry"],
      });
    }

    const script = this.buildScript(spec);
    ctx.emitState("running", `Executing EgoLite workflow in space ${spaceName}`);
    ctx.emitProgress("tool", `调用工具: ego_browser_run (${spaceName})`);

    const initial = await this.runner.run(script, {
      timeoutMs: spec.timeoutMs,
      signal: ctx.signal,
    });
    appendSummary(
      `run(${spaceName}): ok=${initial.ok} ${summarizeEgoResult(initial).slice(0, 160)}`,
    );

    if (initial.handOff) {
      const spaceId = initial.handOff.spaceId ?? initial.handOff.spaceName ?? spaceName;
      ctx.emitBlock({
        blockKind: "ego_handoff",
        reason: initial.handOff.reason,
        spaceId,
        ...(initial.handOff.tabId !== undefined ? { tabId: initial.handOff.tabId } : {}),
        resumeHint: initial.handOff.resumeHint,
      });

      const resumePayload = await ctx.waitForResume();
      ctx.emitState("resumed", `Resumed EgoLite task space ${spaceName} after human handoff`);
      ctx.emitState("verifying", `Running takeOverTaskSpace verification in ${spaceName}`);

      const pendingNotes = drainSteeringNotes();
      if (pendingNotes.length > 0) {
        appendSummary(`resume steering notes: ${pendingNotes.join(" | ")}`);
      }
      const verifyScript = this.buildVerifyScript(spec, spaceName, resumePayload, initial.handOff);
      ctx.emitProgress("tool", `调用工具: ego_browser_run (${spaceName})`);
      const followUp = await this.runner.run(verifyScript, {
        timeoutMs: spec.timeoutMs,
        signal: ctx.signal,
      });

      const baseEvidence = summarizeEgoResult(followUp);
      appendSummary(`verify(${spaceName}): ok=${followUp.ok} ${baseEvidence.slice(0, 160)}`);
      const evidence =
        pendingNotes.length > 0
          ? `${baseEvidence}\nSteering notes:\n${pendingNotes.join("\n")}`
          : baseEvidence;
      const screenshotArtifacts = collectEgoScreenshotArtifacts({
        texts: [baseEvidence, ...runSummaries],
      });
      return WorkerDoneReceiptSchema.parse({
        taskId: spec.taskId,
        workerKind: this.workerKind,
        status: followUp.ok ? "completed" : "failed",
        summary: followUp.ok
          ? `EgoLite task completed after handoff in space ${spaceName}`
          : `EgoLite follow-up verification failed in space ${spaceName}: ${evidence}`,
        artifacts: [
          {
            kind: "ego_space",
            location: spaceId,
            description: `EgoLite task space ${spaceName}`,
          },
          ...screenshotArtifacts,
        ],
        verification: {
          passed: followUp.ok,
          evidence,
        },
        fileTrails: [],
        nextActions: followUp.ok ? [] : ["Inspect EgoLite space state and retry verification"],
      });
    }

    const pendingNotes = drainSteeringNotes();
    const baseEvidence = summarizeEgoResult(initial);
    const evidence =
      pendingNotes.length > 0
        ? `${baseEvidence}\nSteering notes:\n${pendingNotes.join("\n")}`
        : baseEvidence;
    const screenshotArtifacts = collectEgoScreenshotArtifacts({
      texts: [baseEvidence, ...runSummaries],
    });
    return WorkerDoneReceiptSchema.parse({
      taskId: spec.taskId,
      workerKind: this.workerKind,
      status: initial.ok ? "completed" : "failed",
      summary: initial.ok
        ? `EgoLite task completed in space ${spaceName}`
        : `EgoLite task failed in space ${spaceName}: ${evidence}`,
      artifacts: [
        {
          kind: "ego_space",
          location: spaceName,
          description: `EgoLite task space ${spaceName}`,
        },
        ...screenshotArtifacts,
      ],
      verification: {
        passed: initial.ok,
        evidence,
      },
      fileTrails: [],
      nextActions: initial.ok ? [] : ["Check EgoLite status and stderr"],
    });
  }
}
