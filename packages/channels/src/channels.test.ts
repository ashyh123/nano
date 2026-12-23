import crypto from "node:crypto";
import type { LayeredCard } from "@pa/protocol";
import { describe, expect, it } from "vitest";
import { SednaWebhookVerifier, verifySednaSignature } from "./adapter.js";
import { formatLayeredCard, formatLayeredCards } from "./formatter.js";

const testSocketDir = process.env.PA_TEST_SOCKET_DIR ?? "/tmp";

describe("LayeredCard formatter", () => {
  it("formats [Dialogue], [Task], [System], and [Memory Provenance] cards cleanly", () => {
    const now = "2026-12-17T00:00:00.000Z";
    const cards: LayeredCard[] = [
      {
        id: "c1",
        kind: "dialogue",
        title: "Router Reply",
        body: "Hello from router.",
        provenance: [],
        createdAt: now,
      },
      {
        id: "c2",
        kind: "task",
        title: "Worker Verified",
        body: "Tests passed",
        taskId: "task-1",
        status: "verified",
        provenance: [],
        actions: [{ id: "a1", label: "Resume", command: "/resume task-1" }],
        createdAt: now,
      },
      {
        id: "c3",
        kind: "system",
        title: "Notice",
        body: "Offline mode",
        provenance: [],
        createdAt: now,
      },
      {
        id: "c4",
        kind: "memory",
        title: "Memory Provenance",
        body: "Grounded on 1 item",
        provenance: [
          {
            layer: "L1_SLOT",
            refId: "timezone",
            label: "timezone=UTC",
            score: 0.95,
            timestamp: now,
          },
        ],
        createdAt: now,
      },
    ];

    const out = formatLayeredCards(cards);
    expect(out).toContain("[Dialogue] Router Reply");
    expect(out).toContain("[Task] Worker Verified (task=task-1, status=verified)");
    expect(out).toContain("Resume: /resume task-1");
    expect(out).toContain("[System] Notice");
    expect(out).toContain("[Memory Provenance] Memory Provenance");
    expect(out).toContain("[L1_SLOT] timezone=UTC (ref=timezone, score=0.950)");
  });

  it("supports optional ANSI color formatting", () => {
    const card: LayeredCard = {
      id: "c-color",
      kind: "task",
      title: "Running",
      body: "Working",
      provenance: [],
      createdAt: "2026-12-17T00:00:00.000Z",
    };
    const formatted = formatLayeredCard(card, { color: true, showTimestamp: true });
    expect(formatted).toContain("\x1b[33m[Task]\x1b[0m");
    expect(formatted).toContain("2026-12-17T00:00:00.000Z");
  });
});

describe("SednaWebhookVerifier", () => {
  const secret = "super-secret-sedna-key";
  const payload = JSON.stringify({ event: "handoff", spaceId: "sp-1" });

  function sign(body: string | Buffer, key: string): string {
    const hex = crypto.createHmac("sha256", key).update(body).digest("hex");
    return `sha256=${hex}`;
  }

  it("accepts a valid HMAC-SHA256 signature", () => {
    const sig = sign(payload, secret);
    const verifier = new SednaWebhookVerifier(secret);

    expect(verifySednaSignature(payload, sig, secret)).toBe(true);
    expect(verifier.verify(Buffer.from(payload, "utf8"), sig)).toBe(true);
  });

  it("rejects missing, malformed, or wrong-prefix signatures", () => {
    expect(verifySednaSignature(payload, undefined, secret)).toBe(false);
    expect(verifySednaSignature(payload, "", secret)).toBe(false);
    expect(verifySednaSignature(payload, "md5=1234", secret)).toBe(false);
    expect(verifySednaSignature(payload, "sha256=not-hex", secret)).toBe(false);
    expect(verifySednaSignature(payload, "sha256=abcd", secret)).toBe(false);
  });

  it("rejects tampered payloads and wrong secrets", () => {
    const sig = sign(payload, secret);
    const tampered = JSON.stringify({ event: "handoff", spaceId: "sp-2" });

    expect(verifySednaSignature(tampered, sig, secret)).toBe(false);
    expect(verifySednaSignature(payload, sig, "wrong-secret")).toBe(false);
  });
});

