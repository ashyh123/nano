import type { WorkerContext } from "@pa/supervisor";
import { describe, expect, it, vi } from "vitest";
import { EgoBrowserRunner, parseEgoStatusFooter } from "./ego-browser-runner.js";
import { EgoBrowserWorker } from "./ego-browser-worker.js";
import type { ExecFn } from "./sedna-runner.js";

function makeMockCtx(overrides: Partial<WorkerContext> = {}) {
  const states: Array<{ phase: string; summary: string }> = [];
  const blocks: Array<{ blockKind: string; reason: string; spaceId?: string }> = [];
  const progress: Array<{ kind: string; text: string }> = [];
  const controller = new AbortController();

  const ctx: WorkerContext = {
    taskId: "task-ego-1",
    signal: controller.signal,
    sednaSessionId: "pa-task-ego-1",
    emitState: (phase, summary) => {
      states.push({ phase, summary });
    },
    emitBlock: (payload) => {
      blocks.push({
        blockKind: payload.blockKind,
        reason: payload.reason,
        spaceId: payload.spaceId,
      });
    },
    emitProgress: (kind, text) => {
      progress.push({ kind, text });
    },
    waitForResume: vi.fn(async () => ({ resumed: true })),
    askRouter: vi.fn(async () => "ok"),
    onSteeringMessage: vi.fn(),
    registerInspector: vi.fn(),
    ...overrides,
  };

  return { ctx, states, blocks, progress };
}

describe("parseEgoStatusFooter", () => {
  it("parses single and multiple space entries", () => {
    const parsed = parseEgoStatusFooter(
      '[7 "trip" ready: p1 "Flights", p3 "Seat map"; 9 "notes" user_control: p2 "Sign in" (user)]',
    );
    expect(parsed).toBeDefined();
    expect(parsed?.spaces).toHaveLength(2);
    expect(parsed?.spaces[0]).toEqual({
      id: 7,
      name: "trip",
      state: "ready",
      details: 'p1 "Flights", p3 "Seat map"',
    });
    expect(parsed?.spaces[1]).toEqual({
      id: 9,
      name: "notes",
      state: "user_control",
      details: 'p2 "Sign in" (user)',
    });
  });

  it("returns undefined for ordinary JSON arrays", () => {
    expect(parseEgoStatusFooter('[{"id":1}]')).toBeUndefined();
  });
});

describe("EgoBrowserRunner", () => {
  it("parses JSON output and strips status footer", async () => {
    const exec: ExecFn = vi.fn(async () => ({
      exitCode: 0,
      stdout: '{"title":"Example Domain"}\n[1 "pa-test" ready: p1 "Example Domain"]\n',
      stderr: "",
    }));
    const runner = new EgoBrowserRunner({ binPath: "ego-browser", exec });
    const res = await runner.run('console.log(JSON.stringify({title:"Example Domain"}))');
    expect(res.ok).toBe(true);
    expect(res.value).toEqual({ title: "Example Domain" });
    expect(res.spaceStatus?.spaces[0]?.name).toBe("pa-test");
    expect(res.handOff).toBeUndefined();
    expect(exec).toHaveBeenCalledWith(
      "ego-browser",
      ["nodejs", "-e", expect.any(String)],
      expect.any(Object),
    );
  });

  it("detects user_control handOff from status footer", async () => {
    const exec: ExecFn = vi.fn(async () => ({
      exitCode: 0,
      stdout: 'waiting for login\n[5 "pa-login" user_control: p1 "Sign in"]\n',
      stderr: "",
    }));
    const runner = new EgoBrowserRunner({ binPath: "ego-browser", exec });
    const res = await runner.run('const t = await createTaskSpace("pa-login");');
    expect(res.ok).toBe(true);
    expect(res.handOff).toMatchObject({
      handOff: true,
      spaceId: "5",
      spaceName: "pa-login",
    });
  });

  it("detects explicit JSON handOff payload", async () => {
    const exec: ExecFn = vi.fn(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ handOff: true, reason: "2FA required", spaceName: "pa-2fa" }),
      stderr: "",
    }));
    const runner = new EgoBrowserRunner({ binPath: "ego-browser", exec });
    const res = await runner.run("console.log('{}')");
    expect(res.handOff).toMatchObject({
      handOff: true,
      reason: "2FA required",
      spaceName: "pa-2fa",
    });
  });

  it("reports failure on non-zero exit", async () => {
    const exec: ExecFn = vi.fn(async () => ({
      exitCode: 2,
      stdout: "",
      stderr: "EGO_TIMEOUT",
    }));
    const runner = new EgoBrowserRunner({ binPath: "ego-browser", exec });
    const res = await runner.run("throw new Error('boom')");
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toBe("EGO_TIMEOUT");
  });
});

