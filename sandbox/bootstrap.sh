#!/bin/sh
set -eu

RT_ROOT="/opt/sdlc-runtime"
RT_BIN="${RT_ROOT}/bin"
RT_MUSL_DIR="${RT_ROOT}/musl"
RT_MUSL_LIB="${RT_MUSL_DIR}/lib"
ARCH="$(uname -m)"

LOADER="/lib/ld-musl-${ARCH}.so.1"
RT_LOADER="${RT_MUSL_DIR}/ld-musl-${ARCH}.so.1"
PATHFILE="/etc/ld-musl-${ARCH}.path"
PATHDIR="/etc/ld-musl-${ARCH}.d"

if [ ! -e "$RT_LOADER" ]; then
  echo "FATAL: missing bundled musl loader at $RT_LOADER" >&2
  exit 1
fi

if [ ! -e "$LOADER" ]; then
  mkdir -p /lib /etc
  if ! ln -s "$RT_LOADER" "$LOADER"; then
    echo "FATAL: failed to symlink $LOADER -> $RT_LOADER" >&2
    exit 1
  fi
  if [ ! -f "$PATHFILE" ]; then
    printf '%s\n' "$RT_MUSL_LIB" > "$PATHFILE"
  elif ! grep -qxF "$RT_MUSL_LIB" "$PATHFILE"; then
    printf '%s\n' "$RT_MUSL_LIB" >> "$PATHFILE"
  fi
else
  mkdir -p /etc
  if [ ! -f "$PATHFILE" ]; then
    printf '/lib\n/usr/local/lib\n/usr/lib\n%s\n' "$RT_MUSL_LIB" > "$PATHFILE"
  elif ! grep -qxF "$RT_MUSL_LIB" "$PATHFILE"; then
    printf '%s\n' "$RT_MUSL_LIB" >> "$PATHFILE"
  fi
fi

if [ -d "$PATHDIR" ]; then
  printf '%s\n' "$RT_MUSL_LIB" > "${PATHDIR}/sdlc-runtime.path"
fi

# Fargate parity: the project cache lives on an EFS mount and is exposed as /cache.
if [ -n "${SDLC_CACHE_ROOT:-}" ]; then
  case "$SDLC_CACHE_ROOT" in
    /mnt/sdlc-cache/?*) ;;
    *)
      echo "FATAL: SDLC_CACHE_ROOT must live under /mnt/sdlc-cache/ (got: $SDLC_CACHE_ROOT)" >&2
      exit 1
      ;;
  esac
  case "$SDLC_CACHE_ROOT" in
    *..*)
      echo "FATAL: SDLC_CACHE_ROOT must not contain '..' (got: $SDLC_CACHE_ROOT)" >&2
      exit 1
      ;;
  esac
  mkdir -p "$SDLC_CACHE_ROOT"
  if [ -L /cache ]; then
    rm -f /cache
  elif [ -d /cache ]; then
    rm -rf /cache
  fi
  ln -s "$SDLC_CACHE_ROOT" /cache
fi

# Fargate parity: sidecars share the task network namespace, so their service
# names resolve to loopback exactly like local `--add-host` entries.
if [ -n "${SDLC_SIDECAR_HOSTS:-}" ]; then
  for host in $(printf '%s' "$SDLC_SIDECAR_HOSTS" | tr ',' ' '); do
    case "$host" in
      "" | *[!A-Za-z0-9_.-]* | [!A-Za-z0-9]*)
        echo "FATAL: invalid sidecar host \"$host\" in SDLC_SIDECAR_HOSTS" >&2
        exit 1
        ;;
    esac
    if ! grep -qxF "127.0.0.1 $host" /etc/hosts 2>/dev/null; then
      printf '127.0.0.1 %s\n' "$host" >> /etc/hosts
    fi
  done
fi

mkdir -p \
  /workspace \
  /cache/mise \
  /cache/mise-cache \
  /cache/mise-state \
  /cache/npm \
  /cache/pnpm \
  /cache/corepack \
  /cache/nuget \
  /cache/cargo \
  /cache/rustup \
  /cache/go \
  /cache/uv \
  /cache/bundle

