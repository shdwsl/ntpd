#!/usr/bin/env bash
# Builds the app and installs it on a connected iPhone/iPad without `tauri ios build`, which
# insists on the iOS Simulator runtime (~8 GB) even for a physical device.
#
# Usage:
#   apps/app/scripts/ios-device.sh                   # Release build; auto-selects if 1 device, prompts if 2+
#   CONFIGURATION=debug CONSOLE=1 apps/app/scripts/ios-device.sh
#   DEVICE=<udid> TEAM=<team-id> apps/app/scripts/ios-device.sh
#   apps/app/scripts/ios-device.sh <device-id> <team-id>
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: iOS builds require macOS and Xcode." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT="$(cd "$APP_DIR/../.." && pwd)"

# rustup's cargo, when the shell that runs this hasn't put it on PATH (nushell, a GUI terminal).
command -v cargo >/dev/null 2>&1 || export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"

DEVICE="${DEVICE:-${1:-}}"
TEAM="${TEAM:-${2:-}}"
CONFIGURATION="${CONFIGURATION:-release}"
CONFIGURATION="$(printf '%s' "$CONFIGURATION" | tr '[:upper:]' '[:lower:]')"
CONSOLE="${CONSOLE:-0}"
DD="${DERIVED_DATA:-$ROOT/target/ios-xcode}"
BUNDLE_ID="dev.ntpd.app"

CARGO_ARGS=(--target aarch64-apple-ios -p ntpd-app --lib --features tauri/custom-protocol)
case "$CONFIGURATION" in
  release)
    CARGO_ARGS=(--release "${CARGO_ARGS[@]}")
    CARGO_OUT_DIR="release"
    ;;
  debug)
    CARGO_OUT_DIR="debug"
    ;;
  *)
    echo "ERROR: CONFIGURATION must be 'release' or 'debug' (got '$CONFIGURATION')." >&2
    exit 1
    ;;
esac

WORK_TMP="$(mktemp -d)"
trap 'rm -rf "$WORK_TMP"' EXIT

select_device() {
  local json_file="$WORK_TMP/devices.json"
  local err_file="$WORK_TMP/devicectl.err"

  if ! xcrun devicectl list devices --json-output "$json_file" >/dev/null 2>"$err_file"; then
    echo "ERROR: Failed to list devices with xcrun devicectl." >&2
    cat "$err_file" >&2
    exit 1
  fi

  local parsed
  parsed="$(python3 - "$json_file" <<'PY'
import json, sys

with open(sys.argv[1], "r", encoding="utf-8") as f:
    data = json.load(f)

devices = data.get("result", {}).get("devices", [])
ready = []
other = []

for d in devices:
    props = d.get("properties") or {}
    hw = d.get("hardwareProperties") or props.get("hardware") or {}
    dev = d.get("deviceProperties") or props.get("device") or {}
    conn = d.get("connectionProperties") or props.get("connection") or {}

    platform = (hw.get("platform") or "").lower()
    dev_type = (hw.get("deviceType") or "").lower()
    model = hw.get("marketingName") or hw.get("productType") or hw.get("deviceType") or ""

    if "watch" in dev_type or "watch" in platform or "apple watch" in model.lower():
        continue
    if platform and platform != "ios":
        continue
    if not platform and dev_type not in ("iphone", "ipad"):
        continue

    udid = hw.get("udid") or d.get("identifier") or ""
    if not udid:
        continue

    name = (dev.get("name") or model or udid).replace("\t", " ").replace("\n", " ")
    model = model.replace("\t", " ").replace("\n", " ")
    os_ver = (dev.get("osVersionNumber") or "").replace("\t", " ").replace("\n", " ")

    tunnel = (conn.get("tunnelState") or "").lower()
    pairing = (conn.get("pairingState") or "").lower()
    transport = (conn.get("transportType") or "").lower()

    via = ""
    if transport == "wired":
        via = "USB"
    elif transport == "localnetwork":
        via = "Wi-Fi"

    if tunnel == "connected":
        prio = 0 if transport == "wired" else 1
        state = f"connected, {via}" if via else "connected"
        ready.append((prio, name.lower(), udid, name, model, os_ver, state))
    elif tunnel == "disconnected" and pairing == "paired":
        prio = 2 if transport == "wired" else 3
        state = f"paired, {via}" if via else "available (paired)"
        ready.append((prio, name.lower(), udid, name, model, os_ver, state))
    else:
        state = tunnel or pairing or "unavailable"
        other.append((name.lower(), udid, name, model, os_ver, state))

ready.sort(key=lambda x: (x[0], x[1]))
other.sort(key=lambda x: x[0])

for _, _, udid, name, model, os_ver, state in ready:
    print(f"READY\t{udid}\t{name}\t{model}\t{os_ver}\t{state}")
for _, udid, name, model, os_ver, state in other:
    print(f"OTHER\t{udid}\t{name}\t{model}\t{os_ver}\t{state}")
PY
)"

  local -a ready_ids=()
  local -a ready_labels=()
  local -a other_labels=()
  local kind udid name model os_ver state detail label

  while IFS=$'\t' read -r kind udid name model os_ver state; do
    [[ -n "$kind" ]] || continue
    detail=""
    [[ -n "$model" && "$model" != "$name" ]] && detail="$model"
    if [[ -n "$os_ver" ]]; then
      detail="${detail:+$detail, }iOS $os_ver"
    fi
    if [[ -n "$detail" ]]; then
      label="$name ($detail) [$state]"
    else
      label="$name [$state]"
    fi
    if [[ "$kind" == "READY" ]]; then
      ready_ids+=("$udid")
      ready_labels+=("$label")
    else
      other_labels+=("$label — $udid")
    fi
  done <<< "$parsed"

  local count="${#ready_ids[@]}"
  if [[ "$count" -eq 0 ]]; then
    echo "ERROR: No connected iPhone or iPad found. Connect it by USB (or wake paired Wi-Fi device) and unlock it." >&2
    if [[ "${#other_labels[@]}" -gt 0 ]]; then
      echo "" >&2
      echo "Known iOS devices (currently unavailable):" >&2
      for label in "${other_labels[@]}"; do
        echo "  - $label" >&2
      done
    fi
    exit 1
  fi

  if [[ "$count" -eq 1 ]]; then
    DEVICE="${ready_ids[0]}"
    echo "==> Device: ${ready_labels[0]} ($DEVICE)"
    return
  fi

  echo "Connected iOS devices:" >&2
  local i
  for ((i = 0; i < count; i++)); do
    printf '  %d) %s\n' "$((i + 1))" "${ready_labels[$i]}" >&2
  done

  local choice
  while true; do
    printf 'Select device [1-%d] (default 1): ' "$count" >&2
    if ! IFS= read -r choice; then
      echo "" >&2
      echo "ERROR: Non-interactive input; pass DEVICE=<UDID> to choose a device." >&2
      exit 1
    fi
    choice="${choice//[[:space:]]/}"
    if [[ -z "$choice" ]]; then
      choice=1
    fi
    if [[ "$choice" =~ ^[0-9]+$ ]] && (( choice >= 1 && choice <= count )); then
      DEVICE="${ready_ids[$((choice - 1))]}"
      echo "==> Device: ${ready_labels[$((choice - 1))]} ($DEVICE)"
      return
    fi
    echo "Invalid selection '$choice'. Enter a number from 1 to $count." >&2
  done
}

