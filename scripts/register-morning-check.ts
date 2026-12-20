/**
 * 注册「每日早 8 点 Sedna 巡检」定时任务。
 *
 * 复用 pa-daemon 已有的 CronScheduler（data/cron.db，daemon 每 30s 轮询一次），
 * 以 `worker_dispatch` 动作派发一个 `sedna` worker（agentic 模式，DeepSeek 驱动
 * Sedna 浏览器），检查 Gmail 收件箱与 X 通知/私信，产出中文摘要。
 *
 * 摘要经 pa-daemon 既有的 worker-completion → Router → Feishu 通道推送给用户。
 *
 * 用法（在仓库根目录执行）：
 *   pnpm exec tsx scripts/register-morning-check.ts              # 幂等注册（默认 daily:08:00）
 *   pnpm exec tsx scripts/register-morning-check.ts --list       # 列出所有定时任务
 *   pnpm exec tsx scripts/register-morning-check.ts --remove     # 删除该任务
 *   pnpm exec tsx scripts/register-morning-check.ts --trigger-now # 立即触发（不改计划时间）
 *
 * 注意：脚本只写 data/cron.db，不重启 pa-daemon。daemon 下一轮 tick（<=30s）即生效。
 */
import path from "node:path";
import { computeNextRunAt, CronScheduler } from "../packages/channels/src/cron-scheduler.js";
import { openSqliteDb } from "../packages/memory/src/db.js";

const JOB_NAME = "morning-inbox-check";
const SCHEDULE_EXPR = "daily:08:00";

// Sedna worker（agentic 模式）的任务说明：只读巡检 Gmail + X，产出中文摘要。
const GOAL = "每日早间巡检：检查 Gmail 收件箱新邮件与 X 通知/私信，汇总成简洁中文摘要";

const INSTRUCTIONS = [
  "你是每日早间信息巡检员。用 Sedna 浏览器（Personal 空间，已登录 ashih666@gmail.com 的 Google 账号与 X 账号）只读地检查两处信息。全程不要发送、删除、点赞、转发、关注/取关，或做任何会改变账号状态的操作。",
  "",
  "步骤：",
  "1. 先调用 orbit.context()（或 sedna_context 工具）确认可用空间与登录状态；mail.google.com 与 x.com 应已有会话 cookie（has_session_hint=true）。",
  "2. Gmail：打开收件箱 https://mail.google.com/mail/u/0/#inbox ，读取最新的未读/新邮件（发件人 + 主题），挑出最多 3-5 封需要关注的邮件（重要、紧急或与你相关）。",
  "3. X：依次打开 https://x.com/notifications 与 https://x.com/messages ，检查是否有新的通知或私信，记录未读数量与要点。",
  "4. 全部只读：遇到任何弹窗、确认框、验证都不要点确认，只观察并记录。",
  "",
  "输出：在最终回复里产出一段简洁中文摘要，结构如下：",
  "- Gmail：新/未读邮件数量；需要关注的几封（发件人、主题、一句话说明）。",
  "- X：未读通知数、未读私信数、关键要点。",
  "- 异常：若某项登录失效、出现验证码/2FA/异常验证，明确报告该项「无法完成」，不要反复重试或尝试绕过。",
  "",
  "遇到登录失效、2FA、验证码、权限弹窗或支付等阻塞时，调用 orbit.handOff(reason) 停下，并在摘要中说明；绝不索取或输入明文密码。",
].join("\n");

const PAYLOAD = {
  workerKind: "sedna",
  goal: GOAL,
  instructions: INSTRUCTIONS,
  metadata: { mode: "agentic", taskKind: "morning-check" },
};

function resolveDataDir(): string {
  const envDir = process.env.PA_DATA_DIR?.trim();
  return envDir ? path.resolve(process.cwd(), envDir) : path.resolve(process.cwd(), "data");
}

function main(): void {
  const dataDir = resolveDataDir();
  const cronDbPath = path.join(dataDir, "cron.db");
  const arg = process.argv[2]?.trim() ?? "";

  const scheduler = new CronScheduler({ dbPath: cronDbPath, onTrigger: async () => {} });

  try {
    if (arg === "--list" || arg === "list") {
      const jobs = scheduler.listJobs();
      if (jobs.length === 0) {
        console.log("No cron jobs scheduled.");
      } else {
        for (const job of jobs) {
          console.log(
            `${job.name} [${job.actionKind}] expr="${job.scheduleExpr}" enabled=${job.enabled} next=${job.nextRunAt ?? "none"} last=${job.lastStatus ?? "never"}`,
          );
        }
      }
      return;
    }

    if (arg === "--remove" || arg === "remove") {
      const removed = scheduler.removeJob(JOB_NAME);
      console.log(removed ? `Removed cron job "${JOB_NAME}".` : `No cron job named "${JOB_NAME}".`);
      return;
    }

    if (arg === "--trigger-now" || arg === "trigger-now") {
      const db = openSqliteDb(cronDbPath);
      try {
        const result = db
          .prepare("UPDATE pa_cron_jobs SET next_run_at = ? WHERE name = ?")
          .run(new Date().toISOString(), JOB_NAME);
        console.log(
          result.changes > 0
            ? `Triggered "${JOB_NAME}" now: next_run_at set to ${new Date().toISOString()} (daemon fires within ~30s).`
            : `Cron job "${JOB_NAME}" not found — register it first.`,
        );
      } finally {
        db.close();
      }
      return;
    }

    // 默认：幂等注册。
    const existing = scheduler.listJobs().find((j) => j.name === JOB_NAME);
    if (existing) {
      scheduler.removeJob(JOB_NAME);
    }
    const job = scheduler.addJob({
      name: JOB_NAME,
      scheduleExpr: SCHEDULE_EXPR,
      actionKind: "worker_dispatch",
      payload: PAYLOAD,
    });
    const next = job.nextRunAt ? computeNextRunAt(SCHEDULE_EXPR, new Date()) : undefined;
    console.log(`Registered cron job "${job.name}"`);
    console.log(`  actionKind   = ${job.actionKind}`);
    console.log(`  scheduleExpr = ${job.scheduleExpr}`);
    console.log(`  nextRunAt    = ${job.nextRunAt ?? "none"} (next: ${next?.toISOString() ?? "n/a"})`);
    console.log(`  payload      = ${JSON.stringify(PAYLOAD)}`);
  } finally {
    scheduler.close();
  }
}

main();
