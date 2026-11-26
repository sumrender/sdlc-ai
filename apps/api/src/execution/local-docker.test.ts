import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { LaunchRunRequest } from "../ports.js";
import type { ExecResult } from "../sandbox/process.js";
import { LocalDockerExecutor, type ProcessRunner } from "./local-docker.js";

interface RecordedDockerCall {
  bin: string;
  args: string[];
  envFileSnapshot?: { path: string; content: string; mode: number };
}

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-docker-test-"));
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function baseLaunchRequest(overrides: Partial<LaunchRunRequest> = {}): LaunchRunRequest {
  return {
    runId: "12345678-aaaa-bbbb-cccc-1234567890ab",
    taskId: "task-9999",
    projectId: "proj-1",
    projectSlug: "my-app",
    stageId: "dev",
    stageKind: "DEVELOPMENT",
    image: "sdlc-ai-sandbox:local",
    resources: { cpu: 2, memoryMb: 4096 },
    sidecars: [],
    env: { SHOULD_NOT_BE_IN_CONTAINER_ENV: "nope" },
    resolvedSecrets: { DB_PASS: "s3cr3t-db-pw" },
    runSpecUrl: "http://host.docker.internal:4000/internal/runs/12345678-aaaa-bbbb-cccc-1234567890ab/spec",
    runToken: "jwt-token-value",
    ...overrides,
  };
}

