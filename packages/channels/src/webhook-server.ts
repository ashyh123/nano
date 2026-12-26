import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  type AutonomyLevel,
  AutonomyLevelSchema,
  type ExecutionModePreset,
  ExecutionModePresetSchema,
  type PrivacyTier,
  PrivacyTierSchema,
  type QqWebhookPayload,
  QqWebhookPayloadSchema,
  type SednaWebhookEvent,
  SednaWebhookEventSchema,
  VaultDomainSchema,
} from "@pa/protocol";
import { z } from "zod";
import { SednaWebhookVerifier } from "./adapter.js";
import { renderMissionControlHtml } from "./mission-control-html.js";
import { verifyOneBotSha1Signature } from "./qq-webhook.js";

export const DEFAULT_WEBHOOK_HOST = "127.0.0.1";
export const DEFAULT_WEBHOOK_MAX_BODY_BYTES = 1_048_576;
export const DEFAULT_FEISHU_WEBHOOK_PATH = "/webhooks/feishu";
export const DEFAULT_INGEST_PATH = "/ingest";
export const DEFAULT_QQ_INGEST_PATH = "/ingest/qq";
export const MISSION_PAGE_PATH = "/mission";
export const MISSION_API_PREFIX = "/api/mission";
export const QUICK_CAPTURE_PATH = "/api/capture";
const MAX_SEEN_INGEST_IDS = 500;
const SSE_KEEPALIVE_INTERVAL_MS = 20_000;
const MAX_MUTE_MINUTES = 10_080;

export const QuickCapturePayloadSchema = z.object({
  text: z.string().min(1),
  activeApp: z.string().min(1).optional(),
  activeUrl: z.string().min(1).optional(),
  filePath: z.string().min(1).optional(),
  mirrorToFeishu: z.boolean().optional(),
  sessionKey: z.string().min(1).optional(),
  mode: z.enum(["ask", "store"]).default("ask"),
  domain: VaultDomainSchema.optional(),
  privacyTier: PrivacyTierSchema.optional(),
  tags: z.array(z.string()).max(16).optional(),
});
export type QuickCapturePayload = z.infer<typeof QuickCapturePayloadSchema>;

export interface QuickCaptureResult {
  ok: boolean;
  mode?: "ask" | "store";
  reply?: string;
  itemId?: string;
  status?: string;
  sessionKey?: string;
  mirroredToFeishu?: boolean;
  error?: string;
}

const MissionAutonomyBodySchema = z.object({
  capability: z.string().min(1),
  level: AutonomyLevelSchema,
});

const MissionMuteBodySchema = z.object({
  minutes: z.number().finite().min(0).max(MAX_MUTE_MINUTES),
});

const MissionModeBodySchema = z.object({
  mode: ExecutionModePresetSchema,
});

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  return (
    remoteAddress === "127.0.0.1" || remoteAddress === "::1" || remoteAddress === "::ffff:127.0.0.1"
  );
}

