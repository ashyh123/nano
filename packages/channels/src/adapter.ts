import crypto from "node:crypto";
import type { LayeredCard } from "@pa/protocol";
import { z } from "zod";

export interface ChannelInboundMessage {
  id: string;
  channel: string;
  senderId: string;
  text: string;
  sessionId?: string;
  metadata?: Record<string, unknown>;
  receivedAt: string;
}

export type ChannelMessageHandler = (message: ChannelInboundMessage) => Promise<void> | void;

export interface ChannelAdapter {
  readonly channelName: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  sendCard(card: LayeredCard): Promise<void>;
  onMessage(handler: ChannelMessageHandler): void;
}

export const TelegramAdapterConfigSchema = z.object({
  botToken: z.string().min(1),
  allowedChatIds: z.array(z.string().min(1)).optional(),
  webhookUrl: z.string().url().optional(),
  webhookSecret: z.string().min(1).optional(),
  pollingIntervalMs: z.number().int().positive().optional(),
});
export type TelegramAdapterConfig = z.infer<typeof TelegramAdapterConfigSchema>;

export const FeishuAdapterConfigSchema = z.object({
  appId: z.string().min(1),
  appSecret: z.string().min(1),
  verificationToken: z.string().min(1).optional(),
  encryptKey: z.string().min(1).optional(),
  webhookPath: z.string().min(1).optional(),
  connectionMode: z.enum(["websocket", "webhook"]).optional(),
});
export type FeishuAdapterConfig = z.infer<typeof FeishuAdapterConfigSchema>;

/**
 * Verifies a Sedna webhook HMAC-SHA256 signature (`X-Sedna-Signature-256: sha256=<hex>`)
 * using constant-time comparison (`crypto.timingSafeEqual`).
 */
export function verifySednaSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !secret) {
    return false;
  }

  const prefix = "sha256=";
  if (!signatureHeader.startsWith(prefix)) {
    return false;
  }

  const providedHex = signatureHeader.slice(prefix.length).trim();
  if (!/^[0-9a-fA-F]{64}$/.test(providedHex)) {
    return false;
  }

  const expectedDigest = crypto.createHmac("sha256", secret).update(rawBody).digest();
  const providedDigest = Buffer.from(providedHex, "hex");

  if (expectedDigest.length !== providedDigest.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

export class SednaWebhookVerifier {
  private readonly secret: string;

  constructor(secret: string) {
    if (!secret) {
      throw new Error("SednaWebhookVerifier requires a non-empty secret");
    }
    this.secret = secret;
  }

  verify(rawBody: string | Buffer, signatureHeader: string | undefined): boolean {
    return verifySednaSignature(rawBody, signatureHeader, this.secret);
  }

  static verifySignature(
    rawBody: string | Buffer,
    signatureHeader: string | undefined,
    secret: string,
  ): boolean {
    return verifySednaSignature(rawBody, signatureHeader, secret);
  }
}
