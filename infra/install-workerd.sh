#!/bin/sh
# Installs Ploy's workerd build (upstream release + CPU limits for dynamic
# workers) to $1. Release notes: https://github.com/steebchen/workerd/blob/ploy/main/PLOY.md
# Keep the npm `workerd` version in apps/handler/package.json on the same
# upstream release so local runs match production.
set -eu

WORKERD_RELEASE=v1.20261012.1-ploy.4
WORKERD_SHA256_LINUX_64=6cd34904fdac6cdacf3656476cf9e4056ed6d4d8ce4e7c83793d94cc6592cb5d
WORKERD_SHA256_LINUX_ARM64=ed4d19583ba5240527ff27d4f63083df02e982620bbc1bf300f6df654cd8f9bb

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
