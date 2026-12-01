import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ProjectConfigV3 } from "@sdlc-ai/shared";
import type { LogFn } from "./client.js";
import { runCommand, shellQuote, tailText } from "./shell.js";

export const RUNTIME_BIN_DIR = "/opt/sdlc-runtime/bin";
export const DEFAULT_MISE_CONFIG_PATH = "/tmp/sdlc-mise.toml";
export const DEFAULT_MISE_PROFILE_ENV_PATH = "/tmp/sdlc-mise-env.sh";

const MiseEnvOutputSchema = z.record(z.union([z.string(), z.null()]));
const POSIX_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface PreflightOptions {
  signal?: AbortSignal;
  execCommand?: typeof runCommand;
  env?: Record<string, string | undefined>;
  miseConfigPath?: string;
  miseProfileEnvPath?: string;
}

function splitPathEntries(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(":")
    .map((entry) => {
      const trimmed = entry.trim();
      return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
    })
    .filter((entry) => entry.length > 0);
}

function removeFileIfExists(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore missing or already-removed temp file.
  }
}

/**
 * Merges `PATH` so mise tool directories come first, `SDLC_BASE_PATH` / existing
 * user paths come next, and `/opt/sdlc-runtime/bin` always stays last.
 */
export function mergeRuntimePath(
  misePath: string | undefined,
  basePath: string | undefined,
  currentPath: string | undefined,
): string {
  const ordered: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (entry: string): void => {
    if (!entry || entry === RUNTIME_BIN_DIR || seen.has(entry)) return;
    seen.add(entry);
    ordered.push(entry);
  };

  for (const entry of splitPathEntries(misePath)) pushUnique(entry);
  for (const entry of splitPathEntries(basePath)) pushUnique(entry);
  for (const entry of splitPathEntries(currentPath)) pushUnique(entry);
  ordered.push(RUNTIME_BIN_DIR);

  return ordered.join(":");
}

/** Renders a `[tools]` TOML document safely using JSON string encoding. */
export function renderMiseToolsToml(toolchains: Readonly<Record<string, string>>): string {
  const lines = ["[tools]"];
  const entries = Object.entries(toolchains).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name, version] of entries) {
    lines.push(`${JSON.stringify(name)} = ${JSON.stringify(version)}`);
  }
  return `${lines.join("\n")}\n`;
}

async function hasBinary(
  bin: string,
  exec: typeof runCommand,
  env: Record<string, string | undefined>,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await exec("sh", ["-c", 'command -v "$1" >/dev/null 2>&1', "_", bin], {
    env,
    signal,
  });
  return res.exitCode === 0;
}

/**
 * Fail-fast container preflight:
 * 1. Verifies `git` is present on PATH.
 * 2. Installs `runtime.toolchains` via `mise` and updates `env` + `/tmp/sdlc-mise-env.sh`.
 * 3. Verifies every binary in `runtime.requireBins` is present on PATH.
 */
