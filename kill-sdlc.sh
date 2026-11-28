#!/usr/bin/env bash
# Stops all local SDLC-AI processes idempotently:
#   API + Web process trees, lingering port listeners, managed sandbox containers & ephemeral volumes,
#   and Postgres (unless --keep-db is passed).
# Usage:
#   ./kill-sdlc.sh [--keep-db] [--wipe-db]
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_DIR="$ROOT_DIR/.sdlc-run"
API_PID_FILE="$RUN_DIR/api.pid"
WEB_PID_FILE="$RUN_DIR/web.pid"
PORT_FILE="$RUN_DIR/api.port"
WEB_PORT_FILE="$RUN_DIR/web.port"

KEEP_DB="false"
WIPE_DB="false"

usage() {
  cat <<'EOF'
Usage: ./kill-sdlc.sh [options]
  --keep-db   Stop API/Web and managed sandboxes, leave Postgres container running
  --wipe-db   Run docker compose down -v (WARNING: deletes Postgres pgdata volume)
  -h, --help  Show this help
EOF
}

for arg in "$@"; do
  case "$arg" in
    --keep-db) KEEP_DB="true" ;;
    --wipe-db) WIPE_DB="true" ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "Unknown option: $arg" >&2
      usage >&2
      exit 1
      ;;
  esac
done

read_dotenv_val() {
  local key="$1"
  local file="$ROOT_DIR/.env"
  if [ ! -f "$file" ]; then return 0; fi
  local line
  line="$(grep -E "^${key}=" "$file" | tail -n 1 || true)"
  if [ -n "$line" ]; then
    printf '%s' "${line#*=}" | tr -d "\"'"
  fi
}

PORT="${PORT:-$(cat "$PORT_FILE" 2>/dev/null || true)}"
PORT="${PORT:-$(read_dotenv_val PORT)}"
PORT="${PORT:-3998}"

WEB_PORT="${WEB_PORT:-$(cat "$WEB_PORT_FILE" 2>/dev/null || true)}"
WEB_PORT="${WEB_PORT:-$(read_dotenv_val WEB_PORT)}"
WEB_PORT="${WEB_PORT:-3999}"

kill_tree() {
  local pid="$1"
  local sig="$2"
  local children
  children="$(pgrep -P "$pid" 2>/dev/null || true)"
  for child in $children; do
    kill_tree "$child" "$sig"
  done
  kill "-$sig" "$pid" >/dev/null 2>&1 || true
}

stop_pid_file() {
  local label="$1"
  local pid_file="$2"
  if [ ! -f "$pid_file" ]; then return 0; fi
  local pid
  pid="$(cat "$pid_file" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" >/dev/null 2>&1; then
    echo "==> Stopping $label (pid $pid)"
    kill_tree "$pid" TERM
    for _ in $(seq 1 15); do
      kill -0 "$pid" >/dev/null 2>&1 || break
      sleep 0.2
    done
    if kill -0 "$pid" >/dev/null 2>&1; then
      kill_tree "$pid" KILL
    fi
  fi
  rm -f "$pid_file"
}

stop_port_listener() {
  local port="$1"
  local pids
  pids="$(lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
  if [ -z "$pids" ]; then return 0; fi
  echo "==> Stopping process(es) listening on port $port ($pids)"
  for pid in $pids; do
    kill_tree "$pid" TERM
  done
  sleep 0.5
  pids="$(lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)"
  for pid in $pids; do
    kill_tree "$pid" KILL
  done
}

stop_pid_file "API server" "$API_PID_FILE"
stop_pid_file "Web UI" "$WEB_PID_FILE"
stop_port_listener "$PORT"
stop_port_listener "$WEB_PORT"
rm -f "$PORT_FILE" "$WEB_PORT_FILE"

if docker info >/dev/null 2>&1; then
  MANAGED_CONTAINERS="$(docker ps -aq --filter label=sdlc.managed=true || true)"
  if [ -n "$MANAGED_CONTAINERS" ]; then
    echo "==> Removing managed sandbox/sidecar containers"
    # shellcheck disable=SC2086
    docker rm -f $MANAGED_CONTAINERS >/dev/null 2>&1 || true
  fi

  EPHEMERAL_VOLUMES="$(docker volume ls -q --filter label=sdlc.managed=true --filter label=sdlc.ephemeral=true || true)"
  if [ -n "$EPHEMERAL_VOLUMES" ]; then
    echo "==> Removing ephemeral sdlc-rt runtime volumes"
    # shellcheck disable=SC2086
    docker volume rm -f $EPHEMERAL_VOLUMES >/dev/null 2>&1 || true
  fi

  if [ "$WIPE_DB" = "true" ]; then
    echo "==> Stopping Postgres and wiping pgdata volume"
    (cd "$ROOT_DIR" && docker compose down -v)
  elif [ "$KEEP_DB" != "true" ]; then
    echo "==> Stopping Postgres container (data volume preserved)"
    (cd "$ROOT_DIR" && docker compose stop postgres >/dev/null 2>&1 || true)
  fi
else
  echo "==> Docker daemon not reachable; skipped container and Postgres cleanup"
fi

echo "SDLC-AI stopped cleanly."
