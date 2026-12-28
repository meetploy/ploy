#!/bin/bash
# Tags pushed image digests as :<tag> and :latest, one manifest list per image.
# Expects one downloaded artifact directory per image and platform, named
# <prefix>-<name>-linux-<arch>, each holding files named after the digests.
#
#   tag-image-digests.sh <digests-dir> <prefix> <image-template> <tag>
#   tag-image-digests.sh "$RUNNER_TEMP/digests" split-digests "ghcr.io/org/repo-%s" v1.2.3
set -euo pipefail

digests_dir=$1
prefix=$2
template=$3
tag=$4

cd "$digests_dir"
names=$(find . -mindepth 1 -maxdepth 1 -type d -name "$prefix-*-linux-*" \
  | sed -E "s#^\./$prefix-(.+)-linux-[^/]+\$#\1#" | sort -u)

if [[ -z "$names" ]]; then
  echo "No $prefix-* digest artifacts found" >&2
  exit 1
fi

for name in $names; do
  # shellcheck disable=SC2059
  image=$(printf "$template" "$name")
  refs=()
  for file in "$prefix-$name"-linux-*/*; do
    refs+=("$image@sha256:$(basename "$file")")
  done
  docker buildx imagetools create -t "$image:$tag" -t "$image:latest" "${refs[@]}"
  docker buildx imagetools inspect "$image:$tag"
done
