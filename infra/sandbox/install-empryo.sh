#!/usr/bin/env bash
set -euo pipefail

# Pins verified against the signed manifest at:
# https://dl.empryo.com/v3.9.3-beta/SHA256SUMS.txt
# The archive checksum also covers its bundled installer.
version=3.9.3-beta
if [[ "$(uname -s)" != Linux ]]; then
	echo "Empryo sandbox installation requires Linux" >&2
	exit 1
fi
case "$(uname -m)" in
	x86_64|amd64)
		# Images must also run on CPUs older than the build machine.
		arch=x64-baseline
		checksum=30da8fa04516da9055b2fc7a0d989dcf8c863c04ee0569cb69889a43ced630c2
		;;
	aarch64|arm64)
		arch=arm64
		checksum=f79064e2d2076a611e9fde5995fffb87d7e09dc5c99e343f6d762fbc00712b6b
		;;
	*)
		echo "Unsupported Empryo sandbox architecture" >&2
		exit 1
		;;
esac

bundle="empryo-${version}-linux-${arch}"
staging=$(mktemp -d)
trap 'rm -rf -- "$staging"' EXIT
curl -fsSL --retry 3 --proto '=https' --tlsv1.2 \
	"https://dl.empryo.com/v${version}/${bundle}.tar.gz" -o "$staging/archive.tar.gz"
echo "$checksum  $staging/archive.tar.gz" | sha256sum -c -
tar -xzf "$staging/archive.tar.gz" -C "$staging"
EMPRYO_QUIET=1 EMPRYO_PLAIN=1 bash "$staging/$bundle/install.sh" --quiet
installed=$("$HOME/.empryo/bin/empryo" --version)
if [[ "$installed" != "empryo $version" ]]; then
	echo "Unexpected Empryo version: $installed" >&2
	exit 1
fi
