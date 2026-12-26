import type { CapabilityTier } from "@pa/protocol";
import { detectHighRiskCommand } from "./command-risk.js";
import type { WorkerContext } from "./supervisor.js";

export type ActionRiskLevel = "read_only" | "mutating" | "high_risk";

export interface ApprovalAction {
  kind: "bash" | "browser" | "external_send" | "file_delete" | "other";
  summary: string;
  detail: string;
  target?: string;
}

export interface ApprovalDecision {
  risk: ActionRiskLevel;
  capabilityTier: CapabilityTier;
  requiresApproval: boolean;
  requiresUndoCheckpoint?: boolean;
  reason?: string;
}

export interface ApprovalPolicyConfig {
  mode: "strict" | "balanced" | "permissive";
  autoAllowReversibleLocal?: boolean;
}

export interface SelfTerminationCheckResult {
  blocked: boolean;
  reason?: string;
}

const KILL_PRIMITIVE_RE = /(?:^|[\s;&|(`])(?:\/(?:usr\/)?bin\/)?(?:kill|pkill|killall)\b/i;
const LAUNCHCTL_STOP_RE = /\blaunchctl\s+(?:stop|unload|kickstart|bootout)\b/i;
const PPID_TARGET_RE = /(?:^|[\s"'])\$\{?PPID\}?(?=$|[\s"'|;&)])/;
const DAEMON_NAME_TARGET_RE =
  /(?:pa-daemon|packages\/channels\/dist\/daemon(?:\.js)?|dist\/daemon\.js|\bdaemon\.js\b)/i;
const INDISCRIMINATE_NODE_KILL_RE =
  /(?:^|[\s;&|(`])(?:\/(?:usr\/)?bin\/)?(?:pkill|killall)\b[^\n;|&]*\bnode\b/i;

/**
 * Pure guardrail detecting shell or inline-script commands that would kill or
 * restart the current `pa-daemon` process (including its parent PID or all
 * `node` processes). Read-only checks (`ps`, `pgrep`) and unrelated PIDs pass.
 */
export function detectDaemonSelfTermination(
  command: string,
  options?: { selfPid?: number },
): SelfTerminationCheckResult {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return { blocked: false };
  }

  const selfPid = options?.selfPid ?? process.pid;
  const inlineKillRe = new RegExp(`\\b(?:process|os)\\.kill\\s*\\(\\s*${selfPid}\\b`);
  if (inlineKillRe.test(trimmed)) {
    return {
      blocked: true,
      reason: `Inline process/os.kill targeting current pa-daemon PID ${selfPid}`,
    };
  }

  const hasKillPrimitive = KILL_PRIMITIVE_RE.test(trimmed) || LAUNCHCTL_STOP_RE.test(trimmed);
  if (!hasKillPrimitive) {
    return { blocked: false };
  }

  const selfPidTokenRe = new RegExp(`(?:^|[\\s,;])(${selfPid})(?=$|[\\s;|&),])`);
  if (selfPidTokenRe.test(trimmed)) {
    return {
      blocked: true,
      reason: `Blocked self-termination: command sends a signal to current pa-daemon PID ${selfPid}`,
    };
  }

  if (PPID_TARGET_RE.test(trimmed)) {
    return {
      blocked: true,
      reason: "Blocked self-termination: command targets parent daemon via $PPID",
    };
  }

  if (DAEMON_NAME_TARGET_RE.test(trimmed)) {
    return {
      blocked: true,
      reason: "Blocked self-termination: command terminates pa-daemon / daemon.js",
    };
  }

  if (INDISCRIMINATE_NODE_KILL_RE.test(trimmed)) {
    return {
      blocked: true,
      reason:
        "Blocked self-termination: indiscriminate pkill/killall of node processes would terminate pa-daemon",
    };
  }

  return { blocked: false };
}

const DEFAULT_POLICY: ApprovalPolicyConfig = { mode: "balanced" };

const HIGH_RISK_BASH_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\b/i,
    reason: "Recursive force delete (rm -rf)",
  },
  { pattern: /\bgit\s+push\b[^\n]*(\s--force\b|\s-f\b)/i, reason: "Force push to git remote" },
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: "Hard reset discarding uncommitted changes" },
  { pattern: /(^|\s)sudo\s+/i, reason: "Privileged sudo command execution" },
  { pattern: /\bchmod\s+777\b/i, reason: "World-writable permission change (chmod 777)" },
  { pattern: /\bmkfs(\.[a-z0-9]+)?\b/i, reason: "Filesystem formatting command (mkfs)" },
  { pattern: /\bdd\s+if=/i, reason: "Raw disk/block write via dd" },
  { pattern: /\bcurl\b[^\n]*-X\s*(DELETE|PUT|POST)\b/i, reason: "Mutating HTTP request via curl" },
  { pattern: /\b(drop\s+table|delete\s+from)\b/i, reason: "Destructive SQL statement" },
];

const HIGH_RISK_BROWSER_OR_EXTERNAL_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern:
      /\b(send\s+(email|message|tweet|post)|publish|submit\s+payment|checkout|delete\s+account)\b/i,
    reason: "External send, publish, payment, or account deletion action",
  },
  {
    pattern: /(发送邮件|发送消息|群发|发布|提交订单|支付|付款|转账|注销账号|删除账号)/,
    reason: "涉及对外发送、支付转账或账号删除的高风险操作",
  },
];

