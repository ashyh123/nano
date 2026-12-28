import type { MemoryStore } from "@pa/memory";
import type { LayeredCard } from "@pa/protocol";
import {
  askVault,
  formatSafeErrorReason,
  type VaultAskModel,
  type VaultAskResult,
} from "@pa/router";
import type { ChannelInboundMessage } from "./adapter.js";
import { makeSystemCard } from "./formatter.js";

const USAGE = [
  "- `/ask <问题>`：在浏览记录和书签中查证并给出判断",
  "- `/ask --qq <问题>`：同时查 QQ 消息（包含其他人的发言）",
  "",
  "每次提问会把搜到的相关片段发送给云端模型；其他功能仍然读不到这些内容。",
].join("\n");

const CONFIDENCE = { high: "高", medium: "中", low: "低", unknown: "无法判断" } as const;

export type AskAccess = { allowed: true } | { allowed: false; reason: string };

/**
 * Chat channels have no owner check of their own, so `/ask` works only in a private chat with a
 * sender listed in `PA_VAULT_ASK_USERS` (comma-separated `channel:senderId`).
 */
export function resolveAskAccess(
  message: Pick<ChannelInboundMessage, "channel" | "senderId" | "metadata">,
  env: NodeJS.ProcessEnv = process.env,
): AskAccess {
  const chatId = message.metadata?.chatId;
  const isPrivate =
    message.channel === "feishu"
      ? message.metadata?.chatType === "p2p"
      : message.channel === "telegram" && String(chatId) === message.senderId;
  if (!isPrivate) {
    return { allowed: false, reason: "`/ask` 会读取个人数据，只能在与 Nano 的私聊中使用。" };
  }
  const user = `${message.channel}:${message.senderId}`;
  const owners = (env.PA_VAULT_ASK_USERS ?? "").split(",").map((entry) => entry.trim());
  if (!owners.includes(user)) {
    return {
      allowed: false,
      reason: `当前账号没有使用 \`/ask\` 的权限。如果你是 Nano 的主人，请在 \`.env\` 中加入下面这行并重启：\n\`PA_VAULT_ASK_USERS=${user}\``,
    };
  }
  return { allowed: true };
}

export function parseAskCommand(line: string): { question: string; includeQq: boolean } | null {
  const rest = line.slice("/ask".length).trim();
  const includeQq = /^(?:--|—)qq(?:\s|$)/i.test(rest);
  const question = (includeQq ? rest.replace(/^\S+/, "") : rest).trim();
  // An unknown or misplaced flag must not silently change what is searched.
  if (!question || /(?:^|\s)(?:--|—)[a-z]/i.test(question)) {
    return null;
  }
  return { question, includeQq };
}

/** Model text can echo untrusted pages: keep it from rendering links, images or mentions. */
function plain(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, "[链接]")
    .replace(/[<>[\]`]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatAskResult(result: VaultAskResult): string {
  const { answer, sent } = result;
  const points = (list: typeof answer.support): string[] =>
    list.map((p) => `- ${plain(p.point)} (${p.ref})`);
  const hidden = result.hiddenCount > 0 ? `，已隐藏 ${result.hiddenCount} 处敏感信息` : "";
  return [
    plain(answer.verdict),
    "",
    `**置信度**: ${CONFIDENCE[answer.confidence]}`,
    ...(answer.support.length > 0 ? ["", "**支持**", ...points(answer.support)] : []),
    ...(answer.against.length > 0 ? ["", "**反对**", ...points(answer.against)] : []),
    ...(answer.freshness ? ["", `**时效**: ${plain(answer.freshness)}`] : []),
    ...(answer.missing.length > 0
      ? ["", "**还缺**", ...answer.missing.map((m) => `- ${plain(m)}`)]
      : []),
    "",
    `**已发送给 ${result.modelLabel}**: ${sent.length} 条，${(result.sentBytes / 1024).toFixed(1)} KB，搜索 ${result.rounds} 轮${hidden}`,
    ...sent.map(
      (s) =>
        `(${s.ref}) ${s.occurredAt.slice(0, 10)} ${s.domain} ${plain(s.title).slice(0, 60)} \`${s.itemId}\``,
    ),
  ].join("\n");
}

export interface AskCommandContext {
  memory: MemoryStore;
  sendCard: (card: LayeredCard) => Promise<void>;
  access: AskAccess;
  createModel?: () => Promise<VaultAskModel>;
}

export async function handleAskCommand(line: string, ctx: AskCommandContext): Promise<boolean> {
  if (line !== "/ask" && !/^\/ask\s/.test(line)) {
    return false;
  }
  if (!ctx.access.allowed) {
    await ctx.sendCard(makeSystemCard("无法使用 /ask", ctx.access.reason));
    return true;
  }
  const parsed = parseAskCommand(line);
  if (!parsed) {
    await ctx.sendCard(makeSystemCard("/ask 用法", USAGE));
    return true;
  }
  await ctx.sendCard(
    makeSystemCard("正在查证", `范围: 浏览记录、书签${parsed.includeQq ? "、QQ" : ""}`),
  );
  try {
    const result = await askVault({
      memory: ctx.memory,
      question: parsed.question,
      includeQq: parsed.includeQq,
      ...(ctx.createModel ? { createModel: ctx.createModel } : {}),
    });
    await ctx.sendCard(makeSystemCard("查证结果", formatAskResult(result)));
  } catch (err) {
    await ctx.sendCard(makeSystemCard("查证失败", formatSafeErrorReason(err)));
  }
  return true;
}
