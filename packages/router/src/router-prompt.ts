import {
  boundRuntimeSkeleton,
  type L0CoreResult,
  type RenderDreamedZoneBResult,
  SYSTEM_PROMPT_TOTAL_MAX_BYTES,
  ZONE_C_RUNTIME_MAX_BYTES,
} from "@pa/memory";
import type { ProceduralRecipe, ProjectItem } from "@pa/protocol";

export const DEFAULT_ROUTER_RUNTIME_SKELETON = `## Router Runtime (Zone C)
Nano Thin Router. Fast Triage: answer Q&A/status directly.

### Worker Routing (dispatch_worker)
Priority: direct -> headless (shell) -> ego (browser) -> cua (GUI) -> herdr (auto: agy->codex->devin) / pi (worktree).
- headless: literal shell cmd only (e.g. git status).
- ego: EgoLite browser; task.handOff() on login/2FA/CAPTCHA.
- cua: macOS GUI (WeChat, Calendar, Finder, Settings).
- herdr: default auto (agy->codex->devin; agy=gemini); pin if asked.
- pi: isolated worktree coding/research (NL).
- dreaming: nightly Zone B consolidation (dream_status).

### Tool Routing
- Memory L1: memory_recall; memory_write (write-bound) ONLY on "记住..."/"remember...". Routine: offline Dreaming.
- Archive L3: obelisk_search, ledger.
- PTC: run_code (sandbox JS for multi-tool read/filter).
- Dreaming: dream_status (diff, L0 proposals).
- Reminders: reminder (schedule|list|cancel).
- Workers: dispatch_worker, message_worker, inspect_worker (<=2KB), resume_blocked_task.
- Batch: dispatch_batch (parallel, default wakeMode=all).
- Worktrees: worktree (list|merge|discard).

### Routing Records & Calm
- Routing records: route, worker, latency, reworks, outcomes.
- Stay calm: coalesce updates, no spam, respect circuit breaker.

### Style
- Plain reply; hide internal terms (L1, Zone B, tools, IDs) unless asked.
- pa-daemon pushes finished/blocked tasks.`;

export function composeBoundedRuntimeSkeleton(
  l0: L0CoreResult,
  zoneB: RenderDreamedZoneBResult,
  extraRuntime?: string,
): string {
  const trimmedExtra = extraRuntime?.trim() ?? "";
  const cleanedExtra = trimmedExtra.includes(DEFAULT_ROUTER_RUNTIME_SKELETON)
    ? trimmedExtra.replace(DEFAULT_ROUTER_RUNTIME_SKELETON, "").trim()
    : trimmedExtra;
  const raw =
    cleanedExtra.length === 0
      ? DEFAULT_ROUTER_RUNTIME_SKELETON
      : `${DEFAULT_ROUTER_RUNTIME_SKELETON}\n\n${cleanedExtra}`;

  const prefixBytes = l0.bytes + (zoneB.text.length > 0 ? 2 + zoneB.bytes : 0);
  const maxZoneCBytes = Math.max(
    0,
    Math.min(ZONE_C_RUNTIME_MAX_BYTES, SYSTEM_PROMPT_TOTAL_MAX_BYTES - prefixBytes - 2),
  );
  return boundRuntimeSkeleton(raw, maxZoneCBytes).text;
}

export const LEARNED_RECIPE_MAX_BYTES = 800;

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const ellipsis = "...";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  const targetBytes = Math.max(0, maxBytes - ellipsisBytes);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > targetBytes) {
      break;
    }
    out += ch;
    used += chBytes;
  }
  return targetBytes > 0 ? `${out.trimEnd()}${ellipsis}` : "";
}

export const PROJECT_ITEM_CONTEXT_MAX_BYTES = 1_500;

export function formatProjectItemContextBlock(
  item: ProjectItem,
  maxBytes: number = PROJECT_ITEM_CONTEXT_MAX_BYTES,
): string {
  const lines: string[] = [
    `[Project Item: ${item.slug}]`,
    `Title: ${item.title}`,
    `Goal: ${item.goal}`,
  ];
  if (item.workspacePath) {
    lines.push(`Workspace: ${item.workspacePath}`);
  }
  if (item.contextMd.trim()) {
    lines.push("Context:", item.contextMd.trim());
  }
  if (item.materials.length > 0) {
    lines.push(
      `Materials: ${item.materials
        .slice(-5)
        .map((m) => m.location)
        .join(", ")}`,
    );
  }
  return truncateUtf8Bytes(lines.join("\n"), maxBytes);
}

export function formatLearnedRecipeBlock(
  recipe: ProceduralRecipe,
  maxBytes: number = LEARNED_RECIPE_MAX_BYTES,
): string {
  const lines: string[] = [
    `[Learned Recipe: ${recipe.slug}]`,
    `Trigger: ${recipe.triggerSignature.replace(/\s+/g, " ").trim()}`,
  ];
  if (recipe.steps.length > 0) {
    lines.push("Steps:");
    for (let i = 0; i < recipe.steps.length; i++) {
      lines.push(`${i + 1}. ${recipe.steps[i]}`);
    }
  }
  if (recipe.pitfalls.length > 0) {
    lines.push("Pitfalls:");
    for (const pitfall of recipe.pitfalls) {
      lines.push(`- ${pitfall}`);
    }
  }
  return truncateUtf8Bytes(lines.join("\n"), maxBytes);
}
