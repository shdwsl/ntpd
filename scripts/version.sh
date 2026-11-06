#!/usr/bin/env bash
# Bumps the version (semver): patch for fixes, minor for features, major for breaking changes
# (formats, config, the CLI's or MCP's interface). One source: [workspace.package] in Cargo.toml,
# which every crate, the app (tauri.conf.json has none) and the CLI take; package.json and the iOS
# project follow.
#   scripts/version.sh patch|minor|major|X.Y.Z
# Then commit and tag: git commit -am "Version X.Y.Z" && git tag vX.Y.Z
set -euo pipefail
cd "$(dirname "$0")/.."

current=$(sed -n '/^\[workspace.package\]/,/^\[/s/^version *= *"\(.*\)"/\1/p' Cargo.toml)
IFS=. read -r major minor patch <<<"$current"
case "${1:-}" in
  patch) next="$major.$minor.$((patch + 1))" ;;
  minor) next="$major.$((minor + 1)).0" ;;
  major) next="$((major + 1)).0.0" ;;
  [0-9]*.[0-9]*.[0-9]*) next="$1" ;;
  *) echo "usage: $0 patch|minor|major|X.Y.Z (now $current)" >&2; exit 2 ;;
esac

# With a suffix: BSD sed (macOS) takes the next argument for one otherwise.
sed -i.bak "/^\[workspace.package\]/,/^\[/s/^version *= *\".*\"/version = \"$next\"/" Cargo.toml
rm Cargo.toml.bak
# The iOS app's version, in the plist and in what xcodegen makes it from.
apple=apps/app/src-tauri/gen/apple
sed -i.bak -E "/<key>CFBundle(ShortVersionString|Version)<\/key>/{n;s/>[^<]*</>$next</;}" "$apple/ntpd-app_iOS/Info.plist"
sed -i.bak -E "s/^( *CFBundleShortVersionString: ).*/\1$next/;s/^( *CFBundleVersion: ).*/\1\"$next\"/" "$apple/project.yml"
rm "$apple/ntpd-app_iOS/Info.plist.bak" "$apple/project.yml.bak"
(cd apps/app && npm version "$next" --no-git-tag-version --allow-same-version >/dev/null)
cargo metadata --format-version 1 >/dev/null # refreshes Cargo.lock
echo "$current -> $next"