export MISE_DATA_DIR=/cache/mise
export MISE_CACHE_DIR=/cache/mise-cache
export MISE_STATE_DIR=/cache/mise-state
export MISE_GLOBAL_CONFIG_FILE=/tmp/sdlc-mise.toml
export MISE_YES=1
export MISE_NON_INTERACTIVE=1
export npm_config_cache=/cache/npm
export npm_config_store_dir=/cache/pnpm
export pnpm_config_store_dir=/cache/pnpm
export COREPACK_HOME=/cache/corepack
export NUGET_PACKAGES=/cache/nuget
export CARGO_HOME=/cache/cargo
export RUSTUP_HOME=/cache/rustup
export GOPATH=/cache/go
export UV_CACHE_DIR=/cache/uv
export BUNDLE_PATH=/cache/bundle
export DOTNET_CLI_TELEMETRY_OPTOUT=1
export DOTNET_NOLOGO=1

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

if [ -z "${CHROME_BIN:-}" ]; then
  for candidate in /ms-playwright/chromium-*/chrome-linux*/chrome; do
    if [ -x "$candidate" ]; then
      printf '#!/bin/sh\nexec %s --no-sandbox --disable-dev-shm-usage "$@"\n' "$(sh_quote "$candidate")" > /tmp/sdlc-chrome
      chmod 0755 /tmp/sdlc-chrome
      export CHROME_BIN=/tmp/sdlc-chrome
      break
    fi
  done
fi

BASE_PATH="${PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}"
# Strip RT_BIN if bootstrap is invoked more than once so RT_BIN stays strictly last.
CLEAN_BASE=""
OLD_IFS="$IFS"
IFS=":"
for p in $BASE_PATH; do
  [ -n "$p" ] || continue
  [ "$p" = "$RT_BIN" ] && continue
  CLEAN_BASE="${CLEAN_BASE:+${CLEAN_BASE}:}${p}"
done
IFS="$OLD_IFS"
BASE_PATH="${CLEAN_BASE:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}"
export SDLC_BASE_PATH="$BASE_PATH"
export PATH="${BASE_PATH}:${RT_BIN}"

BASH_ENV_FILE="/tmp/sdlc-bash-env.sh"
cat <<'EOF' > "$BASH_ENV_FILE"
case ":${PATH:-}:" in
  *":/opt/sdlc-runtime/bin:"*) ;;
  *)
    if [ -r /tmp/sdlc-runtime-env.sh ]; then
      . /tmp/sdlc-runtime-env.sh
    fi
    if [ -r /tmp/sdlc-mise-env.sh ]; then
      . /tmp/sdlc-mise-env.sh
    fi
    ;;
esac
EOF
chmod 0644 "$BASH_ENV_FILE"
export BASH_ENV="$BASH_ENV_FILE"

