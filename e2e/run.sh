#!/usr/bin/env bash
# E2E: build and start the compose stack (control + dashboard, two agents with a fake brain and a mock vision
# endpoint, each with its own sample app, plus one sample app for verification), run the Playwright suite against it, collect logs, tear everything down.
# Run (repo root): bash e2e/run.sh        KEEP=1 leaves the stack running afterwards.
# E2E_SLOT=<0-9> (default 0) gives the stack its own compose project, image names and ports (e2e/slot.sh), so several
# e2e runs can share one Docker daemon. CI sets it from the self-hosted runner's name (rq-pc-<N> → slot N).
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; source e2e/e2e.env; set +a
source e2e/slot.sh
PROJECT="$E2E_PROJECT"
# -p scopes every command below (build, up, logs, down) to this slot's containers, networks and volumes.
COMPOSE=(docker compose -p "$PROJECT" --env-file e2e/e2e.env -f deploy/docker-compose.yml -f deploy/two-agents.yml -f e2e/docker-compose.e2e.yml)
# CI adds e2e/docker-compose.ci.yml (layer cache).
if [ -n "${E2E_COMPOSE_EXTRA:-}" ]; then COMPOSE+=(-f "$E2E_COMPOSE_EXTRA"); fi
export CONTROL_URL="http://localhost:${ROVERQA_PORT}"
echo "e2e slot $E2E_SLOT: project $PROJECT, control $CONTROL_URL, taskboards $TASKBOARD_PORT/$TASKBOARD_2_PORT, mock vision $MOCK_VISION_PORT"
mkdir -p e2e/test-results

cleanup() {
  "${COMPOSE[@]}" logs --no-color --timestamps > e2e/test-results/compose.log 2>&1 || true
  if [ "${KEEP:-0}" != "1" ]; then "${COMPOSE[@]}" down -v --remove-orphans > /dev/null 2>&1 || true; fi
}
trap cleanup EXIT
# A cancelled CI job gets SIGINT/SIGTERM: exit so the EXIT trap tears the stack down.
trap 'exit 130' INT
trap 'exit 143' TERM

# Leftovers of this slot only (a run killed before its trap ran): the next run on the slot starts clean.
"${COMPOSE[@]}" down -v --remove-orphans > /dev/null 2>&1 || true
start=$(date +%s)
"${COMPOSE[@]}" build
echo "images built in $(( $(date +%s) - start ))s"
"${COMPOSE[@]}" up -d --quiet-pull
echo "stack up in $(( $(date +%s) - start ))s"

# Wait until both agents have connected (they start after bootstrap wrote their token).
for _ in $(seq 1 90); do
  if "${COMPOSE[@]}" logs agent 2>/dev/null | grep -q 'connected to control' &&
    "${COMPOSE[@]}" logs agent-2 2>/dev/null | grep -q 'connected to control'; then break; fi
  sleep 1
done
"${COMPOSE[@]}" ps

NODE_OPTIONS=--conditions=@roverqa/source pnpm --filter @roverqa/e2e exec playwright test
echo "e2e done in $(( $(date +%s) - start ))s"
