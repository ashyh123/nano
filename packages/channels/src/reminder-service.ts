import { randomUUID } from "node:crypto";
import {
  type CronJob,
  type LayeredCard,
  LayeredCardSchema,
  type PopupReminderDelivery,
  type PopupReminderPayload,
  PopupReminderPayloadSchema,
  type ReminderRecord,
  ReminderRecordSchema,
} from "@pa/protocol";
import {
  type CronScheduler,
  computeNextRunAt,
  isOneShotSchedule,
  parseReminderSchedule,
} from "./cron-scheduler.js";
import {
  MacOsPopupRunner,
  type PopupDeliveryMode,
  type PopupDisplayRequest,
  type PopupDisplayResult,
  type PopupRunner,
} from "./macos-popup.js";

export {
  MacOsPopupRunner,
  type PopupDeliveryMode,
  type PopupDisplayRequest,
  type PopupDisplayResult,
  type PopupRunner,
};

export interface CreateReminderInput {
  when: string;
  message: string;
  title?: string;
  name?: string;
  delivery?: PopupReminderDelivery;
  snoozeMinutes?: number;
  timeoutSeconds?: number;
  syncFeishu?: boolean;
  sound?: string;
}

export interface ReminderController {
  createReminder(input: CreateReminderInput): ReminderRecord;
  listReminders(options?: { includeDisabled?: boolean }): ReminderRecord[];
  cancelReminder(idOrName: string): ReminderRecord | null;
}

export interface ReminderServiceOptions {
  cronScheduler: CronScheduler;
  popupRunner?: PopupRunner;
  onCard?: (card: LayeredCard, options?: { syncFeishu?: boolean }) => Promise<void> | void;
  now?: () => Date;
  defaultTitle?: string;
  defaultSnoozeMinutes?: number;
  defaultTimeoutSeconds?: number;
}

export type ParsedRemindCommand =
  | { action: "list"; includeDisabled: boolean }
  | { action: "del"; idOrName: string }
  | { action: "snooze"; idOrName: string; minutes: number }
  | { action: "test"; message?: string }
  | { action: "add"; when: string; message: string }
  | { action: "error"; message: string };

export const REMIND_USAGE =
  "用法：/remind <时间> <内容> | /reminders [--all] | /remind list [--all] | /remind del <idOrName> | /remind snooze <idOrName> [minutes] | /remind test [message]";

const DEFAULT_TITLE = "Nano 提醒";
const DEFAULT_SNOOZE_MINUTES = 5;
const DEFAULT_TIMEOUT_SECONDS = 120;
const DATE_TOKEN_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_TOKEN_RE = /^\d{2}:\d{2}(?::\d{2})?$/;
const POSITIVE_INT_RE = /^\d+$/;

function makeSystemCard(title: string, body: string): LayeredCard {
  return LayeredCardSchema.parse({
    id: randomUUID(),
    kind: "system",
    title,
    body,
    provenance: [],
    createdAt: new Date().toISOString(),
  });
}

function formatLocalDateTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) {
    return iso;
  }
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function parseJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  return JSON.parse(trimmed);
}

function jobToReminderRecord(job: CronJob): ReminderRecord {
  const payload = PopupReminderPayloadSchema.parse(parseJsonObject(job.payloadJson));
  return ReminderRecordSchema.parse({
    id: job.id,
    name: job.name,
    title: payload.title,
    message: payload.message,
    scheduleExpr: job.scheduleExpr,
    oneShot: payload.oneShot || isOneShotSchedule(job.scheduleExpr),
    enabled: job.enabled,
    ...(job.nextRunAt !== undefined ? { nextRunAt: job.nextRunAt } : {}),
    ...(job.lastRunAt !== undefined ? { lastRunAt: job.lastRunAt } : {}),
    ...(job.lastStatus !== undefined ? { lastStatus: job.lastStatus } : {}),
    delivery: payload.delivery,
    snoozeMinutes: payload.snoozeMinutes,
    syncFeishu: payload.syncFeishu,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  });
}

