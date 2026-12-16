#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-status}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
. "$REPO_ROOT/scripts/node-runtime.sh"
ALIAS="${TUNNEL_ALIAS:-local-chrome}"
LABEL="${LOCAL_CHROME_LAUNCH_AGENT_LABEL:-com.kapunakap.chatgpt-chrome-bridge.local-chrome}"
HEALTH_LABEL="${LOCAL_CHROME_HEALTH_LAUNCH_AGENT_LABEL:-$LABEL.health}"
PROFILE_DIR="${TUNNEL_CLIENT_PROFILE_DIR:-$HOME/.config/tunnel-client}"
PROFILE_PATH="$PROFILE_DIR/$ALIAS.yaml"
RUNTIME_API_KEY_FILE="${CONTROL_PLANE_RUNTIME_API_KEY_FILE:-$HOME/.config/chatgpt-browser-bridge/runtime-api-key}"
LAUNCH_AGENT_DIR="${LOCAL_CHROME_LAUNCH_AGENT_DIR:-$HOME/Library/LaunchAgents}"
PLIST_PATH="${LOCAL_CHROME_LAUNCH_AGENT_PLIST:-$LAUNCH_AGENT_DIR/$LABEL.plist}"
HEALTH_PLIST_PATH="${LOCAL_CHROME_HEALTH_LAUNCH_AGENT_PLIST:-$LAUNCH_AGENT_DIR/$HEALTH_LABEL.plist}"
LOG_DIR="${LOCAL_CHROME_LAUNCH_AGENT_LOG_DIR:-$HOME/Library/Application Support/chatgpt-browser-bridge/launchd}"
STDOUT_LOG="$LOG_DIR/local-chrome.stdout.log"
STDERR_LOG="$LOG_DIR/local-chrome.stderr.log"
SERVICE_PATH="${LOCAL_CHROME_SERVICE_PATH:-$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}"
GUI_DOMAIN="gui/$(id -u)"
SERVICE_TARGET="$GUI_DOMAIN/$LABEL"
HEALTH_TARGET="$GUI_DOMAIN/$HEALTH_LABEL"
TUNNEL_CLIENT_SHIM="$REPO_ROOT/scripts/tunnel-client-current.sh"
BROWSERJACK_SHIM="${BROWSERJACK_COMMAND:-$REPO_ROOT/scripts/browserjack-discovery-compat.mjs}"
HEALTH_PROBE="$REPO_ROOT/scripts/browserjack-health.mjs"
HEALTH_SERVICE="$REPO_ROOT/scripts/health-service.sh"
# Hosted startup waits for launchd while the hosted client initializes MCP.
# DevKit startup also verifies its native owner and action socket.
STARTUP_STABILITY_CHECKS=3
STARTUP_MAX_CHECKS=10
DEVKIT_STARTUP_MAX_CHECKS=25
STARTUP_STABILITY_INTERVAL_SECONDS=1

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage: bash scripts/service.sh <install|start|stop|restart|status|uninstall>

Manages the user-level launchd service that owns the Local Chrome tunnel plus
its bounded BrowserJack user/session health watcher. The tunnel profile and
runtime API key remain outside this repository.
USAGE
}

require_macos() {
  [[ "$(uname -s)" == "Darwin" ]] || fail "The persistent Local Chrome service requires macOS."
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required."
}

select_service_node() {
  select_node_runtime "$SERVICE_PATH" || fail "No working Node.js 22+ executable is available."
  export LOCAL_CHROME_SERVICE_PATH="$SERVICE_PATH"
}

validate_private_file() {
  local path="$1"
  local label="$2"

  [[ -f "$path" && -s "$path" ]] || fail "$label is missing or empty: $path"
  [[ "$(stat -f '%Su' "$path")" == "$(id -un)" ]] || fail "$label must be owned by the current user."
  [[ "$(stat -f '%Lp' "$path")" == "600" ]] || fail "$label permissions must be 600."
}

