#!/bin/sh
# Runs workerd with its output going through handler-output.sed.
#
#   handler-output.sh <workerd> serve …
#
# workerd replaces this shell, so it gets the signals sent to it. Its stderr,
# where a crash ends up, stays as it is.
set -eu

filter="$(dirname "$0")/handler-output.sed"
directory=$(mktemp -d)
mkfifo "$directory/output"

(
	# The filter ends with the output, not with the signal that stops workerd.
	trap '' INT TERM HUP
	# Keeps the pipe open if the filter has to start again: a write to a pipe
	# that nobody reads would fail in workerd.
	exec 3<"$directory/output"
	rm -r "$directory"
	until LC_ALL=C stdbuf -oL sed -E -f "$filter" <&3; do
		echo "ERROR: the filter of the handler's output stopped, starting it again" >&2
		sleep 1
	done
) &

exec "$@" >"$directory/output"
