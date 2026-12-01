# Rover QA agent base image (`roverqa/agent`): the agent CLI and Chromium for Playwright + Midscene.
# It does not include the Claude CLI that runs the brain: you add it in your own image on top of this one
# (docs/quickstart.md#add-the-claude-cli-to-the-agent-image). Without it, a job fails at once and says so.
# Build (repo root):  docker build -f deploy/agent.Dockerfile -t roverqa/agent .
# Your app image adds a second stage on top (FROM roverqa/agent); see deploy/agent-app.Dockerfile.
# Secrets never go into the image: CLAUDE_CODE_OAUTH_TOKEN and ROVERQA_AGENT_TOKEN arrive as env at run time.
# Users: `node` (1000) runs the agent, `app` (1001) runs an app inside the agent (docs/app-modes.md).

# node:22-bookworm-slim, pinned by digest; Dependabot (docker, weekly) bumps tag and digest together.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /app

# ---- build: shared + agent (tsc)
FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/agent/package.json packages/agent/
RUN pnpm install --frozen-lockfile --filter @roverqa/agent...
COPY packages/shared packages/shared
COPY packages/agent packages/agent
RUN pnpm --filter @roverqa/shared build && pnpm --filter @roverqa/agent build

# ---- production dependencies of the agent (and shared) only
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/agent/package.json packages/agent/
RUN pnpm install --frozen-lockfile --prod --filter @roverqa/agent...

# ---- runtime
# node:22-bookworm-slim, pinned by digest; Dependabot (docker, weekly) bumps tag and digest together.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS agent
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    ROVERQA_BUFFER_DIR=/var/lib/roverqa/buffer \
    ROVERQA_PLATFORM=linux-container \
    DISABLE_AUTOUPDATER=1
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=deps /app/packages/agent/node_modules ./packages/agent/node_modules
# Chromium + its system libraries, at the Playwright version the agent pins. Before the build output on purpose: it
# needs only the production dependencies, so an agent source change reuses this layer (the slowest and largest).
RUN node packages/agent/node_modules/playwright/cli.js install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /app/packages/agent/bin/roverqa-agent.mjs /usr/local/bin/roverqa-agent \
 && mkdir -p /var/lib/roverqa/buffer /shared && chown -R node:node /var/lib/roverqa /shared \
 && chmod 0700 /var/lib/roverqa /var/lib/roverqa/buffer /home/node \
 && groupadd --system --gid 1001 app \
 && useradd --system --uid 1001 --gid app --create-home --home-dir /home/app --shell /usr/sbin/nologin app \
 && chmod 0700 /home/app
COPY --from=build /app/packages/shared/package.json ./packages/shared/
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/agent/package.json ./packages/agent/
COPY --from=build /app/packages/agent/dist ./packages/agent/dist
COPY --from=build /app/packages/agent/bin ./packages/agent/bin
COPY deploy/agent-entrypoint.sh /usr/local/bin/roverqa-agent-entrypoint
# App inside the agent: starts the app (ROVERQA_APP_START), waits for it, then runs the agent entrypoint.
COPY deploy/app-entrypoint.sh /usr/local/bin/roverqa-app-entrypoint
# Starts as root on purpose: roverqa-app-entrypoint runs the app under test as `app` and the agent as `node`, so
# the app can't read the agent's tokens from /proc. Both entrypoints drop root before anything else runs; the agent
# never runs as root (claude refuses bypassPermissions as root; Chromium runs with --no-sandbox either way).
USER root
# Healthy = the agent process runs and control answers from inside this container.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch(process.env.ROVERQA_CONTROL_URL+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["roverqa-agent-entrypoint"]
CMD ["run"]

# OCI metadata, last so it never invalidates the cached layers above. The release workflow adds version etc.
LABEL org.opencontainers.image.title="roverqa-agent" \
      org.opencontainers.image.description="Rover QA agent base image: agent CLI and Chromium" \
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
