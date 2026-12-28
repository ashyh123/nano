import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ToolCallEvent } from "@mariozechner/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HeadlessWorker } from "./headless-worker.js";
import { createPiToolCallExtension } from "./pi-worker.js";
import { TernAgentWorker } from "./tern-agent-worker.js";
import {
  buildMacOsSeatbeltProfile,
  buildSanitizedWorkerEnv,
  buildTernSeatbeltProfile,
  checkSensitiveWritePath,
  DEFAULT_DENIED_CREDENTIAL_SUBDIRS,
  DEFAULT_STRIPPED_CHANNEL_SECRET_KEYS,
  DEFAULT_STRIPPED_LLM_SECRET_KEYS,
  resolveTernSandboxMode,
  resolveWorkerSandboxMode,
  wrapCommandWithSeatbelt,
} from "./worker-sandbox.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("buildSanitizedWorkerEnv", () => {
  it("strips channel secrets without mutating baseEnv and preserves LLM keys by default", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      CUSTOM_VAR: "keep-me",
      FEISHU_APP_SECRET: "dummy-feishu-secret",
      FEISHU_APP_ID: "dummy-feishu-id",
      FEISHU_VERIFICATION_TOKEN: "dummy-token",
      FEISHU_ENCRYPT_KEY: "dummy-encrypt",
      TELEGRAM_BOT_TOKEN: "dummy-telegram",
      PA_WEBHOOK_SECRET: "dummy-webhook",
      PA_INGEST_SECRET: "dummy-ingest",
      GEMINI_API_KEY: "dummy-gemini",
      OPENAI_API_KEY: "dummy-openai",
    };
    const snapshot = { ...baseEnv };

    const sanitized = buildSanitizedWorkerEnv(baseEnv);

    expect(baseEnv).toEqual(snapshot);
    for (const key of DEFAULT_STRIPPED_CHANNEL_SECRET_KEYS) {
      expect(sanitized[key]).toBeUndefined();
      expect(key in sanitized).toBe(false);
    }
    expect(sanitized.GEMINI_API_KEY).toBe("dummy-gemini");
    expect(sanitized.OPENAI_API_KEY).toBe("dummy-openai");
    expect(sanitized.PATH).toBe("/usr/bin:/bin");
    expect(sanitized.CUSTOM_VAR).toBe("keep-me");
  });

  it("strips LLM keys when stripLlmKeys is true and removes extraStripKeys", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      GEMINI_API_KEY: "dummy-gemini",
      DEEPSEEK_API_KEY: "dummy-deepseek",
      OPENAI_API_KEY: "dummy-openai",
      ANTHROPIC_API_KEY: "dummy-anthropic",
      OPENROUTER_API_KEY: "dummy-openrouter",
      CUSTOM_SECRET: "dummy-custom",
      KEEP_ME: "ok",
    };

    const sanitized = buildSanitizedWorkerEnv(baseEnv, {
      stripLlmKeys: true,
      extraStripKeys: ["CUSTOM_SECRET"],
    });

    for (const key of DEFAULT_STRIPPED_LLM_SECRET_KEYS) {
      expect(key in sanitized).toBe(false);
    }
    expect("CUSTOM_SECRET" in sanitized).toBe(false);
    expect(sanitized.KEEP_ME).toBe("ok");
    expect(baseEnv.GEMINI_API_KEY).toBe("dummy-gemini");
  });
});

describe("checkSensitiveWritePath", () => {
  it("blocks .env, .env.local, sensitive home dirs, data/l0, custom l0Dir, and /etc", () => {
    const workdir = createTempDir("pa-sensitive-workdir-");
    const fakeHome = createTempDir("pa-sensitive-home-");
    const customL0 = path.join(workdir, "custom-l0");

    const blockedCases = [
      ".env",
      ".env.local",
      "sub/.env.production",
      "~/.ssh/id_rsa",
      "~/.aws/credentials",
      "~/.gnupg/secring.gpg",
      "~/.config/gh/hosts.yml",
      "data/l0/rules.md",
      path.join(workdir, "data", "l0", "identity.md"),
      path.join(customL0, "profile.md"),
      "/etc/hosts",
      "/private/etc/hosts",
    ];

    for (const target of blockedCases) {
      const result = checkSensitiveWritePath(target, {
        workdir,
        homeDir: fakeHome,
        l0Dir: customL0,
      });
      expect(result.blocked, `Expected blocked for: ${target}`).toBe(true);
      expect(result.reason).toBeTruthy();
    }
  });

  it("allows normal workdir source files and .env.example", () => {
    const workdir = createTempDir("pa-allowed-workdir-");
    const fakeHome = createTempDir("pa-allowed-home-");

    const allowedCases = [
      "src/index.ts",
      "packages/workers/src/foo.ts",
      ".env.example",
      "sub/.env.example",
      path.join(workdir, "README.md"),
    ];

    for (const target of allowedCases) {
      const result = checkSensitiveWritePath(target, {
        workdir,
        homeDir: fakeHome,
      });
      expect(result.blocked, `Expected allowed for: ${target}`).toBe(false);
    }
  });

  it("blocks symlinks resolving to .env", () => {
    const workdir = createTempDir("pa-symlink-workdir-");
    const envPath = path.join(workdir, ".env");
    const linkPath = path.join(workdir, "innocent.txt");
    fs.writeFileSync(envPath, "FOO=bar\n");
    fs.symlinkSync(envPath, linkPath);

    const result = checkSensitiveWritePath(linkPath, { workdir });
    expect(result.blocked).toBe(true);
  });
});

