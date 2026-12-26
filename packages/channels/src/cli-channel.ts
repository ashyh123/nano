import type { DreamPatchGenerator } from "@pa/memory";
import type { LayeredCard, ProgressEvent, ProgressKind } from "@pa/protocol";
import { CalmGuard, type RouterModelBackend } from "@pa/router";
import type { ChannelAdapter, ChannelMessageHandler } from "./adapter.js";
import { formatLayeredCard } from "./formatter.js";
import type { PopupRunner } from "./reminder-service.js";

export const PROGRESS_ICONS: Record<ProgressKind, string> = {
  thinking: "💭",
  tool: "⚙️",
  output: "📤",
  status: "ℹ️",
};

const RAW_EXIT_TASK_TITLES: ReadonlySet<string> = new Set([
  "任务完成",
  "任务失败",
  "等你确认",
  "进行中",
]);

export const SUPPRESSED_PROVENANCE_TITLES: ReadonlySet<string> = new Set([
  "Memory Provenance",
  "Worker Receipt Provenance",
  "已记录",
]);

export function isRawExitOrReceiptCard(card: LayeredCard): boolean {
  if (card.kind === "memory" && SUPPRESSED_PROVENANCE_TITLES.has(card.title)) {
    return true;
  }
  return card.kind === "task" && Boolean(card.taskId) && RAW_EXIT_TASK_TITLES.has(card.title);
}

export interface CliChannelOptions {
  dataDir?: string;
  dbPath?: string;
  l0Dir?: string;
  socketPath?: string;
  repoRoot?: string;
  routerSessionDir?: string;
  workerSessionDir?: string;
  color?: boolean;
  output?: (text: string) => void;
  onProgress?: (event: ProgressEvent) => void;
  enableDreamScheduler?: boolean;
  enableCronScheduler?: boolean;
  enableWorkerCompletionCallback?: boolean;
  workerCompletionCoalesceMs?: number;
  popupRunner?: PopupRunner;
  routerBackend?: RouterModelBackend;
  dreamGenerator?: DreamPatchGenerator;
  calmGuard?: CalmGuard;
}

export class CliChannel implements ChannelAdapter {
  readonly channelName = "cli";
  private readonly handlers: ChannelMessageHandler[] = [];
  private readonly color: boolean;
  private readonly output: (text: string) => void;

  constructor(options?: { color?: boolean; output?: (text: string) => void }) {
    this.color = options?.color ?? process.stdout.isTTY ?? false;
    this.output = options?.output ?? ((text) => console.log(text));
  }

  async start(): Promise<void> {
    // Lifecycle managed by runCli / readline loop.
  }

  async stop(): Promise<void> {
    // Lifecycle managed by runCli / readline loop.
  }

  async sendCard(card: LayeredCard): Promise<void> {
    this.output(formatLayeredCard(card, { color: this.color }));
  }

  onMessage(handler: ChannelMessageHandler): void {
    this.handlers.push(handler);
  }
}