if [[ -z "$DEVICE" ]]; then
  select_device
else
  echo "==> Device: $DEVICE"
fi

if [[ -z "$TEAM" ]]; then
  TEAM="$("$SCRIPT_DIR/apple-team-id.sh")"
fi
echo "==> Signing team: $TEAM"

cd "$APP_DIR"

if [[ ! -d node_modules || package-lock.json -nt node_modules/.package-lock.json ]]; then
  echo "==> Installing frontend dependencies"
  npm ci --no-audit --no-fund
fi

echo "==> Building frontend"
npm run build

echo "==> Building Rust core for iOS ($CONFIGURATION)"
# Without it clang targets the SDK's iOS and may emit instructions older iPads lack (A10: no LSE
# atomics — vendored OpenSSL crashed with SIGILL). Same as the project's deployment target.
IPHONEOS_DEPLOYMENT_TARGET=15.0 cargo build "${CARGO_ARGS[@]}"

mkdir -p "src-tauri/gen/apple/Externals/arm64/$CONFIGURATION" src-tauri/gen/apple/assets
cp "$ROOT/target/aarch64-apple-ios/$CARGO_OUT_DIR/libntpd_app_lib.a" \
  "src-tauri/gen/apple/Externals/arm64/$CONFIGURATION/libapp.a"

# The project's "Build Rust Code" phase calls `npm run -- tauri ios xcode-script`, which needs a
# running `tauri ios build`; the library is already in place, so that call is skipped.
BIN="$WORK_TMP/bin"
mkdir -p "$BIN"
NPM="$(command -v npm)"
printf '#!/bin/sh\ncase "$*" in *xcode-script*) exit 0;; esac\nexec "%s" "$@"\n' "$NPM" > "$BIN/npm"
chmod +x "$BIN/npm"

echo "==> Building Xcode project ($CONFIGURATION)"
PATH="$BIN:$PATH" xcodebuild \
  -project src-tauri/gen/apple/ntpd-app.xcodeproj \
  -scheme ntpd-app_iOS \
  -configuration "$CONFIGURATION" \
  -destination "id=$DEVICE" \
  -derivedDataPath "$DD" \
  -allowProvisioningUpdates \
  DEVELOPMENT_TEAM="$TEAM" \
  CODE_SIGN_STYLE=Automatic \
  build

APP_PATH="$DD/Build/Products/${CONFIGURATION}-iphoneos/ntpd.app"
if [[ ! -d "$APP_PATH" ]]; then
  echo "ERROR: App bundle not found at $APP_PATH" >&2
  exit 1
fi

echo "==> Installing on device"
xcrun devicectl device install app --device "$DEVICE" "$APP_PATH"

echo "==> Launching on device"
if [[ "$CONSOLE" == "1" ]]; then
  xcrun devicectl device process launch --terminate-existing --console --device "$DEVICE" "$BUNDLE_ID"
else
  xcrun devicectl device process launch --terminate-existing --device "$DEVICE" "$BUNDLE_ID"
fi
