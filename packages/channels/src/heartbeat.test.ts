import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LayeredCardSchema } from "@pa/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HEARTBEAT_MIN_INTERVAL_MS,
  HEARTBEAT_OK_TOKEN,
  HeartbeatRunner,
  hasActionableHeartbeatContent,
} from "./heartbeat.js";

describe("HeartbeatRunner", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-heartbeat-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("skips when HEARTBEAT.md is missing, empty, or comments-only without calling evaluate", async () => {
    const dir = makeTempDir();
    const missingPath = path.join(dir, "HEARTBEAT.md");
    const evaluate = vi.fn(async () => "should not run");

    const missingRunner = new HeartbeatRunner({
      heartbeatFilePath: missingPath,
      evaluate,
    });
    expect(await missingRunner.run()).toEqual({ status: "skipped", reason: "no_heartbeat_file" });

    const commentsOnly = [
      "# Heartbeat Checklist",
      "",
      "<!--",
      "  - Check CI status",
      "-->",
      "## Notes",
      "<!-- inline comment -->",
    ].join("\n");
    fs.writeFileSync(missingPath, commentsOnly, "utf8");
    expect(hasActionableHeartbeatContent(commentsOnly)).toBe(false);
    expect(await missingRunner.run()).toEqual({ status: "skipped", reason: "no_heartbeat_file" });

    expect(evaluate).not.toHaveBeenCalled();
  });

  it("stays silent on empty output or clean HEARTBEAT_OK token", async () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, "HEARTBEAT.md");
    fs.writeFileSync(filePath, "- Check overdue PRs\n", "utf8");

    let currentMs = 1_000_000;
    const outputs = ["", "   \n  ", HEARTBEAT_OK_TOKEN, `**${HEARTBEAT_OK_TOKEN}**.`];
    let idx = 0;

    const runner = new HeartbeatRunner({
      heartbeatFilePath: filePath,
      minIntervalMs: 0,
      now: () => currentMs,
      evaluate: async () => {
        const value = outputs[idx] ?? HEARTBEAT_OK_TOKEN;
        idx += 1;
        return value;
      },
    });

    for (let i = 0; i < outputs.length; i += 1) {
      currentMs += 1_000;
      expect(await runner.run()).toEqual({ status: "ok_silent" });
    }
  });

  it("returns a valid system LayeredCard when substantive alerts exist", async () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, "HEARTBEAT.md");
    fs.writeFileSync(filePath, "- Check CI pipeline\n", "utf8");

    const nowMs = Date.parse("2026-12-25T01:00:00.000Z");
    const runner = new HeartbeatRunner({
      heartbeatFilePath: filePath,
      now: () => nowMs,
      evaluate: async (md) => {
        expect(md).toContain("Check CI pipeline");
        return `${HEARTBEAT_OK_TOKEN}\n发现 2 个 CI 失败任务，需要关注`;
      },
    });

    const result = await runner.run();
    expect(result.status).toBe("alert");
    if (result.status !== "alert") {
      return;
    }

    expect(result.summary).toBe("发现 2 个 CI 失败任务，需要关注");
    const parsedCard = LayeredCardSchema.parse(result.card);
    expect(parsedCard.kind).toBe("system");
    expect(parsedCard.title).toBe("Nano Heartbeat 巡检提醒");
    expect(parsedCard.body).toBe("发现 2 个 CI 失败任务，需要关注");
    expect(parsedCard.actions).toEqual([]);
    expect(parsedCard.provenance).toEqual([]);
    expect(parsedCard.images).toEqual([]);
    expect(parsedCard.createdAt).toBe("2026-12-25T01:00:00.000Z");
  });

  it("enforces cooldown between runs", async () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, "HEARTBEAT.md");
    fs.writeFileSync(filePath, "- Check disk space\n", "utf8");

    let nowMs = 1_700_000_000_000;
    const evaluate = vi.fn(async () => HEARTBEAT_OK_TOKEN);
    const runner = new HeartbeatRunner({
      heartbeatFilePath: filePath,
      now: () => nowMs,
      evaluate,
    });

    expect(DEFAULT_HEARTBEAT_MIN_INTERVAL_MS).toBe(15 * 60 * 1000);
    expect(await runner.run()).toEqual({ status: "ok_silent" });

    // Within cooldown window
    nowMs += DEFAULT_HEARTBEAT_MIN_INTERVAL_MS - 1;
    expect(await runner.run()).toEqual({ status: "skipped", reason: "cooldown" });
    expect(evaluate).toHaveBeenCalledTimes(1);

    // At cooldown boundary
    nowMs += 1;
    expect(await runner.run()).toEqual({ status: "ok_silent" });
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it("skips overlapping executions with single-flight guard", async () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, "HEARTBEAT.md");
    fs.writeFileSync(filePath, "- Check inbox\n", "utf8");

    let releaseEval: (() => void) | undefined;
    const evaluate = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseEval = () => resolve("有 1 封高优先级邮件");
        }),
    );

    const runner = new HeartbeatRunner({
      heartbeatFilePath: filePath,
      minIntervalMs: 0,
      evaluate,
    });

    const firstPromise = runner.run();
    const overlapResult = await runner.run();
    expect(overlapResult).toEqual({ status: "skipped", reason: "already_running" });

    releaseEval?.();
    const firstResult = await firstPromise;
    expect(firstResult.status).toBe("alert");
    expect(evaluate).toHaveBeenCalledTimes(1);
  });
});
