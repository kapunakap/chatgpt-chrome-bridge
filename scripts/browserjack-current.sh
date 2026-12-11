#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FINGERPRINT_HELPER="$REPO_ROOT/scripts/browserjack-fingerprint.mjs"
RUNTIME_HELPER="$REPO_ROOT/scripts/browserjack-runtime.mjs"
SUPERVISOR="$REPO_ROOT/scripts/browserjack-supervisor.mjs"
ADAPTER_ID="$(node "$FINGERPRINT_HELPER" config adapterId)"
EXPECTED_HOST_NAME="$(node "$FINGERPRINT_HELPER" config nativeHostName)"
VERIFIED_BUILDS_FILE="$(node "$FINGERPRINT_HELPER" config verifiedBuildsFile)"
export BROWSERJACK_VERIFIED_BUILDS_FILE="$VERIFIED_BUILDS_FILE"

PATCHED_ROOT="${BROWSERJACK_PATCHED_ROOT:-${CODEX_HOME:-$HOME/.codex}/chatgpt-browser-bridge/browserjack/$ADAPTER_ID}"
APP="${CHATGPT_APP_PATH:-/Applications/ChatGPT.app}"
MANIFEST="${BROWSERJACK_MANIFEST_PATH:-$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.openai.codexextension.json}"
APPROVAL_FILE="${BROWSERJACK_APPROVAL_FILE:-$HOME/.config/chatgpt-browser-bridge/browser-runtime-approvals.json}"

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

[[ -f "$PATCHED_ROOT/dist/cli.js" ]] || fail "Prepared BrowserJack runtime is missing: $PATCHED_ROOT/dist/cli.js. Run bash scripts/bootstrap-local.sh."
export BROWSERJACK_APPROVAL_FILE="$APPROVAL_FILE"
export BROWSERJACK_MANIFEST_PATH="$MANIFEST"
export BROWSERJACK_REQUIRE_PER_BUILD_SELF_TEST=1

if [[ "${1:-}" == "run" ]]; then
  # The supervisor owns verification and can wait for the app update to finish.
  shift
  exec node "$SUPERVISOR" -- "$PATCHED_ROOT/dist/cli.js" run "$@"
fi

[[ -f "$MANIFEST" ]] || fail "Chrome native-host manifest is missing: $MANIFEST"
validated_runtime="$(node "$RUNTIME_HELPER" resolve --app "$APP" --manifest "$MANIFEST")"
fingerprint="$(printf '%s' "$validated_runtime" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).fingerprint))')"
extension_id="$(printf '%s' "$validated_runtime" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).extensionId))')"
native_host_name="$(printf '%s' "$validated_runtime" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).nativeHostName))')"
tinysky_enabled="$(printf '%s' "$validated_runtime" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).tinyskyEnabled ?? "0"))')"
[[ "$native_host_name" == "$EXPECTED_HOST_NAME" ]] || fail "Signed native-host name does not match the approved bridge identity"

trusted_services="$(printf '%s' "$validated_runtime" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify({browser:JSON.parse(s).browserServicePath})))')"
export BROWSERJACK_VALIDATED_RUNTIME_JSON="$validated_runtime"
export BROWSERJACK_RUNTIME_FINGERPRINT="$fingerprint"
export BROWSERJACK_EXPERIMENT_NATIVE_HOST_NAME="$native_host_name"
export BROWSERJACK_EXPERIMENT_EXTENSION_ID="$extension_id"
export NODE_REPL_TRUSTED_SERVICES="$trusted_services"
export BROWSER_USE_CODEX_APP_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist")"
export BROWSER_USE_CODEX_APP_BUILD_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP/Contents/Info.plist")"
export BROWSER_USE_CODEX_APP_BUILD_FLAVOR="prod"
export NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS="1000"
export BROWSER_USE_AVAILABLE_BACKENDS="chrome"
export BROWSER_USE_TINYSKY_ENABLED="$tinysky_enabled"

exec node "$PATCHED_ROOT/dist/cli.js" "$@"
