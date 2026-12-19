import http from "node:http";
import type { AddressInfo } from "node:net";
import { type SednaWebhookEvent, SednaWebhookEventSchema } from "@pa/protocol";
import { SednaWebhookVerifier } from "./adapter.js";

export const DEFAULT_WEBHOOK_HOST = "127.0.0.1";
export const DEFAULT_WEBHOOK_MAX_BODY_BYTES = 1_048_576;
export const DEFAULT_FEISHU_WEBHOOK_PATH = "/webhooks/feishu";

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
  onSednaEvent?: (event: SednaWebhookEvent) => Promise<void> | void;
  onFeishuWebhook?: (
    payload: unknown,
    rawBody: Buffer,
    headers: http.IncomingHttpHeaders,
  ) => Promise<FeishuWebhookResult> | FeishuWebhookResult;
  getHealth?: () => Record<string, unknown>;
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
  private readonly verifier: SednaWebhookVerifier;
  private readonly onSednaEvent?: (event: SednaWebhookEvent) => Promise<void> | void;
  private readonly onFeishuWebhook?: SednaWebhookServerOptions["onFeishuWebhook"];
  private readonly getHealth?: () => Record<string, unknown>;
  private readonly server: http.Server;
  private startedAtMs = Date.now();

  constructor(options: SednaWebhookServerOptions) {
    this.host = options.host ?? DEFAULT_WEBHOOK_HOST;
    this.port = options.port ?? 0;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_WEBHOOK_MAX_BODY_BYTES;
    this.feishuWebhookPath = normalizeWebhookPath(options.feishuWebhookPath);
    this.verifier = new SednaWebhookVerifier(options.secret);
    this.onSednaEvent = options.onSednaEvent;
    this.onFeishuWebhook = options.onFeishuWebhook;
    this.getHealth = options.getHealth;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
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

      if (method === "POST" && pathname === "/webhooks/sedna") {
        await this.handleSednaWebhook(req, res);
        return;
      }

      if (method === "POST" && pathname === this.feishuWebhookPath) {
        await this.handleFeishuWebhook(req, res);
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
