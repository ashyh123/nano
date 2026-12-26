import { randomUUID } from "node:crypto";
import {
  LayeredCardSchema,
  type MemoryProvenance,
  MemoryProvenanceSchema,
  parseAgentRef,
  type WorkerTaskSpec,
} from "@pa/protocol";
import type { CliContext } from "./cli-context.js";
import { recordEvalFeedbackSafe } from "./eval-feedback.js";
import { makeSystemCard } from "./formatter.js";
import { formatInspectBody, formatTasksBody } from "./task-format.js";

export async function handleCliTaskCommand(
  ctx: CliContext,
  line: string,
): Promise<boolean> {
  const { channel, memory, router, supervisor } = ctx;

  if (line === "/tasks") {
    await channel.sendCard(
      LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: "Supervisor Tasks",
        body: formatTasksBody(supervisor),
        provenance: [],
        createdAt: new Date().toISOString(),
      }),
    );
    return true;
  }

  if (line === "/new") {
    await router.newSession();
    await channel.sendCard(
      makeSystemCard("New Session", "Started a fresh persistent Router session."),
    );
    return true;
  }

  if (line === "/compact") {
    const compacted = await router.triggerAutoCompaction();
    if (!compacted) {
      await channel.sendCard(
        makeSystemCard("Compaction Skipped", "No active Pi session to compact yet."),
      );
    }
    return true;
  }

  if (line.startsWith("/approve ") || line.startsWith("/deny ")) {
    const isApprove = line.startsWith("/approve ");
    const taskId = parseAgentRef(line.slice(isApprove ? "/approve ".length : "/deny ".length));
    if (!taskId) {
      await channel.sendCard(
        makeSystemCard("Usage", isApprove ? "/approve <taskId>" : "/deny <taskId>"),
      );
      return true;
    }
    try {
      supervisor.resumeTask(taskId, { approved: isApprove });
      if (!isApprove) {
        recordEvalFeedbackSafe(memory, {
          category: "worker_first_pass",
          signalType: "approval_denied",
          input: `Denied blocked task ${taskId}`,
        });
      }
      await channel.sendCard(
        LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: isApprove ? "Task Approved" : "Task Denied",
          body: `${isApprove ? "Approved" : "Denied"} blocked task ${taskId}.`,
          taskId,
          status: "running",
          provenance: [],
          createdAt: new Date().toISOString(),
        }),
      );
    } catch (err) {
      await channel.sendCard(
        makeSystemCard(
          isApprove ? "Approve Failed" : "Deny Failed",
          err instanceof Error ? err.message : String(err),
        ),
      );
    }
    return true;
  }

  if (line === "/resume" || line.startsWith("/resume ")) {
    const rest = line.slice("/resume".length).trim();
    const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(rest);
    const taskId = parseAgentRef(match?.[1] ?? "");
    const answer = match?.[2]?.trim() ?? "";
    if (!taskId) {
      await channel.sendCard(makeSystemCard("Usage", "/resume <taskId> [answer...]"));
      return true;
    }
    try {
      if (answer.length > 0) {
        supervisor.resumeTask(taskId, { answer });
      } else {
        supervisor.resumeTask(taskId);
      }
      await channel.sendCard(
        LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: "Task Resumed",
          body:
            answer.length > 0
              ? `Resumed blocked task ${taskId} with answer: ${answer}`
              : `Resumed blocked task ${taskId}.`,
          taskId,
          status: "running",
          provenance: [],
          createdAt: new Date().toISOString(),
        }),
      );
    } catch (err) {
      await channel.sendCard(
        makeSystemCard("Resume Failed", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  if (line === "/msg" || line.startsWith("/msg ")) {
    const rest = line.slice("/msg".length).trim();
    const match = /^(\S+)\s+([\s\S]+)$/.exec(rest);
    const taskId = parseAgentRef(match?.[1] ?? "");
    const text = match?.[2]?.trim() ?? "";
    if (!taskId || !text) {
      await channel.sendCard(makeSystemCard("Usage", "/msg <taskId> <text>"));
      return true;
    }
    try {
      await supervisor.sendMessage(taskId, text, "steer");
      const taskStatus = supervisor.getTask(taskId)?.status;
      await channel.sendCard(
        LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: "Message Sent to Worker",
          body: `Sent steer message to ${taskId}: ${text}`,
          taskId,
          ...(taskStatus ? { status: taskStatus } : {}),
          provenance: [],
          createdAt: new Date().toISOString(),
        }),
      );
    } catch (err) {
      await channel.sendCard(
        makeSystemCard("Message Failed", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  if (line === "/inspect" || line.startsWith("/inspect ")) {
    const taskId = parseAgentRef(line.slice("/inspect".length));
    if (!taskId) {
      await channel.sendCard(makeSystemCard("Usage", "/inspect <taskId>"));
      return true;
    }
    try {
      const snapshot = await supervisor.inspectTask(taskId);
      await channel.sendCard(
        LayeredCardSchema.parse({
          id: randomUUID(),
          kind: "task",
          title: `Task Snapshot (${snapshot.taskId})`,
          body: formatInspectBody(snapshot),
          taskId: snapshot.taskId,
          status: snapshot.status,
          provenance: [],
          createdAt: new Date().toISOString(),
        }),
      );
    } catch (err) {
      await channel.sendCard(
        makeSystemCard("Inspect Failed", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  return false;
}

export async function handleCliLookupCommand(
  ctx: CliContext,
  line: string,
): Promise<boolean> {
  const { channel, dispatchedSpecs, memory, router, sednaRunner } = ctx;

  if (line === "/sedna" || line.startsWith("/sedna ")) {
    const arg = line.slice("/sedna".length).trim();
    if (!arg) {
      try {
        const ctx = await sednaRunner.context();
        await channel.sendCard(
          makeSystemCard(
            "Sedna Context",
            ctx.stdout.trim() || ctx.stderr.trim() || "Sedna context retrieved.",
          ),
        );
      } catch (err) {
        await channel.sendCard(
          makeSystemCard("Sedna Unavailable", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    const taskId = `sedna-${randomUUID().slice(0, 8)}`;
    const spec: WorkerTaskSpec = {
      taskId,
      workerKind: "sedna",
      goal: arg,
      instructions: arg,
    };
    let record: Awaited<ReturnType<typeof router.dispatchTask>>;
    try {
      record = await router.dispatchTask(spec);
    } catch (err) {
      await channel.sendCard(
        makeSystemCard(
          "Worker Dispatch Blocked",
          err instanceof Error ? err.message : String(err),
        ),
      );
      return true;
    }
    dispatchedSpecs.set(record.taskId, { ...spec, taskId: record.taskId });
    await channel.sendCard(
      LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: "Sedna Task Dispatched",
        body: `Dispatched ${record.taskId}: ${arg}`,
        taskId: record.taskId,
        status: record.status,
        provenance: [],
        createdAt: new Date().toISOString(),
      }),
    );
    return true;
  }

  if (line.startsWith("/ledger")) {
    const query = line.slice("/ledger".length).trim() || "*";
    const sessions = memory.l3.searchSessions(query, 10);
    const body =
      sessions.length === 0
        ? `No L3 sessions matched "${query}".`
        : sessions
            .map((s) => `${s.id} (${s.createdAt}): ${s.summary ?? "(no summary)"}`)
            .join("\n");
    const provenance: MemoryProvenance[] = sessions.map((s) =>
      MemoryProvenanceSchema.parse({
        layer: "L3_LEDGER",
        refId: s.id,
        label: s.summary ?? s.id,
        timestamp: s.createdAt,
      }),
    );
    await channel.sendCard(
      LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "memory",
        title: "L3 Ledger Search",
        body,
        provenance,
        createdAt: new Date().toISOString(),
      }),
    );
    return true;
  }

  return false;
}