describe("EgoBrowserWorker", () => {
  it("runs script mode and returns ego receipt", async () => {
    const exec: ExecFn = vi.fn(async () => ({
      exitCode: 0,
      stdout: '{"ok":true,"title":"Hello"}\n[2 "pa-task-ego-1" finished]\n',
      stderr: "",
    }));
    const worker = new EgoBrowserWorker({
      runner: new EgoBrowserRunner({ exec }),
    });
    const { ctx } = makeMockCtx();
    const receipt = await worker.execute(
      {
        taskId: "task-ego-1",
        workerKind: "ego",
        goal: "Inspect example",
        instructions: 'const t = await createTaskSpace("pa-task-ego-1");',
      },
      ctx,
    );
    expect(receipt.workerKind).toBe("ego");
    expect(receipt.status).toBe("completed");
    expect(receipt.artifacts[0]?.kind).toBe("ego_space");
    expect(receipt.verification.passed).toBe(true);
  });

  it("emits ego_handoff block and verifies after resume in script mode", async () => {
    const exec: ExecFn = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: 'need auth\n[8 "pa-task-ego-1" user_control: p1 "Login"]\n',
        stderr: "",
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: '{"resumed":true,"verified":true,"url":"https://example.com/dashboard"}\n',
        stderr: "",
      });

    const worker = new EgoBrowserWorker({
      runner: new EgoBrowserRunner({ exec }),
    });
    const { ctx, blocks, states } = makeMockCtx();
    const receipt = await worker.execute(
      {
        taskId: "task-ego-1",
        workerKind: "ego",
        goal: "Login and check dashboard",
        instructions: 'const t = await createTaskSpace("pa-task-ego-1");',
      },
      ctx,
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.blockKind).toBe("ego_handoff");
    expect(ctx.waitForResume).toHaveBeenCalledTimes(1);
    expect(states.some((s) => s.phase === "resumed")).toBe(true);
    expect(receipt.status).toBe("completed");
    expect(receipt.verification.passed).toBe(true);
  });

  it("preserves sedna workerKind when used as compatibility alias", async () => {
    const worker = new EgoBrowserWorker({
      workerKind: "sedna",
      runner: new EgoBrowserRunner({
        exec: vi.fn(async () => ({ exitCode: 0, stdout: '"done"\n', stderr: "" })),
      }),
      agentRunner: async () => ({
        ok: true,
        summary: "Checked inbox via EgoLite",
        evidence: "0 unread",
      }),
    });
    const { ctx } = makeMockCtx();
    const receipt = await worker.execute(
      {
        taskId: "task-legacy-1",
        workerKind: "sedna",
        goal: "Legacy dispatch",
        instructions: "Open inbox",
      },
      ctx,
    );
    expect(receipt.workerKind).toBe("sedna");
    expect(receipt.status).toBe("completed");
    expect(receipt.artifacts[0]?.kind).toBe("ego_space");
  });

  it("fails cleanly when denied by approval policy", async () => {
    const worker = new EgoBrowserWorker({
      approvalConfig: { mode: "strict" },
      runner: new EgoBrowserRunner({
        exec: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      }),
    });
    const { ctx } = makeMockCtx({
      waitForResume: vi.fn(async () => ({ approved: false })),
    });
    const receipt = await worker.execute(
      {
        taskId: "task-deny-1",
        workerKind: "ego",
        goal: "Delete account",
        instructions: "Click delete account permanently",
      },
      ctx,
    );
    expect(receipt.status).toBe("failed");
    expect(receipt.summary).toContain("denied by approval policy");
  });
});
