#!/bin/sh
# Installs Ploy's workerd build (upstream release + CPU limits for dynamic workers
# and real cpuTime/wallTime in tail events) to $1. Release notes: https://github.com/steebchen/workerd/blob/ploy/main/PLOY.md
# Keep the npm `workerd` version in apps/handler/package.json on the same
# upstream release so local runs match production.
set -eu

WORKERD_RELEASE=v1.20261012.1-ploy.6
WORKERD_SHA256_LINUX_64=a6c9c5b42e483017f72282dd9e2975bccf71359e42d5f79ebcbd2e28b54de360
WORKERD_SHA256_LINUX_ARM64=660ce4ea360746a6b30e594966bd919a056b917b753439e4291e457057180e20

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
