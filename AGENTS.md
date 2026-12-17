# Personal Agent (`personal-agent`) — Repository Guidelines

This repository implements the **Jojo Technical Architecture** (Lightweight Routing & Orchestration × Dual-Track Four-Layer Memory) on top of `@mariozechner/pi-coding-agent`, `sedna` v0.5.0, and `herdr` 0.9.5.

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

1. **L0 Static Core (`<= 8KB` Frozen Prefix)**:
   - `data/l0/{identity,profile,rules}.md` are concatenated in fixed order and pinned at the start of the Router's system prompt.
   - Total UTF-8 byte length MUST NOT exceed `8192` bytes. Exceeding this budget must fail fast.
   - Never inject dynamic timestamps, task lists, or recalled memories into the L0 prefix; preserve KV cache hit rate.

2. **Zero-Polling T2 Orchestration**:
   - Task lifecycle events (`state`, `block`, `exit`) flow over a local Unix Domain Socket as NDJSON.
   - Code tasks isolate via `herdr` worktrees (with `git worktree` fallback).
   - Browser tasks isolate via `sedna` (`--session pa-<taskId>`, `agents_quiet` background Spaces).

3. **Sedna Zero-Plaintext Auth & `handOff` Protocol**:
   - Never ask for, log, or store plaintext passwords. Use `sedna auth` vault handles.
   - On login, 2FA, CAPTCHA, or payment blocks, `orbit.handOff` must emit a `block` (`sedna_handoff`) event to the Router and pause until the user resumes.

4. **Uniform `worker-done` Receipt & L3 Failure Ledger**:
   - All workers (`pi`, `sedna`, `headless`) must return a `WorkerDoneReceipt` validated by `WorkerDoneReceiptSchema`.
   - Non-zero exits and worker failures are automatically recorded in L3 `l3_failure_ledger`.
   - Both the Router and Thin Workers can query L3 read-only via `pa-ledger`.
