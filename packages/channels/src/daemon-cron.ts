import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  type CronJob,
  LayeredCardSchema,
  type WorkerTaskSpec,
  WorkerTaskSpecSchema,
} from "@pa/protocol";
import { hasConfiguredLlmKey } from "@pa/router";
import { z } from "zod";
import type { DaemonContext } from "./daemon-context.js";
import { makeSystemCard } from "./formatter.js";
import { HeartbeatRunner } from "./heartbeat.js";

export const RouterPromptPayloadSchema = z.object({
  prompt: z.string().min(1),
});

export const HeartbeatPayloadSchema = z
  .object({
    message: z.string().optional(),
  })
  .default({});

export const CronWorkerDispatchPayloadSchema = WorkerTaskSpecSchema.extend({
  taskId: z.string().min(1).optional(),
  instructions: z.string().min(1).optional(),
});

export function parseJsonPayload(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  return JSON.parse(trimmed);
}

export async function executeDaemonCronJob(
  ctx: DaemonContext,
  job: CronJob,
): Promise<void> {
  const {
    broadcastToIm,
    dataDir,
    dispatchedSpecs,
    options,
    reminderService,
    router,
    routerPool,
    runOnSessionQueue,
    supervisor,
  } = ctx;

  if (job.actionKind === "popup_reminder") {
    reminderService.triggerReminderJob(job);
    return;
  }

  const rawPayload = parseJsonPayload(job.payloadJson);

  if (job.actionKind === "heartbeat") {
    const payload = HeartbeatPayloadSchema.parse(rawPayload);
    const heartbeatFilePath = path.join(dataDir, "HEARTBEAT.md");
    if (hasConfiguredLlmKey()) {
      const hbRunner = new HeartbeatRunner({
        heartbeatFilePath,
        minIntervalMs: 0,
        evaluate: async (checklist) => {
          const prompt = [
            "Run this proactive HEARTBEAT checklist quietly.",
            "If nothing needs the user's attention right now, respond with exactly: HEARTBEAT_OK",
            "Otherwise summarize only actionable items concisely in Chinese.",
            "",
            checklist,
          ].join("\n");
          const res = await routerPool.runOnSessionQueue("system:heartbeat", (r) =>
            r.handleMessage(prompt),
          );
          return res.reply;
        },
      });
      const hbResult = await hbRunner.run().catch(() => null);
      if (hbResult?.status === "ok_silent") {
        return;
      }
      if (hbResult?.status === "alert") {
        options.onCard?.(hbResult.card);
        await broadcastToIm(hbResult.card);
        return;
      }
    }

    const tasks = supervisor.listTasks();
    const activeCount = tasks.filter(
      (t) => t.status === "running" || t.status === "blocked" || t.status === "queued",
    ).length;
    const hasBlocked = tasks.some((t) => t.status === "blocked");
    const hasFailed = tasks.some((t) => t.status === "failed");
    const heartbeatStatus = hasBlocked ? "blocked" : hasFailed ? "failed" : "ok";
    const lines = [
      `Job: ${job.name}`,
      `Timestamp: ${new Date().toISOString()}`,
      `ActiveTasks: ${activeCount}`,
    ];
    if (payload.message) {
      lines.push(`Message: ${payload.message}`);
    }
    const heartbeatCard = makeSystemCard("Daemon Heartbeat", lines.join("\n"));
    options.onCard?.(heartbeatCard);
    const decision = router.calm.shouldSurfaceBackgroundEvent({
      kind: "heartbeat",
      status: heartbeatStatus,
    });
    if (decision.surface) {
      await broadcastToIm(heartbeatCard);
    }
    return;
  }

  if (job.actionKind === "router_prompt") {
    const payload = RouterPromptPayloadSchema.parse(rawPayload);
    if (!hasConfiguredLlmKey()) {
      const skippedCard = makeSystemCard(
        `Cron Skipped (${job.name})`,
        `No LLM API key configured for router_prompt: "${payload.prompt}"`,
      );
      options.onCard?.(skippedCard);
      const decision = router.calm.shouldSurfaceBackgroundEvent({
        kind: "cron",
        status: "skipped",
      });
      if (decision.surface) {
        await broadcastToIm(skippedCard);
      }
      return;
    }
    const cronSessionKey = `system:cron:${job.id}`;
    const result = await runOnSessionQueue(cronSessionKey, null, (sessionRouter) => {
      sessionRouter.refreshMemorySnapshotIfIdle();
      return sessionRouter.handleMessage(payload.prompt);
    });
    const hasAttentionCard = result.cards.some(
      (card) => card.status === "failed" || card.status === "blocked",
    );
    const decision = router.calm.shouldSurfaceBackgroundEvent({
      kind: "cron",
      status: hasAttentionCard ? "failed" : "completed",
    });
    if (decision.surface) {
      for (const card of result.cards) {
        await broadcastToIm(card);
      }
    }
    return;
  }

  const parsedSpec = CronWorkerDispatchPayloadSchema.parse(rawPayload);
  const taskId = parsedSpec.taskId ?? `${parsedSpec.workerKind}-${randomUUID().slice(0, 8)}`;
  const spec: WorkerTaskSpec = {
    ...parsedSpec,
    taskId,
    instructions: parsedSpec.instructions ?? parsedSpec.goal,
    cwd: parsedSpec.cwd ?? process.cwd(),
  };
  let record: Awaited<ReturnType<typeof router.dispatchTask>>;
  try {
    record = await router.dispatchTask(spec);
  } catch (err) {
    const blockedCard = makeSystemCard(
      `Cron Worker Dispatch Blocked (${job.name})`,
      err instanceof Error ? err.message : String(err),
    );
    options.onCard?.(blockedCard);
    const decision = router.calm.shouldSurfaceBackgroundEvent({
      kind: "cron",
      status: "blocked",
      error: err instanceof Error ? err.message : String(err),
    });
    if (decision.surface) {
      await broadcastToIm(blockedCard);
    }
    return;
  }
  dispatchedSpecs.set(record.taskId, { ...spec, taskId: record.taskId });
  const dispatchedCard = LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "task",
    title: `Cron Worker Dispatched (${job.name})`,
    body: `Dispatched ${record.taskId} [${record.workerKind}]: ${record.goal}`,
    taskId: record.taskId,
    status: record.status,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
  options.onCard?.(dispatchedCard);
  const decision = router.calm.shouldSurfaceBackgroundEvent({
    kind: "cron",
    status: record.status,
  });
  if (decision.surface) {
    await broadcastToIm(dispatchedCard);
  }
}
