#!/usr/bin/env bash
# Usage: asdf-install.sh [tool version]
# Plugin downloads from GitHub release assets fail transiently (5xx, expired
# signed URLs, truncated bodies). asdf keeps a failed download, so drop it
# before retrying.
set -euo pipefail

attempts=${ASDF_INSTALL_ATTEMPTS:-5}
for ((i = 1; ; i++)); do
	asdf install "$@" && exit 0
	status=$?
	if ((i >= attempts)); then
		exit "$status"
	fi
	echo "asdf install $* failed with $status (attempt $i/$attempts), retrying in $((i * 10))s" >&2
	rm -rf "${ASDF_DATA_DIR:?}/downloads"
	sleep $((i * 10))
done
