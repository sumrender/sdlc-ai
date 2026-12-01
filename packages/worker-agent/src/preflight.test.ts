import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ProjectConfigV3Schema } from "@sdlc-ai/shared";
import { mergeRuntimePath, renderMiseToolsToml, runPreflight } from "./preflight.js";
import type { RunCommandOptions, RunCommandResult } from "./shell.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-preflight-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeRuntime(overrides: Partial<Record<string, unknown>> = {}) {
  return ProjectConfigV3Schema.parse({
    version: 3,
    runtime: overrides,
    components: [{ id: "app", name: "App" }],
    pipeline: [
      { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
      { id: "hr", name: "HR", kind: "HUMAN_REVIEW" },
    ],
  }).runtime;
}

function okResult(stdout = "", stderr = ""): RunCommandResult {
  return { exitCode: 0, stdout, stderr, timedOut: false, cancelled: false, durationMs: 1 };
}

describe("preflight", () => {
  it("fails fast if git is missing before invoking mise or requireBins", async () => {
    const calls: Array<{ bin: string; args: readonly string[] }> = [];
    const logs: string[] = [];

    await assert.rejects(
      () =>
        runPreflight(
          makeRuntime({ toolchains: { dotnet: "8" }, requireBins: ["dotnet"] }),
          (line) => logs.push(line),
          {
            env: { PATH: "/usr/bin" },
            execCommand: async (bin, args) => {
              calls.push({ bin, args });
              return { exitCode: 1, stdout: "", stderr: "", timedOut: false, cancelled: false, durationMs: 1 };
            },
          },
        ),
      /"git".*missing/i,
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.bin, "sh");
    assert.equal(calls[0]?.args[3], "git");
  });

  it("writes TOML, runs mise install/env/reshim, keeps /opt/sdlc-runtime/bin last, writes single-quoted profile env, and checks requireBins", async () => {
    const dir = makeTempDir();
    const miseConfigPath = path.join(dir, "sdlc-mise.toml");
    const miseProfileEnvPath = path.join(dir, "sdlc-mise-env.sh");
    const calls: Array<{ bin: string; args: readonly string[]; env?: Record<string, string | undefined> }> = [];
    const logs: string[] = [];

    const env: Record<string, string | undefined> = {
      SDLC_BASE_PATH: "/usr/local/bin:/usr/bin:/bin",
      PATH: "/usr/local/bin:/usr/bin:/bin:/opt/sdlc-runtime/bin",
    };

    const execCommand = async (
      bin: string,
      args: readonly string[],
      opts: RunCommandOptions = {},
    ): Promise<RunCommandResult> => {
      calls.push({ bin, args, env: opts.env });
      if (bin === "sh" && args[1]?.includes("command -v")) {
        const target = args[3];
        if (target === "git" || target === "mise" || target === "dotnet" || target === "node") {
          return okResult();
        }
        return { exitCode: 1, stdout: "", stderr: "", timedOut: false, cancelled: false, durationMs: 1 };
      }
      if (bin === "mise" && args[0] === "install") {
        opts.onLine?.("mise dotnet@8.0.415 installed", "stdout");
        return okResult();
      }
      if (bin === "mise" && args[0] === "env") {
        return okResult(
          JSON.stringify({
            PATH: "/cache/mise/installs/dotnet/8.0.415:/opt/sdlc-runtime/bin:/usr/local/bin:/usr/bin",
            DOTNET_ROOT: "/cache/mise/installs/dotnet/8.0.415",
            QUOTED_TEST: "it's ok",
          }),
        );
      }
      if (bin === "mise" && args[0] === "reshim") {
        return okResult();
      }
      return okResult();
    };

    await runPreflight(
      makeRuntime({
        toolchains: { dotnet: "8", "npm:typescript": "5.7.0" },
        requireBins: ["dotnet", "node", "dotnet"],
      }),
      (line) => logs.push(line),
      { env, execCommand, miseConfigPath, miseProfileEnvPath },
    );

    const toml = fs.readFileSync(miseConfigPath, "utf8");
    assert.equal(toml, '[tools]\n"dotnet" = "8"\n"npm:typescript" = "5.7.0"\n');

    assert.equal(env.DOTNET_ROOT, "/cache/mise/installs/dotnet/8.0.415");
    assert.equal(env.QUOTED_TEST, "it's ok");
    assert.equal(
      env.PATH,
      "/cache/mise/installs/dotnet/8.0.415:/usr/local/bin:/usr/bin:/bin:/opt/sdlc-runtime/bin",
    );

    const profileScript = fs.readFileSync(miseProfileEnvPath, "utf8");
    assert.match(profileScript, /export DOTNET_ROOT='\/cache\/mise\/installs\/dotnet\/8\.0\.415'/);
    assert.match(profileScript, /export QUOTED_TEST='it'\\''s ok'/);
    assert.match(
      profileScript,
      /export PATH='\/cache\/mise\/installs\/dotnet\/8\.0\.415:\/usr\/local\/bin:\/usr\/bin:\/bin:\/opt\/sdlc-runtime\/bin'/,
    );

    // Deduplicated requireBins check: dotnet and node checked once each
    const binChecks = calls.filter((c) => c.bin === "sh").map((c) => c.args[3]);
    assert.deepEqual(binChecks, ["git", "mise", "flock", "dotnet", "node"]);

    // mise reshim invoked after env update
    assert.ok(calls.some((c) => c.bin === "mise" && c.args[0] === "reshim"));
    assert.ok(logs.some((l) => l.includes("installing toolchains")));
    assert.ok(logs.some((l) => l.includes("Preflight checks passed")));
  });

  it("includes rate-limit troubleshooting hint when mise install fails with 403", async () => {
    const dir = makeTempDir();
    await assert.rejects(
      () =>
        runPreflight(
          makeRuntime({ toolchains: { dotnet: "8" } }),
          () => {},
          {
            env: { PATH: "/usr/bin:/opt/sdlc-runtime/bin" },
            miseConfigPath: path.join(dir, "mise.toml"),
            miseProfileEnvPath: path.join(dir, "mise-env.sh"),
            execCommand: async (bin, args) => {
              if (bin === "sh") return okResult();
              if (bin === "flock" || (bin === "mise" && args[0] === "install")) {
                return {
                  exitCode: 1,
                  stdout: "",
                  stderr: "HTTP status 403 Forbidden: API rate limit exceeded",
                  timedOut: false,
                  cancelled: false,
                  durationMs: 5,
                };
              }
              return okResult();
            },
          },
        ),
      /rate limit.*403|MISE_GITHUB_TOKEN/i,
    );
  });

  it("lists all missing required binaries cleanly on failure", async () => {
    await assert.rejects(
      () =>
        runPreflight(
          makeRuntime({ requireBins: ["dotnet", "node", "cargo", "dotnet"] }),
          () => {},
          {
            env: { PATH: "/usr/bin" },
            execCommand: async (_bin, args) => {
              const target = args[3];
              if (target === "git" || target === "node") return okResult();
              return { exitCode: 1, stdout: "", stderr: "", timedOut: false, cancelled: false, durationMs: 1 };
            },
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /dotnet, cargo/);
        assert.doesNotMatch(err.message, /\bnode\b/);
        return true;
      },
    );
  });

  it("mergeRuntimePath and renderMiseToolsToml preserve ordering, custom PATH entries, empty basePath, and TOML safety", () => {
    assert.equal(
      mergeRuntimePath(
        "/mise/bin:/opt/sdlc-runtime/bin/:/usr/bin/",
        "/usr/local/bin:/usr/bin",
        "/usr/local/bin:/usr/bin:/cache/cargo/bin:/opt/sdlc-runtime/bin",
      ),
      "/mise/bin:/usr/bin:/usr/local/bin:/cache/cargo/bin:/opt/sdlc-runtime/bin",
    );
    assert.equal(mergeRuntimePath(undefined, "", ""), "/opt/sdlc-runtime/bin");
    assert.equal(renderMiseToolsToml({ pnpm: "9.15.0", dotnet: "8" }), '[tools]\n"dotnet" = "8"\n"pnpm" = "9.15.0"\n');
  });

  it("serializes multiline and special-character mise env values safely and cleans up temp files on failure or empty toolchains", async () => {
    const dir = makeTempDir();
    const miseConfigPath = path.join(dir, "sdlc-mise.toml");
    const miseProfileEnvPath = path.join(dir, "sdlc-mise-env.sh");
    fs.writeFileSync(miseProfileEnvPath, "export STALE=1\n", "utf8");

    const env: Record<string, string | undefined> = {
      SDLC_BASE_PATH: "/usr/local/bin:/usr/bin",
      PATH: "/usr/local/bin:/usr/bin:/cache/cargo/bin:/opt/sdlc-runtime/bin",
    };

    await runPreflight(
      makeRuntime({ toolchains: { pnpm: "9.15.0" } }),
      () => {},
      {
        env,
        miseConfigPath,
        miseProfileEnvPath,
        execCommand: async (bin, args) => {
          if (bin === "sh") return okResult();
          if (bin === "mise" && args[0] === "env") {
            return okResult(
              JSON.stringify({
                PATH: "/cache/mise/installs/pnpm/9.15.0:/usr/local/bin:/usr/bin",
                MULTI_LINE: "line1\nline2 'quoted' $LITERAL",
                UNSET_ME: null,
              }),
            );
          }
          return okResult();
        },
      },
    );

    assert.equal(env.MULTI_LINE, "line1\nline2 'quoted' $LITERAL");
    assert.equal(
      env.PATH,
      "/cache/mise/installs/pnpm/9.15.0:/usr/local/bin:/usr/bin:/cache/cargo/bin:/opt/sdlc-runtime/bin",
    );

    const parsedBySh = execFileSync(
      "sh",
      ["-c", `. "$1" && printf '%s' "$MULTI_LINE"`, "_", miseProfileEnvPath],
      { encoding: "utf8" },
    );
    assert.equal(parsedBySh, "line1\nline2 'quoted' $LITERAL");

    // Re-running with empty toolchains removes stale mise files cleanly
    await runPreflight(makeRuntime({ toolchains: {} }), () => {}, {
      env,
      miseConfigPath,
      miseProfileEnvPath,
      execCommand: async () => okResult(),
    });
    assert.equal(fs.existsSync(miseConfigPath), false);
    assert.equal(fs.existsSync(miseProfileEnvPath), false);

    // Failed install removes temp mise files
    await assert.rejects(
      () =>
        runPreflight(makeRuntime({ toolchains: { pnpm: "9.15.0" } }), () => {}, {
          env,
          miseConfigPath,
          miseProfileEnvPath,
          execCommand: async (bin, args) => {
            if (bin === "sh") return okResult();
            // flock is available here, so the install runs as `flock … mise install --yes`.
            if (bin === "flock" || (bin === "mise" && args[0] === "install")) {
              return { exitCode: 1, stdout: "", stderr: "boom", timedOut: false, cancelled: false, durationMs: 1 };
            }
            return okResult();
          },
        }),
      /exited with code 1/,
    );
    assert.equal(fs.existsSync(miseConfigPath), false);
    assert.equal(fs.existsSync(miseProfileEnvPath), false);
  });

  it("serializes mise install with flock when flock is available", async () => {
    const dir = makeTempDir();
    const calls: Array<{ bin: string; args: readonly string[] }> = [];

    await runPreflight(
      makeRuntime({ toolchains: { node: "22" } }),
      () => {},
      {
        env: { PATH: "/usr/bin:/bin:/opt/sdlc-runtime/bin" },
        miseConfigPath: path.join(dir, "sdlc-mise.toml"),
        miseProfileEnvPath: path.join(dir, "sdlc-mise-env.sh"),
        execCommand: async (bin, args) => {
          calls.push({ bin, args });
          if (bin === "mise" && args[0] === "env") return okResult(JSON.stringify({}));
          return okResult();
        },
      },
    );

    const install = calls.find((call) => call.bin === "flock");
    assert.deepEqual(install?.args, ["/cache/.mise.lock", "mise", "install", "--yes"]);
    assert.equal(calls.some((call) => call.bin === "mise" && call.args[0] === "install"), false);
  });
});
