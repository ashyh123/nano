import type { DreamPatchGenerator, DreamScheduler, MemoryStore } from "@pa/memory";
import type { WorkerTaskSpec } from "@pa/protocol";
import type { AttentionRouter, ThinRouter } from "@pa/router";
import type { TaskSupervisor, TernAdapter } from "@pa/supervisor";
import type { SednaRunner } from "@pa/workers";
import type { CliChannel, CliChannelOptions } from "./cli-channel.js";
import type { CronScheduler } from "./cron-scheduler.js";
import type { ReminderService } from "./reminder-service.js";

/** Everything the CLI's command and cron handlers share. */
export interface CliContext {
  options: CliChannelOptions;
  channel: CliChannel;
  memory: MemoryStore;
  supervisor: TaskSupervisor;
  router: ThinRouter;
  attentionRouter: AttentionRouter;
  readonly dreamScheduler: DreamScheduler;
  dreamGenerator: DreamPatchGenerator;
  cronScheduler: CronScheduler;
  reminderService: ReminderService;
  tern: TernAdapter;
  sednaRunner: SednaRunner;
  dataDir: string;
  repoRoot: string | undefined;
  dispatchedSpecs: Map<string, WorkerTaskSpec>;
}
