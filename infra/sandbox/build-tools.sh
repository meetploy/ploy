#!/usr/bin/env bash
set -euo pipefail
export ASDF_DATA_DIR="${ASDF_DATA_DIR:-/home/user/.asdf}"
export PATH="$ASDF_DATA_DIR/bin:$ASDF_DATA_DIR/shims:$PATH"
defaults=${2:?Usage: build-tools.sh cache-versions default-versions}
export ASDF_NODEJS_VERSION="$(awk '$1 == "nodejs" { print $2; exit }' "$defaults")"
test -n "$ASDF_NODEJS_VERSION"
arch=$(uname -m)
case "$arch" in aarch64) arch=arm64;; x86_64) arch=amd64;; esac
mkdir -p "$ASDF_DATA_DIR/bin"
archive=$(mktemp)
curl -fsSL --retry 5 --retry-all-errors -o "$archive" "https://github.com/asdf-vm/asdf/releases/download/v0.18.0/asdf-v0.18.0-linux-${arch}.tar.gz"
tar -xzf "$archive" -C "$ASDF_DATA_DIR/bin"
rm -f "$archive"
# This script runs standalone in Boat templates, so it cannot share
# infra/asdf-install.sh. Release downloads fail transiently and asdf keeps a
# failed download, so drop it before retrying.
install_tool() {
 local i
 for ((i = 1; ; i++)); do
  asdf install "$1" "$2" && return 0
  ((i < 5)) || return 1
  echo "asdf install $1 $2 failed (attempt $i/5), retrying in $((i * 10))s" >&2
  rm -rf "$ASDF_DATA_DIR/downloads/$1/$2"
  sleep $((i * 10))
 done
}
# npm is supplied by each Node.js installation.
for tool in nodejs pnpm yarn; do asdf plugin add "$tool"; done
# Package-manager plugins run Node during installation. Install every Node
# version, including the selected default, before invoking those plugins.
for tool in nodejs pnpm yarn; do
 while read -r version; do
  install_tool "$tool" "$version"
 done < <(awk -v tool="$tool" '$1 == tool && !seen[$2]++ { print $2 }' "$1" "$defaults")
done
asdf reshim