RUNTIME_ENV_FILE="/tmp/sdlc-runtime-env.sh"
{
  printf 'export MISE_DATA_DIR=%s\n' "$(sh_quote "$MISE_DATA_DIR")"
  printf 'export MISE_CACHE_DIR=%s\n' "$(sh_quote "$MISE_CACHE_DIR")"
  printf 'export MISE_STATE_DIR=%s\n' "$(sh_quote "$MISE_STATE_DIR")"
  printf 'export MISE_GLOBAL_CONFIG_FILE=%s\n' "$(sh_quote "$MISE_GLOBAL_CONFIG_FILE")"
  printf 'export MISE_YES=%s\n' "$(sh_quote "$MISE_YES")"
  printf 'export MISE_NON_INTERACTIVE=%s\n' "$(sh_quote "$MISE_NON_INTERACTIVE")"
  printf 'export npm_config_cache=%s\n' "$(sh_quote "$npm_config_cache")"
  printf 'export npm_config_store_dir=%s\n' "$(sh_quote "$npm_config_store_dir")"
  printf 'export pnpm_config_store_dir=%s\n' "$(sh_quote "$pnpm_config_store_dir")"
  printf 'export COREPACK_HOME=%s\n' "$(sh_quote "$COREPACK_HOME")"
  printf 'export NUGET_PACKAGES=%s\n' "$(sh_quote "$NUGET_PACKAGES")"
  printf 'export CARGO_HOME=%s\n' "$(sh_quote "$CARGO_HOME")"
  printf 'export RUSTUP_HOME=%s\n' "$(sh_quote "$RUSTUP_HOME")"
  printf 'export GOPATH=%s\n' "$(sh_quote "$GOPATH")"
  printf 'export UV_CACHE_DIR=%s\n' "$(sh_quote "$UV_CACHE_DIR")"
  printf 'export BUNDLE_PATH=%s\n' "$(sh_quote "$BUNDLE_PATH")"
  printf 'export DOTNET_CLI_TELEMETRY_OPTOUT=%s\n' "$(sh_quote "$DOTNET_CLI_TELEMETRY_OPTOUT")"
  printf 'export DOTNET_NOLOGO=%s\n' "$(sh_quote "$DOTNET_NOLOGO")"
  if [ -n "${CHROME_BIN:-}" ]; then
    printf 'export CHROME_BIN=%s\n' "$(sh_quote "$CHROME_BIN")"
  fi
  printf 'export BASH_ENV=%s\n' "$(sh_quote "$BASH_ENV")"
  printf 'export SDLC_BASE_PATH=%s\n' "$(sh_quote "$SDLC_BASE_PATH")"
  printf 'export PATH=%s\n' "$(sh_quote "$PATH")"
} > "$RUNTIME_ENV_FILE"
chmod 0644 "$RUNTIME_ENV_FILE"

mkdir -p /etc/profile.d
cat <<'EOF' > /etc/profile.d/99-sdlc-runtime.sh
if [ -r /tmp/sdlc-runtime-env.sh ]; then
  . /tmp/sdlc-runtime-env.sh
fi
if [ -r /tmp/sdlc-mise-env.sh ]; then
  . /tmp/sdlc-mise-env.sh
fi
EOF
chmod 0644 /etc/profile.d/99-sdlc-runtime.sh

# Control-plane credentials must not stay in the process environment: any process in
# the sandbox (setup/test commands, preview servers, the agent's shell tool) can read
# /proc/<pid>/environ of PID 1 and of the worker. Hand each token to the worker through
# a 0600 file that it reads once and deletes, and unset the variable before exec so the
# environment of PID 1 / the worker never contains it.
SDLC_CRED_DIR="${SDLC_CRED_DIR:-/tmp/.sdlc-credentials.$$}"
for cred_var in SDLC_SANDBOX_TOKEN SDLC_RUN_TOKEN; do
  eval "cred_val=\${${cred_var}:-}"
  if [ -n "$cred_val" ]; then
    if (
      umask 077
      mkdir -p "$SDLC_CRED_DIR"
      chmod 0700 "$SDLC_CRED_DIR"
      printf '%s' "$cred_val" > "${SDLC_CRED_DIR}/${cred_var}"
    ) 2>/dev/null; then
      export "${cred_var}_FILE=${SDLC_CRED_DIR}/${cred_var}"
      unset "$cred_var"
    else
      echo "WARN: could not move ${cred_var} out of the environment (${SDLC_CRED_DIR} not writable)" >&2
    fi
  fi
  cred_val=""
done
unset cred_val cred_var

cd /workspace
if [ "$$" -eq 1 ] && [ -x "${RT_BIN}/tini" ]; then
  if [ "$#" -gt 0 ]; then
    exec "${RT_BIN}/tini" -s -- "$@"
  else
    exec "${RT_BIN}/tini" -s -- "${RT_ROOT}/internal/node" "${RT_ROOT}/worker-agent.mjs"
  fi
elif [ "$#" -gt 0 ]; then
  exec "$@"
else
  exec "${RT_ROOT}/internal/node" "${RT_ROOT}/worker-agent.mjs"
fi
