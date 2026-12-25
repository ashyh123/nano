import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SHADOW_DISPLAY_BOUNDS,
  type ShadowDisplayBounds,
  type ShadowDisplayHelperRunner,
  ShadowDisplayManager,
} from "./shadow-display.js";

function createMockRunner(
  overrides: Partial<ShadowDisplayHelperRunner> = {},
): ShadowDisplayHelperRunner {
  return {
    probe: vi.fn(async () => ({ available: true, reason: "ok" })),
    create: vi.fn(async (bounds: ShadowDisplayBounds) => ({
      displayId: 42,
      bounds: { ...bounds },
    })),
    destroy: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("ShadowDisplayManager", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("defaults to mode 'off' when PA_SHADOW_DISPLAY is unset", async () => {
    const runner = createMockRunner();
    const manager = new ShadowDisplayManager({
      platform: "darwin",
      env: {},
      runner,
    });

    expect(manager.getStatus()).toEqual({
      mode: "off",
      active: false,
      peeking: false,
      reason: "disabled",
    });

    const ensured = await manager.ensureDisplay();
    expect(ensured).toEqual({
      mode: "off",
      active: false,
      peeking: false,
      reason: "disabled",
    });
    expect(runner.probe).not.toHaveBeenCalled();
    expect(runner.create).not.toHaveBeenCalled();
  });

  it("stays disabled when PA_SHADOW_DISPLAY is not '1'", async () => {
    const runner = createMockRunner();
    const manager = new ShadowDisplayManager({
      platform: "darwin",
      env: { PA_SHADOW_DISPLAY: "0" },
      runner,
    });

    expect(await manager.ensureDisplay()).toEqual({
      mode: "off",
      active: false,
      peeking: false,
      reason: "disabled",
    });
    expect(runner.create).not.toHaveBeenCalled();
  });

  it("explicit enabled: false overrides PA_SHADOW_DISPLAY=1", async () => {
    const runner = createMockRunner();
    const manager = new ShadowDisplayManager({
      enabled: false,
      platform: "darwin",
      env: { PA_SHADOW_DISPLAY: "1" },
      runner,
    });

    expect(await manager.ensureDisplay()).toEqual({
      mode: "off",
      active: false,
      peeking: false,
      reason: "disabled",
    });
    expect(runner.create).not.toHaveBeenCalled();
  });

  it("returns unavailable on non-darwin platforms without invoking runner", async () => {
    const runner = createMockRunner();
    const manager = new ShadowDisplayManager({
      platform: "linux",
      env: { PA_SHADOW_DISPLAY: "1" },
      runner,
    });

    expect(await manager.probeAvailability()).toEqual({
      available: false,
      reason: "non_darwin",
    });

    expect(await manager.ensureDisplay()).toEqual({
      mode: "unavailable",
      active: false,
      peeking: false,
      reason: "non_darwin",
    });
    expect(runner.probe).not.toHaveBeenCalled();
    expect(runner.create).not.toHaveBeenCalled();
  });

  it("probes helper script existence and returns helper_not_wired when no runner is injected", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pa-shadow-display-"));
    tempDirs.push(dir);
    const scriptPath = join(dir, "shadow-display.swift");
    await writeFile(scriptPath, "// scaffold\n", "utf8");

    const presentManager = new ShadowDisplayManager({
      enabled: true,
      platform: "darwin",
      helperScriptPath: scriptPath,
    });

    expect(await presentManager.probeAvailability()).toEqual({
      available: true,
      reason: "helper_script_present",
    });
    expect(await presentManager.ensureDisplay()).toEqual({
      mode: "unavailable",
      active: false,
      peeking: false,
      reason: "helper_not_wired",
    });

    const missingManager = new ShadowDisplayManager({
      enabled: true,
      platform: "darwin",
      helperScriptPath: join(dir, "does-not-exist.swift"),
    });

    expect(await missingManager.probeAvailability()).toEqual({
      available: false,
      reason: "helper_script_missing",
    });
    expect(await missingManager.ensureDisplay()).toEqual({
      mode: "unavailable",
      active: false,
      peeking: false,
      reason: "helper_script_missing",
    });
  });

  it("runs full lifecycle with mock runner: probe -> ensureDisplay -> idempotent ensure -> setPeeking -> release", async () => {
    const runner = createMockRunner();
    const manager = new ShadowDisplayManager({
      platform: "darwin",
      env: { PA_SHADOW_DISPLAY: "1" },
      runner,
    });

    const availability = await manager.probeAvailability();
    expect(availability).toEqual({ available: true, reason: "ok" });
    expect(runner.probe).toHaveBeenCalledTimes(1);

    const first = await manager.ensureDisplay();
    expect(first).toEqual({
      mode: "virtual",
      active: true,
      displayId: 42,
      bounds: DEFAULT_SHADOW_DISPLAY_BOUNDS,
      peeking: false,
    });
    expect(runner.create).toHaveBeenCalledTimes(1);
    expect(runner.create).toHaveBeenCalledWith({ width: 1920, height: 1080, scale: 2 });

    // Mutating returned status must not mutate internal manager state.
    if (first.bounds) {
      first.bounds.width = 9999;
    }
    first.peeking = true;
    expect(manager.getStatus().bounds?.width).toBe(1920);
    expect(manager.getStatus().peeking).toBe(false);

    // Second ensureDisplay call is idempotent.
    const second = await manager.ensureDisplay({ width: 1280, height: 720, scale: 1 });
    expect(second).toEqual({
      mode: "virtual",
      active: true,
      displayId: 42,
      bounds: { width: 1920, height: 1080, scale: 2 },
      peeking: false,
    });
    expect(runner.create).toHaveBeenCalledTimes(1);

    expect(manager.setPeeking(true)).toEqual({
      mode: "virtual",
      active: true,
      displayId: 42,
      bounds: { width: 1920, height: 1080, scale: 2 },
      peeking: true,
    });

    expect(manager.setPeeking(false)).toEqual({
      mode: "virtual",
      active: true,
      displayId: 42,
      bounds: { width: 1920, height: 1080, scale: 2 },
      peeking: false,
    });

    await manager.release();
    expect(runner.destroy).toHaveBeenCalledTimes(1);
    expect(runner.destroy).toHaveBeenCalledWith(42);
    expect(manager.getStatus()).toEqual({
      mode: "off",
      active: false,
      peeking: false,
    });

    // Releasing again is a safe no-op.
    await manager.release();
    expect(runner.destroy).toHaveBeenCalledTimes(1);
  });

  it("gracefully degrades to mode 'unavailable' on probe or create errors", async () => {
    const probeErrorRunner = createMockRunner({
      probe: vi.fn(async () => {
        throw new Error("cg_probe_failed");
      }),
    });
    const probeManager = new ShadowDisplayManager({
      enabled: true,
      platform: "darwin",
      runner: probeErrorRunner,
    });
    expect(await probeManager.ensureDisplay()).toEqual({
      mode: "unavailable",
      active: false,
      peeking: false,
      reason: "cg_probe_failed",
    });

    const createErrorRunner = createMockRunner({
      create: vi.fn(async () => {
        throw new Error("cg_create_denied");
      }),
    });
    const createManager = new ShadowDisplayManager({
      enabled: true,
      platform: "darwin",
      runner: createErrorRunner,
    });
    expect(await createManager.ensureDisplay()).toEqual({
      mode: "unavailable",
      active: false,
      peeking: false,
      reason: "cg_create_denied",
    });
    expect(createManager.getStatus().active).toBe(false);
  });

  it("degrades to unavailable and clears active state if destroy fails during release", async () => {
    const runner = createMockRunner({
      destroy: vi.fn(async () => {
        throw new Error("destroy_failed");
      }),
    });
    const manager = new ShadowDisplayManager({
      enabled: true,
      platform: "darwin",
      runner,
    });

    await manager.ensureDisplay();
    expect(manager.getStatus().active).toBe(true);

    await manager.release();
    expect(manager.getStatus()).toEqual({
      mode: "unavailable",
      active: false,
      peeking: false,
      reason: "destroy_failed",
    });
  });

  it("rejects invalid bounds cleanly without calling runner.create", async () => {
    const runner = createMockRunner();
    const manager = new ShadowDisplayManager({
      enabled: true,
      platform: "darwin",
      runner,
    });

    const status = await manager.ensureDisplay({ width: 0, height: 1080, scale: 2 });
    expect(status).toEqual({
      mode: "unavailable",
      active: false,
      peeking: false,
      reason: "invalid_bounds",
    });
    expect(runner.create).not.toHaveBeenCalled();
  });
});
