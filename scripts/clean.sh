#!/usr/bin/env bash
# Removes build artifacts to reclaim disk space (useful on machines with small SSDs):
#   scripts/clean.sh            # full cleanup: target/, dist/, node_modules/, iOS Externals, packaging caches
#   scripts/clean.sh --release  # release/packaging only (keeps target/debug and node_modules)
set -euo pipefail
cd "$(dirname "$0")/.."

mode="${1:-full}"
case "$mode" in
  full|--all) mode="full" ;;
  --release) mode="release" ;;
  -h|--help)
    echo "usage: $0 [--release]" >&2
    exit 0
    ;;
  *)
    echo "usage: $0 [--release]" >&2
    exit 2
    ;;
esac

dir_kb() {
  local total=0 p kb
  for p in "$@"; do
    [ -e "$p" ] || continue
    kb=$(du -sk "$p" 2>/dev/null | awk '{print $1}')
    total=$((total + ${kb:-0}))
  done
  echo "$total"
}

targets=(
  target/release
  target/makepkg
  target/brew
  apps/app/dist
  packaging/arch/pkg
  packaging/arch/src
)

if [ "$mode" = "full" ]; then
  targets=(
    target
    apps/app/dist
    apps/app/node_modules
    apps/app/src-tauri/gen/apple/Externals
    packaging/arch/pkg
    packaging/arch/src
  )
fi

before_kb=$(dir_kb "${targets[@]}")

for p in "${targets[@]}"; do
  [ -e "$p" ] || continue
  echo "removing $p"
  rm -rf "$p"
done

if [ "$mode" = "full" ]; then
  shopt -s nullglob
  pkgs=(packaging/arch/*.pkg.tar.zst)
  if [ "${#pkgs[@]}" -gt 0 ]; then
    pkg_kb=$(dir_kb "${pkgs[@]}")
    before_kb=$((before_kb + pkg_kb))
    echo "removing ${#pkgs[@]} Arch package archive(s) in packaging/arch/"
    rm -f "${pkgs[@]}"
  fi
  shopt -u nullglob
fi

if command -v brew >/dev/null 2>&1; then
  cache=$(brew --cache)
  shopt -s nullglob
  brew_files=("$cache"/Cask/ntpd--*.tar.gz "$cache"/downloads/*--ntpd-*.tar.gz)
  if [ "${#brew_files[@]}" -gt 0 ]; then
    brew_kb=$(dir_kb "${brew_files[@]}")
    before_kb=$((before_kb + brew_kb))
    echo "removing ${#brew_files[@]} cached Homebrew archive(s)"
    rm -f "${brew_files[@]}"
  fi
  shopt -u nullglob
fi

freed_mb=$((before_kb / 1024))
if [ "$freed_mb" -ge 1024 ]; then
  printf 'freed ~%.1f GB\n' "$(awk "BEGIN {print $freed_mb / 1024}")"
else
  printf 'freed ~%d MB\n' "$freed_mb"
fi
