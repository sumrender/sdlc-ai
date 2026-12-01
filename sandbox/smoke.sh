#!/usr/bin/env bash
# Smoke test for the universal init-container runtime image (sdlc-ai-runtime:local)
# and runtime injection across Playwright/Ubuntu, Debian slim, and Alpine stock images.
set -euo pipefail

export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

HERE="$(cd "$(dirname "$0")" && (pwd -W 2>/dev/null || pwd))"
RUNTIME_IMAGE="${RUNTIME_IMAGE:-sdlc-ai-runtime:local}"
MODEL="${MODEL_FAST:-deepseek-v4.1-flash-free}"
MODEL="${MODEL#opencode/}"
VOL="sdlc-rt-smoke-$$"
PW_NAME="sdlc-smoke-pw-$$"
DEB_NAME="sdlc-smoke-deb-$$"
ALP_NAME="sdlc-smoke-alp-$$"
FG_NAME="sdlc-smoke-fg-$$"

cleanup() {
  docker rm -f "$PW_NAME" "$DEB_NAME" "$ALP_NAME" "$FG_NAME" >/dev/null 2>&1 || true
  docker volume rm -f "$VOL" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "==> building $RUNTIME_IMAGE"
RUNTIME_IMAGE="$RUNTIME_IMAGE" node "$HERE/build.mjs"

echo "==> checking runtime image labels"
RT_LABEL="$(docker image inspect --format '{{index .Config.Labels "sdlc.runtime"}}' "$RUNTIME_IMAGE")"
test "$RT_LABEL" = "true" || { echo "FATAL: $RUNTIME_IMAGE missing sdlc.runtime=true (got: $RT_LABEL)" >&2; exit 1; }
docker image inspect --format '{{index .Config.Labels "sdlc.dockerfile-sha"}}' "$RUNTIME_IMAGE" \
  | grep -Eq '^[0-9a-f]{64}$' || { echo "FATAL: $RUNTIME_IMAGE missing sdlc.dockerfile-sha label" >&2; exit 1; }
docker image inspect --format '{{index .Config.Labels "sdlc.worker-sha"}}' "$RUNTIME_IMAGE" \
  | grep -Eq '^[0-9a-f]{64}$' || { echo "FATAL: $RUNTIME_IMAGE missing sdlc.worker-sha label" >&2; exit 1; }

echo "==> populating ephemeral runtime volume $VOL via init container"
docker volume create "$VOL" >/dev/null
docker run --rm --user 0 --entrypoint /bin/sh -v "${VOL}:/target" "$RUNTIME_IMAGE" \
  -c 'cp -a /opt/sdlc-runtime/. /target/'

echo "==> 1/4 smoke-testing injection into mcr.microsoft.com/playwright:v1.62.1-noble"
docker run -d --rm --name "$PW_NAME" --user 0 \
  -v "${VOL}:/opt/sdlc-runtime:ro" \
  --entrypoint /bin/sh \
  mcr.microsoft.com/playwright:v1.62.1-noble \
  /opt/sdlc-runtime/bin/bootstrap sleep infinity >/dev/null

docker exec "$PW_NAME" bash -lc '
  set -eu
  git --version
  NODE_BIN="$(command -v node)"
  echo "node -> $NODE_BIN ($(node --version))"
  test "$NODE_BIN" = "/usr/bin/node" || { echo "FATAL: expected /usr/bin/node, got $NODE_BIN" >&2; exit 1; }
  opencode --version
  mise --version
  /opt/sdlc-runtime/internal/node /opt/sdlc-runtime/worker-agent.mjs --version
  test -n "${CHROME_BIN:-}" || { echo "FATAL: CHROME_BIN is empty" >&2; exit 1; }
  test -x "$CHROME_BIN" || { echo "FATAL: CHROME_BIN=$CHROME_BIN is not executable" >&2; exit 1; }
  "$CHROME_BIN" --version | grep -Eiq "chrom(e|ium) [0-9]+\." || { echo "FATAL: $CHROME_BIN --version failed" >&2; exit 1; }
  "$CHROME_BIN" --version
  bash -lc "command -v opencode >/dev/null && command -v mise >/dev/null"
  PATH=/usr/bin:/bin bash -c "command -v opencode >/dev/null && command -v mise >/dev/null"
  su -s /bin/sh nobody -c "test -r /opt/sdlc-runtime/worker-agent.mjs && /opt/sdlc-runtime/internal/node /opt/sdlc-runtime/worker-agent.mjs --version >/dev/null"
'

if [ -n "${OPENCODE_API_KEY:-}" ]; then
  echo "==> trivial opencode run (model opencode/$MODEL)"
  echo 'Reply with exactly the text SMOKE_OK and nothing else.' \
    | docker exec -i -w /workspace -e OPENCODE_API_KEY "$PW_NAME" \
        bash -lc "opencode run --format json --model \"opencode/$MODEL\"" \
    | tee /dev/stderr | grep -q 'SMOKE_OK'
else
  echo "==> OPENCODE_API_KEY not set; skipping opencode run"
fi

echo "==> 2/4 smoke-testing injection into debian:bookworm-slim"
docker run -d --rm --name "$DEB_NAME" --user 0 \
  -v "${VOL}:/opt/sdlc-runtime:ro" \
  --entrypoint /bin/sh \
  debian:bookworm-slim \
  /opt/sdlc-runtime/bin/bootstrap sleep infinity >/dev/null

docker exec "$DEB_NAME" sh -lc '
  set -eu
  opencode --version
  mise --version
  /opt/sdlc-runtime/internal/node /opt/sdlc-runtime/worker-agent.mjs --version
  ! command -v git >/dev/null 2>&1 || { echo "FATAL: expected git to be absent in debian:bookworm-slim" >&2; exit 1; }
  bash -lc "command -v opencode >/dev/null && command -v mise >/dev/null"
'

echo "==> 3/4 smoke-testing injection into alpine:3.21"
docker run -d --rm --name "$ALP_NAME" --user 0 \
  -v "${VOL}:/opt/sdlc-runtime:ro" \
  --entrypoint /bin/sh \
  alpine:3.21 \
  /opt/sdlc-runtime/bin/bootstrap sleep infinity >/dev/null

docker exec "$ALP_NAME" sh -lc '
  set -eu
  for loader in /lib/ld-musl-*.so.1; do
    test -e "$loader" || { echo "FATAL: missing $loader" >&2; exit 1; }
    test ! -L "$loader" || { echo "FATAL: Alpine native loader $loader must NOT be overwritten with a symlink" >&2; exit 1; }
  done
  apk --version
  opencode --version
  mise --version
  /opt/sdlc-runtime/internal/node /opt/sdlc-runtime/worker-agent.mjs --version
  BASH_BIN="$(command -v bash)"
  test "$BASH_BIN" = "/opt/sdlc-runtime/bin/bash" || { echo "FATAL: expected fallback bash at /opt/sdlc-runtime/bin/bash, got $BASH_BIN" >&2; exit 1; }
  bash -lc "command -v opencode >/dev/null && command -v mise >/dev/null"
'

# Fargate parity: 64 MiB /dev/shm, EFS-style cache root, sidecar /etc/hosts entries.
echo "==> 4/4 smoke-testing Fargate parity (64m shm, EFS cache root, sidecar hosts)"
docker run -d --rm --name "$FG_NAME" --user 0 \
  --shm-size=64m \
  -e SDLC_CACHE_ROOT=/mnt/sdlc-cache/smoke \
  -e SDLC_SIDECAR_HOSTS=postgres,redis \
  -v "${VOL}:/opt/sdlc-runtime:ro" \
  --entrypoint /bin/sh \
  mcr.microsoft.com/playwright:v1.62.1-noble \
  /opt/sdlc-runtime/bin/bootstrap sleep infinity >/dev/null

docker exec "$FG_NAME" bash -lc '
  set -eu
  test -L /cache || { echo "FATAL: /cache is not a symlink to SDLC_CACHE_ROOT" >&2; exit 1; }
  test "$(readlink /cache)" = "/mnt/sdlc-cache/smoke" || { echo "FATAL: /cache -> $(readlink /cache)" >&2; exit 1; }
  test -d /cache/mise || { echo "FATAL: cache subdirectories were not created under the EFS root" >&2; exit 1; }
  grep -qxF "127.0.0.1 postgres" /etc/hosts || { echo "FATAL: missing postgres sidecar host entry" >&2; exit 1; }
  grep -qxF "127.0.0.1 redis" /etc/hosts || { echo "FATAL: missing redis sidecar host entry" >&2; exit 1; }
  test -x /tmp/sdlc-chrome || { echo "FATAL: /tmp/sdlc-chrome missing" >&2; exit 1; }
  grep -qF -- "--disable-dev-shm-usage" /tmp/sdlc-chrome || { echo "FATAL: chrome wrapper lacks --disable-dev-shm-usage" >&2; exit 1; }
  SHM_KB="$(df -k /dev/shm | awk "NR==2 {print \$2}")"
  test "$SHM_KB" -le 70000 || { echo "FATAL: /dev/shm is ${SHM_KB} KiB, expected 64 MiB" >&2; exit 1; }
'

echo "smoke passed"
