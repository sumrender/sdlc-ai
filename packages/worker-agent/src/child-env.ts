import fs from "node:fs";

/**
 * `SDLC_*` variables that carry no credentials and that child processes (setup
 * commands, tests, preview servers, `opencode serve`, mise) legitimately read.
 * Every other inherited `SDLC_*` variable is treated as control-plane state and
 * is never passed to a child process.
 */
const INHERITABLE_SDLC_ENV_KEYS: ReadonlySet<string> = new Set([
  "SDLC_BASE_PATH",
  "SDLC_CACHE_DIR",
  "SDLC_CACHE_ROOT",
  "SDLC_WORKSPACE_DIR",
  "SDLC_SIDECAR_HOSTS",
]);

/** Control-plane bearer credentials: never forwarded, not even as explicit overrides. */
const CONTROL_PLANE_CREDENTIAL_KEY_RE = /^SDLC_(?:SANDBOX|RUN)_TOKEN(?:_FILE)?$/;

export function isControlPlaneCredentialKey(key: string): boolean {
  return CONTROL_PLANE_CREDENTIAL_KEY_RE.test(key);
}

/** True when an inherited daemon env key must not reach a child process. */
export function isScrubbedInheritedKey(key: string): boolean {
  return key.startsWith("SDLC_") && !INHERITABLE_SDLC_ENV_KEYS.has(key);
}

/**
 * Builds the environment for any process spawned by the worker.
 *
 * - Inherited (`base`) variables: all `SDLC_*` keys are dropped except the
 *   non-secret allowlist above, so sandbox/run tokens and control-plane URLs
 *   never leak into repo code or the agent's shell tool.
 * - Explicit `overrides` win over the base and may set purpose-built `SDLC_*`
 *   values (e.g. `SDLC_GIT_ASKPASS_TOKEN` for the daemon's own git calls), but
 *   the control-plane token variables themselves are always refused.
 */
export function buildChildEnv(
  overrides?: Record<string, string | undefined>,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || isScrubbedInheritedKey(key)) continue;
    merged[key] = value;
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete merged[key];
      } else if (!isControlPlaneCredentialKey(key)) {
        merged[key] = value;
      }
    }
  }
  return merged;
}

/**
 * Reads a control-plane credential from `<name>` or, when the runtime bootstrap
 * moved it out of the process environment, from the file named by
 * `<name>_FILE`. The variable (and the file) are removed afterwards so the value
 * lives only in daemon memory: it is deleted from `env` and from `process.env`.
 */
export function consumeCredentialEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const fileKey = `${name}_FILE`;
  let value = env[name]?.trim() || undefined;
  const filePath = env[fileKey]?.trim() || undefined;

  if (filePath) {
    if (!value) {
      try {
        value = fs.readFileSync(filePath, "utf8").trim() || undefined;
      } catch {
        // Missing/unreadable credential file is reported by the caller's validation.
      }
    }
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Already removed.
    }
  }

  delete env[name];
  delete env[fileKey];
  if (env !== process.env) {
    // A caller-supplied env object: only strip the real process environment when
    // it carries this very credential (never clobber an unrelated value).
    if (value !== undefined && process.env[name]?.trim() === value) delete process.env[name];
    if (filePath !== undefined && process.env[fileKey]?.trim() === filePath) delete process.env[fileKey];
  }
  return value;
}
