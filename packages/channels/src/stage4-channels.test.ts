import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CrystallizedSkill, DreamEvalResult, LayeredCard } from "@pa/protocol";
import { AttentionRouter, CalmGuard } from "@pa/router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHelpCard, createCliRuntime, formatDreamEvalResult, formatSkillList } from "./cli.js";
import {
  COMMAND_CENTER_STATE_FILENAME,
  type CommandCenterAdapter,
  CommandCenterManager,
  type CommandCenterSnapshot,
} from "./command-center.js";
import {
  createDaemonRuntime,
  formatDreamEvalResult as daemonFormatDreamEvalResult,
  formatSkillList as daemonFormatSkillList,
} from "./daemon.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function signBody(body: string, secret: string): string {
  const digest = crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex");
  return `sha256=${digest}`;
}

function makeSnapshot(overrides: Partial<CommandCenterSnapshot> = {}): CommandCenterSnapshot {
  return {
    activeTasks: 2,
    activeTaskTitles: ["Fix CI flake", "Draft release notes"],
    pendingDrafts: [
      { id: "d1", title: "Approve PR #42 retry command with long label" },
      { id: "d2", title: "Reply to Alice" },
      { id: "d3", title: "Overflow draft should not appear" },
    ],
    pendingDigestCount: 3,
    todaySpendUsd: 0.1234,
    cacheHitRate: 0.678,
    muteUntil: null,
    activeSkillCount: 4,
    updatedAt: "2026-12-25T03:00:00.000Z",
    ...overrides,
  };
}

