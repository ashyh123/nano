import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export const FEISHU_LAST_TARGET_FILENAME = "feishu-last-target.json";

const FeishuLastTargetSchema = z.object({
  receiveId: z.string().trim().min(1),
  updatedAt: z.string().optional(),
});

export function loadFeishuLastTarget(
  dataDir: string,
): { receiveId: string; updatedAt?: string } | null {
  const filePath = path.join(dataDir, FEISHU_LAST_TARGET_FILENAME);
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const parsed = FeishuLastTargetSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function saveFeishuLastTarget(dataDir: string, receiveId: string): void {
  const trimmed = receiveId.trim();
  if (!trimmed) {
    return;
  }
  const filePath = path.join(dataDir, FEISHU_LAST_TARGET_FILENAME);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const payload = JSON.stringify(
      { receiveId: trimmed, updatedAt: new Date().toISOString() },
      null,
      2,
    );
    fs.writeFileSync(tmpPath, `${payload}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }
}
