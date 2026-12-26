import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RouterImageAttachment } from "@pa/router";
import type { FeishuAdapter } from "./feishu-adapter.js";
import {
  FEISHU_GEMINI_AUDIO_TIMEOUT_MS,
  FEISHU_LOCAL_WHISPER_TIMEOUT_MS,
  MAX_FEISHU_AUDIO_BYTES,
  MAX_FEISHU_FILE_BYTES,
  MAX_FEISHU_FILE_EXCERPT_BYTES,
  MAX_FEISHU_IMAGE_BYTES,
  MAX_FEISHU_UPLOAD_CACHE_SIZE,
  TEXT_LIKE_FILE_EXTENSIONS,
} from "./feishu-constants.js";
import { truncateUtf8Buffer } from "./feishu-content.js";
import {
  deriveAudioMimeAndExt,
  deriveImageMimeAndExt,
  execFileAsync,
  findExecutableOnPath,
  guessImageMimeTypeFromPath,
  sanitizeAttachmentFileName,
  sanitizeMediaIdPart,
} from "./feishu-media-utils.js";
import {
  FeishuGeminiGenerateResponseSchema,
  FeishuImageUploadResponseSchema,
} from "./feishu-schemas.js";
import type { FeishuAudioTranscribeInput, FeishuImageUploadResult } from "./feishu-types.js";

export async function uploadImage(
  self: FeishuAdapter,
  localPath: string,
): Promise<FeishuImageUploadResult> {
  if (!self.outboundImages) {
    return { fallbackNote: `截图无法上传（已禁用出站图片）: ${localPath}` };
  }

  const resolvedPath = path.resolve(localPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    return { fallbackNote: `截图无法上传（文件不存在）: ${localPath}` };
  }
  if (!stat.isFile()) {
    return { fallbackNote: `截图无法上传（不是普通文件）: ${localPath}` };
  }
  if (stat.size <= 0) {
    return { fallbackNote: `截图无法上传（文件为空）: ${localPath}` };
  }
  if (stat.size > MAX_FEISHU_IMAGE_BYTES) {
    return { fallbackNote: `截图无法上传（超过 10MB 限制）: ${localPath}` };
  }

  const cacheKey = `${resolvedPath}:${stat.mtimeMs}`;
  const cachedKey = self.uploadedImageCache.get(cacheKey);
  if (cachedKey) {
    self.uploadedImageCache.delete(cacheKey);
    self.uploadedImageCache.set(cacheKey, cachedKey);
    return { imageKey: cachedKey };
  }

  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(resolvedPath);
  } catch (err) {
    const reason = self.redactSecret(err instanceof Error ? err.message : String(err));
    return { fallbackNote: `截图无法上传（读取失败: ${reason}）: ${localPath}` };
  }

  try {
    const token = await self.getTenantAccessToken();
    const form = new FormData();
    form.append("image_type", "message");
    const mimeType = guessImageMimeTypeFromPath(resolvedPath);
    form.append(
      "image",
      new Blob([new Uint8Array(bytes)], { type: mimeType }),
      path.basename(resolvedPath),
    );
    const url = `${self.apiBaseUrl}/open-apis/im/v1/images`;
    const response = await self.fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
      },
      body: form,
    });

    const rawText = await response.text().catch(() => "");
    let rawJson: unknown;
    try {
      rawJson = rawText ? JSON.parse(rawText) : null;
    } catch {
      rawJson = null;
    }
    const parsed = FeishuImageUploadResponseSchema.safeParse(rawJson);

    if (!response.ok) {
      const apiCode = parsed.success ? parsed.data.code : undefined;
      if (response.status === 403 || apiCode === 99991672) {
        return {
          fallbackNote: `截图无法上传（HTTP ${response.status}${apiCode ? ` / ${apiCode}` : ""} 缺少飞书上传图片权限）: ${localPath}`,
        };
      }
      const detail = parsed.success
        ? (parsed.data.msg ?? `code ${parsed.data.code}`)
        : `HTTP ${response.status}`;
      return {
        fallbackNote: `截图无法上传（${self.redactSecret(detail)}）: ${localPath}`,
      };
    }

    if (!parsed.success || parsed.data.code !== 0 || !parsed.data.data?.image_key) {
      const apiCode = parsed.success ? parsed.data.code : undefined;
      if (apiCode === 99991672) {
        return {
          fallbackNote: `截图无法上传（99991672 缺少飞书上传图片权限）: ${localPath}`,
        };
      }
      const reason = parsed.success
        ? (parsed.data.msg ?? `code ${parsed.data.code}`)
        : "invalid response";
      return {
        fallbackNote: `截图无法上传（${self.redactSecret(reason)}）: ${localPath}`,
      };
    }

    const imageKey = parsed.data.data.image_key;
    self.uploadedImageCache.set(cacheKey, imageKey);
    while (self.uploadedImageCache.size > MAX_FEISHU_UPLOAD_CACHE_SIZE) {
      const oldest = self.uploadedImageCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      self.uploadedImageCache.delete(oldest);
    }
    return { imageKey };
  } catch (err) {
    const reason = self.redactSecret(err instanceof Error ? err.message : String(err));
    return { fallbackNote: `截图无法上传（${reason}）: ${localPath}` };
  }
}