describe("Stage 4 Wave 3: CommandCenterManager, /center, /evo & formatters", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("manages CommandCenterManager lifecycle: buildCard, send, persist, update, fallback, reset, debounce & stop", async () => {
    const dataDir = makeTempDir("pa-s4-cc-");
    tempDirs.push(dataDir);
    const statePath = path.join(dataDir, COMMAND_CENTER_STATE_FILENAME);

    // buildCard renders dashboard fields and caps actions at 3 (2 drafts + digest flush)
    const built = CommandCenterManager.buildCard(makeSnapshot());
    expect(built.kind).toBe("system");
    expect(built.title).toBe("Today's Command Center");
    expect(built.body).toContain("2");
    expect(built.body).toContain("Fix CI flake");
    expect(built.body).toContain("$0.1234");
    expect(built.body).toContain("67.8%");
    expect(built.body).toContain("active");
    expect(built.body).toContain("4");
    expect(built.body).toContain("2026-12-25T03:00:00.000Z");
    expect(built.actions).toHaveLength(3);
    expect(built.actions?.[0]?.id).toBe("cc-draft-d1");
    expect(built.actions?.[0]?.command).toBe("/draft approve d1");
    expect(built.actions?.[1]?.id).toBe("cc-draft-d2");
    expect(built.actions?.[1]?.command).toBe("/draft approve d2");
    expect(built.actions?.[2]).toEqual({
      id: "cc-digest-flush",
      label: "📬 刷新简报",
      command: "/digest flush",
    });

    // No digest button when pendingDigestCount === 0
    const noDigestCard = CommandCenterManager.buildCard(
      makeSnapshot({ pendingDigestCount: 0, pendingDrafts: [], muteUntil: "2026-12-25T05:00:00Z" }),
    );
    expect(noDigestCard.actions).toBeUndefined();
    expect(noDigestCard.body).toContain("muted until 2026-12-25T05:00:00Z");

    // No adapter -> returns preview cleanly
    const previewManager = new CommandCenterManager({
      dataDir,
      getSnapshot: () => makeSnapshot(),
    });
    const previewRes = await previewManager.refreshNow();
    expect(previewRes.sent).toBe(false);
    expect(previewRes.updated).toBe(false);
    expect(previewRes.card.title).toBe("Today's Command Center");
    expect(fs.existsSync(statePath)).toBe(false);

    // Mock adapter for send -> update -> fallback resend
    let sendCount = 0;
    let updateCount = 0;
    let shouldFailUpdate = false;
    const sentTargets: Array<string | undefined> = [];
    const updatedIds: string[] = [];

    const adapter: CommandCenterAdapter = {
      async sendCardWithId(_card, receiveId) {
        sendCount += 1;
        sentTargets.push(receiveId);
        return `om_cc_${sendCount}`;
      },
      async updateCard(messageId) {
        updateCount += 1;
        updatedIds.push(messageId);
        if (shouldFailUpdate) {
          throw new Error("card expired");
        }
      },
    };

    let currentSnapshot = makeSnapshot({ updatedAt: "2026-12-25T03:01:00.000Z" });
    const manager = new CommandCenterManager({
      dataDir,
      getSnapshot: () => currentSnapshot,
      adapter,
      defaultReceiveId: () => "oc_chat_1",
      debounceMs: 50,
    });

    // 1. Initial send persists state
    const first = await manager.refreshNow();
    expect(first.sent).toBe(true);
    expect(first.updated).toBe(false);
    expect(first.messageId).toBe("om_cc_1");
    expect(sentTargets).toEqual(["oc_chat_1"]);
    expect(fs.existsSync(statePath)).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
      messageId: string;
      receiveId: string;
      updatedAt: string;
    };
    expect(persisted).toEqual({
      messageId: "om_cc_1",
      receiveId: "oc_chat_1",
      updatedAt: "2026-12-25T03:01:00.000Z",
    });

    // 2. Reloaded instance updates existing card in-place
    currentSnapshot = makeSnapshot({ activeTasks: 5, updatedAt: "2026-12-25T03:02:00.000Z" });
    const reloaded = new CommandCenterManager({
      dataDir,
      getSnapshot: () => currentSnapshot,
      adapter,
      defaultReceiveId: () => "oc_chat_1",
      debounceMs: 50,
    });
    const second = await reloaded.refreshNow();
    expect(second.sent).toBe(false);
    expect(second.updated).toBe(true);
    expect(second.messageId).toBe("om_cc_1");
    expect(updatedIds).toEqual(["om_cc_1"]);
    expect(sendCount).toBe(1);

    // 3. Fallback resend on updateCard error persists new messageId
    shouldFailUpdate = true;
    currentSnapshot = makeSnapshot({ activeTasks: 1, updatedAt: "2026-12-25T03:03:00.000Z" });
    const fallback = await reloaded.refreshNow();
    expect(fallback.sent).toBe(true);
    expect(fallback.updated).toBe(false);
    expect(fallback.messageId).toBe("om_cc_2");
    expect(reloaded.getState()?.messageId).toBe("om_cc_2");
    expect(sendCount).toBe(2);

    // 4. Debounced scheduleRefresh coalesces bursts; stop() cancels pending refresh
    vi.useFakeTimers();
    shouldFailUpdate = false;
    const beforeBurstUpdates = updateCount;
    reloaded.scheduleRefresh(80);
    reloaded.scheduleRefresh(80);
    reloaded.scheduleRefresh(80);
    await vi.advanceTimersByTimeAsync(100);
    expect(updateCount).toBe(beforeBurstUpdates + 1);

    reloaded.scheduleRefresh(80);
    reloaded.stop();
    await vi.advanceTimersByTimeAsync(150);
    expect(updateCount).toBe(beforeBurstUpdates + 1);

    // 5. reset() clears state and removes command-center.json
    reloaded.reset();
    expect(reloaded.getState()).toBeNull();
    expect(fs.existsSync(statePath)).toBe(false);
  });

  it("re-exports Stage 4 formatters from daemon.ts and formats empty/populated results", () => {
    expect(daemonFormatSkillList).toBe(formatSkillList);
    expect(daemonFormatDreamEvalResult).toBe(formatDreamEvalResult);

    expect(formatSkillList([])).toContain("No crystallized skills");
    const sampleSkill: CrystallizedSkill = {
      slug: "sum-metrics",
      description: "Summarize latency metrics from JSON array",
      inputSchemaJson: "{}",
      jsCode: "return input;",
      sourceSessionIds: ["sess_1"],
      verifiedReplayCount: 3,
      status: "pending",
      usageCount: 2,
      lastUsedAt: "2026-12-25T02:30:00.000Z",
      createdAt: "2026-12-25T01:00:00.000Z",
      updatedAt: "2026-12-25T02:30:00.000Z",
    };
    const skillText = formatSkillList([sampleSkill]);
    expect(skillText).toContain("Crystallized Skills (1)");
    expect(skillText).toContain("sum-metrics");
    expect(skillText).toContain("replays=3, uses=2");
    expect(skillText).toContain("last=2026-12-25T02:30:00.000Z");

    const passEval: DreamEvalResult = {
      passed: true,
      sampledQueries: 4,
      baselineHits: 8,
      candidateHits: 9,
      regressionCount: 0,
      reason: "shadow_eval_passed",
      details: ['improvement: "alpha" hits 1 -> 2'],
    };
    const passText = formatDreamEvalResult(passEval);
    expect(passText).toContain("Memory CI: PASS");
    expect(passText).toContain("baseline=8 -> candidate=9");
    expect(passText).toContain("improvement:");

    const failEval: DreamEvalResult = {
      passed: false,
      sampledQueries: 2,
      baselineHits: 4,
      candidateHits: 1,
      regressionCount: 1,
      reason: "regression_detected:1>0",
      details: ['regression: "beta" hits 3 -> 0'],
    };
    expect(formatDreamEvalResult(failEval)).toContain("Memory CI: FAIL");
  });

  it("includes /center and /evo in /help card", () => {
    const help = buildHelpCard();
    expect(help.body).toContain("/center");
    expect(help.body).toContain("/evo");
  });

  it("supports /center and /evo commands in CLI runtime", async () => {
    const dataDir = makeTempDir("pa-s4-cli-");
    tempDirs.push(dataDir);
    const outputs: string[] = [];

    const runtime = await createCliRuntime({
      dataDir,
      socketPath: path.join(dataDir, "cli.sock"),
      color: false,
      output: (text) => outputs.push(text),
      enableDreamScheduler: false,
      enableCronScheduler: false,
    });

    try {
      runtime.memory.skills.proposeSkill({
        slug: "parse-release-tag",
        description: "Extract semver tag from git output",
        jsCode: "return 'v1.0.0';",
        verifiedReplayCount: 2,
      });

      // /evo skills
      await runtime.handleLine("/evo");
      expect(outputs.at(-1)).toContain("parse-release-tag");
      expect(outputs.at(-1)).toContain("[pending]");

      // /evo approve
      await runtime.handleLine("/evo approve parse-release-tag");
      expect(outputs.at(-1)).toContain("Skill Approved");
      expect(runtime.memory.skills.getSkill("parse-release-tag")?.status).toBe("active");

      // /center reflects active skill count
      await runtime.handleLine("/center");
      expect(outputs.at(-1)).toContain("Today's Command Center");
      expect(outputs.at(-1)).toContain("Active Skills:** 1");

      // /center reset clears state file
      const statePath = path.join(dataDir, COMMAND_CENTER_STATE_FILENAME);
      fs.writeFileSync(
        statePath,
        JSON.stringify({ messageId: "om_cli", receiveId: "oc_1", updatedAt: "now" }),
        "utf8",
      );
      await runtime.handleLine("/center reset");
      expect(outputs.at(-1)).toContain("Command Center Reset");
      expect(fs.existsSync(statePath)).toBe(false);

      // /evo disable
      await runtime.handleLine("/evo disable parse-release-tag");
      expect(outputs.at(-1)).toContain("Skill Disabled");
      expect(runtime.memory.skills.getSkill("parse-release-tag")?.status).toBe("disabled");

      // /evo missing slug
      await runtime.handleLine("/evo approve unknown-skill");
      expect(outputs.at(-1)).toContain("Skill Not Found");

      // /evo memory-ci
      await runtime.handleLine("/evo memory-ci");
      expect(outputs.at(-1)).toContain("Memory CI: PASS");
    } finally {
      await runtime.close();
    }
  });

  it("wires CommandCenterManager, /center, /evo, and debounced refreshes in daemon runtime", async () => {
    const dataDir = makeTempDir("pa-s4-daemon-");
    tempDirs.push(dataDir);
    const webhookSecret = "s4-test-secret";
    let sent = 0;
    let updated = 0;
    const adapter: CommandCenterAdapter = {
      async sendCardWithId() {
        sent += 1;
        return `om_daemon_cc_${sent}`;
      },
      async updateCard() {
        updated += 1;
      },
    };
    const attentionRouter = new AttentionRouter({
      calmGuard: new CalmGuard(),
      quietHours: null,
      dailyNudgeCap: 20,
      focusReader: () => false,
    });

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: path.join(dataDir, "daemon.sock"),
      webhookHost: "127.0.0.1",
      webhookPort: 0,
      webhookSecret,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      startImAdapters: false,
      attentionRouter,
      commandCenterAdapter: adapter,
    });

    try {
      const replies: LayeredCard[] = [];
      const reply = async (card: LayeredCard) => {
        replies.push(card);
      };
      const sendCmd = (text: string) =>
        runtime.handleInboundMessage(
          {
            id: `msg_${Math.random()}`,
            channel: "cli",
            senderId: "tester",
            text,
            receivedAt: new Date().toISOString(),
          },
          reply,
        );

      runtime.memory.skills.proposeSkill({
        slug: "daemon-skill",
        description: "Format deployment summary",
        jsCode: "return 'ok';",
        verifiedReplayCount: 4,
      });

      // /center initial send
      await sendCmd("/center");
      expect(replies.at(-1)?.title).toBe("Today's Command Center");
      expect(replies.at(-1)?.body).toContain("sent (om_daemon_cc_1)");
      expect(sent).toBe(1);
      expect(updated).toBe(0);

      // /evo approve + /evo skills + /evo memory-ci
      await sendCmd("/evo approve daemon-skill");
      expect(replies.at(-1)?.title).toBe("Skill Approved");
      expect(runtime.memory.skills.getSkill("daemon-skill")?.status).toBe("active");

      await sendCmd("/evo skills");
      expect(replies.at(-1)?.body).toContain("daemon-skill");

      await sendCmd("/evo memory-ci");
      expect(replies.at(-1)?.body).toContain("Memory CI: PASS");

      // /center refresh updates existing card in-place
      await sendCmd("/center refresh");
      expect(replies.at(-1)?.body).toContain("updated (om_daemon_cc_1)");
      expect(replies.at(-1)?.body).toContain("Active Skills:** 1");
      expect(sent).toBe(1);
      expect(updated).toBe(1);

      // Draft-First /ingest schedules a non-fatal Command Center refresh
      const baseUrl = `http://${runtime.webhookAddress?.host}:${runtime.webhookAddress?.port}`;
      const scheduleSpy = vi.spyOn(runtime.commandCenter, "scheduleRefresh");
      const ingestPayload = JSON.stringify({
        id: "evt_s4_1",
        source: "github-ci",
        title: "CI alert",
        body: "Check build",
        priority: "high",
        tags: ["ci_failed"],
        metadata: { suggestedCommand: "pnpm test" },
      });
      const res = await fetch(`${baseUrl}/ingest`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-nano-signature-256": signBody(ingestPayload, webhookSecret),
        },
        body: ingestPayload,
      });
      expect(res.status).toBe(202);
      expect(scheduleSpy).toHaveBeenCalled();

      // /mission mute triggers refresh scheduling
      scheduleSpy.mockClear();
      await sendCmd("/mission mute 10");
      expect(scheduleSpy).toHaveBeenCalled();

      // /center reset clears state
      await sendCmd("/center reset");
      expect(replies.at(-1)?.title).toBe("Command Center Reset");
      expect(runtime.commandCenter.getState()).toBeNull();
    } finally {
      await runtime.stop();
    }
  });
});
