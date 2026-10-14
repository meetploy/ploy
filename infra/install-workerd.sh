#!/bin/sh
# Installs Ploy's workerd build to $1: upstream release + CPU limits for
# dynamic workers (requests and startup) + real cpuTime/wallTime in tail events
# + a memory budget for the Worker Loader cache (configure-workerd-loader.sh).
# Release notes: https://github.com/steebchen/workerd/blob/ploy/main/PLOY.md
# Keep the npm `workerd` version in apps/handler/package.json on the same
# upstream release so local runs match production.
set -eu

WORKERD_RELEASE=v1.20261012.1-ploy.8
WORKERD_SHA256_LINUX_64=bc809cbc2c9b8c416e4e06e72ada91c33ac2c69de23a21139bfcbdbc6e63b0e2
WORKERD_SHA256_LINUX_ARM64=b2722c38514732ac6cd1d92e978f11d16a4f2d7aef9a077818c5589d5045399b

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
