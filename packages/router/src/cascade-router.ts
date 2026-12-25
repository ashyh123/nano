import type { ExecutionModePreset, PrivacyTier } from "@pa/protocol";
import type { LocalMlxProvider } from "@pa/workers";

export type CascadeTier =
  "local_mlx" | "cloud_fast" | "cloud_frontier" | "blocked_local_unavailable";

export const EXECUTION_MODE_THRESHOLDS: Record<ExecutionModePreset, number> = {
  fast: 0.85,
  balanced: 0.68,
  ultimate: 0.25,
};

export interface CascadeInput {
  userMessage: string;
  isHeartbeat?: boolean;
  isRework?: boolean;
  previousToolCalls?: number;
  retrievedTiers?: PrivacyTier[];
  hasImages?: boolean;
  mode?: ExecutionModePreset;
}

export interface CascadeDecision {
  tier: CascadeTier;
  modelId: string;
  difficultyScore: number;
  reasons: string[];
  localAvailable: boolean;
  blocked?: boolean;
}

export interface CascadeRouterOptions {
  localProvider?: LocalMlxProvider | null;
  localModel?: string;
  fastCloudModel: string;
  frontierCloudModel: string;
  escalateThreshold?: number;
  mode?: ExecutionModePreset;
}

export const DEFAULT_CASCADE_ESCALATE_THRESHOLD = 0.68;

const DEFAULT_LOCAL_MODEL = "qwen3-4b";
const PII_SHORT_MAX_CHARS = 500;

