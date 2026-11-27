import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RunControlMonitor } from "./control.js";

describe("RunControlMonitor", () => {
  it("interrupts active segment on PAUSE, waits in PAUSED state, and resumes with STEER message", async () => {
    let fakeNow = 1000;
    let pollPhase: "pause" | "paused" | "steer" = "pause";
    const reportedStates: Array<{ state: string; acked: string[]; applied: string[]; inputTokens: number }> = [];

    const outerController = new AbortController();
    const monitor = new RunControlMonitor({
      runId: "run-1",
      controlUrl: "http://127.0.0.1:4000/internal/runs/run-1/control",
      stateUrl: "http://127.0.0.1:4000/internal/runs/run-1/state",
      runToken: "tok",
      outerController,
      usageReportIntervalMs: 3000,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
      },
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/control")) {
          if (pollPhase === "pause") {
            pollPhase = "paused";
            return new Response(
              JSON.stringify({
                controlState: "PAUSE_REQUESTED",
                commands: [
                  {
                    id: "cmd-pause",
                    agentRunId: "run-1",
                    taskId: "task-1",
                    seq: 1,
                    kind: "PAUSE",
                    message: null,
                    status: "PENDING",
                    createdAt: "2026-01-01T00:00:00Z",
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (pollPhase === "paused") {
            pollPhase = "steer";
            return new Response(
              JSON.stringify({
                controlState: "PAUSED",
                commands: [],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              controlState: "PAUSED",
              commands: [
                {
                  id: "cmd-steer",
                  agentRunId: "run-1",
                  taskId: "task-1",
                  seq: 2,
                  kind: "STEER",
                  message: "Use strict Zod schemas",
                  status: "PENDING",
                  createdAt: "2026-01-01T00:00:02Z",
                },
              ],
            }),
            { status: 200 },
          );
        }

        const body = JSON.parse(String(init?.body ?? "{}")) as {
          state: string;
          ackedCommandIds: string[];
          appliedCommandIds: string[];
          usage?: { inputTokens?: number };
        };
        reportedStates.push({
          state: body.state,
          acked: body.ackedCommandIds,
          applied: body.appliedCommandIds,
          inputTokens: body.usage?.inputTokens ?? 0,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    monitor.addStepUsage({
      inputTokens: 500,
      outputTokens: 120,
      reasoningTokens: 0,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      costUsd: 0.002,
    });

    const segSignal = monitor.beginSegment();
    assert.equal(segSignal.aborted, false);

    await monitor.pollOnce();
    assert.equal(segSignal.aborted, true);
    assert.equal(monitor.wasSegmentInterrupted(), true);
    assert.equal(monitor.isPauseRequested(), true);
    assert.equal(outerController.signal.aborted, false);

    const waitRes = await monitor.waitWhilePaused();
    assert.deepEqual(waitRes, { action: "resume", steerMessages: ["Use strict Zod schemas"] });
    assert.equal(monitor.getTotalPausedMs(), 2000);
    assert.equal(reportedStates[0]?.state, "PAUSED");
    assert.deepEqual(reportedStates[0]?.acked, ["cmd-pause"]);
    assert.equal(reportedStates[1]?.state, "RUNNING");
    assert.deepEqual(reportedStates[1]?.applied, ["cmd-steer"]);
    assert.equal(reportedStates[1]?.inputTokens, 500);
  });

  it("handles 1-click PAUSE_AND_STEER without staying paused and escalates CANCEL_REQUESTED to outer abort", async () => {
    let fakeNow = 0;
    let phase: "pause_and_steer" | "cancel" = "pause_and_steer";
    const outerController = new AbortController();

    const monitor = new RunControlMonitor({
      runId: "run-2",
      controlUrl: "http://127.0.0.1:4000/internal/runs/run-2/control",
      stateUrl: "http://127.0.0.1:4000/internal/runs/run-2/state",
      runToken: "tok",
      outerController,
      now: () => fakeNow,
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (!url.endsWith("/control")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
        if (phase === "pause_and_steer") {
          phase = "cancel";
          return new Response(
            JSON.stringify({
              controlState: "RUNNING",
              commands: [
                {
                  id: "cmd-ps",
                  agentRunId: "run-2",
                  taskId: "task-1",
                  seq: 1,
                  kind: "PAUSE_AND_STEER",
                  message: "Fix lint first",
                  status: "PENDING",
                  createdAt: "2026-01-01T00:00:00Z",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ controlState: "CANCEL_REQUESTED", commands: [] }), { status: 200 });
      },
    });

    const seg1 = monitor.beginSegment();
    await monitor.pollOnce();
    assert.equal(seg1.aborted, true);
    assert.equal(monitor.isPauseRequested(), false);
    assert.deepEqual(monitor.consumeSteerMessages(), ["Fix lint first"]);
    assert.equal(outerController.signal.aborted, false);

    const seg2 = monitor.beginSegment();
    await monitor.pollOnce();
    assert.equal(seg2.aborted, true);
    assert.equal(outerController.signal.aborted, true);
    assert.equal(monitor.isCancelled(), true);
  });

  it("cancels paused run when maxIdlePauseMs is exceeded", async () => {
    let fakeNow = 0;
    let firstPoll = true;
    const outerController = new AbortController();
    const logs: string[] = [];

    const monitor = new RunControlMonitor({
      runId: "run-3",
      controlUrl: "http://127.0.0.1:4000/internal/runs/run-3/control",
      stateUrl: "http://127.0.0.1:4000/internal/runs/run-3/state",
      runToken: "tok",
      outerController,
      log: (line) => logs.push(line),
      maxIdlePauseMs: 60_000,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
      },
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/control")) {
          if (firstPoll) {
            firstPoll = false;
            return new Response(
              JSON.stringify({
                controlState: "PAUSE_REQUESTED",
                commands: [
                  {
                    id: "cmd-p",
                    agentRunId: "run-3",
                    taskId: "task-1",
                    seq: 1,
                    kind: "PAUSE",
                    message: null,
                    status: "PENDING",
                    createdAt: "2026-01-01T00:00:00Z",
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ controlState: "PAUSED", commands: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const seg = monitor.beginSegment();
    await monitor.pollOnce();
    assert.equal(seg.aborted, true);
    assert.equal(monitor.isPauseRequested(), true);

    const waitRes = await monitor.waitWhilePaused();
    assert.equal(waitRes.action, "cancel");
    assert.match(waitRes.reason, /exceeded 1 minute idle limit/);
    assert.equal(outerController.signal.aborted, true);
    assert.ok(logs.some((l) => l.includes("exceeded 1 minute idle limit")));
  });

  it("queues multiple steers in seq order and re-queues acked/applied IDs when reportState returns HTTP 503", async () => {
    let stateAttempt = 0;
    const reportedBatches: Array<{ acked: string[]; applied: string[] }> = [];
    const outerController = new AbortController();

    const monitor = new RunControlMonitor({
      runId: "run-4",
      controlUrl: "http://127.0.0.1:4000/internal/runs/run-4/control",
      stateUrl: "http://127.0.0.1:4000/internal/runs/run-4/state",
      runToken: "tok",
      outerController,
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/control")) {
          return new Response(
            JSON.stringify({
              controlState: "RUNNING",
              commands: [
                {
                  id: "c-2",
                  agentRunId: "run-4",
                  taskId: "t1",
                  seq: 2,
                  kind: "PAUSE_AND_STEER",
                  message: "Second instruction",
                  status: "PENDING",
                  createdAt: "2026-01-01T00:00:02Z",
                },
                {
                  id: "c-1",
                  agentRunId: "run-4",
                  taskId: "t1",
                  seq: 1,
                  kind: "PAUSE_AND_STEER",
                  message: "First instruction",
                  status: "PENDING",
                  createdAt: "2026-01-01T00:00:01Z",
                },
              ],
            }),
            { status: 200 },
          );
        }

        stateAttempt += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          ackedCommandIds: string[];
          appliedCommandIds: string[];
        };
        if (stateAttempt === 1) {
          return new Response("Service Unavailable", { status: 503 });
        }
        reportedBatches.push({
          acked: body.ackedCommandIds,
          applied: body.appliedCommandIds,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    await monitor.pollOnce();
    assert.deepEqual(monitor.consumeSteerMessages(), ["First instruction", "Second instruction"]);

    // First reportState gets 503 -> must re-queue command IDs; second succeeds with all IDs intact
    await monitor.reportState("RUNNING");
    assert.equal(reportedBatches.length, 0);
    await monitor.reportState("RUNNING");
    assert.equal(reportedBatches.length, 1);
    assert.deepEqual(reportedBatches[0]!.acked.sort(), ["c-1", "c-2"]);
    assert.deepEqual(reportedBatches[0]!.applied.sort(), ["c-1", "c-2"]);
  });
});
