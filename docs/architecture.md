# Architecture Overview

## Layers

- **IN/OUT Channels (`@pa/channels`)**: Normalizes user input and renders `LayeredCard` responses (`dialogue`, `task`, `system`, `memory`). Ships local CLI/TUI, Telegram polling, Feishu interactive cards (`@larksuiteoapi/node-sdk` WebSocket long connection by default, optional HTTP webhook, outbound images, thread replies, and WS health/watchdog auto-reconnect via `getHealth()`/`reconnectWs()`), signed Sedna webhooks (`X-Sedna-Signature-256`), and built-in scheduled macOS popup reminders (`MacOsPopupRunner` + `ReminderService` + `/remind` & `/reminders`).
- **T1 Thin Router (`@pa/router`)**: Powered by `@mariozechner/pi-coding-agent` (`createAgentSession`) operating under the **Nano** identity (`data/l0/identity.md`).
  - **Model & Fallback Chain**: Defaults to Google AI Studio `google/gemini-4-helium` (with `thinkingConfig` rewrite via `registerGoogleGeminiModels` in `@pa/workers`), falls back to `deepseek/deepseek-flash` when only `DEEPSEEK_API_KEY` is set. `PiRouterModelBackend` supports automatic retry/fallback on retryable upstream errors (`503`/`429`/`502`/`504`/timeout/`ECONNRESET`) via `PA_FALLBACK_MODELS` or auto-derivation (`gemini-4-helium -> gemini-4-hydrogen -> deepseek-flash`), restoring the primary model in `finally`.
  - **Prompt Budget**: Pins `L0` at byte 0, pins session-scoped `Zone B` (`renderZoneB(now, { sessionId })`), and pins ONLY `DEFAULT_ROUTER_RUNTIME_SKELETON` (`1381B`) in Zone C (no raw Pi boilerplate or daily date) so total system prompt always stays `<= 16,384B` and preserves KV cache across midnights.
  - **Consolidated 13-Tool Surface (`~7.7KB` serialized schema)**:
    - Memory & Archive: `memory_recall`, `memory_write` (`kind: "slot" | "narrative"`), `dream_status`, `obelisk_search`, `ledger` (`action: "search" | "drilldown"`).
    - Workers & Orchestration: `dispatch_worker`, `dispatch_batch` (parallel waves, default `wakeMode: "all"`), `resume_blocked_task`, `message_worker`, `inspect_worker` (`<= 2KB`), `worktree` (`action: "list" | "merge" | "discard"`, read-only `list` enforced during worker callbacks).
    - Built-in Reminders: `reminder` (`action: "schedule" | "list" | "cancel"`).
    - PTC Sandbox: `run_code` (embedded `quickjs-emscripten` WASM sandbox, zero host `fs`/`net`/`process`/`fetch`, `10s` timeout / `64MB` memory / `20` call cap / `4KB` UTF-8 output truncation). Exposes **10 read-only bindings**: `memory_recall`, `obelisk_search`, `ledger_search`, `ledger_drilldown`, `ledger_failures`, `ledger_file_trails`, `tasks_list`, `tasks_inspect`, `worktrees_list`, `reminders_list`.
