#!/usr/bin/env bash
# Starts the full local SDLC-AI stack idempotently:
#   Postgres -> idempotent DB migrations (+ optional seed) -> runtime image -> API -> Web UI.
# Usage:
#   ./start-sdlc.sh [--fakes] [--seed] [--rebuild-runtime]
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_DIR="$ROOT_DIR/.sdlc-run"
API_PID_FILE="$RUN_DIR/api.pid"
WEB_PID_FILE="$RUN_DIR/web.pid"
PORT_FILE="$RUN_DIR/api.port"
WEB_PORT_FILE="$RUN_DIR/web.port"
API_LOG="$RUN_DIR/api.log"
WEB_LOG="$RUN_DIR/web.log"

USE_FAKES="${SDLC_FAKES:-}"
RUN_SEED="false"
REBUILD_RUNTIME="false"

usage() {
  cat <<'EOF'
Usage: ./start-sdlc.sh [options]
  --fakes            Start API in fake mode (SDLC_FAKES=true; no Docker sandboxes or LLM keys needed)
  --seed             Run non-destructive pnpm db:seed after migrations (preserves existing projects/tasks)
  --rebuild-runtime  Force rebuild of sdlc-ai-runtime:local init image
  -h, --help         Show this help
EOF
}

for arg in "$@"; do
  case "$arg" in
    --fakes) USE_FAKES="true" ;;
    --seed) RUN_SEED="true" ;;
    --rebuild-runtime) REBUILD_RUNTIME="true" ;;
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
  if [ -z "$line" ]; then return 0; fi
  local val="${line#*=}"
  val="${val%\"}"
  val="${val#\"}"
  val="${val%\'}"
  val="${val#\'}"
  printf '%s' "$val"
}

PORT="${PORT:-$(read_dotenv_val PORT)}"
PORT="${PORT:-3998}"
WEB_PORT="${WEB_PORT:-$(read_dotenv_val WEB_PORT)}"
WEB_PORT="${WEB_PORT:-3999}"
CONTROL_PLANE_URL="${CONTROL_PLANE_URL:-$(read_dotenv_val CONTROL_PLANE_URL)}"
CONTROL_PLANE_URL="${CONTROL_PLANE_URL:-http://localhost:${WEB_PORT}}"
RUNTIME_IMAGE="${RUNTIME_IMAGE:-$(read_dotenv_val RUNTIME_IMAGE)}"
RUNTIME_IMAGE="${RUNTIME_IMAGE:-sdlc-ai-runtime:local}"

if [ -z "$USE_FAKES" ]; then
  USE_FAKES="$(read_dotenv_val SDLC_FAKES)"
fi
USE_FAKES="${USE_FAKES:-false}"

mkdir -p "$RUN_DIR"

echo "==> Checking prerequisites (docker, node, pnpm)"
if ! docker info >/dev/null 2>&1; then
  echo "ERROR: Docker daemon is not running or not reachable. Start Docker Desktop and retry." >&2
  exit 1
fi
command -v pnpm >/dev/null 2>&1 || { echo "ERROR: pnpm is not installed" >&2; exit 1; }

echo "==> Stopping any previously running SDLC API/Web processes"
"$ROOT_DIR/kill-sdlc.sh" --keep-db >/dev/null 2>&1 || true

echo "==> Ensuring Postgres is running"
(cd "$ROOT_DIR" && docker compose up -d postgres)
PG_READY="false"
for _ in $(seq 1 30); do
  if (cd "$ROOT_DIR" && docker compose exec -T postgres pg_isready -U sdlc -d sdlc >/dev/null 2>&1); then
    PG_READY="true"
    break
  fi
  sleep 1
done
if [ "$PG_READY" != "true" ]; then
  echo "ERROR: Postgres did not become ready within 30s." >&2
  exit 1
fi

echo "==> Running idempotent database migrations"
(cd "$ROOT_DIR" && pnpm db:migrate)

