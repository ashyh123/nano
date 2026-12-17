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
  - `L1`: State Slots (single-value authoritative KV), Narrative Stream (FTS5 + 10-day half-life decay), Semantic Vector interface (Phase 2 1024d hook).
  - `L2`: 6-part Rolling Recaps (`goal`, `decisions`, `state`, `artifacts`, `risks`, `next`) linked via `ledgerSessionId`.
- **Track B Ledger (`@pa/memory` + `pa-ledger` CLI)**:
  - `L3`: SQLite + FTS5 storing pre-compaction `l3_sessions`, `l3_file_trails`, and `l3_failure_ledger`.
