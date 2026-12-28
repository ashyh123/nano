import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "@pa/memory";
import type { LayeredCard } from "@pa/protocol";
import { ENV_LLM_API_KEYS } from "@pa/router";
import { TaskSupervisor } from "@pa/supervisor";
import { CronScheduler } from "./cron-scheduler.js";
import type { FeishuWsHealth } from "./feishu-adapter.js";
import { makeSystemCard } from "./formatter.js";
import { ReminderService } from "./reminder-service.js";

export interface BuildDoctorCardOptions {
  memory: MemoryStore;
  supervisor: TaskSupervisor;
  reminderService: ReminderService;
  cronScheduler: CronScheduler;
  feishuHealth?: FeishuWsHealth | null;
  repoRoot?: string;
  activeRouterSessions?: number;
  env?: Record<string, string | undefined>;
}

export function buildHelpCard(): LayeredCard {
  return makeSystemCard(
    "Nano 常用指令 (/help)",
    [
      "**诊断与会话**",
      "- `/doctor` — 系统健康自检（LLM / 飞书 WS / 会话池 / L1 Vector / Worktrees / 定时）",
      "- `/new` — 重置当前话题会话上下文",
      "- `/compact` — 压缩当前会话并写入 L2 摘要与 L3 归档",
      "- `/prompt-budget` — 查看 16KB 三区 System Prompt 预算占用",
      "- `/cost [today|7d|30d]` — 查看 LLM Token 用量、费用、KV-Cache 命中率与预算状态",
      "- `/trace <id>` — 按 traceId 或 sessionId 查看调用链 Span 明细",
      "- `/eval [status|run|failures]` — 查看反馈评估集统计、运行离线 Recall@5 评测或列出候选失败用例",
      "",
      "**记忆与 Dreaming**",
      "- `/slots` — 查看 L1 State Slots 当前权威状态",
      "- `/recap` — 查看最新 L2 Rolling Recap",
      "- `/graph <entity>` — 查询 L1 双时态上下文图谱实体及活跃/历史边",
      "- `/obelisk <关键词>` — 检索 Obelisk / L3 历史工程账本",
      "- `/ask [--qq] <问题>` — 查证浏览记录和书签（`--qq` 加上 QQ）并给出判断；相关片段会发送给云端模型",
      "- `/dream [status|diff|rollback|now [--force]|proposals|approve <id>|reject <id>]`",
      "",
      "**任务与 Worktrees**",
      "- `/tasks` — 查看任务状态",
      "- `/dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <目标>`",
      "- `/approve <id>` / `/deny <id>` / `/resume <id> [回答]` — 审批或恢复阻塞任务",
      "- `/msg <id> <内容>` / `/inspect <id>` — 向运行中 Worker 发指令或查看尾部输出",
      "- `/cancel-wave <waveId>` — 取消并行波次",
      "- `/worktrees [prune [--force]]` / `/merge <taskId>` / `/discard <taskId>`",
      "- `/undo [list|<taskId>]` — 查看可撤销快照检查点或回滚指定任务的文件变更",
      "- `/routes [limit]` / `/tern` (`/herdr`)",
      "",
      "**提醒与定时**",
      "- `/digest [flush]` — 查看待推送摘要队列或立即打包刷出简报",
      "- `/remind <时间> <内容>` / `/reminders [--all]` / `/remind snooze <id> [分钟]` / `/remind del <id>` / `/remind test`",
      "- `/cron [list|add|del]`",
      "",
      "**自治与 Mission Control**",
      "- `/center [refresh|reset]` — 刷新或重置 Today's Command Center 实时看板卡片",
      "- `/evo [skills|approve <slug>|disable <slug>|memory-ci]` — 管理结晶技能或运行 Memory CI 影子评测",
      "- `/draft [list|approve <id>|dismiss <id>]` — 查看、批准或忽略 Draft-First 待确认草稿",
      "- `/recipes [list|materialize <slug>]` — 查看程序化配方或导出 SKILL.md",
      "- `/mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>]` — 查看 Mission Control 状态、静音通知或调整自治等级",
    ].join("\n"),
  );
}