export function parseRemindCommand(input: string): ParsedRemindCommand {
  const trimmed = input.trim();
  if (!trimmed) {
    return { action: "list", includeDisabled: false };
  }

  let rest: string;
  let isRemindersAlias = false;

  if (trimmed === "/reminders") {
    return { action: "list", includeDisabled: false };
  }
  if (trimmed.startsWith("/reminders ")) {
    rest = trimmed.slice("/reminders".length).trim();
    isRemindersAlias = true;
  } else if (trimmed === "/remind") {
    return { action: "list", includeDisabled: false };
  } else if (trimmed.startsWith("/remind ")) {
    rest = trimmed.slice("/remind".length).trim();
  } else {
    rest = trimmed;
  }

  if (!rest) {
    return { action: "list", includeDisabled: false };
  }

  if (isRemindersAlias) {
    if (rest === "--all" || rest === "list --all") {
      return { action: "list", includeDisabled: true };
    }
    if (rest === "list") {
      return { action: "list", includeDisabled: false };
    }
    return { action: "error", message: REMIND_USAGE };
  }

  if (rest === "list" || rest === "--all" || rest === "list --all") {
    return { action: "list", includeDisabled: rest.includes("--all") };
  }

  const firstTokenMatch = /^(\S+)(?:\s+([\s\S]+))?$/.exec(rest);
  const head = firstTokenMatch?.[1] ?? "";
  const tail = (firstTokenMatch?.[2] ?? "").trim();

  if (head === "del" || head === "cancel" || head === "rm") {
    if (!tail || /\s/.test(tail)) {
      return { action: "error", message: "用法：/remind del <idOrName>" };
    }
    return { action: "del", idOrName: tail };
  }

  if (head === "snooze") {
    if (!tail) {
      return { action: "error", message: "用法：/remind snooze <idOrName> [minutes]" };
    }
    const snoozeTokens = tail.split(/\s+/);
    const idOrName = snoozeTokens[0] ?? "";
    if (!idOrName || snoozeTokens.length > 2) {
      return { action: "error", message: "用法：/remind snooze <idOrName> [minutes]" };
    }
    if (snoozeTokens.length === 1) {
      return { action: "snooze", idOrName, minutes: DEFAULT_SNOOZE_MINUTES };
    }
    const rawMinutes = snoozeTokens[1] ?? "";
    if (!POSITIVE_INT_RE.test(rawMinutes)) {
      return {
        action: "error",
        message: `延后分钟数必须是正整数，收到："${rawMinutes}"`,
      };
    }
    const minutes = Number.parseInt(rawMinutes, 10);
    if (!Number.isSafeInteger(minutes) || minutes <= 0) {
      return {
        action: "error",
        message: `延后分钟数必须是正整数，收到："${rawMinutes}"`,
      };
    }
    return { action: "snooze", idOrName, minutes };
  }

  if (head === "test") {
    return tail ? { action: "test", message: tail } : { action: "test" };
  }

  // Quoted <when>: /remind "0 9 * * *" <message> or /remind '2026-12-22 09:00' <message>
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0] ?? '"';
    const endQuoteIdx = rest.indexOf(quote, 1);
    if (endQuoteIdx <= 1) {
      return { action: "error", message: `时间表达式缺少闭合引号。\n${REMIND_USAGE}` };
    }
    const when = rest.slice(1, endQuoteIdx).trim();
    const message = rest.slice(endQuoteIdx + 1).trim();
    if (!when || !message) {
      return { action: "error", message: REMIND_USAGE };
    }
    return { action: "add", when, message };
  }

  const tokens = rest.split(/\s+/);

  // Two-token local datetime: /remind 2026-12-22 09:00 <message>
  if (
    tokens.length >= 3 &&
    DATE_TOKEN_RE.test(tokens[0] ?? "") &&
    TIME_TOKEN_RE.test(tokens[1] ?? "")
  ) {
    const dtMatch = /^(\S+\s+\S+)\s+([\s\S]+)$/.exec(rest);
    if (dtMatch) {
      const when = (dtMatch[1] ?? "").trim();
      const message = (dtMatch[2] ?? "").trim();
      if (when && message) {
        return { action: "add", when, message };
      }
    }
  }

  // Unquoted 5-field cron: /remind 0 9 * * * <message>
  if (tokens.length >= 6) {
    const fiveField = tokens.slice(0, 5).join(" ");
    let isValidCron = false;
    try {
      computeNextRunAt(fiveField, new Date());
      isValidCron = true;
    } catch {
      isValidCron = false;
    }
    if (isValidCron) {
      const cronMatch = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+([\s\S]+)$/.exec(rest);
      const message = (cronMatch?.[2] ?? tokens.slice(5).join(" ")).trim();
      if (message) {
        return { action: "add", when: fiveField, message };
      }
    }
  }

  // Single-token <when>: /remind 10m <message>, /remind daily:09:00 <message>, etc.
  if (head && tail) {
    return { action: "add", when: head, message: tail };
  }

  return { action: "error", message: REMIND_USAGE };
}

