#!/usr/bin/env bash
# Builds ntpd from this checkout (the working tree as it is, uncommitted changes included) and installs
# it with Homebrew, as a cask in the local tap ntpd/local:
#   packaging/macos/install.sh
# The cask gives ntpd.app in /Applications, the CLI `ntpd` in Homebrew's bin and its completions for
# bash, zsh and fish. Update — the same command; remove — brew uninstall --cask ntpd/local/ntpd.
# The version is <workspace version>.r<commits since its tag>.g<HEAD>, as in packaging/arch. It repeats
# with uncommitted changes, so the archive's name carries its checksum: a new build is a new URL, and
# brew doesn't take the old one from its download cache.
# The app is signed ad hoc and the cask lifts the quarantine brew puts on downloads: no Developer ID,
# and Gatekeeper wouldn't open it otherwise.
# Staging files (target/brew and brew's archive cache) are removed after install; target/release and
# node_modules stay for faster rebuilds. Run `scripts/clean.sh` to wipe all build artifacts.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
cd "$repo"
# rustup's cargo, when the shell that runs this hasn't put it on PATH (nushell, a GUI terminal).
command -v cargo >/dev/null || export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"

base=$(sed -n '/^\[workspace.package\]/,/^\[/s/^version *= *"\(.*\)"/\1/p' Cargo.toml)
since=HEAD
git rev-parse -q --verify "refs/tags/v$base" >/dev/null && since="v$base..HEAD"
version="$base.r$(git rev-list --count "$since").g$(git rev-parse --short HEAD)"

(
  cd apps/app
  if [ ! -d node_modules ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
    npm ci --no-audit --no-fund
  fi
  # `tauri build` (not plain cargo) so the frontend is built and embedded (custom-protocol).
  # Building both bins in one Cargo call avoids compiling shared crates twice under different
  # feature sets, and `--bin ntpd-app` skips the iOS staticlib.
  npx tauri build --bundles app -- --locked -p ntpd-app --bin ntpd-app -p ntpd-cli --bin ntpd
)

out="$repo/target/brew"
stage="$out/stage"
rm -rf "$out"
mkdir -p "$stage/completions"
cp -R target/release/bundle/macos/ntpd.app "$stage/"
codesign --force --deep --sign - "$stage/ntpd.app"
cp target/release/ntpd "$stage/"
target/release/ntpd completions bash >"$stage/completions/ntpd"
target/release/ntpd completions zsh >"$stage/completions/_ntpd"
target/release/ntpd completions fish >"$stage/completions/ntpd.fish"
tar -czf "$out/ntpd.tar.gz" -C "$stage" .
sha=$(shasum -a 256 "$out/ntpd.tar.gz" | cut -d' ' -f1)
archive="$out/ntpd-$version-${sha:0:12}.tar.gz"
mv "$out/ntpd.tar.gz" "$archive"

export HOMEBREW_NO_AUTO_UPDATE=1
tap=ntpd/local
# A tap is a folder under Taps/<user>/homebrew-<repo>; `brew tap-new` would also turn on developer mode.
casks="$(brew --repository)/Library/Taps/ntpd/homebrew-local/Casks"
mkdir -p "$casks"
cat >"$casks/ntpd.rb" <<EOF
# Written by packaging/macos/install.sh in $repo; rewritten on each run.
cask "ntpd" do
  version "$version"
  sha256 "$sha"

  url "file://$archive"
  name "ntpd"
  desc "Notes in the spirit of Logseq: outliner, typed objects, Lua queries, an ink board, Markdown + git"
  homepage "https://github.com/shdwsl/ntpd"

  app "ntpd.app"
  binary "ntpd"
  bash_completion "completions/ntpd"
  zsh_completion "completions/_ntpd"
  fish_completion "completions/ntpd.fish"

  postflight_steps do
    run "/usr/bin/xattr",
        args:           ["-dr", "com.apple.quarantine", "{{appdir}}/ntpd.app", "{{staged_path}}/ntpd"],
        writable_paths: ["{{appdir}}/ntpd.app", "{{staged_path}}/ntpd"]
  end
end
EOF

if brew list --cask "$tap/ntpd" >/dev/null 2>&1; then
  brew reinstall --cask "$tap/ntpd"
else
  brew install --cask "$tap/ntpd"
fi

# Remove only temporary staging files (brew keeps its own copy in the Caskroom).
# target/release stays for fast incremental rebuilds; run `scripts/clean.sh` to free disk space.
rm -rf "$out"
cache=$(brew --cache)
rm -f "$cache"/Cask/ntpd--*.tar.gz "$cache"/downloads/*--ntpd-*.tar.gz