describe("CliRuntime Phase 1.5 commands", () => {
  it("supports /approve, /deny, and /new commands in CLI runtime", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { requestApprovalIfNeeded } = await import("@pa/supervisor");
    const { createCliRuntime } = await import("./cli.js");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cli-15-"));
    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nNano", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nmacOS", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nSafe", "utf8");

    const outputs: string[] = [];
    const runtime = await createCliRuntime({
      dataDir: tmpDir,
      l0Dir,
      dbPath: path.join(tmpDir, "memory.db"),
      socketPath: path.join(testSocketDir, `pa-c15-${process.pid}-${Date.now().toString(36)}.sock`),
      color: false,
      output: (t) => outputs.push(t),
    });

    runtime.supervisor.registerRunner("pi", {
      async execute(spec, ctx) {
        const res = await requestApprovalIfNeeded(ctx, {
          kind: "bash",
          summary: spec.goal,
          detail: spec.instructions,
        });
        return {
          taskId: spec.taskId,
          workerKind: "pi",
          status: res.approved ? "completed" : "failed",
          summary: res.approved ? "Approved" : "Denied",
          artifacts: [],
          verification: { passed: res.approved, evidence: res.approved ? "ok" : "denied" },
          fileTrails: [],
          nextActions: [],
        };
      },
    });

    try {
      await runtime.supervisor.dispatch({
        taskId: "cli-app-1",
        workerKind: "pi",
        goal: "Force push",
        instructions: "git push --force origin main",
      });
      await new Promise((r) => setTimeout(r, 30));
      await runtime.handleLine("/approve cli-app-1");
      const rec = await runtime.supervisor.waitForTask("cli-app-1");
      expect(rec.status).toBe("completed");

      await runtime.handleLine("/new");
      expect(outputs.some((o) => o.includes("New Session"))).toBe(true);
    } finally {
      await runtime.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("CUA worker wiring & session dir resolution", () => {
  it("parses /dispatch cua goals and exposes the Chinese role label", async () => {
    const { parseDispatchArgs } = await import("./cli.js");
    const { workerRoleLabel } = await import("./progress-tracker.js");

    const parsed = parseDispatchArgs("cua 打开日历查看今天的日程", "/tmp/work");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.spec.workerKind).toBe("cua");
      expect(parsed.spec.goal).toBe("打开日历查看今天的日程");
      expect(parsed.spec.instructions).toBe("打开日历查看今天的日程");
      expect(parsed.spec.cwd).toBe("/tmp/work");
      expect(parsed.spec.taskId.startsWith("cua-")).toBe(true);
    }

    expect(workerRoleLabel("cua")).toBe("桌面助手");
  });

  it("resolves live vs isolated test session directories cleanly", async () => {
    const os = await import("node:os");
    const path = await import("node:path");
    const { resolveSessionDirs } = await import("./cli.js");

    const savedRouter = process.env.PA_ROUTER_SESSION_DIR;
    const savedWorker = process.env.PA_WORKER_SESSION_DIR;
    delete process.env.PA_ROUTER_SESSION_DIR;
    delete process.env.PA_WORKER_SESSION_DIR;

    try {
      const liveDefault = resolveSessionDirs({});
      expect(liveDefault.routerSessionDir).toBe(
        path.join(os.homedir(), ".pi", "agent", "sessions", "--nano-router--"),
      );
      expect(liveDefault.workerSessionDir).toBe(
        path.join(os.homedir(), ".pi", "agent", "sessions", "--nano-workers--"),
      );

      process.env.PA_ROUTER_SESSION_DIR = "/custom/env/router";
      process.env.PA_WORKER_SESSION_DIR = "/custom/env/workers";
      const liveEnv = resolveSessionDirs({});
      expect(liveEnv.routerSessionDir).toBe("/custom/env/router");
      expect(liveEnv.workerSessionDir).toBe("/custom/env/workers");

      const explicitLive = resolveSessionDirs({
        routerSessionDir: "/explicit/router",
        workerSessionDir: "/explicit/workers",
      });
      expect(explicitLive.routerSessionDir).toBe("/explicit/router");
      expect(explicitLive.workerSessionDir).toBe("/explicit/workers");

      const testIsolated = resolveSessionDirs({ dataDir: "/tmp/pa-test-data" });
      expect(testIsolated.routerSessionDir).toBe(
        path.join("/tmp/pa-test-data", "sessions", "router"),
      );
      expect(testIsolated.workerSessionDir).toBeUndefined();

      const testWithExplicitWorker = resolveSessionDirs({
        dataDir: "/tmp/pa-test-data",
        workerSessionDir: "/tmp/pa-test-workers",
      });
      expect(testWithExplicitWorker.routerSessionDir).toBe(
        path.join("/tmp/pa-test-data", "sessions", "router"),
      );
      expect(testWithExplicitWorker.workerSessionDir).toBe("/tmp/pa-test-workers");
    } finally {
      if (savedRouter === undefined) {
        delete process.env.PA_ROUTER_SESSION_DIR;
      } else {
        process.env.PA_ROUTER_SESSION_DIR = savedRouter;
      }
      if (savedWorker === undefined) {
        delete process.env.PA_WORKER_SESSION_DIR;
      } else {
        process.env.PA_WORKER_SESSION_DIR = savedWorker;
      }
    }
  });

  it("registers cua runner and avoids ~/.pi/agent/sessions when daemon has explicit dataDir", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { createDaemonRuntime } = await import("./daemon.js");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-daemon-cua-"));
    const l0Dir = path.join(tmpDir, "l0");
    fs.mkdirSync(l0Dir, { recursive: true });
    fs.writeFileSync(path.join(l0Dir, "identity.md"), "# Identity\nNano", "utf8");
    fs.writeFileSync(path.join(l0Dir, "profile.md"), "# Profile\nmacOS", "utf8");
    fs.writeFileSync(path.join(l0Dir, "rules.md"), "# Rules\nSafe", "utf8");

    const runtime = await createDaemonRuntime({
      dataDir: tmpDir,
      l0Dir,
      dbPath: path.join(tmpDir, "memory.db"),
      socketPath: path.join(
        testSocketDir,
        `pa-dcua-${process.pid}-${Date.now().toString(36)}.sock`,
      ),
      startImAdapters: false,
      enableDreamScheduler: false,
      enableCronScheduler: false,
    });

    try {
      const routerSessionDir = (runtime.router as unknown as { backend?: { sessionDir?: string } })
        .backend?.sessionDir;
      expect(routerSessionDir).toBe(path.join(tmpDir, "sessions", "router"));
      expect(routerSessionDir).not.toContain(path.join(".pi", "agent", "sessions"));

      const record = await runtime.supervisor.dispatch({
        taskId: "cua-wiring-check",
        workerKind: "cua",
        goal: "发送消息给测试联系人",
        instructions: "发送消息给测试联系人",
        cwd: tmpDir,
      });
      expect(record.workerKind).toBe("cua");
      runtime.supervisor.cancelTask(record.taskId, "Wiring test cleanup");
      await runtime.supervisor.waitForTask(record.taskId);
    } finally {
      await runtime.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
