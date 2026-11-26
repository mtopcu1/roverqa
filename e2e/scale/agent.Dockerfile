# E2E only: the TaskBoard agent image (deploy/agent-taskboard.Dockerfile) plus the fake brain and its script, so the
# containers the supervisor starts run real jobs without Claude or a model. Built by e2e/scale/compose.e2e.yml.
FROM roverqa/agent-taskboard
COPY e2e/fake-brain /e2e/fake-brain
COPY e2e/scenario.json /e2e/scenario.json
# The script is done in well under a minute; then each job holds this long, so containers overlap visibly.
ENV ROVERQA_CLAUDE_BIN=/e2e/fake-brain/claude.mjs \
    FAKE_BRAIN_HOLD_S=20