if [ "$RUN_SEED" = "true" ]; then
  echo "==> Seeding sample projects and tasks"
  (cd "$ROOT_DIR" && pnpm db:seed)
fi

if [ "$USE_FAKES" != "true" ] && [ "$USE_FAKES" != "1" ]; then
  if [ "$REBUILD_RUNTIME" = "true" ] || ! docker image inspect "$RUNTIME_IMAGE" >/dev/null 2>&1; then
    echo "==> Building universal SDLC runtime init image ($RUNTIME_IMAGE)"
    (cd "$ROOT_DIR" && RUNTIME_IMAGE="$RUNTIME_IMAGE" pnpm sandbox:build)
  else
    echo "==> Runtime image $RUNTIME_IMAGE already present"
  fi
fi

echo "$PORT" > "$PORT_FILE"
echo "$WEB_PORT" > "$WEB_PORT_FILE"
: > "$API_LOG"
: > "$WEB_LOG"

cleanup_on_fail() {
  echo "==> Startup failed; cleaning up started API/Web processes..." >&2
  "$ROOT_DIR/kill-sdlc.sh" --keep-db >/dev/null 2>&1 || true
}

wait_for_http() {
  local name="$1"
  local url="$2"
  local log_file="$3"
  local pid_file="$4"
  local max_wait="$5"

  for _ in $(seq 1 "$max_wait"); do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    if [ -f "$pid_file" ]; then
      local pid
      pid="$(cat "$pid_file" || true)"
      if [ -n "$pid" ] && ! kill -0 "$pid" >/dev/null 2>&1; then
        echo "ERROR: $name exited unexpectedly before becoming healthy." >&2
        echo "--- $log_file (last 40 lines) ---" >&2
        tail -n 40 "$log_file" >&2 || true
        return 1
      fi
    fi
    sleep 1
  done

  echo "ERROR: Timed out waiting ${max_wait}s for $name at $url." >&2
  echo "--- $log_file (last 40 lines) ---" >&2
  tail -n 40 "$log_file" >&2 || true
  return 1
}

echo "==> Starting API server (port=$PORT, SDLC_FAKES=$USE_FAKES)"
(
  cd "$ROOT_DIR"
  nohup env PORT="$PORT" CONTROL_PLANE_URL="$CONTROL_PLANE_URL" SDLC_FAKES="$USE_FAKES" RUNTIME_IMAGE="$RUNTIME_IMAGE" \
    pnpm --filter @sdlc-ai/api dev </dev/null >"$API_LOG" 2>&1 &
  echo $! > "$API_PID_FILE"
)

if ! wait_for_http "API" "http://127.0.0.1:${PORT}/api/health" "$API_LOG" "$API_PID_FILE" 45; then
  cleanup_on_fail
  exit 1
fi

echo "==> Starting Web UI (port=$WEB_PORT, backend=http://127.0.0.1:${PORT})"
(
  cd "$ROOT_DIR"
  nohup env VITE_BE_ORIGIN="http://127.0.0.1:${PORT}" \
    pnpm --filter @sdlc-ai/web exec vite dev --port "$WEB_PORT" --strictPort </dev/null >"$WEB_LOG" 2>&1 &
  echo $! > "$WEB_PID_FILE"
)

if ! wait_for_http "Web UI" "http://127.0.0.1:${WEB_PORT}" "$WEB_LOG" "$WEB_PID_FILE" 45; then
  cleanup_on_fail
  exit 1
fi

echo ""
echo "SDLC-AI is running!"
echo "  Web UI : http://localhost:${WEB_PORT}"
echo "  API    : http://localhost:${PORT}/api/health"
echo "  Mode   : $([ "$USE_FAKES" = "true" ] || [ "$USE_FAKES" = "1" ] && echo "fakes (SDLC_FAKES=true)" || echo "live Docker ($RUNTIME_IMAGE)")"
echo "  Logs   : tail -f .sdlc-run/api.log .sdlc-run/web.log"
echo "  Stop   : ./kill-sdlc.sh"
