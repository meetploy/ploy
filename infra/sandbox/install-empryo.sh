#!/usr/bin/env bash
set -euo pipefail

# Pins verified against the signed manifest at:
# https://dl.empryo.com/v4.2.2/SHA256SUMS.txt
# The archive checksum also covers its bundled installer.
version=4.2.2
if [[ "$(uname -s)" != Linux ]]; then
	echo "Empryo sandbox installation requires Linux" >&2
	exit 1
fi
case "$(uname -m)" in
	x86_64|amd64)
		# Images must also run on CPUs older than the build machine.
		arch=x64-baseline
		checksum=cb2bd3fb74329ffdcdb029d581b2153cf33778e3da7ba7a58661ac71295696ef
		;;
	aarch64|arm64)
		arch=arm64
		checksum=3156635f6669584041bbf70848a476a145dc05495d276755b35367505013cb8a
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
