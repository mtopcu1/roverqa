# E2E only: the fake brain and its script on top of the agent base, so the containers the supervisor starts run real
# jobs without Claude or a model. e2e/scale/compose.e2e.yml builds this image from the checkout's agent base, then
# builds deploy/agent-taskboard.Dockerfile (TaskBoard inside the agent) on top of it.
# BASE_IMAGE: the agent base. Default: the published release base (stage `release-base`), pinned by digest; Dependabot
# (docker, weekly) bumps its tag and digest together. compose.e2e.yml passes BASE_IMAGE=roverqa/agent and points that
# name at the agent-base service, so BuildKit never pulls `release-base` there.
ARG BASE_IMAGE=release-base
FROM ghcr.io/mtopcu1/roverqa/agent:0.1.0@sha256:1ec2f968de39f0a462f3225af5caa16ab3270338960f231f490e7145a3a96d53 AS release-base

FROM ${BASE_IMAGE}
COPY e2e/fake-brain /e2e/fake-brain
COPY e2e/scenario.json /e2e/scenario.json
# The script is done in well under a minute; then each job holds this long, so containers overlap visibly.
ENV ROVERQA_CLAUDE_BIN=/e2e/fake-brain/claude.mjs \
    FAKE_BRAIN_HOLD_S=20
