# Default sandbox image for Ploy Sandboxes.
#
# A long-lived container that the Ploy sandbox control plane (apps/sandbox)
# launches per sandbox instance. This is the default image used when a binding
# does not request a specific one; it currently ships the soulforge coding agent
# but is not soulforge-specific — more tooling may be added over time.
#
# Agents reach the Ploy AI gateway via the PLOY_AI_URL / PLOY_AI_TOKEN (and
# ANTHROPIC_* / OPENAI_*) environment variables injected at launch — they never
# need their own model credentials.
#
# Build:
#   docker build -f infra/sandbox/default.dockerfile -t ploy-sandbox:latest .
# Node 24: required by soulforge's dependency engine constraints.
FROM node:24-bookworm-slim

# Stamped by the publish workflow (ghcr.io/meetploy/ploy-sandbox-runtime).
ARG APP_VERSION
ENV PLOY_SANDBOX_RUNTIME_VERSION=$APP_VERSION

# git is required for sandbox.gitCheckout(); ca-certificates for HTTPS clones;
# curl + gnupg to add the GitHub CLI apt repo. gh ships preinstalled so agents
# can open PRs, manage issues, and call the GitHub API out of the box.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends git ca-certificates curl gnupg \
	&& mkdir -p -m 755 /etc/apt/keyrings \
	&& curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
		-o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
	&& chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
	&& echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
		> /etc/apt/sources.list.d/github-cli.list \
	&& apt-get update \
	&& apt-get install -y --no-install-recommends gh \
	&& rm -rf /var/lib/apt/lists/*

# soulforge's postinstall runs under bun, so install it first.
RUN npm install -g bun

# Install soulforge (Claude-Code-equivalent coding agent CLI).
ARG SOULFORGE_VERSION=latest
RUN npm install -g "@proxysoul/soulforge@${SOULFORGE_VERSION}"

# Network isolation: the control plane runs this container on an internal
# Docker network whose only egress is a filtering proxy. All outbound traffic
# must go through $HTTP_PROXY / $HTTPS_PROXY (injected at launch); the proxy
# allows the public internet + the Ploy AI endpoint and denies local/private
# addresses. git, npm and curl honor these env vars automatically. A Node-based
# agent must also route its model API calls through the proxy (e.g. undici
# ProxyAgent / global-agent) for AI access to work under isolation.

# Sandbox working directory is mounted as a named volume by the control plane.
WORKDIR /sandbox

# The control plane runs the container detached with `sleep infinity` and drives
# it via `docker exec`, so no long-running entrypoint is required here.
CMD ["sleep", "infinity"]
