import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LayeredCard } from "@pa/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "./cron-scheduler.js";
import type { PopupDisplayRequest, PopupDisplayResult, PopupRunner } from "./macos-popup.js";
import { parseRemindCommand, ReminderService, runRemindCommand } from "./reminder-service.js";

function createTempDbPath(): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-rem-svc-"));
  return { dir, dbPath: path.join(dir, "cron.db") };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("parseRemindCommand", () => {
  it("parses list variants", () => {
    expect(parseRemindCommand("/reminders")).toEqual({ action: "list", includeDisabled: false });
    expect(parseRemindCommand("/reminders --all")).toEqual({
      action: "list",
      includeDisabled: true,
    });
    expect(parseRemindCommand("/reminders list --all")).toEqual({
      action: "list",
      includeDisabled: true,
    });
    expect(parseRemindCommand("/remind")).toEqual({ action: "list", includeDisabled: false });
    expect(parseRemindCommand("/remind list")).toEqual({ action: "list", includeDisabled: false });
    expect(parseRemindCommand("/remind list --all")).toEqual({
      action: "list",
      includeDisabled: true,
    });
    expect(parseRemindCommand("/remind --all")).toEqual({
      action: "list",
      includeDisabled: true,
    });
  });

  it("parses del/cancel/rm variants and validates args", () => {
    expect(parseRemindCommand("/remind del id-123")).toEqual({
      action: "del",
      idOrName: "id-123",
    });
    expect(parseRemindCommand("/remind cancel my-rem")).toEqual({
      action: "del",
      idOrName: "my-rem",
    });
    expect(parseRemindCommand("/remind rm abc")).toEqual({ action: "del", idOrName: "abc" });
    expect(parseRemindCommand("/remind del").action).toBe("error");
    expect(parseRemindCommand("/remind del a b").action).toBe("error");
  });

  it("parses snooze variants and validates minutes", () => {
    expect(parseRemindCommand("/remind snooze id-1")).toEqual({
      action: "snooze",
      idOrName: "id-1",
      minutes: 5,
    });
    expect(parseRemindCommand("/remind snooze id-1 15")).toEqual({
      action: "snooze",
      idOrName: "id-1",
      minutes: 15,
    });
    expect(parseRemindCommand("/remind snooze").action).toBe("error");
    expect(parseRemindCommand("/remind snooze id-1 0").action).toBe("error");
    expect(parseRemindCommand("/remind snooze id-1 -5").action).toBe("error");
    expect(parseRemindCommand("/remind snooze id-1 abc").action).toBe("error");
  });

  it("parses test variants", () => {
    expect(parseRemindCommand("/remind test")).toEqual({ action: "test" });
    expect(parseRemindCommand("/remind test 弹窗测试")).toEqual({
      action: "test",
      message: "弹窗测试",
    });
  });

  it("parses add variants including single-token, datetime, quoted, and 5-field cron", () => {
    expect(parseRemindCommand("/remind 10m 喝水")).toEqual({
      action: "add",
      when: "10m",
      message: "喝水",
    });
    expect(parseRemindCommand("/remind 30s 关火")).toEqual({
      action: "add",
      when: "30s",
      message: "关火",
    });
    expect(parseRemindCommand("/remind 18:30 下班打卡")).toEqual({
      action: "add",
      when: "18:30",
      message: "下班打卡",
    });
    expect(parseRemindCommand("/remind at:18:30 开会")).toEqual({
      action: "add",
      when: "at:18:30",
      message: "开会",
    });
    expect(parseRemindCommand("/remind daily:09:00 站会")).toEqual({
      action: "add",
      when: "daily:09:00",
      message: "站会",
    });
    expect(parseRemindCommand("/remind every:30m 起来活动")).toEqual({
      action: "add",
      when: "every:30m",
      message: "起来活动",
    });
    expect(parseRemindCommand("/remind 2026-12-22 09:00 晨会")).toEqual({
      action: "add",
      when: "2026-12-22 09:00",
      message: "晨会",
    });
    expect(parseRemindCommand('/remind "0 9 * * *" 日报')).toEqual({
      action: "add",
      when: "0 9 * * *",
      message: "日报",
    });
    expect(parseRemindCommand("/remind '2026-12-22 09:00' 评审")).toEqual({
      action: "add",
      when: "2026-12-22 09:00",
      message: "评审",
    });
    expect(parseRemindCommand("/remind 0 9 * * * 写日报")).toEqual({
      action: "add",
      when: "0 9 * * *",
      message: "写日报",
    });
  });

  it("rejects malformed add commands", () => {
    expect(parseRemindCommand("/remind 10m").action).toBe("error");
    expect(parseRemindCommand('/remind "0 9 * * * 日报').action).toBe("error");
    expect(parseRemindCommand('/remind "0 9 * * *"').action).toBe("error");
    expect(parseRemindCommand("/reminders foo").action).toBe("error");
  });
});

