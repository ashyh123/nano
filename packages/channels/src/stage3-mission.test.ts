import { EventEmitter } from "node:events";
import type http from "node:http";
import type { AutonomyLevel } from "@pa/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderMissionControlHtml } from "./mission-control-html.js";
import {
  isLoopbackAddress,
  type QuickCapturePayload,
  type QuickCaptureResult,
  SednaWebhookServer,
  verifyMissionToken,
} from "./webhook-server.js";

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
): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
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
    let headers: Record<string, unknown> = {};
    const chunks: Buffer[] = [];

    const mockRes = Object.assign(new EventEmitter(), {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(code: number, hdrs?: Record<string, unknown>) {
        status = code;
        headers = hdrs ?? {};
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
        resolve({ status, headers, body: Buffer.concat(chunks).toString("utf8") });
        return mockRes;
      },
    });
    const res = mockRes as unknown as http.ServerResponse;

    httpServer.emit("request", req, res);
    queueMicrotask(() => {
      if (opts.body !== undefined) {
        req.emit("data", Buffer.from(opts.body, "utf8"));
      }
      req.emit("end");
    });
  });
}

async function readSseChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const { value, done } = await reader.read();
  if (done || !value) {
    return "";
  }
  return new TextDecoder().decode(value);
}

describe("Mission Control HTML", () => {
  it("renders a self-contained zero-CDN dark-mode dashboard with valid JS and XSS protection", () => {
    const html = renderMissionControlHtml();

    expect(html).toContain("<!doctype html>");
    expect(html).toContain("Nano Mission Control");
    expect(html).toContain("Active Tasks");
    expect(html).toContain("Pending Staged Drafts");
    expect(html).toContain("/draft approve");
    expect(html).toContain("While You Were Away");
    expect(html).toContain("Today's Spend");
    expect(html).toContain("KV-Cache Hit Rate");
    expect(html).toContain("Autonomy Dials");
    expect(html).toContain("Mute 2h");
    expect(html).toContain('EventSource("/api/mission/stream")');
    expect(html).toContain("/api/mission/snapshot");
    expect(html).toContain("/api/mission/autonomy");
    expect(html).toContain("/api/mission/mute");
    expect(html).toContain("telemetry.totalCostUsd");
    expect(html).toContain("telemetry.cacheHitRate");

    // Zero external CDN links
    expect(html).not.toMatch(/https?:\/\//i);
    // Safe DOM construction only
    expect(html).not.toContain("innerHTML");
    expect(html).toContain("textContent");
    expect(html).toContain("escapeHtml");

    // Embedded script must parse with zero syntax errors
    const script = extractInlineScript(html);
    expect(() => new Function(script)).not.toThrow();
  });
});

describe("Mission Control & Quick Capture server routes", () => {
  const secret = "test-stage3-secret";
  const servers: SednaWebhookServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
  });

  it("serves GET /mission and GET /api/mission/snapshot (including default snapshot)", async () => {
    const defaultServer = new SednaWebhookServer({ port: 0, secret });
    servers.push(defaultServer);
    const defaultAddr = await defaultServer.start();
    const defaultBase = `http://${defaultAddr.host}:${defaultAddr.port}`;

    const htmlRes = await fetch(`${defaultBase}/mission`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await htmlRes.text();
    expect(html).toContain("Nano Mission Control");

    const defaultSnapRes = await fetch(`${defaultBase}/api/mission/snapshot`);
    expect(defaultSnapRes.status).toBe(200);
    expect(await defaultSnapRes.json()).toEqual({
      ok: true,
      tasks: [],
      drafts: [],
      activity: [],
    });

    const snapshotPayload = {
      ok: true,
      tasks: [{ id: "t-1", title: "Review PR", status: "running" }],
      drafts: [{ id: "d-1", title: "Reply to email", preview: "Sounds good" }],
      activity: [{ id: "a-1", trigger: "email", decision: "staged", rationale: "low risk" }],
      spendUsd: 0.1234,
      kvCacheHitRate: 0.82,
      muteUntil: null,
    };

    const customServer = new SednaWebhookServer({
      port: 0,
      secret,
      getMissionSnapshot: async () => snapshotPayload,
    });
    servers.push(customServer);
    const customAddr = await customServer.start();
    const customSnapRes = await fetch(
      `http://${customAddr.host}:${customAddr.port}/api/mission/snapshot`,
    );
    expect(customSnapRes.status).toBe(200);
    expect(await customSnapRes.json()).toEqual(snapshotPayload);
  });

  it("streams initial snapshot and live events over SSE and closes cleanly on stop()", async () => {
    let pushEvent: ((event: string, data: unknown) => void) | undefined;
    const unsubscribe = vi.fn();

    const server = new SednaWebhookServer({
      port: 0,
      secret,
      getMissionSnapshot: () => ({
        ok: true,
        tasks: [{ id: "t-sse", title: "SSE Task" }],
        drafts: [],
        activity: [],
      }),
      missionSubscribe: (send) => {
        pushEvent = send;
        return unsubscribe;
      },
    });
    servers.push(server);
    const addr = await server.start();

    const controller = new AbortController();
    const res = await fetch(`http://${addr.host}:${addr.port}/api/mission/stream`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toContain("no-cache");

    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) return;

    let buffer = "";
    while (!buffer.includes("event: snapshot")) {
      buffer += await readSseChunk(reader);
    }
    expect(buffer).toContain("t-sse");

    // Push live event
    expect(pushEvent).toBeDefined();
    pushEvent?.("update", { kind: "draft", id: "d-live" });
    while (!buffer.includes("event: update")) {
      buffer += await readSseChunk(reader);
    }
    expect(buffer).toContain('data: {"kind":"draft","id":"d-live"}');

    // Stopping server while SSE is open must finish promptly and invoke unsubscribe
    const stopPromise = server.stop();
    await stopPromise;
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    const endChunk = await reader.read();
    expect(endChunk.done).toBe(true);
    controller.abort();
  });

  it("validates and handles POST /api/mission/autonomy and POST /api/mission/mute", async () => {
    const autonomyCalls: Array<{ capability: string; level: AutonomyLevel }> = [];
    const muteCalls: number[] = [];

    const server = new SednaWebhookServer({
      port: 0,
      secret,
      onSetAutonomy: (capability, level) => {
        autonomyCalls.push({ capability, level });
      },
      onSetMute: (minutes) => {
        muteCalls.push(minutes);
        return { muteUntil: minutes > 0 ? "2026-12-25T04:00:00.000Z" : null };
      },
    });
    servers.push(server);
    const addr = await server.start();
    const baseUrl = `http://${addr.host}:${addr.port}`;

    // Valid autonomy
    const autoOk = await fetch(`${baseUrl}/api/mission/autonomy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ capability: "digest", level: "autonomous" }),
    });
    expect(autoOk.status).toBe(200);
    expect(await autoOk.json()).toEqual({ ok: true, capability: "digest", level: "autonomous" });
    expect(autonomyCalls).toEqual([{ capability: "digest", level: "autonomous" }]);

    // Invalid autonomy level
    const autoBadLevel = await fetch(`${baseUrl}/api/mission/autonomy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ capability: "digest", level: "yolo" }),
    });
    expect(autoBadLevel.status).toBe(400);

    // Invalid autonomy capability
    const autoBadCap = await fetch(`${baseUrl}/api/mission/autonomy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ capability: "", level: "watch" }),
    });
    expect(autoBadCap.status).toBe(400);

    // Malformed JSON
    const autoMalformed = await fetch(`${baseUrl}/api/mission/autonomy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad",
    });
    expect(autoMalformed.status).toBe(400);

    // Valid mute (120m)
    const muteOk = await fetch(`${baseUrl}/api/mission/mute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ minutes: 120 }),
    });
    expect(muteOk.status).toBe(200);
    expect(await muteOk.json()).toEqual({ ok: true, muteUntil: "2026-12-25T04:00:00.000Z" });

    // Valid unmute (0m)
    const unmuteOk = await fetch(`${baseUrl}/api/mission/mute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ minutes: 0 }),
    });
    expect(unmuteOk.status).toBe(200);
    expect(await unmuteOk.json()).toEqual({ ok: true, muteUntil: null });
    expect(muteCalls).toEqual([120, 0]);

    // Out-of-range mute values
    for (const minutes of [-1, 10081, "60"]) {
      const badMute = await fetch(`${baseUrl}/api/mission/mute`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ minutes }),
      });
      expect(badMute.status).toBe(400);
    }
  });

  it("validates POST /api/capture and invokes onQuickCapture", async () => {
    const captured: QuickCapturePayload[] = [];
    const server = new SednaWebhookServer({
      port: 0,
      secret,
      onQuickCapture: (payload): QuickCaptureResult => {
        captured.push(payload);
        return {
          ok: true,
          reply: `Saved: ${payload.text}`,
          sessionKey: payload.sessionKey ?? "capture:local",
          mirroredToFeishu: Boolean(payload.mirrorToFeishu),
        };
      },
    });
    servers.push(server);
    const addr = await server.start();
    const baseUrl = `http://${addr.host}:${addr.port}`;

    const okRes = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "Buy coffee beans",
        activeApp: "Ghostty",
        activeUrl: "https://example.com",
        filePath: "/tmp/note.md",
        mirrorToFeishu: true,
        sessionKey: "cap-1",
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      reply: "Saved: Buy coffee beans",
      sessionKey: "cap-1",
      mirroredToFeishu: true,
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.activeApp).toBe("Ghostty");

    // Empty text rejected
    const emptyRes = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "" }),
    });
    expect(emptyRes.status).toBe(400);

    // Missing text rejected
    const missingRes = await fetch(`${baseUrl}/api/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ activeApp: "Safari" }),
    });
    expect(missingRes.status).toBe(400);

    // Unconfigured handler -> 503
    const bareServer = new SednaWebhookServer({ port: 0, secret });
    servers.push(bareServer);
    const bareAddr = await bareServer.start();
    const unconfRes = await fetch(`http://${bareAddr.host}:${bareAddr.port}/api/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    expect(unconfRes.status).toBe(503);
  });

  it("enforces loopback or constant-time X-Nano-Token security guard", async () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("203.0.113.10")).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);

    expect(verifyMissionToken("tok-abc", "tok-abc")).toBe(true);
    expect(verifyMissionToken("tok-xyz", "tok-abc")).toBe(false);
    expect(verifyMissionToken("short", "tok-abc")).toBe(false);
    expect(verifyMissionToken(undefined, "tok-abc")).toBe(false);
    expect(verifyMissionToken("tok-abc", undefined)).toBe(false);

    const token = "super-secret-mission-token";
    const server = new SednaWebhookServer({
      port: 0,
      secret,
      missionToken: token,
      getMissionSnapshot: () => ({ ok: true, tasks: [], drafts: [], activity: [] }),
      onQuickCapture: (payload) => ({ ok: true, reply: payload.text }),
    });
    servers.push(server);

    const protectedRequests = [
      { method: "GET", url: "/mission" },
      { method: "GET", url: "/api/mission/snapshot" },
      { method: "GET", url: "/api/mission/stream" },
      {
        method: "POST",
        url: "/api/mission/autonomy",
        body: JSON.stringify({ capability: "digest", level: "watch" }),
      },
      { method: "POST", url: "/api/mission/mute", body: JSON.stringify({ minutes: 60 }) },
      { method: "POST", url: "/api/capture", body: JSON.stringify({ text: "hi" }) },
    ];

    for (const req of protectedRequests) {
      // Non-loopback without token -> 403
      const noToken = await dispatchSyntheticRequest(server, {
        ...req,
        remoteAddress: "203.0.113.10",
        headers: { "content-type": "application/json" },
      });
      expect(noToken.status, `${req.method} ${req.url} without token`).toBe(403);
      expect(JSON.parse(noToken.body)).toEqual({ error: "forbidden" });

      // Non-loopback with wrong token -> 403
      const badToken = await dispatchSyntheticRequest(server, {
        ...req,
        remoteAddress: "203.0.113.10",
        headers: { "content-type": "application/json", "x-nano-token": "wrong-token" },
      });
      expect(badToken.status, `${req.method} ${req.url} with wrong token`).toBe(403);
    }

    // Non-loopback with valid X-Nano-Token -> 200
    const allowedSnap = await dispatchSyntheticRequest(server, {
      method: "GET",
      url: "/api/mission/snapshot",
      remoteAddress: "203.0.113.10",
      headers: { "x-nano-token": token },
    });
    expect(allowedSnap.status).toBe(200);

    const allowedCapture = await dispatchSyntheticRequest(server, {
      method: "POST",
      url: "/api/capture",
      remoteAddress: "203.0.113.10",
      headers: { "content-type": "application/json", "x-nano-token": token },
      body: JSON.stringify({ text: "remote authorized" }),
    });
    expect(allowedCapture.status).toBe(200);
    expect(JSON.parse(allowedCapture.body)).toEqual({ ok: true, reply: "remote authorized" });

    // IPv6 loopback allowed without token
    const ipv6Loopback = await dispatchSyntheticRequest(server, {
      method: "GET",
      url: "/api/mission/snapshot",
      remoteAddress: "::1",
    });
    expect(ipv6Loopback.status).toBe(200);

    const ipv4MappedLoopback = await dispatchSyntheticRequest(server, {
      method: "GET",
      url: "/api/mission/snapshot",
      remoteAddress: "::ffff:127.0.0.1",
    });
    expect(ipv4MappedLoopback.status).toBe(200);
  });

  it("rejects cross-site and DNS-rebinding requests from loopback without a token", async () => {
    const token = "mission-token";
    const onQuickCapture = vi.fn((payload: { text: string }) => ({ ok: true, reply: payload.text }));
    const server = new SednaWebhookServer({
      port: 0,
      secret,
      missionToken: token,
      getMissionSnapshot: () => ({ ok: true, tasks: [], drafts: [], activity: [] }),
      onQuickCapture,
    });
    servers.push(server);

    const capture = (headers: Record<string, string>) =>
      dispatchSyntheticRequest(server, {
        method: "POST",
        url: "/api/capture",
        remoteAddress: "127.0.0.1",
        headers: { host: "127.0.0.1:18790", "content-type": "application/json", ...headers },
        body: JSON.stringify({ text: "hi" }),
      });

    const untrusted: Record<string, string>[] = [
      { origin: "https://evil.example" },
      { origin: "null" },
      { origin: "http://127.0.0.1:9999" },
      { "sec-fetch-site": "cross-site" },
      { host: "evil.example:18790" },
      { host: "127.0.0.1.evil.example" },
    ];
    for (const headers of untrusted) {
      expect((await capture(headers)).status, JSON.stringify(headers)).toBe(403);
    }
    expect((await capture({ "content-type": "text/plain" })).status).toBe(415);
    expect(onQuickCapture).not.toHaveBeenCalled();

    expect((await capture({})).status).toBe(200);
    expect(
      (await capture({ origin: "http://127.0.0.1:18790", "sec-fetch-site": "same-origin" })).status,
    ).toBe(200);
    expect((await capture({ host: "nano.example", "x-nano-token": token })).status).toBe(200);
  });
});
