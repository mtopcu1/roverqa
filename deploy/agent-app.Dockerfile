# Stage 2: your app on top of the agent base image. This sample adds nothing, because the sample app runs as its
# own service and the agent reaches it by URL (ROVERQA_APP_URL). To test an app inside the agent container,
# install and start it here and point ROVERQA_APP_URL at localhost.
# Build (repo root):  docker build -f deploy/agent-app.Dockerfile -t roverqa-agent-sample .
ARG BASE_IMAGE=roverqa/agent
FROM ${BASE_IMAGE}
