# E2E slot: lets several e2e stacks run at once on one Docker daemon (one per self-hosted runner).
# Sourced by e2e/run.sh after e2e/e2e.env. Reads E2E_SLOT (0-9, default 0) and exports, for that slot:
#   E2E_PROJECT           compose project: roverqa-e2e (slot 0, as before) or roverqa-e2e-<SLOT>
#   ROVERQA_IMAGE_PREFIX  image names: <E2E_PROJECT>/control:dev, .../agent-sample:dev, ... (no shared tags)
#   ROVERQA_PORT, TASKBOARD_PORT, TASKBOARD_2_PORT, MOCK_VISION_PORT, FAKE_GITHUB_PORT   the e2e.env base + SLOT * 100
# Base + SLOT * 100 never collides: the five bases differ in their last two digits (40, 80, 81, 00, 70), so no two
# slots share a port, and every slot stays inside 18000-18981, away from the deploy/ defaults (8640, 8080, 8081) and the
# scale test (18650). e2e/scripts/slot.test.mjs checks all of this.
E2E_SLOT="${E2E_SLOT:-0}"
case "$E2E_SLOT" in
  [0-9]) ;;
  *)
    echo "E2E_SLOT must be a single digit 0-9, got '$E2E_SLOT'" >&2
    return 1 2> /dev/null || exit 1
    ;;
esac
export E2E_SLOT
if [ "$E2E_SLOT" = 0 ]; then E2E_PROJECT=roverqa-e2e; else E2E_PROJECT="roverqa-e2e-$E2E_SLOT"; fi
export E2E_PROJECT
export ROVERQA_IMAGE_PREFIX="$E2E_PROJECT"
export ROVERQA_PORT=$((ROVERQA_PORT + E2E_SLOT * 100))
export TASKBOARD_PORT=$((TASKBOARD_PORT + E2E_SLOT * 100))
export TASKBOARD_2_PORT=$((TASKBOARD_2_PORT + E2E_SLOT * 100))
export MOCK_VISION_PORT=$((MOCK_VISION_PORT + E2E_SLOT * 100))
export FAKE_GITHUB_PORT=$((FAKE_GITHUB_PORT + E2E_SLOT * 100))
