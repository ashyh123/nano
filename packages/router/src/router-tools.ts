import { randomUUID } from "node:crypto";
import { Type } from "@mariozechner/pi-ai";
import { defineTool, type ToolDefinition } from "@mariozechner/pi-coding-agent";
import { MemoryWriteBoundError } from "@pa/memory";
import { MemoryProvenanceSchema, parseAgentRef, type WorkerKind } from "@pa/protocol";
import type { TaskRecord } from "@pa/supervisor";
import {
  INSPECT_COOLDOWN_MS,
  LIST_WORKTREES_MAX_ITEMS,
  WORKER_CALLBACK_TOOL_NAMES,
} from "./completion-report.js";
import {
  buildLedgerSessionSnippet,
  capLedgerDrilldownPayload,
  makeCompactToolJsonResult,
} from "./router-tool-results.js";
import type { ThinRouter } from "./router.js";
import { buildInspectDrilldownQuery, inspectFingerprint } from "./worker-callback-prompt.js";
import { buildWorkerTaskSpecFromParams, DISPATCH_WORKER_PARAMS_SCHEMA } from "./worker-dispatch.js";

export function createRouterTools(
  self: ThinRouter,
): ToolDefinition[] {
  const memoryRecallTool = defineTool({
    name: "memory_recall",
    label: "Memory Recall",
    description: "Recall L1 slots, topics, and narratives.",
    parameters: Type.Object({
      query: Type.String({ description: "Query or '*' for recent" }),
      limit: Type.Optional(Type.Number()),
      slotPrefix: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, params) => {
      self.turnUsedMemoryRecall = true;
      const result = await self.memory.l1.recallHybrid(params.query, {
        limit: params.limit,
        slotPrefix: params.slotPrefix,
      });
      self.turnProvenance.push(...result.provenance);
      // Keep provenance in `details` for card rendering while omitting duplicate array from LLM text.
      return makeCompactToolJsonResult(
        {
          slots: result.slots,
          topics: result.topics,
          narratives: result.narratives,
        },
        {
          slots: result.slots,
          topics: result.topics,
          narratives: result.narratives,
          provenance: result.provenance,
        },
      );
    },
  });

  const memoryWriteTool = defineTool({
    name: "memory_write",
    label: "Memory Write",
    description:
      'Write L1 memory (kind: slot|narrative). ONLY on explicit "记住..."/"remember...".',
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("slot"), Type.Literal("narrative")]),
      key: Type.Optional(Type.String({ description: "For slot" })),
      value: Type.Optional(Type.String({ description: "For slot" })),
      content: Type.Optional(Type.String({ description: "For narrative" })),
      tags: Type.Optional(Type.Array(Type.String())),
      importance: Type.Optional(Type.Number()),
      source: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, params) => {
      if (params.kind === "slot") {
        if (
          typeof params.key !== "string" ||
          params.key.length === 0 ||
          typeof params.value !== "string"
        ) {
          return makeCompactToolJsonResult({
            error: "INVALID_PARAMS",
            message: "kind='slot' requires key and value",
          });
        }
      } else if (params.kind === "narrative") {
        if (typeof params.content !== "string" || params.content.length === 0) {
          return makeCompactToolJsonResult({
            error: "INVALID_PARAMS",
            message: "kind='narrative' requires content",
          });
        }
      } else {
        return makeCompactToolJsonResult({
          error: "INVALID_PARAMS",
          message: "kind must be 'slot' or 'narrative'",
        });
      }

      try {
        if (self.writeBudgetTracker.remaining() <= 0) {
          throw new MemoryWriteBoundError(
            "WRITE_BUDGET_EXCEEDED",
            `Online memory write budget exceeded (${self.writeBudgetTracker.count() + 1}/${self.writeBudgetTracker.maxOnlineWritesPerTurn} writes this turn)`,
            {
              bytes: self.writeBudgetTracker.count() + 1,
              maxBytes: self.writeBudgetTracker.maxOnlineWritesPerTurn,
            },
          );
        }
        if (params.kind === "slot") {
          const slot = self.memory.l1.slots.setSlot(
            params.key as string,
            params.value as string,
            params.source ?? "router",
          );
          self.writeBudgetTracker.consume(1);
          void self.memory.l1.indexSlot(slot).catch(() => {});
          self.turnProvenance.push(
            MemoryProvenanceSchema.parse({
              layer: "L1_SLOT",
              refId: slot.key,
              label: `${slot.key}=${slot.value}`,
              timestamp: slot.updatedAt,
            }),
          );
          return makeCompactToolJsonResult(slot);
        }
        const result = await self.memory.l1.appendNarrativeSmart(
          params.content as string,
          params.tags,
          params.importance,
        );
        self.writeBudgetTracker.consume(1);
        self.turnProvenance.push(
          MemoryProvenanceSchema.parse({
            layer: "L1_NARRATIVE",
            refId: result.entry.id,
            label: result.entry.content.slice(0, 80),
            timestamp: result.entry.createdAt,
          }),
        );
        return makeCompactToolJsonResult({
          ...result.entry,
          action: result.action,
          ...(result.mergedFromId ? { mergedFromId: result.mergedFromId } : {}),
          ...(result.similarity !== undefined
            ? { similarity: Number(result.similarity.toFixed(4)) }
            : {}),
          ...(result.potentialConflicts.length > 0
            ? { potentialConflicts: result.potentialConflicts }
            : {}),
        });
      } catch (err) {
        if (err instanceof MemoryWriteBoundError) {
          const payload = {
            error: "MEMORY_WRITE_BOUND",
            code: err.code,
            message: err.message,
            bytes: err.bytes,
            maxBytes: err.maxBytes,
            remainingWritesThisTurn: self.writeBudgetTracker.remaining(),
          };
          return makeCompactToolJsonResult(payload);
        }
        throw err;
      }
    },
  });

  const dreamStatusTool = defineTool({
    name: "dream_status",
    label: "Dream Status",
    description:
      "Inspect Dreaming status, latest diff, pending L0 proposals, and pending refresh flag.",
    parameters: Type.Object({}),
    execute: async () => {
      const status = self.memory.dream.getStatus();
      const latestDiff = self.memory.dream.getLatestDiff();
      const pendingL0Proposals = self.memory.dream.listPendingL0Proposals();
      return makeCompactToolJsonResult({
        status,
        latestDiff,
        pendingL0Proposals,
        pendingMemoryRefresh: self.pendingMemoryRefresh,
      });
    },
  });

  const obeliskSearchTool = defineTool({
    name: "obelisk_search",
    label: "Obelisk Search",
    description: "Search Obelisk archive with L3 fallback.",
    parameters: Type.Object({
      query: Type.String(),
      limit: Type.Optional(Type.Number()),
    }),
    execute: async (_toolCallId, params) => {
      const result = await self.memory.obelisk.search(params.query, params.limit);
      self.turnProvenance.push(...result.provenance);
      return makeCompactToolJsonResult(result);
    },
  });

  const ledgerTool = defineTool({
    name: "ledger",
    label: "Ledger",
    description: "Query archived L3 sessions (action: search|drilldown).",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("search"), Type.Literal("drilldown")]),
      query: Type.Optional(Type.String({ description: "FTS5 query (''/'*' for recent)" })),
      limit: Type.Optional(Type.Number()),
      sessionId: Type.Optional(Type.String({ description: "For drilldown" })),
    }),
    execute: async (_toolCallId, params) => {
      if (params.action === "search") {
        const sessions = self.memory.l3.searchSessions(params.query ?? "", params.limit);
        for (const s of sessions) {
          self.turnProvenance.push(
            MemoryProvenanceSchema.parse({
              layer: "L3_LEDGER",
              refId: s.id,
              label: s.summary ?? s.id,
              timestamp: s.createdAt,
            }),
          );
        }
        const compactSessions = sessions.map((s) => ({
          id: s.id,
          channel: s.channel,
          summary: s.summary,
          snippet: buildLedgerSessionSnippet(s.summary, s.transcriptJsonl),
          createdAt: s.createdAt,
        }));
        return makeCompactToolJsonResult(compactSessions);
      }
      if (params.action === "drilldown") {
        if (typeof params.sessionId !== "string" || params.sessionId.length === 0) {
          return makeCompactToolJsonResult({
            error: "INVALID_PARAMS",
            message: "action='drilldown' requires sessionId",
          });
        }
        const session = self.memory.l3.drilldown(params.sessionId);
        if (session) {
          self.turnProvenance.push(
            MemoryProvenanceSchema.parse({
              layer: "L3_LEDGER",
              refId: session.id,
              label: session.summary ?? session.id,
              timestamp: session.createdAt,
            }),
          );
        }
        return makeCompactToolJsonResult(capLedgerDrilldownPayload(session));
      }
      return makeCompactToolJsonResult({
        error: "INVALID_PARAMS",
        message: "action must be 'search' or 'drilldown'",
      });
    },
  });

  const dispatchWorkerTool = defineTool({
    name: "dispatch_worker",
    label: "Dispatch Worker",
    description:
      "Dispatch async worker via TaskSupervisor. headless: literal shell cmd only; herdr: default auto (agy -> codex -> devin, tern). NEVER kill/restart pa-daemon.",
    parameters: DISPATCH_WORKER_PARAMS_SCHEMA,
    execute: async (_toolCallId, params) => {
      if (!self.supervisor) {
        throw new Error("TaskSupervisor is not configured on ThinRouter");
      }
      const taskId = params.taskId ?? `task-${randomUUID().slice(0, 8)}`;
      const workerKind = params.workerKind as WorkerKind;
      const safety = self.checkDispatchSafety({
        taskId,
        workerKind,
        herdrAgent: params.herdrAgent,
        goal: params.goal,
        instructions: params.instructions,
        command: params.command,
        args: params.args,
        inTurn: true,
      });
      if (!safety.ok) {
        return makeCompactToolJsonResult(
          safety.error === "SELF_TERMINATION_BLOCKED"
            ? {
                error: safety.error,
                taskId: safety.taskId,
                workerKind: safety.workerKind,
                reason: safety.reason,
                message: safety.message,
              }
            : {
                error: safety.error,
                workerKind: safety.workerKind,
                taskId: safety.taskId,
                failures: safety.failures,
                retryAfterMs: safety.retryAfterMs,
                message: safety.message,
              },
        );
      }
      const spec = buildWorkerTaskSpecFromParams(taskId, {
        ...params,
        workerKind,
        herdrAgent: params.herdrAgent,
      });
      const routingEntry = self.memory.routing.record({
        sessionId: self.sessionId,
        channel: self.channel,
        promptSummary: spec.goal,
        routeType: "worker_dispatch",
        workerKind,
        taskId: spec.taskId,
        reason: `dispatch_worker:${workerKind}:${spec.goal.slice(0, 80)}`,
        outcome: "pending",
      });
      self.turnDispatchedRecordIds.push(routingEntry.id);
      self.dispatchRecordIdByTaskId.set(spec.taskId, routingEntry.id);

      let record: TaskRecord;
      try {
        record = await self.supervisor.dispatch(spec);
      } catch (err) {
        self.memory.routing.updateOutcome(routingEntry.id, {
          outcome: "failed",
          reason: err instanceof Error ? err.message : "dispatch_failed",
        });
        self.dispatchRecordIdByTaskId.delete(spec.taskId);
        throw err;
      }
      if (record.taskId !== spec.taskId) {
        self.dispatchRecordIdByTaskId.delete(spec.taskId);
        self.dispatchRecordIdByTaskId.set(record.taskId, routingEntry.id);
        self.memory.routing.updateOutcome(routingEntry.id, {
          outcome: "pending",
          taskId: record.taskId,
        });
      }
      const dispatchedSpec =
        record.taskId !== spec.taskId ? { ...spec, taskId: record.taskId } : spec;
      self.onTaskDispatched?.(record, dispatchedSpec, self.asyncDeliveryEpoch);
      self.turnDispatchedTaskIds.push(record.taskId);
      self.turnDispatchedGoals.set(record.taskId, spec.goal);
      return makeCompactToolJsonResult({
        ...record,
        nextStep:
          "Task dispatched asynchronously. End this turn now and reply to the user. Do NOT call inspect_worker to wait — completion is pushed automatically.",
      });
    },
  });

  const dispatchBatchTool = defineTool({
    name: "dispatch_batch",
    label: "Dispatch Batch",
    description:
      "Dispatch 1..20 parallel workers as a wave (wakeMode: all|each, default all; herdr uses tern).",
    parameters: Type.Object({
      goal: Type.Optional(Type.String()),
      wakeMode: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("each")])),
      tasks: Type.Array(DISPATCH_WORKER_PARAMS_SCHEMA, {
        minItems: 1,
        maxItems: 20,
      }),
    }),
    execute: async (_toolCallId, params) => {
      const result = await self.dispatchBatch(
        {
          goal: params.goal,
          wakeMode: params.wakeMode,
          tasks: params.tasks.map((t) => ({
            ...t,
            workerKind: t.workerKind as WorkerKind,
            herdrAgent: t.herdrAgent,
          })),
        },
        { inTurn: true },
      );
      return makeCompactToolJsonResult({
        ...(result.waveId ? { waveId: result.waveId } : {}),
        wakeMode: result.wakeMode,
        taskIds: result.taskIds,
        records: result.records,
        rejected: result.rejected,
        confirmation: result.confirmation,
        ...(result.taskIds.length === 0 ? { error: "ALL_TASKS_REJECTED" } : {}),
        nextStep:
          result.taskIds.length > 0
            ? "Batch wave dispatched asynchronously. End this turn now and reply to the user. Do NOT call inspect_worker to wait — completion is pushed automatically."
            : "All tasks in the batch were rejected before dispatch. Inform the user clearly.",
      });
    },
  });

  const resumeBlockedTaskTool = defineTool({
    name: "resume_blocked_task",
    label: "Resume Blocked Task",
    description: "Resume a blocked worker task.",
    parameters: Type.Object({
      taskId: Type.String(),
      payload: Type.Optional(Type.Unknown()),
    }),
    execute: async (_toolCallId, params) => {
      if (!self.supervisor) {
        throw new Error("TaskSupervisor is not configured on ThinRouter");
      }
      const taskId = parseAgentRef(params.taskId);
      const taskBefore = self.supervisor.getTask(taskId);
      try {
        self.supervisor.resumeTask(taskId, params.payload);
      } catch (err) {
        self.memory.routing.record({
          sessionId: self.sessionId,
          channel: self.channel,
          promptSummary: taskBefore?.goal ?? `Resume ${taskId}`,
          routeType: "blocked_resume",
          workerKind: taskBefore?.workerKind,
          reason: `resume_blocked_task:${taskId}:${err instanceof Error ? err.message : "failed"}`,
          outcome: "failed",
        });
        throw err;
      }
      const task = self.supervisor.getTask(taskId) ?? taskBefore;
      self.memory.routing.record({
        sessionId: self.sessionId,
        channel: self.channel,
        promptSummary: task?.goal ?? `Resume ${taskId}`,
        routeType: "blocked_resume",
        workerKind: task?.workerKind,
        reason: `resume_blocked_task:${taskId}`,
        outcome: "completed",
      });
      return makeCompactToolJsonResult(task ?? { taskId, resumed: true });
    },
  });

  const messageWorkerTool = defineTool({
    name: "message_worker",
    label: "Message Worker",
    description: "Send steer/followup message to a worker (answers need_input).",
    parameters: Type.Object({
      taskId: Type.String(),
      text: Type.String(),
      mode: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followup")])),
    }),
    execute: async (_toolCallId, params) => {
      if (!self.supervisor) {
        throw new Error("TaskSupervisor is not configured on ThinRouter");
      }
      const taskId = parseAgentRef(params.taskId);
      const message = await self.supervisor.sendMessage(
        taskId,
        params.text,
        params.mode ?? "steer",
      );
      return makeCompactToolJsonResult(message);
    },
  });

  const inspectWorkerTool = defineTool({
    name: "inspect_worker",
    label: "Inspect Worker",
    description:
      "Inspect worker status/output (<=2KB). Supports tailLines, head, range, or grep.",
    parameters: Type.Object({
      taskId: Type.String(),
      tailLines: Type.Optional(Type.Number({ description: "Default 30" })),
      head: Type.Optional(Type.Number()),
      range: Type.Optional(
        Type.Object({
          startLine: Type.Number(),
          endLine: Type.Number(),
        }),
      ),
      grep: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, params) => {
      if (!self.supervisor) {
        throw new Error("TaskSupervisor is not configured on ThinRouter");
      }
      const taskId = parseAgentRef(params.taskId);
      const now = Date.now();
      const drilldown = buildInspectDrilldownQuery(params);
      const stateKey = drilldown.explicit ? `${taskId}:${drilldown.queryKey}` : taskId;
      const prior = self.inspectState.get(stateKey);

      // Layer 1: second identical inspect_worker call for the same taskId/query within one turn.
      if (prior && prior.lastTurn === self.turnCounter) {
        return makeCompactToolJsonResult({
          taskId,
          throttled: true,
          reason: "already_inspected_this_turn",
          message:
            "Already inspected this task in this turn. Reply concisely and wait for the automatic completion push.",
        });
      }

      // Bound distinct explicit drilldowns per task within a single turn to protect Thin Router context.
      if (drilldown.explicit) {
        const turnTracker = self.drilldownCountByTurn.get(taskId);
        const currentCount =
          turnTracker && turnTracker.turn === self.turnCounter ? turnTracker.count : 0;
        if (currentCount >= 3) {
          return makeCompactToolJsonResult({
            taskId,
            throttled: true,
            reason: "drilldown_turn_limit",
            message:
              "Reached max 3 drilldown queries for this task in one turn. Summarize current findings concisely.",
          });
        }
      }

      // Layer 2: cooldown window (< 30s since last identical inspection).
      if (prior && now - prior.lastAt < INSPECT_COOLDOWN_MS) {
        return makeCompactToolJsonResult({
          taskId,
          throttled: true,
          reason: "cooldown",
          retryAfterMs: INSPECT_COOLDOWN_MS - (now - prior.lastAt),
          message:
            "Inspect cooldown active for this task. Wait for the automatic completion push instead of polling.",
        });
      }

      const snapshot = await self.supervisor.inspectTask(taskId, drilldown.arg);

      if (drilldown.explicit) {
        const turnTracker = self.drilldownCountByTurn.get(taskId);
        const nextCount =
          turnTracker && turnTracker.turn === self.turnCounter ? turnTracker.count + 1 : 1;
        self.drilldownCountByTurn.set(taskId, { turn: self.turnCounter, count: nextCount });
      }

      // Layer 3: content fingerprint change detection — omit duplicate outputTail.
      const fingerprint = inspectFingerprint(snapshot, drilldown.queryKey);
      if (prior && prior.lastFingerprint === fingerprint) {
        self.inspectState.set(stateKey, {
          lastTurn: self.turnCounter,
          lastAt: now,
          lastFingerprint: fingerprint,
        });
        return makeCompactToolJsonResult({
          taskId: snapshot.taskId,
          status: snapshot.status,
          unchanged: true,
          recentEventCount: snapshot.recentEvents.length,
          recentMessageCount: snapshot.recentMessages.length,
          truncated: snapshot.truncated,
          message:
            "No new output since the last inspection. Reply concisely and wait for the automatic completion push.",
        });
      }

      self.inspectState.set(stateKey, {
        lastTurn: self.turnCounter,
        lastAt: now,
        lastFingerprint: fingerprint,
      });
      return makeCompactToolJsonResult(snapshot);
    },
  });

  const worktreeTool = defineTool({
    name: "worktree",
    label: "Worktree",
    description: "Manage worker git worktrees (action: list|merge|discard).",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("merge"), Type.Literal("discard")]),
      repoRoot: Type.Optional(Type.String({ description: "For list" })),
      taskId: Type.Optional(Type.String({ description: "For merge/discard" })),
      strategy: Type.Optional(
        Type.Union([Type.Literal("squash"), Type.Literal("ff-only"), Type.Literal("merge")]),
      ),
      cleanup: Type.Optional(Type.Boolean()),
      force: Type.Optional(Type.Boolean()),
    }),
    execute: async (_toolCallId, params) => {
      if (self.inWorkerCallback && params.action !== "list") {
        return makeCompactToolJsonResult({
          error: "CALLBACK_READ_ONLY",
          message: "Only action='list' is allowed during worker callbacks",
        });
      }
      if (!self.supervisor) {
        throw new Error("TaskSupervisor is not configured on ThinRouter");
      }
      if (params.action === "list") {
        const all = await self.supervisor.listWorktrees(params.repoRoot);
        const worktrees = all.slice(0, LIST_WORKTREES_MAX_ITEMS).map((wt) => ({
          ...(wt.taskId ? { taskId: wt.taskId } : {}),
          repoRoot: wt.repoRoot,
          worktreePath: wt.worktreePath,
          ...(wt.branch ? { branch: wt.branch } : {}),
          state: wt.state,
          dirty: wt.dirty,
          aheadCount: wt.aheadCount,
          changedFilesCount: wt.changedFilesCount,
        }));
        return makeCompactToolJsonResult({
          total: all.length,
          truncated: all.length > worktrees.length,
          worktrees,
        });
      }
      if (params.action === "merge" || params.action === "discard") {
        if (typeof params.taskId !== "string" || params.taskId.trim().length === 0) {
          return makeCompactToolJsonResult({
            error: "INVALID_PARAMS",
            message: `action='${params.action}' requires taskId`,
          });
        }
        const taskId = parseAgentRef(params.taskId);
        if (params.action === "merge") {
          const result = await self.supervisor.mergeWorktree(taskId, {
            ...(params.strategy !== undefined ? { strategy: params.strategy } : {}),
            ...(params.cleanup !== undefined ? { cleanup: params.cleanup } : {}),
          });
          return makeCompactToolJsonResult(result);
        }
        const result = await self.supervisor.discardWorktree(taskId, {
          ...(params.force !== undefined ? { force: params.force } : {}),
        });
        return makeCompactToolJsonResult(result);
      }
      return makeCompactToolJsonResult({
        error: "INVALID_PARAMS",
        message: "action must be 'list', 'merge', or 'discard'",
      });
    },
  });

  const tools: ToolDefinition[] = [
    memoryRecallTool,
    memoryWriteTool,
    dreamStatusTool,
    obeliskSearchTool,
    ledgerTool,
    dispatchWorkerTool,
    dispatchBatchTool,
    resumeBlockedTaskTool,
    messageWorkerTool,
    inspectWorkerTool,
    worktreeTool,
  ];

  if (self.reminders) {
    const reminders = self.reminders;

    const reminderTool = defineTool({
      name: "reminder",
      label: "Reminder",
      description: "Manage macOS reminders (action: schedule|list|cancel).",
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("schedule"),
          Type.Literal("list"),
          Type.Literal("cancel"),
        ]),
        when: Type.Optional(
          Type.String({
            description: "10m|18:30|YYYY-MM-DD HH:MM|once:<ISO>|daily:HH:MM|every:15m|cron",
          }),
        ),
        message: Type.Optional(Type.String()),
        title: Type.Optional(Type.String()),
        name: Type.Optional(Type.String()),
        delivery: Type.Optional(
          Type.Union([Type.Literal("popup"), Type.Literal("notification"), Type.Literal("both")]),
        ),
        snoozeMinutes: Type.Optional(Type.Number()),
        syncFeishu: Type.Optional(Type.Boolean()),
        sound: Type.Optional(Type.String()),
        includeDisabled: Type.Optional(Type.Boolean()),
        idOrName: Type.Optional(Type.String()),
      }),
      execute: async (_toolCallId, params) => {
        if (params.action === "schedule") {
          if (
            typeof params.when !== "string" ||
            params.when.trim().length === 0 ||
            typeof params.message !== "string" ||
            params.message.length === 0
          ) {
            return makeCompactToolJsonResult({
              error: "INVALID_PARAMS",
              message: "action='schedule' requires when and message",
            });
          }
          try {
            const reminder = reminders.createReminder({
              when: params.when,
              message: params.message,
              ...(params.title !== undefined ? { title: params.title } : {}),
              ...(params.name !== undefined ? { name: params.name } : {}),
              ...(params.delivery !== undefined ? { delivery: params.delivery } : {}),
              ...(params.snoozeMinutes !== undefined
                ? { snoozeMinutes: params.snoozeMinutes }
                : {}),
              ...(params.syncFeishu !== undefined ? { syncFeishu: params.syncFeishu } : {}),
              ...(params.sound !== undefined ? { sound: params.sound } : {}),
            });
            return makeCompactToolJsonResult(reminder);
          } catch (err) {
            return makeCompactToolJsonResult({
              error: "REMINDER_ERROR",
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (params.action === "list") {
          return makeCompactToolJsonResult({
            reminders: reminders.listReminders({ includeDisabled: params.includeDisabled }),
          });
        }
        if (params.action === "cancel") {
          if (typeof params.idOrName !== "string" || params.idOrName.trim().length === 0) {
            return makeCompactToolJsonResult({
              error: "INVALID_PARAMS",
              message: "action='cancel' requires idOrName",
            });
          }
          const reminder = reminders.cancelReminder(params.idOrName);
          if (!reminder) {
            return makeCompactToolJsonResult({
              cancelled: false,
              error: `Reminder not found: ${params.idOrName}`,
            });
          }
          return makeCompactToolJsonResult({ cancelled: true, reminder });
        }
        return makeCompactToolJsonResult({
          error: "INVALID_PARAMS",
          message: "action must be 'schedule', 'list', or 'cancel'",
        });
      },
    });

    tools.push(reminderTool);
  }

  if (self.enablePtc) {
    const runCodeTool = defineTool({
      name: "run_code",
      label: "Run Code (PTC Sandbox)",
      description: [
        "Run persistent JS in QuickJS WASM sandbox (globalThis.$state persists; JSON <=4KB).",
        "Flat: memory_recall, graph_query(name,{asOf?,hops?}), obelisk_search, ledger_search/drilldown/failures/file_trails, tasks_list/inspect, worktrees_list, reminders_list.",
        "Progressive: discover(query?) -> .d.ts; use(ns) -> memory|graph|ledger|tasks|reminders.",
      ].join("\n"),
      parameters: Type.Object({
        code: Type.String({
          description: "Async JS body using await tools.<name>(...) returning JSON summary.",
        }),
      }),
      execute: async (_toolCallId, params) => self.runCodeToolExecute(params.code),
    });
    tools.push(runCodeTool);
  }

  const allowedCallbackTools = [...WORKER_CALLBACK_TOOL_NAMES];
  return tools.map((tool) => {
    const originalExecute = tool.execute;
    return {
      ...tool,
      execute: async (...args: Parameters<ToolDefinition["execute"]>) => {
        if (self.inWorkerCallback && !WORKER_CALLBACK_TOOL_NAMES.has(tool.name)) {
          return makeCompactToolJsonResult({
            error: "tool_disabled_during_worker_callback",
            allowedTools: allowedCallbackTools,
          });
        }
        const limitCheck = self.calm.checkToolCallLimit(self.turnToolCalls + 1);
        if (limitCheck.exceeded) {
          return makeCompactToolJsonResult({
            error: "max_tool_calls_per_turn_exceeded",
            limit: limitCheck.limit,
          });
        }
        self.turnToolCalls += 1;
        return originalExecute.apply(tool, args);
      },
    };
  });
}