- **T2 Supervisor (`@pa/supervisor`)**: Zero-polling Unix Domain Socket event bus (`state`, `block`, `exit`, `wave_settled`) managing task lifecycles, concurrency limits (`maxGlobal=4`, per-kind limits, non-HOL queue drain), `tern` / `herdr` / `git worktree` isolation (`mergeWorktree`, `discardWorktree`, `listWorktrees`, `pruneWorktrees`), cross-subscription overflow pool (`agy -> codex -> devin`), `sedna` / `ego-browser` session isolation, durable task & wave persistence (`supervisor.db`), artifact tracking (`output-artifacts.ts`), and automatic L3 failure/trail recording.
- **T3 Thin Workers (`@pa/workers`)**:
  - `PiWorker`: Headless `@mariozechner/pi-coding-agent` execution in isolated worktrees with `ask_router`, steering/inspection hooks, per-turn telemetry collector, read-only `pa-ledger` + `obelisk --search` guidance, and `git diff` file trail collection.
  - `HeadlessWorker` (`workerKind = "headless"`): Stateless one-shot audits, scripts, and builds via `execFile` or shell `spawn`, pre-execution approval checks, capped stdout/stderr capture (`output-capture.ts`), `git diff` file trails, and strict `WorkerDoneReceiptSchema` receipts.
  - `EgoBrowserWorker` (registered for both `ego` and `sedna` kinds): Isolated browser automation (`ego-browser` extension `ego_browser_run`/`ego_browser_spaces` and `sedna` session isolation) with `handOff -> block -> resume` human-in-the-loop support, `ask_router`, live steering, and local screenshot artifact collection. (Legacy `SednaWorker` and `HerdrAgentWorker` remain exported for compatibility.)
  - `CuaWorker`: Native macOS GUI / Computer Use via the `cua-driver` skill for desktop apps (WeChat, Calendar, Finder, System Settings).
  - `HerdrAgentWorker` & `TernAgentWorker`: Interactive coding panes (`agy`, `codex`, `devin`, `pi`) backed by `tern` (with `herdr` compatibility alias), sliced wait + polling, approval auto-confirmation, pane output inspection, and live prompt steering. When `tern` is unavailable in default `executionMode: "auto"` (`PA_TERN_EXECUTION_MODE`), `TernAgentWorker` automatically falls back to event-driven direct `spawn` (zero polling, 64KB rolling tail buffer, 150ms coalesced progress output, immediate `stdin` auto-confirm, steering/inspect, and `SIGTERM -> SIGKILL` cleanup).
  - `DreamingWorker` (`workerKind = "dreaming"`): Executes nightly/manual/catch-up memory consolidation as a supervised T3 worker returning `dream_run:<id>` receipt artifacts and feeding completion events into `ThinRouter.notifyDreamCompleted()`.
- **Track A Memory (`@pa/memory`)**:
  - `L0`: Frozen static core (`<= 8KB` Markdown) establishing **Nano** identity, owner profile, and invariants.
  - `L1`: State Slots (single-value authoritative KV), Topic Index (FTS5), Narrative Stream (FTS5 + 10-day half-life decay), and Local-First Hybrid Search (`L1VectorStore`: `sqlite-vec` `vec0` 1024d cosine KNN + `GeminiEmbeddingProvider` via `x-goog-api-key` + `fuseRrf` BM25/vector rank fusion, calibrated defaults `minSimilarity=0.62` / `slotMinSimilarity=0.65` / `relativeDrop=0.08`, online narrative dedup/conflict detection via `appendNarrativeSmart` with `dedup=0.88` / `conflict=0.72`, SHA-256 content-hash dedup, pure-TS cosine fallback, and graceful `fts_only` degradation when offline or unconfigured).
  - `L2`: 6-part Rolling Recaps (`goal`, `decisions`, `state`, `artifacts`, `risks`, `next`) linked via `ledgerSessionId` and scoped per `sessionId`.
  - Hybrid Memory: `Dreaming + Topic Index + L1VectorStore (sqlite-vec + RRF) + ObeliskAdapter` with transparent `L3Ledger` fallback.
- **Track B Ledger (`@pa/memory` + `pa-ledger` CLI + `@obelisk-apps/cli@0.5.0`)**:
  - `L3`: SQLite + FTS5 storing pre-compaction `l3_sessions`, `l3_file_trails`, and `l3_failure_ledger`.
  - `ObeliskAdapter`: Integrates with `@obelisk-apps/cli@0.5.0` via `execFile` array arguments and transparently falls back to `L3Ledger` on unavailability, error, or timeout.

## Phase 2: Zero-Embedding Memory & Dreaming

- **Nightly Dreaming Schedule (`23:00` once-per-day)**:
  - Runs on a `23:00` local-time schedule with SQLite daily idempotency lock (`MAX_AUTO_DREAM_RUNS_PER_DAY = 1`), 10-minute idle deferral, `00:00–04:59` overnight grace window, and missed-day catch-up on startup.
  - **Session-Pinned Snapshot**: Zone B is pinned at session start and refreshed only on idle/session boundaries to preserve LLM KV cache.
- **Dreaming Diff & Approval Cards**:
  - `runDaemon()` enables `alwaysSurfaceDreamCard: true`, pushing a concise card on every completed/failed Dreaming run showing **➕ 加入 / 更新** (`upsertSlots`, `upsertTopics`, `l0Proposals`) and **➖ 减少 / 清理** (`deleteSlots`, `archiveTopics`, `pruneNarrativeIds`), with interactive Feishu buttons (`/dream approve <id>`, `/dream reject <id>`, `/dream rollback`, `/dream diff`).
