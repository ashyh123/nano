import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import type { WorkerContext } from "@pa/supervisor";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultPiSessionRunner, type PiSessionRunInput, PiWorker } from "./pi-worker.js";

const piMocks = vi.hoisted(() => ({
  createAgentSessionImpl: undefined as ((...args: unknown[]) => Promise<unknown>) | undefined,
  stubResourceLoader: true,
}));

vi.mock("@mariozechner/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mariozechner/pi-coding-agent")>();
  return {
    ...actual,
    createAgentSession: (...args: unknown[]) => {
      if (piMocks.createAgentSessionImpl) {
        return piMocks.createAgentSessionImpl(...args);
      }
      return actual.createAgentSession(...(args as Parameters<typeof actual.createAgentSession>));
    },
    DefaultResourceLoader: class MockableResourceLoader extends actual.DefaultResourceLoader {
      override async reload(): Promise<void> {
        if (piMocks.stubResourceLoader) {
          return;
        }
        return super.reload();
      }
    },
  };
});

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createPersistedSessionFile(cwd: string, sessionDir: string): string {
  fs.mkdirSync(sessionDir, { recursive: true });
  const sm = SessionManager.create(cwd, sessionDir);
  sm.appendMessage({
    role: "user",
    content: [{ type: "text", text: "Initial task before crash" }],
    timestamp: Date.now(),
  });
  // SessionManager flushes to disk on the first assistant message.
  sm.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Working on initial task" }],
    api: "openai-responses",
    provider: "openai",
    model: "test-model",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  });
  const filePath = sm.getSessionFile();
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error("Expected SessionManager.create + appendMessage to persist a session file");
  }
  return filePath;
}

function makeStubSession(capturedPrompts: string[]) {
  return {
    session: {
      sessionId: "sid-resume-1",
      sessionFile: undefined,
      subscribe: () => () => {},
      prompt: async (text: string) => {
        capturedPrompts.push(text);
      },
      getLastAssistantText: () => "Recovered cleanly",
      dispose: () => {},
    },
  };
}

function makeCtx(taskId: string, worktreePath: string): WorkerContext {
  const controller = new AbortController();
  return {
    taskId,
    worktreePath,
    emitState: () => {},
    emitBlock: () => {},
    emitProgress: () => {},
    waitForResume: async () => undefined,
    askRouter: async () => "",
    onSteeringMessage: () => {},
    registerInspector: () => {},
    signal: controller.signal,
  };
}

