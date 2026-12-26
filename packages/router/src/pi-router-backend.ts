import { randomUUID } from "node:crypto";
import type { Api, ImageContent, Model } from "@mariozechner/pi-ai";
import {
  type AgentSession,
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  getAgentDir,
  ModelRegistry,
  type SessionEntry,
  SessionManager,
} from "@mariozechner/pi-coding-agent";
import {
  assembleSystemPrompt,
  type AssembleSystemPromptResult,
  type CompactionRecapInput,
  type L0CoreResult,
  type MemoryStore,
  type RecordCompactionResult,
  type RenderDreamedZoneBResult,
} from "@pa/memory";
import { createSessionTelemetryCollector, registerGoogleGeminiModels } from "@pa/workers";
import { extractCompletionReportFromText } from "./completion-report.js";
import {
  formatSafeErrorReason,
  isRetryableUpstreamError,
  registerDeepSeekV41Flash,
  resolveRouterFallbackModels,
  resolveRouterModelConfig,
} from "./router-models.js";
import { composeBoundedRuntimeSkeleton } from "./router-prompt.js";
import type {
  RouterImageAttachment,
  RouterModelBackend,
  RouterModelResponse,
  RouterTurnContext,
} from "./router-types.js";

export function serializeSessionEntries(entries: readonly SessionEntry[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n");
}

function extractEntryText(entry: SessionEntry): string {
  if (entry.type === "message" && "content" in entry.message) {
    const content = entry.message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join(" ");
    }
  }
  return "";
}

export function buildAutoCompactionRecap(
  branchEntries: readonly SessionEntry[],
  summaryText?: string,
  _ledgerSessionId?: string,
): CompactionRecapInput {
  const userTexts = branchEntries
    .filter((e) => e.type === "message" && e.message.role === "user")
    .map(extractEntryText)
    .filter((t) => t.trim().length > 0);

  const firstUser = userTexts[0]?.slice(0, 140) ?? "Ongoing Personal Agent session";
  const lastUser = userTexts[userTexts.length - 1]?.slice(0, 140) ?? firstUser;
  const cleanSummary = summaryText?.trim();

  return {
    goal: firstUser,
    decisions: cleanSummary
      ? [cleanSummary.slice(0, 240)]
      : [`Archived ${branchEntries.length} session entries`],
    state: cleanSummary ? cleanSummary.slice(0, 320) : `Active conversation (last: ${lastUser})`,
    artifacts: [],
    risks: [],
    next: ["Continue conversation with L2 recap & L3 drilldown available"],
  };
}

export interface PiRouterModelBackendOptions {
  cwd?: string;
  authStorage?: AuthStorage;
  sessionDir?: string;
  persistSession?: boolean;
  memory?: MemoryStore;
  /** Stable router session key used to scope L2 compaction recaps. */
  sessionKey?: string;
  onCompactionComplete?: (result: RecordCompactionResult) => void;
}

export function formatAttachedImagesBlock(images: readonly RouterImageAttachment[]): string[] {
  return [
    "[Attached Images]",
    ...images.map((img) => {
      const label = img.localPath?.trim() || img.name?.trim();
      return label ? `- ${label} (${img.mimeType})` : `- ${img.mimeType}`;
    }),
  ];
}

function isVisionUnsupportedError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") {
    return false;
  }
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : typeof err === "object" &&
            err !== null &&
            "message" in err &&
            typeof err.message === "string"
          ? err.message
          : "";
  if (message.length === 0) {
    return false;
  }

  if (
    /\b(abort(?:ed)?|timed?\s*out|econnreset|econnrefused|enotfound|fetch failed|network error|unauthorized|invalid api key|authentication|forbidden|rate limit)\b/i.test(
      message,
    )
  ) {
    return false;
  }

  if (!/\b(image(?:_url|s)?|vision|multimodal|media)\b/i.test(message)) {
    return false;
  }

  if (
    /\b(not support(?:ed)?|unsupported|does not support|doesn't support|cannot process|cannot accept|only support(?:ed)?|not allowed|unknown variant|invalid content|invalid type|reject(?:ed)?|not a vision)\b/i.test(
      message,
    )
  ) {
    return true;
  }

  return (
    /\b400\b/.test(message) ||
    (typeof err === "object" && err !== null && "status" in err && err.status === 400)
  );
}