export class ReminderService implements ReminderController {
  private readonly cronScheduler: CronScheduler;
  private readonly popupRunner: PopupRunner;
  private readonly onCard?: (
    card: LayeredCard,
    options?: { syncFeishu?: boolean },
  ) => Promise<void> | void;
  private readonly now: () => Date;
  private readonly defaultTitle: string;
  private readonly defaultSnoozeMinutes: number;
  private readonly defaultTimeoutSeconds: number;
  private readonly pendingPopups = new Set<Promise<void>>();
  private readonly pendingCards = new Set<Promise<void>>();
  private readonly activeControllers = new Set<AbortController>();
  private closed = false;

  constructor(options: ReminderServiceOptions) {
    this.cronScheduler = options.cronScheduler;
    this.popupRunner = options.popupRunner ?? new MacOsPopupRunner();
    this.onCard = options.onCard;
    this.now = options.now ?? (() => new Date());
    this.defaultTitle = options.defaultTitle?.trim() || DEFAULT_TITLE;
    this.defaultSnoozeMinutes = options.defaultSnoozeMinutes ?? DEFAULT_SNOOZE_MINUTES;
    this.defaultTimeoutSeconds = options.defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  }

  createReminder(input: CreateReminderInput): ReminderRecord {
    const now = this.now();
    const message = input.message.trim();
    if (!message) {
      throw new Error("Reminder message must not be empty");
    }

    const parsed = parseReminderSchedule(input.when, now);
    const title = input.title?.trim() || this.defaultTitle;
    const name = input.name?.trim() || `remind-${randomUUID().slice(0, 8)}`;

    const payload = PopupReminderPayloadSchema.parse({
      title,
      message,
      ...(input.sound !== undefined ? { sound: input.sound } : {}),
      ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
      snoozeMinutes: input.snoozeMinutes ?? this.defaultSnoozeMinutes,
      timeoutSeconds: input.timeoutSeconds ?? this.defaultTimeoutSeconds,
      syncFeishu: input.syncFeishu ?? true,
      oneShot: parsed.oneShot,
    });

    const job = this.cronScheduler.addJob({
      name,
      scheduleExpr: parsed.scheduleExpr,
      actionKind: "popup_reminder",
      payload,
      now,
    });

    return jobToReminderRecord(job);
  }

  listReminders(options?: { includeDisabled?: boolean }): ReminderRecord[] {
    const includeDisabled = options?.includeDisabled === true;
    return this.cronScheduler
      .listJobs()
      .filter((job) => job.actionKind === "popup_reminder" && (includeDisabled || job.enabled))
      .map((job) => jobToReminderRecord(job));
  }

  cancelReminder(idOrName: string): ReminderRecord | null {
    const job = this.cronScheduler.getJobByIdOrName(idOrName);
    if (job?.actionKind !== "popup_reminder") {
      return null;
    }
    const removed = this.cronScheduler.removeJobByIdOrName(job.id);
    return removed ? jobToReminderRecord(removed) : null;
  }

  snoozeReminder(
    idOrName: string,
    minutes: number = this.defaultSnoozeMinutes,
  ): ReminderRecord | null {
    if (!Number.isInteger(minutes) || minutes <= 0) {
      throw new Error(`Invalid snooze minutes "${minutes}": must be a positive integer`);
    }
    const job = this.cronScheduler.getJobByIdOrName(idOrName);
    if (job?.actionKind !== "popup_reminder") {
      return null;
    }
    const payload = PopupReminderPayloadSchema.parse(parseJsonObject(job.payloadJson));
    return this.scheduleSnoozedFromPayload(payload, minutes);
  }

  formatRemindersBody(options?: { includeDisabled?: boolean }): string {
    const reminders = this.listReminders(options);
    if (reminders.length === 0) {
      return options?.includeDisabled
        ? "暂无任何提醒记录。使用 /remind <时间> <内容> 创建，例如：/remind 10m 喝水"
        : "暂无待触发提醒。使用 /remind <时间> <内容> 创建，例如：/remind 10m 喝水（查看全部请加 --all）";
    }

    return reminders
      .map((r) => {
        const nextText = r.nextRunAt
          ? `${formatLocalDateTime(r.nextRunAt)} (${r.nextRunAt})`
          : "none";
        const typeLabel = r.oneShot ? "one-shot" : "recurring";
        const statusLabel = r.enabled
          ? "enabled"
          : `disabled${r.lastStatus ? ` (${r.lastStatus})` : ""}`;
        return `- [${statusLabel}] ${r.title}：${r.message}\n  id=${r.id} name=${r.name} type=${typeLabel} schedule="${r.scheduleExpr}" next=${nextText} delivery=${r.delivery}`;
      })
      .join("\n");
  }

