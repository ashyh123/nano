import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkerInspectQuery } from "@pa/protocol";
import type { WorkerContext, WorkerInspectorFn } from "@pa/supervisor";
import { afterEach, describe, expect, it } from "vitest";
import { HeadlessWorker } from "./headless-worker.js";
import { DEFAULT_SPILL_THRESHOLD_BYTES, OutputCapture, truncateMiddle } from "./output-capture.js";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("truncateMiddle", () => {
  it("returns input unchanged when within char and byte bounds", () => {
    const text = "line-1\nline-2\nline-3";
    expect(truncateMiddle(text, 100)).toBe(text);
    expect(truncateMiddle(text, { maxChars: 100, maxBytes: 100 })).toBe(text);
  });

  it("preserves 60% head and 40% tail on line boundaries with exact omission summary", () => {
    const lines = Array.from(
      { length: 120 },
      (_, idx) => `row-${String(idx + 1).padStart(3, "0")}: payload-value`,
    );
    const full = lines.join("\n");
    const result = truncateMiddle(full, 400);

    expect(result.length).toBeLessThanOrEqual(400);
    expect(result).toContain("row-001: payload-value");
    expect(result).toContain("row-120: payload-value");
    expect(result).toMatch(/… \[omitted \d+ lines \/ \d+ chars; total 120 lines \/ \d+ chars\] …/);

    const markerIdx = result.indexOf("… [omitted ");
    const markerEnd = result.indexOf("] …") + 3;
    const headLen = markerIdx;
    const tailLen = result.length - markerEnd;
    // Head budget should remain larger than tail budget (roughly 60/40 split)
    expect(headLen).toBeGreaterThan(tailLen);
    expect(tailLen).toBeGreaterThan(0);
  });

  it("keeps UTF-8 multi-byte characters and surrogate pairs intact", () => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const emojiLine = `中文日志🚀🔥测试内容-${"甲乙丙🚀".repeat(12)}\n`;
    const full = emojiLine.repeat(40);

    const capped = truncateMiddle(full, { maxChars: 300, maxBytes: 420 });
    const rawBytes = Buffer.from(capped, "utf8");
    expect(capped.length).toBeLessThanOrEqual(300);
    expect(rawBytes.byteLength).toBeLessThanOrEqual(420);
    expect(decoder.decode(rawBytes)).toBe(capped);
    expect(capped).not.toContain("\uFFFD");
  });

  it("gracefully degrades when budget is smaller than the full omission marker", () => {
    const text = "HEAD_ABC_1234567890_MIDDLE_0987654321_TAIL_XYZ";
    const tiny = truncateMiddle(text, 20);
    expect(tiny.length).toBeLessThanOrEqual(20);
    expect(tiny).toContain("…");
    expect(tiny.startsWith("HEAD")).toBe(true);
    expect(tiny.endsWith("XYZ")).toBe(true);
  });
});

