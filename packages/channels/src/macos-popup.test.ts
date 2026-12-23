import { describe, expect, it, vi } from "vitest";
import { type ExecFileLike, MacOsPopupRunner, parseOsascriptDialogResult } from "./macos-popup.js";

function createMockExecFile(
  impl?: (...args: Parameters<ExecFileLike>) => ReturnType<ExecFileLike>,
) {
  return vi.fn<ExecFileLike>(
    impl ?? (async () => ({ stdout: "button returned:知道了\n", stderr: "" })),
  );
}

describe("parseOsascriptDialogResult", () => {
  it("parses dismissed button click", () => {
    expect(
      parseOsascriptDialogResult("button returned:知道了\n", "延后 5 分钟", "知道了", 5),
    ).toEqual({
      shown: true,
      action: "dismissed",
      buttonClicked: "知道了",
    });
  });

  it("parses snoozed button click with snoozeMinutes", () => {
    expect(
      parseOsascriptDialogResult("button returned:延后 10 分钟\n", "延后 10 分钟", "知道了", 10),
    ).toEqual({
      shown: true,
      action: "snoozed",
      buttonClicked: "延后 10 分钟",
      snoozeMinutes: 10,
    });
  });

  it("parses gave up timeout", () => {
    expect(parseOsascriptDialogResult("gave up:true\n", "延后 5 分钟", "知道了", 5)).toEqual({
      shown: true,
      action: "timed_out",
    });
  });

  it("returns failed on empty or unexpected output", () => {
    expect(parseOsascriptDialogResult("   ", "延后 5 分钟", "知道了", 5)).toEqual({
      shown: false,
      action: "failed",
      error: "Empty dialog output",
    });
    expect(parseOsascriptDialogResult("unexpected", "延后 5 分钟", "知道了", 5)).toEqual({
      shown: false,
      action: "failed",
      error: "Unexpected dialog output: unexpected",
    });
  });
});

