#!/usr/bin/env bash
# Scale e2e, real Docker: build and start the App-inside-the-agent stack (control + bootstrap + one host supervisor,
# ROVERQA_MAX_AGENTS=2, fake brain + mock vision), run e2e/scale/check.mjs (5 jobs, a second supervisor joins
# mid-run), collect logs, tear everything down including agent containers and the second supervisor.
# Run (repo root): bash e2e/scale/run.sh        KEEP=1 leaves the stack running afterwards.
set -euo pipefail
cd "$(dirname "$0")/../.."
PROJECT=roverqa-e2e-scale
COMPOSE=(docker compose -p "$PROJECT" --env-file e2e/scale/scale.env -f deploy/app-inside-agent.yml -f e2e/scale/compose.e2e.yml)
if [ -n "${E2E_COMPOSE_EXTRA:-}" ]; then COMPOSE+=(-f "$E2E_COMPOSE_EXTRA"); fi
set -a; source e2e/scale/scale.env; set +a
export CONTROL_URL="http://localhost:${ROVERQA_PORT}"
export COMPOSE_PROJECT="$PROJECT"
export HOST_IMAGE="${ROVERQA_IMAGE_PREFIX}/host:dev"
mkdir -p e2e/test-results

remove_agents() {
  docker rm -f "$PROJECT-host-2" > /dev/null 2>&1 || true
  ids=$(docker ps -aq --filter label=io.roverqa.kind=agent) || true
  if [ -n "$ids" ]; then docker rm -f $ids > /dev/null 2>&1 || true; fi
}
cleanup() {
  "${COMPOSE[@]}" logs --no-color --timestamps > e2e/test-results/scale-compose.log 2>&1 || true
  docker logs --timestamps "$PROJECT-host-2" > e2e/test-results/scale-host-2.log 2>&1 || true
  if [ "${KEEP:-0}" != "1" ]; then
    remove_agents
    "${COMPOSE[@]}" down -v --remove-orphans > /dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

remove_agents
"${COMPOSE[@]}" down -v --remove-orphans > /dev/null 2>&1 || true
start=$(date +%s)
"${COMPOSE[@]}" build
echo "images built in $(( $(date +%s) - start ))s"
"${COMPOSE[@]}" up -d --quiet-pull
echo "stack up in $(( $(date +%s) - start ))s"
"${COMPOSE[@]}" ps

node e2e/scale/check.mjs
echo "scale e2e done in $(( $(date +%s) - start ))s"
