import { randomUUID } from "node:crypto";
import { LayeredCardSchema } from "@pa/protocol";
import { syncAllBrowserProfiles } from "./browser-collector.js";
import { fetchBrowserPages } from "./browser-pages.js";
import type { DaemonContext, InboundCommand } from "./daemon-context.js";
import { buildDoctorCard, buildHelpCard } from "./doctor-card.js";
import { makeSystemCard } from "./formatter.js";
import { syncQqViaSsh } from "./qq-ssh-collector.js";
import { parseQqAllowlist } from "./qq-webhook.js";
import { formatTasksBody, formatTernStatusBody } from "./task-format.js";

export async function handleWorkspaceCommand(
  ctx: DaemonContext,
  command: InboundCommand,
): Promise<boolean> {
  const { line, reply, sendReply, sessionKey } = command;
  const {
    commandCenter,
    cronScheduler,
    feishu,
    memory,
    reminderService,
    repoRoot,
    routerPool,
    runOnSessionQueue,
    supervisor,
    tern,
  } = ctx;

  if (line === "/new") {
    await routerPool.resetSession(sessionKey);
    await sendReply(makeSystemCard("New Session", "Started a fresh persistent Router session."));
    return true;
  }

  if (line === "/compact") {
    const compacted = await runOnSessionQueue(sessionKey, null, (sessionRouter) =>
      sessionRouter.triggerAutoCompaction(),
    );
    if (compacted) {
      await reply(makeSystemCard("Session Compacted", "Triggered Router session compaction."));
    } else {
      await sendReply(
        makeSystemCard("Compaction Skipped", "No active Pi session to compact yet."),
      );
    }
    return true;
  }

  if (line === "/center" || line.startsWith("/center ")) {
    const arg = line.slice("/center".length).trim().toLowerCase();
    if (arg === "reset") {
      commandCenter.reset();
      await sendReply(
        makeSystemCard("Command Center Reset", "Cleared saved command-center.json state."),
      );
      return true;
    }
    if (!arg || arg === "refresh") {
      try {
        const result = await commandCenter.refreshNow();
        const status = result.updated
          ? `updated (${result.messageId ?? "unknown"})`
          : result.sent
            ? `sent (${result.messageId ?? "unknown"})`
            : "preview-only (no live adapter)";
        await sendReply(
          LayeredCardSchema.parse({
            ...result.card,
            body: `Status: ${status}\n\n${result.card.body}`,
          }),
        );
      } catch (err) {
        await sendReply(
          makeSystemCard(
            "Command Center Error",
            err instanceof Error ? err.message : String(err),
          ),
        );
      }
      return true;
    }
    await sendReply(makeSystemCard("Usage", "/center [refresh|reset]"));
    return true;
  }

  if (line === "/mode" || line.startsWith("/mode ")) {
    const arg = line.slice("/mode".length).trim().toLowerCase();
    if (!arg) {
      const current = memory.items.getExecutionMode();
      await sendReply(
        makeSystemCard(
          "执行挡位（Execution Mode）",
          [
            `当前挡位：**\`${current}\`**`,
            "",
            "- `fast`：优先低成本/快速模型（升档阈值 `0.85`）",
            "- `balanced`：默认均衡挡位（升档阈值 `0.68`）",
            "- `ultimate`：复杂推理优先前沿模型（升档阈值 `0.25`）",
            "",
            "切换命令：`/mode fast`、`/mode balanced` 或 `/mode ultimate`",
            "注：命中 `local_only_sensitive` 时仍强制本地 MLX 或 Fail-Closed，不受挡位影响。",
          ].join("\n"),
        ),
      );
      return true;
    }
    if (arg === "fast" || arg === "balanced" || arg === "ultimate") {
      const saved = memory.items.setExecutionMode(arg);
      await sendReply(
        makeSystemCard(
          "执行挡位已切换",
          `已持久化为 **\`${saved}\`**（\`local_only_sensitive\` 隐私红线始终优先）。`,
        ),
      );
      return true;
    }
    await sendReply(
      makeSystemCard("用法提示", "支持挡位：`/mode fast`、`/mode balanced`、`/mode ultimate`"),
    );
    return true;
  }

  if (line === "/item" || line.startsWith("/item ")) {
    const arg = line.slice("/item".length).trim();
    const tokens = arg ? arg.split(/\s+/) : [];
    const sub = (tokens[0] ?? "list").toLowerCase();

    if (sub === "list") {
      const items = memory.items.listItems({ limit: 20 });
      if (items.length === 0) {
        await sendReply(
          makeSystemCard(
            "Project Items（项目空间）",
            "暂无项目空间。示例：\n`/item new nano-v3 重构记忆层 | 保持 16KB 预算并补齐回归测试`",
          ),
        );
        return true;
      }
      const rows = items.map(
        (it) =>
          `- **\`${it.slug}\`** [${it.status}] · ${it.title}（资料 ${it.materials.length} / 交付 ${it.deliveries.length}）`,
      );
      await sendReply(
        makeSystemCard(
          "Project Items（项目空间）",
          `${rows.join("\n")}\n\n查看详情：\`/item show <slug>\``,
        ),
      );
      return true;
    }

    if (sub === "new" && tokens.length >= 3) {
      const slug = (tokens[1] ?? "").toLowerCase();
      const rest = arg.replace(/^new\s+\S+\s+/i, "").trim();
      const [rawTitle, rawGoal] = rest.includes("|") ? rest.split("|", 2) : [rest, rest];
      const title = (rawTitle ?? "").trim();
      const goal = (rawGoal ?? "").trim() || title;
      try {
        const item = memory.items.upsertItem({ slug, title, goal, status: "in_progress" });
        await sendReply(
          makeSystemCard(
            "已创建项目空间",
            [
              `Slug: \`${item.slug}\``,
              `标题: ${item.title}`,
              `目标: ${item.goal}`,
              `状态: \`${item.status}\``,
            ].join("\n"),
          ),
        );
      } catch (err) {
        await sendReply(
          makeSystemCard("创建项目空间失败", err instanceof Error ? err.message : String(err)),
        );
      }
      return true;
    }

    if (sub === "show" && tokens[1]) {
      const item = memory.items.getItem(tokens[1]);
      if (!item) {
        await sendReply(makeSystemCard("未找到项目空间", `不存在 \`${tokens[1]}\`。`));
        return true;
      }
      const parts = [
        `**${item.title}** (\`${item.slug}\` · \`${item.status}\`)`,
        `目标：${item.goal}`,
        ...(item.workspacePath ? [`目录：\`${item.workspacePath}\``] : []),
        "",
        "**活简报 `context.md`：**",
        item.contextMd.trim() || "（空）",
        "",
        `**参考资料 (${item.materials.length})**：${
          item.materials
            .slice(-5)
            .map((m) => `\`${m.location}\``)
            .join("、") || "无"
        }`,
        `**交付物 (${item.deliveries.length})**：${
          item.deliveries
            .slice(-5)
            .map((d) => `\`${d.location}\``)
            .join("、") || "无"
        }`,
      ];
      await sendReply(makeSystemCard(`Item · ${item.slug}`, parts.join("\n")));
      return true;
    }

    if (sub === "context" && tokens.length >= 3) {
      const slug = tokens[1] ?? "";
      const note = arg.replace(/^context\s+\S+\s+/i, "").trim();
      const updated = memory.items.updateContext(slug, note, { append: true });
      await sendReply(
        makeSystemCard(
          updated ? "已追加项目简报" : "未找到项目空间",
          updated
            ? `\`${updated.slug}\` 的 \`context.md\` 已更新（当前 ${Buffer.byteLength(updated.contextMd, "utf8")} B / 2,048 B）。`
            : `不存在 \`${slug}\`。`,
        ),
      );
      return true;
    }

    if (sub === "done" && tokens[1]) {
      const updated = memory.items.setStatus(tokens[1], "completed");
      await sendReply(
        makeSystemCard(
          updated ? "项目空间已完成" : "未找到项目空间",
          updated
            ? `\`${updated.slug}\` 状态已更新为 \`completed\`。`
            : `不存在 \`${tokens[1]}\`。`,
        ),
      );
      return true;
    }

    await sendReply(
      makeSystemCard(
        "Item 用法",
        [
          "- `/item list`：列出项目空间",
          "- `/item new <slug> <标题> | <目标>`：创建项目空间",
          "- `/item show <slug>`：查看目标、`context.md`、资料与交付物",
          "- `/item context <slug> <补充说明>`：追加滚动简报",
          "- `/item done <slug>`：标记完成",
        ].join("\n"),
      ),
    );
    return true;
  }

  if (line === "/vault" || line.startsWith("/vault ")) {
    const arg = line.slice("/vault".length).trim().toLowerCase();
    if (arg === "fetch-pages") {
      if (!command.vaultOwner) {
        await sendReply(
          makeSystemCard("Personal Vault", "仅限已授权的 Vault 主人在私聊中抓取网页。"),
        );
        return true;
      }
      const stats = await fetchBrowserPages(memory.vault, { maxPerRun: Infinity });
      await sendReply(makeSystemCard("Personal Vault 网页抓取完成", JSON.stringify(stats)));
      return true;
    }
    if (arg === "sync" || arg === "sync browser" || arg === "sync qq") {
      const lines: string[] = [];
      if (arg === "sync" || arg === "sync browser") {
        const summaries = await syncAllBrowserProfiles(memory.vault, {
          privacyTier: "local_only_sensitive",
        });
        if (summaries.length === 0) {
          lines.push("- **浏览器**: 未发现可同步的 Ego-lite / Sedna Profile");
        } else {
          for (const s of summaries) {
            lines.push(
              [
                `- **${s.profile}**`,
                `历史: +${s.historyInserted} / ~${s.historyUpdated} (过滤噪音 ${s.historySkippedNoise}, 拦截 ${s.historySkippedBlocked})`,
                `书签: +${s.bookmarksInserted} / 跳过 ${s.bookmarksUnchanged + s.bookmarksSkippedNoise}`,
                ...(s.error ? [`⚠️ ${s.error}`] : []),
              ].join(" | "),
            );
          }
        }
      }
      if (arg === "sync qq" || (arg === "sync" && process.env.PA_QQ_SYNC_ENABLED === "1")) {
        const qqSummary = await syncQqViaSsh(memory.vault, {
          allowGroups: parseQqAllowlist(process.env.PA_QQ_ALLOW_GROUPS),
          privacyTier: "local_only_sensitive",
        });
        lines.push(
          [
            `- **QQ (${qqSummary.host})**`,
            `拉取 ${qqSummary.fetched} | 新增 +${qqSummary.inserted} | 未变 ${qqSummary.unchanged} | 过滤 ${qqSummary.skippedFiltered}`,
            `游标 seq: ${qqSummary.fromSeq} → ${qqSummary.toSeq}`,
            ...(qqSummary.error ? [`⚠️ ${qqSummary.error}`] : []),
          ].join(" | "),
        );
      }
      await sendReply(
        makeSystemCard(
          "Personal Vault 同步完成",
          `${lines.join("\n")}\n\n隐私级别默认锁定为 \`local_only_sensitive\`（仅本地 FTS5 / 本地 MLX，绝不发送云端）。`,
        ),
      );
      return true;
    }

    const stats = memory.vault.getStats();
    const sourceLines =
      stats.bySource.length > 0
        ? stats.bySource
            .slice(0, 12)
            .map(
              (s) =>
                `- \`${s.sourceId}\` (${s.domain} · \`${s.privacyTier}\`): **${s.itemCount}** 条 (${s.bytes} B)`,
            )
        : ["- 暂无入库数据。发送 `/vault sync` 可增量同步 Ego-lite / Sedna 浏览器。"];
    const tierSummary = Object.entries(stats.byPrivacyTier)
      .map(([k, v]) => `\`${k}\`: ${v}`)
      .join(", ");
    await sendReply(
      makeSystemCard(
        "Personal Vault 概览",
        [
          `总计: **${stats.totalItems}** 条 / **${stats.totalChunks}** 切片 / **${stats.totalEmbeddings}** 量化向量 / **${stats.totalBytes}** B`,
          ...(tierSummary ? [`隐私分布: ${tierSummary}`] : []),
          "",
          ...sourceLines,
          ...(command.vaultOwner
            ? ["", "一次性抓取所有符合条件的公开网页：`/vault fetch-pages`（不启用定时抓取）。"]
            : []),
        ].join("\n"),
      ),
    );
    return true;
  }

  if (line === "/forget" || line.startsWith("/forget ")) {
    const arg = line.slice("/forget".length).trim();
    if (!arg) {
      await sendReply(
        makeSystemCard(
          "用法提示",
          "先预览再确认删除：\n- 预览: `/forget <关键词|sourceId|itemId>`\n- 执行: `/forget --confirm <关键词|sourceId|itemId>`",
        ),
      );
      return true;
    }
    const isConfirm = arg.startsWith("--confirm ");
    const selector = isConfirm ? arg.slice("--confirm ".length).trim() : arg;
    if (!selector) {
      await sendReply(makeSystemCard("用法提示", "请提供要遗忘的关键词、sourceId 或 itemId。"));
      return true;
    }
    const res = memory.forget({
      selector,
      mode: isConfirm ? "execute" : "dry_run",
    });
    const detail = [
      `目标: \`${selector}\``,
      `- Vault: **${res.vaultItems}** 条 (${res.vaultChunks} 切片)`,
      `- L1 叙事/主题/槽位: **${res.l1Narratives}** / **${res.l1Topics}** / **${res.l1Slots}**`,
      `- L1.5 图谱边/实体: **${res.l1GraphEdges}** / **${res.l1GraphEntities}**`,
      `- 向量清理: **${res.l1Embeddings}**`,
      `- L0 提案 / Dream 快照清理: **${res.l0Proposals}** / **${res.dreamSnapshotsScrubbed}**`,
      `- 防复活黑名单新增: **${res.blockedEntriesAdded}**`,
    ].join("\n");
    if (!isConfirm) {
      await sendReply(
        makeSystemCard(
          res.totalAffected > 0 ? "遗忘预览（未删除）" : "未找到匹配记忆",
          res.totalAffected > 0
            ? `${detail}\n\n确认永久删除并加入防复活黑名单，请发送：\n\`/forget --confirm ${selector}\``
            : detail,
        ),
      );
      return true;
    }
    await sendReply(makeSystemCard("已完成全链路遗忘", detail));
    return true;
  }

  if (line === "/tasks") {
    await sendReply(
      LayeredCardSchema.parse({
        id: randomUUID(),
        kind: "task",
        title: "Supervisor Tasks",
        body: formatTasksBody(supervisor),
        provenance: [],
        createdAt: new Date().toISOString(),
      }),
    );
    return true;
  }

  if (line === "/help") {
    await sendReply(buildHelpCard());
    return true;
  }

  if (line === "/doctor") {
    await sendReply(
      await buildDoctorCard({
        memory,
        supervisor,
        reminderService,
        cronScheduler,
        feishuHealth: feishu ? feishu.getHealth() : null,
        repoRoot,
        activeRouterSessions: routerPool.size(),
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
      await sendReply(
        makeSystemCard(
          "Tern Status",
          formatTernStatusBody({ status: st, sessions, agents, pool }),
        ),
      );
    } catch (err) {
      await sendReply(
        makeSystemCard("Tern Unavailable", err instanceof Error ? err.message : String(err)),
      );
    }
    return true;
  }

  return false;
}
