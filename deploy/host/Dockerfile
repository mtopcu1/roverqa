# Rover QA host supervisor image (`roverqa/host`): dials out to control and starts one agent container per job
# through the Docker Engine API on the mounted socket. Small: Node + the supervisor, no browser, no claude CLI.
# Build (repo root):  docker build -f deploy/host/Dockerfile -t roverqa/host .
# Run: see deploy/host/README.md.

# node:22-bookworm-slim, pinned by digest; Dependabot (docker, weekly) bumps tag and digest together.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /app

# ---- build: shared + host (tsc)
FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/host/package.json packages/host/
RUN pnpm install --frozen-lockfile --filter @roverqa/host...
COPY packages/shared packages/shared
COPY packages/host packages/host
RUN pnpm --filter @roverqa/shared build && pnpm --filter @roverqa/host build

# ---- production dependencies of the host (and shared) only
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/host/package.json packages/host/
RUN pnpm install --frozen-lockfile --prod --filter @roverqa/host...

# ---- runtime
# node:22-bookworm-slim, pinned by digest; Dependabot (docker, weekly) bumps tag and digest together.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS host
ENV NODE_ENV=production ROVERQA_STATE_DIR=/var/lib/roverqa-host
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=deps /app/packages/host/node_modules ./packages/host/node_modules
COPY --from=build /app/packages/shared/package.json ./packages/shared/
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/host/package.json ./packages/host/
COPY --from=build /app/packages/host/dist ./packages/host/dist
COPY --from=build /app/packages/host/bin ./packages/host/bin
RUN ln -s /app/packages/host/bin/roverqa-host.mjs /usr/local/bin/roverqa-host && mkdir -p /var/lib/roverqa-host
# Runs as root: the Docker socket is root-owned on most hosts. Access to it is root on the host either way.
VOLUME /var/lib/roverqa-host
ENTRYPOINT ["roverqa-host"]
CMD ["run"]

# OCI metadata, last so it never invalidates the cached layers above. The release workflow adds version etc.
LABEL org.opencontainers.image.title="roverqa-host" \
      org.opencontainers.image.description="Rover QA host supervisor: starts one agent container per job" \
      org.opencontainers.image.source="https://github.com/mtopcu1/roverqa" \
      org.opencontainers.image.url="https://github.com/mtopcu1/roverqa" \
      org.opencontainers.image.documentation="https://github.com/mtopcu1/roverqa/tree/main/docs" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.vendor="Rover QA"
# The version and commit this image reports (health, hello, logs). The release workflow passes both; a local build
# reports "dev".
ARG ROVERQA_VERSION=dev
ARG ROVERQA_GIT_SHA=
ENV ROVERQA_VERSION=$ROVERQA_VERSION ROVERQA_GIT_SHA=$ROVERQA_GIT_SHA