validate_inputs() {
  require_macos
  require_command launchctl
  require_command plutil
  require_command python3
  select_service_node
  require_command tunnel-client
  [[ -x "$BROWSERJACK_SHIM" ]] || fail "BrowserJack launcher not found or not executable: $BROWSERJACK_SHIM"
  [[ -x "$TUNNEL_CLIENT_SHIM" ]] || fail "Tunnel-client launcher not found or not executable: $TUNNEL_CLIENT_SHIM"
  [[ -f "$HEALTH_PROBE" ]] || fail "BrowserJack health probe is missing: $HEALTH_PROBE"
  [[ -f "$HEALTH_SERVICE" ]] || fail "Local Chrome health watcher manager is missing: $HEALTH_SERVICE"
  case "${BROWSERJACK_DEVKIT_SESSION_OWNER:-hosted}" in
    hosted) ;;
    devkit)
      [[ "${BROWSERJACK_DEVKIT_ACTIONS_ENABLED:-false}" == true ]] || fail "DevKit session ownership requires explicit action-socket opt-in."
      [[ "$BROWSERJACK_SHIM" == "$REPO_ROOT/scripts/browserjack-discovery-compat.mjs" ]] || fail "DevKit ownership requires the checked-in discovery wrapper."
      ;;
    *) fail "BROWSERJACK_DEVKIT_SESSION_OWNER must be hosted or devkit." ;;
  esac
  "$TUNNEL_CLIENT_SHIM" --version >/dev/null
  [[ "$ALIAS" =~ ^[A-Za-z0-9._-]+$ ]] || fail "Invalid tunnel alias: $ALIAS"
  [[ "$LABEL" =~ ^[A-Za-z0-9.-]+$ ]] || fail "Invalid launch-agent label: $LABEL"
  [[ "$HEALTH_LABEL" =~ ^[A-Za-z0-9.-]+$ ]] || fail "Invalid health launch-agent label: $HEALTH_LABEL"
  validate_private_file "$PROFILE_PATH" "Tunnel profile"
  validate_private_file "$RUNTIME_API_KEY_FILE" "Runtime API key file"
}

service_loaded() {
  launchctl print "$SERVICE_TARGET" >/dev/null 2>&1
}

health_service_loaded() {
  launchctl print "$HEALTH_TARGET" >/dev/null 2>&1
}

runtime_running() {
  local status_json=''

  status_json="$("$TUNNEL_CLIENT_SHIM" runtimes --json status "$ALIAS" 2>/dev/null)" || return 1
  STATUS_JSON="$status_json" python3 - <<'PY'
import json
import os

try:
    value = json.loads(os.environ["STATUS_JSON"])
except (KeyError, json.JSONDecodeError):
    raise SystemExit(1)
raise SystemExit(0 if value.get("process_running") is True else 1)
PY
}

launchd_process_alive() {
  local launch_output=''
  local state=''
  local pid=''

  launch_output="$(launchctl print "$SERVICE_TARGET" 2>/dev/null)" || return 1
  state="$(printf '%s\n' "$launch_output" | sed -n 's/^[[:space:]]*state = //p' | head -n 1)"
  pid="$(printf '%s\n' "$launch_output" | sed -n 's/^[[:space:]]*pid = //p' | head -n 1)"
  [[ "$state" == "running" && -n "$pid" ]] || return 1
  kill -0 "$pid" 2>/dev/null && return 0

  launch_output="$(launchctl print "$SERVICE_TARGET" 2>/dev/null)" || return 1
  state="$(printf '%s\n' "$launch_output" | sed -n 's/^[[:space:]]*state = //p' | head -n 1)"
  pid="$(printf '%s\n' "$launch_output" | sed -n 's/^[[:space:]]*pid = //p' | head -n 1)"
  [[ "$state" == "running" && -n "$pid" ]]
}

browser_probe() {
  "$NODE_BIN" "$HEALTH_PROBE" probe
}

wait_for_runtime_stop() {
  for _ in {1..20}; do
    runtime_running || return 0
    sleep 1
  done
  fail "Tunnel runtime did not stop within 20 seconds."
}