/** Hostname of a `Host` header value, without port or IPv6 brackets. */
function parseHostname(host: string): string | undefined {
  try {
    return new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * True when a loopback request may skip `X-Nano-Token`. A loopback peer address alone is not
 * proof of trust: any website open in a local browser can reach 127.0.0.1. Rejects foreign
 * `Host` values (DNS rebinding) and cross-origin browser requests (CSRF).
 */
export function isTrustedLocalRequest(headers: http.IncomingHttpHeaders): boolean {
  const { host, origin } = headers;
  if (host !== undefined) {
    const hostname = parseHostname(host);
    if (hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "::1") {
      return false;
    }
  }
  if (origin !== undefined && origin !== `http://${host}`) {
    return false;
  }
  const fetchSite = headers["sec-fetch-site"];
  return fetchSite === undefined || fetchSite === "same-origin" || fetchSite === "none";
}

function isJsonRequest(req: http.IncomingMessage): boolean {
  const mediaType = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

export function verifyMissionToken(
  providedHeader: string | string[] | undefined,
  expectedToken: string | undefined,
): boolean {
  if (!expectedToken || typeof providedHeader !== "string") {
    return false;
  }
  const provided = providedHeader.trim();
  if (!provided) {
    return false;
  }
  const expectedDigest = crypto.createHash("sha256").update(expectedToken, "utf8").digest();
  const providedDigest = crypto.createHash("sha256").update(provided, "utf8").digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

interface SseConnection {
  res: http.ServerResponse;
  keepalive?: NodeJS.Timeout;
  unsubscribe?: () => void;
  closed: boolean;
  cleanup: () => void;
}

export const IngestEventSchema = z.object({
  id: z.string().min(1).optional(),
  externalId: z.string().min(1).optional(),
  source: z.string().min(1),
  domain: VaultDomainSchema.optional(),
  privacyTier: PrivacyTierSchema.optional(),
  sourceUri: z.string().max(2048).optional(),
  author: z.string().max(256).optional(),
  participants: z.array(z.string().max(256)).max(64).optional(),
  occurredAt: z.string().optional(),
  title: z.string().min(1),
  body: z.string(),
  priority: z.enum(["low", "normal", "high"]).default("normal"),
  tags: z.array(z.string()).default([]),
  metadata: z.record(z.unknown()).optional(),
  timestamp: z.string().optional(),
});
export type IngestEvent = z.infer<typeof IngestEventSchema>;

export interface QqIngestResult {
  status: "inserted" | "updated" | "unchanged" | "skipped_blocked" | "ignored";
  itemId?: string;
  reason?: string;
  privacyTier?: PrivacyTier;
}

export function normalizeWebhookPath(
  rawPath?: string,
  fallback: string = DEFAULT_FEISHU_WEBHOOK_PATH,
): string {
  const trimmed = rawPath?.trim();
  if (!trimmed) {
    return fallback;
  }
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const stripped = withLeadingSlash.replace(/\/+$/, "");
  return stripped.length > 0 ? stripped : "/";
}

export interface FeishuWebhookResult {
  status: number;
  body: Record<string, unknown>;
}

export interface SednaWebhookServerOptions {
  host?: string;
  port?: number;
  secret: string;
  maxBodyBytes?: number;
  feishuWebhookPath?: string;
  ingestPath?: string;
  qqIngestPath?: string;
  qqWebhookSecret?: string;
  onSednaEvent?: (event: SednaWebhookEvent) => Promise<void> | void;
  onIngestEvent?: (event: IngestEvent) => Promise<void> | void;
  onQqEvent?: (payload: QqWebhookPayload) => Promise<QqIngestResult> | QqIngestResult;
  onFeishuWebhook?: (
    payload: unknown,
    rawBody: Buffer,
    headers: http.IncomingHttpHeaders,
  ) => Promise<FeishuWebhookResult> | FeishuWebhookResult;
  getHealth?: () => Record<string, unknown>;
  missionToken?: string;
  getMissionSnapshot?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  onSetAutonomy?: (capability: string, level: AutonomyLevel) => Promise<void> | void;
  onSetExecutionMode?: (mode: ExecutionModePreset) => Promise<void> | void;
  onSetMute?: (
    minutes: number,
  ) => Promise<{ muteUntil: string | null }> | { muteUntil: string | null };
  onQuickCapture?: (
    payload: QuickCapturePayload,
  ) => Promise<QuickCaptureResult> | QuickCaptureResult;
  missionSubscribe?: (send: (event: string, data: unknown) => void) => () => void;
}

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeded maximum size of ${maxBytes} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
    ...extraHeaders,
  });
  res.end(payload);
}

function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const parsedLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      req.resume();
      return Promise.reject(new PayloadTooLargeError(maxBytes));
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let exceeded = false;

    req.on("data", (chunk: Buffer | string) => {
      if (exceeded) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        req.resume();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (!exceeded) {
        resolve(Buffer.concat(chunks));
      }
    });

    req.on("error", (err) => {
      if (!exceeded) {
        reject(err);
      }
    });
  });
}

function parseJsonBody(rawBody: Buffer): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(rawBody.toString("utf8")) };
  } catch {
    return { ok: false };
  }
}

