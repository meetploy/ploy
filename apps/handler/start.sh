#!/bin/sh
# Resolve a URL to IP:PORT for workerd.
# workerd cannot resolve K8s cluster DNS names (*.svc.cluster.local), so we
# pre-resolve every URL using getent before starting workerd.
# Retries up to 30s to handle the case where DNS is not yet ready at pod startup.
resolve() {
  local raw="$1"
  local fallback="$2"

  # If empty, use the fallback directly (no resolution needed)
  if [ -z "$raw" ]; then
    echo "$fallback"
    return
  fi

  # Strip http(s):// scheme
  local u="${raw#http://}"
  u="${u#https://}"

  # Split into host and port
  local h="${u%%:*}"
  local p="${u##*:}"
  # If no colon was present, there is no port
  if [ "$h" = "$p" ]; then
    p=""
  fi

  # If it already looks like an IP, skip getent
  if echo "$h" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
    echo "$u"
    return
  fi

  # Retry DNS resolution up to ~30 seconds
  if command -v getent >/dev/null 2>&1; then
    local attempt=0
    while [ $attempt -lt 10 ]; do
      local ip
      ip=$(getent ahostsv4 "$h" 2>/dev/null | head -n1 | awk '{print $1}')
      if [ -n "$ip" ]; then
        if [ -n "$p" ]; then
          echo "$ip:$p"
        else
          echo "$ip"
        fi
        return
      fi
      attempt=$((attempt + 1))
      echo "DNS resolution for $h failed (attempt $attempt/10), retrying in 3s..." >&2
      sleep 3
    done
    echo "WARNING: could not resolve $h after 10 attempts, passing hostname to workerd" >&2
  fi

  # Last resort: pass the hostname as-is (workerd will likely fail, but at least we tried)
  echo "$u"
}

INTERNAL_ADDR=$(resolve "$INTERNAL_URL" "localhost:4003")
S3_ADDR="${S3_URL:-localhost:9000}"
DB_ADDR=$(resolve "$DB_URL" "localhost:4004")
PRIMARY_ADDR="${PRIMARY_HANDLER_URL:-localhost:8080}"
BROKER_ADDR=$(resolve "$BROKER_URL" "localhost:4005")

echo "Resolved: internal=$INTERNAL_ADDR db=$DB_ADDR broker=$BROKER_ADDR"

WORKERD_BIN="workerd"
if [ -x "node_modules/.bin/workerd" ]; then
  WORKERD_BIN="node_modules/.bin/workerd"
fi

exec "$WORKERD_BIN" serve --experimental \
  --external-addr "internal=${INTERNAL_ADDR}" \
  --external-addr "s3=${S3_ADDR}" \
  --external-addr "db=${DB_ADDR}" \
  --external-addr "primary=${PRIMARY_ADDR}" \
  --external-addr "broker=${BROKER_ADDR}" \
  workerd.capnp
