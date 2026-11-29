#!/usr/bin/env bash
# Frees disk on a GitHub-hosted runner for the e2e image builds, only when it is short, and in the background.
#   bash scripts/ci/free-disk.sh start   early in the job: deletes preinstalled SDKs the job never uses (in the
#                                        background, scripts/ci/bg.sh) when / has less than E2E_DISK_NEED_GB free
#   bash scripts/ci/free-disk.sh wait    right before the build: waits for that deletion, if one was started
# An uncached build of every e2e image takes about 12 GB. E2E_DISK_NEED_GB (default 30) leaves room for growth.
# GitHub-hosted only (the workflow steps check runner.environment): on a self-hosted runner these folders may belong
# to other software on the machine.
set -euo pipefail
need_gb="${E2E_DISK_NEED_GB:-30}"
marker="${RUNNER_TEMP:-/tmp}/rq-free-disk.started"
free_gb() { df -BG --output=avail / | tail -1 | tr -dc '0-9'; }

case "${1:-}" in
  start)
    df -h /
    have=$(free_gb)
    if [ "$have" -ge "$need_gb" ]; then
      echo "free-disk: ${have} GB free, ${need_gb} GB needed: nothing to delete"
      exit 0
    fi
    echo "free-disk: ${have} GB free, ${need_gb} GB needed: deleting preinstalled SDKs in the background"
    touch "$marker"
    bash "$(dirname "$0")/bg.sh" start free-disk sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /opt/hostedtoolcache/CodeQL
    ;;
  wait)
    if [ -f "$marker" ]; then bash "$(dirname "$0")/bg.sh" wait free-disk; fi
    df -h /
    have=$(free_gb)
    if [ "$have" -lt "$need_gb" ]; then echo "::warning title=Low disk::Only ${have} GB free for the e2e build (${need_gb} GB wanted)."; fi
    ;;
  *)
    echo "usage: free-disk.sh start|wait" >&2
    exit 2
    ;;
esac
