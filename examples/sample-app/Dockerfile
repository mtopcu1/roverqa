# TaskBoard sample app: one container, port 8080.
# Build: docker build -t taskboard-sample examples/sample-app

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html vite.config.ts tsconfig.json ./
COPY public ./public
COPY src ./src
RUN npm run build

FROM node:22-alpine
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
