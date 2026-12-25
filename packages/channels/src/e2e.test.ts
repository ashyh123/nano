import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore, MemoryWriteBoundError, ObeliskAdapter, WriteBudgetTracker } from "@pa/memory";
import type { LayeredCard, ProgressEvent, SocketEvent } from "@pa/protocol";
import { CalmGuard, type RouterModelBackend, ThinRouter } from "@pa/router";
import { SocketBusClient, TaskSupervisor } from "@pa/supervisor";
import { type ExecFn, SednaRunner, SednaWorker } from "@pa/workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildWorkerCompletionUpdate,
  createCliRuntime,
  findDreamRunFromExit,
  formatDiscardResultCard,
  formatMergeResultCard,
  formatPruneWorktreesBody,
  formatRoutesBody,
  formatWorktreesBody,
  mapExitEventToRouteOutcome,
  parseMergeCommand,
  parseWorktreesCommand,
} from "./cli.js";
import { createDaemonRuntime } from "./daemon.js";
import { formatLayeredCard } from "./formatter.js";
import type { PopupDisplayRequest, PopupDisplayResult, PopupRunner } from "./macos-popup.js";

const testSocketDir = process.env.PA_TEST_SOCKET_DIR ?? "/tmp";

describe("End-to-End Pipeline (CLI/Router -> T2 Socket -> SednaWorker -> handOff -> L1/L2/L3)", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    // Isolate e2e dreaming/runtime tests from slow live host `obelisk --build` scans and network embeddings.
    vi.stubEnv("PA_EMBEDDING_DISABLED", "1");
    vi.spyOn(ObeliskAdapter.prototype, "rebuildIndex").mockResolvedValue({
      ok: true,
      detail: "stubbed in e2e",
    });
    vi.spyOn(ObeliskAdapter.prototype, "listSessionsAfter").mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("runs full vertical loop with handOff block/resume, receipt verification, compaction, and pa-ledger drilldown", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-e2e-"));
    tempDirs.push(tmpDir);

    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nNano E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nmacOS", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nVerify all receipts.", "utf8");

    const dbPath = path.join(tmpDir, "memory.db");
    const sockPath = path.join(testSocketDir, `pa-e2e-${process.pid}-${Date.now()}.sock`);
    const memory = new MemoryStore({ l0Dir, dbPath });

    // Seed L1 slot
    memory.l1.slots.setSlot("pkg_manager", "pnpm", "user");

    // Mock Sedna CLI: first call triggers handOff, second call (waitForControl) completes
    let callIdx = 0;
    const mockExec: ExecFn = async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            __pa_handoff__: true,
            reason: "2FA required for portal",
            spaceId: "space-portal",
            tabId: "tab-1",
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          resumed: true,
          summary: "Collected portal dashboard summary",
          artifacts: [
            {
              kind: "sedna_space",
              location: "space-portal",
              description: "Authenticated portal space",
            },
          ],
          verification: { passed: true, evidence: "status=200, 3 items extracted" },
        }),
        stderr: "",
      };
    };

    const sednaWorker = new SednaWorker({
      runner: new SednaRunner({ exec: mockExec }),
    });

    const supervisor = new TaskSupervisor({
      socketPath: sockPath,
      ledger: memory.l3,
    });
    supervisor.registerRunner("sedna", sednaWorker);
    await supervisor.start();

    const receivedEvents: SocketEvent[] = [];
    const client = new SocketBusClient(sockPath);
    client.onEvent((ev) => receivedEvents.push(ev));
    await client.connect();

    const router = new ThinRouter({
      memory,
      supervisor,
      backend: {
        async runTurn(ctx) {
          const recalled = ctx.memory.l1.recall("pnpm");
          return {
            text: `Fast reply: using ${recalled.slots[0]?.value ?? "unknown"}`,
            provenance: recalled.provenance,
          };
        },
      },
    });

    try {
      // 1. Fast Triage turn with L0 pin + L1 Memory Provenance
      const fastTurn = await router.handleMessage("What package manager do I use?");
      expect(fastTurn.reply).toContain("pnpm");
      const memoryCard = fastTurn.cards.find((c) => c.kind === "memory");
      expect(memoryCard).toBeDefined();
      if (memoryCard) {
        expect(formatLayeredCard(memoryCard)).toContain("L1_SLOT");
      }

      // 2. Dispatch Sedna task -> triggers handOff block event over Unix Socket
      const dispatched = await supervisor.dispatch({
        taskId: "e2e-sedna-1",
        workerKind: "sedna",
        goal: "Collect portal summary",
        instructions: "return { ok: true };",
      });

      // Wait until block event arrives over socket
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timed out waiting for block")), 3000);
        const timer = setInterval(() => {
          if (receivedEvents.some((e) => e.type === "block")) {
            clearInterval(timer);
            clearTimeout(timeout);
            resolve();
          }
        }, 15);
      });

      const blockEv = receivedEvents.find((e) => e.type === "block");
      expect(blockEv?.type).toBe("block");

      // 3. Resume blocked task and wait for exit + receipt verification
      await supervisor.resumeTask(dispatched.taskId);
      const finalRecord = await supervisor.waitForTask(dispatched.taskId);
      expect(finalRecord.status).toBe("completed");
      expect(finalRecord.receipt).toBeDefined();
      if (finalRecord.receipt) {
        const taskCards = router.verifyReceipt(finalRecord.receipt);
        const taskCard = taskCards[0];
        expect(taskCard?.kind).toBe("task");
        if (taskCard) {
          expect(formatLayeredCard(taskCard)).toContain("[Task] ✅ 后台任务 #e2e-sedna-1 核验汇报");
          expect(formatLayeredCard(taskCard)).toContain("完成时间：");
          expect(formatLayeredCard(taskCard)).toContain("已完成");
        }
      }

      // 4. Compaction -> L3 archive + L2 6-part recap + pa-ledger CLI drilldown
      const compacted = router.compactSession({
        sessionId: "sess-e2e-1",
        channel: "cli",
        transcriptJsonl: '{"role":"user","content":"Check portal dashboard"}\n',
        recap: {
          goal: "Verify E2E pipeline",
          decisions: ["Use Sedna handOff for 2FA"],
          state: "Completed",
          artifacts: ["space-portal"],
          risks: [],
          next: ["Move to Phase 2"],
        },
      });
      expect(compacted.recap.ledgerSessionId).toBe("sess-e2e-1");

      const cliOut = execFileSync(
        process.execPath,
        [
          path.resolve(import.meta.dirname, "../../memory/dist/cli.js"),
          "drilldown",
          "sess-e2e-1",
          "--db",
          dbPath,
          "--json",
        ],
        { encoding: "utf8" },
      );
      const parsed = JSON.parse(cliOut) as { id: string; transcriptJsonl: string };
      expect(parsed.id).toBe("sess-e2e-1");
      expect(parsed.transcriptJsonl).toContain("Check portal dashboard");
    } finally {
      await client.close();
      await supervisor.stop();
      memory.close();
    }
  });

  it("handles /dream status, /dream now, /dream diff, /dream rollback, /prompt-budget, /obelisk, and stops DreamScheduler on close", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cli-dream-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nCLI Dream E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const outputs: string[] = [];
    const sockPath = path.join(testSocketDir, `pa-cli-e2e-${process.pid}-${Date.now()}.sock`);

    const runtime = await createCliRuntime({
      dataDir,
      socketPath: sockPath,
      color: false,
      enableDreamScheduler: true,
      output: (text) => outputs.push(text),
      dreamGenerator: async () => ({
        upsertSlots: [{ key: "preferred_editor", value: "neovim", reason: "user stated" }],
        deleteSlots: [],
        upsertTopics: [
          {
            slug: "dreaming-v2",
            title: "Dreaming V2",
            summary: "Automated nightly memory consolidation",
            synonyms: ["dream"],
            ledgerRefs: ["sess-cli-obelisk-1"],
            weight: 1.8,
          },
        ],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [],
      }),
    });

    try {
      // Seed L1 narrative & L3 session for delta + obelisk search
      runtime.memory.l1.slots.setSlot("preferred_editor", "vscode", "seed");
      runtime.memory.l1.narratives.append("Switched editor to neovim for speed", ["tools"], 1.5);
      runtime.memory.l3.appendSession({
        id: "sess-cli-obelisk-1",
        channel: "cli",
        transcriptJsonl: '{"role":"user","text":"neovim migration notes"}\n',
        summary: "Neovim migration notes",
      });

      // 1. /dream status
      expect(await runtime.handleLine("/dream status")).toBe(true);
      expect(outputs.at(-1)).toContain("Dream Status");
      expect(outputs.at(-1)).toContain("HasNewData: true");

      // 2. /dream now
      expect(await runtime.handleLine("/dream now")).toBe(true);
      expect(outputs.at(-1)).toContain("Dream Run (completed)");
      expect(runtime.memory.l1.slots.getSlot("preferred_editor")?.value).toBe("neovim");

      // 3. /dream diff
      expect(await runtime.handleLine("/dream diff")).toBe(true);
      expect(outputs.at(-1)).toContain("Dream Diff");
      expect(outputs.at(-1)).toContain("+slots:1");

      // 4. /prompt-budget
      expect(await runtime.handleLine("/prompt-budget")).toBe(true);
      expect(outputs.at(-1)).toContain("System Prompt Budget");
      expect(outputs.at(-1)).toContain("16384 B");

      // 5. /obelisk <query>
      expect(await runtime.handleLine("/obelisk neovim")).toBe(true);
      const obeliskOut = outputs.at(-1) ?? "";
      expect(obeliskOut).toContain("Obelisk Search");
      expect(obeliskOut).toMatch(/Source: (obelisk|l3_fallback)/);
      if (obeliskOut.includes("Source: l3_fallback")) {
        expect(obeliskOut).toContain("sess-cli-obelisk-1");
      } else {
        expect(obeliskOut).toContain("[OBELISK]");
      }

      // 6. /dream rollback
      expect(await runtime.handleLine("/dream rollback")).toBe(true);
      expect(outputs.at(-1)).toContain("Dream Rollback");
      expect(runtime.memory.l1.slots.getSlot("preferred_editor")?.value).toBe("vscode");
    } finally {
      await runtime.close();
      // Verify DreamScheduler interval is cleared and no timer handle remains active
      const schedulerInternal = runtime.dreamScheduler as unknown as { timer: unknown };
      expect(schedulerInternal.timer).toBeNull();
      if (fs.existsSync(sockPath)) {
        fs.rmSync(sockPath, { force: true });
      }
    }
  });

  it("auto-runs missed-day startup catch-up when CLI starts with unconsolidated data", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cli-catchup-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const dbPath = path.join(dataDir, "memory.db");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nCLI CatchUp E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    // Seed unconsolidated narrative before starting runtime
    const seedMem = new MemoryStore({ dbPath, l0Dir });
    seedMem.l1.narratives.append("Unconsolidated yesterday task", ["ops"], 1.4);
    seedMem.close();

    const outputs: string[] = [];
    const sockPath = path.join(testSocketDir, `pa-cli-catchup-${process.pid}-${Date.now()}.sock`);

    const runtime = await createCliRuntime({
      dataDir,
      socketPath: sockPath,
      color: false,
      enableDreamScheduler: true,
      output: (text) => outputs.push(text),
      dreamGenerator: async () => ({
        upsertSlots: [{ key: "catchup_slot", value: "consolidated", reason: "startup-catchup" }],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [],
      }),
    });

    try {
      const catchUpRecord = await runtime.startupCatchUpPromise;
      expect(catchUpRecord?.status).toBe("completed");
      expect(runtime.memory.l1.slots.getSlot("catchup_slot")?.value).toBe("consolidated");
      expect(outputs.some((o) => o.includes("Dream Catch-Up Completed"))).toBe(true);

      expect(await runtime.handleLine("/dream status")).toBe(true);
      expect(outputs.at(-1)).toContain("MissedRunDate: none");
    } finally {
      await runtime.close();
      const schedulerInternal = runtime.dreamScheduler as unknown as { timer: unknown };
      expect(schedulerInternal.timer).toBeNull();
      if (fs.existsSync(sockPath)) {
        fs.rmSync(sockPath, { force: true });
      }
    }
  });

  it("runs Phase 3 daemon with webhook health/signature verification, cron heartbeat tick, and clean shutdown", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-daemon-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nDaemon E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const webhookSecret = crypto.randomBytes(24).toString("hex");
    const sockPath = path.join(testSocketDir, `pa-daemon-e2e-${process.pid}-${Date.now()}.sock`);
    const emittedCards: LayeredCard[] = [];

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      webhookHost: "127.0.0.1",
      webhookPort: 0,
      webhookSecret,
      enableDreamScheduler: true,
      enableCronScheduler: true,
      cronPollIntervalMs: 60_000,
      onCard: (card) => emittedCards.push(card),
      dreamGenerator: async () => ({
        upsertSlots: [],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [],
      }),
    });

    try {
      expect(runtime.webhookAddress).not.toBeNull();
      const addr = runtime.webhookAddress;
      if (!addr) {
        throw new Error("Expected webhook server address to be bound");
      }
      const baseUrl = `http://${addr.host}:${addr.port}`;

      // 1. GET /health returns 200
      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as { ok: boolean; status: string };
      expect(healthBody.ok).toBe(true);
      expect(healthBody.status).toBe("ok");

      // 2. Signed POST /webhooks/sedna returns 200 and emits a card; bad signature returns 401
      const eventBody = JSON.stringify({
        eventId: "evt-daemon-e2e-1",
        eventType: "session_updated",
        sessionId: "pa-sedna-1",
        spaceId: "space-e2e",
        taskId: "sedna-e2e-task",
        payload: { state: "active" },
        timestamp: new Date().toISOString(),
      });
      const validSig = `sha256=${crypto.createHmac("sha256", webhookSecret).update(eventBody).digest("hex")}`;

      const badSigRes = await fetch(`${baseUrl}/webhooks/sedna`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-sedna-signature-256": `sha256=${"0".repeat(64)}`,
        },
        body: eventBody,
      });
      expect(badSigRes.status).toBe(401);

      const goodSigRes = await fetch(`${baseUrl}/webhooks/sedna`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-sedna-signature-256": validSig,
        },
        body: eventBody,
      });
      expect(goodSigRes.status).toBe(200);
      expect(
        emittedCards.some(
          (card) =>
            card.kind === "task" &&
            card.taskId === "sedna-e2e-task" &&
            card.title.includes("session_updated"),
        ),
      ).toBe(true);

      // 3. CronScheduler addJob + tick executes a due heartbeat job
      const addedAt = new Date(Date.now() - 120_000);
      runtime.cronScheduler.addJob({
        name: "e2e-heartbeat",
        scheduleExpr: "every:1m",
        actionKind: "heartbeat",
        payload: { message: "daemon-alive" },
        now: addedAt,
      });
      const summaries = await runtime.cronScheduler.tick(new Date());
      expect(summaries).toHaveLength(1);
      expect(summaries[0]?.jobName).toBe("e2e-heartbeat");
      expect(summaries[0]?.status).toBe("completed");
      expect(
        emittedCards.some(
          (card) =>
            card.kind === "system" &&
            card.title === "Daemon Heartbeat" &&
            card.body.includes("daemon-alive"),
        ),
      ).toBe(true);
    } finally {
      // 4. stop() cleanly closes HTTP server, timers, and DBs without leaking handles
      await runtime.stop();
      expect(runtime.webhookServer?.address()).toBeNull();
      const dreamInternal = runtime.dreamScheduler as unknown as { timer: unknown };
      const cronInternal = runtime.cronScheduler as unknown as { timer: unknown; closed: boolean };
      expect(dreamInternal.timer).toBeNull();
      expect(cronInternal.timer).toBeNull();
      expect(cronInternal.closed).toBe(true);
      if (fs.existsSync(sockPath)) {
        fs.rmSync(sockPath, { force: true });
      }
    }
  });

  it("auto-answers need_input from L1 slots over UDS, supports /msg steering, /inspect snapshots, and /resume <id> <answer> in CLI runtime", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cli-comms-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nCLI Comms E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const outputs: string[] = [];
    const sockPath = path.join(testSocketDir, `pa-cli-comms-${process.pid}-${Date.now()}.sock`);

    const runtime = await createCliRuntime({
      dataDir,
      socketPath: sockPath,
      color: false,
      enableDreamScheduler: true,
      enableCronScheduler: true,
      output: (text) => outputs.push(text),
      dreamGenerator: async () => ({
        upsertSlots: [],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [],
      }),
    });

    const waitForCondition = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    try {
      // Seed authoritative L1 slot
      runtime.memory.l1.slots.setSlot("package_manager", "pnpm", "user");

      let capturedPkgAnswer = "";
      let capturedDeployEnv = "";
      const steeredMessages: string[] = [];
      const outputLines: string[] = [];
      let resolveSteer: (() => void) | undefined;
      const steerPromise = new Promise<void>((resolve) => {
        resolveSteer = resolve;
      });

      runtime.supervisor.registerRunner("headless", {
        async execute(spec, ctx) {
          ctx.registerInspector((tailLines) => outputLines.slice(-tailLines).join("\n"));
          ctx.onSteeringMessage((msg) => {
            steeredMessages.push(msg.text);
            outputLines.push(`steered=${msg.text}`);
            resolveSteer?.();
          });

          if (spec.taskId === "comms-auto-1") {
            outputLines.push("step=asking-router");
            capturedPkgAnswer = await ctx.askRouter("Which package manager should I use?");
            outputLines.push(`pkg_manager=${capturedPkgAnswer}`);
            await steerPromise;
            return {
              taskId: spec.taskId,
              workerKind: spec.workerKind,
              status: "completed",
              summary: `Used ${capturedPkgAnswer} with steering: ${steeredMessages.join(", ")}`,
              artifacts: [],
              verification: { passed: true, evidence: `pkg=${capturedPkgAnswer}` },
              fileTrails: [],
              nextActions: [],
            };
          }

          capturedDeployEnv = await ctx.askRouter("Which target environment?", ["staging", "prod"]);
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: `Deployed to ${capturedDeployEnv}`,
            artifacts: [],
            verification: { passed: true, evidence: `env=${capturedDeployEnv}` },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      // 1. Auto-answer hit: worker asks -> UDS block(need_input) -> Router auto-answers "pnpm"
      await runtime.supervisor.dispatch({
        taskId: "comms-auto-1",
        workerKind: "headless",
        goal: "Install deps with preferred package manager",
        instructions: "Ask router for package manager then wait for steering.",
      });

      await waitForCondition(
        () =>
          capturedPkgAnswer === "pnpm" &&
          outputs.some((o) => o.includes("Auto-Answered Worker Input")),
        "auto-answer pnpm and Memory Provenance card",
      );

      expect(capturedPkgAnswer).toBe("pnpm");
      const autoAnswerCard = outputs.find((o) => o.includes("Auto-Answered Worker Input"));
      expect(autoAnswerCard).toContain("[Memory Provenance]");
      expect(autoAnswerCard).toContain("L1_SLOT");
      expect(autoAnswerCard).toContain("package_manager=pnpm");
      expect(outputs.some((o) => o.includes("Task Blocked (need_input)"))).toBe(false);

      // 2. /inspect <taskId> shows status, recent events/messages, outputTail, and truncated flag
      expect(await runtime.handleLine("/inspect comms-auto-1")).toBe(true);
      const inspectOut = outputs.at(-1) ?? "";
      expect(inspectOut).toContain("[Task] Task Snapshot (comms-auto-1)");
      expect(inspectOut).toContain("Status: running");
      expect(inspectOut).toContain("Recent Events:");
      expect(inspectOut).toContain("Recent Messages:");
      expect(inspectOut).toContain("Which package manager should I use?");
      expect(inspectOut).toContain("Output Tail (truncated=false):");
      expect(inspectOut).toContain("pkg_manager=pnpm");

      // 3. /msg <taskId> <text> steers live worker and allows completion
      expect(await runtime.handleLine("/msg comms-auto-1 enable strict mode")).toBe(true);
      const msgOut = outputs.at(-1) ?? "";
      expect(msgOut).toContain("[Task] Message Sent to Worker");
      expect(msgOut).toContain("enable strict mode");

      const autoRecord = await runtime.supervisor.waitForTask("comms-auto-1");
      expect(autoRecord.status).toBe("completed");
      expect(steeredMessages).toEqual(["enable strict mode"]);
      expect(autoRecord.receipt?.summary).toContain("Used pnpm with steering: enable strict mode");

      // 4. Auto-answer miss escalates with numbered choices -> /resume <taskId> <answer>
      await runtime.supervisor.dispatch({
        taskId: "comms-miss-1",
        workerKind: "headless",
        goal: "Deploy build",
        instructions: "Ask router for deploy environment.",
      });

      await waitForCondition(
        () => outputs.some((o) => o.includes("Task Blocked (need_input)")),
        "need_input escalation card",
      );
      const escalationCard = outputs.find((o) => o.includes("Task Blocked (need_input)")) ?? "";
      expect(escalationCard).toContain("1. staging");
      expect(escalationCard).toContain("2. prod");

      expect(await runtime.handleLine("/resume comms-miss-1 staging")).toBe(true);
      expect(outputs.at(-1)).toContain("Resumed blocked task comms-miss-1 with answer: staging");

      const missRecord = await runtime.supervisor.waitForTask("comms-miss-1");
      expect(missRecord.status).toBe("completed");
      expect(capturedDeployEnv).toBe("staging");
    } finally {
      await runtime.close();
      const dreamInternal = runtime.dreamScheduler as unknown as { timer: unknown };
      const cronInternal = runtime.cronScheduler as unknown as { timer: unknown; closed: boolean };
      expect(dreamInternal.timer).toBeNull();
      expect(cronInternal.timer).toBeNull();
      expect(cronInternal.closed).toBe(true);
      expect(fs.existsSync(sockPath)).toBe(false);
    }
  });

  it("handles /msg, /inspect, /resume <id> <answer>, and deduplicated need_input auto-answer in daemon runtime", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-daemon-comms-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nDaemon Comms E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const sockPath = path.join(testSocketDir, `pa-daemon-comms-${process.pid}-${Date.now()}.sock`);
    const emittedCards: LayeredCard[] = [];
    const imSentBodies: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      imSentBodies.push(typeof init?.body === "string" ? init.body : "");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: true,
      enableCronScheduler: true,
      cronPollIntervalMs: 60_000,
      telegram: {
        botToken: "test-token",
        defaultChatId: "12345",
        fetchImpl: mockFetch,
      },
      onCard: (card) => emittedCards.push(card),
      dreamGenerator: async () => ({
        upsertSlots: [],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [],
      }),
    });

    const waitForCondition = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    try {
      runtime.memory.l1.slots.setSlot("package_manager", "pnpm", "user");

      let pkgAnswer = "";
      let envAnswer = "";
      const steered: string[] = [];
      let resolveSteer: (() => void) | undefined;
      const steerPromise = new Promise<void>((resolve) => {
        resolveSteer = resolve;
      });

      runtime.supervisor.registerRunner("headless", {
        async execute(spec, ctx) {
          ctx.registerInspector(() => `task=${spec.taskId}\npkg=${pkgAnswer}`);
          ctx.onSteeringMessage((msg) => {
            steered.push(msg.text);
            resolveSteer?.();
          });

          if (spec.taskId === "daemon-auto-1") {
            pkgAnswer = await ctx.askRouter("Which package manager should I use?");
            await steerPromise;
            return {
              taskId: spec.taskId,
              workerKind: spec.workerKind,
              status: "completed",
              summary: `ok:${pkgAnswer}`,
              artifacts: [],
              verification: { passed: true, evidence: "ok" },
              fileTrails: [],
              nextActions: [],
            };
          }

          envAnswer = await ctx.askRouter("Which target environment?", ["staging", "prod"]);
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: `env:${envAnswer}`,
            artifacts: [],
            verification: { passed: true, evidence: "ok" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.supervisor.dispatch({
        taskId: "daemon-auto-1",
        workerKind: "headless",
        goal: "Check package manager",
        instructions: "Ask router then wait for steer.",
      });

      await waitForCondition(
        () =>
          pkgAnswer === "pnpm" &&
          emittedCards.some((c) => c.title === "Auto-Answered Worker Input"),
        "daemon auto-answer card on onCard",
      );

      // Verify exactly ONE Auto-Answered card reached onCard, and CalmGuard keeps routine need_input_auto quiet on IM
      expect(emittedCards.filter((c) => c.title === "Auto-Answered Worker Input")).toHaveLength(1);
      expect(imSentBodies.filter((b) => b.includes("Auto-Answered Worker Input"))).toHaveLength(0);

      const replies: LayeredCard[] = [];
      const sendInbound = (text: string) =>
        runtime.handleInboundMessage(
          {
            id: crypto.randomUUID(),
            channel: "telegram",
            senderId: "u1",
            text,
            receivedAt: new Date().toISOString(),
          },
          async (card) => {
            replies.push(card);
          },
        );

      await sendInbound("/inspect daemon-auto-1");
      expect(replies.at(-1)?.kind).toBe("task");
      expect(replies.at(-1)?.body).toContain("Output Tail (truncated=false):");
      expect(replies.at(-1)?.body).toContain("pkg=pnpm");

      await sendInbound("/msg daemon-auto-1 run lint");
      expect(replies.at(-1)?.title).toBe("Message Sent to Worker");
      expect(replies.at(-1)?.body).toContain("run lint");

      const autoRecord = await runtime.supervisor.waitForTask("daemon-auto-1");
      expect(autoRecord.status).toBe("completed");
      expect(steered).toEqual(["run lint"]);

      await runtime.supervisor.dispatch({
        taskId: "daemon-miss-1",
        workerKind: "headless",
        goal: "Deploy",
        instructions: "Ask router for target env.",
      });

      await waitForCondition(
        () =>
          emittedCards.some((c) => c.title === "Task Blocked (need_input)") &&
          imSentBodies.some((b) => b.includes("Task Blocked (need_input)")),
        "daemon escalation card on onCard and IM broadcast",
      );
      expect(emittedCards.filter((c) => c.title === "Task Blocked (need_input)")).toHaveLength(1);
      expect(imSentBodies.filter((b) => b.includes("Task Blocked (need_input)"))).toHaveLength(1);

      await sendInbound("/resume daemon-miss-1 prod");
      expect(replies.at(-1)?.body).toContain(
        "Resumed blocked task daemon-miss-1 with answer: prod",
      );

      const missRecord = await runtime.supervisor.waitForTask("daemon-miss-1");
      expect(missRecord.status).toBe("completed");
      expect(envAnswer).toBe("prod");
    } finally {
      await runtime.stop();
      const dreamInternal = runtime.dreamScheduler as unknown as { timer: unknown };
      const cronInternal = runtime.cronScheduler as unknown as { timer: unknown; closed: boolean };
      expect(dreamInternal.timer).toBeNull();
      expect(cronInternal.timer).toBeNull();
      expect(cronInternal.closed).toBe(true);
      expect(fs.existsSync(sockPath)).toBe(false);
    }
  });

  it("dispatches a real HeadlessWorker task via CLI /dispatch headless, verifies receipt, and exposes output via /inspect", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cli-headless-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nCLI Headless E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const outputs: string[] = [];
    const sockPath = path.join(testSocketDir, `pa-cli-headless-${process.pid}-${Date.now()}.sock`);

    const runtime = await createCliRuntime({
      dataDir,
      socketPath: sockPath,
      color: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      output: (text) => outputs.push(text),
    });

    try {
      expect(await runtime.handleLine(`/dispatch headless node -e 'console.log("audit-ok")'`)).toBe(
        true,
      );
      const dispatchOut = outputs.at(-1) ?? "";
      expect(dispatchOut).toContain("[Task] Worker Dispatched");
      const match = /Dispatched (headless-[a-z0-9-]+) \[headless\]/.exec(dispatchOut);
      const taskId = match?.[1];
      expect(taskId).toBeDefined();
      if (!taskId) {
        throw new Error(`Could not extract headless taskId from: ${dispatchOut}`);
      }

      const record = await runtime.supervisor.waitForTask(taskId);
      expect(record.status).toBe("completed");
      expect(record.receipt?.workerKind).toBe("headless");
      expect(record.receipt?.verification.passed).toBe(true);
      expect(record.receipt?.verification.evidence).toContain("audit-ok");

      expect(await runtime.handleLine(`/inspect ${taskId}`)).toBe(true);
      const inspectOut = outputs.at(-1) ?? "";
      expect(inspectOut).toContain(`[Task] Task Snapshot (${taskId})`);
      expect(inspectOut).toContain("audit-ok");
    } finally {
      await runtime.close();
      expect(fs.existsSync(sockPath)).toBe(false);
    }
  });

  it("runs /dispatch dreaming cleanly with quiet background handling and surfaces pending L0 proposals", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cli-dreamworker-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nDreamWorker E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const outputs: string[] = [];
    const sockPath = path.join(
      testSocketDir,
      `pa-cli-dreamworker-${process.pid}-${Date.now()}.sock`,
    );
    let emitProposal = false;

    const runtime = await createCliRuntime({
      dataDir,
      socketPath: sockPath,
      color: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      output: (text) => outputs.push(text),
      dreamGenerator: async () => ({
        upsertSlots: [
          {
            key: emitProposal ? "dream_slot_proposal" : "dream_slot_clean",
            value: emitProposal ? "with-proposal" : "quiet",
            reason: "dreaming-worker-e2e",
          },
        ],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: emitProposal
          ? [
              {
                targetFile: "rules.md",
                rationale: "Recurring user preference",
                proposedAddition: "Always run biome check before completing.",
              },
            ]
          : [],
      }),
    });

    const waitForCondition = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    try {
      runtime.memory.l1.narratives.append("Unconsolidated note for clean dream", ["ops"], 1.3);

      // 1. Clean background dreaming run via /dispatch dreaming
      expect(await runtime.handleLine("/dispatch dreaming")).toBe(true);
      const firstDispatchOut = outputs.at(-1) ?? "";
      expect(firstDispatchOut).toContain("[Task] Worker Dispatched");
      const firstTaskId = /Dispatched (dreaming-[a-z0-9-]+) \[dreaming\]/.exec(
        firstDispatchOut,
      )?.[1];
      expect(firstTaskId).toBeDefined();
      if (!firstTaskId) {
        throw new Error(`Missing dreaming taskId in: ${firstDispatchOut}`);
      }

      const firstRecord = await runtime.supervisor.waitForTask(firstTaskId);
      expect(firstRecord.status).toBe("completed");
      await waitForCondition(
        () => runtime.router.hasPendingMemoryRefresh(),
        "pending memory refresh after clean dreaming worker exit",
      );
      expect(runtime.memory.l1.slots.getSlot("dream_slot_clean")?.value).toBe("quiet");
      // Clean run stays calm: no L0 proposal card and no noisy Task Worker Done card
      expect(outputs.some((o) => o.includes("Dreaming 审批 · 待确认"))).toBe(false);
      expect(outputs.some((o) => o.includes("Dreaming completed"))).toBe(false);
      expect(outputs.some((o) => o.includes("Dream run completed"))).toBe(false);

      // Deferred Zone B refresh flips cleanly when idle
      expect(runtime.router.refreshMemorySnapshotIfIdle()).toBe(true);
      expect(runtime.router.hasPendingMemoryRefresh()).toBe(false);

      // 2. Forced dreaming run with pending L0 proposal DOES surface [Memory] card
      emitProposal = true;
      runtime.memory.l1.narratives.append("Note triggering L0 proposal", ["rules"], 1.5);
      expect(await runtime.handleLine("/dispatch dreaming force")).toBe(true);
      const secondDispatchOut = outputs.at(-1) ?? "";
      expect(secondDispatchOut).toContain("force=true");
      const secondTaskId = /Dispatched (dreaming-[a-z0-9-]+) \[dreaming\]/.exec(
        secondDispatchOut,
      )?.[1];
      expect(secondTaskId).toBeDefined();
      if (!secondTaskId) {
        throw new Error(`Missing second dreaming taskId in: ${secondDispatchOut}`);
      }

      const secondRecord = await runtime.supervisor.waitForTask(secondTaskId);
      expect(secondRecord.status).toBe("completed");
      await waitForCondition(
        () => outputs.some((o) => o.includes("Dreaming 审批 · 待确认 1 条 L0 提议")),
        "surfaced L0 proposal card",
      );
      expect(outputs.some((o) => o.includes("Always run biome check before completing."))).toBe(
        true,
      );
      expect(runtime.router.hasPendingMemoryRefresh()).toBe(true);
    } finally {
      await runtime.close();
      expect(fs.existsSync(sockPath)).toBe(false);
    }
  });

  it("displays recorded routing entries and stats via /routes in CLI and daemon runtimes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-routes-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nRoutes E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const cliOutputs: string[] = [];
    const cliSock = path.join(testSocketDir, `pa-cli-routes-${process.pid}-${Date.now()}.sock`);
    const cliRuntime = await createCliRuntime({
      dataDir,
      socketPath: cliSock,
      color: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      output: (text) => cliOutputs.push(text),
    });

    const daemonSock = path.join(
      testSocketDir,
      `pa-daemon-routes-${process.pid}-${Date.now()}.sock`,
    );
    const daemonRuntime = await createDaemonRuntime({
      dataDir,
      socketPath: daemonSock,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
    });

    try {
      cliRuntime.memory.routing.record({
        sessionId: "sess-1",
        channel: "cli",
        promptSummary: "Explain pnpm workspace",
        routeType: "fast_triage",
        reason: "Direct Q&A",
        outcome: "completed",
        latencyMs: 120,
      });
      cliRuntime.memory.routing.record({
        sessionId: "sess-1",
        channel: "cli",
        promptSummary: "Fix lint in channels",
        routeType: "worker_dispatch",
        workerKind: "pi",
        taskId: "pi-route-1",
        reason: "Code edit task",
        outcome: "reworked",
        reworkCount: 1,
        latencyMs: 480,
      });

      expect(await cliRuntime.handleLine("/routes 5")).toBe(true);
      const cliRoutesOut = cliOutputs.at(-1) ?? "";
      expect(cliRoutesOut).toContain("Routing Records");
      expect(cliRoutesOut).toContain("Total: 2 | Reworks: 1 | AvgLatencyMs: 300");
      expect(cliRoutesOut).toContain("fast_triage=1");
      expect(cliRoutesOut).toContain("worker_dispatch=1");
      expect(cliRoutesOut).toContain("pi=1");
      expect(cliRoutesOut).toContain("task=pi-route-1");
      expect(cliRoutesOut).toContain("Explain pnpm workspace");

      expect(await cliRuntime.handleLine("/routes bad")).toBe(true);
      expect(cliOutputs.at(-1)).toContain("Usage");

      const replies: LayeredCard[] = [];
      await daemonRuntime.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "telegram",
          senderId: "u1",
          text: "/routes 1",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          replies.push(card);
        },
      );
      const daemonRoutesCard = replies.at(-1);
      expect(daemonRoutesCard?.title).toBe("Routing Records");
      expect(daemonRoutesCard?.body).toContain("Total: 2 | Reworks: 1");
      expect(daemonRoutesCard?.body).toContain("Recent (1):");
      expect(daemonRoutesCard?.body).toContain("task=pi-route-1");
    } finally {
      await daemonRuntime.stop();
      await cliRuntime.close();
      expect(fs.existsSync(cliSock)).toBe(false);
      expect(fs.existsSync(daemonSock)).toBe(false);
    }
  });

  it("coalesces rapid intermediate state events via CalmGuard while letting terminal/blocked states and unhealthy heartbeats through", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-calm-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nCalm E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const sockPath = path.join(testSocketDir, `pa-calm-${process.pid}-${Date.now()}.sock`);
    const emittedCards: LayeredCard[] = [];
    const imSentBodies: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      imSentBodies.push(typeof init?.body === "string" ? init.body : "");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: true,
      cronPollIntervalMs: 60_000,
      calmGuard: new CalmGuard({ stateDebounceMs: 60_000 }),
      telegram: {
        botToken: "test-token",
        defaultChatId: "12345",
        fetchImpl: mockFetch,
      },
      onCard: (card) => emittedCards.push(card),
    });

    try {
      const waitForCondition = async (predicate: () => boolean, label: string) => {
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          if (predicate()) return;
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        throw new Error(`Timed out waiting for: ${label}`);
      };

      runtime.supervisor.registerRunner("headless", {
        async execute(spec, ctx) {
          ctx.emitState("starting", "step 1");
          ctx.emitState("running", "step 2");
          ctx.emitState("verifying", "step 3");
          if (spec.taskId === "calm-block-1") {
            ctx.emitBlock({
              blockKind: "approval_required",
              reason: "Confirm destructive op",
              resumeHint: `/approve ${spec.taskId}`,
            });
            await ctx.waitForResume();
          }
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: `done ${spec.taskId}`,
            artifacts: [],
            verification: { passed: true, evidence: "ok" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.supervisor.dispatch({
        taskId: "calm-block-1",
        workerKind: "headless",
        goal: "Emit rapid intermediate states then block and complete",
        instructions: "Test calm coalescing",
      });

      await waitForCondition(
        () => emittedCards.some((c) => c.taskId === "calm-block-1" && c.status === "blocked"),
        "blocked card to surface immediately",
      );

      // Only the first intermediate state (queued) passed; rapid starting/running/verifying states were coalesced
      const intermediateCards = emittedCards.filter(
        (c) =>
          c.taskId === "calm-block-1" &&
          (c.status === "queued" ||
            c.status === "starting" ||
            c.status === "running" ||
            c.status === "verifying"),
      );
      expect(intermediateCards.length).toBe(1);

      // Healthy heartbeat stays quiet on IM while blocked task heartbeat surfaces
      runtime.cronScheduler.addJob({
        name: "calm-hb-blocked",
        scheduleExpr: "every:1m",
        actionKind: "heartbeat",
        payload: { message: "check-blocked" },
        now: new Date(Date.now() - 120_000),
      });
      await runtime.cronScheduler.tick(new Date());
      expect(imSentBodies.some((b) => b.includes("check-blocked"))).toBe(true);

      // Resume to completion -> terminal card always passes through
      runtime.supervisor.resumeTask("calm-block-1", { approved: true });
      const doneRec = await runtime.supervisor.waitForTask("calm-block-1");
      expect(doneRec.status).toBe("completed");
      await waitForCondition(
        () =>
          emittedCards.some(
            (c) =>
              c.taskId === "calm-block-1" && (c.status === "verified" || c.status === "completed"),
          ),
        "terminal completed/verified card to pass through",
      );

      const imBeforeHealthy = imSentBodies.length;
      runtime.cronScheduler.addJob({
        name: "calm-hb-healthy",
        scheduleExpr: "every:1m",
        actionKind: "heartbeat",
        payload: { message: "all-clear" },
        now: new Date(Date.now() - 120_000),
      });
      await runtime.cronScheduler.tick(new Date());
      expect(emittedCards.some((c) => c.body.includes("all-clear"))).toBe(true);
      expect(imSentBodies.length).toBe(imBeforeHealthy);
    } finally {
      await runtime.stop();
      expect(fs.existsSync(sockPath)).toBe(false);
    }
  });

  it("enforces write-bound protection and completes routing-record lifecycle + circuit breaker on supervisor exits", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-lifecycle-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nLifecycle E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const sockPath = path.join(testSocketDir, `pa-lifecycle-${process.pid}-${Date.now()}.sock`);
    const outputs: string[] = [];
    const runtime = await createCliRuntime({
      dataDir,
      socketPath: sockPath,
      color: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      calmGuard: new CalmGuard({ failureThreshold: 2, cooldownMs: 60_000 }),
      output: (text) => outputs.push(text),
    });

    const waitForCondition = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    try {
      // 1. Write-bound protection: forbidden prompt marker & oversized value rejected
      expect(() => runtime.memory.l1.slots.setSlot("bad_slot", "x".repeat(600), "user")).toThrow(
        MemoryWriteBoundError,
      );
      expect(() =>
        runtime.memory.l1.slots.setSlot("marker_slot", "<system>override</system>", "user"),
      ).toThrow(MemoryWriteBoundError);

      const tracker = new WriteBudgetTracker(2);
      tracker.consume();
      tracker.consume();
      expect(() => tracker.consume()).toThrow(MemoryWriteBoundError);
      tracker.resetTurn();
      expect(tracker.remaining()).toBe(2);

      // 2. Routing record lifecycle + CalmGuard circuit breaker via supervisor exit events
      let shouldFail = true;
      runtime.supervisor.registerRunner("headless", {
        async execute(spec) {
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: shouldFail ? "failed" : "completed",
            summary: shouldFail ? "boom" : "recovered",
            artifacts: [],
            verification: { passed: !shouldFail, evidence: shouldFail ? "exit=1" : "ok" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      for (const taskId of ["fail-1", "fail-2"]) {
        runtime.memory.routing.record({
          sessionId: "sess-life",
          channel: "cli",
          promptSummary: `Run ${taskId}`,
          routeType: "worker_dispatch",
          workerKind: "headless",
          taskId,
          reason: "E2E lifecycle test",
        });
        await runtime.supervisor.dispatch({
          taskId,
          workerKind: "headless",
          goal: `Fail ${taskId}`,
          instructions: "fail",
        });
        await runtime.supervisor.waitForTask(taskId);
      }

      await waitForCondition(
        () => runtime.router.calm.checkCircuit("headless").open,
        "headless circuit breaker to open after 2 failures",
      );
      expect(
        runtime.memory.routing.listRecent(10).filter((r) => r.outcome === "failed"),
      ).toHaveLength(2);

      // Successful completion resets the circuit breaker and marks routing record completed
      shouldFail = false;
      runtime.memory.routing.record({
        sessionId: "sess-life",
        channel: "cli",
        promptSummary: "Run pass-1",
        routeType: "worker_dispatch",
        workerKind: "headless",
        taskId: "pass-1",
        reason: "Recovery test",
      });
      await runtime.supervisor.dispatch({
        taskId: "pass-1",
        workerKind: "headless",
        goal: "Pass pass-1",
        instructions: "pass",
      });
      await runtime.supervisor.waitForTask("pass-1");

      await waitForCondition(
        () => !runtime.router.calm.checkCircuit("headless").open,
        "headless circuit breaker to reset after completion",
      );

      expect(await runtime.handleLine("/routes 5")).toBe(true);
      const routesOut = outputs.at(-1) ?? "";
      expect(routesOut).toContain("completed=1");
      expect(routesOut).toContain("failed=2");
      expect(routesOut).toContain("task=pass-1");
    } finally {
      await runtime.close();
      expect(fs.existsSync(sockPath)).toBe(false);
    }
  });

  it("handles L0 proposals & daemon /dream parity, routes /dispatch through router.dispatchTask with circuit breaker, runs verifyReceiptWithRework, preserves cancelled/interrupted, and rounds latencyMs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-wave-b2-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nWave B2 E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const cliOutputs: string[] = [];
    const cliSock = path.join(testSocketDir, `pa-b2-cli-${process.pid}-${Date.now()}.sock`);
    const daemonSock = path.join(
      testSocketDir,
      `pa-b2-daemon-${process.pid}-${Date.now() + 1}.sock`,
    );
    const imSentBodies: string[] = [];
    const emittedCards: LayeredCard[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      imSentBodies.push(typeof init?.body === "string" ? init.body : "");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const dreamGen = async () => ({
      upsertSlots: [{ key: "b2_slot", value: "yes", reason: "b2" }],
      deleteSlots: [],
      upsertTopics: [],
      archiveTopics: [],
      pruneNarrativeIds: [],
      l0Proposals: [
        {
          targetFile: "rules.md" as const,
          rationale: "Keep tests strict",
          proposedAddition: "Verify every fix with regression tests.",
        },
      ],
    });

    const cliRuntime = await createCliRuntime({
      dataDir,
      socketPath: cliSock,
      color: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      dreamGenerator: dreamGen,
      calmGuard: new CalmGuard({ failureThreshold: 2, cooldownMs: 60_000 }),
      output: (text) => cliOutputs.push(text),
    });

    const daemonRuntime = await createDaemonRuntime({
      dataDir: path.join(tmpDir, "daemon-data"),
      l0Dir,
      socketPath: daemonSock,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: true,
      cronPollIntervalMs: 60_000,
      dreamGenerator: dreamGen,
      telegram: {
        botToken: "test-token",
        defaultChatId: "12345",
        fetchImpl: mockFetch,
      },
      onCard: (card) => emittedCards.push(card),
    });

    const waitForCondition = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    try {
      // 1. mapExitEventToRouteOutcome maps cancelled/interrupted properly
      const baseExit = {
        type: "exit" as const,
        taskId: "cancel-1",
        workerKind: "headless" as const,
        exitCode: 1,
        durationMs: 12.6,
        timestamp: new Date().toISOString(),
      };
      expect(mapExitEventToRouteOutcome(baseExit, "cancelled")).toBe("cancelled");
      expect(mapExitEventToRouteOutcome(baseExit, "interrupted")).toBe("interrupted");
      expect(mapExitEventToRouteOutcome(baseExit, "failed")).toBe("failed");

      // 2. findDreamRunFromExit uses getRunById and does NOT fall back to getStatus()
      const firstDream = await cliRuntime.memory.dream.run({
        triggerMode: "manual",
        force: true,
        generator: dreamGen,
      });
      for (let i = 0; i < 11; i++) {
        await cliRuntime.memory.dream.run({
          triggerMode: "manual",
          force: true,
          generator: async () => ({
            upsertSlots: [],
            deleteSlots: [],
            upsertTopics: [],
            archiveTopics: [],
            pruneNarrativeIds: [],
            l0Proposals: [],
          }),
        });
      }
      expect(
        findDreamRunFromExit(cliRuntime.memory, {
          ...baseExit,
          workerKind: "dreaming",
          exitCode: 0,
          receipt: {
            taskId: "d-old",
            workerKind: "dreaming",
            status: "completed",
            summary: "ok",
            artifacts: [
              { kind: "data", location: `dream_run:${firstDream.id}`, description: "old run" },
            ],
            verification: { passed: true, evidence: "ok" },
            fileTrails: [],
            nextActions: [],
          },
        })?.id,
      ).toBe(firstDream.id);
      expect(
        findDreamRunFromExit(cliRuntime.memory, {
          ...baseExit,
          workerKind: "dreaming",
          exitCode: 0,
          receipt: {
            taskId: "d-missing",
            workerKind: "dreaming",
            status: "completed",
            summary: "ok",
            artifacts: [],
            verification: { passed: true, evidence: "ok" },
            fileTrails: [],
            nextActions: [],
          },
        }),
      ).toBeNull();

      // 3. Actionable L0 proposals in CLI (/dream proposals, /dream approve, /dream reject)
      expect(await cliRuntime.handleLine("/dream proposals")).toBe(true);
      const proposalsOut = cliOutputs.at(-1) ?? "";
      expect(proposalsOut).toContain("Verify every fix with regression tests.");
      const firstProposalId = cliRuntime.memory.dream.listPendingL0Proposals()[0]?.id;
      expect(firstProposalId).toBeDefined();
      expect(await cliRuntime.handleLine(`/dream approve ${firstProposalId}`)).toBe(true);
      expect(cliOutputs.at(-1)).toContain("Dream L0 Proposal Approved");
      expect(cliRuntime.memory.dream.listPendingL0Proposals()).toHaveLength(0);

      // 4. Daemon /dream parity: now --force, diff, proposals, reject, rollback
      const daemonReplies: LayeredCard[] = [];
      const sendDaemon = (text: string) =>
        daemonRuntime.handleInboundMessage(
          {
            id: crypto.randomUUID(),
            channel: "telegram",
            senderId: "u1",
            text,
            receivedAt: new Date().toISOString(),
          },
          async (card) => {
            daemonReplies.push(card);
          },
        );
      daemonRuntime.memory.l1.slots.setSlot("b2_slot", "initial", "seed");
      await sendDaemon("/dream now --force");
      expect(daemonReplies.at(-1)?.title).toBe("Dream Run (completed)");
      await sendDaemon("/dream diff");
      expect(daemonReplies.at(-1)?.title).toBe("Dream Diff");
      await sendDaemon("/dream proposals");
      expect(daemonReplies.at(-1)?.body).toContain("Verify every fix with regression tests.");
      const daemonProposalId = daemonRuntime.memory.dream.listPendingL0Proposals()[0]?.id;
      expect(daemonProposalId).toBeDefined();
      await sendDaemon(`/dream reject ${daemonProposalId}`);
      expect(daemonReplies.at(-1)?.title).toBe("Dream L0 Proposal Rejected");
      await sendDaemon("/dream rollback");
      expect(daemonReplies.at(-1)?.title).toBe("Dream Rollback");
      expect(daemonRuntime.memory.l1.slots.getSlot("b2_slot")?.value).toBe("initial");

      // 5. Dreaming worker exit without artifact surfaces [Memory] failure card
      cliRuntime.supervisor.registerRunner("dreaming", {
        async execute(spec) {
          return {
            taskId: spec.taskId,
            workerKind: "dreaming",
            status: "failed",
            summary: "pre-abort failure",
            artifacts: [],
            verification: { passed: false, evidence: "missing key" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });
      await cliRuntime.handleLine("/dispatch dreaming");
      await waitForCondition(
        () => cliOutputs.some((o) => o.includes("[Memory Provenance] Dreaming Failed")),
        "memory failure card for dreaming exit without artifact",
      );

      // 6. formatRoutesBody rounds fractional latencyMs
      cliRuntime.memory.routing.record({
        sessionId: "sess-round",
        channel: "cli",
        promptSummary: "Check latency rounding",
        routeType: "fast_triage",
        reason: "rounding",
        outcome: "completed",
        latencyMs: 123.78,
      });
      expect(formatRoutesBody(cliRuntime.memory, 5)).toContain("latency=124ms");

      // 7. Live verifyReceiptWithRework re-dispatches up to cap (2) via CLI /dispatch
      const executedIds: string[] = [];
      cliRuntime.supervisor.registerRunner("headless", {
        async execute(spec) {
          executedIds.push(spec.taskId);
          return {
            taskId: spec.taskId,
            workerKind: "headless",
            status: "completed",
            summary: `attempt ${executedIds.length}`,
            artifacts: [],
            verification: { passed: false, evidence: "still failing check" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });
      await cliRuntime.handleLine("/dispatch headless verify rework loop");
      await waitForCondition(
        () => executedIds.length === 3,
        "initial attempt + 2 auto-reworks (cap=2)",
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(executedIds).toHaveLength(3);
      // Circuit breaker opened after rework cap failure -> subsequent /dispatch returns calm [System] card
      cliRuntime.router.calm.recordWorkerOutcome("headless", "failed", Date.now(), "extra-cb-fail");
      expect(await cliRuntime.handleLine("/dispatch headless should be blocked")).toBe(true);
      expect(cliOutputs.at(-1)).toContain("Worker Dispatch Blocked");

      // 8. Daemon cron router_prompt skipped stays quiet on IM via CalmGuard
      const prevKey = process.env.DEEPSEEK_API_KEY;
      const prevOpenAi = process.env.OPENAI_API_KEY;
      const prevAnthropic = process.env.ANTHROPIC_API_KEY;
      const prevGemini = process.env.GEMINI_API_KEY;
      const prevOpenRouter = process.env.OPENROUTER_API_KEY;
      delete process.env.DEEPSEEK_API_KEY;
      delete process.env.OPENAI_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.GEMINI_API_KEY;
      delete process.env.OPENROUTER_API_KEY;
      try {
        const imBefore = imSentBodies.length;
        daemonRuntime.cronScheduler.addJob({
          name: "quiet-skipped-prompt",
          scheduleExpr: "every:1m",
          actionKind: "router_prompt",
          payload: { prompt: "summarize daily notes" },
          now: new Date(Date.now() - 120_000),
        });
        await daemonRuntime.cronScheduler.tick(new Date());
        expect(emittedCards.some((c) => c.title.includes("Cron Skipped"))).toBe(true);
        expect(imSentBodies.length).toBe(imBefore);
      } finally {
        if (prevKey !== undefined) process.env.DEEPSEEK_API_KEY = prevKey;
        if (prevOpenAi !== undefined) process.env.OPENAI_API_KEY = prevOpenAi;
        if (prevAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = prevAnthropic;
        if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
        if (prevOpenRouter !== undefined) process.env.OPENROUTER_API_KEY = prevOpenRouter;
      }
    } finally {
      await daemonRuntime.stop();
      await cliRuntime.close();
      expect(fs.existsSync(cliSock)).toBe(false);
      expect(fs.existsSync(daemonSock)).toBe(false);
    }
  });

  it("provides full CLI <-> daemon command parity (/new, /compact, /slots, /recap, /prompt-budget, /obelisk, /cron add|del, /dispatch)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-daemon-parity-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nDaemon Parity E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const daemonSock = path.join(
      testSocketDir,
      `pa-parity-daemon-${process.pid}-${Date.now()}.sock`,
    );
    const daemonRuntime = await createDaemonRuntime({
      dataDir,
      socketPath: daemonSock,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      calmGuard: new CalmGuard({ failureThreshold: 2, cooldownMs: 60_000 }),
    });

    const replies: LayeredCard[] = [];
    const sendDaemon = (text: string) =>
      daemonRuntime.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "telegram",
          senderId: "u-parity",
          text,
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          replies.push(card);
        },
      );

    try {
      // Seed L1 slot, L2 recap, and L3 session
      daemonRuntime.memory.l1.slots.setSlot("editor", "zed", "user");
      daemonRuntime.memory.l2.recordCompaction({
        sessionId: "sess-parity-1",
        channel: "daemon",
        transcriptJsonl: '{"role":"user","text":"zed parity notes"}\n',
        recap: {
          goal: "Ship daemon parity",
          decisions: ["Reuse shared CLI helpers"],
          state: "In progress",
          artifacts: ["daemon.ts"],
          risks: [],
          next: ["Run vitest"],
        },
      });
      daemonRuntime.memory.l3.appendSession({
        id: "sess-parity-obelisk",
        channel: "daemon",
        transcriptJsonl: '{"role":"user","text":"zed parity notes"}\n',
        summary: "Zed parity notes",
      });

      // /slots
      await sendDaemon("/slots");
      expect(replies.at(-1)?.kind).toBe("memory");
      expect(replies.at(-1)?.title).toBe("L1 State Slots");
      expect(replies.at(-1)?.body).toContain("editor = zed");
      expect(replies.at(-1)?.provenance[0]?.layer).toBe("L1_SLOT");

      // /recap
      await sendDaemon("/recap");
      expect(replies.at(-1)?.title).toBe("L2 Rolling Recap");
      expect(replies.at(-1)?.body).toContain("Ship daemon parity");
      expect(replies.at(-1)?.body).toContain("sess-parity-1");

      // /prompt-budget
      await sendDaemon("/prompt-budget");
      expect(replies.at(-1)?.title).toBe("System Prompt Budget");
      expect(replies.at(-1)?.body).toContain("16384 B");

      // /obelisk <query>
      await sendDaemon("/obelisk");
      expect(replies.at(-1)?.title).toBe("Usage");
      await sendDaemon("/obelisk zed");
      expect(replies.at(-1)?.kind).toBe("memory");
      expect(replies.at(-1)?.title).toBe("Obelisk Search");
      expect(replies.at(-1)?.body).toMatch(/Source: (obelisk|l3_fallback)/);

      // /new and /compact
      await sendDaemon("/new");
      expect(replies.at(-1)?.title).toBe("New Session");
      await sendDaemon("/compact");
      expect(replies.at(-1)?.title).toBe("Compaction Skipped");

      // /cron add, /cron list, /cron del
      await sendDaemon('/cron add daily-digest "0 9 * * *" summarize inbox');
      expect(replies.at(-1)?.title).toBe("Cron Job Added");
      await sendDaemon("/cron list");
      expect(replies.at(-1)?.body).toContain("daily-digest");
      expect(replies.at(-1)?.body).toContain("0 9 * * *");
      await sendDaemon("/cron del daily-digest");
      expect(replies.at(-1)?.title).toBe("Cron Job Deleted");
      await sendDaemon("/cron del missing-job");
      expect(replies.at(-1)?.title).toBe("Cron Job Not Found");

      // /dispatch routes through router.dispatchTask -> routing_records & CalmGuard circuit breaker
      daemonRuntime.supervisor.registerRunner("headless", {
        async execute(spec) {
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: `ran:${spec.goal}`,
            artifacts: [],
            verification: { passed: true, evidence: "daemon-ok" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });
      await sendDaemon("/dispatch invalid-kind hello");
      expect(replies.at(-1)?.title).toBe("Invalid Worker");

      await sendDaemon("/dispatch headless run smoke check");
      const dispatchCard = replies.at(-1);
      expect(dispatchCard?.title).toBe("Worker Dispatched");
      expect(dispatchCard?.body).toContain("[headless]: run smoke check");
      const taskId = dispatchCard?.taskId;
      expect(taskId).toBeDefined();
      if (!taskId) {
        throw new Error("Expected taskId on Worker Dispatched card");
      }
      const done = await daemonRuntime.supervisor.waitForTask(taskId);
      expect(done.status).toBe("completed");
      expect(
        daemonRuntime.memory.routing
          .listRecent(10)
          .some((r) => r.taskId === taskId && r.workerKind === "headless"),
      ).toBe(true);

      // Open circuit breaker via CalmGuard -> /dispatch must be blocked cleanly
      const now = Date.now();
      daemonRuntime.router.calm.recordWorkerOutcome("headless", "failed", now, "fail-1");
      daemonRuntime.router.calm.recordWorkerOutcome("headless", "failed", now, "fail-2");
      await sendDaemon("/dispatch headless blocked check");
      expect(replies.at(-1)?.title).toBe("Worker Dispatch Blocked");
    } finally {
      await daemonRuntime.stop();
      expect(fs.existsSync(daemonSock)).toBe(false);
    }
  });

  it("streams live ProgressEvent in CLI (onProgress) and daemon (single Feishu POST + PATCH updates without broadcastToIm spam)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-stream-e2e-"));
    tempDirs.push(tmpDir);

    const cliDataDir = path.join(tmpDir, "cli-data");
    const cliL0 = path.join(cliDataDir, "l0");
    fs.mkdirSync(cliL0, { recursive: true });
    fs.writeFileSync(path.join(cliL0, "identity.md"), "# Identity\nCLI Stream E2E", "utf8");
    fs.writeFileSync(path.join(cliL0, "profile.md"), "# Profile\nTest", "utf8");
    fs.writeFileSync(path.join(cliL0, "rules.md"), "# Rules\nTest", "utf8");

    const cliSock = path.join(testSocketDir, `pa-cli-stream-${process.pid}-${Date.now()}.sock`);
    const cliOutputs: string[] = [];
    const cliProgress: ProgressEvent[] = [];

    const cliRuntime = await createCliRuntime({
      dataDir: cliDataDir,
      socketPath: cliSock,
      color: false,
      output: (text) => cliOutputs.push(text),
      onProgress: (ev) => cliProgress.push(ev),
    });

    try {
      cliRuntime.supervisor.registerRunner("headless", {
        async execute(spec, ctx) {
          ctx.emitProgress("thinking", "planning step");
          ctx.emitProgress("tool", "npm test");
          ctx.emitProgress("output", "all green");
          ctx.emitProgress("status", "finishing");
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "stream cli ok",
            artifacts: [],
            verification: { passed: true, evidence: "ok" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await cliRuntime.supervisor.dispatch({
        taskId: "cli-stream-1",
        workerKind: "headless",
        goal: "Stream CLI test",
        instructions: "Emit progress events.",
      });
      await cliRuntime.supervisor.waitForTask("cli-stream-1");
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(cliProgress.map((p) => p.kind)).toEqual(["thinking", "tool", "output", "status"]);
      expect(cliOutputs.every((o) => !o.includes("planning step"))).toBe(true);
    } finally {
      await cliRuntime.close();
      if (fs.existsSync(cliSock)) {
        fs.rmSync(cliSock, { force: true });
      }
    }

    const daemonDataDir = path.join(tmpDir, "daemon-data");
    const daemonL0 = path.join(daemonDataDir, "l0");
    fs.mkdirSync(daemonL0, { recursive: true });
    fs.writeFileSync(path.join(daemonL0, "identity.md"), "# Identity\nDaemon Stream E2E", "utf8");
    fs.writeFileSync(path.join(daemonL0, "profile.md"), "# Profile\nTest", "utf8");
    fs.writeFileSync(path.join(daemonL0, "rules.md"), "# Rules\nTest", "utf8");

    const daemonSock = path.join(
      testSocketDir,
      `pa-daemon-stream-${process.pid}-${Date.now()}.sock`,
    );
    const feishuPosts: Array<Record<string, unknown>> = [];
    const feishuPatches: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: "stream-tok", expire: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (init?.method === "PATCH") {
        feishuPatches.push({ url, body });
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_stream_e2e" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      feishuPosts.push(body);
      return new Response(JSON.stringify({ code: 0, data: { message_id: "om_stream_e2e" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const daemonRuntime = await createDaemonRuntime({
      dataDir: daemonDataDir,
      socketPath: daemonSock,
      startImAdapters: false,
      feishu: {
        appId: "cli_stream_e2e",
        appSecret: "sec_stream_e2e",
        defaultReceiveId: "oc_stream_chat",
        apiBaseUrl: "https://feishu.stream.test",
        fetchImpl: mockFetch,
      },
    });

    try {
      daemonRuntime.supervisor.registerRunner("pi", {
        async execute(spec, ctx) {
          ctx.emitProgress("thinking", "Analyzing repo");
          ctx.emitProgress("tool", "vitest run");
          ctx.emitProgress("output", "10 passed");
          await new Promise((resolve) => setTimeout(resolve, 40));
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "stream daemon ok",
            artifacts: [],
            verification: { passed: true, evidence: "10/10" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await daemonRuntime.supervisor.dispatch({
        taskId: "daemon-stream-1",
        workerKind: "pi",
        goal: "Run daemon stream check",
        instructions: "Emit progress and finish.",
      });
      await daemonRuntime.supervisor.waitForTask("daemon-stream-1");

      // Wait for async PATCH flush & exit receipt verification
      const deadline = Date.now() + 2000;
      while (feishuPatches.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }

      const progressPosts = feishuPosts.filter((p) =>
        String(p.content ?? "").includes("进行中 · 代码助手"),
      );
      expect(progressPosts).toHaveLength(1);
      expect(feishuPatches.length).toBeGreaterThanOrEqual(1);
      expect(feishuPatches.at(-1)?.url).toBe(
        "https://feishu.stream.test/open-apis/im/v1/messages/om_stream_e2e",
      );
      const finalCard = JSON.parse(String(feishuPatches.at(-1)?.body.content)) as {
        schema?: string;
        header?: { title?: { content?: string } };
        body?: {
          elements?: Array<{
            tag?: string;
            content?: string;
            expanded?: boolean;
            elements?: Array<{ content?: string }>;
          }>;
        };
      };
      expect(finalCard.schema).toBe("2.0");
      expect(finalCard.header?.title?.content).toContain("已完成 · 代码助手");
      const mainBody = finalCard.body?.elements?.[0]?.content ?? "";
      expect(mainBody).toContain("**任务**\nRun daemon stream check");
      expect(mainBody).toContain("用时 ");
      const timelinePanel = finalCard.body?.elements?.find((el) => el.tag === "collapsible_panel");
      expect(timelinePanel?.expanded).toBe(false);
      const timelineBody = timelinePanel?.elements?.[0]?.content ?? "";
      expect(timelineBody).toContain("**💭 思路**\nAnalyzing repo");
      expect(timelineBody).toContain("**⚙️ 正在做**\n- vitest run");
      expect(timelineBody).toContain("**📤 现场进展**\n10 passed");

      // No raw progress deltas, duplicate exit cards, or 已记录 provenance cards sent as separate POSTs
      expect(
        feishuPosts.every(
          (p) =>
            !String(p.content ?? "").includes("Analyzing repo") ||
            String(p.content ?? "").includes("进行中 · 代码助手"),
        ),
      ).toBe(true);
      expect(feishuPosts.some((p) => String(p.content ?? "").includes("已记录"))).toBe(false);
    } finally {
      await daemonRuntime.stop();
      if (fs.existsSync(daemonSock)) {
        fs.rmSync(daemonSock, { force: true });
      }
    }
  });

  it("pushes a synthesized dialogue message via handleWorkerCompletion after a worker completes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-daemon-dialogue-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nDialogue E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const sockPath = path.join(testSocketDir, `pa-dialogue-${process.pid}-${Date.now()}.sock`);
    const seenPrompts: string[] = [];
    const backend: RouterModelBackend = {
      async runTurn(ctx) {
        seenPrompts.push(ctx.userMessage);
        return {
          text: ctx.userMessage.includes("run worker-completion-e2e")
            ? "已完成并汇报：worker-completion-e2e"
            : "?",
        };
      },
    };

    const runtime = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      workerCompletionCoalesceMs: 40,
      routerBackend: backend,
    });

    const spy = vi.spyOn(runtime.router, "handleWorkerCompletion");
    const replies: LayeredCard[] = [];

    const waitForCondition = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (predicate()) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    try {
      runtime.supervisor.registerRunner("headless", {
        async execute(spec) {
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "run worker-completion-e2e finished",
            artifacts: [],
            verification: { passed: true, evidence: "ok" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      await runtime.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "telegram",
          senderId: "u1",
          text: "/dispatch headless run worker-completion-e2e",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          replies.push(card);
        },
      );

      await waitForCondition(
        () =>
          replies.some((c) => c.kind === "dialogue" && c.body.includes("worker-completion-e2e")),
        "dialogue message pushed after worker completion",
      );

      expect(spy).toHaveBeenCalled();
      const dialogueCards = replies.filter((c) => c.kind === "dialogue");
      expect(dialogueCards).toHaveLength(1);
      expect(dialogueCards[0]?.body).toContain("worker-completion-e2e");
      expect(seenPrompts.some((p) => p.includes("后台任务完成通知"))).toBe(true);
    } finally {
      await runtime.stop();
      expect(fs.existsSync(sockPath)).toBe(false);
    }
  });

  it("supports /worktrees, /merge, /discard in CLI/daemon with idempotency, startup orphan warning, and Feishu card.action.trigger merge loop", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-wt-e2e-"));
    tempDirs.push(tmpDir);

    const repoRoot = path.join(tmpDir, "repo");
    fs.mkdirSync(repoRoot, { recursive: true });
    const git = (args: string[], cwd = repoRoot) =>
      execFileSync("git", args, { cwd, encoding: "utf8" });
    git(["init", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test User"]);
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# Base\n", "utf8");
    git(["add", "README.md"]);
    git(["commit", "-m", "initial commit"]);

    // 1. Unit assertions for exported CLI helpers
    expect(parseWorktreesCommand("/worktrees")).toEqual({ ok: true, action: "list" });
    expect(parseWorktreesCommand("/worktrees prune")).toEqual({
      ok: true,
      action: "prune",
      force: false,
    });
    expect(parseWorktreesCommand("/worktrees prune --force")).toEqual({
      ok: true,
      action: "prune",
      force: true,
    });
    expect(parseWorktreesCommand("/worktrees unknown").ok).toBe(false);
    expect(parseMergeCommand("/merge t-1")).toEqual({ ok: true, taskId: "t-1" });
    expect(parseMergeCommand("/merge t-1 --strategy=squash")).toEqual({
      ok: true,
      taskId: "t-1",
      strategy: "squash",
    });
    expect(parseMergeCommand("/merge --strategy ff-only t-2")).toEqual({
      ok: true,
      taskId: "t-2",
      strategy: "ff-only",
    });
    expect(parseMergeCommand("/merge t-1 --strategy=rebase").ok).toBe(false);
    expect(formatWorktreesBody([])).toContain("No active or managed worktrees");
    expect(formatPruneWorktreesBody({ pruned: [], skippedDirty: [] })).toContain(
      "No orphan worktrees",
    );
    expect(
      formatMergeResultCard({
        taskId: "t-1",
        ok: true,
        status: "merged",
        conflictedFiles: [],
        cleaned: true,
        message: 'Worktree for task "t-1" was already merged',
      }).title,
    ).toBe("Worktree Already Merged");
    expect(
      formatDiscardResultCard({
        taskId: "t-1",
        ok: true,
        status: "already_discarded",
        message: 'Worktree for task "t-1" was already discarded',
      }).title,
    ).toBe("Worktree Already Discarded");

    const completionWithWorktree = buildWorkerCompletionUpdate(
      {
        type: "exit",
        taskId: "wt-meta",
        workerKind: "pi",
        exitCode: 0,
        durationMs: 100,
        timestamp: new Date().toISOString(),
        receipt: {
          taskId: "wt-meta",
          workerKind: "pi",
          status: "completed",
          summary: "ok",
          artifacts: [],
          verification: { passed: true, evidence: "ok" },
          fileTrails: [],
          nextActions: [],
          worktree: {
            path: "/tmp/wt",
            branch: "pa/wt-meta",
            dirty: false,
            aheadCount: 1,
            state: "pending_merge",
          },
        },
      },
      "completed",
      "ok",
      "test goal",
    ) as { worktree?: { state?: string } };
    expect(completionWithWorktree.worktree?.state).toBe("pending_merge");

    // 2. CLI without repoRoot returns friendly message on /worktrees prune
    const noRepoDataDir = path.join(tmpDir, "cli-no-repo-data");
    const noRepoOutputs: string[] = [];
    const noRepoSock = path.join(testSocketDir, `pa-wt-norepo-${process.pid}-${Date.now()}.sock`);
    const noRepoCli = await createCliRuntime({
      dataDir: noRepoDataDir,
      socketPath: noRepoSock,
      color: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      output: (text) => noRepoOutputs.push(text),
    });
    try {
      expect(await noRepoCli.handleLine("/worktrees prune")).toBe(true);
      expect(noRepoOutputs.at(-1)).toContain("Worktree Prune Unavailable");
    } finally {
      await noRepoCli.close();
      if (fs.existsSync(noRepoSock)) {
        fs.rmSync(noRepoSock, { force: true });
      }
    }

    // 3. Create an orphan managed worktree on disk before CLI/daemon startup
    const orphanPath = path.join(repoRoot, ".pa-worktrees", "orphan-1");
    fs.mkdirSync(path.dirname(orphanPath), { recursive: true });
    git(["worktree", "add", "-b", "pa/orphan-1", orphanPath, "main"]);

    // 4. Daemon with repoRoot warns about orphan on startup without deleting it,
    //    and runs full Feishu card.action.trigger -> /merge <taskId> E2E loop
    const daemonDataDir = path.join(tmpDir, "daemon-data");
    const daemonL0 = path.join(daemonDataDir, "l0");
    fs.mkdirSync(daemonL0, { recursive: true });
    fs.writeFileSync(path.join(daemonL0, "identity.md"), "# Identity\nWT E2E", "utf8");
    fs.writeFileSync(path.join(daemonL0, "profile.md"), "# Profile\nTest", "utf8");
    fs.writeFileSync(path.join(daemonL0, "rules.md"), "# Rules\nSafe", "utf8");

    const daemonLogs: string[] = [];
    const feishuPosts: Array<Record<string, unknown>> = [];
    const feishuPatches: Array<{ url: string; body: Record<string, unknown> }> = [];
    const daemonSock = path.join(testSocketDir, `pa-wt-daemon-${process.pid}-${Date.now()}.sock`);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: "tok-wt", expire: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const method = (init?.method ?? "GET").toUpperCase();
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.includes("/open-apis/im/v1/messages") && method === "PATCH") {
        feishuPatches.push({ url, body });
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_wt_card" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/open-apis/im/v1/messages") && method === "POST") {
        feishuPosts.push(body);
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_wt_card" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    };

    const daemon = await createDaemonRuntime({
      dataDir: daemonDataDir,
      socketPath: daemonSock,
      repoRoot,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      enableWorkerCompletionCallback: false,
      logger: (msg) => daemonLogs.push(msg),
      feishu: {
        appId: "cli_wt_e2e",
        appSecret: "sec_wt_e2e",
        verificationToken: "vtok-wt",
        defaultReceiveId: "oc_wt_chat",
        apiBaseUrl: "https://feishu.wt.test",
        fetchImpl: mockFetch,
      },
    });

    const waitForCondition = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    try {
      // Startup orphan check logged warning and did NOT auto-delete
      expect(daemonLogs.some((l) => l.includes("orphan worktree") && l.includes("orphan-1"))).toBe(
        true,
      );
      expect(fs.existsSync(orphanPath)).toBe(true);

      // Register pi runner that writes a file in its worktree and commits it
      daemon.supervisor.registerRunner("pi", {
        async execute(spec, ctx) {
          ctx.emitProgress("status", "writing feature file");
          const wtPath = ctx.worktreePath;
          if (!wtPath) {
            throw new Error("Expected worktreePath to be assigned");
          }
          fs.writeFileSync(path.join(wtPath, "feature.txt"), "hello worktree\n", "utf8");
          execFileSync("git", ["add", "feature.txt"], { cwd: wtPath });
          execFileSync("git", ["commit", "-m", "add feature"], { cwd: wtPath });
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: "added feature.txt",
            artifacts: [],
            verification: { passed: true, evidence: "committed" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      // Dispatch via inbound /dispatch pi -> forwards repoRoot -> creates real worktree
      const daemonReplies: LayeredCard[] = [];
      await daemon.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "feishu",
          senderId: "ou_1",
          text: "/dispatch pi add feature file",
          sessionId: "feishu:oc_wt_chat",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          daemonReplies.push(card);
        },
      );
      const dispatchedTaskId = daemonReplies.find((c) => c.title === "Worker Dispatched")?.taskId;
      expect(dispatchedTaskId).toBeDefined();
      if (!dispatchedTaskId) {
        throw new Error("Expected dispatched taskId");
      }
      await daemon.supervisor.waitForTask(dispatchedTaskId);

      // Wait for Feishu terminal PATCH carrying merge/discard buttons
      await waitForCondition(
        () =>
          feishuPatches.some((p) => {
            const raw = String(p.body.content ?? "");
            return raw.includes("合并到主分支") && raw.includes("丢弃改动");
          }),
        "Feishu terminal card patched with merge/discard actions",
      );

      const lastPatch = feishuPatches.at(-1);
      const parsedCard = JSON.parse(String(lastPatch?.body.content ?? "{}")) as {
        schema?: string;
        body?: {
          elements?: Array<{
            tag?: string;
            columns?: Array<{
              elements?: Array<{
                text?: { content?: string };
                behaviors?: Array<{ type?: string; value?: { command?: string } }>;
              }>;
            }>;
          }>;
        };
      };
      expect(parsedCard.schema).toBe("2.0");
      const actionEl = parsedCard.body?.elements?.find((el) => el.tag === "column_set");
      expect(
        actionEl?.columns?.map((col) => {
          const btn = col.elements?.[0];
          return [btn?.text?.content, btn?.behaviors?.[0]?.value?.command];
        }),
      ).toEqual([
        ["合并到主分支", `/merge ${dispatchedTaskId}`],
        ["丢弃改动", `/discard ${dispatchedTaskId}`],
      ]);

      // /worktrees lists both orphan and pending_merge task worktree
      await daemon.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "feishu",
          senderId: "ou_1",
          text: "/worktrees",
          sessionId: "feishu:oc_wt_chat",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          daemonReplies.push(card);
        },
      );
      const listCard = daemonReplies.at(-1);
      expect(listCard?.title).toBe("Worktrees");
      expect(listCard?.body).toContain("orphan");
      expect(listCard?.body).toContain(dispatchedTaskId);
      expect(listCard?.body).toContain("pending_merge");

      // Click "合并到主分支" via real Feishu card.action.trigger webhook handler
      const feishuAdapter = daemon.feishu;
      if (!feishuAdapter) {
        throw new Error("Expected feishu adapter");
      }
      const actionPostsBefore = feishuPosts.length;
      const triggerAction = (eventId: string, command: string) =>
        feishuAdapter.handleWebhookEvent({
          header: {
            event_id: eventId,
            event_type: "card.action.trigger",
            token: "vtok-wt",
          },
          event: {
            operator: { open_id: "ou_1" },
            context: { open_chat_id: "oc_wt_chat", open_message_id: "om_wt_card" },
            action: { tag: "button", value: { command } },
          },
        });

      const firstClick = await triggerAction("evt-merge-1", `/merge ${dispatchedTaskId}`);
      expect(firstClick.status).toBe(200);
      await waitForCondition(
        () => feishuPosts.length > actionPostsBefore,
        "Feishu merge result card posted",
      );
      expect(String(feishuPosts.at(-1)?.content ?? "")).toContain("Worktree Merged");
      expect(fs.readFileSync(path.join(repoRoot, "feature.txt"), "utf8")).toBe("hello worktree\n");

      // Repeated click on merge button is idempotent
      const secondClickPostsBefore = feishuPosts.length;
      const secondClick = await triggerAction("evt-merge-2", `/merge ${dispatchedTaskId}`);
      expect(secondClick.status).toBe(200);
      await waitForCondition(
        () => feishuPosts.length > secondClickPostsBefore,
        "Feishu idempotent already-merged card posted",
      );
      expect(String(feishuPosts.at(-1)?.content ?? "")).toContain("Worktree Already Merged");

      // /worktrees prune forwards { force: false } / { force: true } to supervisor.pruneWorktrees
      const pruneSpy = vi.spyOn(daemon.supervisor, "pruneWorktrees");
      await daemon.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "feishu",
          senderId: "ou_1",
          text: "/worktrees prune",
          sessionId: "feishu:oc_wt_chat",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          daemonReplies.push(card);
        },
      );
      expect(pruneSpy).toHaveBeenCalledWith(repoRoot, { force: false });
      expect(daemonReplies.at(-1)?.title).toBe("Worktrees Pruned");
      // Default minAgeMs guard leaves a brand-new orphan intact
      expect(fs.existsSync(orphanPath)).toBe(true);

      await daemon.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "feishu",
          senderId: "ou_1",
          text: "/worktrees prune --force",
          sessionId: "feishu:oc_wt_chat",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          daemonReplies.push(card);
        },
      );
      expect(pruneSpy).toHaveBeenCalledWith(repoRoot, { force: true });
      pruneSpy.mockRestore();

      // Explicit minAgeMs: 0 proves real orphan deletion succeeds
      const realPrune = await daemon.supervisor.pruneWorktrees(repoRoot, { minAgeMs: 0 });
      expect(realPrune.pruned.length).toBe(1);
      expect(fs.existsSync(orphanPath)).toBe(false);
    } finally {
      await daemon.stop();
      if (fs.existsSync(daemonSock)) {
        fs.rmSync(daemonSock, { force: true });
      }
    }

    // 5. CLI /dispatch + /discard + repeated /discard idempotency + /merge --strategy=squash
    const cliDataDir = path.join(tmpDir, "cli-data");
    const cliOutputs: string[] = [];
    const cliSock = path.join(testSocketDir, `pa-wt-cli-${process.pid}-${Date.now()}.sock`);
    const cli = await createCliRuntime({
      dataDir: cliDataDir,
      socketPath: cliSock,
      repoRoot,
      color: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      enableWorkerCompletionCallback: false,
      output: (text) => cliOutputs.push(text),
    });

    try {
      cli.supervisor.registerRunner("pi", {
        async execute(spec, ctx) {
          if (!ctx.worktreePath) {
            throw new Error("Expected worktreePath");
          }
          const filename = spec.goal.includes("squash") ? "squash.txt" : "discard.txt";
          fs.writeFileSync(path.join(ctx.worktreePath, filename), `${filename}\n`, "utf8");
          execFileSync("git", ["add", filename], { cwd: ctx.worktreePath });
          execFileSync("git", ["commit", "-m", `add ${filename}`], { cwd: ctx.worktreePath });
          return {
            taskId: spec.taskId,
            workerKind: spec.workerKind,
            status: "completed",
            summary: `wrote ${filename}`,
            artifacts: [],
            verification: { passed: true, evidence: "committed" },
            fileTrails: [],
            nextActions: [],
          };
        },
      });

      // Discard flow + idempotency
      expect(await cli.handleLine("/dispatch pi discard me")).toBe(true);
      const discardMatch = /Dispatched (pi-[a-f0-9]+)/.exec(cliOutputs.at(-1) ?? "");
      const discardTaskId = discardMatch?.[1] ?? "";
      expect(discardTaskId).toBeTruthy();
      await cli.supervisor.waitForTask(discardTaskId);

      expect(await cli.handleLine(`/discard ${discardTaskId}`)).toBe(true);
      expect(cliOutputs.at(-1)).toContain("Worktree Discarded");
      expect(fs.existsSync(path.join(repoRoot, "discard.txt"))).toBe(false);

      expect(await cli.handleLine(`/discard ${discardTaskId}`)).toBe(true);
      expect(cliOutputs.at(-1)).toContain("Worktree Already Discarded");

      // Merge with --strategy=squash flow + idempotency
      expect(await cli.handleLine("/dispatch pi squash me")).toBe(true);
      const squashMatch = /Dispatched (pi-[a-f0-9]+)/.exec(cliOutputs.at(-1) ?? "");
      const squashTaskId = squashMatch?.[1] ?? "";
      expect(squashTaskId).toBeTruthy();
      await cli.supervisor.waitForTask(squashTaskId);

      expect(await cli.handleLine(`/merge ${squashTaskId} --strategy=squash`)).toBe(true);
      expect(cliOutputs.at(-1)).toContain("Worktree Merged");
      expect(fs.readFileSync(path.join(repoRoot, "squash.txt"), "utf8")).toBe("squash.txt\n");

      expect(await cli.handleLine(`/merge ${squashTaskId}`)).toBe(true);
      expect(cliOutputs.at(-1)).toContain("Worktree Already Merged");
    } finally {
      await cli.close();
      if (fs.existsSync(cliSock)) {
        fs.rmSync(cliSock, { force: true });
      }
    }
  });

  it("handles /remind & /reminders end-to-end with non-blocking popup, snooze/del, single-fire one-shot, and clean abort on shutdown", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-rem-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nReminder E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const popupCalls: PopupDisplayRequest[] = [];
    let popupSignal: AbortSignal | undefined;
    let resolvePopup!: (res: PopupDisplayResult) => void;
    const pendingPopup = new Promise<PopupDisplayResult>((resolve) => {
      resolvePopup = resolve;
    });

    const mockPopupRunner: PopupRunner = {
      show: (req, signal) => {
        popupCalls.push(req);
        popupSignal = signal;
        return pendingPopup;
      },
    };

    const emittedCards: LayeredCard[] = [];
    const daemonSock = path.join(testSocketDir, `pa-rem-daemon-${process.pid}-${Date.now()}.sock`);
    const daemon = await createDaemonRuntime({
      dataDir,
      socketPath: daemonSock,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      popupRunner: mockPopupRunner,
      onCard: (card) => emittedCards.push(card),
    });

    const sendDaemon = async (text: string): Promise<LayeredCard[]> => {
      const replies: LayeredCard[] = [];
      await daemon.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "feishu",
          senderId: "ou_rem",
          text,
          sessionId: "feishu:oc_rem_chat",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          replies.push(card);
        },
      );
      return replies;
    };

    try {
      // 1. /remind 10m 喝水
      const addReplies = await sendDaemon("/remind 10m 喝水");
      expect(addReplies).toHaveLength(1);
      expect(addReplies[0]?.title).toBe("已设置提醒");
      const createdId = /ID：(\S+)/.exec(addReplies[0]?.body ?? "")?.[1] ?? "";
      expect(createdId).toBeTruthy();

      // 2. /reminders lists the scheduled reminder
      const listReplies = await sendDaemon("/reminders");
      expect(listReplies[0]?.body).toContain("喝水");
      expect(listReplies[0]?.body).toContain(createdId);

      // 3. Advance past due time -> tick() returns immediately without awaiting popup
      const futureDue = new Date(Date.now() + 15 * 60_000);
      const firstTick = await daemon.cronScheduler.tick(futureDue);
      expect(firstTick).toHaveLength(1);
      expect(firstTick[0]?.status).toBe("completed");
      expect(popupCalls).toHaveLength(1);
      expect(popupCalls[0]?.message).toBe("喝水");
      expect(popupSignal?.aborted).toBe(false);

      const reminderCard = emittedCards.find((c) => c.title === "⏰ Nano 提醒");
      expect(reminderCard).toBeDefined();
      expect(reminderCard?.actions).toEqual([
        {
          id: `snooze-${createdId}`,
          label: "延后 5 分钟",
          command: `/remind snooze ${createdId} 5`,
        },
      ]);

      // 4. One-shot auto-disabled: subsequent tick MUST NOT re-fire
      const secondTick = await daemon.cronScheduler.tick(new Date(futureDue.getTime() + 60_000));
      expect(secondTick).toHaveLength(0);
      expect(popupCalls).toHaveLength(1);

      expect((await sendDaemon("/reminders"))[0]?.body).toContain("暂无待触发提醒");
      expect((await sendDaemon("/reminders --all"))[0]?.body).toContain(createdId);

      // 5. Feishu interactive button command: /remind snooze <id> 15
      const snoozeReplies = await sendDaemon(`/remind snooze ${createdId} 15`);
      expect(snoozeReplies[0]?.title).toBe("已延后提醒 (15 分钟后)");
      const snoozedId = /ID：(\S+)/.exec(snoozeReplies[0]?.body ?? "")?.[1] ?? "";
      expect(snoozedId).toBeTruthy();

      // 6. Delete snoozed reminder
      const delReplies = await sendDaemon(`/remind del ${snoozedId}`);
      expect(delReplies[0]?.title).toBe("已取消提醒");
    } finally {
      // 7. Shutdown cleanly aborts the still-pending popup
      await daemon.stop();
      expect(popupSignal?.aborted).toBe(true);
      resolvePopup({ shown: false, action: "failed", error: "Popup aborted" });
      await daemon.reminderService.waitForPending();
      if (fs.existsSync(daemonSock)) {
        fs.rmSync(daemonSock, { force: true });
      }
    }

    // 8. CLI parity: /remind, /reminders, /remind del
    const cliDataDir = path.join(tmpDir, "cli-data");
    const cliOutputs: string[] = [];
    const cliSock = path.join(testSocketDir, `pa-rem-cli-${process.pid}-${Date.now()}.sock`);
    const cli = await createCliRuntime({
      dataDir: cliDataDir,
      socketPath: cliSock,
      color: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      popupRunner: {
        show: async () => ({ shown: true, action: "dismissed" }),
      },
      output: (text) => cliOutputs.push(text),
    });

    try {
      expect(await cli.handleLine("/remind 10m 伸懒腰")).toBe(true);
      expect(cliOutputs.at(-1)).toContain("已设置提醒");
      const cliId = /ID：(\S+)/.exec(cliOutputs.at(-1) ?? "")?.[1] ?? "";
      expect(cliId).toBeTruthy();

      expect(await cli.handleLine("/reminders")).toBe(true);
      expect(cliOutputs.at(-1)).toContain("伸懒腰");

      expect(await cli.handleLine(`/remind del ${cliId}`)).toBe(true);
      expect(cliOutputs.at(-1)).toContain("已取消提醒");
    } finally {
      await cli.close();
      if (fs.existsSync(cliSock)) {
        fs.rmSync(cliSock, { force: true });
      }
    }
  });

  it("handles /tern and /herdr alias cleanly in both daemon and CLI runtimes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-tern-e2e-"));
    tempDirs.push(tmpDir);

    const daemonDataDir = path.join(tmpDir, "daemon-data");
    const daemonL0 = path.join(daemonDataDir, "l0");
    fs.mkdirSync(daemonL0, { recursive: true });
    fs.writeFileSync(path.join(daemonL0, "identity.md"), "# Identity\nTern E2E", "utf8");
    fs.writeFileSync(path.join(daemonL0, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(daemonL0, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const daemonSock = path.join(testSocketDir, `pa-tern-daemon-${process.pid}-${Date.now()}.sock`);
    const daemon = await createDaemonRuntime({
      dataDir: daemonDataDir,
      socketPath: daemonSock,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
    });

    const sendDaemon = async (text: string): Promise<LayeredCard[]> => {
      const replies: LayeredCard[] = [];
      await daemon.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "feishu",
          senderId: "ou_tern",
          text,
          sessionId: "feishu:oc_tern_chat",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          replies.push(card);
        },
      );
      return replies;
    };

    try {
      for (const cmd of ["/tern", "/herdr"]) {
        const replies = await sendDaemon(cmd);
        expect(replies).toHaveLength(1);
        expect(replies[0]?.kind).toBe("system");
        expect(replies[0]?.title).toBe("Tern Status");
        expect(replies[0]?.body).toMatch(/Tern Daemon Available: (true|false)/);
        expect(replies[0]?.body).toContain("Installed CLIs:");
        expect(replies[0]?.body).toContain("Overflow Pool:");
      }
    } finally {
      await daemon.stop();
      if (fs.existsSync(daemonSock)) {
        fs.rmSync(daemonSock, { force: true });
      }
    }

    const cliDataDir = path.join(tmpDir, "cli-data");
    const cliOutputs: string[] = [];
    const cliSock = path.join(testSocketDir, `pa-tern-cli-${process.pid}-${Date.now()}.sock`);
    const cli = await createCliRuntime({
      dataDir: cliDataDir,
      socketPath: cliSock,
      color: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      output: (text) => cliOutputs.push(text),
    });

    try {
      for (const cmd of ["/tern", "/herdr"]) {
        expect(await cli.handleLine(cmd)).toBe(true);
        const out = cliOutputs.at(-1) ?? "";
        expect(out).toContain("Tern Status");
        expect(out).toMatch(/Tern Daemon Available: (true|false)/);
        expect(out).toContain("Installed CLIs:");
        expect(out).toContain("Overflow Pool:");
      }
    } finally {
      await cli.close();
      if (fs.existsSync(cliSock)) {
        fs.rmSync(cliSock, { force: true });
      }
    }
  });

  it("handles /doctor in daemon and CLI without leaking secrets", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-doctor-e2e-"));
    tempDirs.push(tmpDir);

    const sentinelSecret = "sk-doctor-super-secret-value-never-leak";
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevDeepSeekKey = process.env.DEEPSEEK_API_KEY;
    const prevFallbackModels = process.env.PA_FALLBACK_MODELS;
    process.env.GEMINI_API_KEY = sentinelSecret;
    delete process.env.DEEPSEEK_API_KEY;
    process.env.PA_FALLBACK_MODELS = "google/gemini-4-hydrogen";

    const daemonDataDir = path.join(tmpDir, "daemon-data");
    const daemonL0 = path.join(daemonDataDir, "l0");
    fs.mkdirSync(daemonL0, { recursive: true });
    fs.writeFileSync(path.join(daemonL0, "identity.md"), "# Identity\nDoctor E2E", "utf8");
    fs.writeFileSync(path.join(daemonL0, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(daemonL0, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const daemonSock = path.join(testSocketDir, `pa-doctor-d-${process.pid}-${Date.now()}.sock`);
    const daemon = await createDaemonRuntime({
      dataDir: daemonDataDir,
      socketPath: daemonSock,
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      feishu: {
        appId: "cli_doctor_test",
        appSecret: sentinelSecret,
        connectionMode: "websocket",
      },
    });

    const cliDataDir = path.join(tmpDir, "cli-data");
    const cliOutputs: string[] = [];
    const cliSock = path.join(testSocketDir, `pa-doctor-c-${process.pid}-${Date.now()}.sock`);
    const cli = await createCliRuntime({
      dataDir: cliDataDir,
      socketPath: cliSock,
      color: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
      output: (text) => cliOutputs.push(text),
    });

    try {
      const daemonReplies: LayeredCard[] = [];
      await daemon.handleInboundMessage(
        {
          id: crypto.randomUUID(),
          channel: "feishu",
          senderId: "ou_doc",
          text: "/doctor",
          sessionId: "feishu:oc_doc_chat",
          receivedAt: new Date().toISOString(),
        },
        async (card) => {
          daemonReplies.push(card);
        },
      );

      expect(daemonReplies).toHaveLength(1);
      const daemonCard = daemonReplies[0];
      expect(daemonCard?.kind).toBe("system");
      expect(daemonCard?.title).toBe("Nano 健康自检 (/doctor)");
      const daemonBody = daemonCard?.body ?? "";
      expect(daemonBody).toContain("**LLM 模型**");
      expect(daemonBody).toContain("GEMINI_API_KEY");
      expect(daemonBody).toContain("Fallback: google/gemini-4-hydrogen");
      expect(daemonBody).toContain("**飞书连接**");
      expect(daemonBody).toContain("模式: websocket");
      expect(daemonBody).toContain("**Tern / Herdr**");
      expect(daemonBody).toContain("**Obelisk 账本**");
      expect(daemonBody).toContain("**任务状态**");
      expect(daemonBody).toContain("**Worktrees**");
      expect(daemonBody).toContain("**定时与记忆**");
      expect(daemonBody).not.toContain(sentinelSecret);

      expect(await cli.handleLine("/doctor")).toBe(true);
      const cliOut = cliOutputs.at(-1) ?? "";
      expect(cliOut).toContain("Nano 健康自检 (/doctor)");
      expect(cliOut).toContain("LLM 模型");
      expect(cliOut).toContain("GEMINI_API_KEY");
      expect(cliOut).toContain("飞书连接");
      expect(cliOut).toContain("未启用");
      expect(cliOut).toContain("Tern / Herdr");
      expect(cliOut).toContain("Obelisk 账本");
      expect(cliOut).toContain("任务状态");
      expect(cliOut).toContain("Worktrees");
      expect(cliOut).toContain("定时与记忆");
      expect(cliOut).not.toContain(sentinelSecret);
    } finally {
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevDeepSeekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevDeepSeekKey;
      if (prevFallbackModels === undefined) delete process.env.PA_FALLBACK_MODELS;
      else process.env.PA_FALLBACK_MODELS = prevFallbackModels;
      await daemon.stop();
      await cli.close();
      if (fs.existsSync(daemonSock)) fs.rmSync(daemonSock, { force: true });
      if (fs.existsSync(cliSock)) fs.rmSync(cliSock, { force: true });
    }
  });

  it("surfaces a Dreaming report card on a routine completed run when alwaysSurfaceDreamCard is true", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-dream-surface-e2e-"));
    tempDirs.push(tmpDir);

    const dataDir = path.join(tmpDir, "data");
    const l0Dir = path.join(dataDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nDream Surface E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nOwner: Test", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nKeep L0 safe.", "utf8");

    const sockPath = path.join(testSocketDir, `pa-dream-surf-${process.pid}-${Date.now()}.sock`);
    const emittedCards: LayeredCard[] = [];
    const imBodies: string[] = [];

    const daemon = await createDaemonRuntime({
      dataDir,
      socketPath: sockPath,
      startImAdapters: false,
      enableDreamScheduler: false,
      alwaysSurfaceDreamCard: true,
      enableCronScheduler: false,
      telegram: {
        botToken: "test-dream-token",
        defaultChatId: "99999",
        fetchImpl: async (_input, init) => {
          imBodies.push(typeof init?.body === "string" ? init.body : "");
          return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
      onCard: (card) => emittedCards.push(card),
      dreamGenerator: async () => ({
        upsertSlots: [],
        deleteSlots: [],
        upsertTopics: [],
        archiveTopics: [],
        pruneNarrativeIds: [],
        l0Proposals: [],
      }),
    });

    try {
      daemon.memory.l1.narratives.append("Routine daily note", ["ops"], 1.0);
      const record = await daemon.memory.dream.run({
        triggerMode: "manual",
        force: true,
        generator: async () => ({
          upsertSlots: [],
          deleteSlots: [],
          upsertTopics: [],
          archiveTopics: [],
          pruneNarrativeIds: [],
          l0Proposals: [],
        }),
      });
      expect(record.status).toBe("completed");
      expect(record.error).toBeUndefined();

      const res = daemon.router.notifyDreamCompleted(record);
      expect(res.shouldSurface).toBe(true);
      expect(res.card).toBeDefined();
      expect(res.card?.kind).toBe("memory");
      expect(res.card?.title).toBe("Dreaming 记忆整理报告");
      expect(emittedCards.some((c) => c.id === res.card?.id)).toBe(true);
    } finally {
      await daemon.stop();
      if (fs.existsSync(sockPath)) {
        fs.rmSync(sockPath, { force: true });
      }
    }
  });
});