export async function runPreflight(
  runtime: ProjectConfigV3["runtime"],
  log: LogFn,
  options: PreflightOptions = {},
): Promise<void> {
  const exec = options.execCommand ?? runCommand;
  const env = options.env ?? process.env;
  const miseConfigPath = options.miseConfigPath ?? env.MISE_GLOBAL_CONFIG_FILE ?? DEFAULT_MISE_CONFIG_PATH;
  const miseProfileEnvPath = options.miseProfileEnvPath ?? DEFAULT_MISE_PROFILE_ENV_PATH;

  if (!(await hasBinary("git", exec, env, options.signal))) {
    throw new Error(
      `Preflight failed: required binary "git" is missing from PATH (image "${runtime.image}"). Use an image with git installed.`,
    );
  }

  const toolchainEntries = Object.entries(runtime.toolchains);
  if (toolchainEntries.length === 0) {
    removeFileIfExists(miseConfigPath);
    removeFileIfExists(miseProfileEnvPath);
  } else {
    if (!(await hasBinary("mise", exec, env, options.signal))) {
      throw new Error(
        `Preflight failed: "mise" binary is missing from PATH (image "${runtime.image}"). Ensure sdlc-runtime was injected.`,
      );
    }

    const summary = toolchainEntries.map(([name, ver]) => `${name}@${ver}`).join(", ");
    log(`Preflight: installing toolchains via mise (${summary})`, "system");

    removeFileIfExists(miseProfileEnvPath);
    fs.mkdirSync(path.dirname(miseConfigPath), { recursive: true });
    fs.writeFileSync(miseConfigPath, renderMiseToolsToml(runtime.toolchains), "utf8");
    env.MISE_GLOBAL_CONFIG_FILE = miseConfigPath;

    const miseCmdEnv: Record<string, string | undefined> = {
      ...env,
      MISE_GLOBAL_CONFIG_FILE: miseConfigPath,
      MISE_YES: "1",
      MISE_NON_INTERACTIVE: "1",
    };

    try {
      // Concurrent Fargate workers may share one EFS-backed cache; serialize
      // `mise install` with flock so parallel installs cannot corrupt it.
      const useFlock = await hasBinary("flock", exec, env, options.signal);
      const installRes = useFlock
        ? await exec("flock", ["/cache/.mise.lock", "mise", "install", "--yes"], {
            env: miseCmdEnv,
            signal: options.signal,
            onLine: (line, stream) => log(line, stream),
          })
        : await exec("mise", ["install", "--yes"], {
            env: miseCmdEnv,
            signal: options.signal,
            onLine: (line, stream) => log(line, stream),
          });

      if (installRes.cancelled) {
        throw new Error("Preflight cancelled during mise install");
      }
      if (installRes.timedOut) {
        throw new Error("Preflight timed out during mise install");
      }
      if (installRes.exitCode !== 0) {
        const combined = `${installRes.stderr}\n${installRes.stdout}`;
        const rateLimited = /\b403\b|rate[\s_-]*limit/i.test(combined);
        const hint = rateLimited
          ? " Hint: GitHub API rate limit (403) encountered while downloading toolchains; configure MISE_GITHUB_TOKEN or GITHUB_TOKEN, or pre-install the toolchain in the container image."
          : "";
        const detail = tailText(installRes.stderr.trim() || installRes.stdout.trim(), 1200);
        throw new Error(
          `Preflight failed: "mise install --yes" exited with code ${installRes.exitCode}.${hint}${detail ? ` Output: ${detail}` : ""}`,
        );
      }

      const envRes = await exec("mise", ["env", "--json"], {
        env: miseCmdEnv,
        signal: options.signal,
      });
      if (envRes.exitCode !== 0) {
        const detail = tailText(envRes.stderr.trim() || envRes.stdout.trim(), 1200);
        throw new Error(
          `Preflight failed: "mise env --json" exited with code ${envRes.exitCode}${detail ? `: ${detail}` : ""}`,
        );
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(envRes.stdout);
      } catch (err) {
        throw new Error(
          `Preflight failed: invalid JSON from "mise env --json": ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const parsedEnv = MiseEnvOutputSchema.safeParse(rawJson);
      if (!parsedEnv.success) {
        throw new Error(`Preflight failed: unexpected "mise env --json" payload: ${parsedEnv.error.message}`);
      }

      const miseEnv = parsedEnv.data;
      const mergedPath = mergeRuntimePath(miseEnv.PATH ?? undefined, env.SDLC_BASE_PATH, env.PATH);

      const profileLines: string[] = [];
      for (const [key, value] of Object.entries(miseEnv)) {
        if (key === "PATH") continue;
        if (value === null) {
          delete env[key];
          if (POSIX_ENV_NAME_RE.test(key)) {
            profileLines.push(`unset ${key}`);
          }
        } else {
          env[key] = value;
          if (POSIX_ENV_NAME_RE.test(key)) {
            profileLines.push(`export ${key}=${shellQuote(value)}`);
          }
        }
      }
      env.PATH = mergedPath;
      profileLines.push(`export PATH=${shellQuote(mergedPath)}`);

      fs.mkdirSync(path.dirname(miseProfileEnvPath), { recursive: true });
      fs.writeFileSync(miseProfileEnvPath, `${profileLines.join("\n")}\n`, { encoding: "utf8", mode: 0o644 });

      try {
        await exec("mise", ["reshim"], {
          env: { ...env, MISE_GLOBAL_CONFIG_FILE: miseConfigPath },
          signal: options.signal,
        });
      } catch {
        // Best-effort reshim.
      }
    } catch (err) {
      removeFileIfExists(miseConfigPath);
      removeFileIfExists(miseProfileEnvPath);
      throw err;
    }
  }

  const uniqueBins = [...new Set(runtime.requireBins)];
  const missingBins: string[] = [];
  for (const bin of uniqueBins) {
    if (!(await hasBinary(bin, exec, env, options.signal))) {
      missingBins.push(bin);
    }
  }

  if (missingBins.length > 0) {
    throw new Error(
      `Preflight failed: missing required binaries on PATH: ${missingBins.join(", ")} (image "${runtime.image}"). Configure runtime.toolchains or use an image that provides them.`,
    );
  }

  if (toolchainEntries.length > 0 || uniqueBins.length > 0) {
    log("Preflight checks passed", "system");
  }
}