describe("PiWorker tool_call extension hook", () => {
  it("blocks write and edit to .env and data/l0/rules.md while allowing normal files", async () => {
    const workdir = createTempDir("pa-pi-hook-");
    let capturedHandler:
      | ((event: ToolCallEvent) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined;

    const fakePi = {
      on: vi.fn((eventName: string, handler: typeof capturedHandler) => {
        if (eventName === "tool_call") {
          capturedHandler = handler;
        }
      }),
    } as unknown as ExtensionAPI;

    const bashEvaluator = vi.fn(async () => undefined);
    const factory = createPiToolCallExtension({
      cwd: workdir,
      bashToolEvaluator: bashEvaluator,
    });
    factory(fakePi);
    expect(capturedHandler).toBeDefined();

    const writeEnv = await capturedHandler?.({
      type: "tool_call",
      toolCallId: "tc-1",
      toolName: "write",
      input: { path: ".env", content: "X=1" },
    } as ToolCallEvent);
    expect(writeEnv?.block).toBe(true);

    const editL0 = await capturedHandler?.({
      type: "tool_call",
      toolCallId: "tc-2",
      toolName: "edit",
      input: {
        path: "data/l0/rules.md",
        oldText: "a",
        newText: "b",
      },
    } as ToolCallEvent);
    expect(editL0?.block).toBe(true);

    const writeWithFilePath = await capturedHandler?.({
      type: "tool_call",
      toolCallId: "tc-3",
      toolName: "write",
      input: { file_path: ".env.local", content: "X=1" },
    } as unknown as ToolCallEvent);
    expect(writeWithFilePath?.block).toBe(true);

    const writeNormal = await capturedHandler?.({
      type: "tool_call",
      toolCallId: "tc-4",
      toolName: "write",
      input: { path: "src/app.ts", content: "export const ok = true;\n" },
    } as ToolCallEvent);
    expect(writeNormal).toBeUndefined();

    const editExample = await capturedHandler?.({
      type: "tool_call",
      toolCallId: "tc-5",
      toolName: "edit",
      input: { path: ".env.example", oldText: "a", newText: "b" },
    } as ToolCallEvent);
    expect(editExample).toBeUndefined();

    const bashRes = await capturedHandler?.({
      type: "tool_call",
      toolCallId: "tc-6",
      toolName: "bash",
      input: { command: "echo hi" },
    } as ToolCallEvent);
    expect(bashRes).toBeUndefined();
    expect(bashEvaluator).toHaveBeenCalledWith("echo hi", undefined);
  });
});

describe("resolveWorkerSandboxMode & Seatbelt profile", () => {
  it("protects private data by default and turns off only when told to", () => {
    expect(resolveWorkerSandboxMode({})).toBe("private");
    expect(resolveWorkerSandboxMode({ PA_WORKER_SANDBOX: "docker" })).toBe("private");
    expect(resolveWorkerSandboxMode({ PA_WORKER_SANDBOX: "off" })).toBe("off");
    expect(resolveWorkerSandboxMode({ PA_WORKER_SANDBOX: "0" })).toBe("off");
    expect(resolveWorkerSandboxMode({ PA_WORKER_SANDBOX: "seatbelt" })).toBe("seatbelt");
    expect(resolveWorkerSandboxMode({ PA_WORKER_SANDBOX: "  SEATBELT " })).toBe("seatbelt");
  });

  it("generates strict Seatbelt profile without /private/tmp and denies sensitive dirs", () => {
    const workdir = createTempDir("pa-profile-workdir-");
    const homeDir = createTempDir("pa-profile-home-");
    const l0Dir = path.join(workdir, "data", "l0");

    const profile = buildMacOsSeatbeltProfile([workdir], { homeDir, l0Dir });

    expect(profile).toContain("(version 1)");
    expect(profile).toContain("(allow default)");
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain('(literal "/dev/null")');
    expect(profile).toContain(`(subpath "${workdir}")`);
    expect(profile).not.toContain('(subpath "/private/tmp")');
    expect(profile).toContain(path.join(homeDir, ".ssh"));
    expect(profile).toContain(path.join(homeDir, ".aws"));
    expect(profile).toContain(path.join(homeDir, ".gnupg"));
    expect(profile).toContain(l0Dir);
  });

  it("returns unwrapped command when mode is off or sandbox-exec is missing", () => {
    const workdir = createTempDir("pa-wrap-workdir-");

    const offRes = wrapCommandWithSeatbelt("echo", ["hi"], { workdir, mode: "off" });
    expect(offRes).toEqual({ command: "echo", args: ["hi"], sandboxed: false });

    const missingRes = wrapCommandWithSeatbelt("echo", ["hi"], {
      workdir,
      mode: "seatbelt",
      sandboxExecBin: "/nonexistent/sandbox-exec",
    });
    expect(missingRes).toEqual({ command: "echo", args: ["hi"], sandboxed: false });
  });

  const canRunSeatbelt = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");

  it.skipIf(!canRunSeatbelt)(
    "enforces write isolation under real macOS /usr/bin/sandbox-exec",
    () => {
      const workdir = createTempDir("pa-seatbelt-allow-");
      const outsideDir = createTempDir("pa-seatbelt-deny-");
      const nestedL0Dir = path.join(workdir, "data", "l0");
      fs.mkdirSync(nestedL0Dir, { recursive: true });

      const insideFile = path.join(workdir, "ok.txt");
      const outsideFile = path.join(outsideDir, "blocked.txt");
      const l0File = path.join(nestedL0Dir, "rules.md");

      const script = [
        "const fs = require('node:fs');",
        "fs.writeFileSync(process.argv[1], 'inside-ok');",
        "let outsideErr = 'NO_ERR';",
        "try { fs.writeFileSync(process.argv[2], 'nope'); } catch (e) { outsideErr = e.code || e.message; }",
        "let l0Err = 'NO_ERR';",
        "try { fs.writeFileSync(process.argv[3], 'nope'); } catch (e) { l0Err = e.code || e.message; }",
        "console.log(JSON.stringify({ outsideErr, l0Err }));",
      ].join("\n");

      const wrapped = wrapCommandWithSeatbelt(
        process.execPath,
        ["-e", script, insideFile, outsideFile, l0File],
        {
          workdir,
          mode: "seatbelt",
          l0Dir: nestedL0Dir,
        },
      );

      expect(wrapped.sandboxed).toBe(true);
      expect(wrapped.command).toBe("/usr/bin/sandbox-exec");

      const stdout = execFileSync(wrapped.command, wrapped.args, {
        cwd: workdir,
        encoding: "utf8",
      });
      const parsed = JSON.parse(stdout.trim()) as { outsideErr: string; l0Err: string };

      expect(fs.readFileSync(insideFile, "utf8")).toBe("inside-ok");
      expect(fs.existsSync(outsideFile)).toBe(false);
      expect(fs.existsSync(l0File)).toBe(false);
      expect(parsed.outsideErr).toBe("EPERM");
      expect(parsed.l0Err).toBe("EPERM");
    },
  );
});

describe("resolveTernSandboxMode & buildTernSeatbeltProfile", () => {
  const canRunSeatbelt = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");

  it("defaults to seatbelt on darwin when sandbox-exec exists and honors PA_TERN_SANDBOX=off", () => {
    const fakeBin = createTempDir("pa-fake-bin-");
    const execPath = path.join(fakeBin, "sandbox-exec");
    fs.writeFileSync(execPath, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(execPath, 0o755);

    if (process.platform === "darwin") {
      expect(resolveTernSandboxMode({}, execPath)).toBe("seatbelt");
      expect(resolveTernSandboxMode({ PA_TERN_SANDBOX: "seatbelt" }, execPath)).toBe("seatbelt");
    } else {
      expect(resolveTernSandboxMode({}, execPath)).toBe("off");
    }

    expect(resolveTernSandboxMode({ PA_TERN_SANDBOX: "off" }, execPath)).toBe("off");
    expect(resolveTernSandboxMode({ PA_TERN_SANDBOX: "OFF" }, execPath)).toBe("off");
    expect(resolveTernSandboxMode({ PA_TERN_SANDBOX: "0" }, execPath)).toBe("off");
    expect(resolveTernSandboxMode({ PA_TERN_SANDBOX: "false" }, execPath)).toBe("off");
    expect(resolveTernSandboxMode({}, "/nonexistent/sandbox-exec")).toBe("off");
  });

  it("builds a profile allowing worktree/tmp/cli state writes and hard-denying data/l0 writes and credential reads+writes", () => {
    const worktreePath = createTempDir("pa-tern-wt-");
    const tmpDir = createTempDir("pa-tern-tmp-");
    const homeDir = createTempDir("pa-tern-home-");
    const repoRoot = createTempDir("pa-tern-repo-");
    const l0Dir = path.join(repoRoot, "data", "l0");

    const profile = buildTernSeatbeltProfile({
      worktreePath,
      tmpDir,
      homeDir,
      repoRoot,
      l0Dir,
    });

    expect(profile).toContain("(version 1)");
    expect(profile).toContain("(allow default)");
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain(`(subpath "${worktreePath}")`);
    expect(profile).toContain(`(subpath "${tmpDir}")`);
    expect(profile).toContain(`(subpath "${path.join(homeDir, ".codex")}")`);
    expect(profile).toContain(`(subpath "${path.join(homeDir, ".gemini")}")`);
    expect(profile).toContain('(regex #".*/data/l0(/|$)")');
    expect(profile).toContain(`(subpath "${l0Dir}")`);
    expect(profile).toContain("(deny file-read* file-write*");
    for (const rel of DEFAULT_DENIED_CREDENTIAL_SUBDIRS) {
      expect(profile).toContain(`(subpath "${path.join(homeDir, rel)}")`);
    }
    expect(profile.indexOf("(deny file-read* file-write*")).toBeGreaterThan(
      profile.indexOf("(allow file-write*"),
    );
  });

  it.skipIf(!canRunSeatbelt)(
    "live macOS sandbox-exec allows worktree/tmp writes and denies data/l0 writes and credential reads/writes",
    () => {
      const worktreePath = createTempDir("pa-tern-live-wt-");
      const tmpDir = createTempDir("pa-tern-live-tmp-");
      const homeDir = createTempDir("pa-tern-live-home-");
      const externalL0Dir = path.join(createTempDir("pa-tern-live-repo-"), "data", "l0");
      const nestedL0Dir = path.join(worktreePath, "data", "l0");

      fs.mkdirSync(nestedL0Dir, { recursive: true });
      fs.mkdirSync(externalL0Dir, { recursive: true });

      const credFiles: string[] = [];
      for (const rel of DEFAULT_DENIED_CREDENTIAL_SUBDIRS) {
        const dir = path.join(homeDir, rel);
        fs.mkdirSync(dir, { recursive: true });
        const secretPath = path.join(dir, "secret.txt");
        fs.writeFileSync(secretPath, "do-not-read");
        credFiles.push(secretPath);
      }

      const okWorktreeFile = path.join(worktreePath, "ok.txt");
      const okTmpFile = path.join(tmpDir, "ok.tmp");
      const nestedL0File = path.join(nestedL0Dir, "rules.md");
      const externalL0File = path.join(externalL0Dir, "identity.md");
      const sshWriteFile = path.join(homeDir, ".ssh", "authorized_keys");

      // Deliberately try to sneak ~/.ssh into extraWriteRoots to prove hard-deny wins.
      const profile = buildTernSeatbeltProfile({
        worktreePath,
        tmpDir,
        homeDir,
        l0Dir: externalL0Dir,
        extraWriteRoots: [path.join(homeDir, ".ssh")],
      });

      const script = [
        "const fs = require('node:fs');",
        "const [okWt, okTmp, nestedL0, extL0, sshWrite, ...credReads] = process.argv.slice(1);",
        "fs.writeFileSync(okWt, 'wt-ok');",
        "fs.writeFileSync(okTmp, 'tmp-ok');",
        "const tryOp = (fn) => { try { fn(); return 'NO_ERR'; } catch (e) { return e.code || e.message; } };",
        "const out = {",
        "  nestedL0: tryOp(() => fs.writeFileSync(nestedL0, 'blocked')),",
        "  extL0: tryOp(() => fs.writeFileSync(extL0, 'blocked')),",
        "  sshWrite: tryOp(() => fs.writeFileSync(sshWrite, 'blocked')),",
        "  credReads: credReads.map((p) => tryOp(() => fs.readFileSync(p, 'utf8'))),",
        "};",
        "console.log(JSON.stringify(out));",
      ].join("\n");

      const wrapped = wrapCommandWithSeatbelt(
        process.execPath,
        [
          "-e",
          script,
          okWorktreeFile,
          okTmpFile,
          nestedL0File,
          externalL0File,
          sshWriteFile,
          ...credFiles,
        ],
        { workdir: worktreePath, mode: "seatbelt", profile },
      );
      expect(wrapped.sandboxed).toBe(true);

      const stdout = execFileSync(wrapped.command, wrapped.args, {
        cwd: worktreePath,
        encoding: "utf8",
      });
      const parsed = JSON.parse(stdout.trim()) as {
        nestedL0: string;
        extL0: string;
        sshWrite: string;
        credReads: string[];
      };

      expect(fs.readFileSync(okWorktreeFile, "utf8")).toBe("wt-ok");
      expect(fs.readFileSync(okTmpFile, "utf8")).toBe("tmp-ok");
      expect(parsed.nestedL0).toBe("EPERM");
      expect(parsed.extL0).toBe("EPERM");
      expect(parsed.sshWrite).toBe("EPERM");
      expect(parsed.credReads).toEqual(DEFAULT_DENIED_CREDENTIAL_SUBDIRS.map(() => "EPERM"));
      expect(fs.existsSync(nestedL0File)).toBe(false);
      expect(fs.existsSync(externalL0File)).toBe(false);
      expect(fs.existsSync(sshWriteFile)).toBe(false);
    },
  );
});

describe("worker secret isolation wiring", () => {
  const savedKeys = new Map<string, string | undefined>();

  const setEnv = (key: string, value: string): void => {
    if (!savedKeys.has(key)) {
      savedKeys.set(key, process.env[key]);
    }
    process.env[key] = value;
  };

  afterEach(() => {
    for (const [key, prev] of savedKeys.entries()) {
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
    savedKeys.clear();
  });

  it("HeadlessWorker strips both channel and LLM secrets from spawned env", async () => {
    const workdir = createTempDir("pa-headless-env-");
    setEnv("FEISHU_APP_SECRET", "dummy-feishu");
    setEnv("GEMINI_API_KEY", "dummy-gemini");
    setEnv("PA_WORKER_SANDBOX", "off");

    const worker = new HeadlessWorker({
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const controller = new AbortController();
    const receipt = await worker.execute(
      {
        taskId: "t-env-1",
        workerKind: "headless",
        goal: "Check env isolation",
        instructions: "print env keys",
        cwd: workdir,
        metadata: {
          command: process.execPath,
          args: [
            "-e",
            "console.log(JSON.stringify({ feishu: process.env.FEISHU_APP_SECRET ?? null, gemini: process.env.GEMINI_API_KEY ?? null }))",
          ],
        },
      },
      {
        taskId: "t-env-1",
        emitState: () => {},
        emitBlock: () => {},
        emitProgress: () => {},
        waitForResume: async () => undefined,
        askRouter: async () => "",
        onSteeringMessage: () => {},
        registerInspector: () => {},
        signal: controller.signal,
      },
    );

    expect(receipt.status).toBe("completed");
    expect(JSON.parse(receipt.verification.evidence)).toEqual({ feishu: null, gemini: null });
  });

  it("TernAgentWorker executeDirect strips channel secrets while keeping LLM keys", async () => {
    const workdir = createTempDir("pa-tern-env-");
    setEnv("FEISHU_APP_SECRET", "dummy-feishu");
    setEnv("GEMINI_API_KEY", "dummy-gemini");

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");

    const fakeSpawn = vi.fn(
      (_cmd: string, _args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
        capturedEnv = opts?.env;
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: vi.fn(() => true),
        });
        queueMicrotask(() => {
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 0, null);
        });
        return child;
      },
    );

    const worker = new TernAgentWorker({
      executionMode: "direct",
      spawnFn: fakeSpawn as unknown as typeof import("node:child_process").spawn,
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const controller = new AbortController();
    const receipt = await worker.execute(
      {
        taskId: "t-tern-env-1",
        workerKind: "herdr",
        goal: "Check direct env",
        instructions: "noop",
        cwd: workdir,
      },
      {
        taskId: "t-tern-env-1",
        emitState: () => {},
        emitBlock: () => {},
        emitProgress: () => {},
        waitForResume: async () => undefined,
        askRouter: async () => "",
        onSteeringMessage: () => {},
        registerInspector: () => {},
        signal: controller.signal,
      },
    );

    expect(receipt.status).toBe("completed");
    expect(capturedEnv).toBeDefined();
    expect(capturedEnv?.FEISHU_APP_SECRET).toBeUndefined();
    expect("FEISHU_APP_SECRET" in (capturedEnv ?? {})).toBe(false);
    expect(capturedEnv?.GEMINI_API_KEY).toBe("dummy-gemini");
  });
});