const READ_ONLY_BASH_PREFIXES = [
  "ls",
  "cat",
  "head",
  "tail",
  "grep",
  "rg",
  "find",
  "pwd",
  "echo",
  "which",
  "git status",
  "git log",
  "git diff",
  "git branch",
  "pa-ledger",
  "sedna context",
  "sedna status",
  "sedna doctor",
];

const SHELL_METACHAR_OR_NEWLINE_RE = /[;|&><`\r\n]|\$\(/;
/** Flags that make an otherwise read-only prefix write files or run programs. */
const WRITE_CAPABLE_READ_COMMAND_RE =
  /^(?:git\s+branch\b.*\s(?:-[dDmMcCf]|--(?:delete|move|copy|force))\b|git\s.*\s--output\b|rg\s.*--pre\b)/;
const DANGEROUS_FIND_FLAG_RE = /(?:^|\s)-(?:exec|execdir|ok|okdir|delete)(?=\s|$)/;

function classifyRisk(action: ApprovalAction): { risk: ActionRiskLevel; reason?: string } {
  const combined = `${action.summary}\n${action.detail}\n${action.target ?? ""}`;

  if (action.kind === "file_delete" || action.kind === "external_send") {
    return {
      risk: "high_risk",
      reason: `High-risk action (${action.kind}): ${action.summary}`,
    };
  }

  for (const rule of HIGH_RISK_BASH_PATTERNS) {
    if (rule.pattern.test(combined)) {
      return { risk: "high_risk", reason: rule.reason };
    }
  }

  for (const rule of HIGH_RISK_BROWSER_OR_EXTERNAL_PATTERNS) {
    if (rule.pattern.test(combined)) {
      return { risk: "high_risk", reason: rule.reason };
    }
  }

  if (action.kind === "bash") {
    const reason = detectHighRiskCommand(action.detail);
    if (reason) {
      return { risk: "high_risk", reason };
    }

    const trimmed = action.detail.trim();
    const isFind = trimmed === "find" || trimmed.startsWith("find ");
    if (
      !SHELL_METACHAR_OR_NEWLINE_RE.test(trimmed) &&
      !(isFind && DANGEROUS_FIND_FLAG_RE.test(trimmed)) &&
      !WRITE_CAPABLE_READ_COMMAND_RE.test(trimmed) &&
      READ_ONLY_BASH_PREFIXES.some(
        (prefix) => trimmed === prefix || trimmed.startsWith(`${prefix} `),
      )
    ) {
      return { risk: "read_only" };
    }
  }

  if (action.kind === "browser") {
    const lower = combined.toLowerCase();
    if (
      /\b(read|open|collect|snapshot|inspect|list|search|check|status)\b/.test(lower) &&
      !/\b(fill|click|submit|delete|remove|update|create)\b/.test(lower)
    ) {
      return { risk: "read_only" };
    }
  }

  return { risk: "mutating" };
}

function riskToCapabilityTier(risk: ActionRiskLevel): CapabilityTier {
  if (risk === "read_only") return "read_only";
  if (risk === "mutating") return "reversible_local";
  return "irreversible_external";
}

export function evaluateActionRisk(
  action: ApprovalAction,
  config: ApprovalPolicyConfig = DEFAULT_POLICY,
): ApprovalDecision {
  const { risk, reason } = classifyRisk(action);
  const capabilityTier = riskToCapabilityTier(risk);

  if (config.autoAllowReversibleLocal === true && capabilityTier === "reversible_local") {
    return {
      risk,
      capabilityTier,
      requiresApproval: false,
      requiresUndoCheckpoint: true,
      reason: reason ?? "Auto-allowed reversible local action; undo checkpoint required",
    };
  }

  if (config.mode === "permissive") {
    return { risk, capabilityTier, requiresApproval: false };
  }
  if (config.mode === "strict") {
    return {
      risk,
      capabilityTier,
      requiresApproval: risk !== "read_only",
      reason:
        risk !== "read_only"
          ? (reason ?? `Strict policy requires approval for ${risk} action`)
          : undefined,
    };
  }
  // balanced (default)
  return {
    risk,
    capabilityTier,
    requiresApproval: risk === "high_risk",
    reason: risk === "high_risk" ? reason : undefined,
  };
}

export function isApprovalGranted(payload: unknown): boolean {
  if (payload === true) return true;
  if (typeof payload === "object" && payload !== null) {
    return (payload as { approved?: unknown }).approved === true;
  }
  return false;
}

export async function requestApprovalIfNeeded(
  ctx: WorkerContext,
  action: ApprovalAction,
  config: ApprovalPolicyConfig = DEFAULT_POLICY,
): Promise<{ approved: boolean; decision: ApprovalDecision }> {
  const decision = evaluateActionRisk(action, config);
  if (!decision.requiresApproval) {
    return { approved: true, decision };
  }

  ctx.emitBlock({
    blockKind: "approval_required",
    reason: decision.reason ?? action.summary,
    resumeHint: `Approve with /approve ${ctx.taskId} or reject with /deny ${ctx.taskId}`,
  });

  const payload = await ctx.waitForResume();
  return {
    approved: isApprovalGranted(payload),
    decision,
  };
}
