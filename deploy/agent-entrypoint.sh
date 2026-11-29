#!/bin/sh
# Agent container entrypoint: picks up the agent token the bootstrap service wrote (unless one is set in env),
# then runs `roverqa-agent <args>` as the node user.
#
# Started as root (the image default, so roverqa-app-entrypoint can run an app as another user), it reads the token
# file, then drops to node for good: no capabilities, no way back (no_new_privs), its own HOME.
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
if [ "$(id -u)" = 0 ]; then
  # A volume created by an older image keeps its old mode: the buffer (outbox, screenshots) is the agent's only.
  BUFFER="${ROVERQA_BUFFER_DIR:-/var/lib/roverqa/buffer}"
  if [ -d "$BUFFER" ]; then chown node:node "$BUFFER" && chmod 0700 "$BUFFER"; fi
  # Midscene's logs hold typed values: a dir only the agent can write, never the /tmp it shares with the app.
  ROVERQA_MIDSCENE_DIR="${ROVERQA_MIDSCENE_DIR:-/var/lib/roverqa/midscene}"
  mkdir -p "$ROVERQA_MIDSCENE_DIR" && chown node:node "$ROVERQA_MIDSCENE_DIR" && chmod 0700 "$ROVERQA_MIDSCENE_DIR"
  export ROVERQA_MIDSCENE_DIR
  exec env HOME=/home/node USER=node LOGNAME=node \
    setpriv --reuid=node --regid=node --init-groups --no-new-privs --bounding-set=-all -- roverqa-agent "$@"
fi
exec roverqa-agent "$@"
