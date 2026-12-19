import { randomUUID } from "node:crypto";
import type { ThinkingLevel } from "@mariozechner/pi-agent-core";
import { type Api, type Model, Type } from "@mariozechner/pi-ai";
import {
  type AgentSession,
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  type ExtensionFactory,
  getAgentDir,
  ModelRegistry,
  type SessionEntry,
  SessionManager,
  type ToolDefinition,
} from "@mariozechner/pi-coding-agent";
import {
  type AssembleSystemPromptResult,
  assembleSystemPrompt,
  boundRuntimeSkeleton,
  type CompactionRecapInput,
  type L0CoreResult,
  type MemoryStore,
  type RecordCompactionResult,
  type RenderDreamedZoneBResult,
} from "@pa/memory";
import {
  type HerdrAgentKind,
  type LayeredCard,
  LayeredCardSchema,
  type MemoryProvenance,
  MemoryProvenanceSchema,
  type SocketEvent,
  type SystemPromptBudgetReport,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerKind,
  type WorkerTaskSpec,
} from "@pa/protocol";
import type { TaskRecord, TaskSupervisor } from "@pa/supervisor";

export const ENV_LLM_API_KEYS = [
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

export const DEEPSEEK_V41_FLASH_MODEL = {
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

export function registerDeepSeekV41Flash(modelRegistry: ModelRegistry): void {
  modelRegistry.registerProvider("deepseek", {
    baseUrl: "https://api.deepseek.com",
    apiKey: "DEEPSEEK_API_KEY",
    api: "openai-completions",
    models: [
      DEEPSEEK_V41_FLASH_MODEL,
      {
        id: "deepseek-v4-flash",
        name: "DeepSeek V4 Flash",
        api: "openai-completions",
        baseUrl: "https://api.deepseek.com",
        reasoning: true,
        thinkingLevelMap: DEEPSEEK_V41_FLASH_MODEL.thinkingLevelMap,
        input: ["text"],
        cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        compat: DEEPSEEK_V41_FLASH_MODEL.compat,
      },
      {
        id: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        api: "openai-completions",
        baseUrl: "https://api.deepseek.com",
        reasoning: true,
        thinkingLevelMap: DEEPSEEK_V41_FLASH_MODEL.thinkingLevelMap,
        input: ["text"],
        cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        compat: DEEPSEEK_V41_FLASH_MODEL.compat,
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

export function resolveRouterModelConfig(
  modelRegistry: ModelRegistry,
  env: Record<string, string | undefined> = process.env,
): { model?: Model<Api>; thinkingLevel: ThinkingLevel } {
  const provider =
    env.PA_PROVIDER?.trim() || (env.DEEPSEEK_API_KEY?.trim() ? "deepseek" : undefined);
  const modelId = env.PA_MODEL?.trim() || (provider === "deepseek" ? "deepseek-flash" : undefined);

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

export function hasConfiguredLlmKey(
  env: Record<string, string | undefined> = process.env,
  authStorage?: AuthStorage,
): boolean {
  for (const key of ENV_LLM_API_KEYS) {
    const val = env[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
  }
  if (authStorage) {
    try {
      const providers = authStorage.list();
      if (providers.length > 0) {
        return true;
      }
    } catch {
      // Ignore auth storage inspection errors
    }
  }
  return false;
}

export interface RouterTurnContext {
  userMessage: string;
  systemPrompt: string;
  systemPromptPrefix: string;
  l0?: L0CoreResult;
  zoneB?: RenderDreamedZoneBResult;
  tools: ToolDefinition[];
  memory: MemoryStore;
  supervisor?: TaskSupervisor;
}

export interface RouterModelResponse {
  text: string;
  provenance?: MemoryProvenance[];
  dispatchedTaskIds?: string[];
}

export interface RouterModelBackend {
  runTurn(ctx: RouterTurnContext): Promise<RouterModelResponse>;
}

export interface CompactSessionInput {
  sessionId: string;
  channel?: string;
  transcriptJsonl: string;
  recap: CompactionRecapInput;
}

export interface RouterTurnResult {
  reply: string;
  cards: LayeredCard[];
  systemPromptPrefix: string;
  systemPrompt: string;
  l0Sha256: string;
  dispatchedTaskIds: string[];
}

export interface ThinRouterOptions {
  memory: MemoryStore;
  supervisor?: TaskSupervisor;
  backend?: RouterModelBackend;
  cwd?: string;
  sessionDir?: string;
  persistSession?: boolean;
  onCard?: (card: LayeredCard) => void;
  onActivity?: () => void;
}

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
  onCompactionComplete?: (result: RecordCompactionResult) => void;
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
  private activeSession?: AgentSession;
  private pinnedL0?: L0CoreResult;
  private pinnedZoneB?: RenderDreamedZoneBResult;
  private forceNewSession = false;
  private pendingLedgerSessionId?: string;
  private pendingBranchEntries: readonly SessionEntry[] = [];

  constructor(options: PiRouterModelBackendOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.authStorage = options.authStorage ?? AuthStorage.create();
    this.sessionDir = options.sessionDir;
    this.persistSession = options.persistSession ?? Boolean(options.sessionDir);
    this.memory = options.memory;
    this.onCompactionComplete = options.onCompactionComplete;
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
   * Assembles the model system prompt using the session-pinned Zone A + Zone B
   * snapshot and bounds the runtime skeleton to <= 4KB (total <= 16,384B).
   */
  buildPinnedSystemPrompt(rawRuntimePrompt: string): AssembleSystemPromptResult | null {
    if (!this.pinnedL0 || !this.pinnedZoneB) {
      return null;
    }
    const pinnedPrefix = [this.pinnedL0.text, this.pinnedZoneB.text]
      .filter((section) => section.length > 0)
      .join("\n\n");

    let dynamicRuntime = rawRuntimePrompt;
    if (dynamicRuntime.startsWith(pinnedPrefix)) {
      dynamicRuntime = dynamicRuntime.slice(pinnedPrefix.length).trimStart();
    } else if (dynamicRuntime.startsWith(this.pinnedL0.text)) {
      dynamicRuntime = dynamicRuntime.slice(this.pinnedL0.text.length).trimStart();
    }

    const boundedRuntime = boundRuntimeSkeleton(dynamicRuntime);
    return assembleSystemPrompt({
      l0: this.pinnedL0,
      zoneB: this.pinnedZoneB,
      runtimeSkeleton: boundedRuntime.text,
    });
  }

  async ensureSession(ctx: RouterTurnContext): Promise<AgentSession> {
    if (this.activeSession) {
      return this.activeSession;
    }

    const modelRegistry = ModelRegistry.create(this.authStorage);
    registerDeepSeekV41Flash(modelRegistry);
    const { model, thinkingLevel } = resolveRouterModelConfig(modelRegistry);

    const memoryStore = this.memory ?? ctx.memory;
    // Capture Zone A + Zone B ONCE per session for KV-cache stability
    this.pinnedL0 = ctx.l0 ?? memoryStore.l0;
    this.pinnedZoneB = ctx.zoneB ?? memoryStore.renderZoneB();

    const routerExtension: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", (event) => {
        const assembled = this.buildPinnedSystemPrompt(event.systemPrompt);
        return assembled ? { systemPrompt: assembled.text } : undefined;
      });

      pi.on("session_before_compact", (event) => {
        this.pendingBranchEntries = event.branchEntries;
        this.pendingLedgerSessionId = `sess-${randomUUID().slice(0, 12)}`;
        if (memoryStore) {
          const result = memoryStore.l2.recordCompaction({
            sessionId: this.pendingLedgerSessionId,
            channel: "router",
            transcriptJsonl: serializeSessionEntries(event.branchEntries),
            recap: buildAutoCompactionRecap(event.branchEntries),
          });
          this.onCompactionComplete?.(result);
        }
        return { cancel: false };
      });

      pi.on("session_compact", (event) => {
        if (memoryStore) {
          const sessionId = this.pendingLedgerSessionId ?? `sess-${randomUUID().slice(0, 12)}`;
          const result = memoryStore.l2.recordCompaction({
            sessionId,
            channel: "router",
            transcriptJsonl: serializeSessionEntries(this.pendingBranchEntries),
            recap: buildAutoCompactionRecap(
              this.pendingBranchEntries,
              event.compactionEntry.summary,
              sessionId,
            ),
          });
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
      customTools: ctx.tools,
      resourceLoader,
      sessionManager: this.createSessionManager(),
    });

    this.activeSession = session;
    return session;
  }

  async runTurn(ctx: RouterTurnContext): Promise<RouterModelResponse> {
    const session = await this.ensureSession(ctx);
    await session.prompt(ctx.userMessage);
    const text = session.getLastAssistantText() ?? "";
    return { text };
  }

  async resetSession(): Promise<void> {
    if (this.activeSession) {
      this.activeSession.dispose();
      this.activeSession = undefined;
    }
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
    const compactionResult = await this.activeSession.compact(customInstructions);
    if (this.memory) {
      const record = this.memory.l2.recordCompaction({
        sessionId,
        channel: "router",
        transcriptJsonl: serializeSessionEntries(entries),
        recap: buildAutoCompactionRecap(entries, compactionResult.summary, sessionId),
      });
      this.onCompactionComplete?.(record);
      return record;
    }
    return null;
  }

  async dispose(): Promise<void> {
    if (this.activeSession) {
      this.activeSession.dispose();
      this.activeSession = undefined;
    }
    this.pinnedL0 = undefined;
    this.pinnedZoneB = undefined;
  }
}

function makeToolTextResult<TDetails = unknown>(
  data: unknown,
  details?: TDetails,
): { content: Array<{ type: "text"; text: string }>; details: TDetails } {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
    details: (details ?? data) as TDetails,
  };
}

export class ThinRouter {
  readonly memory: MemoryStore;
  readonly supervisor?: TaskSupervisor;
  private readonly backend: RouterModelBackend;
  private readonly l0Snapshot: L0CoreResult;
  private readonly onCard?: (card: LayeredCard) => void;
  private readonly onActivity?: () => void;
  private readonly turnProvenance: MemoryProvenance[] = [];
  private readonly turnDispatchedTaskIds: string[] = [];

  constructor(options: ThinRouterOptions) {
    this.memory = options.memory;
    this.supervisor = options.supervisor;
    this.l0Snapshot = options.memory.l0;
    this.onCard = options.onCard;
    this.onActivity = options.onActivity;
    this.backend =
      options.backend ??
      new PiRouterModelBackend({
        cwd: options.cwd,
        sessionDir: options.sessionDir,
        persistSession: options.persistSession,
        memory: options.memory,
        onCompactionComplete: (compaction) => {
          this.emitCompactionCard(compaction);
        },
      });
  }

  private emitCompactionCard(compaction: RecordCompactionResult): void {
    const now = new Date().toISOString();
    const card = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "memory",
      title: "L2 Rolling Recap (Auto-Compacted)",
      body: [
        `Goal: ${compaction.recap.goal}`,
        `State: ${compaction.recap.state}`,
        `LedgerSessionId: ${compaction.ledgerSessionId}`,
      ].join("\n"),
      provenance: [
        MemoryProvenanceSchema.parse({
          layer: "L2_RECAP",
          refId: compaction.recapId,
          label: `L2 Recap: ${compaction.recap.goal.slice(0, 60)}`,
          timestamp: now,
        }),
        MemoryProvenanceSchema.parse({
          layer: "L3_LEDGER",
          refId: compaction.ledgerSessionId,
          label: `Archived L3 Session: ${compaction.ledgerSessionId}`,
          timestamp: now,
        }),
      ],
      createdAt: now,
    });
    this.emitCard(card);
  }

  async newSession(): Promise<void> {
    if (this.backend instanceof PiRouterModelBackend) {
      await this.backend.resetSession();
    }
  }

  async triggerAutoCompaction(customInstructions?: string): Promise<RecordCompactionResult | null> {
    if (this.backend instanceof PiRouterModelBackend) {
      return this.backend.triggerCompaction(customInstructions);
    }
    return null;
  }

  async dispose(): Promise<void> {
    if (this.backend instanceof PiRouterModelBackend) {
      await this.backend.dispose();
    }
  }

  /**
   * Returns the immutable L0 static core prefix (`<= 8KB` frozen snapshot).
   * Never mutates across turns.
   */
  buildSystemPromptPrefix(): string {
    return this.l0Snapshot.text;
  }

  getL0Metadata(): L0CoreResult {
    return this.l0Snapshot;
  }

  /**
   * Assembles the budgeted system prompt (Zone A L0 <= 8KB + Zone B Dreamed <= 4KB
   * + Zone C Runtime Skeleton <= 4KB, total <= 16,384B).
   */
  assembleBudgetedSystemPrompt(extraContext?: string): {
    assembled: AssembleSystemPromptResult;
    zoneB: RenderDreamedZoneBResult;
  } {
    const zoneB = this.memory.renderZoneB();
    const boundedRuntime = boundRuntimeSkeleton(extraContext?.trim() ?? "");
    const assembled = assembleSystemPrompt({
      l0: this.l0Snapshot,
      zoneB,
      runtimeSkeleton: boundedRuntime.text,
    });
    return { assembled, zoneB };
  }

  /**
   * Builds the full system prompt with L0 pinned at the exact start,
   * followed by dreamed Zone B and bounded runtime skeleton within 16,384B.
   */
  buildSystemPrompt(extraContext?: string): string {
    return this.assembleBudgetedSystemPrompt(extraContext).assembled.text;
  }

  /**
   * Returns a byte-level budget report across Zone A, Zone B, Zone C, and Total.
   */
  getSystemPromptBudgetReport(extraContext?: string): SystemPromptBudgetReport {
    return this.assembleBudgetedSystemPrompt(extraContext).assembled.report;
  }

  /**
   * Creates the lean Router toolset registered with Pi `createAgentSession`.
   */
  createRouterTools(): ToolDefinition[] {
    const memoryRecallTool = defineTool({
      name: "memory_recall",
      label: "Memory Recall",
      description:
        "Recall L1 state slots, topic index entries, and decayed narrative entries matching a query.",
      parameters: Type.Object({
        query: Type.String({ description: "Search query or '*' for recent" }),
        limit: Type.Optional(Type.Number({ description: "Max narrative items" })),
        slotPrefix: Type.Optional(Type.String({ description: "Optional slot key prefix" })),
      }),
      execute: async (_toolCallId, params) => {
        const result = this.memory.l1.recall(params.query, {
          limit: params.limit,
          slotPrefix: params.slotPrefix,
        });
        this.turnProvenance.push(...result.provenance);
        return makeToolTextResult({
          slots: result.slots,
          topics: result.topics,
          narratives: result.narratives,
          provenance: result.provenance,
        });
      },
    });

    const memorySetSlotTool = defineTool({
      name: "memory_set_slot",
      label: "Memory Set Slot",
      description: "Set or overwrite a single-value L1 state slot.",
      parameters: Type.Object({
        key: Type.String({ description: "State slot key" }),
        value: Type.String({ description: "State slot value" }),
        source: Type.Optional(Type.String({ description: "Optional source label" })),
      }),
      execute: async (_toolCallId, params) => {
        const slot = this.memory.l1.slots.setSlot(
          params.key,
          params.value,
          params.source ?? "router",
        );
        this.turnProvenance.push(
          MemoryProvenanceSchema.parse({
            layer: "L1_SLOT",
            refId: slot.key,
            label: `${slot.key}=${slot.value}`,
            timestamp: slot.updatedAt,
          }),
        );
        return makeToolTextResult(slot);
      },
    });

    const memoryLogNarrativeTool = defineTool({
      name: "memory_log_narrative",
      label: "Memory Log Narrative",
      description: "Append an event or note to the L1 narrative stream.",
      parameters: Type.Object({
        content: Type.String({ description: "Narrative content" }),
        tags: Type.Optional(Type.Array(Type.String())),
        importance: Type.Optional(Type.Number()),
      }),
      execute: async (_toolCallId, params) => {
        const entry = this.memory.l1.narratives.append(
          params.content,
          params.tags,
          params.importance,
        );
        this.turnProvenance.push(
          MemoryProvenanceSchema.parse({
            layer: "L1_NARRATIVE",
            refId: entry.id,
            label: entry.content.slice(0, 80),
            timestamp: entry.createdAt,
          }),
        );
        return makeToolTextResult(entry);
      },
    });

    const obeliskSearchTool = defineTool({
      name: "obelisk_search",
      label: "Obelisk Search",
      description:
        "Search the external Obelisk archive with transparent L3 ledger fallback and provenance.",
      parameters: Type.Object({
        query: Type.String({ description: "Search query" }),
        limit: Type.Optional(Type.Number({ description: "Max hits to return" })),
      }),
      execute: async (_toolCallId, params) => {
        const result = await this.memory.obelisk.search(params.query, params.limit);
        this.turnProvenance.push(...result.provenance);
        return makeToolTextResult(result);
      },
    });

    const ledgerSearchTool = defineTool({
      name: "ledger_search",
      label: "Ledger Search",
      description: "Search archived L3 sessions via FTS5.",
      parameters: Type.Object({
        query: Type.String({ description: "FTS5 search query" }),
        limit: Type.Optional(Type.Number()),
      }),
      execute: async (_toolCallId, params) => {
        const sessions = this.memory.l3.searchSessions(params.query, params.limit);
        for (const s of sessions) {
          this.turnProvenance.push(
            MemoryProvenanceSchema.parse({
              layer: "L3_LEDGER",
              refId: s.id,
              label: s.summary ?? s.id,
              timestamp: s.createdAt,
            }),
          );
        }
        return makeToolTextResult(sessions);
      },
    });

    const ledgerDrilldownTool = defineTool({
      name: "ledger_drilldown",
      label: "Ledger Drilldown",
      description: "Fetch the full archived L3 session transcript by sessionId.",
      parameters: Type.Object({
        sessionId: Type.String({ description: "Archived session ID" }),
      }),
      execute: async (_toolCallId, params) => {
        const session = this.memory.l3.drilldown(params.sessionId);
        if (session) {
          this.turnProvenance.push(
            MemoryProvenanceSchema.parse({
              layer: "L3_LEDGER",
              refId: session.id,
              label: session.summary ?? session.id,
              timestamp: session.createdAt,
            }),
          );
        }
        return makeToolTextResult(session);
      },
    });

    const dispatchWorkerTool = defineTool({
      name: "dispatch_worker",
      label: "Dispatch Worker",
      description:
        "Dispatch an asynchronous background worker task via TaskSupervisor (supports pi, sedna, headless, and herdr for gemini/codex/devin).",
      parameters: Type.Object({
        taskId: Type.Optional(Type.String()),
        workerKind: Type.Union([
          Type.Literal("pi"),
          Type.Literal("sedna"),
          Type.Literal("headless"),
          Type.Literal("herdr"),
        ]),
        herdrAgent: Type.Optional(
          Type.Union([
            Type.Literal("gemini"),
            Type.Literal("codex"),
            Type.Literal("devin"),
            Type.Literal("pi"),
            Type.Literal("agy"),
          ]),
        ),
        goal: Type.String({ description: "High-level task goal" }),
        instructions: Type.String({ description: "Detailed worker instructions" }),
        cwd: Type.Optional(Type.String()),
        repoRoot: Type.Optional(Type.String()),
        sednaSpace: Type.Optional(Type.String()),
      }),
      execute: async (_toolCallId, params) => {
        if (!this.supervisor) {
          throw new Error("TaskSupervisor is not configured on ThinRouter");
        }
        const taskId = params.taskId ?? `task-${randomUUID().slice(0, 8)}`;
        const spec: WorkerTaskSpec = {
          taskId,
          workerKind: params.workerKind as WorkerKind,
          herdrAgent: params.herdrAgent as HerdrAgentKind | undefined,
          goal: params.goal,
          instructions: params.instructions,
          cwd: params.cwd,
          repoRoot: params.repoRoot,
          sednaSpace: params.sednaSpace,
        };
        const record = await this.supervisor.dispatch(spec);
        this.turnDispatchedTaskIds.push(record.taskId);
        return makeToolTextResult(record);
      },
    });

    const resumeBlockedTaskTool = defineTool({
      name: "resume_blocked_task",
      label: "Resume Blocked Task",
      description: "Resume a blocked worker task by taskId.",
      parameters: Type.Object({
        taskId: Type.String({ description: "Blocked task ID" }),
        payload: Type.Optional(Type.Unknown()),
      }),
      execute: async (_toolCallId, params) => {
        if (!this.supervisor) {
          throw new Error("TaskSupervisor is not configured on ThinRouter");
        }
        this.supervisor.resumeTask(params.taskId, params.payload);
        const task = this.supervisor.getTask(params.taskId);
        return makeToolTextResult(task ?? { taskId: params.taskId, resumed: true });
      },
    });

    return [
      memoryRecallTool,
      memorySetSlotTool,
      memoryLogNarrativeTool,
      obeliskSearchTool,
      ledgerSearchTool,
      ledgerDrilldownTool,
      dispatchWorkerTool,
      resumeBlockedTaskTool,
    ];
  }

  /**
   * Handles a user message via Fast Triage or worker dispatch.
   */
  async handleMessage(userMessage: string): Promise<RouterTurnResult> {
    this.onActivity?.();
    this.turnProvenance.length = 0;
    this.turnDispatchedTaskIds.length = 0;

    const systemPromptPrefix = this.buildSystemPromptPrefix();
    const { assembled, zoneB } = this.assembleBudgetedSystemPrompt();
    const systemPrompt = assembled.text;
    const tools = this.createRouterTools();

    const response = await this.backend.runTurn({
      userMessage,
      systemPrompt,
      systemPromptPrefix,
      l0: this.l0Snapshot,
      zoneB,
      tools,
      memory: this.memory,
      supervisor: this.supervisor,
    });

    const cards: LayeredCard[] = [];
    const now = new Date().toISOString();

    const dialogueCard = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "dialogue",
      title: "Router Reply",
      body: response.text,
      provenance: [],
      createdAt: now,
    });
    cards.push(dialogueCard);
    this.emitCard(dialogueCard);

    const allProvenance = [...this.turnProvenance, ...(response.provenance ?? [])];
    if (allProvenance.length > 0) {
      const memoryCard = LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "memory",
        title: "Memory Provenance",
        body: `Grounded on ${allProvenance.length} memory reference(s).`,
        provenance: allProvenance,
        createdAt: now,
      });
      cards.push(memoryCard);
      this.emitCard(memoryCard);
    }

    const dispatchedTaskIds = Array.from(
      new Set([...this.turnDispatchedTaskIds, ...(response.dispatchedTaskIds ?? [])]),
    );

    return {
      reply: response.text,
      cards,
      systemPromptPrefix,
      systemPrompt,
      l0Sha256: this.l0Snapshot.sha256,
      dispatchedTaskIds,
    };
  }

  /**
   * Directly dispatches a worker task through TaskSupervisor.
   */
  async dispatchTask(spec: WorkerTaskSpec): Promise<TaskRecord> {
    if (!this.supervisor) {
      throw new Error("TaskSupervisor is not configured on ThinRouter");
    }
    return this.supervisor.dispatch(spec);
  }

  /**
   * Enforces `WorkerDoneReceiptSchema` + verification check and emits
   * `[Task]` and `[Memory]` LayeredCards.
   */
  verifyReceipt(rawReceipt: unknown): LayeredCard[] {
    const receipt: WorkerDoneReceipt = WorkerDoneReceiptSchema.parse(rawReceipt);
    const now = new Date().toISOString();
    const verified = receipt.status === "completed" && receipt.verification.passed;

    const trailSummary =
      receipt.fileTrails.length > 0
        ? `\nFiles: ${receipt.fileTrails.map((f) => `${f.changeType}:${f.path}`).join(", ")}`
        : "";

    const taskCard = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "task",
      title: `Worker ${receipt.workerKind} ${verified ? "Verified" : "Unverified"}`,
      body: `${receipt.summary}\nVerification: ${receipt.verification.evidence}${trailSummary}`,
      taskId: receipt.taskId,
      status: verified ? "verified" : receipt.status,
      provenance: [],
      actions: receipt.nextActions.map((cmd, idx) => ({
        id: `next-${idx + 1}`,
        label: cmd,
        command: cmd,
      })),
      createdAt: now,
    });

    const provenance: MemoryProvenance[] = [
      MemoryProvenanceSchema.parse({
        layer: "L3_LEDGER",
        refId: receipt.ledgerSessionId ?? receipt.taskId,
        label: `worker-done:${receipt.workerKind}:${receipt.taskId}`,
        timestamp: now,
      }),
    ];

    const memoryCard = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "memory",
      title: "Worker Receipt Provenance",
      body: `Receipt for task ${receipt.taskId} (${receipt.status}, passed=${receipt.verification.passed}).`,
      taskId: receipt.taskId,
      provenance,
      createdAt: now,
    });

    this.emitCard(taskCard);
    this.emitCard(memoryCard);

    return [taskCard, memoryCard];
  }

  /**
   * Converts a TaskSupervisor `SocketEvent` into LayeredCard(s).
   */
  socketEventToCards(event: SocketEvent): LayeredCard[] {
    const now = event.timestamp ?? new Date().toISOString();

    if (event.type === "state") {
      const card = LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: `Task ${event.phase}`,
        body: event.summary,
        taskId: event.taskId,
        status: event.phase,
        provenance: [],
        createdAt: now,
      });
      this.emitCard(card);
      return [card];
    }

    if (event.type === "block") {
      const actions =
        event.blockKind === "approval_required"
          ? [
              { id: "approve", label: "Approve", command: `/approve ${event.taskId}` },
              { id: "deny", label: "Deny", command: `/deny ${event.taskId}` },
            ]
          : [
              {
                id: "resume",
                label: "Resume Task",
                command: `/resume ${event.taskId}`,
              },
            ];
      const card = LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: `Task Blocked (${event.blockKind})`,
        body: `${event.reason}\nResume: ${event.resumeHint}`,
        taskId: event.taskId,
        status: "blocked",
        provenance: [],
        actions,
        createdAt: now,
      });
      this.emitCard(card);
      return [card];
    }

    // exit event
    if (event.receipt) {
      return this.verifyReceipt(event.receipt);
    }

    const exitCard = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "task",
      title: `Task Exited (code=${event.exitCode})`,
      body: event.stderr?.trim() || `Completed in ${event.durationMs}ms`,
      taskId: event.taskId,
      status: event.exitCode === 0 ? "completed" : "failed",
      provenance: [],
      createdAt: now,
    });
    this.emitCard(exitCard);
    return [exitCard];
  }

  /**
   * Archives pre-compaction transcript to L3 and stores validated 6-part L2RollingRecap.
   */
  compactSession(input: CompactSessionInput): RecordCompactionResult {
    return this.memory.l2.recordCompaction({
      sessionId: input.sessionId,
      channel: input.channel,
      transcriptJsonl: input.transcriptJsonl,
      recap: input.recap,
    });
  }

  private emitCard(card: LayeredCard): void {
    this.onCard?.(card);
  }
}