describe("OutputCapture", () => {
  it("stays purely in-memory without creating artifact files below 32KB threshold", () => {
    const artifactDir = path.join(makeTempDir("pa-capture-lazy-"), "nested-artifacts");
    const capture = new OutputCapture({
      taskId: "lazy-task-1",
      artifactDir,
      spillThresholdBytes: DEFAULT_SPILL_THRESHOLD_BYTES,
    });

    capture.append("first line\nsecond line\nthird line\n");
    const meta = capture.getMeta();
    expect(meta.spilled).toBe(false);
    expect(meta.artifactPath).toBeUndefined();
    expect(meta.totalLines).toBe(3);
    expect(meta.totalBytes).toBe(
      Buffer.byteLength("first line\nsecond line\nthird line\n", "utf8"),
    );
    expect(fs.existsSync(artifactDir)).toBe(false);
    capture.close();
  });

  it("lazily spills to disk past 32KB, preserves head+tail preview, and supports head/range/grep drilldown", () => {
    const artifactDir = makeTempDir("pa-capture-spill-");
    const capture = new OutputCapture({
      taskId: "spill/task:1",
      artifactDir,
      spillThresholdBytes: DEFAULT_SPILL_THRESHOLD_BYTES,
    });

    const totalLines = 1200;
    for (let i = 1; i <= totalLines; i += 1) {
      const marker =
        i === 1
          ? "HEAD_BOOT_BANNER"
          : i === 600
            ? "MIDDLE_CRITICAL_ERROR_TOKEN"
            : i === totalLines
              ? "TAIL_FINAL_EXIT_LINE"
              : `normal-log-payload-${"x".repeat(32)}`;
      capture.append(`line-${i}: ${marker}\n`);
    }

    const meta = capture.getMeta();
    expect(meta.spilled).toBe(true);
    expect(meta.artifactPath).toBeDefined();
    expect(meta.totalLines).toBe(totalLines);
    expect(meta.totalBytes).toBeGreaterThan(DEFAULT_SPILL_THRESHOLD_BYTES);
    expect(meta.artifactPath?.endsWith(".output.log")).toBe(true);
    expect(fs.existsSync(meta.artifactPath as string)).toBe(true);

    // Preview preserves head and tail with omission stats instead of dropping head
    const preview = capture.getPreview(800);
    expect(preview.length).toBeLessThanOrEqual(800);
    expect(preview).toContain("HEAD_BOOT_BANNER");
    expect(preview).toContain("TAIL_FINAL_EXIT_LINE");
    expect(preview).toMatch(
      /… \[omitted \d+ lines \/ \d+ chars; total 1200 lines \/ \d+ chars\] …/,
    );

    // Controlled drilldown against spilled file recovers head, range, grep, and tail
    const headRes = capture.inspect({ head: 2 });
    expect(headRes.text).toContain("line-1: HEAD_BOOT_BANNER");
    expect(headRes.text).toContain("line-2:");
    expect(headRes.meta?.mode).toBe("head");
    expect(headRes.meta?.totalLines).toBe(totalLines);

    const rangeRes = capture.inspect({ range: { startLine: 599, endLine: 601 } });
    expect(rangeRes.text).toContain("L600: line-600: MIDDLE_CRITICAL_ERROR_TOKEN");
    expect(rangeRes.meta?.mode).toBe("range");

    const grepRes = capture.inspect({ grep: "critical_error_token" });
    expect(grepRes.text).toContain("L600: line-600: MIDDLE_CRITICAL_ERROR_TOKEN");
    expect(grepRes.meta?.mode).toBe("grep");
    expect(grepRes.meta?.matchCount).toBe(1);

    const tailRes = capture.inspect({ tailLines: 2 });
    expect(tailRes.text).toContain(`line-${totalLines}: TAIL_FINAL_EXIT_LINE`);
    expect(tailRes.meta?.mode).toBe("tail");

    capture.close();
  });
});