/**
 * Live backend backed by `@mariozechner/pi-coding-agent` `createAgentSession`.
 * Caches and reuses the active `AgentSession` across turns for persistent multi-turn continuity.
 */
export class PiRouterModelBackend implements RouterModelBackend {
  private readonly cwd: string;
  private readonly authStorage: AuthStorage;
  private readonly sessionDir?: string;
  private readonly persistSession: boolean;
  private readonly memory?: MemoryStore;
  private readonly onCompactionComplete?: (result: RecordCompactionResult) => void;
  private sessionKey?: string;
  private activeSession?: AgentSession;
  private primaryModel?: Model<Api>;
  private fallbackModels: Model<Api>[] = [];
  private pinnedL0?: L0CoreResult;
  private pinnedZoneB?: RenderDreamedZoneBResult;
  private forceNewSession = false;
  private pendingLedgerSessionId?: string;
  private pendingBranchEntries: readonly SessionEntry[] = [];
  private compactionHandledInHook = false;
  private lastCompactionResult: RecordCompactionResult | null = null;

  constructor(options: PiRouterModelBackendOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.authStorage = options.authStorage ?? AuthStorage.create();
    this.sessionDir = options.sessionDir;
    this.persistSession = options.persistSession ?? Boolean(options.sessionDir);
    this.memory = options.memory;
    this.sessionKey = options.sessionKey;
    this.onCompactionComplete = options.onCompactionComplete;
  }

  /**
   * Updates the stable router session key used when saving L2 compaction recaps.
   */
  setSessionKey(sessionKey: string): void {
    this.sessionKey = sessionKey;
  }

  private createSessionManager(): SessionManager {
    if (this.persistSession && this.sessionDir) {
      if (this.forceNewSession) {
        this.forceNewSession = false;
        return SessionManager.create(this.cwd, this.sessionDir);
      }
      return SessionManager.continueRecent(this.cwd, this.sessionDir);
    }
    return SessionManager.inMemory(this.cwd);
  }

  getPinnedSnapshot(): { l0: L0CoreResult; zoneB: RenderDreamedZoneBResult } | null {
    if (!this.pinnedL0 || !this.pinnedZoneB) {
      return null;
    }
    return { l0: this.pinnedL0, zoneB: this.pinnedZoneB };
  }

  /**
   * Updates the pinned L0 snapshot after an explicit L0 reload (e.g. `/dream approve`).
   */
  setPinnedL0(l0: L0CoreResult): void {
    this.pinnedL0 = l0;
  }

  /**
   * Updates the pinned Zone B snapshot on an idle/session boundary.
   */
  setPinnedZoneB(zoneB: RenderDreamedZoneBResult): void {
    this.pinnedZoneB = zoneB;
  }

  /**
   * Assembles the model system prompt using ONLY the session-pinned Zone A (L0),
   * Zone B (Dreamed snapshot), and Zone C (DEFAULT_ROUTER_RUNTIME_SKELETON).
   * Intentionally ignores Pi's raw runtime prompt so volatile fields (e.g. Current date)
   * and coding-assistant boilerplate neither bloat Zone C nor bust the KV cache.
   */
  buildPinnedSystemPrompt(_rawRuntimePrompt?: string): AssembleSystemPromptResult | null {
    if (!this.pinnedL0 || !this.pinnedZoneB) {
      return null;
    }
    const runtimeSkeleton = composeBoundedRuntimeSkeleton(this.pinnedL0, this.pinnedZoneB);
    return assembleSystemPrompt({
      l0: this.pinnedL0,
      zoneB: this.pinnedZoneB,
      runtimeSkeleton,
    });
  }

