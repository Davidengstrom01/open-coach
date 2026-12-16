#!/usr/bin/env bash
# End-to-end test of scripts/install.sh on this Linux machine.
# Copies the current working tree to a temp folder, installs it as a separate Docker
# project on free ports (no Tailscale, no questions), pairs a fake phone, re-runs the
# installer to check it is safe to repeat, then removes everything it created.
#
#   ./scripts/test-install.sh          # exit code 0 = pass
#   KEEP=1 ./scripts/test-install.sh   # leave the test install running for a look
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
APP="$WORK/open-coach"
export COMPOSE_PROJECT_NAME="oc-install-test-$$"
pass=0 fail=0

ok() { printf '  \033[32mPASS\033[0m %s\n' "$*"; pass=$((pass + 1)); }
bad() { printf '  \033[31mFAIL\033[0m %s\n' "$*"; fail=$((fail + 1)); }
check() { local name=$1; shift; if "$@"; then ok "$name"; else bad "$name"; fi; }

cleanup() {
  if [ "${KEEP:-0}" = 1 ]; then
    echo "KEEP=1: test install left in $APP (project $COMPOSE_PROJECT_NAME)"
    return
  fi
  (cd "$APP" 2>/dev/null && docker compose down -v --rmi local >/dev/null 2>&1) || true
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "Copying working tree to $APP"
mkdir -p "$APP"
(cd "$ROOT" && git ls-files -co --exclude-standard -z | tar --null -T - -cf -) | (cd "$APP" && tar -xf -)
[ ! -e "$APP/.env" ] || { echo "a .env was copied; refusing (secrets)"; exit 1; }

port=8190
while ss -ltn | awk '{print $4}' | grep -Eq "[:.]$port\$"; do port=$((port + 1)); done

echo "Run 1: fresh install on port $port"
out1=$("$APP/scripts/install.sh" --yes --no-tailscale --http-port "$port" 2>&1) || { echo "$out1"; bad "installer finished"; exit 1; }
ok "installer finished"
URL="http://127.0.0.1:$port"

check "health endpoint answers" curl -fsS "$URL/api/health" -o /dev/null
check ".env is private (mode 600)" test "$(stat -c %a "$APP/.env")" = 600
check ".env has an encryption key" grep -Eq '^APP_ENCRYPTION_KEY=.{40,}' "$APP/.env"
check "database is not on the default password" bash -c "! grep -q '^POSTGRES_PASSWORD=change-me' '$APP/.env'"
check "app only listens on loopback" bash -c "ss -ltn | awk '{print \$4}' | grep -q '^127.0.0.1:$port\$'"
check "needs setup before pairing" bash -c "curl -fsS '$URL/api/setup/status' | grep -q '\"needsSetup\":true'"

token=$(printf '%s' "$out1" | grep -o 'pair#[A-Za-z0-9_-]*' | tail -1 | cut -d'#' -f2)
check "installer printed a pairing code" test -n "$token"

jar="$WORK/cookies"
code=$(curl -s -o /dev/null -w '%{http_code}' -c "$jar" -H 'content-type: application/json' \
  -d "{\"token\":\"$token\",\"displayName\":\"Test\"}" "$URL/api/pair/claim")
check "phone pairs with that code" test "$code" = 200
check "paired phone is signed in" curl -fsS -b "$jar" "$URL/api/auth/me" -o /dev/null
check "phone app is served" bash -c "curl -fsS '$URL/' | grep -q '<div id=\"root\">'"

key1=$(grep '^APP_ENCRYPTION_KEY=' "$APP/.env"); pw1=$(grep '^POSTGRES_PASSWORD=' "$APP/.env")

echo "Run 2: install again (should be safe to repeat)"
out2=$("$APP/scripts/install.sh" --yes --no-tailscale 2>&1) || { echo "$out2"; bad "second run finished"; exit 1; }
ok "second run finished"
check "secrets unchanged" test "$key1" = "$(grep '^APP_ENCRYPTION_KEY=' "$APP/.env")" -a "$pw1" = "$(grep '^POSTGRES_PASSWORD=' "$APP/.env")"
check "same port kept" bash -c "grep -q '^HTTP_PORT=$port\$' '$APP/.env'"
check "data kept (phone still signed in)" curl -fsS -b "$jar" "$URL/api/auth/me" -o /dev/null
check "no new pairing code once paired" bash -c "printf '%s' \"\$0\" | grep -q 'Already paired'" "$out2"

echo
echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
