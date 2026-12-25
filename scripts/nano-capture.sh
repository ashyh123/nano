#!/usr/bin/env bash
set -euo pipefail

# Lightweight macOS quick capture helper for Nano 2.0.
# Suitable for macOS Shortcuts, Raycast, or global hotkeys.
# Usage:
#   ./scripts/nano-capture.sh "remind me to review PR #42"
#   ./scripts/nano-capture.sh --store "important personal note"
#   echo "some note" | ./scripts/nano-capture.sh
#   ./scripts/nano-capture.sh   # opens osascript input dialog if interactive

PORT="${PA_WEBHOOK_PORT:-18790}"
ENDPOINT="http://127.0.0.1:${PORT}/api/capture"
CAPTURE_MODE="ask"
if [ "${1:-}" = "--store" ]; then
  CAPTURE_MODE="store"
  shift
fi

CAPTURE_TEXT=""
if [ "$#" -gt 0 ]; then
  CAPTURE_TEXT="$*"
elif [ ! -t 0 ]; then
  CAPTURE_TEXT="$(cat)"
elif command -v osascript >/dev/null 2>&1; then
  CAPTURE_TEXT="$(osascript -e 'text returned of (display dialog "Capture for Nano:" default answer "" with title "Nano Quick Capture")' 2>/dev/null || true)"
else
  echo "Usage: $0 <text> (or pipe text via stdin)" >&2
  exit 1
fi

# Trim leading/trailing whitespace via bash-safe check.
if [ -z "${CAPTURE_TEXT//[[:space:]]/}" ]; then
  exit 0
fi

ACTIVE_APP=""
if command -v osascript >/dev/null 2>&1; then
  ACTIVE_APP="$(osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true' 2>/dev/null || true)"
fi

MIRROR_FEISHU="${PA_CAPTURE_MIRROR_FEISHU:-}"
export CAPTURE_TEXT ACTIVE_APP MIRROR_FEISHU CAPTURE_MODE

if command -v python3 >/dev/null 2>&1; then
  PAYLOAD="$(python3 -c '
import json, os
payload = {"text": os.environ["CAPTURE_TEXT"], "mode": os.environ.get("CAPTURE_MODE", "ask")}
app = os.environ.get("ACTIVE_APP", "").strip()
if app:
    payload["activeApp"] = app
mirror = os.environ.get("MIRROR_FEISHU", "").strip().lower()
if mirror in ("1", "true", "yes"):
    payload["mirrorToFeishu"] = True
print(json.dumps(payload))
')"
elif command -v node >/dev/null 2>&1; then
  PAYLOAD="$(node -e '
const payload = { text: process.env.CAPTURE_TEXT, mode: process.env.CAPTURE_MODE || "ask" };
const app = (process.env.ACTIVE_APP || "").trim();
if (app) payload.activeApp = app;
const mirror = (process.env.MIRROR_FEISHU || "").trim().toLowerCase();
if (mirror === "1" || mirror === "true" || mirror === "yes") payload.mirrorToFeishu = true;
process.stdout.write(JSON.stringify(payload));
')"
else
  echo "Error: python3 or node is required to encode JSON safely." >&2
  exit 1
fi

if [ -n "${PA_MISSION_TOKEN:-}" ]; then
  # Pass X-Nano-Token via curl config on process substitution so it never prints
  # or appears in process arguments.
  CURL_TOKEN_CFG="$(python3 -c '
import os
tok = os.environ["PA_MISSION_TOKEN"].replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "")
print("header = \"X-Nano-Token: " + tok + "\"")
' 2>/dev/null || node -e '
const tok = (process.env.PA_MISSION_TOKEN || "").replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\r?\n/g, "");
process.stdout.write(`header = "X-Nano-Token: ${tok}"\n`);
')"
  printf '%s' "$PAYLOAD" | curl -fsS -X POST \
    -H "Content-Type: application/json" \
    -K <(printf '%s\n' "$CURL_TOKEN_CFG") \
    --data-binary @- \
    "$ENDPOINT"
else
  printf '%s' "$PAYLOAD" | curl -fsS -X POST \
    -H "Content-Type: application/json" \
    --data-binary @- \
    "$ENDPOINT"
fi
printf '\n'
