import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore } from "../packages/memory/dist/index.js";
import { PiRouterModelBackend, ThinRouter } from "../packages/router/dist/index.js";
import { CronScheduler, ReminderService } from "../packages/channels/dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  let mode = "baseline";
  let out = "";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--mode" && argv[i + 1]) {
      mode = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--out" && argv[i + 1]) {
      out = argv[i + 1];
      i += 1;
    }
  }
  if (mode !== "baseline" && mode !== "ptc") {
    throw new Error(`Invalid --mode "${mode}": expected baseline or ptc`);
  }
  if (!out) {
    throw new Error("Missing required --out <path>");
  }
  return { mode, out };
}

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const text = fs.readFileSync(envPath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

function makeNoiseTurns(tag, count) {
  const lines = [];
  for (let i = 1; i <= count; i += 1) {
    lines.push(
      JSON.stringify({
        turn: i,
        role: i % 2 === 1 ? "user" : "assistant",
        topic: tag,
        text: `[${tag}#${i}] Checked package build cache, reviewed TypeScript diagnostics, confirmed incremental emit timings, and validated module graph consistency across workspace packages without unexpected drift.`,
      }),
    );
  }
  return lines;
}

function buildSeedTranscript({ sessionId, summary, topic, failures, files, extraNote }) {
  const lines = [
    JSON.stringify({ type: "meta", sessionId, summary, topic, failures, files }),
    ...makeNoiseTurns(topic, 12),
  ];
  for (const f of failures) {
    lines.push(
      JSON.stringify({
        type: "failure",
        sessionId,
        code: f.code,
        reason: f.reason,
        file: f.file,
      }),
    );
  }
  if (extraNote) {
    lines.push(JSON.stringify({ type: "note", sessionId, text: extraNote }));
  }
  return lines.join("\n");
}

function seedFixture(tempDir) {
  const l0Dir = path.join(tempDir, "l0");
  fs.mkdirSync(l0Dir, { recursive: true });
  fs.writeFileSync(
    path.join(l0Dir, "identity.md"),
    "# Nano\nPersonal AI agent controlling macOS and bridging Feishu.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(l0Dir, "rules.md"),
    "# Rules\nBe concise and accurate. Always verify numbers from tools.\n",
    "utf8",
  );

  const memory = new MemoryStore({
    l0Dir,
    dbPath: path.join(tempDir, "memory.db"),
    obelisk: { binPath: path.join(tempDir, "no-obelisk") },
  });

  // L1 State Slots: 12 total (3 mention feishu, 2 mention worktree)
  const slots = [
    ["channel.feishu.mode", "websocket长连接模式，已启用图片与卡片回调"],
    ["channel.feishu.thread", "auto 线程回复模式，异常自动回退普通消息"],
    ["channel.feishu.media", "feishu 出站图片上限 10MB，最多 4 张"],
    ["git.worktree.strategy", "默认 squash 合并，禁止自动 stash"],
    ["git.worktree.orphan_age", "孤儿 worktree 保护阈值 10 分钟"],
    ["router.model", "google/gemini-4-helium"],
    ["router.thinking", "off (mapped to MINIMAL)"],
    ["herdr.pool.order", "agy -> codex -> devin"],
    ["dream.schedule", "daily 23:00 local time"],
    ["user.os", "macOS on MacBook Pro (10 cores)"],
    ["user.lang", "zh-CN concise replies"],
    ["project.repo", "/Users/ashyh666/projects/personal-agent"],
  ];
  for (const [k, v] of slots) {
    memory.l1.slots.setSlot(k, v, "seed");
  }

  // L1 Narratives: 18 total (4 mention feishu, 4 mention worktree, 10 other)
  const baseTime = Date.parse("2026-12-20T10:00:00.000Z");
  const narratives = [
    ["feishu 群聊里启用了话题回复，避免主聊天流刷屏。", ["feishu", "ux"]],
    ["用户反馈 feishu 卡片脚标需要展示耗时与 token 统计。", ["feishu", "telemetry"]],
    ["排查了 feishu 发出图片缺少 im:resource 权限时的 403 降级逻辑。", ["feishu", "media"]],
    ["验证了 feishu 弹窗提醒按钮能够正确触发 snooze 命令。", ["feishu", "reminder"]],
    ["完成了 git worktree 合并前脏工作区拦截，绝不静默 stash。", ["worktree", "git"]],
    ["修复了 worktree 合并冲突后使用 git reset --merge 回滚。", ["worktree", "git"]],
    ["启动时扫描 .pa-worktrees 发现 10 个历史孤儿 worktree 目录。", ["worktree", "cleanup"]],
    ["并发合并同一个 repoRoot 的 worktree 时通过互斥锁串行化。", ["worktree", "concurrency"]],
    ["调整了 Router System Prompt 的 Zone C 上限为 1500 字节。", ["router", "budget"]],
    ["升级了 herdr 溢出池，agy 冷却后自动切到 codex。", ["herdr", "pool"]],
    ["为 devin CLI 增加了 --sandbox 参数避免权限拦截。", ["herdr", "devin"]],
    ["将 AI Studio 的密钥切换为 Ultra Tier 1 账户。", ["llm", "google"]],
    ["发现 pi-ai 对 gemini-4 发送 thinkingBudget:0 会超时。", ["llm", "bug"]],
    ["封装了 MacOsPopupRunner，采用 osascript on run argv 防注入。", ["reminder", "macos"]],
    ["为 CronScheduler 增加了 once:<ISO> 一次性定时任务支持。", ["reminder", "cron"]],
    ["每晚 23:00 触发 Dreaming 离线整理记忆到 Zone B。", ["dream", "memory"]],
    ["删除了不兼容的旧版 hermes state.db，obelisk 重建恢复正常。", ["obelisk", "cleanup"]],
    ["将端到端测试里的 obelisk 扫描做了 mock，单测从 45s 降到 7s。", ["testing", "perf"]],
  ];
  narratives.forEach(([content, tags], idx) => {
    memory.l1.narratives.append(
      content,
      tags,
      1.0,
      new Date(baseTime + idx * 60_000).toISOString(),
    );
  });

  // L3 Archived Sessions: 10 total (5 with failures, 5 clean)
  const sessions = [
    {
      id: "sess-01",
      topic: "setup",
      summary: "Initial repo bootstrap and package DAG setup",
      files: ["package.json", "tsconfig.json"],
      failures: [],
    },
    {
      id: "sess-02",
      topic: "google-model",
      summary: "Switched router to gemini-4-helium; hit 503 and timeout",
      files: ["packages/workers/src/google-models.ts", "packages/router/src/router.ts"],
      failures: [
        { code: 503, reason: "HTTP 503 UNAVAILABLE high demand", file: "packages/workers/src/google-models.ts" },
        { code: 28, reason: "curl timeout after 15s on thinkingBudget:0", file: "packages/router/src/router.ts" },
      ],
    },
    {
      id: "sess-03",
      topic: "worktree-docs",
      summary: "Documented worktree merge strategy and branch naming",
      files: ["docs/architecture.md"],
      failures: [],
      extraNote: "Discussed worktree squash vs ff-only policy without any error.",
    },
    {
      id: "sess-04",
      topic: "feishu-card",
      summary: "Feishu card update error during progress streaming",
      files: ["packages/channels/src/feishu-adapter.ts"],
      failures: [
        { code: 500, reason: "feishu updateCard HTTP 500 internal error", file: "packages/channels/src/feishu-adapter.ts" },
      ],
    },
    {
      id: "sess-05",
      topic: "dream-cron",
      summary: "Configured nightly DreamScheduler at 23:00",
      files: ["packages/memory/src/dreaming.ts"],
      failures: [],
    },
    {
      id: "sess-06",
      topic: "feishu-timeout",
      summary: "Feishu media upload timeout and Gemini 503 spike",
      files: ["packages/channels/src/feishu-adapter.ts", "packages/workers/src/google-models.ts"],
      failures: [
        { code: 28, reason: "curl timeout 20001ms contacting feishu endpoint", file: "packages/channels/src/feishu-adapter.ts" },
        { code: 503, reason: "503 high demand retry exhausted", file: "packages/workers/src/google-models.ts" },
      ],
    },
    {
      id: "sess-07",
      topic: "feishu-thread",
      summary: "Enabled Feishu reply_in_thread mode cleanly",
      files: ["packages/channels/src/feishu-adapter.ts"],
      failures: [],
      extraNote: "Reviewed feishu thread reply formatting with zero failures.",
    },
    {
      id: "sess-08",
      topic: "worktree-conflict",
      summary: "Git worktree squash merge conflict rolled back safely",
      files: ["packages/supervisor/src/git-worktree.ts"],
      failures: [
        { code: 1, reason: "git worktree merge conflict in router.ts", file: "packages/supervisor/src/git-worktree.ts" },
      ],
    },
    {
      id: "sess-09",
      topic: "herdr-timeout",
      summary: "Herdr pane timeout during worktree worker startup",
      files: ["packages/supervisor/src/herdr-adapter.ts", "packages/supervisor/src/git-worktree.ts"],
      failures: [
        { code: 124, reason: "timeout waiting for herdr pane inside worktree", file: "packages/supervisor/src/herdr-adapter.ts" },
      ],
    },
    {
      id: "sess-10",
      topic: "popup-reminder",
      summary: "Added macOS popup reminder scheduling and snooze",
      files: ["packages/channels/src/macos-popup.ts", "packages/channels/src/reminder-service.ts"],
      failures: [],
    },
  ];

  sessions.forEach((s, idx) => {
    const createdAt = new Date(baseTime + idx * 3_600_000).toISOString();
    memory.l3.appendSession({
      id: s.id,
      channel: "feishu",
      summary: s.summary,
      transcriptJsonl: buildSeedTranscript({
        sessionId: s.id,
        summary: s.summary,
        topic: s.topic,
        failures: s.failures,
        files: s.files,
        extraNote: s.extraNote,
      }),
      createdAt,
    });
    for (const filePath of s.files) {
      memory.l3.appendFileTrail({
        sessionId: s.id,
        filePath,
        changeType: "modified",
        diffSummary: `Updated ${filePath} in ${s.id}`,
        createdAt,
      });
    }
    for (const f of s.failures) {
      memory.l3.appendFailure({
        taskId: `task-${s.id}`,
        workerKind: "pi",
        commandOrAction: f.file,
        exitCode: f.code,
        stderr: f.reason,
        createdAt,
      });
    }
  });

  // Reminders: 6 total (4 enabled, 2 disabled)
  const cronScheduler = new CronScheduler({
    dbPath: path.join(tempDir, "cron.db"),
    onTrigger: async () => {},
  });
  const reminderService = new ReminderService({
    cronScheduler,
    popupRunner: {
      show: async () => ({ shown: true, action: "dismissed" }),
    },
  });
  const r1 = reminderService.createReminder({ when: "in:2h", message: "喝水休息一下", title: "健康提醒" });
  const r2 = reminderService.createReminder({ when: "in:4h", message: "检查飞书群反馈", title: "巡检提醒" });
  reminderService.createReminder({ when: "daily:09:30", message: "开站会", title: "站会提醒" });
  reminderService.createReminder({ when: "daily:22:30", message: "准备休息", title: "晚安提醒" });
  const r5 = reminderService.createReminder({ when: "in:6h", message: "已完成的旧提醒A", title: "旧提醒A" });
  const r6 = reminderService.createReminder({ when: "in:8h", message: "已完成的旧提醒B", title: "旧提醒B" });
  cronScheduler.setEnabled(r5.name, false);
  cronScheduler.setEnabled(r6.name, false);
  void r1;
  void r2;

  return { memory, cronScheduler, reminderService };
}

const TASKS = [
  {
    id: "T1",
    name: "Multi-source cross-join",
    prompt:
      "统计并精简汇总（10行内）：(1) L1 记忆中提到 feishu 的条目总数（槽位+叙事）；(2) L3 账本中记录了报错（failures 非空）的会话总数；(3) 当前启用中的定时提醒总数；并列出所有报错会话的 sessionId 和简要原因。只基于工具查到的真实数据回答。",
    check(answer) {
      const hasSessions = ["sess-02", "sess-04", "sess-06", "sess-08", "sess-09"].every((id) =>
        answer.includes(id),
      );
      return {
        hasAll5ErrorSessions: hasSessions,
        mentions7Feishu: /\b7\b/.test(answer),
        mentions5ErrorCount: /\b5\b/.test(answer),
        mentions4Reminders: /\b4\b/.test(answer),
      };
    },
  },
  {
    id: "T2",
    name: "Fan-out drilldown + aggregation",
    prompt:
      "排查 L3 账本里所有包含 timeout 或 503 的报错会话：逐个查看详情，统计符合条件的会话数、这些会话里的总报错次数、以及涉及的不重复文件路径清单，给我一份精简汇总。只基于工具查到的真实数据回答。",
    check(answer) {
      const matched = ["sess-02", "sess-06", "sess-09"];
      const files = [
        "packages/workers/src/google-models.ts",
        "packages/router/src/router.ts",
        "packages/channels/src/feishu-adapter.ts",
        "packages/supervisor/src/herdr-adapter.ts",
        "packages/supervisor/src/git-worktree.ts",
      ];
      return {
        hasAll3MatchedSessions: matched.every((id) => answer.includes(id)),
        excludesSess04: !answer.includes("sess-04"),
        mentions5TotalFailures: /\b5\b/.test(answer),
        uniqueFilesHit: files.filter((f) => answer.includes(f)).length,
        uniqueFilesExpected: files.length,
      };
    },
  },
  {
    id: "T3",
    name: "Multi-source deduped filtering",
    prompt:
      "分别检索 L1 记忆和 L3 账本里与 worktree 相关的内容，按来源（L1 槽位 / L1 叙事 / L3 会话）给出各自精确条数，并列出所有涉及的不重复文件路径清单。只基于工具查到的真实数据回答。",
    check(answer) {
      const files = [
        "docs/architecture.md",
        "packages/supervisor/src/git-worktree.ts",
        "packages/supervisor/src/herdr-adapter.ts",
      ];
      return {
        mentions2Slots: /\b2\b/.test(answer),
        mentions4Narratives: /\b4\b/.test(answer),
        mentions3Sessions: /\b3\b/.test(answer),
        uniqueFilesHit: files.filter((f) => answer.includes(f)).length,
        uniqueFilesExpected: files.length,
      };
    },
  },
  {
    id: "T4",
    name: "Simple 1-step control",
    prompt: "我现在有哪些启用中的定时提醒？直接列出来。",
    check(answer) {
      const expected = ["喝水", "飞书", "站会", "休息"];
      const excluded = ["旧提醒A", "旧提醒B"];
      return {
        enabledMatched: expected.filter((s) => answer.includes(s)).length,
        enabledExpected: expected.length,
        excludedDisabled: excluded.every((s) => !answer.includes(s)),
      };
    },
  },
];

async function runSingleTask({ mode, task, tempDir }) {
  const { memory, cronScheduler, reminderService } = seedFixture(tempDir);
  const backend = new PiRouterModelBackend({ cwd: tempDir, persistSession: false });
  const routerOpts = {
    memory,
    backend,
    reminders: reminderService,
    cwd: tempDir,
    persistSession: false,
  };
  if (mode === "ptc") {
    routerOpts.enablePtc = true;
  } else {
    routerOpts.enablePtc = false;
  }
  const router = new ThinRouter(routerOpts);

  const toolCalls = [];
  const origCreateTools = router.createRouterTools.bind(router);
  router.createRouterTools = () => {
    const tools = origCreateTools();
    return tools.map((tool) => ({
      ...tool,
      execute: async (toolCallId, params, signal, onUpdate, ctx) => {
        const t0 = Date.now();
        let res;
        let errText;
        try {
          res = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
        } catch (err) {
          errText = err instanceof Error ? err.message : String(err);
          toolCalls.push({
            name: tool.name,
            durationMs: Date.now() - t0,
            resultBytes: 0,
            isError: true,
            error: errText,
          });
          throw err;
        }
        const serialized = JSON.stringify(res?.content ?? res ?? "");
        const resultBytes = Buffer.byteLength(serialized, "utf8");
        const text =
          Array.isArray(res?.content) && res.content[0]?.type === "text"
            ? String(res.content[0].text)
            : "";
        const isError = /"error"\s*:/.test(text);
        let ptcMeta;
        if (tool.name === "run_code" && text) {
          try {
            const parsed = JSON.parse(text);
            ptcMeta = {
              ok: parsed.ok,
              toolCalls: parsed.toolCalls,
              toolBreakdown: parsed.toolBreakdown,
              truncated: parsed.truncated,
              durationMs: parsed.durationMs,
              error: parsed.error,
            };
          } catch {
            // ignore non-json
          }
        }
        toolCalls.push({
          name: tool.name,
          durationMs: Date.now() - t0,
          resultBytes,
          isError,
          ...(ptcMeta ? { ptcMeta } : {}),
        });
        return res;
      },
    }));
  };

  const startedAt = Date.now();
  let answer = "";
  let telemetry = null;
  let error = null;
  try {
    const res = await router.handleMessage(task.prompt);
    const dialogue = res.cards.find((c) => c.kind === "dialogue");
    answer = dialogue?.body ?? res.cards.map((c) => c.body).join("\n");
    telemetry = res.telemetry ?? dialogue?.telemetry ?? null;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    const durationMs = Date.now() - startedAt;
    await router.resetSession().catch(() => {});
    reminderService.close();
    cronScheduler.close();
    memory.close();

    const toolBreakdown = {};
    let totalToolResultBytes = 0;
    let toolErrors = 0;
    for (const tc of toolCalls) {
      toolBreakdown[tc.name] = (toolBreakdown[tc.name] ?? 0) + 1;
      totalToolResultBytes += tc.resultBytes;
      if (tc.isError) toolErrors += 1;
    }

    return {
      taskId: task.id,
      name: task.name,
      mode,
      durationMs,
      telemetry,
      toolCallCount: toolCalls.length,
      toolBreakdown,
      toolErrors,
      totalToolResultBytes,
      toolCalls,
      answer,
      checks: error ? null : task.check(answer),
      error,
    };
  }
}

async function main() {
  loadEnvFile(path.join(REPO_ROOT, ".env"));
  const { mode, out } = parseArgs(process.argv.slice(2));
  const results = [];

  for (const task of TASKS) {
    let attempt = 0;
    let result = null;
    while (attempt < 2) {
      attempt += 1;
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `nano-ptc-${mode}-${task.id}-`));
      try {
        result = await runSingleTask({ mode, task, tempDir });
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      if (!result.error || !/503|UNAVAILABLE|overloaded|high demand/i.test(result.error)) {
        break;
      }
      console.error(`[${mode}/${task.id}] transient error on attempt ${attempt}, retrying...`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    result.attempts = attempt;
    results.push(result);
    console.log(
      `[${mode}/${task.id}] ${result.error ? "ERROR" : "OK"} ` +
        `dur=${result.durationMs}ms ` +
        `in=${result.telemetry?.inputTokens ?? "?"} ` +
        `out=${result.telemetry?.outputTokens ?? "?"} ` +
        `tot=${result.telemetry?.totalTokens ?? "?"} ` +
        `tools=${result.toolCallCount} ` +
        `toolBytes=${result.totalToolResultBytes}B ` +
        `breakdown=${JSON.stringify(result.toolBreakdown)}`,
    );
  }

  const summary = {
    mode,
    model: `${process.env.PA_PROVIDER ?? ""}/${process.env.PA_MODEL ?? ""}`,
    thinkingLevel: process.env.PA_THINKING_LEVEL ?? "off",
    timestamp: new Date().toISOString(),
    totals: {
      durationMs: results.reduce((s, r) => s + r.durationMs, 0),
      inputTokens: results.reduce((s, r) => s + (r.telemetry?.inputTokens ?? 0), 0),
      outputTokens: results.reduce((s, r) => s + (r.telemetry?.outputTokens ?? 0), 0),
      totalTokens: results.reduce((s, r) => s + (r.telemetry?.totalTokens ?? 0), 0),
      toolCallCount: results.reduce((s, r) => s + r.toolCallCount, 0),
      totalToolResultBytes: results.reduce((s, r) => s + r.totalToolResultBytes, 0),
      errors: results.filter((r) => Boolean(r.error)).length,
    },
    results,
  };

  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(summary, null, 2), "utf8");
  console.log(`\nSaved benchmark report to ${out}`);
  console.log("Totals:", JSON.stringify(summary.totals));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
