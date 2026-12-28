import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ToolCallEvent } from "@mariozechner/pi-coding-agent";
import { MemoryStore } from "@pa/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyLedgerEnv,
  buildDataBoundaryRules,
  createWorkerDataBoundary,
  isPrivateDataPath,
  type WorkerDataBoundary,
} from "./data-boundary.js";
import { HeadlessWorker } from "./headless-worker.js";
import { createPiToolCallExtension, createSandboxedBashTool } from "./pi-worker.js";
import { buildTernSeatbeltProfile, wrapCommandWithSeatbelt } from "./worker-sandbox.js";

const canRunSeatbelt = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
const SECRET = "private-vault-content";

let root: string;
let boundary: WorkerDataBoundary;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pa-boundary-")));
  for (const dir of ["data/artifacts", "data/sessions", "src"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  for (const file of ["data/memory.db", "data/memory.db-wal", "data/sessions/a.jsonl", ".env"]) {
    fs.writeFileSync(path.join(root, file), SECRET);
  }
  fs.writeFileSync(path.join(root, ".env.example"), "template");
  fs.writeFileSync(path.join(root, "data/artifacts/out.txt"), "artifact");
  fs.writeFileSync(path.join(root, "src/app.ts"), "source");
  boundary = createWorkerDataBoundary({ dataDir: path.join(root, "data"), envDir: root });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("isPrivateDataPath", () => {
  const check = (target: string): boolean =>
    isPrivateDataPath(target, boundary, { workdir: path.join(root, "src"), homeDir: root });

  it("covers the data directory and env files however the path is written", () => {
    for (const target of [
      "../data",
      "../data/memory.db",
      "../data/memory.db-wal",
      "../DATA/Memory.db",
      "@../data/memory.db",
      "~/data/sessions/a.jsonl",
      "../data/artifacts/../memory.db",
      "../data/..hidden",
      "../.env",
      path.join(root, ".env.local"),
    ]) {
      expect(check(target), target).toBe(true);
    }
  });

  it("leaves source files, env templates and worker-readable data alone", () => {
    for (const target of ["app.ts", "..", "../.env.example", "../data/artifacts/out.txt"]) {
      expect(check(target), target).toBe(false);
    }
  });

  it("follows symlinks, including ones placed in a readable directory", () => {
    fs.symlinkSync(path.join(root, "data"), path.join(root, "src/link"));
    fs.symlinkSync(path.join(root, "data/memory.db"), path.join(root, "data/artifacts/link.db"));
    expect(check("link/memory.db")).toBe(true);
    expect(check("../data/artifacts/link.db")).toBe(true);
  });
});

describe("pi file tools", () => {
  it("refuses every file tool on private paths and allows normal ones", async () => {
    type Handler = (event: ToolCallEvent) => Promise<{ block?: boolean } | undefined>;
    let handler: Handler | undefined;
    const pi = {
      on: vi.fn((_name: string, fn: Handler) => {
        handler = fn;
      }),
    } as unknown as ExtensionAPI;
    createPiToolCallExtension({ cwd: root, dataBoundary: boundary })(pi);

    const call = (toolName: string, target: string) =>
      handler?.({
        type: "tool_call",
        toolCallId: "t",
        toolName,
        input: { path: target },
      } as unknown as ToolCallEvent);

    for (const tool of ["read", "write", "edit", "grep", "find", "ls"]) {
      expect((await call(tool, "data/memory.db"))?.block, tool).toBe(true);
    }
    expect(await call("read", "src/app.ts")).toBeUndefined();
  });

  it("runs bash without Nano's secrets in the environment", async () => {
    vi.stubEnv("FEISHU_APP_SECRET", "dummy-feishu");
    vi.stubEnv("GEMINI_API_KEY", "dummy-gemini");
    try {
      const tool = createSandboxedBashTool(root, boundary);
      const result = await tool.execute(
        "t",
        { command: `echo "it's [$FEISHU_APP_SECRET$GEMINI_API_KEY]"` },
        undefined,
        undefined,
        {} as Parameters<typeof tool.execute>[4],
      );
      expect(JSON.stringify(result.content)).toContain("it's []");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("worker ledger copy", () => {
  it("contains the L3 ledger but nothing from the vault, and refreshes on change", () => {
    const store = new MemoryStore({ dbPath: path.join(root, "data/real.db"), l0Dir: root });
    const dest = path.join(root, "data/worker-ledger/ledger.db");
    try {
      store.vault.upsertSource({ id: "qq", connectorKind: "test", domain: "qq" });
      store.l3.appendFailure({
        workerKind: "pi",
        commandOrAction: "pnpm build",
        exitCode: 1,
        stderr: "first failure",
      });
      const env = applyLedgerEnv(
        {},
        { ...boundary, resolveLedgerDb: () => store.l3.exportWorkerCopy(dest) },
      );
      expect(env.PA_MEMORY_DB).toBe(dest);
      store.l3.appendFailure({
        workerKind: "pi",
        commandOrAction: "pnpm test",
        exitCode: 1,
        stderr: "second failure",
      });
      store.l3.exportWorkerCopy(dest);
    } finally {
      store.close();
    }

    const copy = new MemoryStore({ dbPath: dest, l0Dir: root });
    try {
      expect(copy.l3.searchFailures("failure")).toHaveLength(2);
      expect(copy.vault.getStats().bySource).toHaveLength(0);
    } finally {
      copy.close();
    }
    expect(fs.readdirSync(path.dirname(dest)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps the worker running when the copy fails", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = applyLedgerEnv(
      { A: "1" },
      {
        ...boundary,
        resolveLedgerDb: () => {
          throw new Error("disk full");
        },
      },
    );
    expect(env).toEqual({ A: "1" });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("Seatbelt enforcement", () => {
  it("puts the boundary after every other rule of the coding-agent profile", () => {
    const profile = buildTernSeatbeltProfile({ worktreePath: root, homeDir: root, boundary });
    expect(profile.endsWith(buildDataBoundaryRules(boundary).join("\n"))).toBe(true);
    expect(profile).toContain(`(subpath "${path.join(root, "data")}")`);
    expect(profile).toContain(`(subpath "${path.join(root, ".env")}")`);
  });

  const script = [
    "for f in data/memory.db data/memory.db-wal data/sessions/a.jsonl .env; do",
    '  cat "$f" 2>/dev/null && echo "LEAK:$f"',
    "done",
    "echo x > data/memory.db",
    "cat data/artifacts/out.txt src/app.ts .env.example",
  ].join("\n");

  const profiles = {
    private: () => ({ mode: "private" as const, boundary }),
    seatbelt: () => ({ mode: "seatbelt" as const, boundary }),
    tern: () => ({
      mode: "seatbelt" as const,
      profile: buildTernSeatbeltProfile({ worktreePath: root, boundary }),
    }),
  };

  for (const [name, options] of Object.entries(profiles)) {
    it.skipIf(!canRunSeatbelt)(`blocks private reads for real: ${name} profile`, () => {
      const wrapped = wrapCommandWithSeatbelt("/bin/sh", ["-c", script], {
        workdir: root,
        ...options(),
      });
      expect(wrapped.sandboxed).toBe(true);
      const result = spawnSync(wrapped.command, wrapped.args, { cwd: root, encoding: "utf8" });
      expect(result.stdout).toBe("artifactsourcetemplate");
      expect(fs.readFileSync(path.join(root, "data/memory.db"), "utf8")).toBe(SECRET);
    });
  }

  it.skipIf(!canRunSeatbelt)("HeadlessWorker and pi bash apply it by default", async () => {
    vi.stubEnv("PA_WORKER_SANDBOX", "");
    try {
      const receipt = await new HeadlessWorker({
        dataBoundary: boundary,
        exec: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
      }).execute(
        {
          taskId: "t-boundary",
          workerKind: "headless",
          goal: "Read files",
          instructions: "cat data/memory.db; cat src/app.ts",
          cwd: root,
        },
        {
          taskId: "t-boundary",
          emitState: () => {},
          emitBlock: () => {},
          emitProgress: () => {},
          waitForResume: async () => undefined,
          askRouter: async () => "",
          onSteeringMessage: () => {},
          registerInspector: () => {},
          signal: new AbortController().signal,
        },
      );
      expect(receipt.verification.evidence).toContain("source");
      expect(receipt.verification.evidence).not.toContain(SECRET);

      const tool = createSandboxedBashTool(root, boundary);
      const result = await tool.execute(
        "t",
        { command: "cat data/memory.db; cat src/app.ts" },
        undefined,
        undefined,
        {} as Parameters<typeof tool.execute>[4],
      );
      expect(JSON.stringify(result.content)).toContain("source");
      expect(JSON.stringify(result.content)).not.toContain(SECRET);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
