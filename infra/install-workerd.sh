#!/bin/sh
# Installs Ploy's workerd build (upstream release + CPU limits for dynamic
# workers) to $1. Release notes: https://github.com/steebchen/workerd/blob/ploy/main/PLOY.md
# Keep the npm `workerd` version in apps/handler/package.json on the same
# upstream release so local runs match production.
set -eu

WORKERD_RELEASE=v1.20261012.1-ploy.3
WORKERD_SHA256_LINUX_64=8e837543ee2662300ff57ddf0d51235abddabb1c023eca9d2840f150fc781218
WORKERD_SHA256_LINUX_ARM64=790eef1294598a8241ce1ebe075eaf29c5d1ba0e3447c773d5b66cf63ff88651

target=$1
case "$(uname -m)" in
	x86_64) asset=linux-64 sha=$WORKERD_SHA256_LINUX_64 ;;
	aarch64) asset=linux-arm64 sha=$WORKERD_SHA256_LINUX_ARM64 ;;
	*)
		echo "unsupported architecture $(uname -m)" >&2
		exit 1
		;;
esac

curl -fsSL --retry 5 -o /tmp/workerd.gz \
	"https://github.com/steebchen/workerd/releases/download/${WORKERD_RELEASE}/workerd-${asset}.gz"
echo "${sha}  /tmp/workerd.gz" | sha256sum -c -
gunzip -c /tmp/workerd.gz >"$target"
rm /tmp/workerd.gz
chmod 755 "$target"
"$target" --version