print_startup_status() {
  local owner_mode="$1"
  printf 'launch_agent_loaded=true\n'
  printf 'launch_agent_pid_alive=true\n'
  printf 'launch_agent_owns_process=true\n'
  printf 'runtime_process_owner=launchd\n'
  printf 'process_running=true\n'
  if [[ "$owner_mode" == devkit ]]; then
    printf 'browser_readiness=devkit-ready\n'
    printf 'browser_ready=true\n'
    printf 'tunnel_readiness=pending-managed-tunnel-check\n'
  else
    printf 'browser_readiness=pending-hosted-initialize\n'
    printf 'tunnel_readiness=pending-hosted-initialize\n'
  fi
  printf 'startup_ready=true\n'
}

wait_for_launchd_startup() {
  local consecutive_checks=0 owner_mode='' max_checks="$STARTUP_MAX_CHECKS"
  local last_check='LaunchAgent has not been checked yet.'
  owner_mode="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:BROWSERJACK_DEVKIT_SESSION_OWNER' "$PLIST_PATH" 2>/dev/null || true)"
  if [[ "$owner_mode" == devkit ]]; then max_checks="$DEVKIT_STARTUP_MAX_CHECKS"; fi

  printf 'Starting Local Chrome service; waiting for the launchd-owned main service to stabilize (%s consecutive checks, max %s checks)...\n' \
    "$STARTUP_STABILITY_CHECKS" "$max_checks"
  for ((attempt = 1; attempt <= max_checks; attempt++)); do
    if ! service_loaded; then
      last_check='LaunchAgent is not loaded.'
      consecutive_checks=0
    elif ! launchd_process_alive; then
      last_check='LaunchAgent is loaded but its process is not running.'
      consecutive_checks=0
    elif [[ "$owner_mode" == devkit ]] && ! "$NODE_BIN" "$HEALTH_PROBE" probe-devkit --timeout-ms 1500 >/dev/null 2>&1; then
      last_check='DevKit Chrome ownership and its private sockets are not ready.'
      consecutive_checks=0
    else
      consecutive_checks=$((consecutive_checks + 1))
      last_check='LaunchAgent is loaded with an alive running PID.'
      printf '%s Stability check %d/%s passed (%d/%s consecutive).\n' \
        "$last_check" "$attempt" "$max_checks" "$consecutive_checks" "$STARTUP_STABILITY_CHECKS"
      if (( consecutive_checks >= STARTUP_STABILITY_CHECKS )); then
        print_startup_status "$owner_mode"
        return 0
      fi
    fi
    if (( consecutive_checks == 0 )); then
      printf 'Stability check %d/%s failed; consecutive counter reset: %s\n' \
        "$attempt" "$max_checks" "$last_check"
    fi
    if (( attempt < max_checks )); then
      sleep "$STARTUP_STABILITY_INTERVAL_SECONDS"
    fi
  done
  fail "LaunchAgent startup did not stabilize after $max_checks checks: $last_check"
}

stop_runtime_if_running() {
  if runtime_running; then
    "$TUNNEL_CLIENT_SHIM" runtimes --json stop "$ALIAS" >/dev/null
    wait_for_runtime_stop
  fi
}

