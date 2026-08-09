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
    wget -q https://github.com/asdf-vm/asdf/releases/download/${ASDF_VERSION}/asdf-${ASDF_VERSION}-linux-${ARCH}.tar.gz -O /tmp/asdf.tar.gz && \
    mkdir -p $ASDF_DIR && \
    tar -xzf /tmp/asdf.tar.gz -C $ASDF_DIR && \
    rm /tmp/asdf.tar.gz

# Create app directory
WORKDIR /app

COPY .tool-versions ./

# Install asdf plugins and tools
RUN cat .tool-versions | cut -d' ' -f1 | grep "^[^\#]" | xargs -i asdf plugin add  {} && \
    asdf install && \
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
    asdf install "$tool" "$version" || echo "Warning: Failed to install $tool $version"; \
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

# Handler runtime stage
FROM runtime AS handler
RUN apt-get update && apt-get install -y --no-install-recommends dnsutils ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=handler-prep /app/handler-dist ./
COPY --from=base-builder /app/.tool-versions ./
ENV NODE_ENV=production
EXPOSE 8080
CMD sh -c 'resolve() { u="${1#http://}"; u="${u#https://}"; h="${u%%:*}"; p="${u##*:}"; ip=$(getent ahostsv4 "$h" 2>/dev/null | head -n1 | awk "{print \$1}"); if [ -z "$ip" ]; then echo "ERROR: failed to resolve $h" >&2; exit 1; fi; echo "$ip:$p"; }; INTERNAL_ADDR=$(resolve "${INTERNAL_URL:-localhost:4003}") && S3_ADDR=$(resolve "${S3_URL:-localhost:9000}") && DB_ADDR=$(resolve "${DB_URL:-localhost:4004}") && PRIMARY_ADDR=$(resolve "${PRIMARY_HANDLER_URL:-localhost:8080}") && BROKER_ADDR=$(resolve "${BROKER_URL:-localhost:4005}") && { SANDBOX_ADDR=$(resolve "${SANDBOX_URL:-localhost:4006}" 2>/dev/null) || SANDBOX_ADDR="127.0.0.1:4006"; } && echo "Resolved: internal=$INTERNAL_ADDR s3=$S3_ADDR db=$DB_ADDR primary=$PRIMARY_ADDR broker=$BROKER_ADDR sandbox=$SANDBOX_ADDR" && exec node_modules/.bin/workerd serve --experimental workerd.capnp --external-addr "internal=$INTERNAL_ADDR" --external-addr "s3=$S3_ADDR" --external-addr "db=$DB_ADDR" --external-addr "primary=$PRIMARY_ADDR" --external-addr "broker=$BROKER_ADDR" --external-addr "sandbox=$SANDBOX_ADDR"'

# Internal preparation stage
FROM internal-builder AS internal-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=internal --prod deploy --legacy /app/internal-dist

# Internal runtime stage
FROM runtime AS internal
WORKDIR /app
COPY --from=internal-prep /app/internal-dist ./
COPY --from=base-builder /app/.tool-versions ./
EXPOSE 80
ENV PORT=80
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
EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV TELEMETRY_ACTIVE=true
CMD ["node", "--no-warnings", "--enable-source-maps", "dist/serve.js"]

# Broker Service preparation stage
FROM broker-builder AS broker-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=broker --prod deploy --legacy /app/broker-dist

# Broker Service runtime stage
FROM runtime AS broker
WORKDIR /app
COPY --from=broker-prep /app/broker-dist ./
COPY --from=base-builder /app/.tool-versions ./
EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV TELEMETRY_ACTIVE=true
CMD ["node", "--no-warnings", "--enable-source-maps", "dist/serve.js"]

# Builder for Backup Service
FROM base-builder AS backup-builder
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/**/package.json .
COPY --parents apps/**/package.json .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=backup... install --frozen-lockfile
COPY . .
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter=backup

# Backup Service preparation stage
FROM backup-builder AS backup-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=backup --prod deploy --legacy /app/backup-dist

# Backup Service runtime stage
FROM runtime AS backup
# Install litestream binary (ca-certificates needed for wget to verify HTTPS)
RUN apt-get update && apt-get install -y --no-install-recommends wget ca-certificates && \
    ARCH=$(uname -m) && \
    if [ "$ARCH" = "aarch64" ]; then ARCH="arm64"; fi && \
    if [ "$ARCH" = "x86_64" ]; then ARCH="amd64"; fi && \
    wget -q https://github.com/benbjohnson/litestream/releases/download/v0.3.13/litestream-v0.3.13-linux-${ARCH}.deb -O /tmp/litestream.deb && \
    dpkg -i /tmp/litestream.deb && \
    rm /tmp/litestream.deb && \
    apt-get remove -y wget && \
    apt-get autoremove -y && \
    rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=backup-prep /app/backup-dist ./
COPY --from=base-builder /app/.tool-versions ./
ENV NODE_ENV=production
ENV LITESTREAM_BINARY=litestream
CMD ["node", "--no-warnings", "--enable-source-maps", "dist/index.js"]

# Sandbox Control Plane preparation stage
FROM sandbox-builder AS sandbox-prep
WORKDIR /app
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm --filter=sandbox --prod deploy --legacy /app/sandbox-dist

# Sandbox Control Plane runtime stage
FROM runtime AS sandbox
# The sandbox shells out to the docker CLI against the host's mounted
# /var/run/docker.sock, so it needs the docker *client* binary (not the daemon).
# wget is also kept so the compose healthcheck (wget --spider) works.
RUN apt-get update && apt-get install -y --no-install-recommends wget ca-certificates && \
    ARCH=$(uname -m) && \
    wget -q https://download.docker.com/linux/static/stable/${ARCH}/docker-27.5.1.tgz -O /tmp/docker.tgz && \
    tar -xzf /tmp/docker.tgz -C /tmp docker/docker && \
    mv /tmp/docker/docker /usr/local/bin/docker && \
    rm -rf /tmp/docker /tmp/docker.tgz && \
    rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=sandbox-prep /app/sandbox-dist ./
COPY --from=base-builder /app/.tool-versions ./
EXPOSE 80
ENV PORT=80
ENV NODE_ENV=production
ENV TELEMETRY_ACTIVE=true
CMD ["node", "--no-warnings", "--enable-source-maps", "dist/serve.js"]
