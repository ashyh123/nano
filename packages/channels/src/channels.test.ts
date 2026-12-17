import crypto from "node:crypto";
import type { LayeredCard } from "@pa/protocol";
import { describe, expect, it } from "vitest";
import { SednaWebhookVerifier, verifySednaSignature } from "./adapter.js";
import { formatLayeredCard, formatLayeredCards } from "./formatter.js";

describe("LayeredCard formatter", () => {
  it("formats [Dialogue], [Task], [System], and [Memory Provenance] cards cleanly", () => {
    const now = "2026-12-17T00:00:00.000Z";
    const cards: LayeredCard[] = [
      {
        id: "c1",
        kind: "dialogue",
        title: "Router Reply",
        body: "Hello from router.",
        provenance: [],
        createdAt: now,
      },
      {
        id: "c2",
        kind: "task",
        title: "Worker Verified",
        body: "Tests passed",
        taskId: "task-1",
        status: "verified",
        provenance: [],
        actions: [{ id: "a1", label: "Resume", command: "/resume task-1" }],
        createdAt: now,
      },
      {
        id: "c3",
        kind: "system",
        title: "Notice",
        body: "Offline mode",
        provenance: [],
        createdAt: now,
      },
      {
        id: "c4",
        kind: "memory",
        title: "Memory Provenance",
        body: "Grounded on 1 item",
        provenance: [
          {
            layer: "L1_SLOT",
            refId: "timezone",
            label: "timezone=UTC",
            score: 0.95,
            timestamp: now,
          },
        ],
        createdAt: now,
      },
    ];

    const out = formatLayeredCards(cards);
    expect(out).toContain("[Dialogue] Router Reply");
    expect(out).toContain("[Task] Worker Verified (task=task-1, status=verified)");
    expect(out).toContain("Resume: /resume task-1");
    expect(out).toContain("[System] Notice");
    expect(out).toContain("[Memory Provenance] Memory Provenance");
    expect(out).toContain("[L1_SLOT] timezone=UTC (ref=timezone, score=0.950)");
  });

  it("supports optional ANSI color formatting", () => {
    const card: LayeredCard = {
      id: "c-color",
      kind: "task",
      title: "Running",
      body: "Working",
      provenance: [],
      createdAt: "2026-12-17T00:00:00.000Z",
    };
    const formatted = formatLayeredCard(card, { color: true, showTimestamp: true });
    expect(formatted).toContain("\x1b[33m[Task]\x1b[0m");
    expect(formatted).toContain("2026-12-17T00:00:00.000Z");
  });
});

describe("SednaWebhookVerifier", () => {
  const secret = "super-secret-sedna-key";
  const payload = JSON.stringify({ event: "handoff", spaceId: "sp-1" });

  function sign(body: string | Buffer, key: string): string {
    const hex = crypto.createHmac("sha256", key).update(body).digest("hex");
    return `sha256=${hex}`;
  }

  it("accepts a valid HMAC-SHA256 signature", () => {
    const sig = sign(payload, secret);
    const verifier = new SednaWebhookVerifier(secret);

    expect(verifySednaSignature(payload, sig, secret)).toBe(true);
    expect(verifier.verify(Buffer.from(payload, "utf8"), sig)).toBe(true);
  });

  it("rejects missing, malformed, or wrong-prefix signatures", () => {
    expect(verifySednaSignature(payload, undefined, secret)).toBe(false);
    expect(verifySednaSignature(payload, "", secret)).toBe(false);
    expect(verifySednaSignature(payload, "md5=1234", secret)).toBe(false);
    expect(verifySednaSignature(payload, "sha256=not-hex", secret)).toBe(false);
    expect(verifySednaSignature(payload, "sha256=abcd", secret)).toBe(false);
  });

  it("rejects tampered payloads and wrong secrets", () => {
    const sig = sign(payload, secret);
    const tampered = JSON.stringify({ event: "handoff", spaceId: "sp-2" });

    expect(verifySednaSignature(tampered, sig, secret)).toBe(false);
    expect(verifySednaSignature(payload, sig, "wrong-secret")).toBe(false);
  });
});
