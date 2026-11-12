#!/bin/bash
# Moves Docker's storage to the runner's larger temporary disk. Building every
# split image in one job does not fit on the root disk. Run it before
# docker/setup-buildx-action, whose builder volume lives in the data root.
set -euo pipefail

if ! mountpoint -q /mnt; then
  echo "/mnt is not a separate disk; keeping Docker on /"
  exit 0
fi

config=/etc/docker/daemon.json
current=$(sudo cat "$config" 2>/dev/null || echo '{}')

sudo systemctl stop docker.socket docker
sudo mkdir -p /mnt/docker
jq '. + {"data-root": "/mnt/docker"}' <<< "$current" | sudo tee "$config" > /dev/null
sudo systemctl start docker

docker info --format 'Docker root: {{.DockerRootDir}}'
df -h / /mnt
