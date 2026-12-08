#!/bin/sh
# Render squid.conf for SGENT_EGRESS_MODE (filtered | strict | open) and run
# Squid. `entrypoint.sh render` prints the config instead (used by tests).
set -eu
mode="${SGENT_EGRESS_MODE:-filtered}"
dir="${SGENT_EGRESS_DIR:-/etc/squid/sgent}"
out="${SGENT_EGRESS_OUT:-/tmp}"
case "$mode" in
  # open: sandboxes also get a direct route; whatever uses the proxy stays filtered.
  filtered|open) strict='' ;;
  strict)
    grep -v '^[[:space:]]*\(#\|$\)' "$dir/allowlist.txt" > "$out/allowlist.txt"
    # awk -v expands \n (a literal newline breaks BSD awk).
    strict="acl allowed dstdomain \"$out/allowlist.txt\"\\nhttp_access deny !allowed" ;;
  *) echo "SGENT_EGRESS_MODE must be filtered, strict or open (got: $mode)" >&2; exit 1 ;;
esac
awk -v mode="$mode" -v strict="$strict" '{ gsub(/@MODE@/, mode); if ($0 == "@STRICT@") print strict; else print }' \
  "$dir/squid.conf.tmpl" > "$out/squid.conf"
if [ "${1:-}" = render ]; then cat "$out/squid.conf"; exit 0; fi
echo "[egress] mode=$mode"
exec squid -N -f "$out/squid.conf"