render_plist() {
  local output_path="$1"
  local tunnel_client_bin="$2"

  python3 - \
    "$output_path" \
    "$LABEL" \
    "$tunnel_client_bin" \
    "$PROFILE_DIR" \
    "$ALIAS" \
    "$HOME" \
    "$SERVICE_PATH" \
    "$STDOUT_LOG" \
    "$STDERR_LOG" \
    "${CHATGPT_APP_PATH:-}" \
    "${BROWSERJACK_DEVKIT_ACTIONS_ENABLED:-false}" \
    "${BROWSERJACK_AUTO_REVIEW_SIGNED_UPDATES:-false}" \
    "${BROWSERJACK_DEVKIT_SESSION_OWNER:-hosted}" <<'PY'
import plistlib
import sys

(
    output_path,
    label,
    tunnel_client_bin,
    profile_dir,
    alias,
    home,
    service_path,
    stdout_log,
    stderr_log,
    chatgpt_app_path,
    devkit_actions_enabled,
    auto_review_signed_updates,
    devkit_session_owner,
) = sys.argv[1:]

environment = {
    "HOME": home,
    "PATH": service_path,
    "MCP_STDIO_SEND_INITIALIZED_NOTIFICATION": "true",
}
if chatgpt_app_path:
    environment["CHATGPT_APP_PATH"] = chatgpt_app_path
if devkit_actions_enabled == "true":
    environment["BROWSERJACK_DEVKIT_ACTIONS_ENABLED"] = "true"
if auto_review_signed_updates == "true":
    environment["BROWSERJACK_AUTO_REVIEW_SIGNED_UPDATES"] = "true"
if devkit_session_owner == "devkit":
    environment["BROWSERJACK_DEVKIT_SESSION_OWNER"] = "devkit"

value = {
    "Label": label,
    "ProgramArguments": [
        tunnel_client_bin,
        "run",
        "--profile-dir",
        profile_dir,
        "--profile",
        alias,
    ],
    "RunAtLoad": True,
    "KeepAlive": True,
    "ProcessType": "Background",
    "ThrottleInterval": 30,
    "Umask": 0o077,
    "WorkingDirectory": "/",
    "EnvironmentVariables": environment,
    "StandardOutPath": stdout_log,
    "StandardErrorPath": stderr_log,
}

with open(output_path, "wb") as handle:
    plistlib.dump(value, handle, fmt=plistlib.FMT_XML, sort_keys=False)
PY
}

bootstrap_service() {
  if ! service_loaded; then
    if ! launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH"; then
      launchctl bootout "$SERVICE_TARGET" >/dev/null 2>&1 || true
      sleep 1
      launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH"
    fi
  fi
  launchctl enable "$SERVICE_TARGET"
  launchctl kickstart -k "$SERVICE_TARGET"
}

install_service() {
  local tunnel_client_bin=''
  local service_tmp_dir=''
  local rendered_plist=''

  validate_inputs
  tunnel_client_bin="$TUNNEL_CLIENT_SHIM"
  service_tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/chatgpt-chrome-bridge-service.XXXXXX")"
  rendered_plist="$service_tmp_dir/$LABEL.plist"
  trap 'rm -f "$rendered_plist"; rmdir "$service_tmp_dir" 2>/dev/null || true' EXIT

  mkdir -p "$LAUNCH_AGENT_DIR" "$LOG_DIR"
  chmod 700 "$LOG_DIR"
  touch "$STDOUT_LOG" "$STDERR_LOG"
  chmod 600 "$STDOUT_LOG" "$STDERR_LOG"
  render_plist "$rendered_plist" "$tunnel_client_bin"
  plutil -lint "$rendered_plist" >/dev/null

  bash "$HEALTH_SERVICE" stop >/dev/null 2>&1 || true
  if service_loaded; then
    launchctl bootout "$SERVICE_TARGET"
    wait_for_runtime_stop
  fi
  stop_runtime_if_running

  install -m 600 "$rendered_plist" "$PLIST_PATH"
  bootstrap_service
  bash "$HEALTH_SERVICE" install
  wait_for_launchd_startup
  rm -f "$rendered_plist"
  rmdir "$service_tmp_dir"
  trap - EXIT
  printf 'SERVICE_INSTALLED=1\n'
  printf 'HEALTH_WATCH_INSTALLED=1\n'
}

start_service() {
  validate_inputs
  [[ -f "$PLIST_PATH" ]] || fail "LaunchAgent is not installed. Run: bash scripts/service.sh install"
  [[ -f "$HEALTH_PLIST_PATH" ]] || fail "Health watcher is not installed. Run: bash scripts/service.sh install"
  if ! service_loaded; then
    stop_runtime_if_running
    bootstrap_service
  fi
  bash "$HEALTH_SERVICE" start
  wait_for_launchd_startup
  printf 'SERVICE_STARTED=1\n'
}

