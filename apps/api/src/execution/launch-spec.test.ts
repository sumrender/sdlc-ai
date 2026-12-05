import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SandboxError } from "../errors.js";
import type { LaunchRunRequest } from "../ports.js";
import { prepareLaunchSpec } from "./launch-spec.js";

function makeRequest(overrides: Partial<LaunchRunRequest> = {}): LaunchRunRequest {
  return {
    orgId: "11111111-1111-4111-8111-111111111111",
    runId: "run-1",
    taskId: "task-1",
    projectId: "project-1",
    projectSlug: "demo-app",
    stageId: "stage-1",
    stageKind: "DEVELOPMENT",
    image: "node:22-alpine",
    resources: { cpu: 0.5, memoryMb: 1024 },
    sidecars: [
      {
        name: "postgres",
        image: "postgres:16",
        ports: [5432],
        env: { POSTGRES_PASSWORD: "${{ secrets.DB_PASSWORD }}" },
        readyTimeoutSec: 60,
      },
    ],
    env: { TASK_SECRET: "${{ secrets.DB_PASSWORD }}" },
    resolvedSecrets: { DB_PASSWORD: "hunter2" },
    runSpecUrl: "http://api/internal/runs/run-1/spec",
    runToken: "run-token",
    ...overrides,
  };
}

describe("prepareLaunchSpec", () => {
  it("resolves sidecar secrets and keeps worker env minimal", () => {
    const prepared = prepareLaunchSpec(makeRequest(), { SDLC_CACHE_ROOT: "/mnt/sdlc-cache/demo-app" });

    assert.deepEqual(prepared.workerEnv, {
      SDLC_RUN_SPEC_URL: "http://api/internal/runs/run-1/spec",
      SDLC_RUN_TOKEN: "run-token",
      SDLC_CACHE_ROOT: "/mnt/sdlc-cache/demo-app",
    });
    // req.env must never be forwarded to the worker (templates resolve in-process).
    assert.ok(!("TASK_SECRET" in prepared.workerEnv));

    assert.equal(prepared.sidecars.length, 1);
    assert.deepEqual(prepared.sidecars[0]?.env, { POSTGRES_PASSWORD: "hunter2" });
    assert.deepEqual(prepared.sidecars[0]?.ports, [5432]);
  });

  it("rejects duplicate sidecar names", () => {
    const sidecar = {
      name: "redis",
      image: "redis:7",
      ports: [6379],
      env: {},
      readyTimeoutSec: 60,
    };
    assert.throws(
      () => prepareLaunchSpec(makeRequest({ sidecars: [sidecar, { ...sidecar }] })),
      (err: unknown) => err instanceof SandboxError && /Duplicate sidecar name/.test(err.message),
    );
  });

  it("rejects invalid identifiers and images", () => {
    assert.throws(() => prepareLaunchSpec(makeRequest({ orgId: "bad:org" })), SandboxError);
    assert.throws(() => prepareLaunchSpec(makeRequest({ runId: "-bad" })), SandboxError);
    assert.throws(() => prepareLaunchSpec(makeRequest({ projectSlug: "bad/slug" })), SandboxError);
    assert.throws(() => prepareLaunchSpec(makeRequest({ image: "-rm" })), SandboxError);
  });

  it("throws when a referenced secret is missing", () => {
    assert.throws(
      () => prepareLaunchSpec(makeRequest({ resolvedSecrets: {} })),
      /Missing required secrets: DB_PASSWORD/,
    );
  });

  it("populates SDLC_SANDBOX_* env when launching a task sandbox", () => {
    const prepared = prepareLaunchSpec(
      makeRequest({
        runId: "sb-1",
        sandbox: {
          sandboxId: "sb-1",
          sandboxSpecUrl: "http://api/internal/sandboxes/sb-1/spec",
          sandboxToken: "sb-token",
        },
      }),
    );

    assert.deepEqual(prepared.workerEnv, {
      SDLC_SANDBOX_ID: "sb-1",
      SDLC_SANDBOX_SPEC_URL: "http://api/internal/sandboxes/sb-1/spec",
      SDLC_SANDBOX_TOKEN: "sb-token",
    });
    assert.throws(
      () =>
        prepareLaunchSpec(
          makeRequest({
            sandbox: {
              sandboxId: "-bad",
              sandboxSpecUrl: "http://api/spec",
              sandboxToken: "tok",
            },
          }),
        ),
      SandboxError,
    );
  });
});
