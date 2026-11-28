#!/bin/sh
# App inside the agent (docs/app-modes.md): start the app under test in this container, wait until it answers, then
# hand over to the agent entrypoint (`roverqa-agent-entrypoint <args>`). Every container is a fresh app; the agent
# still resets it before each session through the project's reset URL (on localhost).
#   ROVERQA_APP_START            shell command that starts the app in the foreground (unset: start nothing)
#   ROVERQA_APP_READY_URL        URL that answers once the app is up (default ROVERQA_APP_URL)
#   ROVERQA_APP_READY_TIMEOUT_S  how long to wait for it (default 120)
#   ROVERQA_APP_LOG              where the app's output goes (default /tmp/roverqa-app.log)
#   ROVERQA_APP_USER             user the app runs as (default app)
#
# The app is untrusted code. Started as root (the image default), this script runs the app as ROVERQA_APP_USER and
# the agent as node: two users, so the app can't read the agent's environment (/proc/<pid>/environ: agent token,
# Claude token, vision key), signal or trace it, or read its buffer directory.
set -eu
APP_USER="${ROVERQA_APP_USER:-app}"
if [ -n "${ROVERQA_APP_START:-}" ]; then
  LOG="${ROVERQA_APP_LOG:-/tmp/roverqa-app.log}"
  READY="${ROVERQA_APP_READY_URL:-${ROVERQA_APP_URL:-}}"
  if [ -z "$READY" ]; then
    echo "roverqa-app: set ROVERQA_APP_READY_URL or ROVERQA_APP_URL so the app's start can be checked" >&2
    exit 2
  fi
  if [ "$(id -u)" = 0 ]; then
    if [ "$APP_USER" = root ] || [ "$APP_USER" = node ] || ! id -u "$APP_USER" >/dev/null 2>&1; then
      echo "roverqa-app: ROVERQA_APP_USER=$APP_USER must be an existing user other than root and node" >&2
      exit 2
    fi
    APP_HOME="$(getent passwd "$APP_USER" | cut -d: -f6)"
    AS_APP="env HOME=$APP_HOME USER=$APP_USER LOGNAME=$APP_USER setpriv --reuid=$APP_USER --regid=$APP_USER --init-groups --no-new-privs --bounding-set=-all --"
  else
    echo "roverqa-app: WARNING: started as uid $(id -u), not root: the app runs as the agent's user and can read the agent's tokens from /proc. Start the image as root (remove USER from your Dockerfile); see docs/app-modes.md#how-the-app-and-the-agent-are-kept-apart" >&2
    AS_APP=""
  fi
  # The app never gets the agent's credentials (it serves content the agent treats as untrusted).
  # shellcheck disable=SC2086 # AS_APP is a word list on purpose
  env -u ROVERQA_AGENT_TOKEN -u ROVERQA_AGENT_TOKEN_FILE -u CLAUDE_CODE_OAUTH_TOKEN -u ROVERQA_VISION_API_KEY \
    $AS_APP sh -c "$ROVERQA_APP_START" >"$LOG" 2>&1 &
  APP_PID=$!
  LIMIT="${ROVERQA_APP_READY_TIMEOUT_S:-120}"
  i=0
  until node -e "fetch(process.argv[1]).then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))" "$READY"; do
    if ! kill -0 "$APP_PID" 2>/dev/null; then
      echo "roverqa-app: the app exited before it answered on $READY. Its output:" >&2
      tail -n 50 "$LOG" >&2 || true
      exit 3
    fi
    i=$((i + 1))
    if [ "$i" -ge "$LIMIT" ]; then
      echo "roverqa-app: the app did not answer on $READY within ${LIMIT}s. Its output:" >&2
      tail -n 50 "$LOG" >&2 || true
      exit 3
    fi
    sleep 1
  done
  echo "roverqa-app: app is up on $READY after ${i}s as $(if [ -n "$AS_APP" ]; then echo "user $APP_USER"; else echo "uid $(id -u)"; fi) (output in $LOG)"
fi
# roverqa-agent-entrypoint drops to node itself when it starts as root.
exec roverqa-agent-entrypoint "$@"
