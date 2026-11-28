# Stage 2: your app on top of the agent base image. Template for your own image; the steps are in
# docs/add-your-app.md, and deploy/agent-taskboard.Dockerfile is the same thing filled in for the sample app.
#
# App at a URL / App next to Rover: add nothing. The agent reaches the app by URL (ROVERQA_APP_URL); that is what
# deploy/docker-compose.yml builds from this file.
#
# App inside the agent: install your app here and let the base image's `roverqa-app-entrypoint` start it before the
# agent. Every container the host supervisor starts for a job is then a fresh copy of your app:
#   COPY --chown=app my-app/ /opt/my-app/       (the app runs as user `app`; only what it writes needs --chown)
#   ENV ROVERQA_APP_URL=http://localhost:3000 \
#       ROVERQA_APP_START="cd /opt/my-app && exec node server.js" \
#       ROVERQA_APP_READY_URL=http://localhost:3000/health
#   ENTRYPOINT ["roverqa-app-entrypoint"]
#   CMD ["run"]
# Don't add a USER line: the entrypoint starts as root to run the app as `app` and the agent as `node`.
#
# Build (repo root):  docker build -f deploy/agent-app.Dockerfile -t roverqa-agent-sample .
ARG BASE_IMAGE=roverqa/agent
FROM ${BASE_IMAGE}
