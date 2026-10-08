# Default sandbox image for Ploy Sandboxes.
#
# A long-lived container that the Ploy sandbox control plane (apps/sandbox)
# launches per sandbox instance. This is the default image used when a binding
# does not request a specific one; it currently ships the Empryo coding agent
# but is not Empryo-specific — more tooling may be added over time.
#
# Agents reach the Ploy AI gateway via the PLOY_AI_URL / PLOY_AI_TOKEN (and
# ANTHROPIC_* / OPENAI_*) environment variables injected at launch — they never
# need their own model credentials.
#
# Build:
#   docker build -f infra/sandbox/default.dockerfile -t ploy-sandbox:latest .
FROM node:24-bookworm-slim

# Stamped by the publish workflow (ghcr.io/meetploy/ploy-sandbox-runtime).
ARG APP_VERSION
ENV PLOY_SANDBOX_RUNTIME_VERSION=$APP_VERSION

# Common tooling for sandboxes and the coding agents that run in them:
#   git                       - sandbox.gitCheckout() and agent git workflows
#   ca-certificates           - HTTPS clones / downloads
#   curl, wget                - HTTP fetching (curl also adds the GitHub CLI repo)
#   openssl                   - verify the Empryo release signature at install
#   gnupg                     - add the GitHub CLI apt repo
#   ripgrep (rg), fd-find (fd) - fast code/file search
#   jq                        - JSON processing
#   tree, less, bat (batcat)  - inspect files and directories
#   python3 + pip + venv      - run and package Python scripts
#   build-essential           - compile native deps (pip/npm) and small programs
#   vim, nano                 - in-sandbox editing
#   unzip, zip, procps, openssh-client - everyday shell utilities
# gh ships preinstalled so agents can open PRs, manage issues, and call the
# GitHub API out of the box. fd/bat are exposed under their common names since
# Debian ships them as fdfind/batcat.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		git ca-certificates curl wget gnupg openssl \
		ripgrep fd-find jq tree less bat \
		python3 python3-pip python3-venv python-is-python3 \
		build-essential \
		vim nano \
		unzip zip procps openssh-client \
	&& mkdir -p -m 755 /etc/apt/keyrings \
	&& curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
		-o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
	&& chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
	&& echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
		> /etc/apt/sources.list.d/github-cli.list \
	&& apt-get update \
	&& apt-get install -y --no-install-recommends gh \
	&& ln -sf "$(command -v fdfind)" /usr/local/bin/fd \
	&& ln -sf "$(command -v batcat)" /usr/local/bin/bat \
	&& rm -rf /var/lib/apt/lists/*

# Install Empryo (coding agent CLI). It reaches the Ploy AI gateway through the
# injected OPENAI_BASE_URL / OPENAI_API_KEY. The version is pinned and the
# installer is checked against a pinned SHA-256; the installer itself verifies
# the release's signature and checksum. Bump both together. It installs under
# ~/.empryo, so link it onto the default PATH.
ARG EMPRYO_VERSION=3.9.3-beta
ARG EMPRYO_INSTALLER_SHA256=4afa6893a739fc4794dcfb533adeea7b2dc466bb42040bca01779f70c584cb83
RUN curl -fsSL https://empryo.com/install.sh -o /tmp/empryo-install.sh \
	&& echo "${EMPRYO_INSTALLER_SHA256}  /tmp/empryo-install.sh" | sha256sum -c - \
	&& EMPRYO_VERSION="${EMPRYO_VERSION}" EMPRYO_QUIET=1 EMPRYO_PLAIN=1 bash /tmp/empryo-install.sh \
	&& rm /tmp/empryo-install.sh \
	&& ln -sf /root/.empryo/bin/empryo /usr/local/bin/empryo \
	&& empryo --version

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
