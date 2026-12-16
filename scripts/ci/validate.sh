#!/usr/bin/env bash
# The CI check: route PR validation by changed path when CI_PR_SCOPE=changed,
# or regenerate, test and pack both SDKs from a clean tree in full mode.
# Run inside `nix develop`.
set -euo pipefail
cd "$(dirname "$0")/../.."

scope_json=$(node scripts/ci/pr-scope.mjs --json)
scope=$(printf '%s\n' "$scope_json" | jq -r .scope)
specs=$(printf '%s\n' "$scope_json" | jq -r '(.specs // []) | join(",")')
reason=$(printf '%s\n' "$scope_json" | jq -r .reason)
echo "CI validation scope: $scope ($reason)"

case "$scope" in
  docs)
    echo "Docs-only change detected; skipping build and test suites."
    exit 0
    ;;
  ci)
    shellcheck scripts/ci/*.sh scripts/ci/release-please/*.sh
    npm run test:ci
    exit 0
    ;;
  ts|go|full)
    ;;
  *)
    echo "Unexpected validation scope '$scope'; falling back to full." >&2
    scope=full
    specs=""
    ;;
esac

if [ -n "${CI_CACHE_DIR:-}" ]; then
  # shellcheck source=/dev/null
  source scripts/ci/ci-cache.sh
  ci_cache_init "$CI_CACHE_DIR"
fi

shellcheck scripts/ci/*.sh scripts/ci/release-please/*.sh &
pid_shellcheck=$!
scripts/ci/fetch-oracle-specs.sh &
pid_fetch=$!
pid_npm=""
if [ "$scope" != "go" ] || [ -z "${OHIP_OPENAPI_GENERATOR_JAR:-}" ] || [ ! -f "${OHIP_OPENAPI_GENERATOR_JAR:-}" ]; then
  npm ci --prefer-offline --no-audit --no-fund &
  pid_npm=$!
fi

prep_status=0
wait "$pid_shellcheck" || prep_status=$?
wait "$pid_fetch" || prep_status=$?
if [ -n "$pid_npm" ]; then
  wait "$pid_npm" || prep_status=$?
fi
if [ "$prep_status" -ne 0 ]; then
  exit "$prep_status"
fi

status=0
OHIP_VALIDATE_SCOPE="$scope" OHIP_SPECS="$specs" npm run validate || status=$?
if [ "$status" -ne 0 ] && [ -f build.log ]; then
  echo "--- last 200 lines of build.log ---" >&2
  tail -n 200 build.log >&2
fi
exit "$status"
