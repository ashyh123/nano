# Personal Agent (`personal-agent`) — Repository Guidelines

This repository implements **Nano** (Lightweight Routing & Orchestration × Dual-Track Four-Layer Memory) on top of `@mariozechner/pi-coding-agent`, `ego-browser` / `sedna`, `tern` / `herdr`, Node 22 built-in `node:sqlite`, and a zero-dependency native Feishu WS client.

## Dependency DAG (Strict One-Way)

```
@pa/protocol
  └── @pa/memory
        ├── @pa/supervisor
        │     └── @pa/workers
        │           └── @pa/router
        │                 └── @pa/channels
```

Never introduce circular imports or reverse dependencies across packages.

## Architectural Invariants

1. **Fixed 16KB 3-Zone Prompt Budget (`L0 <= 8KB` Frozen Prefix)**:
   - `data/l0/{identity,profile,rules}.md` are concatenated in fixed order and pinned at byte 0 of the Router's system prompt.
   - Zone A (`8KB` L0) + Zone B (`4KB` Dreamed snapshot, session-pinned) + Zone C (`4KB` Runtime Skeleton, no raw Pi boilerplate or daily date) MUST stay `<= 16,384` UTF-8 bytes.
    - Exceeding the L0 `8192`-byte budget must fail fast. Never inject dynamic timestamps, task lists, or recalled memories into Zone A or Zone C; keep registered tool schemas frozen across user and worker-callback turns (`inWorkerCallback` enforced inside `execute()`) and inject zero-LLM `PredictivePrefetcher` (including lightweight `L1ContextGraph` hits) into `modelUserMessage` (`<= 1200B`) to preserve KV cache hit rate.
   - **PTC 2.0**: Keeps top-level Router tools at 13 (`<= 9500B` schema) via persistent session QuickJS REPL (`globalThis.$state`) + `tools.discover()` / `tools.use()` (including read-only `recipes`).
   - **Stage 3 Chief of Staff Loop**: `CascadeRouter` routes `local_mlx` / `cloud_fast` / `cloud_frontier` when `PA_LOCAL_LLM_URL` is configured; `dispatchTask` auto-injects matched verified `ProceduralRecipe` (`<= 800B` into `instructions` without mutating `goal` or Zones A/B/C); Mission Control (`/mission`, `/api/mission/*`, `/api/capture`) is strictly gated to loopback or constant-time `X-Nano-Token` (`PA_MISSION_TOKEN`).
   - **Stage 4 Moonshots & FTS Fallback**: `buildFtsQueryCandidates` tries `AND` first and falls back to `OR` + `bm25` across Recipes, L1, L1.5 graph, and L3 ledger (keeping `sanitizeFtsQuery` strict `AND`). `ShadowDisplayManager` defaults strictly to `mode: "off"` (`PA_SHADOW_DISPLAY=1` opt-in). Active `crystallized_skills` run inside isolated QuickJS sandboxes via PTC `skills.list()`/`skills.run()`.

2. **Zero-Polling T2 Orchestration, Isolation & Fallback Execution**:
   - Task lifecycle events (`state`, `block`, `exit`, `wave_settled`) flow over a local Unix Domain Socket as NDJSON.
   - Code tasks isolate via `tern` / `herdr` worktrees (with `git worktree` fallback). `TernAgentWorker` defaults to `executionMode: "auto"` (event-driven direct `spawn` fallback when `tern` is absent) and `PA_TERN_SANDBOX=seatbelt` on macOS (hard-denying `data/l0/` writes and `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh` access).
   - Browser tasks isolate via `EgoBrowserWorker` (`ego` / `sedna` worker kinds, `--session pa-<taskId>`).
   - Background `HEARTBEAT.md` and stateless `router_prompt` cron jobs run on ephemeral `system:*` sessions (`persistSession: false`, short idle TTL) isolated from `DEFAULT_SESSION_KEY`.

3. **Zero-Plaintext Auth & `handOff` Protocol**:
   - Never ask for, log, print, or store plaintext passwords or API keys (always use `x-goog-api-key` headers for Gemini and redact both `AIza` and `AQ.` prefixes).
   - On login, 2FA, CAPTCHA, or payment blocks, browser workers must emit a `block` event to the Router and pause until the user resumes.

4. **Uniform `worker-done` Receipt & Dual-Track Ledger**:
   - All registered workers (`pi`, `headless`, `ego`, `sedna`, `cua`, `herdr`, `dreaming`) must return a `WorkerDoneReceipt` validated by `WorkerDoneReceiptSchema`.
   - Non-zero exits and worker failures are automatically recorded in L3 `l3_failure_ledger`.
   - Both the Router (including QuickJS PTC `run_code` read-only bindings) and Thin Workers can query L3 read-only via `pa-ledger` and `obelisk`.
