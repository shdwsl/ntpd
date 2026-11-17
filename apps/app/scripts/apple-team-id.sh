#!/bin/sh
# Prints the Team ID for signing on a device with scripts/ios-device.sh: the OU of the
# newest Apple Development certificate (expired ones are skipped). With --all prints every
# distinct Team ID, newest first.
# Usage: scripts/apple-team-id.sh [--all]
set -eu

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

security find-certificate -a -c "Apple Development" -p > "$TMP/all.pem"
awk -v d="$TMP" '/BEGIN CERTIFICATE/ {n++; file=sprintf("%s/cert.%03d.pem", d, n)} /BEGIN CERTIFICATE/,/END CERTIFICATE/ {print > file}' "$TMP/all.pem"

now=$(date +%s)
for cert in "$TMP"/cert.*.pem; do
  [ -e "$cert" ] || continue
  end=$(openssl x509 -in "$cert" -noout -enddate | sed 's/^notAfter=//')
  end_s=$(date -j -u -f "%b %e %T %Y %Z" "$end" +%s)
  [ "$end_s" -lt "$now" ] && continue
  start=$(openssl x509 -in "$cert" -noout -startdate | sed 's/^notBefore=//')
  start_s=$(date -j -u -f "%b %e %T %Y %Z" "$start" +%s)
  # The Team ID is the certificate's OU: 10 uppercase alphanumerics.
  id=$(openssl x509 -in "$cert" -noout -subject | sed -n 's/.*OU=\([A-Z0-9]\{10\}\).*/\1/p')
  [ -n "$id" ] || continue
  printf '%s %s\n' "$start_s" "$id"
done | sort -rn | awk '!seen[$2]++ {print $2}' > "$TMP/ids"

count=$(wc -l < "$TMP/ids" | tr -d ' ')
if [ "$count" -eq 0 ]; then
  echo "no Apple Development certificate found; create one in Xcode (Settings -> Accounts -> Manage Certificates)" >&2
  exit 1
fi
if [ "${1:-}" = "--all" ] || [ "$count" -eq 1 ]; then
  cat "$TMP/ids"
else
  head -n 1 "$TMP/ids"
  echo "note: $count team ids found (newest shown); pass --all to list them" >&2
fi
