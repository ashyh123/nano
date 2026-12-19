---
name: obelisk
description: Read-only historical session search and drilldown via `@obelisk-apps/cli@0.5.0` (`obelisk`) with transparent fallback to the local L3 SQLite ledger.
---

# Obelisk Historical Memory Retrieval

Use this skill when you need to search or inspect past cross-tool session transcripts, decisions, or failure trails that are not already in L1/L2 memory.

## Verified CLI Interface (`@obelisk-apps/cli@0.5.0`)

Index path: `~/.obelisk/obelisk.sqlite`

```bash
# Check installed version (prints `0.5.0` on stdout)
obelisk --version

# Full rebuild of ~/.obelisk/obelisk.sqlite (admin/maintenance only — NOT for read-only retrieval)
obelisk --build

# Full-text search across indexed sessions (returns JSON array)
obelisk --search "query" --limit 5
# Optional flags:
#   [--project-path PATH] [--session-id ID] [--snippet-tokens N]
#   [--context-limit 0..6] [--after ISO] [--before ISO] [--source ID]
#   [--nonce TOKEN] [-- literal text...]

# Sandboxed read-only query script (returns JSON)
obelisk --query <file.js>
```

### `--search` Output Schema

Stdout is a JSON array of objects:

```json
[
  {
    "message": {
      "uuid": "...",
      "text": "...",
      "content_type": "text",
      "is_meta": 0,
      "role": "assistant",
      "timestamp": "2026-12-19T07:21:57.000Z",
      "model": null,
      "cwd": null,
      "visibility": "visible",
      "source": "antigravity"
    },
    "session": {
      "id": "...",
      "title": "...",
      "project": null,
      "started_at": "2026-12-19T07:21:56.000Z",
      "source": "antigravity"
    },
    "rank": -13.61,
    "context": []
  }
]
```

### `--query <file.js>` Session Drilldown Example

Query scripts run in a read-only sandbox exposing `sessions`, `thread`, `search`, `messages`, `context`, `trace`, `subagents`, `workflows`, `workflowTree`, `fileHistory`, `failures`, `recent`, `summaries`, `raw`, `memories`, `overview`, and read-only `sql`:

```js
const id = "antigravity:<session-id>";
const row = sessions({ sessionId: id, limit: 1 }).find((s) => s.id === id) ?? null;
if (!row) return null;
return { session: row, messages: thread(row.id) };
```

### Known Stderr Warnings

Stderr may contain non-fatal warnings such as:

- `Warning: incomplete hermes source inventory at ~/.hermes/state.db: Unsupported Hermes schema version 25: sessions is missing hidden`
- `(node:...) ExperimentalWarning: SQLite is an experimental feature and might change at any time`

Ignore stderr when the command exits with code `0` and stdout parses cleanly as JSON.

## Adapter Capabilities (Read-Only)

- **Status**: `ObeliskAdapter.status()` runs `obelisk --version` (`OBELISK_BIN` or `obelisk` on `PATH`), falling back to `L3Ledger` if unavailable.
- **Search**: `ObeliskAdapter.search(query, limit)` runs `obelisk --search <query> --limit <N>` and normalizes both `@obelisk-apps/cli@0.5.0` nested hits (`message`/`session`/`rank`/`context`) and legacy flat objects.
- **Drilldown**: `ObeliskAdapter.drilldown(sessionId)` runs `obelisk --query <temp-file.js>` with `JSON.stringify(sessionId)` and cleans up the temp file, falling back to `L3Ledger` when `obelisk` is unavailable, times out, returns non-JSON/error, or returns `null`.

## Safety & Execution Rules

1. **Read-only retrieval**: Never invoke `obelisk --build`, `obelisk --attune`, or mutate/delete archived L3 sessions from retrieval paths.
2. **No shell interpolation**: Always invoke `obelisk` via `execFile` argument arrays (`["--search", query, "--limit", String(limit)]`, `["--query", queryPath]`, `["--version"]`), never via a shell string.
3. **Provenance**: Preserve the returned `source` (`"obelisk"` or `"l3_fallback"`) and `MemoryProvenance` (`OBELISK` or `L3_LEDGER`) when citing retrieved evidence.
