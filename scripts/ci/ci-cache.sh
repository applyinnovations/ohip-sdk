#!/usr/bin/env bash
# Shared Garage ci-cache environment, staleness pruning, cleanup, and size-cap
# helpers used by scripts/ci/validate.sh and scripts/ci/warm-ci-cache.sh.
# Intended to be sourced from repo-root scripts.

ci_cache_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | cut -d' ' -f1
  else
    shasum -a 256 "$file" | cut -d' ' -f1
  fi
}

ci_cache_size_kb() {
  local dir="$1"
  if [ ! -d "$dir" ]; then
    echo 0
    return 0
  fi
  du -sk "$dir" | cut -f1
}

ci_cache_init() {
  local raw_dir="${1-${CI_CACHE_DIR:-}}"
  if [ -z "$raw_dir" ]; then
    return 0
  fi

  local cache_root
  case "$raw_dir" in
    /*) cache_root="$raw_dir" ;;
    *) cache_root="$PWD/${raw_dir#./}" ;;
  esac
  cache_root="${cache_root%/}"

  mkdir -p "$cache_root/npm" "$cache_root/go-mod" "$cache_root/go-build"
  export CI_CACHE_ROOT="$cache_root"
  export npm_config_cache="$cache_root/npm"
  export GOMODCACHE="$cache_root/go-mod"
  export GOCACHE="$cache_root/go-build"
  # Omit DWARF debug info in cached Go .a archives (~240 MiB smaller across 44
  # generated modules, keeping total ci-cache ~1.3 GiB vs the 2 GiB cap).
  case " ${GOFLAGS:-} " in
    *" -gcflags"*) ;;
    *) export GOFLAGS="${GOFLAGS:+$GOFLAGS }-gcflags=all=-dwarf=false" ;;
  esac
}

ci_cache_go_build_stamp() {
  local stamp
  stamp="$(go version)|${GOFLAGS:-}"
  if [ -f upstream.json ]; then
    stamp="${stamp}|$(ci_cache_sha256 upstream.json)"
  fi
  printf '%s\n' "$stamp"
}

ci_cache_prune_stale() {
  local cache_root="${CI_CACHE_ROOT:-}"
  if [ -z "$cache_root" ]; then
    return 0
  fi

  # Single full 44-module Go build is ~1.30 GiB without DWARF; reset above
  # 1.70 GiB (1782579 KiB) so incremental edits never trip the 2 GiB cap.
  local max_go_build_kb="${CI_CACHE_GO_BUILD_PRUNE_KB:-1782579}"

  if [ -f package-lock.json ]; then
    local lock_hash prev_lock_hash=""
    lock_hash="$(ci_cache_sha256 package-lock.json)"
    if [ -f "$cache_root/.npm-lock.sha256" ]; then
      prev_lock_hash="$(cat "$cache_root/.npm-lock.sha256")"
    fi
    if [ -n "$prev_lock_hash" ] && [ "$prev_lock_hash" != "$lock_hash" ]; then
      echo "ci-cache: package-lock.json changed; resetting npm cache"
      rm -rf "$cache_root/npm"
      mkdir -p "$cache_root/npm"
    fi
  fi

  local go_stamp prev_go_stamp=""
  go_stamp="$(ci_cache_go_build_stamp)"
  if [ -f "$cache_root/.go-build.stamp" ]; then
    prev_go_stamp="$(cat "$cache_root/.go-build.stamp")"
  fi
  if [ -n "$prev_go_stamp" ] && [ "$prev_go_stamp" != "$go_stamp" ]; then
    echo "ci-cache: Go toolchain, GOFLAGS, or upstream.json changed; resetting go-build cache"
    rm -rf "$cache_root/go-build"
    mkdir -p "$cache_root/go-build"
  fi

  local go_build_kb
  go_build_kb="$(ci_cache_size_kb "$cache_root/go-build")"
  if [ "$go_build_kb" -gt "$max_go_build_kb" ]; then
    echo "ci-cache: go-build cache (${go_build_kb} KiB) exceeds prune threshold (${max_go_build_kb} KiB); resetting"
    rm -rf "$cache_root/go-build"
    mkdir -p "$cache_root/go-build"
  fi
}

ci_cache_write_stamps() {
  local cache_root="${CI_CACHE_ROOT:-}"
  if [ -z "$cache_root" ]; then
    return 0
  fi

  if [ -f package-lock.json ]; then
    ci_cache_sha256 package-lock.json > "$cache_root/.npm-lock.sha256"
  fi

  ci_cache_go_build_stamp > "$cache_root/.go-build.stamp"
}

ci_cache_clean() {
  local cache_root="${CI_CACHE_ROOT:-}"
  if [ -z "$cache_root" ] || [ ! -d "$cache_root" ]; then
    return 0
  fi

  # Remove ephemeral npm logs/temp files while retaining _cacache content/index.
  if [ -d "$cache_root/npm" ]; then
    rm -rf \
      "$cache_root/npm/_logs" \
      "$cache_root/npm/_npx" \
      "$cache_root/npm/_cacache/tmp" \
      "$cache_root/npm/_update-notifier-last-checked" \
      "$cache_root/npm/anonymous-cli-metrics.json"
  fi

  # Go marks extracted module directories read-only (0444/0555); restore user
  # write bits so cleanup and local removal never fail with EACCES, and remove
  # any stray temporary download files.
  if [ -d "$cache_root/go-mod" ]; then
    chmod -R u+w "$cache_root/go-mod" 2>/dev/null || true
    find "$cache_root/go-mod" -type f -name '*.tmp' -delete 2>/dev/null || true
  fi

  if [ -d "$cache_root/go-build" ]; then
    find "$cache_root/go-build" -type f -name '*.tmp' -delete 2>/dev/null || true
  fi
}

ci_cache_check_size() {
  local cache_root="${CI_CACHE_ROOT:-}"
  local max_kb="${CI_CACHE_MAX_KB:-2097152}"
  if [ -z "$cache_root" ] || [ ! -d "$cache_root" ]; then
    return 0
  fi

  local total_kb npm_kb gomod_kb gobuild_kb
  total_kb="$(ci_cache_size_kb "$cache_root")"
  npm_kb="$(ci_cache_size_kb "$cache_root/npm")"
  gomod_kb="$(ci_cache_size_kb "$cache_root/go-mod")"
  gobuild_kb="$(ci_cache_size_kb "$cache_root/go-build")"
  echo "ci-cache size: total=${total_kb} KiB (npm=${npm_kb} KiB, go-mod=${gomod_kb} KiB, go-build=${gobuild_kb} KiB; cap=${max_kb} KiB)"

  if [ "$total_kb" -gt "$max_kb" ]; then
    echo "error: ci-cache size ${total_kb} KiB exceeds cap ${max_kb} KiB" >&2
    return 1
  fi
}
