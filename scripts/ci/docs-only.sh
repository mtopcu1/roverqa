#!/usr/bin/env bash
# Is this pull request docs-only? The test-heavy jobs (check, gates) skip their work when it is, but still run and so
# report success: a required check skipped by a workflow-level path filter would stay pending forever.
#   bash scripts/ci/docs-only.sh            in a job: writes skip=true|false to $GITHUB_OUTPUT
#   bash scripts/ci/docs-only.sh --classify reads file names (one per line) on stdin; exit 0 = docs-only
# Docs-only means every changed file is under docs/ (pages, images, videos) or is a Markdown file, except test
# snapshots (**/__snapshots__/*.md are test data). The merge queue, and anything that is not a pull request, always
# runs everything. Needs the merge commit and its first parent (actions/checkout with fetch-depth: 2).
set -euo pipefail

is_doc() {
  case "$1" in
    */__snapshots__/*) return 1 ;;
    docs/*) return 0 ;;
    *.md) return 0 ;;
  esac
  return 1
}

classify() {
  local n=0 f
  while IFS= read -r f || [ -n "$f" ]; do
    [ -n "$f" ] || continue
    n=$((n + 1))
    if ! is_doc "$f"; then
      echo "Not docs-only: $f"
      return 1
    fi
  done
  if [ "$n" -eq 0 ]; then
    echo "No changed files found: running everything"
    return 1
  fi
  echo "Docs-only: $n changed files, all under docs/ or Markdown"
}

if [ "${1:-}" = "--classify" ]; then
  classify
  exit
fi

skip=false
if [ "${GITHUB_EVENT_NAME:-}" != "pull_request" ]; then
  echo "Event ${GITHUB_EVENT_NAME:-none}: running everything"
elif [[ "${GITHUB_HEAD_REF:-}" == mergify/merge-queue/* ]]; then
  echo "Merge queue: running everything"
elif git diff --name-only HEAD^1 HEAD | classify; then
  skip=true
  echo "::notice title=Docs-only pull request::Tests skipped; the merge queue runs them all."
fi
echo "skip=$skip" >> "${GITHUB_OUTPUT:-/dev/null}"
