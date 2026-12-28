#!/bin/sh
set -eu

resolve() {
	case "$1" in
		https://*) default_port=443 ;;
		*) default_port=80 ;;
	esac
	u="${1#http://}"
	u="${u#https://}"
	u="${u%%/*}"
	h="${u%%:*}"
	# A URL without an explicit port (http://ploy-sandbox) must not turn the
	# host name into the port: workerd then fails every call to that binding.
	case "$u" in
		*:*) p="${u##*:}" ;;
		*) p="$default_port" ;;
	esac
	ip=$(getent ahostsv4 "$h" 2>/dev/null | head -n1 | awk '{print $1}')
	if [ -z "$ip" ]; then
		echo "ERROR: failed to resolve $h" >&2
		return 1
	fi
	printf '%s:%s\n' "$ip" "$p"
}

INTERNAL_ADDR=$(resolve "${INTERNAL_URL:-localhost:4003}")
S3_ADDR=$(resolve "${S3_URL:-localhost:9000}")
DB_ADDR=$(resolve "${DB_URL:-localhost:4004}")
PRIMARY_ADDR=$(resolve "${PRIMARY_HANDLER_URL:-localhost:8081}")
BROKER_ADDR=$(resolve "${BROKER_URL:-localhost:4005}")
SANDBOX_ADDR=$(resolve "${SANDBOX_URL:-localhost:4006}" 2>/dev/null) || SANDBOX_ADDR="127.0.0.1:4006"

DIAGNOSTICS_ADDR=$(resolve "${PLOY_DIAGNOSTICS_URL:-localhost:9191}" 2>/dev/null) || DIAGNOSTICS_ADDR="127.0.0.1:9191"

echo "Resolved: internal=$INTERNAL_ADDR s3=$S3_ADDR db=$DB_ADDR primary=$PRIMARY_ADDR broker=$BROKER_ADDR sandbox=$SANDBOX_ADDR diagnostics=$DIAGNOSTICS_ADDR"

# Worker cache budget. WORKER_CACHE_MEMORY_BYTES sets it outright; otherwise it is
# WORKER_CACHE_MEMORY_PERCENT (default 60) of the container's memory request,
# which the manifest passes as HANDLER_MEMORY_REQUEST_BYTES through the Downward
# API. The rest covers workerd itself, the platform workers, the deployment
# cache, and workers evicted while a request still holds them. The script also
# reads WORKER_MEMORY_BUDGET_BYTES and WORKER_MEMORY_LIMIT_BYTES, which limit each
# single worker, and WORKER_MEMORY_REPORT_SECONDS, which logs the size of all of
# them. With none of these set, what the image was built with stays, and the file
# may be read-only.
cache_bytes=${WORKER_CACHE_MEMORY_BYTES:-}
if [ -z "$cache_bytes" ] && [ -n "${HANDLER_MEMORY_REQUEST_BYTES:-}" ]; then
	percent=${WORKER_CACHE_MEMORY_PERCENT:-60}
	case "$HANDLER_MEMORY_REQUEST_BYTES$percent" in
		*[!0-9]*)
			echo "ERROR: HANDLER_MEMORY_REQUEST_BYTES and WORKER_CACHE_MEMORY_PERCENT must be integers" >&2
			exit 1
			;;
	esac
	if [ "$percent" -lt 1 ] || [ "$percent" -gt 90 ]; then
		echo "ERROR: WORKER_CACHE_MEMORY_PERCENT must be between 1 and 90" >&2
		exit 1
	fi
	cache_bytes=$((HANDLER_MEMORY_REQUEST_BYTES / 100 * percent))
fi
own_values=$cache_bytes${WORKER_MEMORY_BUDGET_BYTES:-}${WORKER_MEMORY_LIMIT_BYTES:-}${WORKER_MEMORY_REPORT_SECONDS:-}
# The npm binary, the fallback below, has none of these settings.
if [ -n "${WORKERD_BIN:-}" ] && [ -n "$own_values" ]; then
	sh /app/configure-workerd-loader.sh workerd.capnp "$WORKERD_BIN" "$cache_bytes"
fi

# Bypass pnpm's shell launcher so tini delivers SIGTERM to the draining server.
# The image sets WORKERD_BIN to Ploy's workerd build, which enforces per-request
# CPU limits; the npm binary is the fallback for other images.
# handler-output.sh keeps requests that must not be recorded out of the output.
# It becomes handler-listen.pl, which becomes workerd, and lets it refuse new
# requests and calls while it stops. In this order, the filter of the output
# does not get the sockets.
directory=$(dirname "$0")
exec sh "$directory/handler-output.sh" \
	perl "$directory/handler-listen.pl" \
	"${HANDLER_HTTP_ADDR:-*:8080}" \
	"${HANDLER_INTERNAL_ADDR:-*:8081}" \
	"${WORKERD_BIN:-/app/node_modules/workerd/bin/workerd}" serve --experimental workerd.capnp \
	--external-addr "internal=$INTERNAL_ADDR" \
	--external-addr "s3=$S3_ADDR" \
	--external-addr "db=$DB_ADDR" \
	--external-addr "primary=$PRIMARY_ADDR" \
	--external-addr "broker=$BROKER_ADDR" \
	--external-addr "sandbox=$SANDBOX_ADDR" \
	--external-addr "diagnostics=$DIAGNOSTICS_ADDR"
