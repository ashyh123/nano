---
name: obelisk
description: Read-only historical session search and drilldown via the optional `obelisk` CLI with transparent fallback to the local L3 SQLite ledger.
---

# Obelisk Historical Memory Retrieval

Use this skill when you need to search or inspect past session transcripts, decisions, or failure trails that are not already in L1/L2 memory.

## Capabilities (Read-Only)

- **Status**: Check whether the `obelisk` CLI (`OBELISK_BIN` or `obelisk` on `PATH`) is available or if queries fall back to `L3Ledger`.
- **Search**: Run full-text search across archived sessions (`ObeliskAdapter.search(query, limit)`).
- **Drilldown**: Fetch the full transcript and summary for a specific session ID (`ObeliskAdapter.drilldown(sessionId)`).

## Safety & Execution Rules

1. **Read-only**: Never mutate, delete, or rewrite archived L3 sessions or Obelisk indexes from this skill.
2. **No shell interpolation**: Always invoke `obelisk` via `execFile` argument arrays (`["search", "--json", "--limit", String(limit), query]`, `["show", "--json", sessionId]`), never via a shell string.
3. **Provenance**: Preserve the returned `source` (`"obelisk"` or `"l3_fallback"`) and `MemoryProvenance` (`OBELISK` or `L3_LEDGER`) when citing retrieved evidence.