stop_service() {
  require_macos
  require_command launchctl
  require_command tunnel-client

  bash "$HEALTH_SERVICE" stop >/dev/null 2>&1 || true
  if service_loaded; then
    launchctl bootout "$SERVICE_TARGET"
    wait_for_runtime_stop
  else
    stop_runtime_if_running
  fi
  printf 'health_watch_loaded=false\n'
  printf 'launch_agent_loaded=false\n'
  printf 'SERVICE_STOPPED=1\n'
}

restart_service() {
  validate_inputs
  [[ -f "$PLIST_PATH" ]] || fail "LaunchAgent is not installed. Run: bash scripts/service.sh install"

  if service_loaded; then
    launchctl kickstart -k "$SERVICE_TARGET"
  else
    stop_runtime_if_running
    bootstrap_service
  fi
  if [[ -f "$HEALTH_PLIST_PATH" ]]; then
    bash "$HEALTH_SERVICE" start >/dev/null
  fi
  wait_for_launchd_startup
  printf 'SERVICE_RESTARTED=1\n'
}

service_status() {
  local launch_output=''
  local state='not-loaded'
  local pid=''
  local umask_value=''
  local running=false
  local pid_alive=false
  local tunnel_status=''
  local tunnel_status_rc=0
  local tunnel_process_running=false
  local tunnel_healthy=false
  local tunnel_ready=false
  local effective_process_running=false
  local browser_ready=false
  local chrome_discovered=false
  local user_binding_ready=false
  local tabs_api_ready=false
  local health_loaded=false
  local tunnel_fields=''
  local probe_json=''

  require_macos
  require_command launchctl
  require_command tunnel-client
  select_service_node
  printf 'launch_agent_label=%s\n' "$LABEL"
  if [[ -f "$PLIST_PATH" ]]; then
    printf 'launch_agent_installed=true\n'
  else
    printf 'launch_agent_installed=false\n'
  fi

  if service_loaded; then
    launch_output="$(launchctl print "$SERVICE_TARGET")"
    state="$(printf '%s\n' "$launch_output" | sed -n 's/^[[:space:]]*state = //p' | head -n 1)"
    pid="$(printf '%s\n' "$launch_output" | sed -n 's/^[[:space:]]*pid = //p' | head -n 1)"
    umask_value="$(printf '%s\n' "$launch_output" | sed -n 's/^[[:space:]]*umask = //p' | head -n 1)"
    if launchd_process_alive; then
      pid_alive=true
      running=true
    fi
    printf 'launch_agent_loaded=true\n'
  else
    printf 'launch_agent_loaded=false\n'
  fi

  printf 'launch_agent_state=%s\n' "$state"
  printf 'launch_agent_running=%s\n' "$running"
  printf 'launch_agent_pid_alive=%s\n' "$pid_alive"
  [[ -n "$pid" ]] && printf 'launch_agent_pid=%s\n' "$pid"
  [[ -n "$umask_value" ]] && printf 'launch_agent_umask=%s\n' "$umask_value"

  if [[ -f "$HEALTH_PLIST_PATH" ]]; then
    printf 'health_watch_installed=true\n'
  else
    printf 'health_watch_installed=false\n'
  fi
  if health_service_loaded; then
    health_loaded=true
  fi
  printf 'health_watch_loaded=%s\n' "$health_loaded"

  set +e
  tunnel_status="$("$TUNNEL_CLIENT_SHIM" runtimes --json status "$ALIAS" 2>/dev/null)"
  tunnel_status_rc=$?
  set -e
  if [[ "$tunnel_status_rc" -eq 0 ]]; then
    tunnel_fields="$(TUNNEL_STATUS="$tunnel_status" python3 -c '
import json
import os
value = json.loads(os.environ["TUNNEL_STATUS"])
for key in ("process_running", "healthy", "ready"):
    print(f"tunnel_{key}={str(value.get(key) is True).lower()}")
print("tunnel_runtime_state=" + str(value.get("runtime_state", "unknown")))
')"
    while IFS= read -r line; do
      case "$line" in
        tunnel_process_running=true) tunnel_process_running=true ;;
        tunnel_healthy=true) tunnel_healthy=true ;;
        tunnel_ready=true) tunnel_ready=true ;;
        tunnel_runtime_state=*) printf '%s\n' "$line" ;;
      esac
    done <<<"$tunnel_fields"
  else
    printf 'tunnel_runtime_state=unavailable\n'
  fi
  if [[ "$running" == true || "$tunnel_process_running" == true ]]; then
    effective_process_running=true
  fi
  printf 'launch_agent_owns_process=%s\n' "$running"
  if [[ "$running" == true ]]; then
    printf 'runtime_process_owner=launchd\n'
    printf 'tunnel_process_running=true\n'
  else
    printf 'runtime_process_owner=managed\n'
    printf 'tunnel_process_running=%s\n' "$effective_process_running"
  fi
  printf 'tunnel_managed_runtime_process_running=%s\n' "$tunnel_process_running"
  printf 'tunnel_alive=%s\n' "$effective_process_running"
  printf 'process_running=%s\n' "$effective_process_running"
  printf 'tunnel_healthy=%s\n' "$tunnel_healthy"
  printf 'tunnel_ready=%s\n' "$tunnel_ready"

  set +e
  probe_json="$(browser_probe 2>/dev/null)"
  probe_rc=$?
  set -e
  if [[ "$probe_rc" -eq 0 ]]; then
    probe_fields="$(PROBE_JSON="$probe_json" python3 -c '
