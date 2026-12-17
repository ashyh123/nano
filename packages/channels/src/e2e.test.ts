import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "@pa/memory";
import type { SocketEvent } from "@pa/protocol";
import { ThinRouter } from "@pa/router";
import { SocketBusClient, TaskSupervisor } from "@pa/supervisor";
import { type ExecFn, SednaRunner, SednaWorker } from "@pa/workers";
import { afterEach, describe, expect, it } from "vitest";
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
});