describe("LocalDockerExecutor", () => {
  it("launches worker and sidecars with --env-file (0600, cleaned up), isolated cache, no CI=1, and zero docker exec", async () => {
    const tempDir = makeTempDir();
    tempDirs.push(tempDir);

    const calls: RecordedDockerCall[] = [];
    const warnings: string[] = [];

    const mockRun: ProcessRunner = async (bin, args): Promise<ExecResult> => {
      const record: RecordedDockerCall = { bin, args };
      const envIdx = args.indexOf("--env-file");
      if (envIdx >= 0 && args[envIdx + 1]) {
        const envPath = args[envIdx + 1]!;
        const stat = fs.statSync(envPath);
        record.envFileSnapshot = {
          path: envPath,
          content: fs.readFileSync(envPath, "utf8"),
          mode: stat.mode & 0o777,
        };
      }
      calls.push(record);

      if (args[0] === "image" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "true\n", stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "container-id\n", stderr: "", timedOut: false };
    };

    const executor = new LocalDockerExecutor({
      dockerBin: "docker",
      execProcess: mockRun,
      tempDir,
      warn: (m) => warnings.push(m),
    });

    const handle = await executor.launch(
      baseLaunchRequest({
        sidecars: [
          {
            name: "postgres",
            image: "postgres:16-alpine",
            ports: [5432],
            env: { POSTGRES_PASSWORD: "${{ secrets.DB_PASS }}", POSTGRES_USER: "app" },
            command: ["postgres", "-c", "fsync=off"],
            readyTimeoutSec: 30,
          },
        ],
      }),
    );

    assert.equal(handle.executionRef, "sdlc-run-12345678");
    assert.equal(warnings.length, 0);

    // Zero docker exec calls anywhere
    assert.equal(calls.some((c) => c.args[0] === "exec"), false);

    // Temp env files must all be deleted in finally
    assert.deepEqual(fs.readdirSync(tempDir), []);

    const workerRun = calls.find((c) => c.args[0] === "run" && c.args.includes("sdlc-run-12345678"));
    assert.ok(workerRun, "worker docker run should be invoked");
    assert.equal(workerRun.args.includes("CI=1"), false);
    assert.equal(workerRun.args.some((a) => a.includes("CI=1")), false);
    assert.equal(workerRun.args.includes("--add-host=host.docker.internal:host-gateway"), true);
    assert.equal(workerRun.args.includes("--add-host=postgres:127.0.0.1"), true);
    assert.equal(workerRun.args.includes("sdlc-cache-my-app:/cache"), true);
    assert.equal(workerRun.args.includes("--cpus=2"), true);
    assert.equal(workerRun.args.includes("--memory=4096m"), true);
    assert.equal(workerRun.args.includes("sdlc.managed=true"), true);
    assert.equal(workerRun.args.includes("sdlc.run-id=12345678-aaaa-bbbb-cccc-1234567890ab"), true);
    assert.equal(workerRun.args.includes("sdlc.task-id=task-9999"), true);
    assert.deepEqual(workerRun.args.slice(-2), ["node", "/opt/sdlc-worker/worker-agent.mjs"]);

    // Worker env-file has 0600 permissions and ONLY SDLC_RUN_SPEC_URL + SDLC_RUN_TOKEN
    assert.equal(workerRun.envFileSnapshot?.mode, 0o600);
    assert.equal(
      workerRun.envFileSnapshot?.content,
      "SDLC_RUN_SPEC_URL=http://host.docker.internal:4000/internal/runs/12345678-aaaa-bbbb-cccc-1234567890ab/spec\nSDLC_RUN_TOKEN=jwt-token-value\n",
    );

    const sidecarRun = calls.find((c) => c.args[0] === "run" && c.args.includes("sdlc-sc-12345678-postgres"));
    assert.ok(sidecarRun, "sidecar docker run should be invoked");
    assert.equal(sidecarRun.args.includes("--network"), true);
    assert.equal(sidecarRun.args.includes("container:sdlc-run-12345678"), true);
    assert.equal(sidecarRun.args.includes("sdlc.sidecar=postgres"), true);
    assert.deepEqual(sidecarRun.args.slice(-4), ["postgres:16-alpine", "postgres", "-c", "fsync=off"]);
    assert.equal(sidecarRun.envFileSnapshot?.mode, 0o600);
    assert.equal(sidecarRun.envFileSnapshot?.content, "POSTGRES_PASSWORD=s3cr3t-db-pw\nPOSTGRES_USER=app\n");
  });

  it("warns cleanly when image lacks sdlc.compatible=true and cleans up worker if a sidecar fails", async () => {
    const tempDir = makeTempDir();
    tempDirs.push(tempDir);

    const calls: string[][] = [];
    const warnings: string[] = [];

    const mockRun: ProcessRunner = async (_bin, args): Promise<ExecResult> => {
      calls.push(args);
      if (args[0] === "image" && args[1] === "inspect") {
        return { exitCode: 0, stdout: "\n", stderr: "", timedOut: false };
      }
      if (args[0] === "run" && args.includes("sdlc-sc-12345678-redis")) {
        return { exitCode: 125, stdout: "", stderr: "image pull failed", timedOut: false };
      }
      if (args[0] === "ps") {
        return { exitCode: 0, stdout: "cid-worker\ncid-pg\n", stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "cid-ok\n", stderr: "", timedOut: false };
    };

    const executor = new LocalDockerExecutor({
      execProcess: mockRun,
      tempDir,
      warn: (m) => warnings.push(m),
    });

    await assert.rejects(
      () =>
        executor.launch(
          baseLaunchRequest({
            sidecars: [
              { name: "postgres", image: "postgres:16", ports: [5432], env: {}, readyTimeoutSec: 30 },
              { name: "redis", image: "redis:7", ports: [6379], env: {}, readyTimeoutSec: 30 },
            ],
          }),
        ),
      /docker run sidecar "redis" failed/,
    );

    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /sdlc\.compatible/);
    assert.deepEqual(fs.readdirSync(tempDir), []);

    const rmCall = calls.find((a) => a[0] === "rm" && a[1] === "-f");
    assert.ok(rmCall, "stop cleanup should run docker rm -f");
    assert.equal(rmCall.includes("cid-worker"), true);
    assert.equal(rmCall.includes("cid-pg"), true);
  });

  it("inspects container state into RUNNING, EXITED (with OOMKilled/Error), and MISSING", async () => {
    let nextResult: ExecResult = { exitCode: 0, stdout: '{"Running":true,"ExitCode":0,"OOMKilled":false,"Error":""}', stderr: "", timedOut: false };
    const executor = new LocalDockerExecutor({
      execProcess: async () => nextResult,
    });

    assert.deepEqual(await executor.inspect("sdlc-run-12345678"), {
      state: "RUNNING",
      exitCode: null,
      error: null,
    });

    nextResult = { exitCode: 0, stdout: '{"Running":false,"ExitCode":137,"OOMKilled":true,"Error":""}', stderr: "", timedOut: false };
    assert.deepEqual(await executor.inspect("sdlc-run-12345678"), {
      state: "EXITED",
      exitCode: 137,
      error: "Container OOMKilled",
    });

    nextResult = { exitCode: 1, stdout: "", stderr: "Error: No such object", timedOut: false };
    assert.deepEqual(await executor.inspect("sdlc-run-12345678"), {
      state: "MISSING",
    });
  });

  it("stop removes all containers matching sdlc.run-id label and sweepOrphans removes only inactive containers", async () => {
    const calls: string[][] = [];
    const mockRun: ProcessRunner = async (_bin, args): Promise<ExecResult> => {
      calls.push(args);
      if (args[0] === "inspect") {
        return { exitCode: 0, stdout: "12345678-aaaa-bbbb-cccc-1234567890ab\n", stderr: "", timedOut: false };
      }
      if (args[0] === "ps" && args.includes("-aq")) {
        return { exitCode: 0, stdout: "c-worker\nc-sidecar\n", stderr: "", timedOut: false };
      }
      if (args[0] === "ps" && args.includes("-a")) {
        return {
          exitCode: 0,
          stdout: [
            "id-active-runid\trun-active-1111\tsdlc-run-run-acti",
            "id-active-ref\trun-active-2222-full\tsdlc-sc-run-acti-pg",
            "id-orphan-1\trun-dead-9999\tsdlc-run-run-dead",
            "id-orphan-2\trun-dead-9999\tsdlc-sc-run-dead-redis",
          ].join("\n"),
          stderr: "",
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    };

    const executor = new LocalDockerExecutor({ execProcess: mockRun });

    await executor.stop("sdlc-run-12345678");
    const stopRm = calls.find((c) => c[0] === "rm");
    assert.ok(stopRm);
    assert.equal(stopRm.includes("c-worker"), true);
    assert.equal(stopRm.includes("c-sidecar"), true);

    calls.length = 0;
    await executor.sweepOrphans(new Set(["run-active-1111", "sdlc-run-run-acti"]));
    const sweepRm = calls.find((c) => c[0] === "rm");
    assert.ok(sweepRm);
    assert.deepEqual(sweepRm, ["rm", "-f", "id-orphan-1", "id-orphan-2"]);
  });

  it("rejects --env-file injection, unsafe projectSlug/sidecar names, duplicate sidecars, and flag injection", async () => {
    const tempDir = makeTempDir();
    tempDirs.push(tempDir);
    let spawnedDocker = false;

    const executor = new LocalDockerExecutor({
      tempDir,
      execProcess: async () => {
        spawnedDocker = true;
        return { exitCode: 0, stdout: "true\n", stderr: "", timedOut: false };
      },
    });

    // Env value containing newline injection
    await assert.rejects(
      () =>
        executor.launch(
          baseLaunchRequest({
            resolvedSecrets: { DB_PASS: "ok\nEVIL_VAR=1" },
            sidecars: [
              { name: "postgres", image: "postgres:16", ports: [5432], env: { PASS: "${{ secrets.DB_PASS }}" }, readyTimeoutSec: 30 },
            ],
          }),
        ),
      /newline or null bytes/,
    );

    // Env value containing NUL or CR in worker env (runToken)
    await assert.rejects(
      () => executor.launch(baseLaunchRequest({ runToken: "tok\rEVIL=1" })),
      /newline or null bytes/,
    );

    // Env key containing # or space or =
    await assert.rejects(
      () =>
        executor.launch(
          baseLaunchRequest({
            sidecars: [
              { name: "postgres", image: "postgres:16", ports: [5432], env: { "#COMMENT": "x" }, readyTimeoutSec: 30 },
            ],
          }),
        ),
      /Invalid environment variable name/,
    );

    // Unsafe projectSlug (volume mount injection)
    await assert.rejects(
      () => executor.launch(baseLaunchRequest({ projectSlug: "app:/etc/passwd" })),
      /Invalid projectSlug/,
    );

    // Unsafe sidecar.name (--add-host injection)
    await assert.rejects(
      () =>
        executor.launch(
          baseLaunchRequest({
            sidecars: [{ name: "db:127.0.0.1", image: "postgres:16", ports: [5432], env: {}, readyTimeoutSec: 30 }],
          }),
        ),
      /Invalid sidecar name/,
    );

    // Duplicate sidecar names
    await assert.rejects(
      () =>
        executor.launch(
          baseLaunchRequest({
            sidecars: [
              { name: "db", image: "postgres:16", ports: [5432], env: {}, readyTimeoutSec: 30 },
              { name: "db", image: "postgres:16", ports: [5433], env: {}, readyTimeoutSec: 30 },
            ],
          }),
        ),
      /Duplicate sidecar name/,
    );

    // Flag injection via image or stop/inspect
    await assert.rejects(
      () => executor.launch(baseLaunchRequest({ image: "--privileged" })),
      /Invalid worker image/,
    );
    await assert.rejects(() => executor.stop("--help"), /Invalid executionRef/);
    assert.deepEqual(await executor.inspect("--help"), { state: "MISSING" });

    assert.equal(spawnedDocker, false);
    assert.deepEqual(fs.readdirSync(tempDir), []);
  });

  it("does not sweep containers for a run whose launch() is currently in progress", async () => {
    const tempDir = makeTempDir();
    tempDirs.push(tempDir);

    let releaseSidecar!: () => void;
    const sidecarGate = new Promise<void>((resolve) => {
      releaseSidecar = resolve;
    });

    const rmCalls: string[][] = [];
    const executor = new LocalDockerExecutor({
      tempDir,
      execProcess: async (_bin, args) => {
        if (args[0] === "image" && args[1] === "inspect") {
          return { exitCode: 0, stdout: "true\n", stderr: "", timedOut: false };
        }
        if (args[0] === "run" && args.includes("sdlc-sc-run-infl-pg")) {
          await sidecarGate;
          return { exitCode: 0, stdout: "cid-sc\n", stderr: "", timedOut: false };
        }
        if (args[0] === "ps" && args.includes("-a")) {
          return {
            exitCode: 0,
            stdout: [
              "id-inflight\trun-inflight-1\tsdlc-run-run-infl",
              "id-dead\trun-dead-old\tsdlc-run-run-dead",
            ].join("\n"),
            stderr: "",
            timedOut: false,
          };
        }
        if (args[0] === "rm") {
          rmCalls.push(args);
        }
        return { exitCode: 0, stdout: "cid\n", stderr: "", timedOut: false };
      },
    });

    const launchPromise = executor.launch(
      baseLaunchRequest({
        runId: "run-inflight-1",
        sidecars: [{ name: "pg", image: "postgres:16", ports: [5432], env: {}, readyTimeoutSec: 30 }],
      }),
    );

    // Wait a tick so worker is running and sidecar is blocked at sidecarGate
    await new Promise((r) => setTimeout(r, 15));
    await executor.sweepOrphans(new Set());
    assert.deepEqual(rmCalls, [["rm", "-f", "id-dead"]]);

    releaseSidecar();
    const handle = await launchPromise;
    assert.equal(handle.executionRef, "sdlc-run-run-infl");
  });
});
