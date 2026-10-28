#!/bin/sh
# Usage: configure-workerd-loader.sh <workerd.capnp> [bytes]. Caps the memory of
# tenant workers the handler keeps loaded: once the cached workers exceed the
# budget, workerd unloads the least recently used ones, which reload on their
# next request. Only Ploy's workerd build (install-workerd.sh) understands
# maxCachedMemoryBytes, so images apply it here instead of in
# apps/handler/workerd.capnp, which local dev runs on npm workerd.
#
# Images run this at build time for a default, and handler-entrypoint.sh runs it
# again at start-up to apply the pod's own budget, so it replaces any existing
# value. 0 removes the budget.
set -eu

config=$1
bytes=${2:-1073741824}

case "$bytes" in
	'' | *[!0-9]*)
		echo "invalid byte count: $bytes" >&2
		exit 1
		;;
esac

sed -i "s/(name = \"loader\", workerLoader = ([^)]*))/(name = \"loader\", workerLoader = (maxCachedMemoryBytes = $bytes))/" "$config"
if ! grep -q "workerLoader = (maxCachedMemoryBytes = $bytes)" "$config"; then
	echo "loader binding not found in $config" >&2
	exit 1
fi
