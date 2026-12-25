import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "@pa/memory";
import type {
  DigestItem,
  EvalCase,
  EvalRun,
  LayeredCard,
  UndoTransactionRecord,
} from "@pa/protocol";
import { AttentionRouter } from "@pa/router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHelpCard, createCliRuntime, recordEvalFeedbackSafe } from "./cli.js";
import {
  createDaemonRuntime,
  formatDigestItems,
  formatEvalSummary,
  formatGraphEntity,
  formatUndoList,
  formatUndoResult,
} from "./daemon.js";
import { type ExecFileLike, MacOsPopupRunner } from "./macos-popup.js";

function signBody(body: string, secret: string): string {
  return `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
}

function makeTempDir(prefix: string, bucket: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  bucket.push(dir);
  return dir;
}

describe("Stage 2 pure formatting helpers", () => {
  it("formats undo checkpoints and undo results cleanly", () => {
    expect(formatUndoList([])).toBe("No undo checkpoints recorded.");

    const records: UndoTransactionRecord[] = [
      {
        txId: "undo-1",
        taskId: "task-a",
        kind: "apfs_clone",
        targetPath: "/tmp/file-a.txt",
        snapshotPath: "/tmp/snap/file-a.txt",
        createdAt: "2026-12-25T01:00:00.000Z",
        expiresAt: "2026-12-26T01:00:00.000Z",
      },
      {
        txId: "undo-2",
        taskId: "task-b",
        kind: "apfs_clone",
        targetPath: "/tmp/file-b.txt",
        snapshotPath: "/tmp/snap/file-b.txt",
        createdAt: "2026-12-25T00:00:00.000Z",
        expiresAt: "2026-12-26T00:00:00.000Z",
        revertedAt: "2026-12-25T00:30:00.000Z",
      },
    ];
    const listText = formatUndoList(records);
    expect(listText).toContain("Undo Checkpoints (2):");
    expect(listText).toContain("- [active] task-a | undo-1 | /tmp/file-a.txt");
    expect(listText).toContain("- [reverted] task-b | undo-2 | /tmp/file-b.txt");
    expect(listText).toContain("reverted=2026-12-25T00:30:00.000Z");

    expect(
      formatUndoResult({
        taskId: "task-none",
        revertedCount: 0,
        restoredPaths: [],
        errors: [],
      }),
    ).toContain("No active (unreverted) undo checkpoints found");

    const resultText = formatUndoResult({
      taskId: "task-a",
      revertedCount: 1,
      restoredPaths: ["/tmp/file-a.txt"],
      errors: [{ txId: "undo-9", targetPath: "/tmp/missing.txt", message: "Snapshot missing" }],
    });
    expect(resultText).toContain("Undo Task: task-a");
    expect(resultText).toContain("Reverted: 1");
    expect(resultText).toContain("- /tmp/file-a.txt");
    expect(resultText).toContain("- /tmp/missing.txt (undo-9): Snapshot missing");
  });

  it("formats digest queue items grouped by source for pending and flushed views", () => {
    expect(formatDigestItems([], false)).toBe("No pending digest items.");
    expect(formatDigestItems([], true)).toBe("No pending digest items to flush.");

    const items: DigestItem[] = [
      {
        id: "dig_1",
        source: "github",
        title: "PR #42 opened",
        body: "Adds Stage 2 wiring",
        urgency: "normal",
        score: 5.0,
        status: "pending",
        createdAt: "2026-12-25T01:00:00.000Z",
      },
      {
        id: "dig_2",
        source: "calendar",
        title: "Standup soon",
        body: "Starts in 15 minutes",
        urgency: "normal",
        score: 4.5,
        status: "pending",
        createdAt: "2026-12-25T01:05:00.000Z",
      },
      {
        id: "dig_3",
        source: "github",
        title: "Issue #7 commented",
        body: "Question about retry policy",
        urgency: "low",
        score: 3.1,
        status: "pending",
        createdAt: "2026-12-25T01:10:00.000Z",
      },
    ];

    const pending = formatDigestItems(items, false);
    expect(pending).toContain("Pending Digest Queue (3 items):");
    expect(pending).toContain("**github** (2)");
    expect(pending).toContain("**calendar** (1)");
    expect(pending).toContain("PR #42 opened");

    const flushed = formatDigestItems(items, true);
    expect(flushed).toContain("Flushed Digest Briefing (3 items):");
    expect(flushed).toContain("Issue #7 commented");
  });

  it("formats eval counts, runs, and candidate/failed cases", () => {
    const counts = { candidate: 2, active: 1, retired: 0, total: 3 };
    const runs: EvalRun[] = [
      {
        id: "evalrun_1",
        l1RecallAt5: 0.75,
        total: 4,
        passed: 3,
        createdAt: "2026-12-25T01:00:00.000Z",
      },
    ];
    const cases: EvalCase[] = [
      {
        id: "eval_1",
        category: "dream_conflict",
        status: "candidate",
        signalType: "dream_reject",
        input: "Rejected proposal foo",
        antiPattern: "bad rule",
        createdAt: "2026-12-25T01:00:00.000Z",
        updatedAt: "2026-12-25T01:00:00.000Z",
      },
    ];

    const summary = formatEvalSummary(counts, runs);
    expect(summary).toContain("Cases: total=3 (candidate=2, active=1, retired=0)");
    expect(summary).toContain("L1 Recall@5: 75.0% (3/4)");

    const failures = formatEvalSummary(counts, undefined, cases);
    expect(failures).toContain("[candidate/dream_conflict] dream_reject | eval_1");
    expect(failures).toContain("anti=bad rule");

    expect(formatEvalSummary({ candidate: 0, active: 0, retired: 0, total: 0 }, [], [])).toContain(
      "Recent Runs: none",
    );
  });

  it("formats L1 graph entities with active and superseded timeline edges", () => {
    expect(formatGraphEntity(null, null)).toBe("Entity not found in L1 Context Graph.");

    const tmpDirs: string[] = [];
    const dir = makeTempDir("pa-stage2-graph-fmt-", tmpDirs);
    const memory = new MemoryStore({
      dbPath: path.join(dir, "memory.db"),
      l0Dir: path.join(dir, "l0"),
    });
    try {
      memory.graph.upsertEntity({
        name: "Nano",
        entityType: "project",
        aliases: ["personal-agent"],
        summary: "Personal AI runtime",
        now: "2026-12-20T00:00:00.000Z",
      });
      memory.graph.addFactEdge({
        srcName: "Nano",
        predicate: "uses_db",
        dstName: "SQLite v1",
        factText: "Nano uses SQLite v1",
        now: "2026-12-20T00:00:00.000Z",
      });
      memory.graph.addFactEdge({
        srcName: "Nano",
        predicate: "uses_db",
        dstName: "SQLite WAL",
        factText: "Nano uses SQLite WAL with FTS5",
        now: "2026-12-25T00:00:00.000Z",
      });

      const active = memory.graph.queryEntity("Nano");
      const history = memory.graph.listHistoryForEntity("Nano");
      const text = formatGraphEntity(active, history);

      expect(text).toContain("Entity: Nano (project)");
      expect(text).toContain("Aliases: personal-agent");
      expect(text).toContain("Summary: Personal AI runtime");
      expect(text).toContain("Timeline: 1 active, 1 superseded");
      expect(text).toContain("Nano --[uses_db]--> SQLite WAL");
      expect(text).toContain("[superseded] Nano --[uses_db]--> SQLite v1");
    } finally {
      memory.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("advertises /undo, /digest, /eval, and /graph in /help", () => {
    const help = buildHelpCard();
    expect(help.body).toContain("/undo");
    expect(help.body).toContain("/digest");
    expect(help.body).toContain("/eval");
    expect(help.body).toContain("/graph");
  });
});

describe("MacOsPopupRunner Focus Mode suppression", () => {
  it("suppresses non-urgent popup when respectFocusMode=true and Focus Mode is active", async () => {
    const execFile = vi.fn<ExecFileLike>(async () => ({
      stdout: "button returned:知道了\n",
      stderr: "",
    }));
    const runner = new MacOsPopupRunner({
      platform: "darwin",
      execFile,
      respectFocusMode: true,
      focusReader: () => true,
    });

    const suppressed = await runner.show({
      title: "Non-urgent",
      message: "Check later",
    });
    expect(suppressed).toEqual({
      shown: false,
      action: "suppressed",
      reason: "focus_mode",
    });
    expect(execFile).not.toHaveBeenCalled();

    const urgent = await runner.show({
      title: "Urgent",
      message: "Wake up",
      urgent: true,
    });
    expect(urgent.shown).toBe(true);
    expect(urgent.action).toBe("dismissed");
    expect(execFile).toHaveBeenCalled();
  });

  it("defaults respectFocusMode to false so existing behavior stays unchanged", async () => {
    const execFile = vi.fn<ExecFileLike>(async () => ({
      stdout: "button returned:知道了\n",
      stderr: "",
    }));
    const runner = new MacOsPopupRunner({
      platform: "darwin",
      execFile,
      focusReader: () => true,
    });

    const res = await runner.show({ title: "Default", message: "Still shows" });
    expect(res).toEqual({
      shown: true,
      action: "dismissed",
      buttonClicked: "知道了",
    });
    expect(execFile).toHaveBeenCalled();
  });
});

describe("Daemon AttentionRouter wiring, Stage 2 commands, and explicit feedback capture", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gates /ingest via AttentionRouter, flushes digest queue, runs /undo /eval /graph, and records feedback", async () => {
    const tmpDir = makeTempDir("pa-stage2-daemon-", tempDirs);
    const webhookSecret = "stage2-secret";
    const broadcastCards: LayeredCard[] = [];
    const logs: string[] = [];
    let focusActive = false;

    const attentionRouter = new AttentionRouter({
      quietHours: null,
      dailyNudgeCap: 6,
      focusReader: () => focusActive,
      now: () => new Date(2026, 11, 25, 14, 0, 0),
    });

    const daemon = await createDaemonRuntime({
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir: path.join(tmpDir, "l0"),
      socketPath: path.join(tmpDir, "bus.sock"),
      routerSessionDir: path.join(tmpDir, "router-sessions"),
      workerSessionDir: path.join(tmpDir, "worker-sessions"),
      webhookHost: "127.0.0.1",
      webhookPort: 0,
      webhookSecret,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      enableWorkerCompletionCallback: false,
      attentionRouter,
      onCard: (card) => broadcastCards.push(card),
      logger: (msg) => logs.push(msg),
    });

    try {
      const addr = daemon.webhookAddress;
      if (!addr) {
        throw new Error("Expected webhook server to start");
      }
      const ingestUrl = `http://${addr.host}:${addr.port}/ingest`;

      // 1. Normal priority -> score 5.0 -> routed to digest (no immediate IM card).
      const normalPayload = JSON.stringify({
        id: "evt-normal-1",
        source: "github",
        title: "CI passed",
        body: "Build #101 green",
        priority: "normal",
        tags: ["ci"],
      });
      const normalRes = await fetch(ingestUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-nano-signature-256": signBody(normalPayload, webhookSecret),
        },
        body: normalPayload,
      });
      expect(normalRes.status).toBe(202);
      expect(broadcastCards).toHaveLength(0);
      expect(daemon.memory.digestQueue.listPending()).toHaveLength(1);
      expect(logs.some((line) => line.includes("routed to digest"))).toBe(true);

      // 2. Focus Mode active + urgentBypass=true -> immediate push.
      focusActive = true;
      const urgentPayload = JSON.stringify({
        id: "evt-urgent-1",
        source: "pagerduty",
        title: "DB down",
        body: "Primary unreachable",
        priority: "high",
        metadata: { urgentBypass: true },
      });
      const urgentRes = await fetch(ingestUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-nano-signature-256": signBody(urgentPayload, webhookSecret),
        },
        body: urgentPayload,
      });
      expect(urgentRes.status).toBe(202);
      expect(broadcastCards).toHaveLength(1);
      expect(broadcastCards[0]?.title).toContain("pagerduty");

      // 3. Focus Mode active + normal priority -> silent (no card, not queued).
      const silentPayload = JSON.stringify({
        id: "evt-silent-1",
        source: "news",
        title: "Daily links",
        body: "Some links",
        priority: "normal",
      });
      const silentRes = await fetch(ingestUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-nano-signature-256": signBody(silentPayload, webhookSecret),
        },
        body: silentPayload,
      });
      expect(silentRes.status).toBe(202);
      expect(broadcastCards).toHaveLength(1);
      expect(daemon.memory.digestQueue.listPending()).toHaveLength(1);
      expect(logs.some((line) => line.includes("routed to silent"))).toBe(true);

      const replies: LayeredCard[] = [];
      const send = async (text: string): Promise<LayeredCard[]> => {
        const before = replies.length;
        await daemon.handleInboundMessage(
          {
            id: `msg-${crypto.randomUUID().slice(0, 8)}`,
            channel: "feishu",
            senderId: "user-1",
            text,
            receivedAt: new Date().toISOString(),
          },
          async (card) => {
            replies.push(card);
          },
        );
        return replies.slice(before);
      };

      // /digest list and flush
      const digestList = await send("/digest");
      expect(digestList[0]?.body).toContain("CI passed");
      const digestFlush = await send("/digest flush");
      expect(digestFlush[0]?.body).toContain("Flushed Digest Briefing (1 item):");
      expect(daemon.memory.digestQueue.listPending()).toHaveLength(0);

      // /graph
      daemon.memory.graph.addFactEdge({
        srcName: "Nano",
        predicate: "owner",
        dstName: "Alice",
        factText: "Nano is maintained by Alice",
        now: "2026-12-20T00:00:00.000Z",
      });
      daemon.memory.graph.addFactEdge({
        srcName: "Nano",
        predicate: "owner",
        dstName: "Bob",
        factText: "Nano is maintained by Bob",
        now: "2026-12-25T00:00:00.000Z",
      });
      const graphCards = await send("/graph Nano");
      expect(graphCards[0]?.body).toContain("Nano --[owner]--> Bob");
      expect(graphCards[0]?.body).toContain("[superseded] Nano --[owner]--> Alice");

      // /undo list & /undo <taskId>
      const targetFile = path.join(tmpDir, "undo-target.txt");
      fs.writeFileSync(targetFile, "original-content", "utf8");
      await daemon.supervisor.undoLedger.createApfsCheckpoint("task-undo-1", targetFile);
      fs.writeFileSync(targetFile, "modified-content", "utf8");

      const undoListCards = await send("/undo list");
      expect(undoListCards[0]?.body).toContain("task-undo-1");
      const undoExecCards = await send("/undo task-undo-1");
      expect(undoExecCards[0]?.body).toContain("Reverted: 1");
      expect(fs.readFileSync(targetFile, "utf8")).toBe("original-content");

      // Explicit feedback capture: /dream reject
      await daemon.memory.dream.run({
        triggerMode: "manual",
        force: true,
        generator: async () => ({
          upsertSlots: [],
          deleteSlots: [],
          upsertTopics: [],
          archiveTopics: [],
          pruneNarrativeIds: [],
          l0Proposals: [
            {
              targetFile: "rules.md",
              rationale: "test proposal",
              proposedAddition: "Always use tabs",
            },
          ],
        }),
      });
      const proposals = daemon.memory.dream.listPendingL0Proposals();
      expect(proposals).toHaveLength(1);
      await send(`/dream reject ${proposals[0]?.id}`);

      // Explicit feedback capture: /dream rollback
      await send("/dream rollback");

      // Explicit feedback capture: /discard (non-existent task fails, valid mock succeeds)
      const discardSpy = vi.spyOn(daemon.supervisor, "discardWorktree").mockResolvedValue({
        taskId: "task-disc-1",
        ok: true,
        status: "discarded",
        message: "Discarded worktree",
      });
      await send("/discard task-disc-1");
      discardSpy.mockRestore();

      // Explicit feedback capture: /cancel-wave
      const cancelSpy = vi.spyOn(daemon.supervisor, "cancelWave").mockReturnValue({
        waveId: "wave-1",
        cancelledTaskIds: ["t-1"],
        status: "cancelled",
      });
      await send("/cancel-wave wave-1");
      cancelSpy.mockRestore();

      // Explicit feedback capture: /deny
      const resumeSpy = vi.spyOn(daemon.supervisor, "resumeTask").mockReturnValue({} as never);
      await send("/deny task-deny-1");
      resumeSpy.mockRestore();

      const recorded = daemon.memory.evals.listCases({ limit: 20 });
      const signalTypes = recorded.map((c) => c.signalType);
      expect(signalTypes).toContain("dream_reject");
      expect(signalTypes).toContain("dream_rollback");
      expect(signalTypes).toContain("worktree_discard");
      expect(signalTypes).toContain("cancel_wave");
      expect(signalTypes).toContain("approval_denied");

      // /eval status, failures, run
      const evalStatus = await send("/eval status");
      expect(evalStatus[0]?.body).toContain("Cases: total=5");
      const evalFailures = await send("/eval failures");
      expect(evalFailures[0]?.body).toContain("dream_reject");

      await daemon.memory.l1.appendNarrativeSmart("Preferred editor is Neovim", ["prefs"], 1.5);
      daemon.memory.evals.recordFeedbackSignal({
        category: "l1_recall",
        signalType: "manual_seed",
        input: "Preferred editor",
        expected: "Neovim",
      });
      const evalRun = await send("/eval run");
      expect(evalRun[0]?.body).toContain("L1 Recall@5: 100.0% (1/1)");
    } finally {
      await daemon.stop();
    }
  });

  it("supports /undo, /digest, /eval, /graph and feedback recording in CLI runtime", async () => {
    const tmpDir = makeTempDir("pa-stage2-cli-", tempDirs);
    const cli = await createCliRuntime({
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "memory.db"),
      l0Dir: path.join(tmpDir, "l0"),
      socketPath: path.join(tmpDir, "cli-bus.sock"),
      routerSessionDir: path.join(tmpDir, "router-sessions"),
      workerSessionDir: path.join(tmpDir, "worker-sessions"),
      enableDreamScheduler: false,
      enableCronScheduler: false,
      enableWorkerCompletionCallback: false,
      color: false,
      output: () => {},
    });

    try {
      const sent: LayeredCard[] = [];
      const origSendCard = cli.channel.sendCard.bind(cli.channel);
      cli.channel.sendCard = async (card) => {
        sent.push(card);
        await origSendCard(card);
      };

      cli.memory.digestQueue.enqueue({
        source: "email",
        title: "Weekly digest",
        body: "3 unread summaries",
        urgency: "normal",
        score: 4.2,
      });
      await cli.handleLine("/digest");
      expect(sent.at(-1)?.body).toContain("Weekly digest");
      await cli.handleLine("/digest flush");
      expect(sent.at(-1)?.body).toContain("Flushed Digest Briefing (1 item):");

      cli.memory.graph.addFactEdge({
        srcName: "Router",
        predicate: "routes_to",
        dstName: "DigestQueue",
        factText: "Router sends medium-score events to DigestQueue",
      });
      await cli.handleLine("/graph Router");
      expect(sent.at(-1)?.body).toContain("Router --[routes_to]--> DigestQueue");

      const targetFile = path.join(tmpDir, "cli-undo.txt");
      fs.writeFileSync(targetFile, "v1", "utf8");
      await cli.supervisor.undoLedger.createApfsCheckpoint("cli-task-1", targetFile);
      fs.writeFileSync(targetFile, "v2", "utf8");
      await cli.handleLine("/undo list");
      expect(sent.at(-1)?.body).toContain("cli-task-1");
      await cli.handleLine("/undo cli-task-1");
      expect(sent.at(-1)?.body).toContain("Reverted: 1");
      expect(fs.readFileSync(targetFile, "utf8")).toBe("v1");

      await cli.handleLine("/eval status");
      expect(sent.at(-1)?.body).toContain("Cases: total=0");
      await cli.handleLine("/eval run");
      expect(sent.at(-1)?.body).toContain("L1 Recall@5:");

      // Verify non-fatal empty input handling in recordEvalFeedbackSafe.
      recordEvalFeedbackSafe(cli.memory, {
        category: "worker_first_pass",
        signalType: "empty_test",
        input: "   ",
      });
      expect(cli.memory.evals.getCounts().total).toBe(0);
    } finally {
      await cli.close();
    }
  });
});
