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
# CI adds e2e/docker-compose.ci.yml (reads the layer cache), and the cache build on main also
# e2e/docker-compose.ci-cache.yml (writes it). Several files are separated by spaces.
for extra in ${E2E_COMPOSE_EXTRA:-}; do COMPOSE+=(-f "$extra"); done
export CONTROL_URL="http://localhost:${ROVERQA_PORT}"
echo "e2e slot $E2E_SLOT: project $PROJECT, control $CONTROL_URL, taskboards $TASKBOARD_PORT/$TASKBOARD_2_PORT, mock vision $MOCK_VISION_PORT"
mkdir -p e2e/test-results

cleanup() {
  local t
  t=$(date +%s)
  "${COMPOSE[@]}" logs --no-color --timestamps > e2e/test-results/compose.log 2>&1 || true
  if [ "${KEEP:-0}" != "1" ]; then "${COMPOSE[@]}" down -v --remove-orphans > /dev/null 2>&1 || true; fi
  echo "logs collected and stack removed in $(( $(date +%s) - t ))s"
}
trap cleanup EXIT
# A cancelled CI job gets SIGINT/SIGTERM: exit so the EXIT trap tears the stack down.
trap 'exit 130' INT
trap 'exit 143' TERM

# Leftovers of this slot only (a run killed before its trap ran): the next run on the slot starts clean.
"${COMPOSE[@]}" down -v --remove-orphans > /dev/null 2>&1 || true
start=$(date +%s)
# E2E_FRESH=1: pull the base images and build every layer again (the nightly run, .github/workflows/e2e-nightly.yml).
BUILD_FLAGS=()
if [ "${E2E_FRESH:-0}" = "1" ]; then BUILD_FLAGS=(--pull --no-cache); fi
"${COMPOSE[@]}" build "${BUILD_FLAGS[@]}"
echo "images built in $(( $(date +%s) - start ))s"
df -h / # TEMPORARY (measuring on the draft PR)
# E2E_BUILD_ONLY=1: stop after the build (CI's cache build on main, .github/workflows/e2e-cache.yml).
if [ "${E2E_BUILD_ONLY:-0}" = "1" ]; then exit 0; fi
# --no-build: the images were just built. Without it, compose builds the pull_policy: build services a second time.
"${COMPOSE[@]}" up -d --quiet-pull --no-build
echo "stack up in $(( $(date +%s) - start ))s"

# Wait until both agents have connected (they start after bootstrap wrote their token).
for _ in $(seq 1 90); do
  if "${COMPOSE[@]}" logs agent 2>/dev/null | grep -q 'connected to control' &&
    "${COMPOSE[@]}" logs agent-2 2>/dev/null | grep -q 'connected to control'; then break; fi
  sleep 1
done
"${COMPOSE[@]}" ps
echo "agents connected in $(( $(date +%s) - start ))s"

# CI installs Playwright's Chromium in the background while the images build (scripts/ci/bg.sh).
if [ -n "${E2E_WAIT_BG:-}" ]; then bash scripts/ci/bg.sh wait "$E2E_WAIT_BG"; fi
NODE_OPTIONS=--conditions=@roverqa/source pnpm --filter @roverqa/e2e exec playwright test
echo "e2e done in $(( $(date +%s) - start ))s"
