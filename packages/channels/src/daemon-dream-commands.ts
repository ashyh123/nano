import { hasConfiguredLlmKey } from "@pa/router";
import type { DaemonContext, InboundCommand } from "./daemon-context.js";
import { recordEvalFeedbackSafe } from "./eval-feedback.js";
import { makeSystemCard } from "./formatter.js";
import {
  formatDreamDiffBody,
  formatDreamProposalsBody,
  formatDreamStatusBody,
} from "./memory-format.js";

export async function handleDreamCommand(
  ctx: DaemonContext,
  command: InboundCommand,
): Promise<boolean> {
  const { line, sendReply, sessionKey } = command;
  const { dreamGenerator, log, memory, notifyAllRoutersDreamCompleted, options, routerPool } = ctx;

  if (line === "/dream" || line.startsWith("/dream ")) {
    const arg = line.slice("/dream".length).trim();

    if (arg === "" || arg === "status") {
      await sendReply(makeSystemCard("Dream Status", formatDreamStatusBody(memory)));
      return true;
    }

    if (arg === "diff") {
      await sendReply(makeSystemCard("Dream Diff", formatDreamDiffBody(memory)));
      return true;
    }

    if (arg === "proposals") {
      await sendReply(makeSystemCard("Dream L0 Proposals", formatDreamProposalsBody(memory)));
      return true;
    }

    if (arg === "approve" || arg.startsWith("approve ")) {
      const id = arg.slice("approve".length).trim();
      if (!id) {
        await sendReply(makeSystemCard("Usage", "/dream approve <id>"));
        return true;
      }
      try {
        const approved = memory.approveL0Proposal(id);
        for (const activeRouter of routerPool.listRouters()) {
          activeRouter.refreshL0Snapshot();
        }
        await sendReply(
          makeSystemCard(
            "Dream L0 Proposal Approved",
            `Approved and applied proposal ${approved.proposal.id} to ${approved.proposal.targetFile} (L0 total ${approved.l0.bytes}/8192 B): ${approved.proposal.proposedAddition}`,
          ),
        );
      } catch (err) {
        await sendReply(
          makeSystemCard(
            "Dream L0 Proposal Approve Failed",
            err instanceof Error ? err.message : String(err),
          ),
        );
      }
      return true;
    }

    if (arg === "reject" || arg.startsWith("reject ")) {
      const id = arg.slice("reject".length).trim();
      if (!id) {
        await sendReply(makeSystemCard("Usage", "/dream reject <id>"));
        return true;
      }
      const resolved = memory.dream.resolveL0Proposal(id, "rejected");
      if (resolved) {
        recordEvalFeedbackSafe(
          memory,
          {
            category: "dream_conflict",
            signalType: "dream_reject",
            sourceSessionId: sessionKey,
            input: `Rejected dream L0 proposal ${resolved.id} (${resolved.targetFile}): ${resolved.proposedAddition}`,
            antiPattern: resolved.proposedAddition,
          },
          log,
        );
      }
      await sendReply(
        makeSystemCard(
          resolved ? "Dream L0 Proposal Rejected" : "Dream L0 Proposal Not Found",
          resolved
            ? `Rejected proposal ${resolved.id} (${resolved.targetFile}): ${resolved.proposedAddition}`
            : `No pending L0 proposal found with id "${id}".`,
        ),
      );
      return true;
    }

    if (arg === "rollback") {
      try {
        const result = memory.dream.rollback();
        recordEvalFeedbackSafe(
          memory,
          {
            category: "dream_conflict",
            signalType: "dream_rollback",
            sourceSessionId: sessionKey,
            input: `Rolled back dream run ${result.rolledBackRunId}`,
          },
          log,
        );
        await sendReply(
          makeSystemCard(
            "Dream Rollback",
            [
              `RolledBackRunId: ${result.rolledBackRunId}`,
              `RestoredSlots: ${result.restoredSlots}`,
              `RestoredTopics: ${result.restoredTopics}`,
              `RestoredNarratives: ${result.restoredNarratives}`,
            ].join("\n"),
          ),
        );
      } catch (err) {
        await sendReply(
          makeSystemCard(
            "Dream Rollback Failed",
            err instanceof Error ? err.message : String(err),
          ),
        );
      }
      return true;
    }

    if (arg === "now" || arg === "now --force") {
      if (!options.dreamGenerator && !hasConfiguredLlmKey()) {
        await sendReply(
          makeSystemCard(
            "No LLM API Key Configured",
            "Set DEEPSEEK_API_KEY (or another configured LLM key) to run Dream consolidation.",
          ),
        );
        return true;
      }
      const force = arg.includes("--force");
      try {
        await memory.obelisk.rebuildIndex();
      } catch {
        // Best-effort index refresh; ignore failures and continue dreaming.
      }
      const obeliskSessions = await memory.obelisk
        .listSessionsAfter(memory.dream.getObeliskWatermark() ?? undefined)
        .catch(() => []);
      const record = await memory.dream.run({
        triggerMode: "manual",
        force,
        externalSessions: obeliskSessions,
        generator: dreamGenerator,
      });
      notifyAllRoutersDreamCompleted(record);
      await sendReply(
        makeSystemCard(
          `Dream Run (${record.status})`,
          [
            `RunId: ${record.id}`,
            `RunDate: ${record.runDate}`,
            `Status: ${record.status}`,
            `Diff: ${record.diffSummary ?? "none"}`,
            `ZoneBBytes: ${record.zoneBBytes ?? "n/a"}`,
            ...(record.error ? [`Error: ${record.error}`] : []),
          ].join("\n"),
        ),
      );
      return true;
    }

    await sendReply(
      makeSystemCard(
        "Usage",
        "Usage: /dream [status | diff | rollback | now [--force] | proposals | approve <id> | reject <id>]",
      ),
    );
    return true;
  }

  return false;
}
