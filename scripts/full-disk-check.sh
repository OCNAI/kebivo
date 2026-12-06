#!/usr/bin/env bash
# What a full /data does to report intake: a clear error, earlier reports intact,
# and a working report and backup once space is freed.
set -euo pipefail

image="${1:?usage: full-disk-check.sh IMAGE}"
name="full-disk-check-$$"
origin="http://127.0.0.1:8000"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
fail() {
  echo "full-disk check: $*" >&2
  docker logs "$name" 2>&1 | tail -20 >&2
  exit 1
}

docker run -d --name "$name" -p 127.0.0.1:0:8000 \
  --tmpfs /data:rw,size=16m,uid=10001,mode=0700 \
  -e SECRET_KEY="$(openssl rand -hex 32)" -e ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  -e ALLOWED_ORIGINS="$origin" "$image" >/dev/null
port="$(docker port "$name" 8000/tcp | head -n 1 | sed 's/.*://')"
api="http://127.0.0.1:${port}/api/v1"
for _ in $(seq 60); do
  curl --fail --silent "http://127.0.0.1:${port}/health/ready" >/dev/null && break
  sleep 1
done
curl --fail --silent "http://127.0.0.1:${port}/health/ready" >/dev/null || fail "app did not become ready"

printf 'full-disk-password-123\nfull-disk-password-123\n' |
  docker exec -i "$name" python -m kebivo.cli bootstrap --email full-disk@example.invalid --password-stdin >/dev/null
jar="$(mktemp)"
trap 'rm -f "$jar"; cleanup' EXIT
json() { python3 -c "import json,sys; print(json.load(sys.stdin)$1)"; }
csrf="$(curl --fail --silent --show-error -c "$jar" -H "Origin: $origin" -H 'Content-Type: application/json' \
  --data '{"email":"full-disk@example.invalid","password":"full-disk-password-123"}' "$api/auth/login" | json '["csrf_token"]')"
admin=(-b "$jar" -H "Origin: $origin" -H "X-CSRF-Token: $csrf" -H 'Content-Type: application/json')
project_id="$(curl --fail --silent --show-error "${admin[@]}" \
  --data '{"name":"Full disk","slug":"full-disk"}' "$api/projects" | json '["id"]')"
token="$(curl --fail --silent --show-error "${admin[@]}" \
  --data '{"name":"full disk"}' "$api/projects/$project_id/tokens" | json '["token"]')"

# Each call prints "<status> <body>"; --max-time turns a hang into a failure.
report() {
  local out
  out="$(curl --silent --show-error --max-time 15 -w '\n%{http_code}' \
    -H "Authorization: Bearer $token" -H 'Content-Type: application/json' -H "Idempotency-Key: $1" \
    --data "{\"event_type\":\"knowledge_gap\",\"question\":\"Full disk check $1 $(head -c 3000 /dev/zero | tr '\0' x)\"}" \
    "$api/feedback")" || return 1
  printf '%s %s\n' "${out##*$'\n'}" "${out%$'\n'*}"
}
events() {
  docker exec "$name" python -c "import sqlite3; c=sqlite3.connect('/data/app.sqlite3'); \
assert c.execute('PRAGMA quick_check').fetchone()[0] == 'ok'; \
print(c.execute('SELECT count(*) FROM feedback_events').fetchone()[0])"
}

for key in before-1 before-2 before-3; do
  [[ "$(report "$key")" == 202* ]] || fail "report $key was not accepted before the disk filled"
done
before="$(events)"

# Move committed pages out of the WAL so the next report has to grow a file, then fill /data.
docker exec "$name" python -c "import sqlite3; sqlite3.connect('/data/app.sqlite3').execute('PRAGMA wal_checkpoint(TRUNCATE)')"
docker exec "$name" sh -c 'cat /dev/zero > /data/filler 2>/dev/null; true'
full=""
for attempt in $(seq 20); do
  response="$(report "full-$attempt")" || fail "report full-$attempt did not complete: $response"
  [[ "$response" == 202* ]] && continue
  full="$attempt"
  break
done
[[ -n "$full" ]] || fail "20 reports were accepted on a full /data"
status="${response%% *}"
body="${response#* }"
code="$(json '["error"]["code"]' <<<"$body")" || fail "error response was not JSON: $body"
if [[ "$status" != 507 || "$code" != storage_full || "$body" == *Traceback* ]]; then
  fail "a full /data should return 507 storage_full; got $response"
fi
after_full="$(events)"
(( after_full == before + full - 1 )) || fail "feedback rows changed unexpectedly: $before before, $after_full after"
docker exec "$name" python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health/live', timeout=3)" ||
  fail "app stopped answering on a full /data"

docker exec "$name" rm /data/filler
response="$(report "full-$full")"
[[ "$response" == 202* ]] || fail "retrying full-$full after freeing space should be accepted; got $response"
backup="$(mktemp)"
trap 'rm -f "$jar" "$backup"; cleanup' EXIT
docker exec "$name" python -m scripts.sqlite_maintenance backup >"$backup" || fail "backup failed after freeing space"
[[ "$(head -c 15 "$backup")" == "SQLite format 3" ]] || fail "backup output is not a SQLite database"
echo "Full-disk check passed for $image: report $full got $status $code, $after_full rows intact, retry and backup succeeded after freeing space"
