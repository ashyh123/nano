# Personal Agent (`personal-agent`) — Repository Guidelines

This repository implements **Nano** (Lightweight Routing & Orchestration × Dual-Track Four-Layer Memory) on top of `@mariozechner/pi-coding-agent`, `ego-browser` / `sedna`, `tern` / `herdr`, and `sqlite-vec`.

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
   - Exceeding the L0 `8192`-byte budget must fail fast. Never inject dynamic timestamps, task lists, or recalled memories into Zone A or Zone C; preserve KV cache hit rate.

2. **Zero-Polling T2 Orchestration & Fallback Execution**:
   - Task lifecycle events (`state`, `block`, `exit`, `wave_settled`) flow over a local Unix Domain Socket as NDJSON.
   - Code tasks isolate via `tern` / `herdr` worktrees (with `git worktree` fallback). `TernAgentWorker` defaults to `executionMode: "auto"` and falls back to event-driven direct `spawn` when `tern` is not running.
   - Browser tasks isolate via `EgoBrowserWorker` (`ego` / `sedna` worker kinds, `--session pa-<taskId>`).

3. **Zero-Plaintext Auth & `handOff` Protocol**:
   - Never ask for, log, print, or store plaintext passwords or API keys (always use `x-goog-api-key` headers for Gemini and redact both `AIza` and `AQ.` prefixes).
   - On login, 2FA, CAPTCHA, or payment blocks, browser workers must emit a `block` event to the Router and pause until the user resumes.

4. **Uniform `worker-done` Receipt & Dual-Track Ledger**:
   - All registered workers (`pi`, `headless`, `ego`, `sedna`, `cua`, `herdr`, `dreaming`) must return a `WorkerDoneReceipt` validated by `WorkerDoneReceiptSchema`.
   - Non-zero exits and worker failures are automatically recorded in L3 `l3_failure_ledger`.
   - Both the Router (including QuickJS PTC `run_code` read-only bindings) and Thin Workers can query L3 read-only via `pa-ledger` and `obelisk`.