export async function buildDoctorCard(options: BuildDoctorCardOptions): Promise<LayeredCard> {
  const env = options.env ?? process.env;
  const sections: string[] = [];

  // 1. LLM 模型
  try {
    const detectedKeys = ENV_LLM_API_KEYS.filter((k) => {
      const value = env[k];
      return typeof value === "string" && value.trim().length > 0;
    });
    const provider =
      env.PA_PROVIDER?.trim() ||
      (env.GEMINI_API_KEY?.trim()
        ? "google"
        : env.DEEPSEEK_API_KEY?.trim()
          ? "deepseek"
          : "未设置");
    const model =
      env.PA_MODEL?.trim() ||
      (provider === "google"
        ? "gemini-4-helium"
        : provider === "deepseek"
          ? "deepseek-flash"
          : "未设置");
    const thinking = env.PA_THINKING_LEVEL?.trim() || "off";
    const fallback = env.PA_FALLBACK_MODELS?.trim() || "auto";
    sections.push(
      [
        "**LLM 模型**",
        `- Provider: ${provider} | Model: ${model} | Thinking: ${thinking}`,
        `- 已检测 Key: ${detectedKeys.length > 0 ? detectedKeys.join(", ") : "无"}`,
        `- Fallback: ${fallback}`,
      ].join("\n"),
    );
  } catch (err) {
    sections.push(`**LLM 模型**\n- 检查失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. 飞书连接
  if (options.feishuHealth) {
    const h = options.feishuHealth;
    const lines = [
      "**飞书连接**",
      `- 模式: ${h.mode} | 状态: ${h.state}`,
      `- WS 错误: ${h.wsErrorCount} (连续 ${h.consecutiveErrors}) | 重连次数: ${h.reconnectCount}`,
      `- 最近入站: ${h.lastInboundAt ?? "无"}`,
    ];
    if (h.lastError) {
      const shortErr = h.lastError.replace(/\s+/g, " ").trim().slice(0, 120);
      lines.push(`- 最近错误: ${shortErr}`);
    }
    sections.push(lines.join("\n"));
  } else {
    sections.push("**飞书连接**\n- 未启用");
  }

  // 3. Tern / Herdr (fast fs.existsSync only)
  try {
    const ternSock =
      env.TERN_SOCKET_PATH?.trim() ||
      env.TERN_DAEMON_SOCKET?.trim() ||
      path.join(os.homedir(), ".config", "tern", "tern.sock");
    const herdrSock =
      env.HERDR_SOCKET_PATH?.trim() || path.join(os.homedir(), ".config", "herdr", "herdr.sock");
    const ternExists = fs.existsSync(ternSock);
    const herdrExists = fs.existsSync(herdrSock);
    const ternStatus = ternExists ? "存在" : "未找到（direct spawn 自动降级已启用）";
    const herdrStatus = herdrExists ? "存在" : "未找到";
    sections.push(
      [
        "**Tern / Herdr**",
        `- Tern Socket: ${ternStatus} (${ternSock})`,
        `- Herdr Socket: ${herdrStatus} (${herdrSock})`,
      ].join("\n"),
    );
  } catch (err) {
    sections.push(
      `**Tern / Herdr**\n- 检查失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Run async read-only probes in parallel
  const [obeliskResult, worktreesResult] = await Promise.allSettled([
    options.memory.obelisk.status(),
    options.supervisor.listWorktrees(options.repoRoot),
  ]);

  // 4. Obelisk 账本
  if (obeliskResult.status === "fulfilled") {
    const st = obeliskResult.value;
    const shortDetail = st.detail.replace(/\s+/g, " ").trim().slice(0, 140);
    sections.push(
      [
        "**Obelisk 账本**",
        `- Available: ${st.available} | Source: ${st.source}`,
        `- 详情: ${shortDetail || "无"}`,
      ].join("\n"),
    );
  } else {
    const reason =
      obeliskResult.reason instanceof Error
        ? obeliskResult.reason.message
        : String(obeliskResult.reason);
    sections.push(`**Obelisk 账本**\n- 检查失败: ${reason}`);
  }

  // 5. 任务状态
  try {
    const tasks = options.supervisor.listTasks();
    const blocked = tasks.filter((t) => t.status === "blocked");
    const queued = tasks.filter((t) => t.status === "queued");
    const failed = tasks.filter((t) => t.status === "failed");
    const active = tasks.filter(
      (t) => t.status === "running" || t.status === "blocked" || t.status === "queued",
    );
    const lines = [
      "**任务状态**",
      `- 活跃: ${active.length} | 阻塞: ${blocked.length} | 排队: ${queued.length} | 失败: ${failed.length}`,
    ];
    if (options.activeRouterSessions !== undefined) {
      lines.push(`- Router 会话池: ${options.activeRouterSessions} 个活跃会话`);
    }
    if (blocked.length > 0) {
      const ids = blocked
        .slice(0, 5)
        .map((t) => t.taskId)
        .join(", ");
      const more = blocked.length > 5 ? ` 等 ${blocked.length} 个` : "";
      lines.push(`- 阻塞任务: ${ids}${more}（可用 /approve <id> 或 /deny <id> 处理）`);
    }
    sections.push(lines.join("\n"));
  } catch (err) {
    sections.push(`**任务状态**\n- 检查失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 6. Worktrees
  if (worktreesResult.status === "fulfilled") {
    const orphans = worktreesResult.value.filter((wt) => wt.state === "orphan");
    const hint = orphans.length > 0 ? "（可运行 /worktrees prune 清理）" : "";
    sections.push(`**Worktrees**\n- Orphan: ${orphans.length}${hint}`);
  } else {
    const reason =
      worktreesResult.reason instanceof Error
        ? worktreesResult.reason.message
        : String(worktreesResult.reason);
    sections.push(`**Worktrees**\n- 检查失败: ${reason}`);
  }

  // 7. 定时与记忆
  try {
    const enabledReminders = options.reminderService.listReminders({
      includeDisabled: false,
    }).length;
    const cronCount = options.cronScheduler.listJobs().length;
    const dream = options.memory.dream.getStatus();
    const lastRunDate = dream.latestRun?.runDate ?? "无";
    const proposalHint = dream.pendingL0ProposalCount > 0 ? "（可用 /dream proposals 查看）" : "";
    const vecStats = options.memory.l1.vectors.stats();
    const vecProvider = vecStats.providerModel
      ? `${vecStats.providerModel} (${vecStats.dims}d)`
      : "disabled";
    sections.push(
      [
        "**定时与记忆**",
        `- 启用提醒: ${enabledReminders} | Cron 任务: ${cronCount}`,
        `- Dreaming: 最近运行 ${lastRunDate} | 待审批 L0 提案: ${dream.pendingL0ProposalCount}${proposalHint}`,
        `- L1 Vector: engine=${vecStats.vec0Available ? "sqlite-vec" : "pure-ts"} | model=${vecProvider} | indexed=${vecStats.indexedCount}`,
      ].join("\n"),
    );
  } catch (err) {
    sections.push(
      `**定时与记忆**\n- 检查失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return makeSystemCard("Nano 健康自检 (/doctor)", sections.join("\n\n"));
}
