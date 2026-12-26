import os from "node:os";
import path from "node:path";
import type { CardKind } from "@pa/protocol";

export const DEFAULT_FEISHU_API_BASE_URL = "https://open.feishu.cn";

export const DEFAULT_GEMINI_API_BASE_URL = "https://generativelanguage.googleapis.com";

export const DEFAULT_GEMINI_AUDIO_MODEL = "gemini-2.5-flash";

export const DEFAULT_TOKEN_EXPIRE_SECONDS = 7200;

export const DEFAULT_FEISHU_MEDIA_DIR = path.join(os.tmpdir(), "pa-feishu-media");

export const MAX_FEISHU_IMAGE_BYTES = 10 * 1024 * 1024;

export const MAX_FEISHU_FILE_BYTES = 10 * 1024 * 1024;

export const MAX_FEISHU_AUDIO_BYTES = 10 * 1024 * 1024;

export const MAX_FEISHU_FILE_EXCERPT_BYTES = 8 * 1024;

export const MAX_FEISHU_MERGE_FORWARD_MESSAGES = 30;

export const MAX_FEISHU_MERGE_FORWARD_BYTES = 8 * 1024;

export const FEISHU_MERGE_FORWARD_TIMEOUT_MS = 5_000;

export const FEISHU_LOCAL_WHISPER_TIMEOUT_MS = 60_000;

export const FEISHU_GEMINI_AUDIO_TIMEOUT_MS = 30_000;

export const MAX_FEISHU_CARD_BODY_BYTES = 12_000;

export const MAX_FEISHU_QUOTED_TEXT_CHARS = 500;

export const FEISHU_PARENT_MESSAGE_TIMEOUT_MS = 2_000;

export const MAX_FEISHU_POST_IMAGES = 5;

export const MAX_FEISHU_OUTBOUND_IMAGES = 4;

export const MAX_FEISHU_UPLOAD_CACHE_SIZE = 100;

export const MAX_CARDKIT_TRACKED_SIZE = 500;

export const UNREPLIABLE_FEISHU_ERROR_CODES = new Set([230001, 230011]);

export const DEFAULT_FEISHU_IMAGE_PROMPT = "（用户发送了一张图片，请结合图片内容回复或处理）";

export const TEXT_LIKE_FILE_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".json",
  ".csv",
  ".log",
  ".ts",
  ".js",
  ".py",
  ".yaml",
  ".yml",
]);

export const UNSUPPORTED_MESSAGE_LABELS: Record<string, string> = {
  media: "视频/媒体",
  sticker: "表情贴纸",
  location: "位置",
  share_chat: "群名片",
  share_user: "个人名片",
};

export const FEISHU_HEADER_TEMPLATES: Record<CardKind, string> = {
  dialogue: "blue",
  task: "purple",
  system: "grey",
  memory: "green",
};