describe("HeadlessWorker with OutputCapture", () => {
  it("spills >32KB command output to artifact, keeps head+tail in evidence, and supports inspector drilldown", async () => {
    const artifactDir = makeTempDir("pa-headless-spill-");
    let registeredInspector: WorkerInspectorFn | undefined;
    const controller = new AbortController();

    const ctx: WorkerContext = {
      taskId: "hl-big-output",
      emitState: () => {},
      emitBlock: () => {},
      emitProgress: () => {},
      waitForResume: async () => undefined,
      askRouter: async () => "",
      onSteeringMessage: () => {},
      registerInspector: (fn) => {
        registeredInspector = fn;
      },
      signal: controller.signal,
      artifactDir,
    };

    const worker = new HeadlessWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      artifactDir,
    });

    const script = [
      "console.log('HEAD_START_MARKER');",
      "for (let i = 2; i <= 900; i++) {",
      "  if (i === 450) console.log('MID_UNIQUE_NEEDLE_450');",
      "  else console.log('line-' + i + '-' + 'a'.repeat(45));",
      "}",
      "console.log('TAIL_END_MARKER');",
    ].join(" ");

    const receipt = await worker.execute(
      {
        taskId: "hl-big-output",
        workerKind: "headless",
        goal: "Generate >32KB stdout",
        instructions: "ignored",
        cwd: os.tmpdir(),
        metadata: {
          command: process.execPath,
          args: ["-e", script],
        },
      },
      ctx,
    );

    expect(receipt.status).toBe("completed");
    expect(receipt.verification.passed).toBe(true);
    expect(receipt.verification.evidence).toContain("HEAD_START_MARKER");
    expect(receipt.verification.evidence).toContain("TAIL_END_MARKER");
    expect(receipt.verification.evidence).toContain("omitted");

    const outputArtifact = receipt.artifacts.find((a) =>
      a.description.startsWith("worker_output:"),
    );
    expect(outputArtifact).toBeDefined();
    expect(outputArtifact?.location.startsWith(artifactDir)).toBe(true);
    expect(fs.existsSync(outputArtifact?.location as string)).toBe(true);

    // Inspector supports both legacy tail call and structured drilldown queries
    expect(registeredInspector).toBeDefined();
    const legacyTail = await registeredInspector?.(1);
    expect(typeof legacyTail).toBe("string");
    expect(legacyTail).toBe("TAIL_END_MARKER");

    const grepQuery: WorkerInspectQuery = { grep: "MID_UNIQUE_NEEDLE_450" };
    const grepRes = await registeredInspector?.(30, grepQuery);
    expect(typeof grepRes).toBe("object");
    if (grepRes && typeof grepRes === "object") {
      expect(grepRes.text).toContain("L450: MID_UNIQUE_NEEDLE_450");
      expect(grepRes.meta?.matchCount).toBe(1);
    }
  });

  it("preserves full output in evidence without middle omission when output stays below 32KB spill threshold", async () => {
    const artifactDir = makeTempDir("pa-headless-full-");
    const controller = new AbortController();

    const ctx: WorkerContext = {
      taskId: "hl-medium-report",
      emitState: () => {},
      emitBlock: () => {},
      emitProgress: () => {},
      waitForResume: async () => undefined,
      askRouter: async () => "",
      onSteeringMessage: () => {},
      registerInspector: () => {},
      signal: controller.signal,
      artifactDir,
    };

    const worker = new HeadlessWorker({
      exec: async () => ({ exitCode: 0, stdout: "false\n", stderr: "" }),
      artifactDir,
    });

    const script = [
      "console.log('SECTION_1_START');",
      "for (let i = 2; i <= 80; i++) {",
      "  if (i === 40) console.log('SECTION_MIDDLE_KEY_FINDING');",
      "  else console.log('summary-line-' + i + '-' + 'x'.repeat(60));",
      "}",
      "console.log('SECTION_FINAL_CONCLUSION');",
    ].join(" ");

    const receipt = await worker.execute(
      {
        taskId: "hl-medium-report",
        workerKind: "headless",
        goal: "Generate ~6KB report stdout",
        instructions: "ignored",
        cwd: os.tmpdir(),
        metadata: {
          command: process.execPath,
          args: ["-e", script],
        },
      },
      ctx,
    );

    expect(receipt.status).toBe("completed");
    expect(receipt.verification.passed).toBe(true);
    expect(receipt.verification.evidence.length).toBeGreaterThan(4000);
    expect(receipt.verification.evidence).toContain("SECTION_1_START");
    expect(receipt.verification.evidence).toContain("SECTION_MIDDLE_KEY_FINDING");
    expect(receipt.verification.evidence).toContain("SECTION_FINAL_CONCLUSION");
    expect(receipt.verification.evidence).not.toContain("omitted");
    expect(
      receipt.artifacts.find((a) => a.description.startsWith("worker_output:")),
    ).toBeUndefined();
  });
});
