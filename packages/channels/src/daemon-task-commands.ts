import { randomUUID } from "node:crypto";
import { LayeredCardSchema, parseAgentRef } from "@pa/protocol";
import type { DaemonContext, InboundCommand } from "./daemon-context.js";
import { recordEvalFeedbackSafe } from "./eval-feedback.js";
import { makeSystemCard } from "./formatter.js";
import { formatInspectBody } from "./task-format.js";

export async function handleTaskCommand(
  ctx: DaemonContext,
  command: InboundCommand,
): Promise<boolean> {
  const { line, sendReply, sessionKey } = command;
  const { log, memory, supervisor } = ctx;

  if (line.startsWith("/approve ") || line.startsWith("/deny ")) {
    const isApprove = line.startsWith("/approve ");
    const taskId = parseAgentRef(line.slice(isApprove ? "/approve ".length : "/deny ".length));
    if (!taskId) {
      await sendReply(
        makeSystemCard("Usage", isApprove ? "/approve <taskId>" : "/deny <taskId>"),
      );
      return true;
    }
    try {
      supervisor.resumeTask(taskId, { approved: isApprove });
      if (!isApprove) {
        recordEvalFeedbackSafe(
          memory,
          {
            category: "worker_first_pass",
            signalType: "approval_denied",
            sourceSessionId: sessionKey,
            input: `Denied blocked task ${taskId}`,
          },
          log,
        );
      }
      await sendReply(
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
      await sendReply(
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
      await sendReply(makeSystemCard("Usage", "/resume <taskId> [answer...]"));
      return true;
    }
    try {
      if (answer.length > 0) {
        supervisor.resumeTask(taskId, { answer });
      } else {
        supervisor.resumeTask(taskId);
      }
      await sendReply(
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
      await sendReply(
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
      await sendReply(makeSystemCard("Usage", "/msg <taskId> <text>"));
      return true;
    }
    try {
      await supervisor.sendMessage(taskId, text, "steer");
      const taskStatus = supervisor.getTask(taskId)?.status;
      await sendReply(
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
      await sendReply(
        makeSystemCard("Message Failed", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  if (line === "/inspect" || line.startsWith("/inspect ")) {
    const taskId = parseAgentRef(line.slice("/inspect".length));
    if (!taskId) {
      await sendReply(makeSystemCard("Usage", "/inspect <taskId>"));
      return true;
    }
    try {
      const snapshot = await supervisor.inspectTask(taskId);
      await sendReply(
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
      await sendReply(
        makeSystemCard("Inspect Failed", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  return false;
}
