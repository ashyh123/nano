# Architecture Overview

## Layers

- **IN/OUT Channels (`@pa/channels`)**: Normalizes user input and renders `LayeredCard` responses (`dialogue`, `task`, `system`, `memory`). Phase 1 ships a local CLI/TUI; Phase 3 adds Telegram, Feishu interactive cards, and signed Sedna webhooks (`X-Sedna-Signature-256`).
- **T1 Thin Router (`@pa/router`)**: Powered by `@mariozechner/pi-coding-agent` (`createAgentSession`). Pins `L0` at the prompt head, handles fast Q&A directly, dispatches heavy/browser/code tasks to T2, verifies `worker-done` receipts, and runs 6-part post-compaction `L2` relays.
- **T2 Supervisor (`@pa/supervisor`)**: Zero-polling Unix Domain Socket event bus (`state`, `block`, `exit`) managing task lifecycles, `herdr` / `git worktree` isolation, `sedna` Space isolation, and automatic L3 failure/trail recording.
- **T3 Thin Workers (`@pa/workers`)**:
  - `PiWorker`: Headless `@mariozechner/pi-coding-agent` execution in isolated worktrees with read-only `pa-ledger` access and `git diff` file trail collection.
  - `SednaWorker`: Isolated `sedna run --session pa-<taskId>` execution with `handOff -> block -> resume` human-in-the-loop support.
- **Track A Memory (`@pa/memory`)**:
  - `L0`: Frozen static core (`<= 8KB` Markdown).
  - `L1`: State Slots (single-value authoritative KV) and Narrative Stream (FTS5 + 10-day half-life decay).
  - `L2`: 6-part Rolling Recaps (`goal`, `decisions`, `state`, `artifacts`, `risks`, `next`) linked via `ledgerSessionId`.
  - Phase 2 Zero-Embedding Memory: `Dreaming + Topic Index + ObeliskAdapter` with transparent `L3Ledger` fallback (replaces vector embeddings).
- **Track B Ledger (`@pa/memory` + `pa-ledger` CLI)**:
  - `L3`: SQLite + FTS5 storing pre-compaction `l3_sessions`, `l3_file_trails`, and `l3_failure_ledger`.

## Phase 2: Zero-Embedding Memory & Dreaming

- **Zero-Embedding Memory Architecture**: Combines nightly **Dreaming**, a structured **Topic Index**, and **`ObeliskAdapter`** with transparent **`L3Ledger`** fallback—eliminating embedding models and vector stores while preserving cross-session recall.
- **Nightly Dreaming Schedule (`23:00` once-per-day)**:
  - Runs in-app on a `23:00` local-time schedule with a SQLite daily idempotency lock (`MAX_AUTO_DREAM_RUNS_PER_DAY = 1`).
  - **10-Minute Idle Deferral**: Defers dreaming when a session is active until 10 minutes of user inactivity.
  - **Overnight Grace Window (`00:00–04:59`)**: Runs occurring between `00:00` and `04:59` map to the previous logical day so late-night runs stay once-per-day.
  - **Missed-Day Record & Startup Auto Catch-Up**: If yesterday's `23:00` run did not complete (e.g. Mac slept or CLI was closed) and unconsolidated data exists, `missed_run_date` is recorded in `dream_meta` and a single catch-up consolidation runs automatically on next CLI startup (attributed to yesterday's `run_date`, preserving today's `23:00` quota).
  - **Session-Pinned Snapshot**: The dreamed Zone B snapshot is pinned at session start and kept immutable for the entire session to preserve LLM KV cache.
- **Fixed `16,384B` (16 KB) 3-Zone System Prompt Budget**:
  - **Zone A (`8KB L0`)**: Frozen static core identity and invariants.
  - **Zone B (`4KB Dreamed Zone B`)**: Session-pinned dreamed memory and Topic Index summary.
  - **Zone C (`4KB Runtime Skeleton`)**: Active runtime context, tool/channel bindings, and operational directives.
- **5-Layer Code Guardrails**:
  1. **Hard Byte-Budget Enforcement**: Strict `16,384B` (`8KB + 4KB + 4KB`) truncation/validation at prompt assembly.
  2. **Session-Pinned Immutability**: Zone B is snapshotted once per session to guarantee KV cache stability.
  3. **SQLite Daily Idempotency Lock**: Prevents duplicate dreaming runs within the same logical day (including `00:00–04:59` catch-ups).
  4. **Idle-Deferral Gate**: Enforces the 10-minute idle threshold before executing scheduled dreaming.
  5. **Transparent Adapter Fallback**: `ObeliskAdapter` degrades cleanly to `L3Ledger` on unavailability or error without interrupting memory reads.