describe("MacOsPopupRunner", () => {
  it("handles dismissed button click on popup delivery", async () => {
    const execFile = createMockExecFile(async (file) => {
      if (file === "afplay") {
        return { stdout: "", stderr: "" };
      }
      return { stdout: "button returned:知道了\n", stderr: "" };
    });
    const runner = new MacOsPopupRunner({ platform: "darwin", execFile });

    const result = await runner.show({ title: "提醒", message: "站起来喝水" });

    expect(result).toEqual({
      shown: true,
      action: "dismissed",
      buttonClicked: "知道了",
    });
    expect(execFile).toHaveBeenCalledWith(
      "afplay",
      ["/System/Library/Sounds/Glass.aiff"],
      undefined,
    );
    expect(execFile).toHaveBeenCalledWith(
      "osascript",
      [
        "-e",
        expect.stringContaining("on run argv"),
        "提醒",
        "站起来喝水",
        "延后 5 分钟",
        "知道了",
        "120",
      ],
      undefined,
    );
  });

  it("handles snoozed button click and clamps snoozeMinutes and timeoutSeconds", async () => {
    const execFile = createMockExecFile(async (file) => {
      if (file === "afplay") {
        return { stdout: "", stderr: "" };
      }
      return { stdout: "button returned:延后 1440 分钟\n", stderr: "" };
    });
    const runner = new MacOsPopupRunner({ platform: "darwin", execFile });

    const result = await runner.show({
      title: "长延后",
      message: "测试上限",
      snoozeMinutes: 9999,
      timeoutSeconds: 0,
    });

    expect(result).toEqual({
      shown: true,
      action: "snoozed",
      buttonClicked: "延后 1440 分钟",
      snoozeMinutes: 1440,
    });
    const osascriptCall = execFile.mock.calls.find(([file]) => file === "osascript");
    expect(osascriptCall?.[1].slice(2)).toEqual([
      "长延后",
      "测试上限",
      "延后 1440 分钟",
      "知道了",
      "1",
    ]);
  });

  it("handles timed out dialog (gave up:true)", async () => {
    const execFile = createMockExecFile(async (file) => {
      if (file === "afplay") {
        return { stdout: "", stderr: "" };
      }
      return { stdout: "gave up:true\n", stderr: "" };
    });
    const runner = new MacOsPopupRunner({ platform: "darwin", execFile });

    const result = await runner.show({
      title: "超时测试",
      message: "无人响应",
      timeoutSeconds: 999999,
    });

    expect(result).toEqual({ shown: true, action: "timed_out" });
    const osascriptCall = execFile.mock.calls.find(([file]) => file === "osascript");
    expect(osascriptCall?.[1][6]).toBe("86400");
  });

  it("treats user cancel (-128 / User canceled) as dismissed", async () => {
    const execByCode = createMockExecFile(async (file) => {
      if (file === "afplay") {
        return { stdout: "", stderr: "" };
      }
      const err = Object.assign(new Error("Command failed"), { code: -128 });
      throw err;
    });
    const runnerByCode = new MacOsPopupRunner({ platform: "darwin", execFile: execByCode });
    await expect(runnerByCode.show({ title: "T", message: "M" })).resolves.toEqual({
      shown: true,
      action: "dismissed",
      buttonClicked: "cancel",
    });

    const execByMsg = createMockExecFile(async (file) => {
      if (file === "afplay") {
        return { stdout: "", stderr: "" };
      }
      throw new Error("execution error: User canceled. (-128)");
    });
    const runnerByMsg = new MacOsPopupRunner({ platform: "darwin", execFile: execByMsg });
    await expect(runnerByMsg.show({ title: "T", message: "M" })).resolves.toEqual({
      shown: true,
      action: "dismissed",
      buttonClicked: "cancel",
    });
  });

  it("supports notification delivery with and without sound", async () => {
    const execFile = createMockExecFile(async () => ({ stdout: "", stderr: "" }));
    const runner = new MacOsPopupRunner({ platform: "darwin", execFile });

    const withSound = await runner.show({
      title: "通知标题",
      message: "通知内容",
      delivery: "notification",
      sound: "Ping",
    });
    expect(withSound).toEqual({ shown: true, action: "notified" });
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile).toHaveBeenNthCalledWith(
      1,
      "osascript",
      ["-e", expect.stringContaining("display notification"), "通知标题", "通知内容", "Ping"],
      undefined,
    );

    const withoutSound = await runner.show({
      title: "静音通知",
      message: "没有声音",
      delivery: "notification",
      sound: "",
    });
    expect(withoutSound).toEqual({ shown: true, action: "notified" });
    expect(execFile).toHaveBeenNthCalledWith(
      2,
      "osascript",
      ["-e", expect.stringContaining("display notification"), "静音通知", "没有声音", ""],
      undefined,
    );
  });

  it("supports both delivery and keeps notification failure non-fatal", async () => {
    const execFile = createMockExecFile(async (_file, args) => {
      const script = args[1] ?? "";
      if (script.includes("display notification")) {
        throw new Error("notification center unavailable");
      }
      return { stdout: "button returned:延后 5 分钟\n", stderr: "" };
    });
    const runner = new MacOsPopupRunner({ platform: "darwin", execFile });

    const result = await runner.show({
      title: "双通道",
      message: "通知失败也不阻塞弹窗",
      delivery: "both",
    });

    expect(result).toEqual({
      shown: true,
      action: "snoozed",
      buttonClicked: "延后 5 分钟",
      snoozeMinutes: 5,
    });
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(execFile.mock.calls[0]?.[1][1]).toContain("display notification");
    expect(execFile.mock.calls[1]?.[1][1]).toContain("display dialog");
  });

  it("keeps quotes, backslashes, newlines, and AppleScript injection strings strictly in argv", async () => {
    const maliciousTitle = 'Alert" & (do shell script "id") & "';
    const maliciousMessage = 'line1\n"line2"\\$(whoami)`rm -rf /`';
    const execFile = createMockExecFile(async (file) => {
      if (file === "afplay") {
        return { stdout: "", stderr: "" };
      }
      return { stdout: "button returned:知道了\n", stderr: "" };
    });
    const runner = new MacOsPopupRunner({ platform: "darwin", execFile });

    await runner.show({
      title: maliciousTitle,
      message: maliciousMessage,
      delivery: "both",
    });

    for (const [file, args] of execFile.mock.calls) {
      expect(file).toBe("osascript");
      const script = args[1] ?? "";
      expect(script).toContain("on run argv");
      expect(script).not.toContain(maliciousTitle);
      expect(script).not.toContain(maliciousMessage);
      expect(script).not.toContain("do shell script");
      expect(script).not.toContain("whoami");
      expect(args[2]).toBe(maliciousTitle);
      expect(args[3]).toBe(maliciousMessage);
    }
  });

  it("rejects/sanitizes invalid sound names including path traversal", async () => {
    const execFile = createMockExecFile(async () => ({
      stdout: "button returned:知道了\n",
      stderr: "",
    }));
    const runner = new MacOsPopupRunner({ platform: "darwin", execFile });

    await runner.show({
      title: "Sound test",
      message: "Traversal",
      sound: "../../etc/passwd",
      delivery: "popup",
    });
    expect(execFile.mock.calls.some(([file]) => file === "afplay")).toBe(false);

    await runner.show({
      title: "Sound test",
      message: "Injection",
      sound: 'Glass" & beep 5',
      delivery: "notification",
    });
    const notifCall = execFile.mock.calls.find(
      ([file, args]) => file === "osascript" && (args[1] ?? "").includes("display notification"),
    );
    expect(notifCall?.[1][4]).toBe("");
  });

  it("treats missing or failed afplay as non-fatal", async () => {
    const execFile = createMockExecFile(async (file) => {
      if (file === "afplay") {
        throw new Error("ENOENT: afplay not found");
      }
      return { stdout: "button returned:知道了\n", stderr: "" };
    });
    const runner = new MacOsPopupRunner({ platform: "darwin", execFile });

    const result = await runner.show({
      title: "Audio failure",
      message: "Popup should still succeed",
      sound: "Glass",
    });

    expect(result).toEqual({
      shown: true,
      action: "dismissed",
      buttonClicked: "知道了",
    });
    expect(execFile.mock.calls.some(([file]) => file === "afplay")).toBe(true);
  });

  it("handles already aborted and mid-dialog aborted AbortSignal", async () => {
    const execFile = createMockExecFile();
    const runner = new MacOsPopupRunner({ platform: "darwin", execFile });

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(runner.show({ title: "T", message: "M" }, alreadyAborted.signal)).resolves.toEqual(
      {
        shown: false,
        action: "failed",
        error: "Popup aborted",
      },
    );
    expect(execFile).not.toHaveBeenCalled();

    const midController = new AbortController();
    const abortingExec = createMockExecFile(async (file, _args, options) => {
      if (file === "afplay") {
        return { stdout: "", stderr: "" };
      }
      return new Promise((_, reject) => {
        options?.signal?.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    const midRunner = new MacOsPopupRunner({ platform: "darwin", execFile: abortingExec });
    const promise = midRunner.show({ title: "T", message: "M" }, midController.signal);
    midController.abort();

    await expect(promise).resolves.toEqual({
      shown: false,
      action: "failed",
      error: "Popup aborted",
    });
  });

  it("falls back gracefully on non-darwin platforms without invoking execFile", async () => {
    const execFile = createMockExecFile();
    const runner = new MacOsPopupRunner({ platform: "linux", execFile });

    const result = await runner.show({ title: "Linux", message: "No osascript" });

    expect(result).toEqual({
      shown: false,
      action: "failed",
      error: "macOS popup unavailable on platform: linux",
    });
    expect(execFile).not.toHaveBeenCalled();
  });

  it("returns failed result on unexpected runtime errors", async () => {
    const execFile = createMockExecFile(async (file) => {
      if (file === "afplay") {
        return { stdout: "", stderr: "" };
      }
      throw new Error("osascript crashed");
    });
    const runner = new MacOsPopupRunner({ platform: "darwin", execFile });

    await expect(runner.show({ title: "Err", message: "Boom" })).resolves.toEqual({
      shown: false,
      action: "failed",
      error: "osascript crashed",
    });
  });
});
