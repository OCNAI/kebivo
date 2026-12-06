#!/usr/bin/env bash
# List pull requests merged since PREVIOUS_REF that changed shipped code
# (kebivo/, frontend/src/, sdk/; tests excluded) without touching CHANGELOG.md.
# For review only: it always exits 0 once the refs resolve.
set -euo pipefail

previous_ref="${1:-}"
head_ref="${2:-HEAD}"
if [[ -z "$previous_ref" ]]; then
  echo 'Usage: scripts/changelog-gaps.sh PREVIOUS_REF [HEAD_REF]' >&2
  exit 2
fi
git rev-parse --verify --quiet "${previous_ref}^{commit}" >/dev/null || {
  echo "Unknown ref: $previous_ref" >&2
  exit 2
}
git rev-parse --verify --quiet "${head_ref}^{commit}" >/dev/null || {
  echo "Unknown ref: $head_ref" >&2
  exit 2
}

shipped='^(kebivo|frontend/src|sdk)/'
tests='(^|/)(tests?|__tests__)/|\.(test|spec)\.[cm]?[jt]sx?$|(^|/)(test_[^/]*|conftest)\.py$'
listed=0
while read -r merge subject; do
  [[ "$subject" =~ ^Merge\ pull\ request\ (#[0-9]+)\ from\ ([^[:space:]]+) ]] || continue
  pr="${BASH_REMATCH[1]}"
  branch="${BASH_REMATCH[2]}"
  files="$(git diff --name-only "${merge}^1...${merge}^2")"
  if grep -qx 'CHANGELOG.md' <<<"$files"; then
    continue
  fi
  code="$(grep -E "$shipped" <<<"$files" | grep -vE "$tests" || true)"
  [[ -z "$code" ]] && continue
  if ((listed == 0)); then
    echo "PRs since $previous_ref that changed shipped code without a CHANGELOG.md entry (review each):"
  fi
  listed=$((listed + 1))
  title="$(git log -1 --format=%b "$merge" | sed -n '/./{p;q}')"
  echo "- $pr ${title:-$branch} ($branch)"
  sed 's/^/    /' <<<"$code"
done < <(git log --merges --format='%H %s' "${previous_ref}..${head_ref}")

if ((listed == 0)); then
  echo "Every PR since $previous_ref that changed shipped code also changed CHANGELOG.md."
fi
