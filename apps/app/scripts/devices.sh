#!/bin/sh
# Lists iPhone/iPad devices known to devicectl with the identifier to pass to
# scripts/ios-device.sh. With --raw prints the full devicectl table.
# Usage: scripts/ios-devices.sh [--raw]
set -eu

if [ "${1:-}" = "--raw" ]; then
  exec xcrun devicectl list devices
fi

# The table can go to stderr (older devicectl), so capture both streams.
raw=$(xcrun devicectl list devices 2>&1)
header=$(printf '%s\n' "$raw" | grep -m1 'Identifier' || true)
# Device identifiers: numeric UDIDs with a dash (00008110-…, Watch 00008301-…) and plain
# 40-hex iPad UDIDs. Apple Watch can't run the app, so it's dropped; the " (UDID)" suffix
# that devicectl appends is stripped so the bare identifier can be copied.
rows=$(printf '%s\n' "$raw" \
  | grep -E '[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4,}|[0-9A-Fa-f]{40}' \
  | grep -v 'Apple Watch' \
  | sed -E 's/ \(UDID\)//g' || true)

if [ -z "$rows" ]; then
  echo "no iPhone/iPad found; connect one via cable and tap Trust, or check the full list: xcrun devicectl list devices" >&2
  if [ -n "$header" ]; then
    printf '%s\n' "$raw" >&2
  fi
  exit 1
fi

[ -n "$header" ] && echo "$header"
echo "$rows"
