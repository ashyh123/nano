#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
UID_NUM="$(id -u)"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
LOG_DIR="$HOME/Library/Logs/nano"

DAEMON_LABEL="com.nano.pa-daemon"
DAEMON_PLIST="$LAUNCH_AGENTS_DIR/${DAEMON_LABEL}.plist"
LEGACY_TERN_LABEL="com.nano.tern-daemon"
LEGACY_TERN_PLIST="$LAUNCH_AGENTS_DIR/${LEGACY_TERN_LABEL}.plist"
LEGACY_HERDR_LABEL="com.nano.herdr-server"
LEGACY_HERDR_PLIST="$LAUNCH_AGENTS_DIR/${LEGACY_HERDR_LABEL}.plist"
TERN_APP_DAEMON_LOG="$HOME/Library/Logs/Tern/tern-daemon.log"
DAEMON_ENTRY="$REPO_DIR/packages/channels/dist/daemon.js"

NODE_BIN=""
TERN_BIN=""
SERVICE_PATH=""

die() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

xml_escape() {
  printf '%s' "$1" | sed \
    -e 's/&/\&amp;/g' \
    -e 's/</\&lt;/g' \
    -e 's/>/\&gt;/g' \
    -e 's/"/\&quot;/g' \
    -e "s/'/\&apos;/g"
}

add_path_entry() {
  local dir="$1"
  [[ -n "$dir" ]] || return 0
  if [[ -z "$SERVICE_PATH" ]]; then
    SERVICE_PATH="$dir"
  elif [[ ":${SERVICE_PATH}:" != *":${dir}:"* ]]; then
    SERVICE_PATH="${SERVICE_PATH}:${dir}"
  fi
}

find_tern_bin() {
  local candidate=""
  candidate="$(command -v tern 2>/dev/null || true)"
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    TERN_BIN="$candidate"
    return 0
  fi
  for candidate in /opt/homebrew/bin/tern /Applications/Tern.app/Contents/MacOS/tern; do
    if [[ -x "$candidate" ]]; then
      TERN_BIN="$candidate"
      return 0
    fi
  done
  TERN_BIN=""
  return 1
}

resolve_runtime() {
  NODE_BIN="$(command -v node 2>/dev/null || true)"
  if [[ -z "$NODE_BIN" ]]; then
    NODE_BIN="$HOME/.local/bin/node"
  fi
  if [[ ! -x "$NODE_BIN" ]]; then
    die "node binary not found or not executable (checked PATH and $HOME/.local/bin/node)"
  fi

  SERVICE_PATH=""
  add_path_entry "$HOME/.local/bin"
  add_path_entry "$(dirname "$NODE_BIN")"
  if find_tern_bin; then
    add_path_entry "$(dirname "$TERN_BIN")"
  fi
  add_path_entry "/opt/homebrew/bin"
  add_path_entry "/usr/local/bin"
  add_path_entry "/usr/bin"
  add_path_entry "/bin"
  add_path_entry "/usr/sbin"
  add_path_entry "/sbin"
  if [[ -d "$HOME/.bun/bin" ]]; then
    add_path_entry "$HOME/.bun/bin"
  fi
}

write_plist() {
  local label="$1"
  local arg1="$2"
  local arg2="$3"
  local stdout_log="$4"
  local stderr_log="$5"
  local out_path="$6"

  local esc_label esc_arg1 esc_arg2 esc_workdir esc_home esc_path esc_stdout esc_stderr
  esc_label="$(xml_escape "$label")"
  esc_arg1="$(xml_escape "$arg1")"
  esc_arg2="$(xml_escape "$arg2")"
  esc_workdir="$(xml_escape "$REPO_DIR")"
  esc_home="$(xml_escape "$HOME")"
  esc_path="$(xml_escape "$SERVICE_PATH")"
  esc_stdout="$(xml_escape "$stdout_log")"
  esc_stderr="$(xml_escape "$stderr_log")"

  cat >"$out_path" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${esc_label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc_arg1}</string>
    <string>${esc_arg2}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${esc_workdir}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${esc_home}</string>
    <key>PATH</key>
    <string>${esc_path}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${esc_stdout}</string>
  <key>StandardErrorPath</key>
  <string>${esc_stderr}</string>
</dict>
</plist>
EOF
}

