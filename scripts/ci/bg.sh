#!/usr/bin/env bash
# Runs a slow CI command in the background in one step and waits for it in a later step, so the job keeps working
# meanwhile. The command's output is printed when it is waited for; its exit code becomes the wait's exit code.
#   bash scripts/ci/bg.sh start <NAME> <COMMAND> [ARGS...]
#   bash scripts/ci/bg.sh wait <NAME>
# A later step of the same job sees the process: the runner only stops leftover processes when the job ends.
set -euo pipefail
dir="${RUNNER_TEMP:-/tmp}/rq-bg"
action="${1:-}"
name="${2:-}"
if [ -z "$name" ] || { [ "$action" != start ] && [ "$action" != wait ]; }; then
  echo "usage: bg.sh start <NAME> <COMMAND> [ARGS...] | bg.sh wait <NAME>" >&2
  exit 2
fi
shift 2
mkdir -p "$dir"
base="$dir/$name"

if [ "$action" = start ]; then
  [ "$#" -gt 0 ] || { echo "bg.sh start $name: no command" >&2; exit 2; }
  rm -f "$base.rc" "$base.log"
  date +%s > "$base.start"
  # The exit code is written to a temp file and renamed, so `wait` never reads a half-written file.
  nohup setsid bash -c '"$@"; rc=$?; echo "$rc" > "$0.rc.tmp"; mv "$0.rc.tmp" "$0.rc"' "$base" "$@" > "$base.log" 2>&1 < /dev/null &
  echo "$name: started in the background"
  exit 0
fi

[ -f "$base.start" ] || { echo "$name: never started (bg.sh start $name ...)" >&2; exit 1; }
waited=$(date +%s)
while [ ! -f "$base.rc" ]; do sleep 1; done
cat "$base.log"
rc=$(cat "$base.rc")
now=$(date +%s)
echo "$name: exit $rc, ran $((now - $(cat "$base.start")))s, waited $((now - waited))s for it"
exit "$rc"