describe("Pi durable resume & recovery notice", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    piMocks.createAgentSessionImpl = undefined;
  });

  it("opens an existing resumeSessionFile via SessionManager.open and fires onSessionFileReady", async () => {
    const tmpRoot = makeTmpDir("pa-pi-durable-open-");
    const sessionDir = path.join(tmpRoot, "sessions");
    try {
      const existingFile = createPersistedSessionFile(tmpRoot, sessionDir);
      const openSpy = vi.spyOn(SessionManager, "open");
      const createSpy = vi.spyOn(SessionManager, "create");
      const inMemorySpy = vi.spyOn(SessionManager, "inMemory");
      const capturedPrompts: string[] = [];
      const readyFiles: string[] = [];

      piMocks.createAgentSessionImpl = async () => makeStubSession(capturedPrompts);

      const out = await defaultPiSessionRunner({
        taskId: "pi-resume-1",
        cwd: tmpRoot,
        prompt: "Continue the task",
        systemPromptGuidance: "GUIDANCE",
        sessionDir,
        resumeSessionFile: existingFile,
        onSessionFileReady: (file) => readyFiles.push(file),
        maxSubmitResultReminders: 0,
      });

      expect(out.ok).toBe(true);
      expect(openSpy).toHaveBeenCalledWith(existingFile, sessionDir);
      expect(createSpy).not.toHaveBeenCalled();
      expect(inMemorySpy).not.toHaveBeenCalled();
      expect(readyFiles).toEqual([existingFile]);
      expect(capturedPrompts).toEqual(["GUIDANCE\n\nContinue the task"]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("falls back to SessionManager.create when resumeSessionFile is absent and fires onSessionFileReady", async () => {
    const tmpRoot = makeTmpDir("pa-pi-durable-fallback-");
    const sessionDir = path.join(tmpRoot, "sessions");
    const missingFile = path.join(sessionDir, "does-not-exist.jsonl");
    try {
      const openSpy = vi.spyOn(SessionManager, "open");
      const createSpy = vi.spyOn(SessionManager, "create");
      const inMemorySpy = vi.spyOn(SessionManager, "inMemory");
      const capturedPrompts: string[] = [];
      const readyFiles: string[] = [];

      piMocks.createAgentSessionImpl = async () => makeStubSession(capturedPrompts);

      const out = await defaultPiSessionRunner({
        taskId: "pi-fallback-1",
        cwd: tmpRoot,
        prompt: "Start fresh",
        systemPromptGuidance: "GUIDANCE",
        sessionDir,
        resumeSessionFile: missingFile,
        onSessionFileReady: (file) => readyFiles.push(file),
        maxSubmitResultReminders: 0,
      });

      expect(out.ok).toBe(true);
      expect(openSpy).not.toHaveBeenCalled();
      expect(createSpy).toHaveBeenCalledWith(tmpRoot, sessionDir);
      expect(inMemorySpy).not.toHaveBeenCalled();
      expect(readyFiles).toHaveLength(1);
      expect(readyFiles[0]).toContain(sessionDir);
      expect(readyFiles[0]?.endsWith(".jsonl")).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("falls back to SessionManager.inMemory when resumeSessionFile is absent and no sessionDir is set", async () => {
    const tmpRoot = makeTmpDir("pa-pi-durable-inmem-");
    try {
      const openSpy = vi.spyOn(SessionManager, "open");
      const createSpy = vi.spyOn(SessionManager, "create");
      const inMemorySpy = vi.spyOn(SessionManager, "inMemory");
      const readyFiles: string[] = [];

      piMocks.createAgentSessionImpl = async () => makeStubSession([]);

      const out = await defaultPiSessionRunner({
        taskId: "pi-inmem-1",
        cwd: tmpRoot,
        prompt: "Ephemeral run",
        systemPromptGuidance: "GUIDANCE",
        resumeSessionFile: path.join(tmpRoot, "missing.jsonl"),
        onSessionFileReady: (file) => readyFiles.push(file),
        maxSubmitResultReminders: 0,
      });

      expect(out.ok).toBe(true);
      expect(openSpy).not.toHaveBeenCalled();
      expect(createSpy).not.toHaveBeenCalled();
      expect(inMemorySpy).toHaveBeenCalled();
      expect(readyFiles).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("prepends [NanoDurable Recovery Notice] when interruptedToolNotice is provided", async () => {
    const tmpRoot = makeTmpDir("pa-pi-durable-notice-");
    try {
      const capturedPrompts: string[] = [];
      piMocks.createAgentSessionImpl = async () => makeStubSession(capturedPrompts);

      await defaultPiSessionRunner({
        taskId: "pi-notice-1",
        cwd: tmpRoot,
        prompt: "Resume deployment check",
        systemPromptGuidance: "GUIDANCE",
        interruptedToolNotice: "bash: pnpm deploy --prod (callId=tc-7)",
        maxSubmitResultReminders: 0,
      });

      expect(capturedPrompts).toHaveLength(1);
      const sent = capturedPrompts[0] ?? "";
      expect(sent.startsWith("GUIDANCE\n\n[NanoDurable Recovery Notice]\n")).toBe(true);
      expect(sent).toContain("bash: pnpm deploy --prod (callId=tc-7)");
      expect(sent).toContain("MUST inspect");
      expect(sent).toContain("blindly repeating");
      expect(sent.endsWith("\n\nResume deployment check")).toBe(true);

      capturedPrompts.length = 0;
      await defaultPiSessionRunner({
        taskId: "pi-notice-blank",
        cwd: tmpRoot,
        prompt: "Normal run",
        systemPromptGuidance: "GUIDANCE",
        interruptedToolNotice: "   \n  ",
        maxSubmitResultReminders: 0,
      });

      expect(capturedPrompts).toEqual(["GUIDANCE\n\nNormal run"]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("PiWorker forwards metadata resumeSessionFile, interruptedToolNotice, and onSessionFileReady", async () => {
    let capturedInput: PiSessionRunInput | undefined;
    const readyEvents: Array<{ taskId: string; sessionFile: string }> = [];

    const worker = new PiWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      onSessionFileReady: (taskId, sessionFile) => {
        readyEvents.push({ taskId, sessionFile });
      },
      sessionRunner: async (input) => {
        capturedInput = input;
        input.onSessionFileReady?.("/tmp/sessions/resumed-42.jsonl");
        return {
          ok: true,
          summary: "Resumed and completed",
          outputText: "Done",
        };
      },
    });

    const receipt = await worker.execute(
      {
        taskId: "pi-meta-42",
        workerKind: "pi",
        goal: "Resume crashed task",
        instructions: "Check state first",
        metadata: {
          resumeSessionFile: "  /tmp/sessions/resumed-42.jsonl  ",
          interruptedToolNotice: "edit: src/index.ts",
        },
      },
      makeCtx("pi-meta-42", "/tmp/wt-42"),
    );

    expect(receipt.status).toBe("completed");
    expect(capturedInput?.resumeSessionFile).toBe("/tmp/sessions/resumed-42.jsonl");
    expect(capturedInput?.interruptedToolNotice).toBe("edit: src/index.ts");
    expect(readyEvents).toEqual([
      { taskId: "pi-meta-42", sessionFile: "/tmp/sessions/resumed-42.jsonl" },
    ]);
  });
});
