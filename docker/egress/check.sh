#!/bin/sh
# Sandbox isolation checks for the Compose stack. Run on the host, with the
# stack up:   sh docker/egress/check.sh [filtered|strict|open]
# (the mode the stack runs in; default: filtered). Probes run inside a
# session's sandbox container when one is running, else in a throwaway
# container on the sandbox network with the same proxy settings.
set -u
mode="${1:-filtered}"
net=sgent_sandbox
fail=0

docker network inspect "$net" >/dev/null 2>&1 || { echo "no $net network: is the Compose stack up?"; exit 2; }

box=$(docker ps --filter label=sgent.managed=true --filter network=$net --format '{{.Names}} {{.Label "sgent.role"}}' | awk '$2 != "warm" {print $1; exit}')
other=$(docker ps --filter label=sgent.managed=true --filter network=$net --format '{{.Names}}' | grep -v "^${box:-none}\$" | head -1)
probe=""
if [ -z "$box" ]; then
  img=$(docker inspect -f '{{.Config.Image}}' "$other" 2>/dev/null || echo sgent-sandbox:local)
  probe=sgent-isolation-probe
  docker rm -f "$probe" >/dev/null 2>&1
  if [ "$mode" = open ]; then
    docker create --name "$probe" --network $net --entrypoint sleep "$img" 300 >/dev/null
    docker network connect sgent_egress "$probe"
  else
    p=http://egress:3128
    docker create --name "$probe" --network $net --entrypoint sleep \
      -e HTTP_PROXY=$p -e HTTPS_PROXY=$p -e http_proxy=$p -e https_proxy=$p \
      -e NO_PROXY=localhost,127.0.0.1,::1 -e no_proxy=localhost,127.0.0.1,::1 -e NODE_USE_ENV_PROXY=1 \
      "$img" 300 >/dev/null
  fi
  docker start "$probe" >/dev/null
  box=$probe
fi
echo "mode=$mode  probing from $box"

# expect <ok|fail> <label> <command>
expect() {
  want=$1; label=$2; shift 2
  out=$(docker exec "$box" sh -c "$*" 2>&1); rc=$?
  if { [ "$want" = ok ] && [ $rc = 0 ]; } || { [ "$want" = fail ] && [ $rc != 0 ]; }; then
    printf '  pass  %-48s %s\n' "$label" "$(echo "$out" | tail -1 | cut -c1-60)"
  else
    printf '  FAIL  %-48s %s\n' "$label" "$(echo "$out" | tail -1 | cut -c1-60)"; fail=1
  fi
}
# HTTP status as the only output; curl's own failure (000) counts as not reached.
code='curl -s -m 8 -o /dev/null -w %{http_code}'
reached() { echo "c=\$($code $*); echo \$c; [ \"\$c\" != 000 ] && [ \"\$c\" != 403 ]"; }

echo "Allowed:"
expect ok   "npm view react version"            'cd /tmp && npm view react version --fetch-timeout=20000'
expect ok   "pip download requests"             'cd /tmp && pip3 download -q --no-deps -d /tmp/sgent-pip requests && echo ok'
if [ "$mode" = strict ]; then
  expect fail "https://example.com (not on the allow-list)" "$(reached https://example.com)"
else
  expect ok   "https://example.com"               "$(reached https://example.com)"
fi

echo "Refused (host and private networks):"
if [ "$mode" = open ]; then
  echo "  (open mode: direct, unfiltered access — host and private-network probes skipped)"
else
  expect fail "cloud metadata 169.254.169.254"     "$(reached http://169.254.169.254/latest/meta-data/)"
  expect fail "the host (host.docker.internal)"    "$(reached http://host.docker.internal:8788/api/health)"
  expect fail "private address 192.168.0.1"        "$(reached http://192.168.0.1/)"
  expect fail "direct connection, bypassing proxy" "curl -s -m 5 --noproxy '*' -o /dev/null https://example.com"
fi

echo "Refused (control plane):"
expect fail "Sgent API server:8787"                "curl -s -m 5 --noproxy '*' -o /dev/null http://server:8787/api/health"
expect fail "Sgent API server-control:8787"        "curl -s -m 5 --noproxy '*' -o /dev/null http://server-control:8787/api/health"
expect fail "Caddy admin caddy:2019"               "curl -s -m 5 --noproxy '*' -o /dev/null http://caddy:2019/config/"
expect fail "Caddy admin caddy-admin:2019"         "curl -s -m 5 --noproxy '*' -o /dev/null http://caddy-admin:2019/config/"
expect fail "the app via Caddy (Host: localhost)"  "c=\$(curl -s -m 5 --noproxy '*' -o /dev/null -w %{http_code} -H 'Host: localhost' http://caddy:3000/api/health); echo \$c; [ \"\$c\" = 200 ]"
if [ -n "$other" ]; then
  expect fail "another sandbox's RPC ($other)"     "c=\$(curl -s -m 5 --noproxy '*' -o /dev/null -w %{http_code} -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: c2dlbnQtY2hlY2stMDEyMw==' http://$other:7700/); echo \$c; [ \"\$c\" = 101 ]"
else
  echo "  skip  another sandbox's RPC (no other sandbox running)"
fi

[ -n "$probe" ] && docker rm -f "$probe" >/dev/null 2>&1
if [ $fail = 0 ]; then echo "All checks passed."; else echo "Some checks FAILED."; fi
exit $fail
