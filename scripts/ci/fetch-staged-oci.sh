#!/usr/bin/env bash
# Usage: scripts/ci/fetch-staged-oci.sh <stage name> <staged image> <staging auth dir> <output oci dir>
# Pulls a pure-data OCI artifact staged by nix-v1 STAGE_NAME from
# registry.xlab.now/staging/ohip-sdk/<stage name>@sha256:<digest> into
# <output oci dir> using skopeo. Runs in a step holding only staging-registry
# (never basic-auth).
set -euo pipefail

if [ $# -ne 4 ]; then
  echo "usage: $0 <stage name> <staged image> <staging auth dir> <output oci dir>" >&2
  exit 2
fi
stage_name=$1
staged_image=$2
stage_auth=$3
output_dir=$4
scratch=${CI_SCRATCH:-/tmp}

cleanup() {
  if [ -n "${temporary:-}" ]; then
    chmod -R u+w "${temporary}" 2>/dev/null || true
    rm -rf "${temporary}" 2>/dev/null || true
  fi
  if [ "${FETCH_WIPE_SCRATCH:-false}" = "true" ]; then
    chmod -R u+w "${scratch}" 2>/dev/null || true
    find "${scratch}" -mindepth 1 -delete 2>/dev/null || true
  fi
}
trap cleanup EXIT

if [ "${FETCH_WIPE_SCRATCH:-false}" = "true" ]; then
  chmod 1777 "${scratch}"
fi

[[ "${stage_name}" =~ ^[a-z0-9]+([._-][a-z0-9]+)*$ ]] || {
  echo "invalid STAGE_NAME: ${stage_name}" >&2
  exit 2
}
[[ "${staged_image}" =~ ^registry\.xlab\.now/staging/ohip-sdk/${stage_name}@sha256:[0-9a-f]{64}$ ]] || {
  echo "STAGED_IMAGE must be registry.xlab.now/staging/ohip-sdk/${stage_name}@<digest>" >&2
  exit 2
}
if [ -n "${stage_auth}" ] && [ -f "${stage_auth}/config.json" ]; then
  authfile="${stage_auth}/config.json"
elif [ -n "${stage_auth}" ] && [ -f "${stage_auth}/.dockerconfigjson" ]; then
  authfile="${stage_auth}/.dockerconfigjson"
else
  echo "staging-registry workspace is missing its config" >&2
  exit 2
fi

temporary=$(mktemp -d "${scratch}/fetch.XXXXXXXX")
printf '%s\n' '{"default":[{"type":"insecureAcceptAnything"}]}' > "${temporary}/policy.json"
skopeo --tmpdir "${temporary}" --policy "${temporary}/policy.json" copy \
  --authfile "${authfile}" --src-tls-verify=true --retry-times 3 \
  "docker://${staged_image}" "oci:${output_dir}"

if [ -n "${FETCH_GROUP:-}" ]; then
  chgrp -R "${FETCH_GROUP}" "${output_dir}"
  chmod -R u+rwX,g+rwX,o+rX "${output_dir}"
else
  chmod -R u+rwX,go+rX "${output_dir}"
fi
