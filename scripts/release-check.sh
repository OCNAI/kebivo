#!/usr/bin/env bash
set -euo pipefail

version="${1:-}"
previous_ref="${2:-}"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo 'Set VERSION to the pyproject.toml release version (x.y.z).' >&2
  exit 2
fi
actual="$(python3 -c 'import tomllib; print(tomllib.load(open("pyproject.toml", "rb"))["project"]["version"])')"
if [[ "$version" != "$actual" ]]; then
  echo "VERSION $version differs from pyproject.toml $actual" >&2
  exit 2
fi
if [[ -n "$(git status --porcelain)" ]]; then
  echo 'Release check requires a clean working tree.' >&2
  exit 2
fi
if [[ -z "$previous_ref" ]]; then
  echo 'Set PREVIOUS_REF to the last release tag or the Phase 6 gate commit.' >&2
  exit 2
fi
git rev-parse --verify "${previous_ref}^{commit}" >/dev/null
for doc in README.md docs/quickstart.md docs/self-hosting.md; do
  tags="$(grep -oE "ghcr\.io/ocnai/kebivo:[0-9]+\.[0-9]+\.[0-9]+" "$doc" | sort -u || true)"
  if [[ "$tags" != "ghcr.io/ocnai/kebivo:$version" ]]; then
    echo "$doc must name only ghcr.io/ocnai/kebivo:$version; found: ${tags:-none}" >&2
    exit 2
  fi
  pins="$(grep -oE "raw\.githubusercontent\.com/OCNAI/kebivo/[^/[:space:]]+" "$doc" | sort -u || true)"
  if [[ -n "$pins" && "$pins" != "raw.githubusercontent.com/OCNAI/kebivo/v$version" ]]; then
    echo "$doc must download files only from raw.githubusercontent.com/OCNAI/kebivo/v$version; found: $pins" >&2
    exit 2
  fi
done

bash scripts/changelog-gaps.sh "$previous_ref"
if grep -qx '## Unreleased' CHANGELOG.md; then
  echo "CHANGELOG.md still has ## Unreleased; rename it to ## $version — YYYY-MM-DD." >&2
  exit 2
fi
top_heading="$(grep -m1 '^## ' CHANGELOG.md || true)"
if [[ ! "$top_heading" =~ ^'## '"$version"' — '[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] ||
   ! python3 -c 'from datetime import date; import sys; date.fromisoformat(sys.argv[1])' "${top_heading##* — }" >/dev/null 2>&1; then
  echo "CHANGELOG.md must start with ## $version — a valid YYYY-MM-DD date; found: ${top_heading:-none}" >&2
  exit 2
fi
# The GitHub Release title comes from the summary line, and every release needs an upgrade note.
missing="$(awk '
  /^## / { n++; next }
  n == 1 && !seen && NF { seen = 1; summary = $0 !~ /^([-*] |#)/ }
  n == 1 && /^### Upgrade$/ { upgrade = 1 }
  END {
    if (!summary) m = "a summary line before the bullets"
    if (!upgrade) m = (m ? m " and " : "") "a ### Upgrade section"
    print m
  }' CHANGELOG.md)"
if [[ -n "$missing" ]]; then
  echo "CHANGELOG.md ## $version needs $missing." >&2
  exit 2
fi

# Version strings first: a missed one fails in seconds, not after make check.
uv run pytest -q kebivo/tests/test_mcp_registry_metadata.py
make check
make audit
revision="$(git rev-parse HEAD)"
created="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
docker build --pull --build-arg "KEBIVO_VERSION=$version" \
  --build-arg "KEBIVO_REVISION=$revision" \
  --build-arg "KEBIVO_CREATED=$created" \
  -t "kebivo:$version" -t kebivo:local .
label_version="$(docker image inspect "kebivo:$version" --format '{{index .Config.Labels "org.opencontainers.image.version"}}')"
label_revision="$(docker image inspect "kebivo:$version" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')"
if [[ "$label_version" != "$version" || "$label_revision" != "$revision" ]]; then
  echo 'Built image labels do not match the release version and commit.' >&2
  exit 1
fi
label_mcp_name="$(docker image inspect "kebivo:$version" --format '{{index .Config.Labels "io.modelcontextprotocol.server.name"}}')"
server_json="$(python3 -c 'import json; d = json.load(open("server.json")); print(d["name"], d["version"])')"
if [[ "$server_json" != "$label_mcp_name $version" ]]; then
  echo "server.json ($server_json) does not match the image MCP label and release version." >&2
  exit 1
fi
# Same pinned trivy as the weekly vulnerability watch (one pin, kept in that workflow).
trivy="$(sed -n 's/^  TRIVY: *//p' .github/workflows/vulnerability-watch.yml)"
if [[ -z "$trivy" ]]; then
  echo 'No TRIVY image pin in .github/workflows/vulnerability-watch.yml.' >&2
  exit 1
fi
if ! docker run --rm -v /var/run/docker.sock:/var/run/docker.sock "$trivy" image --quiet \
  --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 --image-src docker \
  "kebivo:$version"; then
  echo 'Fixable HIGH or CRITICAL vulnerabilities in the image; see docs/releasing.md.' >&2
  exit 1
fi
bash scripts/first-run-check.sh "kebivo:$version"
make smoke
if make -n e2e >/dev/null 2>&1; then
  make e2e
else
  echo 'make e2e is not defined yet; the acceptance suite is still to be added.' >&2
fi
bash scripts/upgrade-check.sh "$previous_ref"
image_id="$(docker image inspect "kebivo:$version" --format '{{.Id}}')"
echo "Release checks passed for kebivo:$version"
echo "Image ID/digest: $image_id"
echo 'Local image only. No tag, registry push, or GitHub Release was created.'