describe("ReminderService", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function setup(options?: {
    now?: () => Date;
    popupRunner?: PopupRunner;
    onCard?: (card: LayeredCard, opts?: { syncFeishu?: boolean }) => Promise<void> | void;
  }) {
    const { dir, dbPath } = createTempDbPath();
    tempDirs.push(dir);
    let serviceRef!: ReminderService;
    const scheduler = new CronScheduler({
      dbPath,
      onTrigger: (job) => {
        if (job.actionKind === "popup_reminder") {
          serviceRef.triggerReminderJob(job);
        }
      },
    });
    const service = new ReminderService({
      cronScheduler: scheduler,
      popupRunner: options?.popupRunner ?? {
        show: vi.fn(async () => ({ shown: true, action: "dismissed" as const })),
      },
      onCard: options?.onCard,
      now: options?.now,
    });
    serviceRef = service;
    return { scheduler, service };
  }

  it("creates, lists, and cancels only popup_reminder jobs without touching other cron jobs", () => {
    const fixedNow = new Date("2026-12-21T10:00:00.000Z");
    const { scheduler, service } = setup({ now: () => fixedNow });

    try {
      const heartbeat = scheduler.addJob({
        name: "sys-heartbeat",
        scheduleExpr: "every:5m",
        actionKind: "heartbeat",
        payload: { message: "alive" },
        now: fixedNow,
      });

      const created = service.createReminder({
        when: "10m",
        message: "喝水",
      });
      expect(created.title).toBe("Nano 提醒");
      expect(created.message).toBe("喝水");
      expect(created.oneShot).toBe(true);
      expect(created.enabled).toBe(true);
      expect(created.delivery).toBe("popup");
      expect(created.snoozeMinutes).toBe(5);
      expect(created.syncFeishu).toBe(true);
      expect(created.nextRunAt).toBe("2026-12-21T10:10:00.000Z");

      const recurring = service.createReminder({
        when: "daily:09:00",
        message: "晨会",
        title: "工作提醒",
        name: "standup",
        delivery: "both",
        syncFeishu: false,
      });
      expect(recurring.oneShot).toBe(false);
      expect(recurring.name).toBe("standup");
      expect(recurring.delivery).toBe("both");
      expect(recurring.syncFeishu).toBe(false);

      // listReminders excludes non-reminder jobs
      const listed = service.listReminders();
      expect(listed).toHaveLength(2);
      expect(listed.map((r) => r.name)).not.toContain("sys-heartbeat");

      // cancelReminder refuses to delete heartbeat jobs
      expect(service.cancelReminder("sys-heartbeat")).toBeNull();
      expect(service.cancelReminder(heartbeat.id)).toBeNull();
      expect(scheduler.getJobByIdOrName("sys-heartbeat")).not.toBeNull();

      // cancelReminder removes reminders by name or id
      expect(service.cancelReminder("standup")?.id).toBe(recurring.id);
      expect(service.cancelReminder(created.id)?.id).toBe(created.id);
      expect(service.listReminders()).toHaveLength(0);

      // Rejects empty message and invalid schedule
      expect(() => service.createReminder({ when: "10m", message: "   " })).toThrow();
      expect(() => service.createReminder({ when: "0m", message: "bad" })).toThrow();
    } finally {
      service.close();
      scheduler.close();
    }
  });

  it("snoozes reminders preserving metadata and ignores non-reminder jobs", () => {
    const fixedNow = new Date("2026-12-21T10:00:00.000Z");
    const { scheduler, service } = setup({ now: () => fixedNow });

    try {
      scheduler.addJob({
        name: "hb",
        scheduleExpr: "every:10m",
        actionKind: "heartbeat",
        payload: {},
        now: fixedNow,
      });
      expect(service.snoozeReminder("hb", 10)).toBeNull();

      const original = service.createReminder({
        when: "10m",
        title: "吃药",
        message: "维生素 D",
        delivery: "both",
        sound: "Ping",
        snoozeMinutes: 7,
        timeoutSeconds: 60,
        syncFeishu: false,
      });

      const snoozed = service.snoozeReminder(original.id, 15);
      expect(snoozed).not.toBeNull();
      expect(snoozed?.id).not.toBe(original.id);
      expect(snoozed?.title).toBe("吃药");
      expect(snoozed?.message).toBe("维生素 D");
      expect(snoozed?.delivery).toBe("both");
      expect(snoozed?.snoozeMinutes).toBe(7);
      expect(snoozed?.syncFeishu).toBe(false);
      expect(snoozed?.oneShot).toBe(true);
      expect(snoozed?.nextRunAt).toBe("2026-12-21T10:15:00.000Z");

      expect(() => service.snoozeReminder(original.id, 0)).toThrow();
    } finally {
      service.close();
      scheduler.close();
    }
  });

  it("fires popups non-blockingly, emits cards with actions, and auto-snoozes one-shot reminders", async () => {
    let now = new Date("2026-12-21T10:00:00.000Z");
    const deferred = createDeferred<PopupDisplayResult>();
    const showCalls: PopupDisplayRequest[] = [];
    const emitted: Array<{ card: LayeredCard; syncFeishu?: boolean }> = [];

    const { scheduler, service } = setup({
      now: () => now,
      popupRunner: {
        show: vi.fn((req) => {
          showCalls.push(req);
          return deferred.promise;
        }),
      },
      onCard: (card, opts) => {
        emitted.push({ card, syncFeishu: opts?.syncFeishu });
      },
    });

    try {
      const rem = service.createReminder({
        when: "10m",
        message: "站起来喝水",
        snoozeMinutes: 5,
        syncFeishu: true,
      });

      // Advance past due time; tick() MUST return immediately before popup resolves
      now = new Date("2026-12-21T10:10:01.000Z");
      const summaries = await scheduler.tick(now);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]?.status).toBe("completed");
      expect(showCalls).toHaveLength(1);
      expect(showCalls[0]?.message).toBe("站起来喝水");

      // One-shot job is already disabled in SQLite
      const disabledList = service.listReminders({ includeDisabled: false });
      expect(disabledList).toHaveLength(0);
      expect(service.listReminders({ includeDisabled: true })).toHaveLength(1);

      // Card emitted immediately with snooze action and NO cancel action (one-shot)
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.syncFeishu).toBe(true);
      expect(emitted[0]?.card.kind).toBe("system");
      expect(emitted[0]?.card.title).toBe("⏰ Nano 提醒");
      expect(emitted[0]?.card.actions).toEqual([
        {
          id: `snooze-${rem.id}`,
          label: "延后 5 分钟",
          command: `/remind snooze ${rem.id} 5`,
        },
      ]);

      // Resolve popup with snoozed click (even though original one-shot is disabled!)
      deferred.resolve({
        shown: true,
        action: "snoozed",
        buttonClicked: "延后 5 分钟",
        snoozeMinutes: 8,
      });
      await service.waitForPending();

      // New snoozed reminder scheduled from captured payload + confirmation card emitted
      const activeAfterSnooze = service.listReminders();
      expect(activeAfterSnooze).toHaveLength(1);
      expect(activeAfterSnooze[0]?.id).not.toBe(rem.id);
      expect(activeAfterSnooze[0]?.message).toBe("站起来喝水");
      expect(activeAfterSnooze[0]?.nextRunAt).toBe("2026-12-21T10:18:01.000Z");

      expect(emitted).toHaveLength(2);
      expect(emitted[1]?.card.title).toContain("已延后提醒 (8 分钟后)");
    } finally {
      service.close();
      scheduler.close();
    }
  });

  it("includes cancel action for recurring reminders and emits fallback card on popup failure", async () => {
    const now = new Date("2026-12-21T10:00:00.000Z");
    const emitted: Array<{ card: LayeredCard; syncFeishu?: boolean }> = [];

    const { scheduler, service } = setup({
      now: () => now,
      popupRunner: {
        show: vi.fn(async () => ({
          shown: false,
          action: "failed" as const,
          error: "osascript unavailable",
        })),
      },
      onCard: (card, opts) => {
        emitted.push({ card, syncFeishu: opts?.syncFeishu });
        // Also ensure thrown error in onCard never breaks popup delivery
        if (emitted.length === 1) {
          throw new Error("card sink boom");
        }
      },
    });

    try {
      const rem = service.createReminder({
        when: "every:10m",
        message: "护眼休息",
        syncFeishu: false,
      });

      await scheduler.tick(new Date("2026-12-21T10:10:01.000Z"));
      await service.waitForPending();

      expect(emitted).toHaveLength(2);
      expect(emitted[0]?.syncFeishu).toBe(false);
      expect(emitted[0]?.card.actions).toEqual([
        {
          id: `snooze-${rem.id}`,
          label: "延后 5 分钟",
          command: `/remind snooze ${rem.id} 5`,
        },
        {
          id: `cancel-${rem.id}`,
          label: "取消提醒",
          command: `/remind del ${rem.id}`,
        },
      ]);
      expect(emitted[1]?.card.title).toContain("提醒弹窗失败");
      expect(emitted[1]?.card.body).toContain("osascript unavailable");
      expect(emitted[1]?.syncFeishu).toBe(false);
    } finally {
      service.close();
      scheduler.close();
    }
  });

  it("aborts in-flight popups on close() and suppresses post-close cards", async () => {
    const now = new Date("2026-12-21T10:00:00.000Z");
    let capturedSignal: AbortSignal | undefined;
    const deferred = createDeferred<PopupDisplayResult>();
    const emitted: LayeredCard[] = [];

    const { scheduler, service } = setup({
      now: () => now,
      popupRunner: {
        show: vi.fn((_req, signal) => {
          capturedSignal = signal;
          return deferred.promise;
        }),
      },
      onCard: (card) => {
        emitted.push(card);
      },
    });

    try {
      service.createReminder({ when: "10m", message: "Shutdown test" });
      await scheduler.tick(new Date("2026-12-21T10:10:01.000Z"));
      expect(capturedSignal?.aborted).toBe(false);
      expect(emitted).toHaveLength(1);

      service.close();
      expect(capturedSignal?.aborted).toBe(true);

      deferred.resolve({ shown: true, action: "snoozed", snoozeMinutes: 5 });
      await service.waitForPending();

      // No snooze card or new reminder created after close()
      expect(emitted).toHaveLength(1);
      expect(service.listReminders()).toHaveLength(0);
    } finally {
      scheduler.close();
    }
  });

  it("runs /remind commands end-to-end via runRemindCommand", async () => {
    const fixedNow = new Date("2026-12-21T10:00:00.000Z");
    const popupShow = vi.fn(async () => ({ shown: true, action: "dismissed" as const }));
    const { scheduler, service } = setup({
      now: () => fixedNow,
      popupRunner: { show: popupShow },
    });

    try {
      const emptyCard = await runRemindCommand(service, "/reminders");
      expect(emptyCard.body).toContain("暂无待触发提醒");

      const addCard = await runRemindCommand(service, "/remind 10m 提交日报");
      expect(addCard.title).toBe("已设置提醒");
      expect(addCard.body).toContain("提交日报");

      const listCard = await runRemindCommand(service, "/remind list");
      expect(listCard.body).toContain("提交日报");
      expect(listCard.body).toContain("one-shot");

      const idMatch = /ID：(\S+)/.exec(addCard.body);
      const id = idMatch?.[1] ?? "";
      expect(id).toBeTruthy();

      const snoozeCard = await runRemindCommand(service, `/remind snooze ${id} 12`);
      expect(snoozeCard.title).toBe("已延后提醒 (12 分钟后)");

      const delCard = await runRemindCommand(service, `/remind del ${id}`);
      expect(delCard.title).toBe("已取消提醒");

      const missingDel = await runRemindCommand(service, "/remind del nonexistent");
      expect(missingDel.title).toBe("未找到提醒");

      const testCard = await runRemindCommand(service, "/remind test 你好");
      expect(testCard.title).toBe("测试提醒弹窗结果");
      expect(popupShow).toHaveBeenCalledTimes(1);
      expect(popupShow).toHaveBeenCalledWith(
        expect.objectContaining({ message: "你好", delivery: "popup" }),
        expect.any(AbortSignal),
      );
    } finally {
      service.close();
      scheduler.close();
    }
  });
});
