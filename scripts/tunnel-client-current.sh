#!/usr/bin/env bash
set -euo pipefail

EXPECTED_TUNNEL_CLIENT_VERSION="0.0.14"

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

if [[ "${1:-}" == "--expected-version" ]]; then
  printf '%s\n' "$EXPECTED_TUNNEL_CLIENT_VERSION"
  exit 0
fi

command -v tunnel-client >/dev/null 2>&1 || fail "tunnel-client is not installed; run bash scripts/bootstrap-local.sh."
actual_version_full="$(tunnel-client --version | awk '{print $1}')"
actual_version="${actual_version_full%%+*}"
[[ "$actual_version" == "$EXPECTED_TUNNEL_CLIENT_VERSION" ]] || {
  fail "Unsupported tunnel-client version: $actual_version_full (expected $EXPECTED_TUNNEL_CLIENT_VERSION). Run bash scripts/bootstrap-local.sh."
}

# ChatGPT can omit notifications/initialized between independent hosted stdio
# commands. tunnel-client 0.0.14 completes that lifecycle and suppresses a later
# duplicate only when this compatibility mode is explicitly enabled.
export MCP_STDIO_SEND_INITIALIZED_NOTIFICATION=true

if [[ "${1:-}" == "run" && "${*: -2}" == "--profile local-chrome" ]]; then
  runtime_bin="$HOME/Library/Application Support/chatgpt-browser-bridge/bin/tunnel-client-runtime-$EXPECTED_TUNNEL_CLIENT_VERSION"
  runtime_checksum="90956360eae00916e2d280541cc82b2ca77b555bfa94ac9f2ac17de51ea28d76"
  if [[ -x "$runtime_bin" && ! -L "$runtime_bin" ]]; then
    actual_checksum="$(/usr/bin/shasum -a 256 "$runtime_bin" | awk '{print $1}')" || actual_checksum=''
    if [[ "$actual_checksum" == "$runtime_checksum" ]]; then
      exec "$runtime_bin" "$@"
    fi
    printf 'Local Chrome: runtime-only binary checksum changed. Using the full client.\n' >&2
  fi
fi

exec tunnel-client "$@"
