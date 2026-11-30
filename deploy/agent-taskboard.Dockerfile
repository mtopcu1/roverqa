# App inside the agent, worked example: the TaskBoard sample app built into the agent image. Every container the host
# supervisor starts for a job is a fresh TaskBoard on localhost:8080 plus the agent; the agent resets it through
# http://localhost:8080/__reset before each session. deploy/agent-app.Dockerfile is the template for your own app.
# Build (repo root):  docker build -f deploy/agent-taskboard.Dockerfile -t roverqa/agent-taskboard .
# Used by deploy/app-inside-agent.yml (docs/app-modes.md#app-inside-the-agent).
# BASE_IMAGE: the agent base image this one builds on.
# - Default: the published release base (stage `release-base` below), pinned by digest. Dependabot (docker, weekly)
#   bumps its tag and digest together after each release.
# - The base built from your checkout: --build-arg BASE_IMAGE=roverqa/agent (any image name works). The compose stacks
#   do this and point `roverqa/agent` at their agent-base service with `additional_contexts`.
# BuildKit only pulls `release-base` when BASE_IMAGE leaves it as the default.
ARG BASE_IMAGE=release-base
FROM ghcr.io/mtopcu1/roverqa/agent:0.1.0@sha256:1ec2f968de39f0a462f3225af5caa16ab3270338960f231f490e7145a3a96d53 AS release-base

# ---- build TaskBoard (React SPA + a Node server without runtime dependencies)
# node:22-bookworm-slim, pinned by digest; Dependabot (docker, weekly) bumps tag and digest together.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS taskboard
WORKDIR /src
COPY examples/sample-app/package.json examples/sample-app/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY examples/sample-app/index.html examples/sample-app/vite.config.ts examples/sample-app/tsconfig.json ./
COPY examples/sample-app/public ./public
COPY examples/sample-app/src ./src
COPY examples/sample-app/server ./server
RUN npm run build \
 && mkdir -p /out/server /out/src \
 && cp package.json /out/ && cp -r dist /out/dist && cp -r src/shared /out/src/shared \
 && cp server/*.ts /out/server/ && rm -f /out/server/*.test.ts

# ---- the agent with TaskBoard inside
FROM ${BASE_IMAGE}
COPY --from=taskboard /out /opt/taskboard
# Localhost only: nothing outside this container reaches the app, and every container has its own.
ENV ROVERQA_APP_URL=http://localhost:8080 \
    ROVERQA_APP_START="cd /opt/taskboard && PORT=8080 HOST=127.0.0.1 RESET_ENABLED=1 exec node server/index.ts" \
    ROVERQA_APP_READY_URL=http://localhost:8080/healthz
ENTRYPOINT ["roverqa-app-entrypoint"]
CMD ["run"]
