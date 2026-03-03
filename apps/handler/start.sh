#!/bin/sh
# Resolve URLs to IP:PORT for workerd (which cannot resolve DNS names like K8s cluster DNS).
# Strips http(s):// scheme, resolves hostname to IP via getent, preserves port.
# Falls back to the original value (minus scheme) if resolution fails or getent is unavailable.
resolve() {
  local raw="$1"
  local fallback="$2"
  # If empty, use fallback
  if [ -z "$raw" ]; then
    echo "$fallback"
    return
  fi
  # Strip scheme
  local u="${raw#http://}"
  u="${u#https://}"
  # Split host:port
  local h="${u%%:*}"
  local p="${u##*:}"
  # If no port was found (no colon), use the stripped value as-is
  if [ "$h" = "$p" ]; then
    p=""
  fi
  # Try to resolve hostname to IP
  if command -v getent >/dev/null 2>&1; then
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
  fi
  # Fallback: return stripped value as-is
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
