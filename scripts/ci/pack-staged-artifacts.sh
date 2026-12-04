#!/usr/bin/env bash
# Usage: scripts/ci/pack-staged-artifacts.sh <release|upstream-watch> <artifacts-dir>
# Packs pure-data release or upstream-watch artifacts inside <artifacts-dir>
# into a minimal single-layer Docker archive and links <artifacts-dir>/.nix-result
# to it. nix-v1's export-archive, convert-archive and stage-image steps then
# stage it to registry.xlab.now/staging/ohip-sdk/<STAGE_NAME>@sha256:... with
# zero PVCs.
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 <release|upstream-watch> <artifacts-dir>" >&2
  exit 2
fi
mode=$1
artifacts=$2
[ -d "${artifacts}" ] && [ ! -L "${artifacts}" ] || {
  echo "artifacts dir does not exist: ${artifacts}" >&2
  exit 2
}

stage=$(mktemp -d "${artifacts}/.pack-staged.XXXXXXXX")
trap 'rm -rf "${stage}"' EXIT
mkdir -p "${stage}/payload" "${stage}/docker"

copy_regular() {
  local src=$1 name=$2
  [ -f "${src}" ] && [ ! -L "${src}" ] || {
    echo "${name} must be a regular non-symlink file" >&2
    exit 2
  }
  cp "${src}" "${stage}/payload/${name}"
  chmod 0644 "${stage}/payload/${name}"
}

files=()
case "${mode}" in
  release)
    for name in go-tags go-modules.bundle; do
      [ -e "${artifacts}/${name}" ] || [ -L "${artifacts}/${name}" ] || {
        echo "missing required release artifact: ${name}" >&2
        exit 2
      }
      copy_regular "${artifacts}/${name}" "${name}"
      files+=("${name}")
    done
    shopt -s nullglob
    tarballs=("${artifacts}"/*.tgz)
    shopt -u nullglob
    if [ "${#tarballs[@]}" -ne 1 ]; then
      echo "expected exactly one npm tarball in ${artifacts}, found ${#tarballs[@]}" >&2
      exit 2
    fi
    tgz_name=$(basename "${tarballs[0]}")
    [[ "${tgz_name}" =~ ^applyinnovations-ohip-sdk-[0-9]+\.[0-9]+\.[0-9]+\.tgz$ ]] || {
      echo "unexpected npm tarball name: ${tgz_name}" >&2
      exit 2
    }
    copy_regular "${tarballs[0]}" "${tgz_name}"
    files+=("${tgz_name}")
    ;;
  upstream-watch)
    for name in status release ref; do
      [ -e "${artifacts}/${name}" ] || [ -L "${artifacts}/${name}" ] || {
        echo "missing required upstream-watch artifact: ${name}" >&2
        exit 2
      }
      copy_regular "${artifacts}/${name}" "${name}"
      files+=("${name}")
    done
    for name in commit update.bundle; do
      if [ -e "${artifacts}/${name}" ] || [ -L "${artifacts}/${name}" ]; then
        copy_regular "${artifacts}/${name}" "${name}"
        files+=("${name}")
      fi
    done
    ;;
  *)
    echo "unsupported mode: ${mode} (expected release or upstream-watch)" >&2
    exit 2
    ;;
esac

tar -C "${stage}/payload" -cf "${stage}/layer.tar" "${files[@]}"
layer_sha=$(sha256sum "${stage}/layer.tar" | cut -d' ' -f1)

cat > "${stage}/config.json" <<EOF
{"architecture":"amd64","os":"linux","rootfs":{"type":"layers","diff_ids":["sha256:${layer_sha}"]}}
EOF
config_sha=$(sha256sum "${stage}/config.json" | cut -d' ' -f1)

mv "${stage}/config.json" "${stage}/docker/${config_sha}.json"
mv "${stage}/layer.tar" "${stage}/docker/${layer_sha}.tar"
cat > "${stage}/docker/manifest.json" <<EOF
[{"Config":"${config_sha}.json","RepoTags":["${mode}-artifacts:latest"],"Layers":["${layer_sha}.tar"]}]
EOF

tar -C "${stage}/docker" -cf "${stage}/${mode}.tar" manifest.json "${config_sha}.json" "${layer_sha}.tar"
archive_sha=$(sha256sum "${stage}/${mode}.tar" | cut -d' ' -f1)
hash32=${archive_sha:0:32}
target="${hash32}-${mode}.tar"

chmod 0644 "${stage}/${mode}.tar"
mv "${stage}/${mode}.tar" "${artifacts}/${target}"
ln -sfn "${target}" "${artifacts}/.nix-result"
