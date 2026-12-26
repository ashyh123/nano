import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

export const execFileAsync = promisify(execFile);

export function deriveAudioMimeAndExt(contentTypeHeader: string | null): {
  mimeType: string;
  ext: string;
} {
  const base = contentTypeHeader?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "audio/mpeg" || base === "audio/mp3") {
    return { mimeType: "audio/mpeg", ext: "mp3" };
  }
  if (base === "audio/wav" || base === "audio/x-wav") {
    return { mimeType: "audio/wav", ext: "wav" };
  }
  if (base === "audio/mp4" || base === "audio/m4a" || base === "audio/x-m4a") {
    return { mimeType: "audio/mp4", ext: "m4a" };
  }
  if (base === "audio/webm") {
    return { mimeType: "audio/webm", ext: "webm" };
  }
  if (base === "audio/opus") {
    return { mimeType: "audio/opus", ext: "opus" };
  }
  if (base.startsWith("audio/")) {
    return { mimeType: base, ext: "ogg" };
  }
  return { mimeType: "audio/ogg", ext: "opus" };
}

export function findExecutableOnPath(command: string): string | null {
  if (!command) {
    return null;
  }
  if (command.includes(path.sep)) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue searching PATH
    }
  }
  return null;
}

export function sanitizeAttachmentFileName(fileName: string, fallback: string): string {
  const base = path.basename(fileName).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, "_");
  return base.length > 0 ? base : fallback;
}

export function deriveImageMimeAndExt(contentTypeHeader: string | null): {
  mimeType: string;
  ext: string;
} {
  const base = contentTypeHeader?.split(";")[0]?.trim().toLowerCase() ?? "";
  const mimeType = base.startsWith("image/") ? base : "image/png";
  if (mimeType === "image/jpeg" || mimeType === "image/jpg") {
    return { mimeType, ext: "jpg" };
  }
  if (mimeType === "image/webp") {
    return { mimeType, ext: "webp" };
  }
  if (mimeType === "image/gif") {
    return { mimeType, ext: "gif" };
  }
  return { mimeType, ext: "png" };
}

export function guessImageMimeTypeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".png":
      return "image/png";
    default:
      return "application/octet-stream";
  }
}

export function sanitizeMediaIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}
