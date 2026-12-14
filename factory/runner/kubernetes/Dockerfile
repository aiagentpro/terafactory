# The session image for terafactory's Kubernetes and Fargate runners (
# design.md §11.7). Build it from the exact CLI you run, push it, and name it
# in policy by digest (runner.kubernetes.image / the Fargate task definition):
#
#   npm pack @terafactory/terafactory@<version>          # → terafactory.tgz next to this file
#   docker build -t <registry>/terafactory-session:<version> .                     # Kubernetes
#   docker build --build-arg AWS_CLI=true -t <registry>/terafactory-session:<version>-aws .   # Fargate
#
# Add the agents your policy routes to (their CLIs) in a derived image, and the
# pinned graph engine as factory/server/Dockerfile installs it. The
# session runs as the unprivileged `node` user; the runner supplies no
# credentials but the Secret policy names.
ARG BASE=node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402
FROM ${BASE}
# AWS_CLI=true for the Fargate runner, whose tasks move the workspace through S3.
ARG AWS_CLI=false
# bash: the agent clients start agents with `bash -lc`.
RUN apk add --no-cache git tar bash && if [ "$AWS_CLI" = true ]; then apk add --no-cache aws-cli; fi
COPY terafactory.tgz /tmp/terafactory.tgz
RUN npm install -g /tmp/terafactory.tgz && rm /tmp/terafactory.tgz && npm cache clean --force
USER node
WORKDIR /home/node
