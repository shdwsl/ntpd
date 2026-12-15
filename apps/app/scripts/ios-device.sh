#!/bin/sh
# Builds the app and installs it on a connected iPad/iPhone without `tauri ios build`, which
# insists on the iOS Simulator runtime (~8 GB) even for a device.
# Usage: scripts/ios-device.sh <device id from `scripts/ios-devices.sh`> <team id>
# (team id: `scripts/apple-team-id.sh` — the OU of your "Apple Development" certificate).
set -eu
DEVICE=$1
TEAM=$2
cd "$(dirname "$0")/.."
ROOT=$(cd ../.. && pwd)
DD=${DERIVED_DATA:-$ROOT/target/ios-xcode}

npm run build
# Without it clang targets the SDK's iOS and may emit instructions older iPads lack (A10: no LSE
# atomics — vendored OpenSSL crashed with SIGILL). Same as the project's deployment target.
IPHONEOS_DEPLOYMENT_TARGET=15.0 cargo build --target aarch64-apple-ios -p ntpd-app --lib --features tauri/custom-protocol
mkdir -p src-tauri/gen/apple/Externals/arm64/debug src-tauri/gen/apple/assets
cp "$ROOT/target/aarch64-apple-ios/debug/libntpd_app_lib.a" src-tauri/gen/apple/Externals/arm64/debug/libapp.a

# The project's "Build Rust Code" phase calls `npm run -- tauri ios xcode-script`, which needs a
# running `tauri ios build`; the library is already in place, so that call is skipped.
BIN=$(mktemp -d)
NPM=$(command -v npm)
printf '#!/bin/sh\ncase "$*" in *xcode-script*) exit 0;; esac\nexec "%s" "$@"\n' "$NPM" > "$BIN/npm"
chmod +x "$BIN/npm"
PATH="$BIN:$PATH" xcodebuild -project src-tauri/gen/apple/ntpd-app.xcodeproj -scheme ntpd-app_iOS \
  -configuration debug -destination "id=$DEVICE" -derivedDataPath "$DD" -allowProvisioningUpdates \
  DEVELOPMENT_TEAM="$TEAM" CODE_SIGN_STYLE=Automatic build
xcrun devicectl device install app --device "$DEVICE" "$DD/Build/Products/debug-iphoneos/ntpd.app"
xcrun devicectl device process launch --terminate-existing --device "$DEVICE" dev.ntpd.app