cmd_install() {
  resolve_runtime
  if [[ ! -f "$DAEMON_ENTRY" ]]; then
    die "missing $DAEMON_ENTRY (run 'pnpm build' first)"
  fi

  mkdir -p "$LAUNCH_AGENTS_DIR" "$LOG_DIR"

  launchctl bootout "gui/$UID_NUM/$LEGACY_HERDR_LABEL" 2>/dev/null || true
  rm -f "$LEGACY_HERDR_PLIST"
  launchctl bootout "gui/$UID_NUM/$LEGACY_TERN_LABEL" 2>/dev/null || true
  rm -f "$LEGACY_TERN_PLIST"

  write_plist \
    "$DAEMON_LABEL" \
    "$NODE_BIN" \
    "$DAEMON_ENTRY" \
    "$LOG_DIR/pa-daemon.log" \
    "$LOG_DIR/pa-daemon.err.log" \
    "$DAEMON_PLIST"

  plutil -lint "$DAEMON_PLIST"

  launchctl bootout "gui/$UID_NUM/$DAEMON_LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$UID_NUM" "$DAEMON_PLIST"

  printf 'Installed and started %s (Tern daemon is left to Tern.app)\n' "$DAEMON_LABEL"
}

cmd_uninstall() {
  launchctl bootout "gui/$UID_NUM/$DAEMON_LABEL" 2>/dev/null || true
  launchctl bootout "gui/$UID_NUM/$LEGACY_TERN_LABEL" 2>/dev/null || true
  launchctl bootout "gui/$UID_NUM/$LEGACY_HERDR_LABEL" 2>/dev/null || true
  rm -f "$DAEMON_PLIST" "$LEGACY_TERN_PLIST" "$LEGACY_HERDR_PLIST"
  printf 'Uninstalled %s, %s, and %s\n' "$DAEMON_LABEL" "$LEGACY_TERN_LABEL" "$LEGACY_HERDR_LABEL"
}

cmd_restart() {
  launchctl kickstart -k "gui/$UID_NUM/$DAEMON_LABEL"
  printf 'Restarted %s\n' "$DAEMON_LABEL"
}

print_service_status() {
  local label="$1"
  local info state pid
  if ! info="$(launchctl print "gui/$UID_NUM/$label" 2>/dev/null)"; then
    printf '%s: not loaded\n' "$label"
    return 0
  fi

  state="$(printf '%s\n' "$info" | awk -F' = ' '/^\tstate = / { print $2; exit }')"
  pid="$(printf '%s\n' "$info" | awk -F' = ' '/^\tpid = / { print $2; exit }')"
  printf '%s: state=%s pid=%s\n' "$label" "${state:-unknown}" "${pid:-none}"
}

cmd_status() {
  print_service_status "$DAEMON_LABEL"
  if find_tern_bin && "$TERN_BIN" inspect --json >/dev/null 2>&1; then
    printf 'tern daemon: reachable (managed by Tern.app)\n'
  else
    printf 'tern daemon: not running (open Tern.app or enable Start at login in Tern Settings)\n'
  fi
}

cmd_logs() {
  local name path
  for name in pa-daemon.log pa-daemon.err.log; do
    path="$LOG_DIR/$name"
    if [[ -f "$path" ]]; then
      printf '==> %s <==\n' "$path"
      tail -n 30 "$path"
    else
      printf '==> %s (missing) <==\n' "$path"
    fi
  done
  if [[ -f "$TERN_APP_DAEMON_LOG" ]]; then
    printf '==> %s <==\n' "$TERN_APP_DAEMON_LOG"
    tail -n 30 "$TERN_APP_DAEMON_LOG"
  fi
}

usage() {
  printf 'Usage: %s {install|uninstall|restart|status|logs}\n' "$0" >&2
}

if [[ $# -ne 1 ]]; then
  usage
  exit 1
fi

case "$1" in
  install)
    cmd_install
    ;;
  uninstall)
    cmd_uninstall
    ;;
  restart)
    cmd_restart
    ;;
  status)
    cmd_status
    ;;
  logs)
    cmd_logs
    ;;
  *)
    usage
    exit 1
    ;;
esac
