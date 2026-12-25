import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type CardAction, type LayeredCard, LayeredCardSchema } from "@pa/protocol";

export const COMMAND_CENTER_STATE_FILENAME = "command-center.json";
export const DEFAULT_COMMAND_CENTER_DEBOUNCE_MS = 1500;

export interface CommandCenterState {
  messageId: string;
  receiveId: string;
  updatedAt: string;
}

export interface CommandCenterSnapshot {
  activeTasks: number;
  activeTaskTitles?: string[];
  pendingDrafts: Array<{ id: string; title: string }>;
  pendingDigestCount: number;
  todaySpendUsd: number;
  cacheHitRate: number;
  muteUntil: string | null;
  activeSkillCount: number;
  updatedAt: string;
}

export interface CommandCenterAdapter {
  sendCardWithId(card: LayeredCard, receiveId?: string): Promise<string | null>;
  updateCard(messageId: string, card: LayeredCard): Promise<void>;
}

export interface CommandCenterManagerOptions {
  dataDir: string;
  getSnapshot: () => Promise<CommandCenterSnapshot> | CommandCenterSnapshot;
  adapter?: CommandCenterAdapter | null;
  defaultReceiveId?: () => string | undefined;
  debounceMs?: number;
}

export interface CommandCenterRefreshResult {
  sent: boolean;
  updated: boolean;
  messageId?: string;
  card: LayeredCard;
}

function truncateLabel(text: string, maxLen = 20): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) {
    return singleLine;
  }
  return `${singleLine.slice(0, Math.max(1, maxLen - 1))}…`;
}

function loadCommandCenterState(filePath: string): CommandCenterState | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return null;
    }
    const record = raw as Record<string, unknown>;
    if (
      typeof record.messageId !== "string" ||
      record.messageId.trim().length === 0 ||
      typeof record.receiveId !== "string" ||
      typeof record.updatedAt !== "string"
    ) {
      return null;
    }
    return {
      messageId: record.messageId,
      receiveId: record.receiveId,
      updatedAt: record.updatedAt,
    };
  } catch {
    return null;
  }
}

function saveCommandCenterStateAtomic(filePath: string, state: CommandCenterState): void {
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }
}

/**
 * Manages the living in-place "Today's Command Center" Feishu CardKit 2.0 dashboard card.
 */
export class CommandCenterManager {
  private readonly statePath: string;
  private readonly getSnapshot: () => Promise<CommandCenterSnapshot> | CommandCenterSnapshot;
  private readonly adapter: CommandCenterAdapter | null;
  private readonly defaultReceiveId?: () => string | undefined;
  private readonly debounceMs: number;
  private state: CommandCenterState | null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private generation = 0;

  constructor(options: CommandCenterManagerOptions) {
    this.statePath = path.join(options.dataDir, COMMAND_CENTER_STATE_FILENAME);
    this.getSnapshot = options.getSnapshot;
    this.adapter = options.adapter ?? null;
    this.defaultReceiveId = options.defaultReceiveId;
    this.debounceMs = options.debounceMs ?? DEFAULT_COMMAND_CENTER_DEBOUNCE_MS;
    this.state = loadCommandCenterState(this.statePath);
  }

  static buildCard(snapshot: CommandCenterSnapshot): LayeredCard {
    const taskTitles = (snapshot.activeTaskTitles ?? [])
      .map((t) => truncateLabel(t, 48))
      .filter((t) => t.length > 0)
      .slice(0, 5);
    const activeLine =
      taskTitles.length > 0
        ? `**Active Tasks:** ${snapshot.activeTasks} (${taskTitles.join(" · ")})`
        : `**Active Tasks:** ${snapshot.activeTasks}`;

    const lines = [
      activeLine,
      `**Pending Drafts:** ${snapshot.pendingDrafts.length}`,
      `**Queued Digest:** ${snapshot.pendingDigestCount}`,
      `**Today Spend:** $${snapshot.todaySpendUsd.toFixed(4)} · **KV-Cache Hit:** ${(snapshot.cacheHitRate * 100).toFixed(1)}%`,
      `**Notifications:** ${snapshot.muteUntil ? `muted until ${snapshot.muteUntil}` : "active"}`,
      `**Active Skills:** ${snapshot.activeSkillCount}`,
      `**Updated:** ${snapshot.updatedAt}`,
    ];

    const actions: CardAction[] = [];
    for (const draft of snapshot.pendingDrafts.slice(0, 2)) {
      actions.push({
        id: `cc-draft-${draft.id}`,
        label: `✅ ${truncateLabel(draft.title, 20)}`,
        command: `/draft approve ${draft.id}`,
      });
    }
    if (snapshot.pendingDigestCount > 0 && actions.length < 3) {
      actions.push({
        id: "cc-digest-flush",
        label: "📬 刷新简报",
        command: "/digest flush",
      });
    }

    return LayeredCardSchema.parse({
      id: `cc-${randomUUID()}`,
      kind: "system",
      title: "Today's Command Center",
      body: lines.join("\n"),
      provenance: [],
      ...(actions.length > 0 ? { actions: actions.slice(0, 3) } : {}),
      createdAt: snapshot.updatedAt || new Date().toISOString(),
    });
  }

  buildCard(snapshot: CommandCenterSnapshot): LayeredCard {
    return CommandCenterManager.buildCard(snapshot);
  }

  getState(): CommandCenterState | null {
    return this.state ? { ...this.state } : null;
  }

  async refreshNow(): Promise<CommandCenterRefreshResult> {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }

    const gen = this.generation;
    const snapshot = await this.getSnapshot();
    const card = this.buildCard(snapshot);

    if (!this.adapter) {
      return { sent: false, updated: false, card };
    }

    const currentState = gen === this.generation ? this.state : null;
    const targetReceiveId = this.defaultReceiveId?.() ?? currentState?.receiveId;

    if (currentState?.messageId) {
      try {
        await this.adapter.updateCard(currentState.messageId, card);
        if (gen === this.generation) {
          this.persistState({
            messageId: currentState.messageId,
            receiveId: targetReceiveId ?? currentState.receiveId,
            updatedAt: snapshot.updatedAt,
          });
        }
        return {
          sent: false,
          updated: true,
          messageId: currentState.messageId,
          card,
        };
      } catch {
        // Fall back to sending a fresh dashboard card if in-place update fails.
      }
    }

    const newMessageId = await this.adapter.sendCardWithId(card, targetReceiveId);
    if (!newMessageId) {
      return { sent: false, updated: false, card };
    }
    if (gen === this.generation) {
      this.persistState({
        messageId: newMessageId,
        receiveId: targetReceiveId ?? "",
        updatedAt: snapshot.updatedAt,
      });
    }
    return {
      sent: true,
      updated: false,
      messageId: newMessageId,
      card,
    };
  }

  scheduleRefresh(delayMs: number = this.debounceMs): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    const waitMs = Math.max(0, delayMs);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshNow().catch(() => {});
    }, waitMs);
    this.refreshTimer.unref?.();
  }

  reset(): void {
    this.generation += 1;
    this.stop();
    this.state = null;
    try {
      fs.rmSync(this.statePath, { force: true });
    } catch {
      // Ignore missing or unlink errors.
    }
  }

  stop(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private persistState(state: CommandCenterState): void {
    this.state = state;
    try {
      saveCommandCenterStateAtomic(this.statePath, state);
    } catch {
      // Non-fatal: keep in-memory state even if disk persistence fails.
    }
  }
}
