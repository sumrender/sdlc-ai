import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_RUNTIME_IMAGE, stopAvailability } from "@sdlc-ai/shared";
import { FakeExecutionPlane } from "../fakes/index.js";

process.env.DATABASE_URL ??= "postgres://sdlc:sdlc@127.0.0.1:5432/sdlc_test";

describe("stopAvailability", () => {
  it("allows stopping a RUNNING or PAUSED task", () => {
    assert.deepEqual(stopAvailability({ status: "RUNNING" }), { allowed: true });
    assert.deepEqual(stopAvailability({ status: "PAUSED" }), { allowed: true });
  });

  it("refuses READY, WAITING, FAILED, and COMPLETED tasks", () => {
    for (const status of ["READY", "WAITING", "FAILED", "COMPLETED"] as const) {
      const result = stopAvailability({ status });
      assert.equal(result.allowed, false);
      assert.match(result.allowed ? "" : result.reason, /RUNNING/);
    }
  });
});

describe("FakeExecutionPlane stop and sweepOrphans lifecycle", () => {
  it("stops an active execution and prevents scheduled worker callbacks from firing", async () => {
    let completed = false;
    const plane = new FakeExecutionPlane({ stepDelayMs: 40 });
    plane.setCallbacks({
      getRunSpec: async () => null,
      onLogs: async () => {},
      onComplete: async () => {
        completed = true;
      },
    });

    const handle = await plane.launch({
      runId: "run-stop-1",
      orgId: "org-1",
      taskId: "task-stop-1",
      projectId: "proj-1",
      projectSlug: "demo",
      stageId: "planning",
      stageKind: "PLANNING",
      image: DEFAULT_RUNTIME_IMAGE,
      resources: { cpu: 2, memoryMb: 4096 },
      sidecars: [],
      env: {},
      resolvedSecrets: {},
      runSpecUrl: "http://127.0.0.1:4000/internal/runs/run-stop-1/spec",
      runToken: "tok",
    });

    assert.equal((await plane.inspect(handle.executionRef)).state, "RUNNING");
    await plane.stop(handle.executionRef);
    assert.equal((await plane.inspect(handle.executionRef)).state, "EXITED");

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(completed, false);
  });

  it("sweeps only inactive execution refs", async () => {
    const plane = new FakeExecutionPlane({ stepDelayMs: 200 });
    const h1 = await plane.launch({
      runId: "run-keep",
      orgId: "org-1",
      taskId: "t1",
      projectId: "p1",
      projectSlug: "demo",
      stageId: "planning",
      stageKind: "PLANNING",
      image: DEFAULT_RUNTIME_IMAGE,
      resources: { cpu: 2, memoryMb: 4096 },
      sidecars: [],
      env: {},
      resolvedSecrets: {},
      runSpecUrl: "http://127.0.0.1:4000/internal/runs/run-keep/spec",
      runToken: "tok",
    });
    const h2 = await plane.launch({
      runId: "run-orphan",
      orgId: "org-1",
      taskId: "t2",
      projectId: "p1",
      projectSlug: "demo",
      stageId: "planning",
      stageKind: "PLANNING",
      image: DEFAULT_RUNTIME_IMAGE,
      resources: { cpu: 2, memoryMb: 4096 },
      sidecars: [],
      env: {},
      resolvedSecrets: {},
      runSpecUrl: "http://127.0.0.1:4000/internal/runs/run-orphan/spec",
      runToken: "tok",
    });

    await plane.sweepOrphans(new Set([h1.executionRef]));
    assert.equal((await plane.inspect(h1.executionRef)).state, "RUNNING");
    assert.equal((await plane.inspect(h2.executionRef)).state, "MISSING");

    await plane.stop(h1.executionRef);
  });
});
