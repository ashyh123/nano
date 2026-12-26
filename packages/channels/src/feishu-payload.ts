import crypto from "node:crypto";
import { isPlainRecord } from "./feishu-content.js";

export function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function decryptFeishuPayload(
  encrypted: string,
  encryptKey: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const key = crypto.createHash("sha256").update(encryptKey, "utf8").digest();
    const buf = Buffer.from(encrypted, "base64");
    if (buf.length < 16) {
      return { ok: false, error: "Encrypted payload too short (< 16 bytes)" };
    }
    const iv = buf.subarray(0, 16);
    const ciphertext = buf.subarray(16);
    const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      "utf8",
    );
    const parsed: unknown = JSON.parse(plaintext);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: "Decrypted payload is not a JSON object" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function extractWebhookToken(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  if ("header" in payload && typeof payload.header === "object" && payload.header !== null) {
    if ("token" in payload.header && typeof payload.header.token === "string") {
      return payload.header.token;
    }
  }
  if ("token" in payload && typeof payload.token === "string") {
    return payload.token;
  }
  return undefined;
}

export function extractActionText(value: unknown, option?: string, behaviors?: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && value !== null) {
    if ("command" in value && typeof value.command === "string") {
      return value.command;
    }
    if ("text" in value && typeof value.text === "string") {
      return value.text;
    }
  }
  if (Array.isArray(behaviors)) {
    for (const behavior of behaviors) {
      if (isPlainRecord(behavior) && behavior.type === "callback" && "value" in behavior) {
        return extractActionText(behavior.value, option);
      }
    }
  }
  if (typeof option === "string") {
    return option;
  }
  return JSON.stringify(value ?? "");
}

export function computeCardActionFingerprint(
  token: string | undefined,
  operatorId: string,
  actionValue: unknown,
): string {
  const bucket = Math.floor(Date.now() / 5000);
  const serializedValue =
    typeof actionValue === "string" ? actionValue : JSON.stringify(actionValue ?? null);
  const input = JSON.stringify([token ?? "", operatorId, serializedValue, bucket]);
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}
