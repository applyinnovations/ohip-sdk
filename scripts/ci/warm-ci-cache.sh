#!/usr/bin/env bash
# Populate the Garage ci-cache directory (.ci-cache/{npm,go-mod,go-build}) on
# pushes to main so pull requests hit warm npm and Go caches on their first run.
# Run inside `nix develop`.
set -euo pipefail
cd "$(dirname "$0")/../.."

# shellcheck source=/dev/null
source scripts/ci/ci-cache.sh

CI_CACHE_DIR="${CI_CACHE_DIR:-.ci-cache}"
ci_cache_init "$CI_CACHE_DIR"
ci_cache_prune_stale

scripts/ci/fetch-oracle-specs.sh &
pid_fetch=$!
npm ci --prefer-offline --no-audit --no-fund &
pid_npm=$!

prep_status=0
wait "$pid_fetch" || prep_status=$?
wait "$pid_npm" || prep_status=$?
if [ "$prep_status" -ne 0 ]; then
  exit "$prep_status"
fi

npm run clean
OHIP_GENERATORS=go npm run generate
npm run test:go

ci_cache_write_stamps
ci_cache_clean
ci_cache_check_size
