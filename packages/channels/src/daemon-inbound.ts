import type { LayeredCard } from "@pa/protocol";
import { hasConfiguredLlmKey } from "@pa/router";
import type { ChannelInboundMessage } from "./adapter.js";
import { handleAskCommand, resolveAskAccess } from "./ask-command.js";
import { handleAdminCommand } from "./daemon-admin-commands.js";
import type { FeishuTargetContext } from "./daemon-config.js";
import type { DaemonContext, InboundCommand, InboundContext } from "./daemon-context.js";
import { handleDreamCommand } from "./daemon-dream-commands.js";
import { handleTaskCommand } from "./daemon-task-commands.js";
import { handleWorkspaceCommand } from "./daemon-workspace-commands.js";
import { saveFeishuLastTarget } from "./feishu-last-target.js";
import { makeSystemCard } from "./formatter.js";
import { isSuppressedImMemoryCard } from "./im-card-policy.js";
import { extractFeishuChatId, extractInboundImages } from "./inbound-message.js";
import { formatPromptBudgetBody } from "./memory-format.js";
import { DEFAULT_SESSION_KEY, resolveThreadSessionKey } from "./router-pool.js";
import { handleSharedSlashCommand } from "./slash-commands.js";

export async function handleDaemonInboundMessage(
  ctx: DaemonContext,
  message: ChannelInboundMessage,
  reply: (card: LayeredCard) => Promise<void>,
  meta?: { feishuReceiveId?: string; feishuTarget?: FeishuTargetContext },
): Promise<void> {
  const {
    attentionRouter,
    dataDir,
    emitMissionEvent,
    feishu,
    feishuOpts,
    log,
    memory,
    messageSessionAliases,
    options,
    recordMessageSessionAlias,
    repoRoot,
    runOnSessionQueue,
    scheduleCommandCenterRefresh,
    settledWaveIds,
    supervisor,
    taskFeishuTargets,
    taskReplyTargets,
    taskSessionKeys,
    waveFeishuTargets,
    waveReplyTargets,
    waveSessionKeys,
  } = ctx;

  ctx.dreamScheduler.recordUserActivity();
  const line = message.text.trim();
  const images = extractInboundImages(message);
  if (!line && images.length === 0) {
    return;
  }

  const feishuReceiveId =
    meta?.feishuTarget?.receiveId ??
    meta?.feishuReceiveId ??
    (message.channel === "feishu"
      ? feishuOpts?.receiveIdType === "open_id" && message.senderId !== "unknown"
        ? message.senderId
        : (extractFeishuChatId(message) ??
          (message.senderId !== "unknown" ? message.senderId : undefined))
      : undefined);
  const metaMessageId =
    typeof message.metadata?.messageId === "string" && message.metadata.messageId.length > 0
      ? message.metadata.messageId
      : undefined;
  const metaRootId =
    meta?.feishuTarget?.rootId ??
    (typeof message.metadata?.rootId === "string" && message.metadata.rootId.length > 0
      ? message.metadata.rootId
      : undefined);
  const metaThreadId =
    meta?.feishuTarget?.threadId ??
    (typeof message.metadata?.threadId === "string" && message.metadata.threadId.length > 0
      ? message.metadata.threadId
      : undefined);
  const metaChatType =
    typeof message.metadata?.chatType === "string" && message.metadata.chatType.length > 0
      ? message.metadata.chatType
      : undefined;
  const feishuTarget: FeishuTargetContext | undefined =
    meta?.feishuTarget ??
    (feishuReceiveId
      ? {
          receiveId: feishuReceiveId,
          ...(metaMessageId ? { replyToMessageId: metaMessageId } : {}),
          ...(metaRootId ? { rootId: metaRootId } : {}),
          ...(metaThreadId ? { threadId: metaThreadId } : {}),
          ...(metaChatType ? { chatType: metaChatType } : {}),
        }
      : undefined);
  const resolvedFeishuTargetId = feishuTarget?.receiveId ?? feishuReceiveId;
  if (
    message.channel === "feishu" &&
    resolvedFeishuTargetId &&
    resolvedFeishuTargetId !== ctx.lastPersistedFeishuReceiveId
  ) {
    ctx.lastPersistedFeishuReceiveId = resolvedFeishuTargetId;
    saveFeishuLastTarget(dataDir, resolvedFeishuTargetId);
    feishu?.setLastReceiveId(resolvedFeishuTargetId);
  }

  let sessionKey: string;
  if (message.channel === "feishu" && metaRootId && messageSessionAliases.has(metaRootId)) {
    sessionKey = messageSessionAliases.get(metaRootId) ?? DEFAULT_SESSION_KEY;
    if (metaThreadId) {
      recordMessageSessionAlias(metaThreadId, sessionKey);
    }
  } else if (
    message.channel === "feishu" &&
    metaThreadId &&
    messageSessionAliases.has(metaThreadId)
  ) {
    sessionKey = messageSessionAliases.get(metaThreadId) ?? DEFAULT_SESSION_KEY;
  } else {
    sessionKey = resolveThreadSessionKey({
      channel: message.channel,
      feishuReceiveId: resolvedFeishuTargetId,
      threadId: metaThreadId,
      rootId: metaRootId,
    });
  }
  if (message.channel === "feishu") {
    if (metaMessageId) {
      recordMessageSessionAlias(metaMessageId, sessionKey);
    }
    if (metaThreadId) {
      recordMessageSessionAlias(metaThreadId, sessionKey);
    }
  }

  const sendReply = async (card: LayeredCard): Promise<void> => {
    options.onCard?.(card);
    await reply(card);
  };

  const access = resolveAskAccess(message);
  if (await handleAskCommand(line, { memory, sendCard: sendReply, access })) {
    return;
  }

  const command: InboundCommand = {
    line,
    sessionKey,
    reply,
    sendReply,
    feishuTarget,
    vaultOwner: access.allowed,
  };
  if (await handleTaskCommand(ctx, command)) {
    return;
  }

  if (
    await handleSharedSlashCommand(line, {
      memory,
      supervisor,
      attentionRouter,
      dataDir,
      repoRoot,
      sendCard: sendReply,
      getPromptBudgetBody: () =>
        runOnSessionQueue(sessionKey, null, async (sessionRouter) =>
          formatPromptBudgetBody(sessionRouter),
        ),
      ...(ctx.webhookAddress
        ? { missionUrl: `http://${ctx.webhookAddress.host}:${ctx.webhookAddress.port}/mission` }
        : {}),
      emitMissionEvent,
      scheduleCommandCenterRefresh,
      sessionKey,
      log,
    })
  ) {
    return;
  }

  if (await handleWorkspaceCommand(ctx, command)) {
    return;
  }

  if (await handleDreamCommand(ctx, command)) {
    return;
  }

  if (await handleAdminCommand(ctx, command)) {
    return;
  }

  if (!options.routerBackend && !hasConfiguredLlmKey()) {
    await sendReply(
      makeSystemCard(
        "No LLM API Key Configured",
        "Set an LLM API key for natural-language Router triage. Available commands: /doctor, /slots, /recap, /graph <entity>, /cost [today|7d|30d], /trace <id>, /eval [status|run|failures], /digest [flush], /undo [list|<taskId>], /center [refresh|reset], /evo [skills|approve <slug>|disable <slug>|memory-ci], /draft [list|approve <id>|dismiss <id>], /recipes [list|materialize <slug>], /mission [mute <min>|unmute|autonomy <cap> <watch|assist|autonomous>], /new, /compact, /prompt-budget, /obelisk <query>, /approve <id>, /deny <id>, /resume <id> [answer...], /msg <id> <text>, /inspect <id>, /tasks, /cancel-wave <waveId>, /worktrees [prune [--force]], /merge <taskId> [--strategy=squash|ff-only|merge], /discard <taskId>, /routes [limit], /dream [status|diff|rollback|now|proposals|approve|reject], /cron [list|add|del], /remind <when> <msg>, /reminders [--all], /tern (/herdr), /dispatch <pi|headless|ego|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <goal>.",
      ),
    );
    return;
  }

  try {
    const boundTaskIds = new Set<string>();
    const ctx: InboundContext = {
      reply,
      ...(feishuTarget ? { feishuTarget } : {}),
      boundTaskIds,
    };
    const result = await runOnSessionQueue(sessionKey, ctx, (sessionRouter) =>
      sessionRouter.handleMessage(line, images.length > 0 ? { images } : undefined),
    );
    for (const taskId of result.dispatchedTaskIds) {
      taskSessionKeys.set(taskId, sessionKey);
      const waveId = supervisor.getTask(taskId)?.waveId;
      if (waveId && !waveReplyTargets.has(waveId) && !settledWaveIds.has(waveId)) {
        waveSessionKeys.set(waveId, sessionKey);
        waveReplyTargets.set(waveId, reply);
        if (feishuTarget) {
          waveFeishuTargets.set(waveId, feishuTarget);
        }
      }
      if (boundTaskIds.has(taskId)) {
        continue;
      }
      taskReplyTargets.set(taskId, reply);
      if (feishuTarget) {
        taskFeishuTargets.set(taskId, feishuTarget);
      }
    }
    for (const card of result.cards) {
      if (isSuppressedImMemoryCard(card)) {
        continue;
      }
      await reply(card);
    }
  } catch (err) {
    await sendReply(
      makeSystemCard("Router Error", err instanceof Error ? err.message : String(err)),
    );
  }
}