- **Fixed `16,384B` (16 KB) 3-Zone System Prompt Budget**: Zone A (`8KB L0`) + Zone B (`4KB Dreamed Zone B`) + Zone C (`4KB Runtime Skeleton`).
- **Write-Bound Memory (`MemoryWriteGuard` + `WriteBudgetTracker`)**: Strict byte/count caps at L1 write boundaries, forbidden prompt marker rejection, and per-turn online write caps (`maxOnlineWritesPerTurn = 6`).

## Phase 3+: Daemon, Durable Supervisor, Reminders, Diagnostics & IM Channels

- **Always-On Daemon (`pa-daemon`)**: Orchestrates `MemoryStore`, durable `TaskSupervisor`, per-thread `RouterSessionPool` (Feishu `threadId`/`rootId`/`main` isolation, distinct `sessionDir`s under `threads/`, per-session serialized queue with cross-thread concurrency, LRU + idle TTL eviction, and task/wave callback routing back to the owning session), `DreamScheduler`, `CronScheduler` (`5s` poll interval in `runDaemon()`), `ReminderService`, `SednaWebhookServer`, and IM adapters with ordered `SIGINT`/`SIGTERM` shutdown.
- **Built-in Scheduled Popup Reminders (`cron.db` + `MacOsPopupRunner`)**:
  - `CronScheduler` supports `once:<ISO>` one-shot jobs (auto-disabled after firing) plus `every:<N>m`, `every:<N>h`, `daily:HH:MM`, and 5-field cron.
  - `parseReminderSchedule` parses relative durations (`30s`, `10m`, `1h30m`, `in:10m`), local clock times (`18:30`, `at:18:30`), explicit timestamps, and recurring expressions.
  - `MacOsPopupRunner` invokes `osascript` strictly with `on run argv` (zero shell/AppleScript interpolation), validated `afplay` sound names, `AbortSignal` cleanup, non-blocking firing, auto-snooze on popup click, and Feishu card sync with snooze/cancel buttons.
- **Feishu WS Health & Self-Check (`/doctor`)**:
  - `FeishuAdapter` tracks WS health (`getHealth()`) and runs an optional `.unref()` watchdog that calls `reconnectWs()` after `consecutiveErrors >= 3`.
  - `/doctor` in both CLI and `pa-daemon` returns a read-only `[System]` health card covering LLM config (key presence only, never values), Feishu WS state, Router session pool count, Tern/Herdr socket availability (noting direct spawn fallback when Tern is absent), Obelisk status, active/blocked tasks, orphan worktrees, reminders, cron jobs, Dreaming status, and L1 Vector (`sqlite-vec`, model/dims, indexed count).
- **Command Parity (CLI & Feishu)**: `/doctor`, `/slots`, `/recap`, `/new`, `/compact`, `/prompt-budget`, `/obelisk <query>`, `/approve <id>`, `/deny <id>`, `/resume <id> [answer...]`, `/msg <id> <text>`, `/inspect <id>`, `/tasks`, `/cancel-wave <waveId>`, `/worktrees [prune [--force]]`, `/merge <taskId> [--strategy=...]`, `/discard <taskId>`, `/routes [limit]`, `/dream [status|diff|rollback|now [--force]|proposals|approve|reject]`, `/cron [list|add|del]`, `/remind [list [--all]|<when> <message>|snooze <id> [min]|del <id>|test]`, `/reminders [--all]`, `/tern` (alias `/herdr`), `/dispatch <pi|headless|sedna|cua|herdr|dreaming> [auto|agy|codex|devin|gemini|pi|force] <goal>`.

## Router ↔ Worker Bidirectional Channel & Staying Calm

- **Four Bounded Primitives**: `message_worker` (`steer`/`followup`), `ask_router` + `need_input` L1 auto-answer, `inspect_worker <= 2KB`, and verification rework cap `<= 2`.
- **Live Progress Streaming**: Ephemeral `ProgressEvent` over UDS rendered into a single in-place Chinese Feishu card (`TaskProgressTracker`, `<= 2400B`, `PATCH` updates, fast-headless delay, outbound screenshots, grey telemetry footer, and `reply_in_thread: auto`).
- **Stale-Delivery Guard & `agent://<taskId>` Refs**: `#asyncDeliveryEpoch` discards late worker completion callbacks after `/new`, and `parseAgentRef` normalizes `agent://<taskId>` URIs across tools and commands.
- **Staying Calm (`CalmGuard`)**: Intermediate state debouncing (`3000ms`), quiet background event filtering (with optional `alwaysSurfaceDreamCard` override in `runDaemon()`), and per-worker/per-subscription failure circuit breaker (`3` failures / `300s` window / `60s` cooldown).