export async function downloadMessageImage(
  self: FeishuAdapter,
  messageId: string,
  imageKey: string,
): Promise<RouterImageAttachment | null> {
  try {
    const token = await self.getTenantAccessToken();
    const url = `${self.apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(imageKey)}?type=image`;
    const response = await self.fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) {
      self.logInfo(
        `[feishu] image download failed message=${messageId} key=${imageKey} status=${response.status}`,
      );
      return null;
    }

    const contentLengthRaw = response.headers.get("content-length");
    if (contentLengthRaw) {
      const contentLength = Number(contentLengthRaw);
      if (Number.isFinite(contentLength) && contentLength > MAX_FEISHU_IMAGE_BYTES) {
        self.logInfo(
          `[feishu] image too large message=${messageId} key=${imageKey} contentLength=${contentLength}`,
        );
        return null;
      }
    }

    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_FEISHU_IMAGE_BYTES) {
      self.logInfo(
        `[feishu] image rejected message=${messageId} key=${imageKey} bytes=${buf.byteLength}`,
      );
      return null;
    }

    const { mimeType, ext } = deriveImageMimeAndExt(response.headers.get("content-type"));
    const safeMsgId = sanitizeMediaIdPart(messageId);
    const safeKey = sanitizeMediaIdPart(imageKey);
    fs.mkdirSync(self.mediaDir, { recursive: true });
    const localPath = path.join(self.mediaDir, `${safeMsgId}-${safeKey}.${ext}`);
    fs.writeFileSync(localPath, buf);

    return {
      mimeType,
      data: buf.toString("base64"),
      localPath,
      name: imageKey,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.logInfo(
      `[feishu] image download error message=${messageId} key=${imageKey}: ${message}`,
    );
    return null;
  }
}

export async function downloadMessageFile(
  self: FeishuAdapter,
  messageId: string,
  fileKey: string,
  fileName: string,
): Promise<{
    fileKey: string;
    fileName: string;
    sizeBytes: number;
    localPath: string;
    isText: boolean;
    excerpt?: string;
    truncated?: boolean;
  } | null> {
  try {
    const token = await self.getTenantAccessToken();
    const url = `${self.apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=file`;
    const response = await self.fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) {
      self.logInfo(
        `[feishu] file download failed message=${messageId} key=${fileKey} status=${response.status}`,
      );
      return null;
    }

    const contentLengthRaw = response.headers.get("content-length");
    if (contentLengthRaw) {
      const contentLength = Number(contentLengthRaw);
      if (Number.isFinite(contentLength) && contentLength > MAX_FEISHU_FILE_BYTES) {
        self.logInfo(
          `[feishu] file too large message=${messageId} key=${fileKey} contentLength=${contentLength}`,
        );
        return null;
      }
    }

    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_FEISHU_FILE_BYTES) {
      self.logInfo(
        `[feishu] file rejected message=${messageId} key=${fileKey} bytes=${buf.byteLength}`,
      );
      return null;
    }

    const safeMsgId = sanitizeMediaIdPart(messageId);
    const safeKey = sanitizeMediaIdPart(fileKey);
    const safeName = sanitizeAttachmentFileName(fileName, safeKey);
    fs.mkdirSync(self.mediaDir, { recursive: true });
    const localPath = path.join(self.mediaDir, `${safeMsgId}-${safeKey}-${safeName}`);
    fs.writeFileSync(localPath, buf);

    const ext = path.extname(fileName).toLowerCase();
    const isText = TEXT_LIKE_FILE_EXTENSIONS.has(ext);
    if (isText) {
      const { text: excerpt, truncated } = truncateUtf8Buffer(buf, MAX_FEISHU_FILE_EXCERPT_BYTES);
      return {
        fileKey,
        fileName,
        sizeBytes: buf.byteLength,
        localPath,
        isText: true,
        excerpt,
        truncated,
      };
    }

    return {
      fileKey,
      fileName,
      sizeBytes: buf.byteLength,
      localPath,
      isText: false,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.logInfo(`[feishu] file download error message=${messageId} key=${fileKey}: ${message}`);
    return null;
  }
}

