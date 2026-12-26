import { hasConfiguredLlmKey } from "@pa/router";
import type { CliContext } from "./cli-context.js";
import { recordEvalFeedbackSafe } from "./eval-feedback.js";
import { makeSystemCard } from "./formatter.js";
import {
  formatDreamDiffBody,
  formatDreamProposalsBody,
  formatDreamStatusBody,
} from "./memory-format.js";

export async function handleCliDreamCommand(
  ctx: CliContext,
  line: string,
): Promise<boolean> {
  const { channel, dreamGenerator, memory, options, router } = ctx;

  if (line === "/dream" || line.startsWith("/dream ")) {
    const arg = line.slice("/dream".length).trim();

    if (arg === "" || arg === "status") {
      await channel.sendCard(makeSystemCard("Dream Status", formatDreamStatusBody(memory, true)));
      return true;
    }

    if (arg === "diff") {
      await channel.sendCard(makeSystemCard("Dream Diff", formatDreamDiffBody(memory)));
      return true;
    }

    if (arg === "proposals") {
      await channel.sendCard(
        makeSystemCard("Dream L0 Proposals", formatDreamProposalsBody(memory)),
      );
      return true;
    }

    if (arg === "approve" || arg.startsWith("approve ")) {
      const id = arg.slice("approve".length).trim();
      if (!id) {
        await channel.sendCard(makeSystemCard("Usage", "/dream approve <id>"));
        return true;
      }
      try {
        const approved = memory.approveL0Proposal(id);
        router.refreshL0Snapshot();
        await channel.sendCard(
          makeSystemCard(
            "Dream L0 Proposal Approved",
            `Approved and applied proposal ${approved.proposal.id} to ${approved.proposal.targetFile} (L0 total ${approved.l0.bytes}/8192 B): ${approved.proposal.proposedAddition}`,
          ),
        );
      } catch (err) {
        await channel.sendCard(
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
        await channel.sendCard(makeSystemCard("Usage", "/dream reject <id>"));
        return true;
      }
      const resolved = memory.dream.resolveL0Proposal(id, "rejected");
      if (resolved) {
        recordEvalFeedbackSafe(memory, {
          category: "dream_conflict",
          signalType: "dream_reject",
          input: `Rejected dream L0 proposal ${resolved.id} (${resolved.targetFile}): ${resolved.proposedAddition}`,
          antiPattern: resolved.proposedAddition,
        });
      }
      await channel.sendCard(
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
        recordEvalFeedbackSafe(memory, {
          category: "dream_conflict",
          signalType: "dream_rollback",
          input: `Rolled back dream run ${result.rolledBackRunId}`,
        });
        await channel.sendCard(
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
        await channel.sendCard(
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
        await channel.sendCard(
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
      router.notifyDreamCompleted(record);
      await channel.sendCard(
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

    await channel.sendCard(
      makeSystemCard(
        "Usage",
        "Usage: /dream [status | diff | rollback | now [--force] | proposals | approve <id> | reject <id>]",
      ),
    );
    return true;
  }

  return false;
}
