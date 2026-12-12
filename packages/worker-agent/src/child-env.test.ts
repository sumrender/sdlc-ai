import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { ComponentSchema, VerifyConfigSchema } from "@sdlc-ai/shared";
import { buildChildEnv, consumeCredentialEnv } from "./child-env.js";
import { OpenCodeServerManager } from "./harness/opencode-server.js";
import { withSupervisedProcesses } from "./process-supervisor.js";
import { runCommand, runShell } from "./shell.js";

const SANDBOX_TOKEN = "sandbox-token-must-not-leak";
const RUN_TOKEN = "run-token-must-not-leak";

/** Control-plane variables as the container runtime would inject them. */
const INJECTED: Record<string, string> = {
  SDLC_SANDBOX_TOKEN: SANDBOX_TOKEN,
  SDLC_RUN_TOKEN: RUN_TOKEN,
  SDLC_SANDBOX_TOKEN_FILE: "/tmp/does-not-matter",
  SDLC_SANDBOX_ID: "sb-123",
  SDLC_SANDBOX_SPEC_URL: "http://api.internal/internal/sandboxes/sb-123/spec",
  SDLC_RUN_SPEC_URL: "http://api.internal/internal/runs/r-1/spec",
  SDLC_BASE_PATH: "/usr/bin:/bin",
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe("child process environment", () => {
  const saved = new Map<string, string | undefined>();
  const tempDirs: string[] = [];

  function injectIntoProcessEnv(): void {
    for (const [key, value] of Object.entries(INJECTED)) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
  }

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-child-env-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drops inherited SDLC_* control-plane variables but keeps the non-secret allowlist and ordinary env", () => {
    const env = buildChildEnv(undefined, { ...INJECTED, PATH: "/usr/bin", HOME: "/root", SDLC_CACHE_DIR: "/cache" });
    assert.equal(env.SDLC_SANDBOX_TOKEN, undefined);
    assert.equal(env.SDLC_RUN_TOKEN, undefined);
    assert.equal(env.SDLC_SANDBOX_TOKEN_FILE, undefined);
    assert.equal(env.SDLC_SANDBOX_ID, undefined);
    assert.equal(env.SDLC_SANDBOX_SPEC_URL, undefined);
    assert.equal(env.SDLC_RUN_SPEC_URL, undefined);
    assert.equal(env.SDLC_BASE_PATH, "/usr/bin:/bin");
    assert.equal(env.SDLC_CACHE_DIR, "/cache");
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.HOME, "/root");
  });

  it("lets explicit overrides through, except the control-plane token variables themselves", () => {
    const env = buildChildEnv(
      {
        SDLC_GIT_ASKPASS_TOKEN: "git-only",
        SDLC_EXTERNAL_SERVER: "1",
        // e.g. a caller that passes a copy of process.env as overrides
        SDLC_SANDBOX_TOKEN: SANDBOX_TOKEN,
        SDLC_RUN_TOKEN: RUN_TOKEN,
        SDLC_RUN_TOKEN_FILE: "/tmp/x",
        HOME: undefined,
      },
      { HOME: "/root", PATH: "/usr/bin" },
    );
    assert.equal(env.SDLC_GIT_ASKPASS_TOKEN, "git-only");
    assert.equal(env.SDLC_EXTERNAL_SERVER, "1");
    assert.equal(env.SDLC_SANDBOX_TOKEN, undefined);
    assert.equal(env.SDLC_RUN_TOKEN, undefined);
    assert.equal(env.SDLC_RUN_TOKEN_FILE, undefined);
    assert.equal("HOME" in env, false);
    assert.equal(env.PATH, "/usr/bin");
  });

  it("a command spawned through runCommand/runShell cannot see the sandbox or run token", async () => {
    injectIntoProcessEnv();

    const viaCommand = await runCommand(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"]);
    assert.equal(viaCommand.exitCode, 0);
    const childEnv = JSON.parse(viaCommand.stdout) as Record<string, string>;
    assert.equal(childEnv.SDLC_SANDBOX_TOKEN, undefined);
    assert.equal(childEnv.SDLC_RUN_TOKEN, undefined);
    assert.equal(childEnv.SDLC_SANDBOX_SPEC_URL, undefined);
    assert.equal(childEnv.SDLC_BASE_PATH, "/usr/bin:/bin");
    assert.equal(viaCommand.stdout.includes(SANDBOX_TOKEN), false);
    assert.equal(viaCommand.stdout.includes(RUN_TOKEN), false);

    // Setup/test commands run through `bash -lc`; also covers callers that pass process.env as overrides.
    const viaShell = await runShell("env", { env: { ...process.env, EXTRA: "1" } });
    assert.equal(viaShell.exitCode, 0);
    assert.match(viaShell.stdout, /^EXTRA=1$/m);
    assert.equal(viaShell.stdout.includes(SANDBOX_TOKEN), false);
    assert.equal(viaShell.stdout.includes(RUN_TOKEN), false);
  });

  it("a supervised preview/verify process cannot see the sandbox or run token", async () => {
    injectIntoProcessEnv();
    const dir = makeTempDir();
    const envFile = path.join(dir, "env.json");
    const port = await freePort();
    const scriptPath = path.join(dir, "server.cjs");
    fs.writeFileSync(
      scriptPath,
      `
const http = require("node:http");
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));
http.createServer((_req, res) => { res.writeHead(200); res.end("ok"); }).listen(${port}, "127.0.0.1");
`,
      "utf8",
    );

    const comp = ComponentSchema.parse({ id: "web", name: "Web" });
    const verify = VerifyConfigSchema.parse({
      runner: "generic",
      processes: [
        {
          name: "env-server",
          command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`,
          readyUrl: `http://127.0.0.1:${port}`,
          readyTimeoutSec: 10,
        },
      ],
      tests: [{ name: "noop", command: "true" }],
    });

    let logPaths: readonly string[] = [];
    try {
      const raw = await withSupervisedProcesses(
        dir,
        comp,
        verify,
        {},
        { APP_SETTING: "visible" },
        () => undefined,
        async (paths) => {
          logPaths = paths;
          return fs.readFileSync(envFile, "utf8");
        },
      );
      const childEnv = JSON.parse(raw) as Record<string, string>;
      assert.equal(childEnv.APP_SETTING, "visible");
      assert.equal(childEnv.SDLC_SANDBOX_TOKEN, undefined);
      assert.equal(childEnv.SDLC_RUN_TOKEN, undefined);
      assert.equal(raw.includes(SANDBOX_TOKEN), false);
      assert.equal(raw.includes(RUN_TOKEN), false);
    } finally {
      for (const lp of logPaths) fs.rmSync(lp, { force: true });
    }
  });

  it("`opencode serve` is spawned without control-plane tokens and only gets the local proxy key", async () => {
    injectIntoProcessEnv();
    const dir = makeTempDir();
    const envFile = path.join(dir, "opencode-env.json");
    // Stand-in for the opencode binary: records its environment and answers the readiness probe.
    const fakeOpencode = path.join(dir, "fake-opencode.cjs");
    fs.writeFileSync(
      fakeOpencode,
      `#!${process.execPath}
const http = require("node:http");
const fs = require("node:fs");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
fs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));
http.createServer((req, res) => {
  if (req.url === "/api/event") { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(": ok\\n\\n"); return; }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end("{}");
}).listen(port, "127.0.0.1");
`,
      { encoding: "utf8", mode: 0o755 },
    );

    const mgr = new OpenCodeServerManager({
      opencodeBin: fakeOpencode,
      configSpec: {
        models: ["opencode/big-pickle"],
        llmProxyUrl: "http://127.0.0.1:1/llm",
        localApiKey: "local-proxy-key",
      },
      startupTimeoutMs: 10_000,
    });
    try {
      await mgr.ensureStarted();
      const raw = fs.readFileSync(envFile, "utf8");
      const childEnv = JSON.parse(raw) as Record<string, string>;
      assert.equal(childEnv.OPENCODE_API_KEY, "local-proxy-key");
      assert.ok(childEnv.OPENCODE_SERVER_PASSWORD);
      assert.equal(childEnv.SDLC_SANDBOX_TOKEN, undefined);
      assert.equal(childEnv.SDLC_RUN_TOKEN, undefined);
      assert.equal(raw.includes(SANDBOX_TOKEN), false);
      assert.equal(raw.includes(RUN_TOKEN), false);
      // The generated opencode config must not embed a control-plane token either.
      const cfg = fs.readFileSync(childEnv.OPENCODE_CONFIG!, "utf8");
      assert.equal(cfg.includes(SANDBOX_TOKEN), false);
      assert.equal(cfg.includes(RUN_TOKEN), false);
    } finally {
      await mgr.stop();
    }
  });

  it("consumeCredentialEnv returns the token once and removes it from the given env and process.env", () => {
    saved.set("SDLC_SANDBOX_TOKEN", process.env.SDLC_SANDBOX_TOKEN);
    process.env.SDLC_SANDBOX_TOKEN = SANDBOX_TOKEN;

    // Daemon entrypoint passes process.env itself.
    assert.equal(consumeCredentialEnv(process.env, "SDLC_SANDBOX_TOKEN"), SANDBOX_TOKEN);
    assert.equal(process.env.SDLC_SANDBOX_TOKEN, undefined);
    assert.equal(consumeCredentialEnv(process.env, "SDLC_SANDBOX_TOKEN"), undefined);

    // A caller-supplied env object is scrubbed too, and the matching process.env entry with it.
    process.env.SDLC_SANDBOX_TOKEN = SANDBOX_TOKEN;
    const custom: NodeJS.ProcessEnv = { SDLC_SANDBOX_TOKEN: SANDBOX_TOKEN, OTHER: "x" };
    assert.equal(consumeCredentialEnv(custom, "SDLC_SANDBOX_TOKEN"), SANDBOX_TOKEN);
    assert.deepEqual(custom, { OTHER: "x" });
    assert.equal(process.env.SDLC_SANDBOX_TOKEN, undefined);
  });

  it("consumeCredentialEnv reads the bootstrap-provided token file and deletes it", () => {
    const dir = makeTempDir();
    const tokenFile = path.join(dir, "SDLC_SANDBOX_TOKEN");
    fs.writeFileSync(tokenFile, `${SANDBOX_TOKEN}\n`, { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { SDLC_SANDBOX_TOKEN_FILE: tokenFile };

    assert.equal(consumeCredentialEnv(env, "SDLC_SANDBOX_TOKEN"), SANDBOX_TOKEN);
    assert.equal(fs.existsSync(tokenFile), false);
    assert.deepEqual(env, {});
  });
});
