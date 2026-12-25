import { EventEmitter } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "@pa/memory";
import type { ExecutionModePreset } from "@pa/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { buildMissionSnapshot } from "./daemon.js";
import { renderMissionControlHtml } from "./mission-control-html.js";
import { SednaWebhookServer } from "./webhook-server.js";

function extractInlineScript(html: string): string {
  const match = /<script>([\s\S]*?)<\/script>/i.exec(html);
  if (!match?.[1]) {
    throw new Error("Expected inline <script> block in mission control HTML");
  }
  return match[1];
}

async function dispatchSyntheticRequest(
  server: SednaWebhookServer,
  opts: {
    method: string;
    url: string;
    remoteAddress?: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; body: string }> {
  const httpServer = (server as unknown as { server: http.Server }).server;
  const req = new EventEmitter() as http.IncomingMessage;
  req.method = opts.method;
  req.url = opts.url;
  req.headers = opts.headers ?? {};
  (req as unknown as { socket: { remoteAddress?: string } }).socket = {
    remoteAddress: opts.remoteAddress,
  };
  req.resume = () => req;

  return await new Promise((resolve) => {
    let status = 200;
    const chunks: Buffer[] = [];
    const mockRes = Object.assign(new EventEmitter(), {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(code: number) {
        status = code;
        mockRes.headersSent = true;
        return mockRes;
      },
      write(chunk: string | Buffer) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        mockRes.writableEnded = true;
        mockRes.emit("close");
        resolve({ status, body: Buffer.concat(chunks).toString("utf8") });
        return mockRes;
      },
    });
    httpServer.emit("request", req, mockRes as unknown as http.ServerResponse);
    queueMicrotask(() => {
      if (opts.body !== undefined) {
        req.emit("data", Buffer.from(opts.body, "utf8"));
      }
      req.emit("end");
    });
  });
}

