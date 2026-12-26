import {
  type MemoryProvenance,
  MemoryProvenanceSchema,
  parseAgentRef,
  type ProjectItemStatus,
  type VaultDomain,
  VaultDomainSchema,
  type WorkerInspectQuery,
} from "@pa/protocol";
import { PtcNamespaceRegistry } from "./ptc-registry.js";
import { type PtcToolBindings, runPtcCode } from "./ptc-sandbox.js";
import { makeCompactToolJsonResult } from "./router-tool-results.js";
import type { ThinRouter } from "./router.js";
import { buildInspectDrilldownQuery } from "./worker-callback-prompt.js";

export function createPtcReadBindings(
  self: ThinRouter,
) {
  const pushProv = (items: readonly MemoryProvenance[]): void => {
    self.ptcProvenanceSink?.(items);
  };
  return {
    memory_recall: async (query: unknown, opts?: unknown) => {
      self.turnUsedMemoryRecall = true;
      const q = typeof query === "string" ? query : "";
      const optObj =
        opts && typeof opts === "object"
          ? (opts as { limit?: unknown; slotPrefix?: unknown })
          : undefined;
      const result = await self.memory.l1.recallHybrid(q, {
        limit: typeof optObj?.limit === "number" ? optObj.limit : undefined,
        slotPrefix: typeof optObj?.slotPrefix === "string" ? optObj.slotPrefix : undefined,
      });
      pushProv(result.provenance);
      return {
        slots: result.slots,
        topics: result.topics,
        narratives: result.narratives,
        provenance: result.provenance,
      };
    },
    graph_query: (nameOrId: unknown, opts?: unknown) => {
      const key = typeof nameOrId === "string" ? nameOrId : "";
      const optObj =
        opts && typeof opts === "object"
          ? (opts as { asOf?: unknown; hops?: unknown })
          : undefined;
      const hops = optObj?.hops === 2 ? 2 : optObj?.hops === 1 ? 1 : undefined;
      const result = self.memory.graph.queryEntity(key, {
        asOf: typeof optObj?.asOf === "string" ? optObj.asOf : undefined,
        hops,
      });
      if (result) {
        pushProv([
          MemoryProvenanceSchema.parse({
            layer: "L1_GRAPH",
            refId: result.entity.id,
            label: result.entity.name,
            timestamp: result.entity.updatedAt,
          }),
        ]);
      }
      return result;
    },
    obelisk_search: async (query: unknown, opts?: unknown) => {
      const q = typeof query === "string" ? query : "";
      const limit =
        typeof opts === "number"
          ? opts
          : opts &&
              typeof opts === "object" &&
              typeof (opts as { limit?: unknown }).limit === "number"
            ? (opts as { limit: number }).limit
            : undefined;
      const result = await self.memory.obelisk.search(q, limit);
      pushProv(result.provenance);
      return result;
    },
    ledger_search: (query: unknown, limit?: unknown) => {
      const q = typeof query === "string" ? query : "";
      const safeLimit = typeof limit === "number" ? limit : undefined;
      const sessions = self.memory.l3.searchSessions(q, safeLimit);
      pushProv(
        sessions.map((s) =>
          MemoryProvenanceSchema.parse({
            layer: "L3_LEDGER",
            refId: s.id,
            label: s.summary ?? s.id,
            timestamp: s.createdAt,
          }),
        ),
      );
      return sessions;
    },
    ledger_drilldown: (sessionId: unknown) => {
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        return null;
      }
      const session = self.memory.l3.drilldown(sessionId);
      if (session) {
        pushProv([
          MemoryProvenanceSchema.parse({
            layer: "L3_LEDGER",
            refId: session.id,
            label: session.summary ?? session.id,
            timestamp: session.createdAt,
          }),
        ]);
      }
      return session;
    },
    ledger_failures: (query?: unknown, limit?: unknown) =>
      self.memory.l3.searchFailures(String(query ?? ""), typeof limit === "number" ? limit : 20),
    ledger_file_trails: (filter?: unknown) =>
      self.memory.l3.listFileTrails(
        typeof filter === "object" && filter !== null && !Array.isArray(filter)
          ? (filter as {
              path?: string;
              taskId?: string;
              sessionId?: string;
              limit?: number;
            })
          : undefined,
      ),
    tasks_list: () => {
      if (!self.supervisor) {
        return [];
      }
      return self.supervisor.listTasks();
    },
    tasks_inspect: async (taskId: unknown, opts?: unknown) => {
      if (!self.supervisor) {
        return { error: "TaskSupervisor is not configured on ThinRouter" };
      }
      if (typeof taskId !== "string" || taskId.trim().length === 0) {
        return { error: "taskId must be a non-empty string" };
      }
      try {
        const parsedId = parseAgentRef(taskId);
        let arg: number | WorkerInspectQuery = 30;
        if (typeof opts === "number" && Number.isFinite(opts)) {
          arg = opts;
        } else if (opts && typeof opts === "object") {
          arg = buildInspectDrilldownQuery(
            opts as {
              tailLines?: number;
              head?: number;
              range?: { startLine: number; endLine: number };
              grep?: string;
            },
          ).arg;
        }
        return await self.supervisor.inspectTask(parsedId, arg);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    worktrees_list: async (repoRoot?: unknown) => {
      if (!self.supervisor) {
        return [];
      }
      const safeRepoRoot = typeof repoRoot === "string" ? repoRoot : undefined;
      const all = await self.supervisor.listWorktrees(safeRepoRoot);
      return all.map((wt) => ({
        ...(wt.taskId ? { taskId: wt.taskId } : {}),
        repoRoot: wt.repoRoot,
        worktreePath: wt.worktreePath,
        ...(wt.branch ? { branch: wt.branch } : {}),
        state: wt.state,
        dirty: wt.dirty,
        aheadCount: wt.aheadCount,
        changedFilesCount: wt.changedFilesCount,
      }));
    },
    reminders_list: (opts?: unknown) => {
      if (!self.reminders) {
        return [];
      }
      const includeDisabled =
        opts &&
        typeof opts === "object" &&
        typeof (opts as { includeDisabled?: unknown }).includeDisabled === "boolean"
          ? (opts as { includeDisabled: boolean }).includeDisabled
          : undefined;
      return self.reminders.listReminders({ includeDisabled });
    },
  };
}

export function createPtcNamespaceRegistry(
  self: ThinRouter,
): PtcNamespaceRegistry {
  const flat = self.createPtcReadBindings();
  const pushProv = (items: readonly MemoryProvenance[]): void => {
    self.ptcProvenanceSink?.(items);
  };
  const registry = new PtcNamespaceRegistry();

  registry.registerNamespace({
    namespace: "memory",
    description: "L1 hybrid memory recall & Obelisk archive search (read-only)",
    methods: [
      {
        name: "recall",
        signature:
          "recall(query: string, opts?: { limit?: number; slotPrefix?: string }): Promise<object>",
        description: "Recall L1 slots, topics, narratives, and provenance",
        handler: flat.memory_recall,
      },
      {
        name: "obelisk_search",
        signature:
          "obelisk_search(query: string, opts?: number | { limit?: number }): Promise<object>",
        description: "Search Obelisk L3 archive",
        handler: flat.obelisk_search,
      },
    ],
  });

  registry.registerNamespace({
    namespace: "graph",
    description: "Bi-temporal L1 context graph with PPR retrieval (read-only)",
    methods: [
      {
        name: "query",
        signature:
          "query(nameOrId: string, opts?: { asOf?: string; hops?: 1 | 2 }): object | null",
        description: "Query entity and adjacent fact edges",
        handler: flat.graph_query,
      },
      {
        name: "search",
        signature:
          "search(queryText: string, opts?: { limit?: number; asOf?: string }): object[]",
        description: "Personalized PageRank search over valid fact edges",
        handler: (queryText: unknown, opts?: unknown) => {
          const q = typeof queryText === "string" ? queryText : "";
          const optObj =
            opts && typeof opts === "object"
              ? (opts as { limit?: unknown; asOf?: unknown })
              : undefined;
          const hits = self.memory.graph.searchPpr(q, {
            limit: typeof optObj?.limit === "number" ? optObj.limit : undefined,
            asOf: typeof optObj?.asOf === "string" ? optObj.asOf : undefined,
          });
          pushProv(hits.map((h) => h.provenance));
          return hits;
        },
      },
      {
        name: "history",
        signature: "history(nameOrId: string): object | null",
        description: "List full bi-temporal edge history for an entity",
        handler: (nameOrId: unknown) => {
          const key = typeof nameOrId === "string" ? nameOrId : "";
          const result = self.memory.graph.listHistoryForEntity(key);
          if (result) {
            pushProv([
              MemoryProvenanceSchema.parse({
                layer: "L1_GRAPH",
                refId: result.entity.id,
                label: result.entity.name,
                timestamp: result.entity.updatedAt,
              }),
            ]);
          }
          return result;
        },
      },
    ],
  });

  registry.registerNamespace({
    namespace: "ledger",
    description: "L3 lossless ledger sessions, failures & file trails (read-only)",
    methods: [
      {
        name: "search",
        signature: "search(query: string, limit?: number): object[]",
        handler: flat.ledger_search,
      },
      {
        name: "drilldown",
        signature: "drilldown(sessionId: string): object | null",
        handler: flat.ledger_drilldown,
      },
      {
        name: "failures",
        signature: "failures(query?: string, limit?: number): object[]",
        handler: flat.ledger_failures,
      },
      {
        name: "file_trails",
        signature:
          "file_trails(filter?: { path?: string; taskId?: string; sessionId?: string; limit?: number }): object[]",
        handler: flat.ledger_file_trails,
      },
    ],
  });

  registry.registerNamespace({
    namespace: "tasks",
    description: "Supervisor tasks & git worktrees (read-only)",
    methods: [
      {
        name: "list",
        signature: "list(): object[]",
        handler: flat.tasks_list,
      },
      {
        name: "inspect",
        signature: "inspect(taskId: string, opts?: number | object): Promise<object>",
        handler: flat.tasks_inspect,
      },
      {
        name: "worktrees",
        signature: "worktrees(repoRoot?: string): Promise<object[]>",
        handler: flat.worktrees_list,
      },
    ],
  });

  registry.registerNamespace({
    namespace: "reminders",
    description: "Scheduled reminders (read-only)",
    methods: [
      {
        name: "list",
        signature: "list(opts?: { includeDisabled?: boolean }): object[]",
        handler: flat.reminders_list,
      },
    ],
  });

  registry.registerNamespace({
    namespace: "recipes",
    description: "Procedural recipes learned from past tasks (read-only)",
    methods: [
      {
        name: "match",
        signature:
          "match(query: string, opts?: { workerKind?: string; status?: 'candidate' | 'verified' | 'deprecated' | 'all'; limit?: number }): object[]",
        description: "Match procedural recipes by query and optional worker kind or status",
        handler: (query: unknown, opts?: unknown) => {
          const q = typeof query === "string" ? query : "";
          const optObj =
            opts && typeof opts === "object" && !Array.isArray(opts)
              ? (opts as { workerKind?: unknown; status?: unknown; limit?: unknown })
              : undefined;
          const rawStatus = optObj?.status;
          let status: "candidate" | "verified" | "deprecated" | "all" | undefined;
          if (rawStatus !== undefined) {
            if (
              rawStatus === "candidate" ||
              rawStatus === "verified" ||
              rawStatus === "deprecated" ||
              rawStatus === "all"
            ) {
              status = rawStatus;
            } else {
              throw new Error(
                `Invalid recipe status "${String(rawStatus)}"; expected candidate, verified, deprecated, or all`,
              );
            }
          }
          return self.memory.recipes.matchRecipes(q, {
            ...(typeof optObj?.workerKind === "string" ? { workerKind: optObj.workerKind } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(typeof optObj?.limit === "number" && Number.isFinite(optObj.limit)
              ? { limit: optObj.limit }
              : {}),
          });
        },
      },
      {
        name: "list",
        signature: "list(status?: 'candidate' | 'verified' | 'deprecated'): object[]",
        description: "List procedural recipes optionally filtered by status",
        handler: (status?: unknown) => {
          if (status === undefined || status === null || status === "") {
            return self.memory.recipes.listRecipes();
          }
          if (status === "candidate" || status === "verified" || status === "deprecated") {
            return self.memory.recipes.listRecipes({ status });
          }
          throw new Error(
            `Invalid recipe status "${String(status)}"; expected candidate, verified, or deprecated`,
          );
        },
      },
    ],
  });

  registry.registerNamespace({
    namespace: "skills",
    description: "Active crystallized QuickJS micro-skills (isolated sandbox)",
    methods: [
      {
        name: "list",
        signature:
          "list(): Array<{ slug: string; description: string; inputSchemaJson: string; usageCount: number }>",
        description: "List active crystallized skills",
        handler: () =>
          self.memory.skills.listSkills({ status: "active" }).map((skill) => ({
            slug: skill.slug,
            description: skill.description,
            inputSchemaJson: skill.inputSchemaJson,
            usageCount: skill.usageCount,
          })),
      },
      {
        name: "run",
        signature:
          "run(slug: string, input?: unknown): Promise<{ ok?: boolean; slug: string; output?: unknown; error?: string }>",
        description: "Execute an active crystallized skill in an isolated QuickJS sandbox",
        handler: async (slug: unknown, input?: unknown) => {
          const slugStr = String(slug);
          const skill = self.memory.skills.getSkill(slugStr);
          if (skill?.status !== "active") {
            return { error: "skill_not_active", slug: slugStr };
          }

          let serializedInput: string;
          try {
            const rawJson = input === undefined ? "undefined" : JSON.stringify(input);
            serializedInput =
              rawJson === undefined
                ? "undefined"
                : rawJson.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
          } catch (err) {
            return {
              ok: false,
              slug: skill.slug,
              output: undefined,
              error: err instanceof Error ? err.message : "Failed to serialize skill input",
            };
          }

          const res = await runPtcCode(
            `const input = ${serializedInput};\n${skill.jsCode}`,
            {},
            {
              timeoutMs: 5_000,
              memoryLimitBytes: 32 * 1024 * 1024,
            },
          );

          if (res.ok) {
            try {
              self.memory.skills.recordUsage(skill.slug);
            } catch {
              // Non-fatal: usage tracking must never break skill execution
            }
          }

          return {
            ok: res.ok,
            slug: skill.slug,
            output: res.value,
            ...(res.error !== undefined ? { error: res.error } : {}),
          };
        },
      },
    ],
  });

  registry.registerNamespace({
    namespace: "vault",
    description:
      "Read-only L3 Personal Vault (browser history/bookmarks, QQ messages, notes, exports). Privacy-gated: cloud models never receive local_only_sensitive text.",
    methods: [
      {
        name: "search",
        signature:
          "search(query: string, opts?: { domain?: string; sourceId?: string; since?: string; limit?: number }): Promise<{ hits: Array<{ itemId: string; sourceId: string; domain: string; title: string; snippet: string; sourceUri?: string; occurredAt: string; score: number }>; redactedLocalOnlyCount: number; privacyNote?: string }>",
        description: "Search L3 Personal Vault with privacy-tier enforcement",
        handler: async (query: unknown, opts?: unknown) => {
          const q = String(query ?? "").trim();
          if (!q) {
            return { hits: [], redactedLocalOnlyCount: 0 };
          }
          const o = (opts && typeof opts === "object" ? opts : {}) as Record<string, unknown>;
          const parsedDomain =
            typeof o.domain === "string" ? VaultDomainSchema.safeParse(o.domain) : null;
          const domain: VaultDomain | undefined = parsedDomain?.success
            ? parsedDomain.data
            : undefined;
          const maxPrivacyTier = self.vaultAllowLocalOnly
            ? "local_only_sensitive"
            : "personal_cloud_ok";
          const result = await self.memory.vault.search(q, {
            domain,
            sourceId: typeof o.sourceId === "string" ? o.sourceId : undefined,
            since: typeof o.since === "string" ? o.since : undefined,
            limit: typeof o.limit === "number" ? Math.min(20, Math.max(1, o.limit)) : 10,
            maxPrivacyTier,
          });
          if (self.ptcProvenanceSink && result.hits.length > 0) {
            self.ptcProvenanceSink(
              result.hits.slice(0, 6).map((hit) =>
                MemoryProvenanceSchema.parse({
                  layer: "L3_VAULT",
                  refId: hit.itemId,
                  label: `${hit.domain}:${hit.title || hit.sourceId}`.slice(0, 80),
                  score: hit.score,
                  timestamp: hit.occurredAt,
                }),
              ),
            );
          }
          return {
            hits: result.hits.map((h) => ({
              itemId: h.itemId,
              sourceId: h.sourceId,
              domain: h.domain,
              title: h.title,
              snippet: h.snippet,
              ...(h.sourceUri ? { sourceUri: h.sourceUri } : {}),
              occurredAt: h.occurredAt,
              score: h.score,
            })),
            redactedLocalOnlyCount: result.redactedLocalOnlyCount,
            ...(result.redactedLocalOnlyCount > 0
              ? {
                  privacyNote: `${result.redactedLocalOnlyCount} local_only_sensitive match(es) withheld from cloud model.`,
                }
              : {}),
          };
        },
      },
      {
        name: "read",
        signature:
          "read(itemId: string, opts?: { offset?: number; maxBytes?: number }): { found: boolean; blocked: boolean; content?: string; title?: string; sourceId?: string; domain?: string; privacyTier?: string; reason?: string; truncated?: boolean }",
        description: "Read a bounded slice of a vault item with privacy-tier enforcement",
        handler: (itemId: unknown, opts?: unknown) => {
          const o = (opts && typeof opts === "object" ? opts : {}) as Record<string, unknown>;
          const maxPrivacyTier = self.vaultAllowLocalOnly
            ? "local_only_sensitive"
            : "personal_cloud_ok";
          const res = self.memory.vault.readItem(String(itemId ?? ""), {
            offset: typeof o.offset === "number" ? o.offset : 0,
            maxBytes: typeof o.maxBytes === "number" ? o.maxBytes : 4096,
            maxPrivacyTier,
          });
          if (!res.found) {
            return { found: false, blocked: false };
          }
          if (res.blocked) {
            return {
              found: true,
              blocked: true,
              privacyTier: res.privacyTier,
              reason: res.reason,
            };
          }
          if (self.ptcProvenanceSink) {
            self.ptcProvenanceSink([
              MemoryProvenanceSchema.parse({
                layer: "L3_VAULT",
                refId: res.item.id,
                label: `${res.item.domain}:${res.item.title || res.item.sourceId}`.slice(0, 80),
                timestamp: res.item.occurredAt,
              }),
            ]);
          }
          return {
            found: true,
            blocked: false,
            title: res.item.title,
            sourceId: res.item.sourceId,
            domain: res.item.domain,
            privacyTier: res.item.privacyTier,
            content: res.content,
            truncated: res.truncated,
          };
        },
      },
      {
        name: "sources",
        signature:
          "sources(): Array<{ id: string; connectorKind: string; domain: string; defaultPrivacyTier: string; lastSyncedAt?: string; status: string }>",
        description: "List registered Personal Vault sources and sync watermarks",
        handler: () =>
          self.memory.vault.listSources().map((s) => ({
            id: s.id,
            connectorKind: s.connectorKind,
            domain: s.domain,
            defaultPrivacyTier: s.defaultPrivacyTier,
            ...(s.lastSyncedAt ? { lastSyncedAt: s.lastSyncedAt } : {}),
            status: s.status,
          })),
      },
      {
        name: "stats",
        signature:
          "stats(): { totalItems: number; totalChunks: number; totalEmbeddings: number; totalBytes: number; byDomain: Record<string, number>; byPrivacyTier: Record<string, number> }",
        description: "Return metadata-only Personal Vault counts (safe for cloud models)",
        handler: () => {
          const st = self.memory.vault.getStats();
          return {
            totalItems: st.totalItems,
            totalChunks: st.totalChunks,
            totalEmbeddings: st.totalEmbeddings,
            totalBytes: st.totalBytes,
            byDomain: st.byDomain,
            byPrivacyTier: st.byPrivacyTier,
          };
        },
      },
    ],
  });

  registry.registerNamespace({
    namespace: "items",
    description:
      "Persistent project Item spaces (goal, living context.md, imported materials, and verified task deliveries).",
    methods: [
      {
        name: "list",
        signature:
          "list(status?: 'todo' | 'in_progress' | 'completed' | 'archived'): Array<{ slug: string; title: string; goal: string; status: string; deliveriesCount: number; updatedAt: string }>",
        description: "List persistent project Items",
        handler: (status?: unknown) => {
          const st =
            status === "todo" ||
            status === "in_progress" ||
            status === "completed" ||
            status === "archived"
              ? (status as ProjectItemStatus)
              : undefined;
          return self.memory.items.listItems({ status: st }).map((item) => ({
            slug: item.slug,
            title: item.title,
            goal: item.goal,
            status: item.status,
            deliveriesCount: item.deliveries.length,
            updatedAt: item.updatedAt,
          }));
        },
      },
      {
        name: "get",
        signature:
          "get(slug: string): { slug: string; title: string; goal: string; status: string; workspacePath?: string; contextMd: string; materials: unknown[]; deliveries: unknown[] } | null",
        description: "Get full project Item details including living context.md and deliveries",
        handler: (slug: unknown) => {
          const item = self.memory.items.getItem(String(slug ?? ""));
          if (!item) {
            return null;
          }
          return {
            slug: item.slug,
            title: item.title,
            goal: item.goal,
            status: item.status,
            ...(item.workspacePath ? { workspacePath: item.workspacePath } : {}),
            contextMd: item.contextMd,
            materials: item.materials,
            deliveries: item.deliveries,
          };
        },
      },
    ],
  });

  return registry;
}

export async function runCodeToolExecute(
  self: ThinRouter,
  code: string,
) {
  const maxProvenancePerCall = 20;
  let addedProvenance = 0;
  const seenProvenance = new Set<string>();
  const pushBoundedProvenance = (items: readonly MemoryProvenance[]): void => {
    for (const item of items) {
      if (addedProvenance >= maxProvenancePerCall) {
        return;
      }
      const key = `${item.layer}:${item.refId}`;
      if (seenProvenance.has(key)) {
        continue;
      }
      seenProvenance.add(key);
      self.turnProvenance.push(item);
      addedProvenance += 1;
    }
  };

  const bindings: PtcToolBindings = {
    ...self.createPtcReadBindings(),
    discover: (query?: unknown) =>
      self.ptcRegistry.discover(typeof query === "string" ? query : undefined),
  };

  const prevSink = self.ptcProvenanceSink;
  self.ptcProvenanceSink = pushBoundedProvenance;
  try {
    const result = await self.ptcSessions.runInSession(self.sessionId, code, bindings, {
      ...self.ptcOptions,
      namespaceRegistry: self.ptcRegistry,
    });
    return makeCompactToolJsonResult(result);
  } finally {
    self.ptcProvenanceSink = prevSink;
  }
}