import json
import os
value = json.loads(os.environ["PROBE_JSON"])
print("chrome_discovered=" + str(value.get("chromeDiscovered") is True).lower())
print("user_binding_ready=" + str(value.get("userBindingUsable") is True).lower())
print("tabs_api_ready=" + str(value.get("tabsApiUsable") is True).lower())
')"
    while IFS= read -r line; do
      case "$line" in
        chrome_discovered=true) chrome_discovered=true ;;
        user_binding_ready=true) user_binding_ready=true ;;
        tabs_api_ready=true) tabs_api_ready=true ;;
      esac
    done <<<"$probe_fields"
    if [[ "$chrome_discovered" == true && "$user_binding_ready" == true && "$tabs_api_ready" == true ]]; then
      browser_ready=true
    fi
  fi
  printf 'chrome_discovered=%s\n' "$chrome_discovered"
  printf 'user_binding_ready=%s\n' "$user_binding_ready"
  printf 'tabs_api_ready=%s\n' "$tabs_api_ready"
  printf 'browser_ready=%s\n' "$browser_ready"

  if [[ "$running" == true && "$tunnel_healthy" == true && "$tunnel_ready" == true && "$browser_ready" == true && "$health_loaded" == true ]]; then
    printf 'service_ready=true\n'
    return 0
  fi
  printf 'service_ready=false\n'
  return 2
}

uninstall_service() {
  require_macos
  require_command launchctl
  require_command tunnel-client

  bash "$HEALTH_SERVICE" uninstall >/dev/null 2>&1 || true
  if service_loaded; then
    launchctl bootout "$SERVICE_TARGET"
    wait_for_runtime_stop
  else
    stop_runtime_if_running
  fi
  rm -f "$PLIST_PATH"
  launchctl enable "$SERVICE_TARGET"
  printf 'SERVICE_UNINSTALLED=1\n'
  printf 'Tunnel profile, runtime API key, health state, and logs were preserved.\n'
}

case "$ACTION" in
  install) install_service ;;
  start) start_service ;;
  stop) stop_service ;;
  restart) restart_service ;;
  status) service_status ;;
  uninstall) uninstall_service ;;
  -h|--help|help) usage ;;
  *)
    usage >&2
    fail "Unknown service action: $ACTION"
    ;;
esac
