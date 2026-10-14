#!/bin/sh
# Installs Ploy's workerd build to $1: upstream release + CPU limits for
# dynamic workers (requests and startup) + real cpuTime/wallTime in tail events
# + a memory budget for the Worker Loader cache (configure-workerd-loader.sh).
# Release notes: https://github.com/steebchen/workerd/blob/ploy/main/PLOY.md
# Keep the npm `workerd` version in apps/handler/package.json on the same
# upstream release so local runs match production.
set -eu

WORKERD_RELEASE=v1.20261012.1-ploy.7
WORKERD_SHA256_LINUX_64=03bbd6b1f3c856605ff3e3cf27e8f0e14b83d73d3d92d72141e7a4b0fd39ab07
WORKERD_SHA256_LINUX_ARM64=5773c1e961cba5f3a63aef3103dafb94b2b4e0e0bad9e75580c1357e377f9aea

target=$1
case "$(uname -m)" in
	x86_64) asset=linux-64 sha=$WORKERD_SHA256_LINUX_64 ;;
	aarch64) asset=linux-arm64 sha=$WORKERD_SHA256_LINUX_ARM64 ;;
	*)
		echo "unsupported architecture $(uname -m)" >&2
		exit 1
		;;
esac

curl -fsSL --retry 5 --retry-all-errors -o /tmp/workerd.gz \
	"https://github.com/steebchen/workerd/releases/download/${WORKERD_RELEASE}/workerd-${asset}.gz"
echo "${sha}  /tmp/workerd.gz" | sha256sum -c -
gunzip -c /tmp/workerd.gz >"$target"
rm /tmp/workerd.gz
chmod 755 "$target"
"$target" --version
