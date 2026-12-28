import { randomUUID } from "node:crypto";
import { LayeredCardSchema } from "@pa/protocol";
import { hasConfiguredLlmKey } from "@pa/router";
import { parseCronAddArgs, parseDispatchArgs } from "./command-args.js";
import type { DaemonContext, InboundCommand, InboundContext } from "./daemon-context.js";
import { persistTaskReplyBinding } from "./durable-recovery.js";
import { makeSystemCard } from "./formatter.js";
import { runRemindCommand } from "./reminder-service.js";
import { formatCronJobsBody } from "./report-format.js";

export async function handleAdminCommand(
  ctx: DaemonContext,
  command: InboundCommand,
): Promise<boolean> {
  const { feishuTarget, line, reply, sendReply, sessionKey } = command;
  const {
    cronScheduler,
    dispatchedSpecs,
    getRouterEpoch,
    options,
    reminderService,
    repoRoot,
    router,
    runOnSessionQueue,
    supervisor,
    taskEpochs,
    taskFeishuTargets,
    taskReplyTargets,
    taskSessionKeys,
    waveSessionKeys,
  } = ctx;

  if (line === "/cron" || line.startsWith("/cron ")) {
    const arg = line.slice("/cron".length).trim();

    if (arg === "" || arg === "list") {
      await sendReply(makeSystemCard("Cron Jobs", formatCronJobsBody(cronScheduler)));
      return true;
    }

    if (arg.startsWith("add ")) {
      const parsed = parseCronAddArgs(arg.slice("add ".length));
      if (!parsed) {
        await sendReply(makeSystemCard("Usage", "/cron add <name> <expr> <prompt>"));
        return true;
      }
      try {
        const job = cronScheduler.addJob({
          name: parsed.name,
          scheduleExpr: parsed.expr,
          actionKind: "router_prompt",
          payload: { prompt: parsed.prompt },
        });
        await sendReply(
          makeSystemCard(
            "Cron Job Added",
            `Added ${job.name} (${job.scheduleExpr}), nextRunAt=${job.nextRunAt ?? "none"}`,
          ),
        );
      } catch (err) {
        await sendReply(
          makeSystemCard("Cron Add Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    if (arg.startsWith("del ")) {
      const name = arg.slice("del ".length).trim();
      if (!name) {
        await sendReply(makeSystemCard("Usage", "/cron del <name>"));
        return true;
      }
      const removed = cronScheduler.removeJob(name);
      await sendReply(
        makeSystemCard(
          removed ? "Cron Job Deleted" : "Cron Job Not Found",
          removed ? `Deleted cron job "${name}".` : `No cron job named "${name}".`,
        ),
      );
      return true;
    }

    await sendReply(
      makeSystemCard("Usage", "Usage: /cron [list | add <name> <expr> <prompt> | del <name>]"),
    );
    return true;
  }

  if (
    line === "/remind" ||
    line.startsWith("/remind ") ||
    line === "/reminders" ||
    line.startsWith("/reminders ")
  ) {
    await sendReply(await runRemindCommand(reminderService, line));
    return true;
  }

  if (line === "/dispatch" || line.startsWith("/dispatch ")) {
    const parsed = parseDispatchArgs(line.slice("/dispatch".length), process.cwd(), repoRoot);
    if (!parsed.ok) {
      await sendReply(makeSystemCard(parsed.title, parsed.message));
      return true;
    }
    if (
      parsed.spec.workerKind === "dreaming" &&
      !options.dreamGenerator &&
      !hasConfiguredLlmKey()
    ) {
      await sendReply(
        makeSystemCard(
          "No LLM API Key Configured",
          "Set DEEPSEEK_API_KEY (or another configured LLM key) to run Dream consolidation.",
        ),
      );
      return true;
    }
    let record: Awaited<ReturnType<typeof router.dispatchTask>>;
    let dispatchEpoch: number | undefined;
    try {
      const dispatchCtx: InboundContext = {
        reply,
        ...(feishuTarget ? { feishuTarget } : {}),
        boundTaskIds: new Set<string>(),
      };
      const dispatched = await runOnSessionQueue(
        sessionKey,
        dispatchCtx,
        async (sessionRouter) => {
          const dispatchedRecord = await sessionRouter.dispatchTask(parsed.spec);
          return {
            record: dispatchedRecord,
            epoch: getRouterEpoch(sessionRouter),
          };
        },
      );
      record = dispatched.record;
      dispatchEpoch = dispatched.epoch;
    } catch (err) {
      await sendReply(
        makeSystemCard(
          "Worker Dispatch Blocked",
          err instanceof Error ? err.message : String(err),
        ),
      );
      return true;
    }
    dispatchedSpecs.set(record.taskId, { ...parsed.spec, taskId: record.taskId });
    taskSessionKeys.set(record.taskId, sessionKey);
    taskReplyTargets.set(record.taskId, reply);
    if (feishuTarget) {
      taskFeishuTargets.set(record.taskId, feishuTarget);
      persistTaskReplyBinding(supervisor, record.taskId, feishuTarget, sessionKey);
    }
    const dispatchWaveId = parsed.spec.waveId ?? record.waveId;
    if (dispatchWaveId && !waveSessionKeys.has(dispatchWaveId)) {
      waveSessionKeys.set(dispatchWaveId, sessionKey);
    }
    if (dispatchEpoch !== undefined && !taskEpochs.has(record.taskId)) {
      taskEpochs.set(record.taskId, dispatchEpoch);
    }
    await sendReply(
      LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: "Worker Dispatched",
        body: `Dispatched ${record.taskId} [${parsed.spec.workerKind}]: ${parsed.spec.goal}${parsed.summarySuffix ?? ""}`,
        taskId: record.taskId,
        status: record.status,
        provenance: [],
        createdAt: new Date().toISOString(),
      }),
    );
    return true;
  }

  return false;
}
