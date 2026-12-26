import fs from "node:fs";
import {
  type BlockEvent,
  type WorkerDoneReceipt,
  WorkerDoneReceiptSchema,
  type WorkerTaskSpec,
} from "@pa/protocol";
import { getGitHeadSha } from "./git-worktree.js";
import { extractAnswerText } from "./supervisor-config.js";
import type {
  InternalTaskState,
  TaskRecord,
  WorkerContext,
  WorkerRunner,
} from "./supervisor-types.js";
import type { TaskSupervisor } from "./supervisor.js";

export async function runTask(
  self: TaskSupervisor,
  spec: WorkerTaskSpec,
  runner: WorkerRunner,
  state: InternalTaskState,
  upstreamReceipts?: Record<string, WorkerDoneReceipt>,
): Promise<TaskRecord> {
  const startedAt = Date.now();
  let attempt = 1;
  state.record.attempt = attempt;
  state.record.status = "running";
  state.record.updatedAt = new Date().toISOString();
  self.persistTask(state.record, {
    ...(state.resolvedHerdrAgent ? { herdrAgent: state.resolvedHerdrAgent } : {}),
  });
  self.emitStateEvent(spec.taskId, spec.workerKind, "starting", `Starting ${spec.goal}`);

  const ctx: WorkerContext = {
    taskId: spec.taskId,
    emitState: (phase, summary) => {
      if (state.record.status !== "blocked") {
        state.record.status = "running";
      }
      state.record.updatedAt = new Date().toISOString();
      self.persistTask(state.record);
      self.emitStateEvent(spec.taskId, spec.workerKind, phase, summary);
    },
    emitBlock: (block) => {
      state.record.status = "blocked";
      state.record.blockKind = block.blockKind;
      state.record.blockReason = block.reason;
      state.record.updatedAt = new Date().toISOString();
      self.persistTask(state.record, { blockKind: block.blockKind });
      const event: BlockEvent = {
        type: "block",
        taskId: spec.taskId,
        workerKind: spec.workerKind,
        ...block,
        ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
        timestamp: state.record.updatedAt,
      };
      self.bus.emit(event);
      self.durableStore?.appendEvent(event.taskId, event.type, event);
      self.pushInspectEvent(event.taskId, event.type, block.reason, event.timestamp);
      if (spec.workerKind !== "cua") {
        self.releaseSlot(spec.taskId);
        self.drainQueue();
      }
    },
    emitProgress: (kind, text) => {
      self.emitProgressEvent(spec.taskId, spec.workerKind, kind, text);
    },
    waitForResume: () => {
      if (state.controller.signal.aborted) {
        return Promise.reject(
          state.controller.signal.reason instanceof Error
            ? state.controller.signal.reason
            : new Error("Task aborted"),
        );
      }
      return new Promise((resolve, reject) => {
        state.resumeResolver = resolve;
        state.resumeRejecter = reject;
      });
    },
    askRouter: async (question, choices) => {
      self.recordMessage(state, "worker_to_router", "question", question);
      const normalizedChoices = choices
        ?.map((c) => c.trim())
        .filter((c) => c.length > 0)
        .slice(0, 6);
      ctx.emitBlock({
        blockKind: "need_input",
        reason: question,
        choices:
          normalizedChoices && normalizedChoices.length > 0 ? normalizedChoices : undefined,
        resumeHint: "Answer via /resume <taskId> <answer> or Router auto-answer",
      });
      const payload = await ctx.waitForResume();
      const answer = extractAnswerText(payload);
      self.recordMessage(
        state,
        "router_to_worker",
        "answer",
        answer.length > 0 ? answer : "(empty)",
      );
      return answer;
    },
    onSteeringMessage: (handler) => {
      state.steeringHandler = handler;
      if (state.steeringInbox.length === 0) {
        return;
      }
      const pending = state.steeringInbox.splice(0, state.steeringInbox.length);
      let chain: Promise<void> | undefined;
      for (const msg of pending) {
        const invoke = () => {
          try {
            const res = handler(msg);
            if (res && typeof (res as Promise<void>).then === "function") {
              return (res as Promise<void>).catch(() => {
                // Ignore handler error to keep draining queued messages in order.
              });
            }
          } catch {
            // Ignore sync handler error to keep draining queued messages in order.
          }
          return undefined;
        };
        if (chain) {
          chain = chain.then(() => invoke());
        } else {
          chain = invoke();
        }
      }
    },
    registerInspector: (fn) => {
      state.inspector = fn;
    },
    signal: state.controller.signal,
    ...(self.artifactDir ? { artifactDir: self.artifactDir } : {}),
    worktreePath: state.record.worktreePath,
    worktreeBranch: state.record.worktreeBranch,
    worktreeBaseRef: state.record.worktreeBaseRef,
    sednaSessionId: state.record.sednaSessionId,
    ...(state.resolvedHerdrAgent ? { resolvedHerdrAgent: state.resolvedHerdrAgent } : {}),
    ...(state.herdrOverflowFrom ? { herdrOverflowFrom: state.herdrOverflowFrom } : {}),
    ...(state.herdrOverflowReason ? { herdrOverflowReason: state.herdrOverflowReason } : {}),
    ...(upstreamReceipts && Object.keys(upstreamReceipts).length > 0 ? { upstreamReceipts } : {}),
  };

  try {
    if ((spec.workerKind === "pi" || spec.workerKind === "herdr") && spec.repoRoot) {
      const worktree = await self.createWorktreeViaAdapter(
        spec.repoRoot,
        spec.taskId,
        spec.branchBase,
      );
      const worktreeBaseRef = await getGitHeadSha(worktree.repoRoot);
      state.worktree = worktree;
      state.record.repoRoot = worktree.repoRoot;
      state.record.worktreePath = worktree.worktreePath;
      state.record.worktreeBranch = worktree.branch;
      state.record.worktreeBackend = worktree.backend;
      state.record.worktreeWorkspaceId = worktree.workspaceId;
      state.record.worktreeState = "active";
      state.record.worktreeBaseRef = worktreeBaseRef;
      state.record.updatedAt = new Date().toISOString();
      ctx.worktreePath = worktree.worktreePath;
      ctx.worktreeBranch = worktree.branch;
      ctx.worktreeBaseRef = worktreeBaseRef;
      self.persistTask(state.record);
      if (state.controller.signal.aborted) {
        throw state.controller.signal.reason instanceof Error
          ? state.controller.signal.reason
          : new Error("Task aborted");
      }
    }

    const maxAttempts = spec.retryPolicy?.maxAttempts ?? 1;
    const backoffMs = spec.retryPolicy?.backoffMs ?? 0;
    const escalateAgent = spec.retryPolicy?.escalateAgent;
    const verifierGate = spec.verifierGate;
    const verifierRunner = verifierGate ? self.runners.get(verifierGate.kind) : undefined;
    const maxFixCycles = verifierGate?.maxFixCycles ?? 1;

    let retryAttemptsUsed = 0;
    let fixCyclesUsed = 0;
    let currentSpec: WorkerTaskSpec = spec;
    let receipt: WorkerDoneReceipt | undefined;

    const buildFinalReceipt = (rawReceipt: WorkerDoneReceipt): WorkerDoneReceipt => {
      const parsedReceipt = WorkerDoneReceiptSchema.parse(rawReceipt);
      const herdrMeta = self.getHerdrEventMeta(spec.taskId);
      return {
        ...parsedReceipt,
        ...(parsedReceipt.herdrAgent === undefined && herdrMeta.herdrAgent !== undefined
          ? { herdrAgent: herdrMeta.herdrAgent }
          : {}),
        ...(parsedReceipt.herdrOverflowFrom === undefined &&
        herdrMeta.herdrOverflowFrom !== undefined
          ? { herdrOverflowFrom: herdrMeta.herdrOverflowFrom }
          : {}),
        ...(parsedReceipt.herdrOverflowReason === undefined &&
        herdrMeta.herdrOverflowReason !== undefined
          ? { herdrOverflowReason: herdrMeta.herdrOverflowReason }
          : {}),
      };
    };

    const applyRetryEscalation = (failureText: string) => {
      if (escalateAgent) {
        if (spec.workerKind === "herdr" && state.resolvedHerdrAgent) {
          self.recordHerdrAgentFailure(state.resolvedHerdrAgent, failureText);
        }
        currentSpec = { ...currentSpec, herdrAgent: escalateAgent };
        ctx.resolvedHerdrAgent = escalateAgent;
        state.resolvedHerdrAgent = escalateAgent;
        state.record.herdrAgent = escalateAgent;
        self.persistTask(state.record, { herdrAgent: escalateAgent });
      }
    };

    while (true) {
      let candidateReceipt: WorkerDoneReceipt;
      try {
        const rawReceipt = await runner.execute(currentSpec, ctx);
        candidateReceipt = buildFinalReceipt(rawReceipt);
      } catch (err) {
        if (state.controller.signal.aborted || retryAttemptsUsed + 1 >= maxAttempts) {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        retryAttemptsUsed += 1;
        attempt += 1;
        state.record.attempt = attempt;
        self.durableStore?.updateTaskAttempt(spec.taskId, attempt);
        applyRetryEscalation(message);
        self.emitStateEvent(
          spec.taskId,
          spec.workerKind,
          "running",
          `Retrying task ${spec.taskId} (attempt ${attempt}/${maxAttempts}): ${message}`,
        );
        if (backoffMs > 0) {
          await self.sleepWithAbort(backoffMs, state.controller.signal);
          if (state.controller.signal.aborted) {
            throw state.controller.signal.reason instanceof Error
              ? state.controller.signal.reason
              : new Error("Task aborted");
          }
        }
        continue;
      }

      if (candidateReceipt.status === "failed") {
        if (!state.controller.signal.aborted && retryAttemptsUsed + 1 < maxAttempts) {
          const failureText = candidateReceipt.verification.evidence || candidateReceipt.summary;
          retryAttemptsUsed += 1;
          attempt += 1;
          state.record.attempt = attempt;
          self.durableStore?.updateTaskAttempt(spec.taskId, attempt);
          applyRetryEscalation(failureText);
          self.emitStateEvent(
            spec.taskId,
            spec.workerKind,
            "running",
            `Retrying task ${spec.taskId} (attempt ${attempt}/${maxAttempts}): ${failureText}`,
          );
          if (backoffMs > 0) {
            await self.sleepWithAbort(backoffMs, state.controller.signal);
            if (state.controller.signal.aborted) {
              throw state.controller.signal.reason instanceof Error
                ? state.controller.signal.reason
                : new Error("Task aborted");
            }
          }
          continue;
        }
        receipt = candidateReceipt;
        break;
      }

      if (candidateReceipt.status === "completed" && verifierGate && verifierRunner) {
        self.emitStateEvent(
          spec.taskId,
          spec.workerKind,
          "verifying",
          `Running ${verifierGate.kind} verifier gate (attempt ${attempt})`,
        );
        const verifierSpec: WorkerTaskSpec = {
          taskId: `${spec.taskId}-verify-${attempt}`,
          workerKind: verifierGate.kind,
          goal: `Verify task ${spec.taskId}: ${spec.goal}`,
          instructions: verifierGate.commandOrPrompt,
          cwd: ctx.worktreePath ?? spec.cwd,
          ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
          ...(spec.metadata ? { metadata: spec.metadata } : {}),
        };
        const verifierCtx: WorkerContext = {
          taskId: verifierSpec.taskId,
          emitState: (phase, summary) => {
            self.emitStateEvent(spec.taskId, spec.workerKind, phase, summary);
          },
          emitBlock: () => {
            // Verifier runs inline under the parent task slot.
          },
          emitProgress: (kind, text) => {
            self.emitProgressEvent(spec.taskId, spec.workerKind, kind, text);
          },
          waitForResume: () => Promise.resolve(undefined),
          askRouter: () => Promise.resolve(""),
          onSteeringMessage: () => {},
          registerInspector: () => {},
          signal: state.controller.signal,
          ...(self.artifactDir ? { artifactDir: self.artifactDir } : {}),
          worktreePath: ctx.worktreePath,
          worktreeBranch: ctx.worktreeBranch,
          worktreeBaseRef: ctx.worktreeBaseRef,
          sednaSessionId: ctx.sednaSessionId,
          ...(ctx.upstreamReceipts ? { upstreamReceipts: ctx.upstreamReceipts } : {}),
        };

        let verifierPassed = false;
        let verifierEvidence = "";
        try {
          const rawVerifierReceipt = await verifierRunner.execute(verifierSpec, verifierCtx);
          const parsedVerifier = WorkerDoneReceiptSchema.parse(rawVerifierReceipt);
          verifierPassed =
            parsedVerifier.status === "completed" && parsedVerifier.verification.passed !== false;
          verifierEvidence = parsedVerifier.verification.evidence || parsedVerifier.summary;
        } catch (err) {
          verifierPassed = false;
          verifierEvidence = err instanceof Error ? err.message : String(err);
        }

        if (verifierPassed) {
          receipt = candidateReceipt;
          break;
        }

        if (state.controller.signal.aborted) {
          throw state.controller.signal.reason instanceof Error
            ? state.controller.signal.reason
            : new Error("Task aborted");
        }

        if (fixCyclesUsed < maxFixCycles) {
          fixCyclesUsed += 1;
          attempt += 1;
          state.record.attempt = attempt;
          self.durableStore?.updateTaskAttempt(spec.taskId, attempt);
          currentSpec = {
            ...currentSpec,
            instructions: `${currentSpec.instructions}\n\n[Verifier Failure — Fix Cycle ${fixCyclesUsed}/${maxFixCycles}]\n${verifierEvidence}\nPlease fix the issues above and re-run.`,
          };
          self.emitStateEvent(
            spec.taskId,
            spec.workerKind,
            "running",
            `Verifier failed; starting fix cycle ${fixCyclesUsed}/${maxFixCycles} (attempt ${attempt})`,
          );
          continue;
        }

        receipt = {
          ...candidateReceipt,
          status: "failed",
          verification: {
            passed: false,
            evidence: verifierEvidence || "Verifier gate failed",
          },
        };
        break;
      }

      receipt = candidateReceipt;
      break;
    }

    const exitCode = receipt.status === "failed" ? 1 : 0;

    if (spec.workerKind === "herdr" && state.resolvedHerdrAgent) {
      if (receipt.status === "failed") {
        self.recordHerdrAgentFailure(
          state.resolvedHerdrAgent,
          receipt.verification.evidence || receipt.summary,
        );
      } else if (receipt.status === "completed") {
        self.recordHerdrAgentSuccess(state.resolvedHerdrAgent);
      }
    }

    if (self.ledger) {
      for (const trail of receipt.fileTrails) {
        self.ledger.appendFileTrail({
          taskId: spec.taskId,
          sessionId: receipt.ledgerSessionId,
          filePath: trail.path,
          changeType: trail.changeType,
          diffSummary: trail.diffSummary,
        });
      }
      if (exitCode !== 0) {
        self.ledger.appendFailure({
          taskId: spec.taskId,
          workerKind: spec.workerKind,
          commandOrAction: spec.goal,
          exitCode,
          stderr: receipt.verification.evidence || receipt.summary,
        });
      }
    }

    state.record.receipt = receipt;
    state.record.status = exitCode === 0 ? "completed" : "failed";
    state.record.blockKind = undefined;
    state.record.blockReason = undefined;
    state.record.updatedAt = new Date().toISOString();
    self.persistTask(state.record, { receiptJson: JSON.stringify(receipt) });

    let finalReceipt = receipt;
    if (
      state.record.status === "completed" &&
      receipt.status === "completed" &&
      receipt.verification.passed &&
      state.record.worktreePath &&
      fs.existsSync(state.record.worktreePath)
    ) {
      finalReceipt = await self.finalizeCompletedWorktree(spec, state, receipt);
    } else if (state.record.status === "completed") {
      await self.maybeCleanupWorktreeOnExit(spec.taskId);
    }

    if (state.record.waveId && receipt.status === "completed" && !receipt.verification.passed) {
      const wave = self.loadWave(state.record.waveId);
      if (wave && wave.status === "active" && wave.wakeMode === "all") {
        self.markPendingVerify(spec.taskId, state.record.waveId);
      }
    }

    self.emitExitEvent({
      type: "exit",
      taskId: spec.taskId,
      workerKind: spec.workerKind,
      exitCode,
      receipt: finalReceipt,
      durationMs: Math.max(0, Date.now() - startedAt),
      ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
      timestamp: state.record.updatedAt,
    });

    return { ...state.record };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const cancelled = state.controller.signal.aborted;

    if (!cancelled && spec.workerKind === "herdr" && state.resolvedHerdrAgent) {
      self.recordHerdrAgentFailure(state.resolvedHerdrAgent, message);
    }

    if (self.ledger && !cancelled) {
      self.ledger.appendFailure({
        taskId: spec.taskId,
        workerKind: spec.workerKind,
        commandOrAction: spec.goal,
        exitCode: 1,
        stderr: message,
      });
    }

    state.record.status = cancelled ? "cancelled" : "failed";
    state.record.error = message;
    state.record.blockKind = undefined;
    state.record.blockReason = undefined;
    state.record.updatedAt = new Date().toISOString();
    self.persistTask(state.record);

    if (cancelled) {
      await self.maybeCleanupWorktreeOnExit(spec.taskId);
    }

    self.emitExitEvent({
      type: "exit",
      taskId: spec.taskId,
      workerKind: spec.workerKind,
      exitCode: 1,
      stderr: message,
      durationMs: Math.max(0, Date.now() - startedAt),
      ...(state.record.waveId ? { waveId: state.record.waveId } : {}),
      timestamp: state.record.updatedAt,
    });

    return { ...state.record };
  } finally {
    self.releaseSlot(spec.taskId);
    state.completionResolver?.({ ...state.record });
    if (state.record.waveId) {
      self.maybeSettleWave(state.record.waveId);
    }
    self.drainQueue();
  }
}