  triggerReminderJob(job: CronJob): void {
    const payload = PopupReminderPayloadSchema.parse(parseJsonObject(job.payloadJson));
    const triggeredAt = this.now().toISOString();
    const oneShot = payload.oneShot || isOneShotSchedule(job.scheduleExpr);
    const recurrenceText = oneShot ? "单次提醒" : `周期提醒 (${job.scheduleExpr})`;

    const actions = [
      {
        id: `snooze-${job.id}`,
        label: `延后 ${payload.snoozeMinutes} 分钟`,
        command: `/remind snooze ${job.id} ${payload.snoozeMinutes}`,
      },
      ...(!oneShot
        ? [
            {
              id: `cancel-${job.id}`,
              label: "取消提醒",
              command: `/remind del ${job.id}`,
            },
          ]
        : []),
    ];

    const card = LayeredCardSchema.parse({
      id: randomUUID(),
      kind: "system",
      title: `⏰ ${payload.title}`,
      body: [
        payload.message,
        `触发时间：${formatLocalDateTime(triggeredAt)}`,
        `类型：${recurrenceText}`,
        `ID：${job.id}`,
      ].join("\n"),
      actions,
      provenance: [],
      createdAt: triggeredAt,
    });

    this.emitCard(card, payload.syncFeishu);

    if (this.closed) {
      return;
    }

    const abortController = new AbortController();
    this.activeControllers.add(abortController);

    const task = (async () => {
      try {
        const res = await this.popupRunner.show(
          {
            title: payload.title,
            message: payload.message,
            ...(payload.sound !== undefined ? { sound: payload.sound } : {}),
            delivery: payload.delivery,
            snoozeMinutes: payload.snoozeMinutes,
            timeoutSeconds: payload.timeoutSeconds,
          },
          abortController.signal,
        );
        if (this.closed) {
          return;
        }
        if (res.action === "snoozed") {
          const mins = res.snoozeMinutes ?? payload.snoozeMinutes;
          const snoozed = this.scheduleSnoozedFromPayload(payload, mins);
          const nextDisplay = snoozed.nextRunAt
            ? formatLocalDateTime(snoozed.nextRunAt)
            : `${mins} 分钟后`;
          this.emitCard(
            makeSystemCard(
              `已延后提醒 (${mins} 分钟后)`,
              `${payload.title}：${payload.message}\n下次提醒：${nextDisplay}\nID：${snoozed.id}`,
            ),
            payload.syncFeishu,
          );
        } else if (res.action === "failed") {
          this.emitCard(
            makeSystemCard(
              `提醒弹窗失败：${payload.title}`,
              `${payload.message}\n原因：${res.error ?? "未知错误"}\n（已通过卡片兜底提醒）`,
            ),
            payload.syncFeishu,
          );
        }
      } catch (err) {
        if (!this.closed) {
          const errMsg = err instanceof Error ? err.message : String(err);
          this.emitCard(
            makeSystemCard(
              `提醒弹窗失败：${payload.title}`,
              `${payload.message}\n原因：${errMsg}\n（已通过卡片兜底提醒）`,
            ),
            payload.syncFeishu,
          );
        }
      } finally {
        this.activeControllers.delete(abortController);
      }
    })();

    this.pendingPopups.add(task);
    void task.finally(() => {
      this.pendingPopups.delete(task);
    });
  }

  async triggerTestPopup(message?: string): Promise<PopupDisplayResult> {
    if (this.closed) {
      return { shown: false, action: "failed", error: "Popup aborted" };
    }
    const abortController = new AbortController();
    this.activeControllers.add(abortController);
    try {
      return await this.popupRunner.show(
        {
          title: this.defaultTitle,
          message: message?.trim() || "这是一条测试提醒弹窗。",
          delivery: "popup",
          snoozeMinutes: this.defaultSnoozeMinutes,
          timeoutSeconds: this.defaultTimeoutSeconds,
        },
        abortController.signal,
      );
    } finally {
      this.activeControllers.delete(abortController);
    }
  }

