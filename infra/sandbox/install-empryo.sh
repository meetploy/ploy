#!/usr/bin/env bash
set -euo pipefail

# Pins verified against the signed manifest at:
# https://dl.empryo.com/v3.12.7-beta/SHA256SUMS.txt
# The archive checksum also covers its bundled installer.
version=3.12.7-beta
if [[ "$(uname -s)" != Linux ]]; then
	echo "Empryo sandbox installation requires Linux" >&2
	exit 1
fi
case "$(uname -m)" in
	x86_64|amd64)
		# Images must also run on CPUs older than the build machine.
		arch=x64-baseline
		checksum=73709cd6d25cc1af4eaddc0208a9c0b6451cffb793643a698b49d946fa42c4ff
		;;
	aarch64|arm64)
		arch=arm64
		checksum=e2a44fa009441ff4cefb0ef6d48d969d1f580da8e0af534552e10cf5406d0faf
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