export async function downloadMessageAudio(
  self: FeishuAdapter,
  messageId: string,
  fileKey: string,
): Promise<{ bytes: Buffer; mimeType: string; localPath: string } | null> {
  try {
    const token = await self.getTenantAccessToken();
    const url = `${self.apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=file`;
    const response = await self.fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) {
      self.logInfo(
        `[feishu] audio download failed message=${messageId} key=${fileKey} status=${response.status}`,
      );
      return null;
    }

    const contentLengthRaw = response.headers.get("content-length");
    if (contentLengthRaw) {
      const contentLength = Number(contentLengthRaw);
      if (Number.isFinite(contentLength) && contentLength > MAX_FEISHU_AUDIO_BYTES) {
        self.logInfo(
          `[feishu] audio too large message=${messageId} key=${fileKey} contentLength=${contentLength}`,
        );
        return null;
      }
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_FEISHU_AUDIO_BYTES) {
      self.logInfo(
        `[feishu] audio rejected message=${messageId} key=${fileKey} bytes=${bytes.byteLength}`,
      );
      return null;
    }

    const { mimeType, ext } = deriveAudioMimeAndExt(response.headers.get("content-type"));
    const safeMsgId = sanitizeMediaIdPart(messageId);
    const safeKey = sanitizeMediaIdPart(fileKey);
    fs.mkdirSync(self.mediaDir, { recursive: true });
    const localPath = path.join(self.mediaDir, `${safeMsgId}-${safeKey}.${ext}`);
    fs.writeFileSync(localPath, bytes);
    return { bytes, mimeType, localPath };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.logInfo(`[feishu] audio download error message=${messageId} key=${fileKey}: ${message}`);
    return null;
  }
}

export async function transcribeAudio(
  self: FeishuAdapter,
  input: FeishuAudioTranscribeInput,
): Promise<string | undefined> {
  if (self.audioTranscriber) {
    try {
      const custom = await self.audioTranscriber(input);
      const trimmed = custom?.trim();
      return trimmed && trimmed.length > 0 ? trimmed : undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      self.logInfo(`[feishu] custom audioTranscriber error: ${message}`);
      return undefined;
    }
  }

  const localTranscript = await self.transcribeAudioWithLocalWhisper(input.localPath);
  if (localTranscript) {
    return localTranscript;
  }

  const geminiTranscript = await self.transcribeAudioWithGemini(input.bytes, input.mimeType);
  if (geminiTranscript) {
    return geminiTranscript;
  }

  return undefined;
}

export async function transcribeAudioWithLocalWhisper(
  self: FeishuAdapter,
  localPath: string,
): Promise<string | undefined> {
  if (self.localWhisperCommand === null) {
    return undefined;
  }
  const candidates = self.localWhisperCommand
    ? [self.localWhisperCommand]
    : ["mlx_whisper", "whisper"];
  let executable: string | null = null;
  let isMlxWhisper = false;
  for (const candidate of candidates) {
    const found = findExecutableOnPath(candidate);
    if (found) {
      executable = found;
      isMlxWhisper = path.basename(found).includes("mlx_whisper");
      break;
    }
  }
  if (!executable) {
    return undefined;
  }

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-whisper-"));
  try {
    const args = isMlxWhisper
      ? [localPath, "--output-format", "txt", "--output-dir", outDir]
      : [localPath, "--output_format", "txt", "--output_dir", outDir, "--fp16", "False"];
    await execFileAsync(executable, args, {
      timeout: FEISHU_LOCAL_WHISPER_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    });
    const stem = path.basename(localPath, path.extname(localPath));
    const txtPath = path.join(outDir, `${stem}.txt`);
    if (!fs.existsSync(txtPath)) {
      return undefined;
    }
    const text = fs.readFileSync(txtPath, "utf8").trim();
    return text.length > 0 ? text : undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.logInfo(`[feishu] local whisper transcription failed: ${message}`);
    return undefined;
  } finally {
    try {
      fs.rmSync(outDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
}

export async function transcribeAudioWithGemini(
  self: FeishuAdapter,
  bytes: Buffer,
  mimeType: string,
): Promise<string | undefined> {
  const apiKey = self.geminiApiKey !== undefined ? self.geminiApiKey : process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey.trim().length === 0) {
    return undefined;
  }

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), FEISHU_GEMINI_AUDIO_TIMEOUT_MS);
  if (typeof timeoutHandle.unref === "function") {
    timeoutHandle.unref();
  }

  try {
    const url = `${self.geminiApiBaseUrl}/v1beta/models/${encodeURIComponent(self.geminiAudioModel)}:generateContent`;
    const response = await self.fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-goog-api-key": apiKey.trim(),
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: "Transcribe the spoken audio accurately in its original language. Return only the transcript text.",
              },
              {
                inlineData: {
                  mimeType,
                  data: bytes.toString("base64"),
                },
              },
            ],
          },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      self.logInfo(`[feishu] Gemini audio transcription HTTP ${response.status}`);
      return undefined;
    }
    const rawJson: unknown = await response.json();
    const parsed = FeishuGeminiGenerateResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      return undefined;
    }
    const parts = parsed.data.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .map((part) => part.text ?? "")
      .join("")
      .trim();
    return text.length > 0 ? text : undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.logInfo(`[feishu] Gemini audio transcription failed: ${message}`);
    return undefined;
  } finally {
    clearTimeout(timeoutHandle);
  }
}