  async ensureSession(ctx: RouterTurnContext): Promise<AgentSession> {
    if (this.activeSession) {
      return this.activeSession;
    }

    const modelRegistry = ModelRegistry.create(this.authStorage);
    registerDeepSeekV41Flash(modelRegistry);
    registerGoogleGeminiModels(modelRegistry);
    const { model, thinkingLevel } = resolveRouterModelConfig(modelRegistry);
    this.primaryModel = model;
    this.fallbackModels = resolveRouterFallbackModels(modelRegistry, model);

    const memoryStore = this.memory ?? ctx.memory;
    // Capture Zone A + Zone B ONCE per session for KV-cache stability
    this.pinnedL0 = ctx.l0 ?? memoryStore.l0;
    this.pinnedZoneB =
      ctx.zoneB ??
      memoryStore.renderZoneB(
        undefined,
        this.sessionKey ? { sessionId: this.sessionKey } : undefined,
      );

    const routerExtension: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", () => {
        const assembled = this.buildPinnedSystemPrompt();
        return assembled ? { systemPrompt: assembled.text } : undefined;
      });

      pi.on("session_before_compact", (event) => {
        this.pendingBranchEntries = event.branchEntries;
        this.pendingLedgerSessionId =
          this.pendingLedgerSessionId ?? `sess-${randomUUID().slice(0, 12)}`;
        this.compactionHandledInHook = false;
        this.lastCompactionResult = null;
        return { cancel: false };
      });

      pi.on("session_compact", (event) => {
        if (memoryStore) {
          const sessionId = this.pendingLedgerSessionId ?? `sess-${randomUUID().slice(0, 12)}`;
          const entries = this.pendingBranchEntries;
          const result = memoryStore.l2.recordCompaction({
            sessionId,
            sessionKey: this.sessionKey ?? sessionId,
            channel: "router",
            transcriptJsonl: serializeSessionEntries(entries),
            recap: buildAutoCompactionRecap(entries, event.compactionEntry.summary, sessionId),
          });
          this.lastCompactionResult = result;
          this.compactionHandledInHook = true;
          this.pendingLedgerSessionId = undefined;
          this.pendingBranchEntries = [];
          this.onCompactionComplete?.(result);
        }
      });
    };

    const resourceLoader = new DefaultResourceLoader({
      cwd: this.cwd,
      agentDir: getAgentDir(),
      extensionFactories: [routerExtension],
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
      cwd: this.cwd,
      authStorage: this.authStorage,
      modelRegistry,
      ...(model ? { model } : {}),
      thinkingLevel,
      noTools: "builtin",
      customTools: ctx.registeredTools ?? ctx.tools,
      resourceLoader,
      sessionManager: this.createSessionManager(),
    });

    this.activeSession = session;
    return session;
  }

  async runTurn(ctx: RouterTurnContext): Promise<RouterModelResponse> {
    const session = await this.ensureSession(ctx);
    // Keep the registered tool schema list 100% frozen across user and worker callback
    // turns to avoid busting the prompt KV cache via `setActiveToolsByName`.
    // Worker callback tool restrictions are enforced inside tool `execute()` handlers.
    const startedAt = Date.now();
    const collector = createSessionTelemetryCollector(session);
    try {
      const piImages: ImageContent[] | undefined =
        ctx.images && ctx.images.length > 0
          ? ctx.images.map((img) => ({
              type: "image",
              data: img.data,
              mimeType: img.mimeType,
            }))
          : undefined;

      const runPrompt = async (): Promise<void> => {
        if (piImages) {
          try {
            await session.prompt(ctx.userMessage, { images: piImages });
          } catch (err) {
            if (!isVisionUnsupportedError(err)) {
              throw err;
            }
            await session.prompt(ctx.userMessage);
          }
        } else {
          await session.prompt(ctx.userMessage);
        }
      };

      let switchedToFallback = false;
      try {
        try {
          await runPrompt();
        } catch (primaryErr) {
          if (
            !isRetryableUpstreamError(primaryErr) ||
            this.fallbackModels.length === 0 ||
            typeof session.setModel !== "function"
          ) {
            throw primaryErr;
          }
          let lastErr: unknown = primaryErr;
          let succeeded = false;
          const primaryLabel = this.primaryModel
            ? `${this.primaryModel.provider}/${this.primaryModel.id}`
            : "primary";
          for (const fallback of this.fallbackModels) {
            const fallbackLabel = `${fallback.provider}/${fallback.id}`;
            console.warn(
              `[router] Upstream error on ${primaryLabel} (${formatSafeErrorReason(lastErr)}); falling back to ${fallbackLabel}`,
            );
            try {
              await session.setModel(fallback);
              switchedToFallback = true;
              await runPrompt();
              succeeded = true;
              break;
            } catch (fallbackErr) {
              lastErr = fallbackErr;
              if (!isRetryableUpstreamError(fallbackErr)) {
                throw fallbackErr;
              }
            }
          }
          if (!succeeded) {
            throw lastErr;
          }
        }
      } finally {
        if (switchedToFallback && this.primaryModel && typeof session.setModel === "function") {
          try {
            await session.setModel(this.primaryModel);
          } catch (restoreErr) {
            console.warn(
              `[router] Failed to restore primary model ${this.primaryModel.provider}/${this.primaryModel.id}: ${formatSafeErrorReason(restoreErr)}`,
            );
          }
        }
      }
      const text = session.getLastAssistantText() ?? "";
      const completionReport = extractCompletionReportFromText(text);
      const telemetry = collector.finish(startedAt);
      const provider =
        (typeof session.model?.provider === "string" && session.model.provider.trim().length > 0
          ? session.model.provider.trim()
          : undefined) ?? this.primaryModel?.provider;
      return {
        text,
        ...(completionReport ? { completionReport } : {}),
        ...(provider ? { provider } : {}),
        telemetry,
      };
    } finally {
      collector.dispose();
    }
  }

  async resetSession(): Promise<void> {
    if (this.activeSession) {
      this.activeSession.dispose();
      this.activeSession = undefined;
    }
    this.primaryModel = undefined;
    this.fallbackModels = [];
    this.pinnedL0 = undefined;
    this.pinnedZoneB = undefined;
    this.forceNewSession = true;
  }

  async triggerCompaction(customInstructions?: string): Promise<RecordCompactionResult | null> {
    if (!this.activeSession) {
      return null;
    }
    const entries = this.activeSession.sessionManager.getBranch();
    const sessionId = `sess-${randomUUID().slice(0, 12)}`;
    this.pendingBranchEntries = entries;
    this.pendingLedgerSessionId = sessionId;
    this.compactionHandledInHook = false;
    this.lastCompactionResult = null;
    try {
      const compactionResult = await this.activeSession.compact(customInstructions);
      if (this.compactionHandledInHook && this.lastCompactionResult) {
        return this.lastCompactionResult;
      }
      if (this.memory) {
        const record = this.memory.l2.recordCompaction({
          sessionId,
          sessionKey: this.sessionKey ?? sessionId,
          channel: "router",
          transcriptJsonl: serializeSessionEntries(entries),
          recap: buildAutoCompactionRecap(entries, compactionResult.summary, sessionId),
        });
        this.onCompactionComplete?.(record);
        return record;
      }
      return null;
    } finally {
      this.pendingBranchEntries = [];
      this.pendingLedgerSessionId = undefined;
      this.compactionHandledInHook = false;
      this.lastCompactionResult = null;
    }
  }

  async dispose(): Promise<void> {
    if (this.activeSession) {
      this.activeSession.dispose();
      this.activeSession = undefined;
    }
    this.primaryModel = undefined;
    this.fallbackModels = [];
    this.pinnedL0 = undefined;
    this.pinnedZoneB = undefined;
  }
}
