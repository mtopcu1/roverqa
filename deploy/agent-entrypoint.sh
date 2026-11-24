#!/bin/sh
# Agent container entrypoint: picks up the agent token the bootstrap service wrote (unless one is set in env),
# then runs `roverqa-agent <args>`.
set -eu
TOKEN_FILE="${ROVERQA_AGENT_TOKEN_FILE:-/shared/agent-token}"
if [ -z "${ROVERQA_AGENT_TOKEN:-}" ]; then
  i=0
  while [ ! -s "$TOKEN_FILE" ] && [ "$i" -lt 120 ]; do i=$((i + 1)); sleep 1; done
  if [ ! -s "$TOKEN_FILE" ]; then
    echo "roverqa-agent: no ROVERQA_AGENT_TOKEN and no token file at $TOKEN_FILE (did the bootstrap service run?)" >&2
    exit 2
  fi
  ROVERQA_AGENT_TOKEN="$(cat "$TOKEN_FILE")"
  export ROVERQA_AGENT_TOKEN
fi
exec roverqa-agent "$@"
