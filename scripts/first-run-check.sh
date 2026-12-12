#!/usr/bin/env bash
# Check what a newcomer sees on first run of a candidate image.
set -euo pipefail

image="${1:?usage: first-run-check.sh IMAGE [PLATFORM]}"
# An optional platform such as linux/arm64 runs that variant of a multi-platform
# image (under QEMU on other hosts). FIRST_RUN_TIMEOUT allows for emulation.
platform=()
[[ -n "${2:-}" ]] && platform=(--platform "$2")
timeout="${FIRST_RUN_TIMEOUT:-60}"
suffix="first-run-check-$$"
cleanup() {
  docker rm -f "$suffix" >/dev/null 2>&1 || true
  docker volume rm -f "$suffix" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Run the README command as written, on a fresh volume. Only the container
# name, host port, volume and image change, so it can't collide with a
# running instance.
readme_line="$(grep -m1 '^docker run ' README.md)"
read -ra args <<<"$readme_line"
command=()
for arg in "${args[@]}"; do
  case "$arg" in
    kebivo) arg="$suffix" ;;
    127.0.0.1:*:8000) arg=127.0.0.1:0:8000 ;;
    *:/data) arg="$suffix:/data" ;;
    ghcr.io/ocnai/kebivo:*) arg="$image" ;;
  esac
  command+=("$arg")
done
if [[ "${command[*]}" != "docker run --name $suffix -p 127.0.0.1:0:8000 -v $suffix:/data $image" ]]; then
  echo "README docker run line changed shape; update this check: $readme_line" >&2
  exit 1
fi
"${command[@]:0:2}" "${platform[@]}" "${command[@]:2}" >/dev/null 2>&1 &
for _ in $(seq "$timeout"); do
  if docker logs "$suffix" 2>&1 | grep '^Kebivo setup: http.*/setup#token=' >/dev/null; then
    break
  fi
  sleep 1
done
if ! docker logs "$suffix" 2>&1 | grep '^Kebivo setup: http.*/setup#token=' >/dev/null; then
  echo "README docker run did not print a Kebivo setup: URL within $timeout seconds." >&2
  docker logs "$suffix" 2>&1 | tail -20 >&2
  exit 1
fi

# Database, secrets and lock files on a fresh volume are private to the app user.
modes="$(docker exec "$suffix" sh -c 'stat -c "%a %n" /data/app.sqlite3* /data/kebivo-secrets.env /data/.kebivo.lock')"
if grep -qv '^600 ' <<<"$modes"; then
  echo "Fresh /data files should be 0600; got:" >&2
  printf '%s\n' "$modes" >&2
  exit 1
fi

# A second container on the same volume exits with one line; the first keeps serving.
status=0
output="$(docker run --rm "${platform[@]}" -v "$suffix:/data" "$image" 2>&1)" || status=$?
if [[ "$status" -eq 0 || "$output" != 'Another Kebivo is already using /data; stop it first' ]]; then
  echo "A second container on the same volume should print one lock line; got (exit $status):" >&2
  printf '%s\n' "$output" >&2
  exit 1
fi
docker exec "$suffix" python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health/ready', timeout=3)"
docker rm -f "$suffix" >/dev/null

# The same volume mounted read-only stops startup with one line, never a traceback.
status=0
output="$(docker run --rm "${platform[@]}" -v "$suffix:/data:ro" "$image" 2>&1)" || status=$?
expected='Cannot write to /data as uid 10001. Fix: sudo chown -R 10001:10001 <host directory>, drop :ro from the volume, then restart'
if [[ "$status" -eq 0 || "$output" != "$expected" ]]; then
  echo "A read-only /data should print one line; got (exit $status):" >&2
  printf '%s\n' "$output" >&2
  exit 1
fi
cleanup

# A bad setting prints one line, never a traceback.
status=0
output="$(docker run --rm "${platform[@]}" -e SECRET_KEY=bad -e ENCRYPTION_KEY=bad "$image" 2>&1)" || status=$?
if [[ "$status" -eq 0 || "$(printf '%s\n' "$output" | wc -l)" -ne 1 || "$output" != SettingsError:*SECRET_KEY* ]]; then
  echo "SECRET_KEY=bad should print one SettingsError line; got (exit $status):" >&2
  printf '%s\n' "$output" >&2
  exit 1
fi
echo "First-run checks passed for $image${2:+ ($2)}"
