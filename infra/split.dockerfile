# syntax=docker/dockerfile:1-labs
FROM debian:12-slim AS base-builder

# Install base dependencies including tini for better caching
# Python3 is required for node-gyp to compile native modules (e.g., better-sqlite3)
RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config \
    curl \
    bash \
    tar \
    xz-utils \
    ca-certificates \
    tini \
    wget \
    git \
    gpg \
    gpg-agent \
    python3 \
    python3-pip \
    build-essential \
    && rm -rf /var/lib/apt/lists/* \
    && /usr/bin/tini --version

# Install asdf version manager
ENV ASDF_VERSION=v0.18.0
ENV ASDF_DIR=/root/.asdf
ENV ASDF_DATA_DIR=${ASDF_DIR}
ENV PATH="${ASDF_DIR}:${ASDF_DATA_DIR}/shims:$PATH"

RUN ARCH=$(uname -m) && \
    if [ "$ARCH" = "aarch64" ]; then ARCH="arm64"; fi && \
    if [ "$ARCH" = "x86_64" ]; then ARCH="amd64"; fi && \
    curl -fsSL --retry 5 --retry-all-errors -o /tmp/asdf.tar.gz https://github.com/asdf-vm/asdf/releases/download/${ASDF_VERSION}/asdf-${ASDF_VERSION}-linux-${ARCH}.tar.gz && \
    mkdir -p $ASDF_DIR && \
    tar -xzf /tmp/asdf.tar.gz -C $ASDF_DIR && \
    rm /tmp/asdf.tar.gz

COPY infra/asdf-install.sh /usr/local/bin/asdf-install

# Create app directory
WORKDIR /app

COPY .tool-versions ./

# Install asdf plugins and tools
RUN cat .tool-versions | cut -d' ' -f1 | grep "^[^\#]" | xargs -i asdf plugin add  {} && \
    asdf-install && \
    asdf reshim && \
    echo "Final versions installed:" && \
    node -v && \
    pnpm -v

# verify that pnpm store path
RUN STORE_PATH="/root/.local/share/pnpm/store" && \
    if [ "${STORE_PATH#/root/.local/share/pnpm/store}" = "${STORE_PATH}" ]; then \
        echo "pnpm store path mismatch: ${STORE_PATH}"; \
        exit 1; \
    fi && \
    echo "pnpm store path matches: ${STORE_PATH}"

# Builder for API
FROM base-builder AS api-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=api... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=api

# Builder for UI
FROM base-builder AS ui-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=ui... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=ui

# Builder for Admin (enterprise edition)
FROM base-builder AS admin-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
COPY --parents ee/apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=admin... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=admin

# Builder for Builder
FROM base-builder AS builder-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=builder... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=builder

# Builder for Docs
FROM base-builder AS docs-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=docs... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=docs

# Builder for Handler
FROM base-builder AS handler-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=handler... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=handler

# Builder for Internal
FROM base-builder AS internal-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=internal... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=internal

# Builder for Worker
FROM base-builder AS worker-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=worker... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=worker

# Builder for DB Service
FROM base-builder AS db-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=db... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=db

# Builder for Broker Service
FROM base-builder AS broker-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=broker... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=broker

# Builder for Sandbox Control Plane
FROM base-builder AS sandbox-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=sandbox... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=sandbox

FROM debian:12-slim AS runtime

# Install base runtime dependencies
RUN apt-get update && apt-get install -y --no-install-recommends bash && rm -rf /var/lib/apt/lists/*

# copy asdf, nodejs, pnpm, and tini from base-builder stage
COPY --from=base-builder /root/.asdf /root/.asdf
COPY --from=base-builder /usr/bin/tini /tini
COPY --from=base-builder /usr/local/bin/asdf-install /usr/local/bin/asdf-install
COPY --from=base-builder /app/.tool-versions ./.tool-versions
ENV ASDF_DIR=/root/.asdf
ENV ASDF_DATA_DIR=${ASDF_DIR}

# Set working directory and configure PATH to include tool directories
WORKDIR /app

# Configure PATH to use asdf shims
ENV PATH="${ASDF_DIR}:${ASDF_DIR}/shims:$PATH"

ENTRYPOINT ["/tini", "--"]

ARG APP_VERSION
ENV APP_VERSION=$APP_VERSION

# API preparation stage
FROM api-builder AS api-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=api --prod deploy --legacy /app/api-dist

# API runtime stage
FROM runtime AS api
WORKDIR /app
COPY --from=api-prep /app/api-dist ./
# copy migrations files for API service to run migrations at runtime
COPY --from=api-builder /app/packages/db/migrations ./migrations
# project templates for "Create new repository" (apps/api/src/lib/templates.ts)
COPY --from=api-builder /app/templates ./templates
COPY --from=base-builder /app/.tool-versions ./
EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV TELEMETRY_ACTIVE=true
CMD ["node", "--no-warnings", "--enable-source-maps", "dist/serve.js"]

# UI runtime stage
FROM runtime AS ui
WORKDIR /app
COPY --from=base-builder /app/.tool-versions ./

# Copy the ENTIRE standalone output - this is self-contained
COPY --from=ui-builder /app/apps/ui/.next/standalone/ ./

EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"

# Set working directory to where server.js is located in Docker build
WORKDIR /app/apps/ui
CMD ["node", "server.js"]

# Admin runtime stage
FROM runtime AS admin
WORKDIR /app
COPY --from=base-builder /app/.tool-versions ./

# Copy the ENTIRE standalone output - this is self-contained
COPY --from=admin-builder /app/ee/apps/admin/.next/standalone/ ./

EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"

# Set working directory to where server.js is located in Docker build
WORKDIR /app/ee/apps/admin
CMD ["node", "server.js"]

# Builder preparation stage
FROM builder-builder AS builder-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=builder --prod deploy --legacy /app/builder-dist

# Builder runtime stage
FROM runtime AS builder
# Install git, rsync, and build tools for compiling native Node modules (node-gyp)
# ca-certificates is required for git to verify SSL certificates when fetching from HTTPS URLs
# curl is required for asdf to download tool versions on-demand
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    rsync \
    python3 \
    build-essential \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*
RUN git config --global advice.detachedHead false
WORKDIR /app
COPY --from=builder-prep /app/builder-dist ./
COPY --from=base-builder /app/.tool-versions ./
COPY --from=base-builder /app/.tool-versions /tmp/.tool-versions

# Pre-install common tool versions so user projects don't need to download them
COPY infra/builder-tool-versions /tmp/builder-tool-versions
RUN grep -v '^#' /tmp/builder-tool-versions | grep -v '^$' | while read tool version; do \
    echo "Installing $tool $version..." && \
    asdf-install "$tool" "$version" || echo "Warning: Failed to install $tool $version"; \
    done && \
    asdf reshim && \
    rm /tmp/builder-tool-versions

ENV NODE_ENV=production
CMD ["node", "--no-warnings", "--enable-source-maps", "dist/index.js"]

# Docs runtime stage
FROM runtime AS docs
WORKDIR /app
COPY --from=base-builder /app/.tool-versions ./

# Copy the ENTIRE standalone output - this is self-contained
COPY --from=docs-builder /app/apps/docs/.next/standalone/ ./

EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV HOSTNAME="0.0.0.0"

# Set working directory to where server.js is located in Docker build
WORKDIR /app/apps/docs
CMD ["node", "server.js"]

# Handler preparation stage
FROM handler-builder AS handler-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=handler --prod deploy --legacy /app/handler-dist

RUN sh infra/install-workerd.sh /app/workerd
RUN sh infra/configure-workerd-loader.sh /app/handler-dist/workerd.capnp /app/workerd

# Handler runtime stage
FROM runtime AS handler
RUN apt-get update && apt-get install -y --no-install-recommends dnsutils ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=handler-prep /app/handler-dist ./
COPY --from=handler-prep /app/workerd /usr/local/bin/workerd
COPY --from=base-builder /app/.tool-versions ./
ENV NODE_ENV=production
ENV WORKERD_BIN=/usr/local/bin/workerd
EXPOSE 8080
COPY --chmod=755 infra/handler-entrypoint.sh /app/handler-entrypoint.sh
COPY --chmod=755 infra/handler-listen.pl /app/handler-listen.pl
COPY --chmod=755 infra/configure-workerd-loader.sh /app/configure-workerd-loader.sh
COPY infra/handler-output.sh infra/handler-output.sed /app/
CMD ["/app/handler-entrypoint.sh"]

# Internal preparation stage
FROM internal-builder AS internal-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=internal --prod deploy --legacy /app/internal-dist

# Internal runtime stage
FROM runtime AS internal
WORKDIR /app
COPY --from=internal-prep /app/internal-dist ./
COPY --from=base-builder /app/.tool-versions ./
ENV PORT=80
ENV HOST=0.0.0.0
ENV NODE_ENV=production
ENV TELEMETRY_ACTIVE=true
CMD ["node", "--no-warnings", "--enable-source-maps", "dist/serve.js"]

# Worker preparation stage
FROM worker-builder AS worker-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=worker --prod deploy --legacy /app/worker-dist

# Worker runtime stage
FROM runtime AS worker
WORKDIR /app
COPY --from=worker-prep /app/worker-dist ./
COPY --from=base-builder /app/.tool-versions ./
ENV NODE_ENV=production
CMD ["node", "--no-warnings", "--enable-source-maps", "dist/index.js"]

# DB Service preparation stage
FROM db-builder AS db-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=db --prod deploy --legacy /app/db-dist

# DB Service runtime stage
FROM runtime AS db
WORKDIR /app
COPY --from=db-prep /app/db-dist ./
COPY --from=base-builder /app/.tool-versions ./
ENV PORT=80
ENV HOST=0.0.0.0
ENV NODE_ENV=production
ENV TELEMETRY_ACTIVE=true
CMD ["node", "--no-warnings", "--enable-source-maps", "dist/serve.js"]

# Broker Service preparation stage
FROM broker-builder AS broker-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=broker --prod deploy --legacy /app/broker-dist
# pnpm also installs optional peers (Next.js, drizzle-kit) and the packages of the
# workspace root (workerd). The broker loads none of them, and a deploy waits for
# the image to be pulled.
RUN node infra/prune-optional-peers.mts /app/broker-dist

# Broker Service runtime stage
FROM runtime AS broker
WORKDIR /app
COPY --from=broker-prep /app/broker-dist ./
COPY --from=base-builder /app/.tool-versions ./
ENV PORT=80
ENV HOST=0.0.0.0
ENV NODE_ENV=production
ENV TELEMETRY_ACTIVE=true
CMD ["node", "--no-warnings", "--enable-source-maps", "dist/serve.js"]

# Sandbox Control Plane preparation stage
FROM sandbox-builder AS sandbox-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=sandbox --prod deploy --legacy /app/sandbox-dist
# As for the broker: optional peers and the packages of the workspace root.
RUN node infra/prune-optional-peers.mts /app/sandbox-dist

# Sandbox Control Plane runtime stage
FROM runtime AS sandbox
COPY infra/builder-tool-versions /infra/builder-tool-versions
COPY infra/sandbox/build-tools.sh /infra/sandbox/build-tools.sh
COPY infra/sandbox/install-empryo.sh /infra/sandbox/install-empryo.sh
COPY .tool-versions /.tool-versions
# The sandbox shells out to the docker CLI against the host's mounted
# /var/run/docker.sock, so it needs the docker *client* binary (not the daemon).
# wget is also kept so the compose healthcheck (wget --spider) works.
RUN apt-get update && apt-get install -y --no-install-recommends wget ca-certificates && \
    ARCH=$(uname -m) && \
    wget -q --tries=5 --waitretry=5 --retry-connrefused --retry-on-http-error=429,500,502,503,504 https://download.docker.com/linux/static/stable/${ARCH}/docker-27.5.1.tgz -O /tmp/docker.tgz && \
    tar -xzf /tmp/docker.tgz -C /tmp docker/docker && \
    mv /tmp/docker/docker /usr/local/bin/docker && \
    rm -rf /tmp/docker /tmp/docker.tgz && \
    rm -rf /var/lib/apt/lists/*
# No WORKDIR: the runtime stage sets it, and a second one only adds an empty layer.
COPY --from=sandbox-prep /app/sandbox-dist ./
COPY --from=base-builder /app/.tool-versions ./
EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV TELEMETRY_ACTIVE=true
CMD ["node", "--no-warnings", "--enable-source-maps", "dist/serve.js"]
