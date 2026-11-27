# Rover QA agent base image (`roverqa/agent`): the agent CLI, Chromium for Playwright + Midscene, and the claude CLI.
# Build (repo root):  docker build -f deploy/agent.Dockerfile -t roverqa/agent .
# Your app image adds a second stage on top (FROM roverqa/agent); see deploy/agent-app.Dockerfile.
# Secrets never go into the image: CLAUDE_CODE_OAUTH_TOKEN and ROVERQA_AGENT_TOKEN arrive as env at run time.

FROM node:22-bookworm-slim AS base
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
FROM node:22-bookworm-slim AS agent
ARG CLAUDE_CODE_VERSION=latest
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    ROVERQA_BUFFER_DIR=/var/lib/roverqa/buffer \
    ROVERQA_PLATFORM=linux-container \
    DISABLE_AUTOUPDATER=1
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=deps /app/packages/agent/node_modules ./packages/agent/node_modules
COPY --from=build /app/packages/shared/package.json ./packages/shared/
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/agent/package.json ./packages/agent/
COPY --from=build /app/packages/agent/dist ./packages/agent/dist
COPY --from=build /app/packages/agent/bin ./packages/agent/bin
# Chromium + its system libraries, at the Playwright version the agent pins; then the claude CLI.
RUN node packages/agent/node_modules/playwright/cli.js install --with-deps chromium \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /app/packages/agent/bin/roverqa-agent.mjs /usr/local/bin/roverqa-agent \
 && mkdir -p /var/lib/roverqa/buffer /shared && chown -R node:node /var/lib/roverqa /shared
COPY deploy/agent-entrypoint.sh /usr/local/bin/roverqa-agent-entrypoint
# App inside the agent: starts the app (ROVERQA_APP_START), waits for it, then runs the agent entrypoint.
COPY deploy/app-entrypoint.sh /usr/local/bin/roverqa-app-entrypoint
# claude refuses bypassPermissions as root; Chromium runs with --no-sandbox either way.
USER node
# Healthy = the agent process runs and control answers from inside this container.
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch(process.env.ROVERQA_CONTROL_URL+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["roverqa-agent-entrypoint"]
CMD ["run"]

# OCI metadata, last so it never invalidates the cached layers above. The release workflow adds version etc.
LABEL org.opencontainers.image.title="roverqa-agent" \
      org.opencontainers.image.description="Rover QA agent base image: agent CLI, Chromium and the claude CLI" \
      org.opencontainers.image.source="https://github.com/mtopcu1/roverqa" \
      org.opencontainers.image.url="https://github.com/mtopcu1/roverqa" \
      org.opencontainers.image.documentation="https://github.com/mtopcu1/roverqa/tree/main/docs" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.vendor="Rover QA"
