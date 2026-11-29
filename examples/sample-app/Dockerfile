# TaskBoard sample app: one container, port 8080.
# Build: docker build -t taskboard-sample examples/sample-app

# node:22-alpine, pinned by digest; Dependabot (docker, weekly) bumps tag and digest together.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html vite.config.ts tsconfig.json ./
COPY public ./public
COPY src ./src
RUN npm run build

# node:22-alpine, pinned by digest; Dependabot (docker, weekly) bumps tag and digest together.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    RESET_ENABLED=0
WORKDIR /app
# The server has no runtime dependencies: Node runs the TypeScript sources directly.
COPY package.json ./
COPY server/*.ts ./server/
COPY src/shared ./src/shared
COPY --from=build /app/dist ./dist
RUN rm -f server/*.test.ts
USER node
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "server/index.ts"]
