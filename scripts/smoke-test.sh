#!/usr/bin/env bash
# Helper smoke tests: contract checks against 127.0.0.1:18099.
# Each case fires a real notification on this machine (titles say so).
# Exit code is non-zero if any case fails.
set -u

URL="http://127.0.0.1:18099/notify"
ORIGIN_H="Origin: https://steamloopback.host"
PASS=0
FAIL=0

check() {
    local desc="$1" expect="$2" got="$3"
    if [ "$got" = "$expect" ]; then
        echo "PASS: $desc (HTTP $got)"
        PASS=$((PASS + 1))
    else
        echo "FAIL: $desc (expected HTTP $expect, got $got)"
        FAIL=$((FAIL + 1))
    fi
}

code() {
    curl -s -o /dev/null -w "%{http_code}" "$@"
}

echo "== smoke: normal POST =="
check "normal POST" 200 "$(code -X POST -H "$ORIGIN_H" -d '{"title":"smoke test","body":"normal post"}' "$URL")"

echo "== smoke: bad origin =="
check "bad origin" 403 "$(code -X POST -H "Origin: https://evil.example" -d '{"title":"x","body":"y"}' "$URL")"

echo "== smoke: GET method =="
check "GET method" 405 "$(code "$URL")"

echo "== smoke: oversize body =="
TMP=$(mktemp)
head -c 70000 /dev/zero | tr '\0' 'a' > "$TMP"
check "oversize body" 413 "$(code -X POST -H "$ORIGIN_H" --data-binary @"$TMP" "$URL")"
rm -f "$TMP"

echo "== smoke: image content-type rejection (falls back to steam icon) =="
check "html image" 200 "$(code -X POST -H "$ORIGIN_H" -d '{"title":"smoke test","body":"html image should fall back","image":"https://example.com/"}' "$URL")"

echo "== smoke: steam:// actionUrl ignored =="
check "steam action" 200 "$(code -X POST -H "$ORIGIN_H" -d '{"title":"smoke test","body":"steam action ignored","actionUrl":"steam://open/settings"}' "$URL")"

echo "== smoke: uncached image (bounded wait) =="
check "uncached image POST" 200 "$(code -X POST -H "$ORIGIN_H" -d '{"title":"smoke test","body":"uncached image bounded wait","image":"https://cdn.cloudflare.steamstatic.com/steam/apps/440/header.jpg"}' "$URL")"
sleep 2
if journalctl --user -u steam-native-notifications-helper.service --since "-10 seconds" --no-pager 2>/dev/null | grep -q "helper POST: smoke test uncached image"; then
    echo "PASS: uncached image POST logged"
    PASS=$((PASS + 1))
else
    echo "FAIL: uncached image POST logged (no journal line)"
    FAIL=$((FAIL + 1))
fi

echo "== smoke: critical urgency + https action =="
check "critical+action" 200 "$(code -X POST -H "$ORIGIN_H" -d '{"title":"smoke test (critical)","body":"clickable","urgency":"critical","actionUrl":"https://example.com/"}' "$URL")"
echo "NOTE: click the critical notification above to verify the action opens the browser."

echo
echo "smoke: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
