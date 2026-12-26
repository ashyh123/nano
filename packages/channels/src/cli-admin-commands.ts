import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LayeredCardSchema } from "@pa/protocol";
import { hasConfiguredLlmKey } from "@pa/router";
import type { CliContext } from "./cli-context.js";
import { parseCronAddArgs, parseDispatchArgs } from "./command-args.js";
import {
  COMMAND_CENTER_STATE_FILENAME,
  CommandCenterManager,
  type CommandCenterSnapshot,
} from "./command-center.js";
import { buildDoctorCard, buildHelpCard } from "./doctor-card.js";
import { makeSystemCard } from "./formatter.js";
import { runRemindCommand } from "./reminder-service.js";
import { formatCronJobsBody, resolveCostWindowSinceIso } from "./report-format.js";
import { formatTernStatusBody } from "./task-format.js";

export async function handleCliAdminCommand(
  ctx: CliContext,
  line: string,
): Promise<boolean> {
  const {
    attentionRouter,
    channel,
    cronScheduler,
    dataDir,
    dispatchedSpecs,
    memory,
    options,
    reminderService,
    repoRoot,
    router,
    supervisor,
    tern,
  } = ctx;

  if (line === "/cron" || line.startsWith("/cron ")) {
    const arg = line.slice("/cron".length).trim();

    if (arg === "" || arg === "list") {
      await channel.sendCard(makeSystemCard("Cron Jobs", formatCronJobsBody(cronScheduler)));
      return true;
    }

    if (arg.startsWith("add ")) {
      const parsed = parseCronAddArgs(arg.slice("add ".length));
      if (!parsed) {
        await channel.sendCard(makeSystemCard("Usage", "/cron add <name> <expr> <prompt>"));
        return true;
      }
      try {
        const job = cronScheduler.addJob({
          name: parsed.name,
          scheduleExpr: parsed.expr,
          actionKind: "router_prompt",
          payload: { prompt: parsed.prompt },
        });
        await channel.sendCard(
          makeSystemCard(
            "Cron Job Added",
            `Added ${job.name} (${job.scheduleExpr}), nextRunAt=${job.nextRunAt ?? "none"}`,
          ),
        );
      } catch (err) {
        await channel.sendCard(
          makeSystemCard("Cron Add Failed", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    if (arg.startsWith("del ")) {
      const name = arg.slice("del ".length).trim();
      if (!name) {
        await channel.sendCard(makeSystemCard("Usage", "/cron del <name>"));
        return true;
      }
      const removed = cronScheduler.removeJob(name);
      await channel.sendCard(
        makeSystemCard(
          removed ? "Cron Job Deleted" : "Cron Job Not Found",
          removed ? `Deleted cron job "${name}".` : `No cron job named "${name}".`,
        ),
      );
      return true;
    }

    await channel.sendCard(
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
    await channel.sendCard(await runRemindCommand(reminderService, line));
    return true;
  }

  if (line === "/center" || line.startsWith("/center ")) {
    const arg = line.slice("/center".length).trim().toLowerCase();
    if (arg === "reset") {
      try {
        fs.rmSync(path.join(dataDir, COMMAND_CENTER_STATE_FILENAME), { force: true });
      } catch {
        // Ignore unlink failures.
      }
      await channel.sendCard(
        makeSystemCard("Command Center Reset", "Cleared saved command-center.json state."),
      );
      return true;
    }
    if (!arg || arg === "refresh") {
      const active = supervisor
        .listTasks()
        .filter((t) => t.status === "running" || t.status === "blocked" || t.status === "queued");
      const telemetrySummary = memory.telemetry.summarize({
        sinceIso: resolveCostWindowSinceIso("today"),
      });
      const snapshot: CommandCenterSnapshot = {
        activeTasks: active.length,
        activeTaskTitles: active.slice(0, 5).map((t) => t.goal),
        pendingDrafts: memory.drafts
          .listDrafts({ status: "pending", limit: 10 })
          .map((d) => ({ id: d.id, title: d.title })),
        pendingDigestCount: memory.digestQueue.listPending(100).length,
        todaySpendUsd: telemetrySummary.totalCostUsd,
        cacheHitRate: telemetrySummary.cacheHitRate,
        muteUntil: attentionRouter.getMuteUntil(),
        activeSkillCount: memory.skills.listSkills({ status: "active", limit: 200 }).length,
        updatedAt: new Date().toISOString(),
      };
      await channel.sendCard(CommandCenterManager.buildCard(snapshot));
      return true;
    }
    await channel.sendCard(makeSystemCard("Usage", "/center [refresh|reset]"));
    return true;
  }

  if (line === "/help") {
    await channel.sendCard(buildHelpCard());
    return true;
  }

  if (line === "/doctor") {
    await channel.sendCard(
      await buildDoctorCard({
        memory,
        supervisor,
        reminderService,
        cronScheduler,
        repoRoot,
      }),
    );
    return true;
  }

  if (line === "/tern" || line === "/herdr") {
    try {
      const [st, agents] = await Promise.all([
        tern.status(),
        tern.checkInstalledAgents(["gemini", "codex", "devin", "pi", "agy"]),
      ]);
      const sessions = st.available ? await tern.listSessions().catch(() => []) : [];
      const pool = supervisor.getHerdrPoolStatus();
      await channel.sendCard(
        makeSystemCard(
          "Tern Status",
          formatTernStatusBody({ status: st, sessions, agents, pool }),
        ),
      );
    } catch (err) {
      await channel.sendCard(
        makeSystemCard("Tern Unavailable", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  if (line === "/dispatch" || line.startsWith("/dispatch ")) {
    const parsed = parseDispatchArgs(line.slice("/dispatch".length), process.cwd(), repoRoot);
    if (!parsed.ok) {
      await channel.sendCard(makeSystemCard(parsed.title, parsed.message));
      return true;
    }
    if (
      parsed.spec.workerKind === "dreaming" &&
      !options.dreamGenerator &&
      !hasConfiguredLlmKey()
    ) {
      await channel.sendCard(
        makeSystemCard(
          "No LLM API Key Configured",
          "Set DEEPSEEK_API_KEY (or another configured LLM key) to run Dream consolidation.",
        ),
      );
      return true;
    }
    let record: Awaited<ReturnType<typeof router.dispatchTask>>;
    try {
      record = await router.dispatchTask(parsed.spec);
    } catch (err) {
      await channel.sendCard(
        makeSystemCard(
          "Worker Dispatch Blocked",
          err instanceof Error ? err.message : String(err),
        ),
      );
      return true;
    }
    dispatchedSpecs.set(record.taskId, { ...parsed.spec, taskId: record.taskId });
    await channel.sendCard(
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
