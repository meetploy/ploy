# syntax=docker/dockerfile:1-labs
FROM debian:12-slim

# Install base dependencies and runtime requirements
# Add PostgreSQL 17 official repository
# Python3 is required for node-gyp to compile native modules (e.g., better-sqlite3)
RUN apt-get update && apt-get install -y --no-install-recommends \
    pkg-config \
    wget \
    ca-certificates \
    gnupg \
    lsb-release \
    build-essential \
    curl \
    bash \
    tar \
    xz-utils \
    supervisor \
    tini \
    gosu \
    dpkg-dev \
    gcc \
    g++ \
    libc6-dev \
    libssl-dev \
    make \
    wget \
    git \
    cmake \
    unzip \
    gpg \
    gpg-agent \
    python3 \
    python3-pip \
    && wget --quiet --tries=5 --waitretry=5 --retry-connrefused --retry-on-http-error=429,500,502,503,504 -O - https://www.postgresql.org/media/keys/ACCC4CF8.asc | apt-key add - \
    && echo "deb http://apt.postgresql.org/pub/repos/apt/ $(lsb_release -cs)-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends \
    postgresql-17 \
    postgresql-contrib-17 \
    postgresql-client-17 \
    && cd /usr/src \
    && curl -fsSL --retry 5 --retry-all-errors -o redis-stable.tar.gz https://github.com/redis/redis/archive/refs/tags/8.2.1.tar.gz \
    && tar xf redis-stable.tar.gz \
    && cd redis-8.2.1 \
    && export BUILD_TLS=yes \
    && make -j "$(nproc)" all \
    && make install \
    && cd / \
    && rm -rf /usr/src/redis* \
    && adduser --system --group --no-create-home redis \
    && \
    ARCH=$(uname -m) && \
    if [ "$ARCH" = "aarch64" ]; then ARCH="arm64"; fi && \
    if [ "$ARCH" = "x86_64" ]; then ARCH="amd64"; fi && \
    ASDF_VERSION=v0.18.0 && \
    ASDF_DIR=/root/.asdf && \
    curl -fsSL --retry 5 --retry-all-errors -o /tmp/asdf.tar.gz https://github.com/asdf-vm/asdf/releases/download/${ASDF_VERSION}/asdf-${ASDF_VERSION}-linux-${ARCH}.tar.gz && \
    mkdir -p $ASDF_DIR && \
    tar -xzf /tmp/asdf.tar.gz -C $ASDF_DIR && \
    rm /tmp/asdf.tar.gz \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Set asdf environment variables
ENV ASDF_VERSION=v0.18.0
ENV ASDF_DIR=/root/.asdf
ENV ASDF_DATA_DIR=${ASDF_DIR}
ENV PATH="${ASDF_DIR}:${ASDF_DATA_DIR}/shims:$PATH"

COPY infra/asdf-install.sh /usr/local/bin/asdf-install

WORKDIR /app

COPY .tool-versions ./

# Install asdf plugins and tools
RUN cat .tool-versions | cut -d' ' -f1 | grep "^[^\#]" | xargs -i asdf plugin add  {} && \
    asdf-install && \
    asdf reshim && \
    echo "Final versions installed:" && \
    node -v && \
    pnpm -v

# Install additional package managers for worker runtime to support multiple lockfile types
# This ensures the worker can build projects using npm, yarn, or pnpm
RUN npm install -g yarn && \
    echo "Verifying package managers:" && \
    npm -v && \
    yarn -v && \
    pnpm -v

# Copy package files
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json ./
COPY --parents packages/*/package.json .
COPY --parents apps/*/package.json .
COPY --parents ee/apps/*/package.json .

RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

# Copy source code
COPY . .

# Install all dependencies, build, then prune to production only
# Exclude examples from build as they are not needed for production and their dependencies aren't installed
RUN --mount=type=cache,target=/app/.turbo pnpm turbo run build --filter='!./examples/*'

# Ploy's workerd build: enforces per-request CPU limits for deployments.
RUN sh infra/install-workerd.sh /usr/local/bin/workerd
RUN sh infra/configure-workerd-loader.sh apps/handler/workerd.capnp /usr/local/bin/workerd

# Clean up build dependencies to reduce image size
RUN apt-get remove -y build-essential wget gnupg lsb-release dpkg-dev gcc g++ libc6-dev libssl-dev make cmake python3-pip \
    && apt-get autoremove -y \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Copy database init scripts
COPY packages/db/init/ /docker-entrypoint-initdb.d/

# Copy migrations to the API directory where they're expected
RUN cp -r /app/packages/db/migrations /app/apps/api/migrations

# Create directories with correct ownership
RUN mkdir -p /var/log/supervisor /var/log/postgresql /run/postgresql && \
    mkdir -p /var/lib/postgresql/data && \
    chown -R postgres:postgres /var/lib/postgresql && \
    chmod 755 /var/lib/postgresql && \
    chmod 700 /var/lib/postgresql/data && \
    touch /var/log/postgresql.log && \
    chown postgres:postgres /var/log/postgresql.log && \
    chown postgres:postgres /run/postgresql && \
    mkdir -p /var/lib/redis && \
    chown redis:redis /var/lib/redis && \
    chmod 755 /var/lib/redis

# Configure Supervisor
COPY infra/supervisord.conf /etc/supervisor/conf.d/supervisord.conf

# Create startup script
COPY infra/start.sh /start.sh
RUN chmod +x /start.sh

# Expose ports
EXPOSE 3002 3003 3005 3006 4001 4002 5432 6379 8080

# Set environment variables
ENV NODE_ENV=production
ENV POSTGRES_USER=postgres
ENV POSTGRES_PASSWORD=ploy
ENV POSTGRES_DB=ploy
ENV DATABASE_URL=postgres://postgres:ploy@localhost:5432/ploy
ENV REDIS_HOST=localhost
ENV REDIS_PORT=6379
ENV TELEMETRY_ACTIVE=true
ENV RUN_MIGRATIONS=true
ENV INTERNAL_URL=http://localhost:4003
ENV S3_URL=localhost:9000
ENV DB_URL=http://localhost:4004
ENV PRIMARY_HANDLER_URL=localhost:8081
ENV BROKER_URL=http://localhost:4005

# Use tini as init system
ENTRYPOINT ["/usr/bin/tini", "--"]

ARG APP_VERSION
ENV APP_VERSION=$APP_VERSION

# Start all services
CMD ["/start.sh"]
