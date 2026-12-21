#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
UID_NUM="$(id -u)"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
LOG_DIR="$HOME/Library/Logs/nano"

HERDR_LABEL="com.nano.herdr-server"
DAEMON_LABEL="com.nano.pa-daemon"
HERDR_PLIST="$LAUNCH_AGENTS_DIR/${HERDR_LABEL}.plist"
DAEMON_PLIST="$LAUNCH_AGENTS_DIR/${DAEMON_LABEL}.plist"
DAEMON_ENTRY="$REPO_DIR/packages/channels/dist/daemon.js"
HERDR_SOCK="$HOME/.config/herdr/herdr.sock"

NODE_BIN=""
HERDR_BIN=""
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

resolve_runtime() {
  NODE_BIN="$(command -v node 2>/dev/null || true)"
  if [[ -z "$NODE_BIN" ]]; then
    NODE_BIN="$HOME/.local/bin/node"
  fi
  if [[ ! -x "$NODE_BIN" ]]; then
    die "node binary not found or not executable (checked PATH and $HOME/.local/bin/node)"
  fi

  HERDR_BIN="$(command -v herdr 2>/dev/null || true)"
  if [[ -z "$HERDR_BIN" ]]; then
    HERDR_BIN="$HOME/.local/bin/herdr"
  fi
  if [[ ! -x "$HERDR_BIN" ]]; then
    die "herdr binary not found or not executable (checked PATH and $HOME/.local/bin/herdr)"
  fi

  SERVICE_PATH=""
  add_path_entry "$HOME/.local/bin"
  add_path_entry "$(dirname "$NODE_BIN")"
  add_path_entry "$(dirname "$HERDR_BIN")"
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

  write_plist \
    "$HERDR_LABEL" \
    "$HERDR_BIN" \
    "server" \
    "$LOG_DIR/herdr-server.log" \
    "$LOG_DIR/herdr-server.err.log" \
    "$HERDR_PLIST"

  write_plist \
    "$DAEMON_LABEL" \
    "$NODE_BIN" \
    "$DAEMON_ENTRY" \
    "$LOG_DIR/pa-daemon.log" \
    "$LOG_DIR/pa-daemon.err.log" \
    "$DAEMON_PLIST"

  plutil -lint "$HERDR_PLIST"
  plutil -lint "$DAEMON_PLIST"

  launchctl bootout "gui/$UID_NUM/$HERDR_LABEL" 2>/dev/null || true
  launchctl bootout "gui/$UID_NUM/$DAEMON_LABEL" 2>/dev/null || true

  launchctl bootstrap "gui/$UID_NUM" "$HERDR_PLIST"
  sleep 1
  launchctl bootstrap "gui/$UID_NUM" "$DAEMON_PLIST"

  printf 'Installed and started %s and %s\n' "$HERDR_LABEL" "$DAEMON_LABEL"
}

cmd_uninstall() {
  launchctl bootout "gui/$UID_NUM/$DAEMON_LABEL" 2>/dev/null || true
  launchctl bootout "gui/$UID_NUM/$HERDR_LABEL" 2>/dev/null || true
  rm -f "$HERDR_PLIST" "$DAEMON_PLIST"
  printf 'Uninstalled %s and %s\n' "$HERDR_LABEL" "$DAEMON_LABEL"
}

cmd_restart() {
  launchctl kickstart -k "gui/$UID_NUM/$HERDR_LABEL"
  sleep 1
  launchctl kickstart -k "gui/$UID_NUM/$DAEMON_LABEL"
  printf 'Restarted %s and %s\n' "$HERDR_LABEL" "$DAEMON_LABEL"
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
  print_service_status "$HERDR_LABEL"
  print_service_status "$DAEMON_LABEL"
  if [[ -S "$HERDR_SOCK" ]]; then
    printf 'herdr socket: exists (%s)\n' "$HERDR_SOCK"
  elif [[ -e "$HERDR_SOCK" ]]; then
    printf 'herdr socket: exists but is not a socket (%s)\n' "$HERDR_SOCK"
  else
    printf 'herdr socket: missing (%s)\n' "$HERDR_SOCK"
  fi
}

cmd_logs() {
  local name path
  for name in herdr-server.log herdr-server.err.log pa-daemon.log pa-daemon.err.log; do
    path="$LOG_DIR/$name"
    if [[ -f "$path" ]]; then
      printf '==> %s <==\n' "$path"
      tail -n 30 "$path"
    else
      printf '==> %s (missing) <==\n' "$path"
    fi
  done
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
