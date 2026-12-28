#!/bin/sh
# Installs Ploy's workerd build to $1: upstream release + CPU limits for
# dynamic workers (requests and startup) + real cpuTime/wallTime and request/
# response body sizes in tail events + a memory budget for the Worker Loader
# cache (configure-workerd-loader.sh).
# Release notes: https://github.com/steebchen/workerd/blob/ploy/main/PLOY.md
# Keep the npm `workerd` version in apps/handler/package.json on the same
# upstream release so local runs match production.
#
# CI installs this build and sets WORKERD_BIN so the handler's `pnpm start`
# (ci.yml smoke boot, e2e.yml shards) runs the same binary as the images.
# A PR that bumps WORKERD_RELEASE must link the fork's CI run for the tag.
set -eu

WORKERD_RELEASE=v1.20261012.1-ploy.11
WORKERD_SHA256_LINUX_64=79e0c210bad3f6ef7dda82949e6a7ccefa9d9c33091a7ad77fd17dc41a312b9e
WORKERD_SHA256_LINUX_ARM64=07ca8510e5fca0a95671e64929c8189b26de2e67e68721fe91c94d9a9cd2472a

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
