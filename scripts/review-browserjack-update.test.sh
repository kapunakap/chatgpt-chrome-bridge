#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$REPO_ROOT/scripts/review-browserjack-update.sh"

TEST_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/browserjack-review-rollback.XXXXXX")"
trap 'rm -rf "$TEST_ROOT"' EXIT

target="$TEST_ROOT/target.json"
backup="$TEST_ROOT/backup"
printf 'before\n' >"$target"
chmod 600 "$target"
snapshot_file "$target" "$backup"
printf 'after\n' >"$target"
restore_file "$target" "$backup"
[[ "$(<"$target")" == "before" ]]
if [[ "$(uname -s)" == "Darwin" ]]; then
  target_mode="$(stat -f '%Lp' "$target")"
else
  target_mode="$(stat -c '%a' "$target")"
fi
[[ "$target_mode" == "600" ]]

absent="$TEST_ROOT/absent.json"
absent_backup="$TEST_ROOT/absent-backup"
snapshot_file "$absent" "$absent_backup"
printf 'temporary\n' >"$absent"
restore_file "$absent" "$absent_backup"
[[ ! -e "$absent" ]]

SERVICE_CHECK="$TEST_ROOT/check.sh"
export expected_stage="$TEST_ROOT/staged.json"
cat > "$SERVICE_CHECK" <<'SH'
#!/usr/bin/env bash
set -eu
[[ "$2" == --approval-file && "$3" == "$expected_stage" ]]
if [[ "$1" == doctor ]]; then
  printf 'doctor_ready=%s\n' "${test_doctor_ready:-true}"
else
  printf 'example_title=Example Domain\n'
fi
SH
check_staged_in_launchd "$expected_stage" > "$TEST_ROOT/passed"
grep -qx 'doctor_ready=true' "$TEST_ROOT/passed"
grep -qx 'example_title=Example Domain' "$TEST_ROOT/passed"
if (export test_doctor_ready=false; check_staged_in_launchd "$expected_stage") > "$TEST_ROOT/rejected" 2>&1; then
  printf 'Unready doctor passed the fingerprint review\n' >&2
  exit 1
fi
if grep -q '^example_title=' "$TEST_ROOT/rejected"; then
  printf 'The smoke test ran after an unready doctor\n' >&2
  exit 1
fi

printf 'review_rollback_tests=pass\n'
