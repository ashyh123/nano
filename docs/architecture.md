# Architecture Overview

## Layers

- **IN/OUT Channels (`@pa/channels`)**: Normalizes user input and renders `LayeredCard` responses (`dialogue`, `task`, `system`, `memory`). Phase 1 ships a local CLI/TUI (`/dispatch <pi|headless|sedna|herdr|dreaming> [gemini|codex|devin|force] <goal>`, `/routes [limit]`); Phase 3 adds Telegram polling, Feishu interactive cards (official `@larksuiteoapi/node-sdk` WebSocket long connection by default, optional HTTP webhook), and signed Sedna webhooks (`X-Sedna-Signature-256`).
- **T1 Thin Router (`@pa/router`)**: Powered by `@mariozechner/pi-coding-agent` (`createAgentSession`) operating under the **Nano** identity (`data/l0/identity.md`). Pins `L0` at byte 0, injects `DEFAULT_ROUTER_RUNTIME_SKELETON` (`1204B`) inside bounded Zone C (`<= 4096B`) so total prompt always stays `<= 16,384B`, handles fast Q&A directly, routes heavy/audit/browser/code tasks to T2 (`pi`, `headless`, `sedna`, `herdr`), verifies `worker-done` receipts, and runs 6-part post-compaction `L2` relays.
- **T2 Supervisor (`@pa/supervisor`)**: Zero-polling Unix Domain Socket event bus (`state`, `block`, `exit`) managing task lifecycles, `herdr` / `git worktree` isolation (with explicit `cleanupWorktree(taskId)` and optional `cleanupWorktreeOnExit`), `sedna` Space isolation, durable task persistence (`supervisor.db`), and automatic L3 failure/trail recording.
- **T3 Thin Workers (`@pa/workers`)**:
  - `PiWorker`: Headless `@mariozechner/pi-coding-agent` execution in isolated worktrees with `ask_router`, steering/inspection hooks, read-only `pa-ledger` + `obelisk --search` guidance, and `git diff` file trail collection.
  - `HeadlessWorker` (`workerKind = "headless"`): Stateless one-shot audits, scripts, and builds via `execFile` (with `metadata.args`) or shell `spawn`, pre-execution approval checks, capped stdout/stderr buffering + `registerInspector` output tail, `git diff` file trails, and strict `WorkerDoneReceiptSchema` receipts. Registered in both CLI and `pa-daemon`.
  - `SednaWorker`: Isolated `sedna run --session pa-<taskId>` execution with `handOff -> block -> resume` human-in-the-loop support, `ask_router`, live `onSteeringSubscribe` steering in agentic mode (mirroring `PiWorker`'s `session.steer()` / `followUp()` delivery with fallback queue and unsubscribe cleanup in `finally`), and steering/run-summary inspection.
  - `HerdrAgentWorker`: Interactive `herdr` coding panes (`gemini`, `codex`, `devin`, `pi`, `agy`) sharing `PA_LEDGER_GUIDANCE` (`pa-ledger` + read-only `obelisk --search`), pane output inspection, and live prompt steering.
  - `DreamingWorker` (`workerKind = "dreaming"`): Executes nightly/manual/catch-up memory consolidation as a supervised T3 worker (registered in both CLI and `pa-daemon`), exposing bounded JSON inspector snapshots (`<= 1400B`), returning structured `dream_run:<id>` receipt artifacts, and feeding completion events back into `ThinRouter.notifyDreamCompleted()`.
- **Track A Memory (`@pa/memory`)**:
  - `L0`: Frozen static core (`<= 8KB` Markdown) establishing **Nano** identity, owner profile, and invariants.
  - `L1`: State Slots (single-value authoritative KV) and Narrative Stream (FTS5 + 10-day half-life decay).
  - `L2`: 6-part Rolling Recaps (`goal`, `decisions`, `state`, `artifacts`, `risks`, `next`) linked via `ledgerSessionId`.
  - Phase 2 Zero-Embedding Memory: `Dreaming + Topic Index + ObeliskAdapter` with transparent `L3Ledger` fallback (replaces vector embeddings).
- **Track B Ledger (`@pa/memory` + `pa-ledger` CLI + `@obelisk-apps/cli@0.5.0`)**:
  - `L3`: SQLite + FTS5 storing pre-compaction `l3_sessions`, `l3_file_trails`, and `l3_failure_ledger`.
  - `ObeliskAdapter`: Integrates directly with real `@obelisk-apps/cli@0.5.0` (`--version`, `--search "<query>" --limit N`, `--query <file.js>` drilldown against `~/.obelisk/obelisk.sqlite`) via `execFile` array arguments (no shell interpolation), ignoring non-fatal stderr warnings (e.g. Hermes schema v25 / Node `ExperimentalWarning: SQLite`) when stdout parses cleanly as JSON, and transparently falling back to `L3Ledger` on unavailability, error, timeout, or invalid output.
  - Workers receive shared read-only `PA_LEDGER_GUIDANCE` covering both `pa-ledger` and `obelisk --search "<query>" --limit 5`.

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
  - **Zone C (`4KB Runtime Skeleton`)**: Injects `DEFAULT_ROUTER_RUNTIME_SKELETON` (`1204B`, documenting **Nano** identity, fast triage, `pi`/`headless`/`sedna`/`herdr` worker routing, and memory/ledger/worker tool routing) alongside active runtime context via `composeBoundedRuntimeSkeleton()` + `boundRuntimeSkeleton()` so total prompt stays `<= 16,384B`.
- **5-Layer Code Guardrails**:
  1. **Hard Byte-Budget Enforcement**: Strict `16,384B` (`8KB + 4KB + 4KB`) truncation/validation at prompt assembly.
  2. **Session-Pinned Immutability**: Zone B is snapshotted once per session to guarantee KV cache stability.
  3. **SQLite Daily Idempotency Lock**: Prevents duplicate dreaming runs within the same logical day (including `00:00–04:59` catch-ups).
  4. **Idle-Deferral Gate**: Enforces the 10-minute idle threshold before executing scheduled dreaming.
  5. **Transparent Adapter Fallback**: `ObeliskAdapter` degrades cleanly to `L3Ledger` on unavailability or error without interrupting memory reads.

## Phase 3: Daemon, Durable Supervisor, Cron & IM Channels

- **Always-On Daemon (`pa-daemon`)**:
  - Orchestrates `MemoryStore`, durable `TaskSupervisor`, `ThinRouter`, `DreamScheduler` (with startup missed-day catch-up), `CronScheduler`, `SednaWebhookServer`, and optional IM adapters in a single Node 22 process (`packages/channels/src/daemon.ts`).
  - Handles `SIGINT`/`SIGTERM` with ordered, idempotent shutdown across timers, HTTP server, IM adapters, Unix Domain Socket client, router session, supervisor, cron DB, and memory DB.
- **Durable Task Supervisor (`supervisor.db`)**:
  - Persists task records and event logs via `DurableTaskStore` (`packages/supervisor/src/durable-store.ts`).
  - Calls `supervisor.recover()` on startup in both `pa-daemon` and CLI: `blocked` tasks are restored into memory so `/approve`, `/deny`, `/resume`, or `handoff_resumed` webhooks can unblock them across restarts; interrupted in-flight tasks are marked `interrupted` cleanly.
  - Exposes `TaskSupervisor.cleanupWorktree(taskId)` (using `removeWorktree`) and optional `cleanupWorktreeOnExit?: boolean` (default `false`) in `TaskSupervisorOptions` to safely remove git worktrees on `completed` / `cancelled` exits when enabled.
- **Persistent Cron Scheduler (`cron.db`)**:
  - SQLite-backed `CronScheduler` supporting `every:<N>m`, `every:<N>h`, `daily:HH:MM`, and 5-field cron expressions (`computeNextRunAt`).
  - Executes `heartbeat`, `router_prompt`, and `worker_dispatch` jobs and records run history in `pa_cron_runs`.
  - Exposed in both CLI and `pa-daemon` / IM adapters via `/cron [list | add <name> <expr> <prompt> | del <name>]`.
- **Signed Webhook Server (`SednaWebhookServer`)**:
  - Defaults to `127.0.0.1:18790` (enabled when `PA_WEBHOOK_SECRET` is configured).
  - Serves `GET /health`, `POST /webhooks/sedna` (constant-time HMAC-SHA256 verification via `X-Sedna-Signature-256`, resuming blocked tasks on `handoff_resumed` and broadcasting `[Task]`/`[System]` cards), and Feishu's configured `webhookPath` (normalized leading `/`, default `POST /webhooks/feishu`, configurable via `FeishuAdapterConfig.webhookPath` or `FEISHU_WEBHOOK_PATH`) only when Feishu runs with `connectionMode = "webhook"` (requiring `verificationToken`).
- **IM Channels**:
  - `TelegramAdapter`: Zero-dependency Node 22 global `fetch` with `getUpdates` polling, fail-closed `allowedChatIds` (denies all chats when unset or empty), clean in-flight poll draining on `stop()`, `LayeredCard` formatting, and inline Approve/Deny/Resume keyboards.
  - `FeishuAdapter`: Uses the official `@larksuiteoapi/node-sdk` WebSocket long connection (`WSClient` + `EventDispatcher`, default `connectionMode = "websocket"`) so no public callback URL is required, plus Node 22 global `fetch` with cached `tenant_access_token` for sending interactive cards (deriving `receive_id_type` from `ou_`/`oc_` targets). Also supports optional HTTP webhook mode (`connectionMode = "webhook"` on configurable `webhookPath`, default `POST /webhooks/feishu`, optional AES-256-CBC `encryptKey` decryption using `sha256(encryptKey)` with 16-byte IV prefix returning HTTP `401` when `encryptKey` is unset and HTTP `400` with redacted errors on malformed/wrong-key ciphertext, required constant-time `verificationToken` checks on the decrypted payload, async 200 ACK, event deduplication, `url_verification`, `im.message.receive_v1`, and card action callbacks v1/v2).
  - Shared daemon inbound command router achieves full CLI parity using shared formatting/parsing helpers from `cli.ts`: handles `/slots`, `/recap`, `/new`, `/compact`, `/prompt-budget`, `/obelisk <query>`, `/approve <id>`, `/deny <id>`, `/resume <id> [answer...]`, `/msg <id> <text>`, `/inspect <id>`, `/tasks`, `/routes [limit]`, `/dream [status | diff | rollback | now [--force] | proposals | approve <id> | reject <id>]`, `/cron [list | add <name> <expr> <prompt> | del <name>]`, `/dispatch <pi|headless|sedna|herdr|dreaming> [agent|force] <goal>` (routed through `router.dispatchTask(spec)` to honor `CalmGuard` and `routing_records`), and natural-language prompts via `ThinRouter`.

## Router ↔ Worker Bidirectional Channel

Four bounded primitives connect `ThinRouter` and running workers via `TaskSupervisor`:

- **`message_worker`**: Sends `steer` (in-flight guidance, default) or `followup` messages via `TaskSupervisor.sendMessage(taskId, text, mode)`. Answering a `need_input`-blocked worker resumes it directly.
- **`ask_router` + `need_input` Memory-Backed Auto-Answer**: Workers block with `blockKind: "need_input"` and optional `choices`. `ThinRouter.tryAutoAnswerNeedInput(event)` queries L1 state slots; high-confidence key or choice matches auto-resume the worker and emit a `[Memory]` card with `L1_SLOT` provenance, while misses escalate as a `[Task]` blocked card listing numbered choices and `/resume <taskId> <answer>` / `/msg <taskId> <answer>` hints.
- **Bounded `inspect_worker <= 2KB`**: Calls `TaskSupervisor.inspectTask(taskId, tailLines)` to return recent events, messages, and a UTF-8-safe output tail strictly capped at `2048B` total JSON so inspection never bloats the Router context window.
- **Verification Rework Cap `<= 2`**: Both CLI and `pa-daemon` invoke live `ThinRouter.verifyReceiptWithRework(receipt, opts)` on UDS `exit` events carrying a receipt (skipping `dreaming`, `cancelled`, and `interrupted` exits). When `receipt.verification.passed` is false and an `originalSpec` is tracked, it dispatches a structured rework (steering live tasks or re-dispatching terminal tasks) up to `maxAutoReworks = 2` attempts per root `taskId`, stopping cleanly once the cap is reached.

## Reliability, Bounded Memory & Staying Calm

- **Write-Bound Memory (`MemoryWriteGuard` + `WriteBudgetTracker`)**:
  - Enforces `MemoryWriteBudgetConfigSchema` defaults at L1 write boundaries (`slotKeyMaxBytes=128`, `slotValueMaxBytes=512`, `maxSlots=128`, `maxTotalSlotsBytes=32,768`, `narrativeMaxBytes=1024`, `maxNarrativeTags=8`, `narrativeTagMaxBytes=64`, `maxNarratives=500`, `maxOnlineWritesPerTurn=6`), throwing typed `MemoryWriteBoundError` codes on violation.
  - Rejects forbidden prompt markers via `containsForbiddenPromptMarker()` on slot keys/values and narratives (`FORBIDDEN_PROMPT_MARKER`).
  - Prunes narratives both via `maxNarratives` cap and Dreaming `pruneNarrativeIds`, while `WriteBudgetTracker` caps online Router memory writes per turn (`WRITE_BUDGET_EXCEEDED`).
- **Routing Records (`routing_records` + `/routes`)**:
  - `RoutingRecordStore` (`memory.routing`) persists routing decisions in SQLite (`routing_records`, capped at `DEFAULT_ROUTING_MAX_RECORDS = 1000`, `promptSummary <= 240B`) with `routeType` (`fast_triage`, `worker_dispatch`, `memory_recall`, `blocked_resume`), `workerKind`, `taskId`, `outcome` (`pending`, `completed`, `failed`, `reworked`, `blocked`), `reworkCount`, and `latencyMs`.
  - Supervisor `exit` events call `ThinRouter.recordSupervisorExit()` to update the latest task record and feed `CalmGuard` circuit state; `/routes [limit]` displays recent entries and aggregate stats (`total`, `byRouteType`, `byOutcome`, `byWorkerKind`, `totalReworks`, `avgLatencyMs`) in both CLI and `pa-daemon`.
  - Dreaming consolidation reads incremental `routingRecords` (`listSince(lastFinishedAt, 50)` or `listRecent(50)`) to close the routing feedback loop.
- **`DreamingWorker` ↔ `ThinRouter`**:
  - `ThinRouter` exposes the `dream_status` tool (status, latest diff, pending L0 proposals) and `notifyDreamCompleted(record)` which marks `pendingMemoryRefresh = true` on completed runs without mutating the active session's pinned Zone B snapshot.
  - `refreshMemorySnapshotIfIdle()` applies the deferred Zone B refresh only when idle (`activeTurnCount === 0`) or on `/new` / autonomous `router_prompt` boundaries, preserving LLM KV cache stability mid-session.
  - Both CLI and `pa-daemon` route `DreamScheduler` completion, `/dream now`, and `dreaming` worker `exit` events through `notifyDreamCompleted()`.
- **Staying Calm (`CalmGuard`)**:
  - **State Debouncing**: `shouldNotifyState(taskId, state)` coalesces repeated intermediate state transitions within `stateDebounceMs = 3000ms` inside `ThinRouter.socketEventToCards()` while always letting terminal/actionable states (`blocked`, `failed`, `completed`, `cancelled`, `interrupted`) through.
  - **Quiet Background Completions**: `shouldSurfaceBackgroundEvent()` suppresses routine `dreaming` (no error, 0 pending L0 proposals), `need_input_auto` (on daemon IM), healthy `heartbeat` (on daemon IM; surfaces both `blocked` and `failed` tasks), and routine/skipped `cron` IM broadcasts (`router_prompt` and `worker_dispatch`), surfacing only errors, actionable blocks, or pending L0 proposals. (CLI still prints local interactive cards for `/dream now`, startup catch-up, and `need_input_auto`.)
  - **Worker Failure Circuit Breaker**: `recordWorkerOutcome()` and `checkCircuit()` pause a `workerKind` for `cooldownMs = 60,000ms` after `failureThreshold = 3` failures within `failureWindowMs = 300,000ms`, resetting immediately on a successful completion.

## Live Progress Streaming & In-Place Feishu Cards

- **Ephemeral `ProgressEvent` (UDS Bus)**: `@pa/protocol` defines `ProgressEvent` (`type: "progress"`, `taskId`, `workerKind`, `kind: "thinking" | "tool" | "output" | "status"`, `text`, `timestamp`). Workers emit bounded progress chunks over the Unix Domain Socket bus without persisting noisy deltas into `supervisor.db` or broadcasting them through `broadcastToIm`.
- **`TaskProgressTracker` (`packages/channels/src/progress-tracker.ts`)**: Aggregates active non-`dreaming` tasks into a single live-presence Chinese interactive `kind: "task"` card (`正在处理 · <角色>`, `等你确认 · <角色>`, `已完成 · <角色>`, `遇到问题 · <角色>`, mapping `pi`→`代码助手`, `headless`→`终端任务`, `sedna`→`浏览器助手`, `herdr`→`深度助手`, `dreaming`→`记忆整理`). Sections (`**任务**`, `**状态**`/`**等待原因**`/`**结果**` with robotic headless prefixes stripped, `**💭 思路**`, last 6 `**⚙️ 正在做**` steps, `**📤 现场进展**`) plus an elapsed-time footer (`已用时 X 秒` / `用时 X 秒`) stay strictly capped at `<= 2400B` UTF-8. Serializes card creation via `createPromise` (at most one `sendCard` per `taskId`), tracks a bounded `hadLiveCardTaskIds` set so `hasMessage(taskId)` stays true for in-flight, active, and recently closed live cards, throttles `updateCard` calls (`throttleMs = 1500ms`), and supports `headlessInitialDelayMs` (`1200ms` in `pa-daemon`) so fast `headless` tasks cancel before creating a card while `onBlock` flushes immediately.
- **IM Anti-Spam Filtering (`pa-daemon`)**: Keeps `options.onCard` receiving every card for observability (single emit per card) while suppressing IM provenance memory cards (`Memory Provenance`, `Worker Receipt Provenance`, `已记录`). When `progressTracker` is enabled, `pa-daemon` also suppresses intermediate `state` cards, duplicate `exit`/`verifyReceipt` `task` cards when `progressTracker.hasMessage(taskId)` is true, and ultra-fast successful `headless` completion cards (`outcome === "completed"`, `durationMs < 1500ms`, `!hadLiveCard`) while always surfacing `failed` and `blocked` notifications.
- **Feishu In-Place `PATCH` Updates (`FeishuAdapter`)**: `sendCardWithId()` returns `data.message_id` (`sendCard()` delegates to it) and `updateCard(messageId, card)` issues `PATCH /open-apis/im/v1/messages/{message_id}` with cached `tenant_access_token` auth. Empty plain-text replies fall back to the card title or `"（空回复）"`, empty interactive card `elements` fall back to a markdown element with the title or `"…"`, and non-2xx HTTP errors include a flattened, secret-redacted snippet (`<= 240` chars) of the response body. Set `PA_STREAM_PROGRESS=0` to disable live Feishu progress card streaming in `pa-daemon`.
- **CLI Live Progress**: `createCliRuntime` forwards `progress` events to `options.onProgress` when provided, or prints concise `[progress:<taskId>] <icon> <text>` lines to stdout when running interactively (no custom `output` callback).