export class SednaWebhookServer {
  private readonly host: string;
  private readonly port: number;
  private readonly maxBodyBytes: number;
  private readonly feishuWebhookPath: string;
  private readonly ingestPath: string;
  private readonly qqIngestPath: string;
  private readonly qqWebhookSecret: string;
  private readonly verifier: SednaWebhookVerifier;
  private readonly onSednaEvent?: (event: SednaWebhookEvent) => Promise<void> | void;
  private readonly onIngestEvent?: (event: IngestEvent) => Promise<void> | void;
  private readonly onQqEvent?: SednaWebhookServerOptions["onQqEvent"];
  private readonly onFeishuWebhook?: SednaWebhookServerOptions["onFeishuWebhook"];
  private readonly getHealth?: () => Record<string, unknown>;
  private readonly missionToken?: string;
  private readonly getMissionSnapshot?: SednaWebhookServerOptions["getMissionSnapshot"];
  private readonly onSetAutonomy?: SednaWebhookServerOptions["onSetAutonomy"];
  private readonly onSetExecutionMode?: SednaWebhookServerOptions["onSetExecutionMode"];
  private readonly onSetMute?: SednaWebhookServerOptions["onSetMute"];
  private readonly onQuickCapture?: SednaWebhookServerOptions["onQuickCapture"];
  private readonly missionSubscribe?: SednaWebhookServerOptions["missionSubscribe"];
  private readonly sseConnections = new Set<SseConnection>();
  private readonly seenIngestIds = new Set<string>();
  private readonly server: http.Server;
  private stopping = false;
  private startedAtMs = Date.now();

  constructor(options: SednaWebhookServerOptions) {
    this.host = options.host ?? DEFAULT_WEBHOOK_HOST;
    this.port = options.port ?? 0;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_WEBHOOK_MAX_BODY_BYTES;
    this.feishuWebhookPath = normalizeWebhookPath(options.feishuWebhookPath);
    this.ingestPath = normalizeWebhookPath(options.ingestPath, DEFAULT_INGEST_PATH);
    this.qqIngestPath = normalizeWebhookPath(options.qqIngestPath, DEFAULT_QQ_INGEST_PATH);
    this.qqWebhookSecret = options.qqWebhookSecret?.trim() || options.secret;
    this.verifier = new SednaWebhookVerifier(options.secret);
    this.onSednaEvent = options.onSednaEvent;
    this.onIngestEvent = options.onIngestEvent;
    this.onQqEvent = options.onQqEvent;
    this.onFeishuWebhook = options.onFeishuWebhook;
    this.getHealth = options.getHealth;
    const rawMissionToken =
      options.missionToken !== undefined ? options.missionToken : process.env.PA_MISSION_TOKEN;
    this.missionToken = rawMissionToken?.trim() ? rawMissionToken.trim() : undefined;
    this.getMissionSnapshot = options.getMissionSnapshot;
    this.onSetAutonomy = options.onSetAutonomy;
    this.onSetExecutionMode = options.onSetExecutionMode;
    this.onSetMute = options.onSetMute;
    this.onQuickCapture = options.onQuickCapture;
    this.missionSubscribe = options.missionSubscribe;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  private isMissionProtectedPath(pathname: string): boolean {
    return (
      pathname === MISSION_PAGE_PATH ||
      pathname === MISSION_API_PREFIX ||
      pathname.startsWith(`${MISSION_API_PREFIX}/`) ||
      pathname === QUICK_CAPTURE_PATH
    );
  }

  private isMissionAuthorized(req: http.IncomingMessage): boolean {
    if (verifyMissionToken(req.headers["x-nano-token"], this.missionToken)) {
      return true;
    }
    return isLoopbackAddress(req.socket?.remoteAddress) && isTrustedLocalRequest(req.headers);
  }

  private async readMissionSnapshot(): Promise<Record<string, unknown>> {
    if (!this.getMissionSnapshot) {
      return { ok: true, tasks: [], drafts: [], activity: [] };
    }
    return await this.getMissionSnapshot();
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const method = req.method ?? "GET";
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname;

      if (method === "GET" && pathname === "/health") {
        const uptimeSec = Math.floor((Date.now() - this.startedAtMs) / 1000);
        const extra = this.getHealth ? this.getHealth() : {};
        sendJson(res, 200, { ok: true, uptimeSec, ...extra });
        return;
      }

      if (this.isMissionProtectedPath(pathname)) {
        if (!this.isMissionAuthorized(req)) {
          sendJson(res, 403, { error: "forbidden" });
          return;
        }
        if (method === "POST" && !isJsonRequest(req)) {
          sendJson(res, 415, { error: "Content-Type must be application/json" });
          return;
        }

        if (method === "GET" && pathname === MISSION_PAGE_PATH) {
          const html = renderMissionControlHtml();
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "content-length": Buffer.byteLength(html, "utf8"),
            "cache-control": "no-store",
          });
          res.end(html);
          return;
        }

        if (method === "GET" && pathname === `${MISSION_API_PREFIX}/snapshot`) {
          const snapshot = await this.readMissionSnapshot();
          sendJson(res, 200, snapshot, { "cache-control": "no-store" });
          return;
        }

        if (method === "GET" && pathname === `${MISSION_API_PREFIX}/stream`) {
          await this.handleMissionStream(req, res);
          return;
        }

        if (method === "POST" && pathname === `${MISSION_API_PREFIX}/autonomy`) {
          await this.handleMissionAutonomy(req, res);
          return;
        }

        if (method === "POST" && pathname === `${MISSION_API_PREFIX}/mode`) {
          await this.handleMissionMode(req, res);
          return;
        }

        if (method === "POST" && pathname === `${MISSION_API_PREFIX}/mute`) {
          await this.handleMissionMute(req, res);
          return;
        }

        if (method === "POST" && pathname === QUICK_CAPTURE_PATH) {
          await this.handleQuickCapture(req, res);
          return;
        }

        sendJson(res, 404, { error: "Not found" });
        return;
      }

