import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "@pa/memory";
import type { LayeredCard, SocketEvent } from "@pa/protocol";
import { ThinRouter } from "@pa/router";
import { SocketBusClient, TaskSupervisor } from "@pa/supervisor";
import { type ExecFn, SednaRunner, SednaWorker } from "@pa/workers";
import { afterEach, describe, expect, it } from "vitest";
import { createCliRuntime } from "./cli.js";
import { createDaemonRuntime } from "./daemon.js";
import { formatLayeredCard } from "./formatter.js";

describe("End-to-End Pipeline (CLI/Router -> T2 Socket -> SednaWorker -> handOff -> L1/L2/L3)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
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
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nJojo E2E", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nmacOS", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nVerify all receipts.", "utf8");

    const dbPath = path.join(tmpDir, "memory.db");
    const sockPath = path.join("/tmp", `pa-e2e-${process.pid}-${Date.now()}.sock`);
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
          expect(formatLayeredCard(taskCard)).toContain("[Task]");
          expect(formatLayeredCard(taskCard)).toContain("Collected portal dashboard summary");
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
    const sockPath = path.join("/tmp", `pa-cli-e2e-${process.pid}-${Date.now()}.sock`);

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
      expect(outputs.at(-1)).toContain("Obelisk Search");
      expect(outputs.at(-1)).toContain("sess-cli-obelisk-1");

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
    const sockPath = path.join("/tmp", `pa-cli-catchup-${process.pid}-${Date.now()}.sock`);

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
    const sockPath = path.join("/tmp", `pa-daemon-e2e-${process.pid}-${Date.now()}.sock`);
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
});
