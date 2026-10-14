#!/bin/sh
set -eu

resolve() {
	u="${1#http://}"
	u="${u#https://}"
	h="${u%%:*}"
	p="${u##*:}"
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

# Bypass pnpm's shell launcher so tini delivers SIGTERM to the draining server.
# The image sets WORKERD_BIN to Ploy's workerd build, which enforces per-request
# CPU limits; the npm binary is the fallback for other images.
exec "${WORKERD_BIN:-/app/node_modules/workerd/bin/workerd}" serve --experimental workerd.capnp \
	--external-addr "internal=$INTERNAL_ADDR" \
	--external-addr "s3=$S3_ADDR" \
	--external-addr "db=$DB_ADDR" \
	--external-addr "primary=$PRIMARY_ADDR" \
	--external-addr "broker=$BROKER_ADDR" \
	--external-addr "sandbox=$SANDBOX_ADDR" \
	--external-addr "diagnostics=$DIAGNOSTICS_ADDR"