      if (method === "POST" && pathname === "/webhooks/sedna") {
        await this.handleSednaWebhook(req, res);
        return;
      }

      if (method === "POST" && pathname === this.feishuWebhookPath) {
        await this.handleFeishuWebhook(req, res);
        return;
      }

      if (method === "POST" && pathname === this.ingestPath) {
        await this.handleIngestEvent(req, res);
        return;
      }

      if (method === "POST" && pathname === this.qqIngestPath) {
        await this.handleQqIngest(req, res);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: "Payload too large" }, { connection: "close" });
        return;
      }
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error" });
      } else {
        res.end();
      }
    }
  }

  private async handleMissionStream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (this.stopping) {
      sendJson(res, 503, { error: "Server stopping" });
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();

    const connection: SseConnection = {
      res,
      closed: false,
      cleanup: () => {
        if (connection.closed) {
          return;
        }
        connection.closed = true;
        this.sseConnections.delete(connection);
        if (connection.keepalive) {
          clearInterval(connection.keepalive);
          connection.keepalive = undefined;
        }
        if (connection.unsubscribe) {
          const unsubscribe = connection.unsubscribe;
          connection.unsubscribe = undefined;
          try {
            unsubscribe();
          } catch {
            // Ignore unsubscribe errors during teardown
          }
        }
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      },
    };

    const sendEvent = (event: string, data: unknown): void => {
      if (connection.closed || res.destroyed || res.writableEnded) {
        connection.cleanup();
        return;
      }
      const safeEvent = event.replace(/[\r\n]/g, "") || "message";
      res.write(`event: ${safeEvent}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    this.sseConnections.add(connection);
    req.on("close", connection.cleanup);
    res.on("close", connection.cleanup);
    res.on("error", connection.cleanup);

    try {
      const snapshot = await this.readMissionSnapshot();
      if (connection.closed || this.stopping) {
        connection.cleanup();
        return;
      }
      sendEvent("snapshot", snapshot);
    } catch {
      if (!connection.closed) {
        sendEvent("error", { error: "Failed to load snapshot" });
      }
      connection.cleanup();
      return;
    }

    if (connection.closed || this.stopping) {
      connection.cleanup();
      return;
    }

    const keepalive = setInterval(() => {
      if (connection.closed || res.destroyed || res.writableEnded) {
        connection.cleanup();
        return;
      }
      res.write(": keepalive\n\n");
    }, SSE_KEEPALIVE_INTERVAL_MS);
    keepalive.unref?.();
    connection.keepalive = keepalive;

    if (this.missionSubscribe && !connection.closed) {
      const unsubscribe = this.missionSubscribe((event, data) => {
        sendEvent(event, data);
      });
      if (connection.closed) {
        try {
          unsubscribe();
        } catch {
          // Ignore unsubscribe errors during teardown
        }
      } else {
        connection.unsubscribe = unsubscribe;
      }
    }
  }

  private async handleMissionAutonomy(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const rawBody = await readRawBody(req, this.maxBodyBytes);
    const parsedJson = parseJsonBody(rawBody);
    if (!parsedJson.ok) {
      sendJson(res, 400, { error: "Malformed JSON" });
      return;
    }

    const bodyResult = MissionAutonomyBodySchema.safeParse(parsedJson.value);
    if (!bodyResult.success) {
      sendJson(res, 400, {
        error: "Invalid autonomy payload",
        issues: bodyResult.error.issues,
      });
      return;
    }

    const { capability, level } = bodyResult.data;
    if (this.onSetAutonomy) {
      await this.onSetAutonomy(capability, level);
    }

    sendJson(res, 200, { ok: true, capability, level });
  }

  private async handleMissionMode(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const rawBody = await readRawBody(req, this.maxBodyBytes);
    const parsedJson = parseJsonBody(rawBody);
    if (!parsedJson.ok) {
      sendJson(res, 400, { error: "Malformed JSON" });
      return;
    }

    const bodyResult = MissionModeBodySchema.safeParse(parsedJson.value);
    if (!bodyResult.success) {
      sendJson(res, 400, {
        error: "Invalid execution mode payload",
        issues: bodyResult.error.issues,
      });
      return;
    }

    const { mode } = bodyResult.data;
    if (this.onSetExecutionMode) {
      await this.onSetExecutionMode(mode);
    }

    sendJson(res, 200, { ok: true, mode });
  }

  private async handleMissionMute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const rawBody = await readRawBody(req, this.maxBodyBytes);
    const parsedJson = parseJsonBody(rawBody);
    if (!parsedJson.ok) {
      sendJson(res, 400, { error: "Malformed JSON" });
      return;
    }

    const bodyResult = MissionMuteBodySchema.safeParse(parsedJson.value);
    if (!bodyResult.success) {
      sendJson(res, 400, {
        error: "Invalid mute payload",
        issues: bodyResult.error.issues,
      });
      return;
    }

    const result = this.onSetMute
      ? await this.onSetMute(bodyResult.data.minutes)
      : { muteUntil: null };
    sendJson(res, 200, { ok: true, muteUntil: result.muteUntil });
  }

  private async handleQuickCapture(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const rawBody = await readRawBody(req, this.maxBodyBytes);
    const parsedJson = parseJsonBody(rawBody);
    if (!parsedJson.ok) {
      sendJson(res, 400, { error: "Malformed JSON" });
      return;
    }

    const payloadResult = QuickCapturePayloadSchema.safeParse(parsedJson.value);
    if (!payloadResult.success) {
      sendJson(res, 400, {
        error: "Invalid capture payload",
        issues: payloadResult.error.issues,
      });
      return;
    }

    if (!this.onQuickCapture) {
      sendJson(res, 503, { ok: false, error: "Quick capture handler not configured" });
      return;
    }

    const result = await this.onQuickCapture(payloadResult.data);
    sendJson(res, result.ok ? 200 : 500, { ...result });
  }

  private async handleSednaWebhook(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const rawBody = await readRawBody(req, this.maxBodyBytes);

    const headerValue = req.headers["x-sedna-signature-256"];
    const signatureHeader = typeof headerValue === "string" ? headerValue : undefined;

    if (!this.verifier.verify(rawBody, signatureHeader)) {
      sendJson(res, 401, { error: "Invalid or missing signature" });
      return;
    }

    const parsedJson = parseJsonBody(rawBody);
    if (!parsedJson.ok) {
      sendJson(res, 400, { error: "Malformed JSON" });
      return;
    }

    const eventResult = SednaWebhookEventSchema.safeParse(parsedJson.value);
    if (!eventResult.success) {
      sendJson(res, 400, {
        error: "Invalid webhook event",
        issues: eventResult.error.issues,
      });
      return;
    }

    if (this.onSednaEvent) {
      await this.onSednaEvent(eventResult.data);
    }

    sendJson(res, 200, { ok: true, eventId: eventResult.data.eventId });
  }

  private recordIngestId(id: string): void {
    this.seenIngestIds.add(id);
    if (this.seenIngestIds.size > MAX_SEEN_INGEST_IDS) {
      const oldest = this.seenIngestIds.values().next().value;
      if (oldest !== undefined) {
        this.seenIngestIds.delete(oldest);
      }
    }
  }

  private async handleIngestEvent(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const rawBody = await readRawBody(req, this.maxBodyBytes);

    const nanoHeader = req.headers["x-nano-signature-256"];
    const sednaHeader = req.headers["x-sedna-signature-256"];
    const signatureHeader =
      typeof nanoHeader === "string"
        ? nanoHeader
        : typeof sednaHeader === "string"
          ? sednaHeader
          : undefined;

    if (!this.verifier.verify(rawBody, signatureHeader)) {
      sendJson(res, 401, { error: "Invalid or missing signature" });
      return;
    }

    const parsedJson = parseJsonBody(rawBody);
    if (!parsedJson.ok) {
      sendJson(res, 400, { error: "Malformed JSON" });
      return;
    }

    const eventResult = IngestEventSchema.safeParse(parsedJson.value);
    if (!eventResult.success) {
      sendJson(res, 400, {
        error: "Invalid ingest event",
        issues: eventResult.error.issues,
      });
      return;
    }

    const event = eventResult.data;
    if (event.id !== undefined && this.seenIngestIds.has(event.id)) {
      sendJson(res, 200, { ok: true, deduplicated: true });
      return;
    }

    const eventId = event.id ?? crypto.randomUUID();
    if (event.id !== undefined) {
      this.recordIngestId(event.id);
    }

    if (this.onIngestEvent) {
      try {
        await this.onIngestEvent(event);
      } catch (err) {
        if (event.id !== undefined) {
          this.seenIngestIds.delete(event.id);
        }
        throw err;
      }
    }

    sendJson(res, 202, { ok: true, id: eventId });
  }

  private async handleQqIngest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawBody = await readRawBody(req, this.maxBodyBytes);

    const nanoHeader = req.headers["x-nano-signature-256"];
    const sednaHeader = req.headers["x-sedna-signature-256"];
    const sha256Header =
      typeof nanoHeader === "string"
        ? nanoHeader
        : typeof sednaHeader === "string"
          ? sednaHeader
          : undefined;
    const oneBotSig =
      typeof req.headers["x-signature"] === "string" ? req.headers["x-signature"] : undefined;

    const authed =
      this.verifier.verify(rawBody, sha256Header) ||
      verifyOneBotSha1Signature(rawBody, oneBotSig, this.qqWebhookSecret) ||
      verifyMissionToken(req.headers["x-nano-token"], this.missionToken);

    if (!authed) {
      sendJson(res, 401, { error: "Invalid or missing signature" });
      return;
    }

    const parsedJson = parseJsonBody(rawBody);
    if (!parsedJson.ok) {
      sendJson(res, 400, { error: "Malformed JSON" });
      return;
    }

    const eventResult = QqWebhookPayloadSchema.safeParse(parsedJson.value);
    if (!eventResult.success) {
      sendJson(res, 400, {
        error: "Invalid QQ webhook payload",
        issues: eventResult.error.issues,
      });
      return;
    }

    if (!this.onQqEvent) {
      sendJson(res, 202, { ok: true, status: "ignored" });
      return;
    }

    const result = await this.onQqEvent(eventResult.data);
    sendJson(res, 202, { ok: true, ...result });
  }

  private async handleFeishuWebhook(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!this.onFeishuWebhook) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    const rawBody = await readRawBody(req, this.maxBodyBytes);
    const parsedJson = parseJsonBody(rawBody);
    if (!parsedJson.ok) {
      sendJson(res, 400, { error: "Malformed JSON" });
      return;
    }

    const result = await this.onFeishuWebhook(parsedJson.value, rawBody, req.headers);
    sendJson(res, result.status, result.body);
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server.listening) {
      const addr = this.address();
      if (addr) {
        return addr;
      }
    }

    this.stopping = false;
    this.startedAtMs = Date.now();
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.port, this.host);
    });

    const addr = this.address();
    if (!addr) {
      throw new Error("SednaWebhookServer started without a bound TCP address");
    }
    return addr;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const connection of Array.from(this.sseConnections)) {
      connection.cleanup();
    }
    if (!this.server.listening) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
      this.server.closeAllConnections?.();
    });
  }

  address(): { host: string; port: number } | null {
    const addr = this.server.address();
    if (!addr || typeof addr === "string") {
      return null;
    }
    const info: AddressInfo = addr;
    return { host: info.address, port: info.port };
  }
}
