#!/usr/bin/env bash
# Usage: TOKEN_FILE=<file> scripts/ci/release-please/release-please.sh
# Holds the GitHub App token, so .tekton/release-please.yaml runs it from its
# own read-only checkout of this directory (ci-scripts) at the pushed main
# commit. Creates the GitHub release and tag for a merged release PR, then
# opens or updates the next release PR, with the CLI pinned by
# package-lock.json. The CLI is installed in a temporary directory, so the
# checkout is only read.
set -euo pipefail
: "${TOKEN_FILE:?TOKEN_FILE must name the GitHub token file}"
if [ "$#" -ne 0 ]; then
  echo "usage: TOKEN_FILE=<file> $0" >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/release-please.XXXXXX")
trap 'rm -rf "$work"' EXIT
cp "$here/package.json" "$here/package-lock.json" "$work/"
cd "$work"
npm ci --ignore-scripts --no-audit --no-fund --cache "$work/npm-cache"
token=$(cat "$TOKEN_FILE")
for command in github-release release-pr; do
  ./node_modules/.bin/release-please "$command" \
    --token="$token" \
    --repo-url=applyinnovations/ohip-sdk \
    --target-branch=main \
    --config-file=release-please-config.json \
    --manifest-file=.release-please-manifest.json
done