const PII_PATTERN = /身份证|银行卡|密码|私钥|\bSSN\b|local[\s_-]+only|仅本地/i;
const CODE_ARCH_PATTERN =
  /```|\b(?:refactor|architect(?:ure)?|migration|redesign|deadlock|race[\s_-]+condition|concurren(?:cy|t)|security[\s_-]+audit|root[\s_-]+cause|benchmark|performance|stack[\s_-]+trace|algorithm|typescript|sql|sqlite|schema|compiler|kernel)\b|重构|架构|迁移|并发|死锁|安全审计|根因|性能|排查|算法/i;
const MULTI_STEP_PATTERN =
  /\b(?:step[\s_-]+by[\s_-]+step|multi[\s_-]*step|pipeline|workflow|across[\s_-]+multiple|batch|parallel|and[\s_-]+then|after[\s_-]+that|end[\s_-]+to[\s_-]+end)\b|first\b[\s\S]{0,80}\bthen\b|分步|多步|流水线|批量|并行|然后|先[\s\S]{0,40}再/i;

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function roundScore(value: number): number {
  return Math.round(clampUnit(value) * 1000) / 1000;
}

/**
 * Deterministic 0..1 turn difficulty scorer for the 4-tier CascadeRouter.
 */
export function scoreTurnDifficulty(input: CascadeInput): {
  score: number;
  reasons: string[];
  hasPii: boolean;
} {
  const message = input.userMessage ?? "";
  const trimmed = message.trim();
  const reasons: string[] = [];
  const hasPii = PII_PATTERN.test(trimmed);

  if (hasPii) {
    reasons.push("pii_detected");
  }

  if (input.isHeartbeat) {
    reasons.push("heartbeat");
    return {
      score: 0.05,
      reasons,
      hasPii,
    };
  }

  let score = 0.1;

  if (trimmed.length >= 800) {
    score += 0.28;
    reasons.push("long_input");
  } else if (trimmed.length >= 300) {
    score += 0.16;
    reasons.push("medium_input");
  } else if (trimmed.length >= 120) {
    score += 0.06;
  }

  if (CODE_ARCH_PATTERN.test(trimmed)) {
    score += 0.34;
    reasons.push("code_or_architecture");
  }

  if (MULTI_STEP_PATTERN.test(trimmed)) {
    score += 0.22;
    reasons.push("multi_step_cues");
  }

  const previousToolCalls =
    typeof input.previousToolCalls === "number" && Number.isFinite(input.previousToolCalls)
      ? Math.max(0, Math.floor(input.previousToolCalls))
      : 0;
  if (previousToolCalls >= 3) {
    score += 0.24;
    reasons.push("previous_tool_calls");
  } else if (previousToolCalls >= 1) {
    score += 0.1;
    reasons.push("previous_tool_calls");
  }

  if (input.isRework) {
    score += 0.35;
    reasons.push("rework");
  }

  return {
    score: roundScore(score),
    reasons,
    hasPii,
  };
}

/**
 * Adaptive Cascade Router choosing between local MLX, fast cloud, and frontier cloud models.
 */
export class CascadeRouter {
  readonly localProvider: LocalMlxProvider | null;
  readonly localModel: string;
  readonly fastCloudModel: string;
  readonly frontierCloudModel: string;
  escalateThreshold: number;
  private mode: ExecutionModePreset;
  private readonly hasExplicitThreshold: boolean;

  constructor(options: CascadeRouterOptions) {
    this.localProvider = options.localProvider ?? null;
    this.localModel =
      options.localModel?.trim() || options.localProvider?.model?.trim() || DEFAULT_LOCAL_MODEL;
    this.fastCloudModel = options.fastCloudModel;
    this.frontierCloudModel = options.frontierCloudModel;
    this.mode = options.mode ?? "balanced";
    const rawThreshold = options.escalateThreshold;
    this.hasExplicitThreshold = typeof rawThreshold === "number" && Number.isFinite(rawThreshold);
    this.escalateThreshold = this.hasExplicitThreshold
      ? clampUnit(rawThreshold as number)
      : EXECUTION_MODE_THRESHOLDS[this.mode];
  }

  getMode(): ExecutionModePreset {
    return this.mode;
  }

  setMode(mode: ExecutionModePreset): void {
    this.mode = mode;
    if (!this.hasExplicitThreshold) {
      this.escalateThreshold = EXECUTION_MODE_THRESHOLDS[mode];
    }
  }

  async decide(input: CascadeInput): Promise<CascadeDecision> {
    const scored = scoreTurnDifficulty(input);
    const reasons = [...scored.reasons];

    let localAvailable = false;
    if (this.localProvider) {
      try {
        const health = await this.localProvider.probeHealth();
        localAvailable = Boolean(health.ok);
      } catch {
        localAvailable = false;
      }
    }

    const hasLocalOnlyTaint = Boolean(
      input.retrievedTiers?.some(
        (tier) => tier === "local_only_sensitive" || tier === "never_ingest",
      ),
    );
    if (hasLocalOnlyTaint) {
      reasons.push("local_only_memory_taint");
      if (localAvailable) {
        return {
          tier: "local_mlx",
          modelId: this.localModel,
          difficultyScore: scored.score,
          reasons,
          localAvailable: true,
        };
      }
      // Fail closed: NEVER send local_only_sensitive memory to cloud models.
      reasons.push("local_unavailable_blocked");
      return {
        tier: "blocked_local_unavailable",
        modelId: "",
        difficultyScore: scored.score,
        reasons,
        localAvailable: false,
        blocked: true,
      };
    }

    const effectiveThreshold =
      input.mode !== undefined ? EXECUTION_MODE_THRESHOLDS[input.mode] : this.escalateThreshold;

    if (input.hasImages) {
      reasons.push("has_images");
    }

    const isShortPiiTurn =
      scored.hasPii &&
      !input.isRework &&
      scored.score < effectiveThreshold &&
      (input.userMessage ?? "").trim().length <= PII_SHORT_MAX_CHARS;

    if (!input.hasImages && (input.isHeartbeat || isShortPiiTurn)) {
      if (localAvailable) {
        return {
          tier: "local_mlx",
          modelId: this.localModel,
          difficultyScore: scored.score,
          reasons,
          localAvailable: true,
        };
      }
      reasons.push("local_unavailable_fallback");
      return {
        tier: "cloud_fast",
        modelId: this.fastCloudModel,
        difficultyScore: scored.score,
        reasons,
        localAvailable: false,
      };
    }

    if (input.isRework || scored.score >= effectiveThreshold) {
      if (scored.score >= effectiveThreshold && !reasons.includes("difficulty_above_threshold")) {
        reasons.push("difficulty_above_threshold");
      }
      return {
        tier: "cloud_frontier",
        modelId: this.frontierCloudModel,
        difficultyScore: scored.score,
        reasons,
        localAvailable,
      };
    }

    reasons.push("routine_fast");
    return {
      tier: "cloud_fast",
      modelId: this.fastCloudModel,
      difficultyScore: scored.score,
      reasons,
      localAvailable,
    };
  }
}
