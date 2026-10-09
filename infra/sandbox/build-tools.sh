#!/usr/bin/env bash
set -euo pipefail
export ASDF_DATA_DIR="${ASDF_DATA_DIR:-/home/user/.asdf}"
export PATH="$ASDF_DATA_DIR/bin:$ASDF_DATA_DIR/shims:$PATH"
arch=$(uname -m)
case "$arch" in aarch64) arch=arm64;; x86_64) arch=amd64;; esac
mkdir -p "$ASDF_DATA_DIR/bin"
curl -fsSL "https://github.com/asdf-vm/asdf/releases/download/v0.18.0/asdf-v0.18.0-linux-${arch}.tar.gz" | tar -xz -C "$ASDF_DATA_DIR/bin"
# npm is supplied by each Node.js installation.
for tool in nodejs pnpm yarn; do asdf plugin add "$tool"; done
while read -r tool version; do
 case "$tool" in nodejs|pnpm|yarn) asdf install "$tool" "$version";; esac
done < "$1"
asdf reshim