describe("Phase 2 Mission Control wiring", () => {
  const secret = "test-phase2-secret";
  const servers: SednaWebhookServer[] = [];
  const tmpDirs: string[] = [];
  const stores: MemoryStore[] = [];

  function createStore(): MemoryStore {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-phase2-mission-"));
    tmpDirs.push(dir);
    const store = new MemoryStore({
      dbPath: path.join(dir, "memory.db"),
      l0Dir: path.join(dir, "l0"),
      itemsDir: path.join(dir, "items"),
    });
    stores.push(store);
    return store;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
    while (stores.length > 0) {
      stores.pop()?.close();
    }
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("GET /api/mission/snapshot returns executionMode, bounded items, and strictly aggregate-only vault stats", async () => {
    const memory = createStore();
    memory.items.setExecutionMode("ultimate");
    memory.items.upsertItem({
      slug: "nano-v3",
      title: "Nano V3 Mission",
      goal: "Ship mission control wiring",
      status: "in_progress",
      contextMd: "Key decision: keep context <= 2KB.",
    });
    for (let i = 1; i <= 7; i++) {
      memory.items.addMaterial("nano-v3", {
        location: `/docs/ref-${i}.md`,
        description: `Material ${i}`,
      });
      memory.items.recordDelivery("nano-v3", {
        location: `/out/artifact-${i}.md`,
        description: `Delivery ${i}`,
        taskId: `task-${i}`,
      });
    }

    const secretQqBody = "SUPER_SECRET_QQ_CHAT_MESSAGE_9911";
    const secretQqTitle = "PRIVATE_GROUP_TITLE_XYZ";
    const secretUrl = "https://private.example.invalid/token/abc123";
    const secretAuthor = "alice_private_handle";

    await memory.vault.ingestItem({
      sourceId: "qq-private",
      externalId: "msg-1",
      domain: "qq",
      title: secretQqTitle,
      rawText: secretQqBody,
      sourceUri: secretUrl,
      author: secretAuthor,
      participants: [secretAuthor, "bob_private"],
      privacyTier: "local_only_sensitive",
    });

    await memory.vault.ingestItem({
      sourceId: "browser-arc",
      externalId: "visit-1",
      domain: "browser",
      title: "CONFIDENTIAL_BROWSER_PAGE_TITLE",
      rawText: "PRIVATE_BROWSER_EXCERPT_4455",
      sourceUri: "https://internal.example.invalid/dashboard",
      privacyTier: "personal_cloud_ok",
    });

    const server = new SednaWebhookServer({
      port: 0,
      secret,
      getMissionSnapshot: () =>
        buildMissionSnapshot({
          memory,
          supervisor: { listTasks: () => [] },
          attentionRouter: { getMuteUntil: () => null },
        }),
    });
    servers.push(server);
    const addr = await server.start();

    const res = await fetch(`http://${addr.host}:${addr.port}/api/mission/snapshot`);
    expect(res.status).toBe(200);
    const rawJson = await res.text();
    const snapshot = JSON.parse(rawJson) as {
      ok: boolean;
      executionMode: string;
      items: Array<{
        slug: string;
        title: string;
        status: string;
        contextBytes: number;
        materialsCount: number;
        deliveriesCount: number;
        materials: Array<{ location: string; description: string }>;
        deliveries: Array<{ location: string; description: string }>;
        updatedAt: string;
      }>;
      vault: {
        totalItems: number;
        totalChunks: number;
        totalBytes: number;
        byDomain: Record<string, number>;
        byPrivacyTier: Record<string, number>;
        sources: Array<Record<string, unknown>>;
      };
    };

    expect(snapshot.ok).toBe(true);
    expect(snapshot.executionMode).toBe("ultimate");
    expect(snapshot.items).toHaveLength(1);
    const item = snapshot.items[0];
    expect(item?.slug).toBe("nano-v3");
    expect(item?.title).toBe("Nano V3 Mission");
    expect(item?.status).toBe("in_progress");
    expect(item?.contextBytes).toBe(
      Buffer.byteLength("Key decision: keep context <= 2KB.", "utf8"),
    );
    expect(item?.materialsCount).toBe(7);
    expect(item?.deliveriesCount).toBe(7);
    expect(item?.materials).toHaveLength(5);
    expect(item?.deliveries).toHaveLength(5);
    expect(item?.deliveries[4]?.description).toBe("Delivery 7");
    expect(item?.updatedAt).toBeTruthy();

    expect(snapshot.vault.totalItems).toBe(2);
    expect(snapshot.vault.totalChunks).toBeGreaterThanOrEqual(2);
    expect(snapshot.vault.totalBytes).toBeGreaterThan(0);
    expect(snapshot.vault.byDomain).toEqual({ qq: 1, browser: 1 });
    expect(snapshot.vault.byPrivacyTier).toEqual({
      local_only_sensitive: 1,
      personal_cloud_ok: 1,
    });
    expect(snapshot.vault.sources).toHaveLength(2);
    for (const source of snapshot.vault.sources) {
      expect(
        Object.keys(source)
          .sort()
          .every((k) =>
            ["bytes", "domain", "itemCount", "lastSyncedAt", "privacyTier", "sourceId"].includes(k),
          ),
      ).toBe(true);
    }

    // Strict privacy check: zero raw personal content anywhere in serialized snapshot
    for (const leak of [
      secretQqBody,
      secretQqTitle,
      secretUrl,
      secretAuthor,
      "bob_private",
      "CONFIDENTIAL_BROWSER_PAGE_TITLE",
      "PRIVATE_BROWSER_EXCERPT_4455",
      "internal.example.invalid",
    ]) {
      expect(rawJson).not.toContain(leak);
    }
  });

  it("POST /api/mission/mode accepts fast/balanced/ultimate, rejects invalid input with 400, and enforces token guard", async () => {
    const memory = createStore();
    const calls: ExecutionModePreset[] = [];
    const emitted: Array<{ event: string; data: unknown }> = [];
    const token = "phase2-mission-token";

    const server = new SednaWebhookServer({
      port: 0,
      secret,
      missionToken: token,
      onSetExecutionMode: (mode) => {
        calls.push(mode);
        const saved = memory.items.setExecutionMode(mode);
        const activity = memory.activity.record({
          trigger: "mission:mode",
          decision: `set:${saved}`,
          rationale: `Updated execution mode to "${saved}" via Mission Control`,
          autonomyLevel: "assist",
        });
        emitted.push({ event: "mission", data: { type: "execution_mode", mode: saved, activity } });
      },
    });
    servers.push(server);
    const addr = await server.start();
    const baseUrl = `http://${addr.host}:${addr.port}`;

    for (const mode of ["fast", "balanced", "ultimate"] as const) {
      const res = await fetch(`${baseUrl}/api/mission/mode`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, mode });
      expect(memory.items.getExecutionMode()).toBe(mode);
    }
    expect(calls).toEqual(["fast", "balanced", "ultimate"]);
    expect(emitted).toHaveLength(3);
    expect(emitted[2]?.data).toMatchObject({ type: "execution_mode", mode: "ultimate" });
    expect(memory.activity.listRecent(10).some((a) => a.trigger === "mission:mode")).toBe(true);

    for (const badBody of [
      JSON.stringify({ mode: "turbo" }),
      JSON.stringify({ mode: "" }),
      JSON.stringify({ mode: 123 }),
      JSON.stringify({}),
      "{bad",
    ]) {
      const badRes = await fetch(`${baseUrl}/api/mission/mode`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: badBody,
      });
      expect(badRes.status).toBe(400);
    }

    const denied = await dispatchSyntheticRequest(server, {
      method: "POST",
      url: "/api/mission/mode",
      remoteAddress: "203.0.113.10",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "fast" }),
    });
    expect(denied.status).toBe(403);

    const allowed = await dispatchSyntheticRequest(server, {
      method: "POST",
      url: "/api/mission/mode",
      remoteAddress: "203.0.113.10",
      headers: { "content-type": "application/json", "x-nano-token": token },
      body: JSON.stringify({ mode: "fast" }),
    });
    expect(allowed.status).toBe(200);
    expect(JSON.parse(allowed.body)).toEqual({ ok: true, mode: "fast" });
  });

  it("renderMissionControlHtml includes execution mode switcher, Project Items, and Personal Vault sections safely", () => {
    const html = renderMissionControlHtml();

    expect(html).toContain("/api/mission/mode");
    expect(html).toContain('data-mode="fast"');
    expect(html).toContain('data-mode="balanced"');
    expect(html).toContain('data-mode="ultimate"');
    expect(html).toContain("Project Items");
    expect(html).toContain("Personal Vault (Local-First)");
    expect(html).toContain("local_only_sensitive");
    expect(html).toContain("personal_cloud_ok");
    expect(html).toContain("fail-closed");

    // Zero CDN and XSS-safe DOM rendering
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toContain("innerHTML");
    expect(html).toContain("textContent");
    expect(html).toContain("escapeHtml");

    const script = extractInlineScript(html);
    expect(() => new Function(script)).not.toThrow();
  });
});
