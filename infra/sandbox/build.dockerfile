FROM debian:12-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash git rsync python3 build-essential ca-certificates curl xz-utils unzip gpg gpg-agent procps \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 1000 --shell /bin/bash user \
 && mkdir -p /sandbox /var/run/ploy /var/run/ploy-proc \
 && chown user:user /sandbox /var/run/ploy /var/run/ploy-proc
ENV ASDF_DATA_DIR=/home/user/.asdf
ENV PATH="/home/user/.asdf/bin:/home/user/.asdf/shims:$PATH"
ARG BUILD_TOOL_VERSIONS=infra/builder-tool-versions
COPY ${BUILD_TOOL_VERSIONS} /tmp/builder-tool-versions
COPY infra/sandbox/build-tools.sh /tmp/build-tools.sh
COPY --chown=user:user .tool-versions /home/user/.tool-versions
USER user
RUN bash /tmp/build-tools.sh /tmp/builder-tool-versions \
 && cd /home/user && asdf install && asdf reshim
WORKDIR /sandbox
CMD ["sleep", "infinity"]
