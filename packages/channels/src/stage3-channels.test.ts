import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ActivityLedgerEntry, LayeredCard, ProceduralRecipe, StagedDraft } from "@pa/protocol";
import { AttentionRouter, CalmGuard } from "@pa/router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildHelpCard,
  createCliRuntime,
  formatDraftList,
  formatMissionStatus,
  formatRecipeList,
} from "./cli.js";
import {
  createDaemonRuntime,
  formatDraftList as daemonFormatDraftList,
  formatMissionStatus as daemonFormatMissionStatus,
  formatRecipeList as daemonFormatRecipeList,
} from "./daemon.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function signBody(body: string, secret: string): string {
  const digest = crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex");
  return `sha256=${digest}`;
}

describe("Stage 3 Wave 3: channels formatters, slash commands & Draft-First ingest", () => {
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

  it("re-exports Stage 3 formatters from daemon.ts and formats empty/populated states", () => {
    expect(daemonFormatDraftList).toBe(formatDraftList);
    expect(daemonFormatRecipeList).toBe(formatRecipeList);
    expect(daemonFormatMissionStatus).toBe(formatMissionStatus);

    expect(formatDraftList([])).toContain("No pending staged drafts");
    const sampleDraft: StagedDraft = {
      id: "draft_123",
      source: "github-ci",
      triggerSummary: "[github-ci] CI failed on main",
      title: "CI failed on main",
      preview: "Unit tests failed in packages/channels.",
      actionKind: "suggested_command",
      actionPayloadJson: JSON.stringify({ suggestedCommand: "pnpm test" }),
      autonomyLevel: "assist",
      status: "pending",
      createdAt: "2026-12-25T02:00:00.000Z",
    };
    const draftText = formatDraftList([sampleDraft]);
    expect(draftText).toContain("Staged Drafts (1)");
    expect(draftText).toContain("draft_123");
    expect(draftText).toContain("github-ci");
    expect(draftText).toContain("suggested_command");
    expect(draftText).toContain("pnpm test");

    expect(formatRecipeList([])).toContain("No procedural recipes");
    const sampleRecipe: ProceduralRecipe = {
      id: "rec_1",
      slug: "fix-ci-lint",
      version: 2,
      triggerSignature: "Biome lint error on pull request",
      workerKinds: ["pi", "headless"],
      preconditions: ["repo clean"],
      steps: ["run biome check --write", "rerun tests"],
      pitfalls: [],
      successCount: 3,
      failureCount: 1,
      status: "verified",
      sourceRefs: ["task_1"],
      createdAt: "2026-12-25T01:00:00.000Z",
      updatedAt: "2026-12-25T02:00:00.000Z",
    };
    const recipeText = formatRecipeList([sampleRecipe]);
    expect(recipeText).toContain("Procedural Recipes (1)");
    expect(recipeText).toContain("fix-ci-lint (v2)");
    expect(recipeText).toContain("ok=3 fail=1");
    expect(recipeText).toContain("workers=[pi,headless]");

    const sampleActivity: ActivityLedgerEntry = {
      id: "act_1",
      trigger: "ingest:github-ci",
      decision: "immediate",
      rationale: "urgent bypass enabled",
      autonomyLevel: "assist",
      createdAt: "2026-12-25T02:10:00.000Z",
    };
    const statusText = formatMissionStatus({
      missionUrl: "http://127.0.0.1:18790/mission",
      muteUntil: "2026-12-25T03:00:00.000Z",
      autonomy: [{ capability: "github-ci", level: "watch" }],
      activity: [sampleActivity],
      todaySpendUsd: 0.1234,
      cacheHitRate: 0.65,
      pendingDraftCount: 2,
    });
    expect(statusText).toContain("http://127.0.0.1:18790/mission");
    expect(statusText).toContain("muted until 2026-12-25T03:00:00.000Z");
    expect(statusText).toContain("Pending Drafts: 2");
    expect(statusText).toContain("todaySpend=$0.1234");
    expect(statusText).toContain("cacheHitRate=65.0%");
    expect(statusText).toContain("github-ci: watch");
    expect(statusText).toContain("ingest:github-ci -> immediate");

    const unmutedText = formatMissionStatus({
      muteUntil: null,
      autonomy: [],
      activity: [],
    });
    expect(unmutedText).toContain("active (unmuted)");
    expect(unmutedText).toContain("(default: assist)");
    expect(unmutedText).toContain("Recent Activity: none");
  });

  it("includes /draft, /recipes, and /mission in /help card", () => {
    const help = buildHelpCard();
    expect(help.body).toContain("/draft");
    expect(help.body).toContain("/recipes");
    expect(help.body).toContain("/mission");
  });

  it("supports /draft, /recipes, and /mission commands in CLI runtime", async () => {
    const dataDir = makeTempDir("pa-s3-cli-");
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
      const draft = runtime.memory.drafts.createDraft({
        source: "mail",
        triggerSummary: "Reply to Alice",
        title: "Draft reply to Alice",
        preview: "Thanks Alice, I will review the spec tonight.",
        actionKind: "review_draft",
        autonomyLevel: "assist",
      });

      const cmdDraft = runtime.memory.drafts.createDraft({
        source: "ci",
        triggerSummary: "Fix lint",
        title: "Lint failure",
        preview: "Biome found formatting issues.",
        actionKind: "suggested_command",
        actionPayloadJson: JSON.stringify({ suggestedCommand: "pnpm lint" }),
        autonomyLevel: "assist",
      });

      runtime.memory.recipes.upsertRecipe({
        slug: "sync-docs",
        triggerSignature: "Update docs after API change",
        workerKinds: ["pi"],
        steps: ["inspect diff", "update README"],
        status: "verified",
      });

      // /draft list
      await runtime.handleLine("/draft");
      expect(outputs.at(-1)).toContain(draft.id);
      expect(outputs.at(-1)).toContain(cmdDraft.id);

      // /draft approve
      await runtime.handleLine(`/draft approve ${cmdDraft.id}`);
      expect(outputs.at(-1)).toContain("Draft Approved");
      expect(outputs.at(-1)).toContain("pnpm lint");
      expect(runtime.memory.drafts.getDraft(cmdDraft.id)?.status).toBe("approved");

      // /draft dismiss
      await runtime.handleLine(`/draft dismiss ${draft.id}`);
      expect(outputs.at(-1)).toContain("Draft Dismissed");
      expect(runtime.memory.drafts.getDraft(draft.id)?.status).toBe("dismissed");

      // /draft missing id
      await runtime.handleLine("/draft approve missing_id");
      expect(outputs.at(-1)).toContain("Draft Not Found");

      // /recipes list + materialize
      await runtime.handleLine("/recipes");
      expect(outputs.at(-1)).toContain("sync-docs");

      await runtime.handleLine("/recipes materialize sync-docs");
      expect(outputs.at(-1)).toContain("Recipe Materialized");
      const skillFile = path.join(dataDir, "skills", "learned", "sync-docs", "SKILL.md");
      expect(fs.existsSync(skillFile)).toBe(true);
      expect(fs.readFileSync(skillFile, "utf8")).toContain("name: sync-docs");

      // /mission mute / unmute / autonomy / status
      await runtime.handleLine("/mission mute 15");
      expect(outputs.at(-1)).toContain("Mission Muted");

      await runtime.handleLine("/mission autonomy ci watch");
      expect(outputs.at(-1)).toContain("Autonomy Updated");
      expect(runtime.memory.activity.getAutonomyLevel("ci")).toBe("watch");

      await runtime.handleLine("/mission");
      expect(outputs.at(-1)).toContain("muted until");
      expect(outputs.at(-1)).toContain("ci: watch");

      await runtime.handleLine("/mission unmute");
      expect(outputs.at(-1)).toContain("Mission Unmuted");

      await runtime.handleLine("/mission");
      expect(outputs.at(-1)).toContain("active (unmuted)");

      await runtime.handleLine("/mission autonomy ci invalid_level");
      expect(outputs.at(-1)).toContain("Usage");

      const recentActivity = runtime.memory.activity.listRecent(20);
      expect(recentActivity.some((a) => a.trigger === "draft:approve:ci")).toBe(true);
      expect(recentActivity.some((a) => a.trigger === "draft:dismiss:mail")).toBe(true);
      expect(recentActivity.some((a) => a.trigger === "mission:mute")).toBe(true);
      expect(recentActivity.some((a) => a.trigger === "mission:unmute")).toBe(true);
      expect(recentActivity.some((a) => a.trigger === "mission:autonomy:ci")).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it("handles Draft-First /ingest, ActivityLedger, commands & Mission Control endpoints in daemon runtime", async () => {
    const dataDir = makeTempDir("pa-s3-daemon-");
    tempDirs.push(dataDir);
    const webhookSecret = "s3-test-secret";
    const emittedCards: LayeredCard[] = [];
    const attentionRouter = new AttentionRouter({
      calmGuard: new CalmGuard(),
      quietHours: null,
      dailyNudgeCap: 20,
      focusReader: () => false,
    });
    const seenCapturePrompts: string[] = [];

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
      routerBackend: {
        async runTurn(ctx) {
          seenCapturePrompts.push(ctx.userMessage);
          return { text: "captured ok" };
        },
      },
      onCard: (card) => emittedCards.push(card),
    });

    try {
      expect(runtime.webhookAddress).not.toBeNull();
      const baseUrl = `http://${runtime.webhookAddress?.host}:${runtime.webhookAddress?.port}`;

      // 1. Send Draft-First /ingest event (high priority + suggestedCommand + ci_failed tag)
      const ingestPayload = JSON.stringify({
        id: "evt_ci_1",
        source: "github-ci",
        title: "CI failed on PR #42",
        body: "Vitest failed in stage3-channels.test.ts",
        priority: "high",
        tags: ["ci_failed"],
        metadata: {
          suggestedCommand: "pnpm test",
          draftPreview: "Retry CI after fixing flaky timeout.",
        },
      });
      const ingestRes = await fetch(`${baseUrl}/ingest`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-nano-signature-256": signBody(ingestPayload, webhookSecret),
        },
        body: ingestPayload,
      });
      expect(ingestRes.status).toBe(202);

      // Verify StagedDraft created
      const pendingDrafts = runtime.memory.drafts.listDrafts({ status: "pending", limit: 10 });
      expect(pendingDrafts).toHaveLength(1);
      const draft = pendingDrafts[0];
      expect(draft?.source).toBe("github-ci");
      expect(draft?.actionKind).toBe("suggested_command");
      expect(draft?.preview).toContain("Retry CI after fixing flaky timeout.");

      // Verify ActivityLedger recorded
      const activity = runtime.memory.activity.listRecent(10);
      expect(activity.some((entry) => entry.trigger === "ingest:github-ci")).toBe(true);

      // Verify CardKit 2.0 Draft-and-Approve card emitted with actions
      const draftCard = emittedCards.find((card) =>
        card.actions?.some((a) => a.command === `/draft approve ${draft?.id}`),
      );
      expect(draftCard).toBeDefined();
      expect(draftCard?.actions).toEqual([
        {
          id: `draft-approve-${draft?.id}`,
          label: "✅ 批准执行",
          command: `/draft approve ${draft?.id}`,
        },
        {
          id: `draft-dismiss-${draft?.id}`,
          label: "🗑 忽略",
          command: `/draft dismiss ${draft?.id}`,
        },
      ]);

      // 2. Test daemon slash commands (/draft, /recipes, /mission)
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

      await sendCmd("/draft list");
      expect(replies.at(-1)?.body).toContain(draft?.id ?? "");

      await sendCmd(`/draft approve ${draft?.id}`);
      expect(replies.at(-1)?.title).toBe("Draft Approved");
      expect(runtime.memory.drafts.getDraft(draft?.id ?? "")?.status).toBe("approved");

      runtime.memory.recipes.upsertRecipe({
        slug: "daemon-recipe",
        triggerSignature: "Automate release notes",
        steps: ["collect commits", "summarize changes"],
        status: "verified",
      });
      await sendCmd("/recipes list");
      expect(replies.at(-1)?.body).toContain("daemon-recipe");
      await sendCmd("/recipes materialize daemon-recipe");
      expect(replies.at(-1)?.title).toBe("Recipe Materialized");
      expect(
        fs.existsSync(path.join(dataDir, "skills", "learned", "daemon-recipe", "SKILL.md")),
      ).toBe(true);

      await sendCmd("/mission");
      expect(replies.at(-1)?.body).toContain(`${baseUrl}/mission`);

      await sendCmd("/mission mute 20");
      expect(runtime.attentionRouter.isMuted()).toBe(true);

      await sendCmd("/mission unmute");
      expect(runtime.attentionRouter.isMuted()).toBe(false);

      await sendCmd("/mission autonomy github-ci autonomous");
      expect(runtime.memory.activity.getAutonomyLevel("github-ci")).toBe("autonomous");

      // 3. Verify Mission Control HTTP endpoints wired by daemon.ts
      const snapRes = await fetch(`${baseUrl}/api/mission/snapshot`);
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as Record<string, unknown>;
      expect(snap.ok).toBe(true);
      expect(Array.isArray(snap.drafts)).toBe(true);
      expect(Array.isArray(snap.activity)).toBe(true);
      expect(Array.isArray(snap.autonomy)).toBe(true);

      const autoRes = await fetch(`${baseUrl}/api/mission/autonomy`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ capability: "calendar", level: "watch" }),
      });
      expect(autoRes.status).toBe(200);
      expect(runtime.memory.activity.getAutonomyLevel("calendar")).toBe("watch");

      const muteRes = await fetch(`${baseUrl}/api/mission/mute`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ minutes: 10 }),
      });
      expect(muteRes.status).toBe(200);
      const muteBody = (await muteRes.json()) as { muteUntil: string | null };
      expect(muteBody.muteUntil).not.toBeNull();
      expect(runtime.attentionRouter.isMuted()).toBe(true);

      const unmuteRes = await fetch(`${baseUrl}/api/mission/mute`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ minutes: 0 }),
      });
      expect(unmuteRes.status).toBe(200);
      expect(runtime.attentionRouter.isMuted()).toBe(false);

      const captureBody = JSON.stringify({
        text: "Remember to follow up on PR #42",
        activeApp: "Ghostty",
        mirrorToFeishu: false,
      });
      const captureRes = await fetch(`${baseUrl}/api/capture`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-nano-signature-256": signBody(captureBody, webhookSecret),
        },
        body: captureBody,
      });
      expect(captureRes.status).toBe(200);
      const captureJson = (await captureRes.json()) as { ok: boolean; reply?: string };
      expect(captureJson.ok).toBe(true);
      expect(captureJson.reply).toBe("captured ok");
      expect(seenCapturePrompts.some((p) => p.includes("Active App: Ghostty"))).toBe(true);
      expect(seenCapturePrompts.some((p) => p.includes("Remember to follow up on PR #42"))).toBe(
        true,
      );
    } finally {
      await runtime.stop();
    }
  });
});
