# Rover QA control + dashboard: one container (SPEC §14). Port 8640, data in /data.
# Build (repo root):  docker build -f deploy/control.Dockerfile -t roverqa-control .
# Run:                docker run -p 8640:8640 -v roverqa-data:/data -e ROVERQA_ADMIN_PASSWORD=<pw> roverqa-control
# Debian slim, not Alpine: onnxruntime (the e5 embedder) and sqlite-vec ship glibc binaries.

# node:22-bookworm-slim, pinned by digest; Dependabot (docker, weekly) bumps tag and digest together.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /app

# ---- build: shared + control (tsc) and the dashboard (vite)
FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/control/package.json packages/control/
COPY packages/dashboard/package.json packages/dashboard/
RUN pnpm install --frozen-lockfile --filter @roverqa/control... --filter @roverqa/dashboard...
COPY packages/shared packages/shared
COPY packages/control packages/control
COPY packages/dashboard packages/dashboard
RUN pnpm --filter @roverqa/shared build \
 && pnpm --filter @roverqa/control build \
 && pnpm --filter @roverqa/dashboard build

# ---- production dependencies of control (and shared) only
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/control/package.json packages/control/
RUN pnpm install --frozen-lockfile --prod --filter @roverqa/control...

# ---- runtime
# node:22-bookworm-slim, pinned by digest; Dependabot (docker, weekly) bumps tag and digest together.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ENV NODE_ENV=production \
    ROVERQA_DATA_DIR=/data \
    ROVERQA_PORT=8640 \
    ROVERQA_DASHBOARD_DIR=/app/dashboard
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=deps /app/packages/control/node_modules ./packages/control/node_modules
COPY --from=build /app/packages/shared/package.json /app/packages/shared/openapi.json ./packages/shared/
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/shared/fixtures ./packages/shared/fixtures
COPY --from=build /app/packages/control/package.json ./packages/control/
COPY --from=build /app/packages/control/dist ./packages/control/dist
COPY --from=build /app/packages/control/migrations ./packages/control/migrations
COPY --from=build /app/packages/dashboard/dist ./dashboard
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8640
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8640/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "packages/control/dist/cli/start.js"]

# OCI metadata, last so it never invalidates the cached layers above. The release workflow adds version etc.
LABEL org.opencontainers.image.title="roverqa-control" \
      org.opencontainers.image.description="Rover QA control server and dashboard" \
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
