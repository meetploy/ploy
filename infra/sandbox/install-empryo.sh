#!/usr/bin/env bash
set -euo pipefail

# Pins verified against the signed manifest at:
# https://dl.empryo.com/v4.3.1/SHA256SUMS.txt
# The archive checksum also covers its bundled installer.
version=4.3.1
if [[ "$(uname -s)" != Linux ]]; then
	echo "Empryo sandbox installation requires Linux" >&2
	exit 1
fi
case "$(uname -m)" in
	x86_64|amd64)
		# Images must also run on CPUs older than the build machine.
		arch=x64-baseline
		checksum=17c3b90ba2b7197a84e3f2899548358af5a48f8aa13c78a5339ad34e618173ba
		;;
	aarch64|arm64)
		arch=arm64
		checksum=3a349e4c2c5f50ef8c660bb1d3bd100fba50e99b1f55f3132315ec1c79981ec1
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
