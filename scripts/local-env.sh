#!/usr/bin/env bash
set -euo pipefail

# Keep local fixtures away from inherited production credentials and .env files.
export PLOY_LOCAL_DB_PORT="${PLOY_LOCAL_DB_PORT:-15433}"
export PLOY_LOCAL_REDIS_PORT="${PLOY_LOCAL_REDIS_PORT:-16380}"
export PLOY_LOCAL_S3_PORT="${PLOY_LOCAL_S3_PORT:-19000}"
export PLOY_LOCAL_S3_CONSOLE_PORT="${PLOY_LOCAL_S3_CONSOLE_PORT:-19001}"
ui_port="${PLOY_LOCAL_UI_PORT:-3002}"
api_port="${PLOY_LOCAL_API_PORT:-4002}"
for port in "$PLOY_LOCAL_DB_PORT" "$PLOY_LOCAL_REDIS_PORT" "$PLOY_LOCAL_S3_PORT" "$PLOY_LOCAL_S3_CONSOLE_PORT" "$ui_port" "$api_port"; do
  if ! [[ "$port" =~ ^[0-9]+$ ]] || (( port < 1024 || port > 65535 )); then
    echo "Local service ports must be numbers between 1024 and 65535" >&2
    exit 1
  fi
done
project="${PLOY_LOCAL_NAME:-ploy-local-test-$(printf '%s' "$PWD" | cksum | cut -d ' ' -f 1)}"
if ! [[ "$project" =~ ^ploy-local-test-[a-z0-9_-]+$ ]]; then
  echo "PLOY_LOCAL_NAME must start with ploy-local-test- and contain only lowercase letters, digits, underscores, or hyphens" >&2
  exit 1
fi
subnet_id="$(printf '%s' "$project" | cksum | cut -d ' ' -f 1)"
export PLOY_LOCAL_SUBNET="${PLOY_LOCAL_SUBNET:-10.247.$((subnet_id % 250 + 1)).0/24}"
compose() {
  if [[ -n "${DOCKER_CONTEXT:-}" ]]; then
    docker_host="$(docker context inspect "$DOCKER_CONTEXT" --format '{{.Endpoints.docker.Host}}')"
  else
    docker_host="${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}"
  fi
  if ! [[ "$docker_host" == unix://* ]]; then
    echo "The local test stack requires a local Docker Unix socket, not a remote Docker endpoint" >&2
    exit 1
  fi
  env -u DOCKER_CONTEXT -u DOCKER_HOST docker --host "$docker_host" compose --env-file /dev/null -p "$project" -f infra/docker-compose.local-test.yml "$@"
}
local_env() {
  env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" \
    NODE_ENV=development HOSTED=false DOTENV_CONFIG_PATH=/dev/null \
    SIGNUP_PAYMENT_REQUIRED="${SIGNUP_PAYMENT_REQUIRED:-false}" \
    DATABASE_URL="postgres://postgres:pw@127.0.0.1:$PLOY_LOCAL_DB_PORT/ploy" \
    REDIS_HOST=127.0.0.1 REDIS_PORT="$PLOY_LOCAL_REDIS_PORT" \
    API_URL="http://localhost:$api_port" API_BACKEND_URL="http://localhost:$api_port" \
    UI_URL="http://localhost:$ui_port" ORIGIN_URLS="http://localhost:$ui_port,http://localhost:$api_port" \
    COOKIE_DOMAIN=localhost PORT="$api_port" \
    AUTH_SECRET=ploy-local-test-auth-secret-at-least-32-characters \
    ENCRYPTION_KEY=0000000000000000000000000000000000000000000000000000000000000000 \
    PLOY_GIT_LOCAL_DIR="$PWD/.local-test/$project/git" PLOY_GIT_LOCAL_URL="http://localhost:$api_port/git" \
    CODE_STORAGE_ENABLED=true DB_STORAGE_MODE=basic \
    S3_BUCKET=ploy S3_ENDPOINT="http://127.0.0.1:$PLOY_LOCAL_S3_PORT" \
    S3_REGION=us-east-1 S3_ACCESS_KEY_ID=minioadmin S3_SECRET_ACCESS_KEY=minioadmin \
    NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1 \
    "$@"
}
fixtures() {
  local_env node apps/api/dist/scripts/local-test.js "$@"
}
case "${1:-}" in
  setup)
    # No down -v, schema push, or reset: migrations preserve existing local data.
    compose up -d --wait postgres redis minio
    compose run --rm minio-init
    local_env pnpm exec turbo run build --cache=local:rw --filter=api --filter=@meetploy/storybook
    local_env pnpm migrate
    local_env pnpm seed
    fixtures seed
    ;;
  dev)
    if [[ -e apps/ui/.env || -e apps/ui/.env.local || -e apps/ui/.env.development || -e apps/ui/.env.development.local ]]; then
      echo "Use a clean worktree without apps/ui/.env* files for the isolated local stack" >&2
      exit 1
    fi
    # concurrently forwards Ctrl-C and kills the sibling if either service exits.
    local_env pnpm exec concurrently --kill-others --success all --names api,ui \
      "node apps/api/dist/scripts/local-test.js serve" \
      "pnpm --filter ui exec next dev --hostname 127.0.0.1 --port $ui_port --turbopack"
    ;;
  invite) fixtures invite ;;
  check)
    fixtures check
    compose run --rm --entrypoint /bin/sh minio-init -c 'mc alias set local http://minio:9000 minioadmin minioadmin >/dev/null && printf "local deployment storage check" | mc pipe local/ploy/local-test/storage-check && test "$(mc cat local/ploy/local-test/storage-check)" = "local deployment storage check" && mc rm local/ploy/local-test/storage-check && echo "PASS: deployment storage upload/download"'
    ;;
  test)
    test_database="postgres://postgres:pw@127.0.0.1:$PLOY_LOCAL_DB_PORT/ploytest"
    local_env env DATABASE_URL="$test_database" pnpm migrate
    local_env env NODE_ENV=test DATABASE_URL="$test_database" pnpm test:unit packages/db/src/seed.spec.ts packages/db/src/seed-environment.spec.ts apps/api/src/auth/config.spec.ts apps/api/src/lib/billing.spec.ts apps/api/src/middleware/activation.spec.ts apps/api/src/routes/user-password.spec.ts packages/source/src/local-git.spec.ts
    ;;
  stop) compose stop ;;
  down) compose down ;;
  *) echo "Usage: pnpm local:<setup|dev|invite|check|test|stop|down>" >&2; exit 1 ;;
esac