  close(): void {
    this.closed = true;
    for (const controller of [...this.activeControllers]) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  async waitForPending(): Promise<void> {
    while (this.pendingPopups.size > 0 || this.pendingCards.size > 0) {
      await Promise.allSettled([...this.pendingPopups, ...this.pendingCards]);
    }
  }

  private scheduleSnoozedFromPayload(
    payload: PopupReminderPayload,
    minutes: number,
  ): ReminderRecord {
    return this.createReminder({
      when: `in:${minutes}m`,
      title: payload.title,
      message: payload.message,
      delivery: payload.delivery,
      snoozeMinutes: payload.snoozeMinutes,
      timeoutSeconds: payload.timeoutSeconds,
      syncFeishu: payload.syncFeishu,
      ...(payload.sound !== undefined ? { sound: payload.sound } : {}),
    });
  }

  private emitCard(card: LayeredCard, syncFeishu: boolean): void {
    if (!this.onCard) {
      return;
    }
    try {
      const maybePromise = this.onCard(card, { syncFeishu });
      if (maybePromise && typeof maybePromise.then === "function") {
        const tracked = maybePromise.then(
          () => undefined,
          () => undefined,
        );
        this.pendingCards.add(tracked);
        void tracked.finally(() => {
          this.pendingCards.delete(tracked);
        });
      }
    } catch {
      // Never allow card emission errors to interrupt reminder scheduling or popup delivery.
    }
  }
}

export async function runRemindCommand(
  reminderService: ReminderService,
  line: string,
): Promise<LayeredCard> {
  const parsed = parseRemindCommand(line);

  switch (parsed.action) {
    case "list":
      return makeSystemCard(
        parsed.includeDisabled ? "提醒列表（全部）" : "提醒列表",
        reminderService.formatRemindersBody({ includeDisabled: parsed.includeDisabled }),
      );

    case "del": {
      const removed = reminderService.cancelReminder(parsed.idOrName);
      if (!removed) {
        return makeSystemCard("未找到提醒", `未找到 ID 或名称为 "${parsed.idOrName}" 的提醒。`);
      }
      return makeSystemCard(
        "已取消提醒",
        `${removed.title}：${removed.message}\nID：${removed.id} (name=${removed.name})`,
      );
    }

    case "snooze": {
      try {
        const snoozed = reminderService.snoozeReminder(parsed.idOrName, parsed.minutes);
        if (!snoozed) {
          return makeSystemCard("未找到提醒", `未找到 ID 或名称为 "${parsed.idOrName}" 的提醒。`);
        }
        const nextText = snoozed.nextRunAt
          ? `${formatLocalDateTime(snoozed.nextRunAt)} (${snoozed.nextRunAt})`
          : "none";
        return makeSystemCard(
          `已延后提醒 (${parsed.minutes} 分钟后)`,
          `${snoozed.title}：${snoozed.message}\n下次提醒：${nextText}\nID：${snoozed.id}`,
        );
      } catch (err) {
        return makeSystemCard("延后提醒失败", err instanceof Error ? err.message : String(err));
      }
    }

    case "test": {
      const res = await reminderService.triggerTestPopup(parsed.message);
      const lines = [
        `Shown: ${res.shown}`,
        `Action: ${res.action}`,
        ...(res.buttonClicked ? [`Button: ${res.buttonClicked}`] : []),
        ...(res.snoozeMinutes !== undefined ? [`SnoozeMinutes: ${res.snoozeMinutes}`] : []),
        ...(res.error ? [`Error: ${res.error}`] : []),
      ];
      return makeSystemCard("测试提醒弹窗结果", lines.join("\n"));
    }

    case "add": {
      try {
        const created = reminderService.createReminder({
          when: parsed.when,
          message: parsed.message,
        });
        const nextText = created.nextRunAt
          ? `${formatLocalDateTime(created.nextRunAt)} (${created.nextRunAt})`
          : "none";
        return makeSystemCard(
          "已设置提醒",
          [
            `内容：${created.message}`,
            `类型：${created.oneShot ? "单次提醒" : "周期提醒"}`,
            `计划：${created.scheduleExpr}`,
            `下次提醒：${nextText}`,
            `ID：${created.id} (name=${created.name})`,
          ].join("\n"),
        );
      } catch (err) {
        return makeSystemCard("设置提醒失败", err instanceof Error ? err.message : String(err));
      }
    }

    case "error":
      return makeSystemCard("提醒命令用法", parsed.message);

    default: {
      const _exhaustive: never = parsed;
      return _exhaustive;
    }
  }
}
