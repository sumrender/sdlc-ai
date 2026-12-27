import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { WorkerCompletePayload } from "@sdlc-ai/shared";
import type { RunTokenRefreshResult } from "./client.js";
import { CompletionOutbox, type CompletionOutcome } from "./completion-outbox.js";

function jsonResponse(status: number): Response {
  return new Response(JSON.stringify({ ok: status < 400 }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makePayload(runId: string): WorkerCompletePayload {
  return {
    runId,
    status: "COMPLETED",
    exitCode: 0,
    error: null,
    opencodeSessionId: "ses-1",
    durationMs: 1234,
    planner: null,
    review: null,
    testSummary: null,
    commandResults: [],
    commitSha: "a".repeat(40),
    changedFiles: ["src/a.ts"],
    artifacts: [],
    usage: null,
  };
}

interface ApiCall {
  url: string;
  auth: string | null;
  body: WorkerCompletePayload;
}

/** Fake control plane whose availability can be toggled. */
function makeApi(): { fetchImpl: typeof globalThis.fetch; calls: ApiCall[]; state: { up: boolean; status: number } } {
  const calls: ApiCall[] = [];
  const state = { up: false, status: 200 };
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const call: ApiCall = {
      url: String(input),
      auth: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)) as WorkerCompletePayload,
    };
    calls.push(call);
    if (!state.up) throw new TypeError("fetch failed: ECONNREFUSED");
    return jsonResponse(state.status);
  };
  return { fetchImpl, calls, state };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const fast = { baseDelayMs: 2, maxDelayMs: 8, requestTimeoutMs: 1000 };
const completeUrl = "http://api.test/internal/runs/r-1/complete";

describe("CompletionOutbox", () => {
  const tempDirs: string[] = [];
  const outboxes: CompletionOutbox[] = [];

  function makeStateDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-outbox-test-"));
    tempDirs.push(dir);
    return path.join(dir, "completions");
  }

  function track(outbox: CompletionOutbox): CompletionOutbox {
    outboxes.push(outbox);
    return outbox;
  }

  afterEach(async () => {
    await Promise.all(outboxes.splice(0).map((o) => o.stop()));
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("holds a completion in memory and on disk through an outage and delivers it once the API is back", async () => {
    const stateDir = makeStateDir();
    const api = makeApi();
    const settled: Array<[string, CompletionOutcome]> = [];
    const outbox = track(
      new CompletionOutbox({
        ...fast,
        stateDir,
        fetchImpl: api.fetchImpl,
        onSettled: (runId, outcome) => settled.push([runId, outcome]),
      }),
    );

    const delivery = outbox.enqueue({ runId: "r-1", completeUrl, payload: makePayload("r-1"), runToken: "secret-run-token" });
    await waitFor(() => api.calls.length >= 4);

    // Still pending after more attempts than the old 3-attempt limit.
    assert.equal(outbox.size, 1);
    assert.equal(outbox.has("r-1"), true);
    assert.deepEqual(outbox.pendingRunIds(), ["r-1"]);
    assert.deepEqual(settled, []);

    const files = fs.readdirSync(stateDir);
    assert.deepEqual(files, ["r-1.json"]);
    const onDisk = fs.readFileSync(path.join(stateDir, "r-1.json"), "utf8");
    assert.equal(onDisk.includes("secret-run-token"), false, "the run token must never be written to disk");
    assert.deepEqual((JSON.parse(onDisk) as { payload: WorkerCompletePayload }).payload, makePayload("r-1"));
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(path.join(stateDir, "r-1.json")).mode & 0o777, 0o600);
    }

    api.state.up = true;
    assert.equal(await delivery, "delivered");
    assert.equal(outbox.size, 0);
    assert.deepEqual(fs.readdirSync(stateDir), []);
    assert.deepEqual(settled, [["r-1", "delivered"]]);
    assert.deepEqual(api.calls.at(-1)?.body, makePayload("r-1"));
    assert.equal(api.calls.at(-1)?.auth, "Bearer secret-run-token");
  });

  it("reports a run whose completion is malformed as FAILED instead of throwing", async () => {
    const api = makeApi();
    api.state.up = true;
    const outbox = track(new CompletionOutbox({ stateDir: makeStateDir(), fetchImpl: api.fetchImpl, ...fast }));
    const payload = { ...makePayload("r-1"), exitCode: 0.5 };
    assert.equal(await outbox.enqueue({ runId: "r-1", completeUrl, payload, runToken: "tok" }), "delivered");
    assert.equal(api.calls.length, 1);
    assert.equal(api.calls[0]?.body.runId, "r-1");
    assert.equal(api.calls[0]?.body.status, "FAILED");
    assert.match(String(api.calls[0]?.body.error), /invalid completion \(exitCode\)/);
  });

  it("is idempotent per run: enqueueing the same run twice sends one logical completion", async () => {
    const api = makeApi();
    const outbox = track(new CompletionOutbox({ ...fast, stateDir: makeStateDir(), fetchImpl: api.fetchImpl }));
    const first = outbox.enqueue({ runId: "r-1", completeUrl, payload: makePayload("r-1"), runToken: "tok" });
    const second = outbox.enqueue({ runId: "r-1", completeUrl, payload: makePayload("r-1"), runToken: "tok" });
    assert.equal(first, second);
    assert.equal(outbox.size, 1);
    api.state.up = true;
    assert.equal(await first, "delivered");
    assert.equal(api.calls.filter((c) => c.auth === "Bearer tok").length, api.calls.length);
  });

  it("a restarted daemon resends completions left on disk, minting a fresh run token first", async () => {
    const stateDir = makeStateDir();
    const api = makeApi();

    // First daemon process: API is down, then the daemon stops.
    const before = new CompletionOutbox({ ...fast, stateDir, fetchImpl: api.fetchImpl });
    const pendingOutcome = before.enqueue({ runId: "r-1", completeUrl, payload: makePayload("r-1"), runToken: "old-token" });
    await waitFor(() => api.calls.length >= 2);
    await before.stop();
    assert.equal(await pendingOutcome, "aborted");
    assert.deepEqual(fs.readdirSync(stateDir), ["r-1.json"], "a stopped outbox keeps the completion on disk");

    // Second daemon process: API is back.
    api.state.up = true;
    const callsBefore = api.calls.length;
    const refreshedFor: string[] = [];
    const settled: Array<[string, CompletionOutcome]> = [];
    const after = track(
      new CompletionOutbox({
        ...fast,
        stateDir,
        fetchImpl: api.fetchImpl,
        refreshRunToken: async (runId): Promise<RunTokenRefreshResult> => {
          refreshedFor.push(runId);
          return { kind: "refreshed", token: "fresh-token" };
        },
        onSettled: (runId, outcome) => settled.push([runId, outcome]),
      }),
    );
    assert.deepEqual(after.restore(), ["r-1"]);
    assert.equal(after.has("r-1"), true);
    await waitFor(() => settled.length === 1);

    assert.deepEqual(settled, [["r-1", "delivered"]]);
    assert.deepEqual(refreshedFor, ["r-1"]);
    assert.equal(api.calls.length, callsBefore + 1);
    assert.equal(api.calls.at(-1)?.auth, "Bearer fresh-token");
    assert.deepEqual(api.calls.at(-1)?.body, makePayload("r-1"));
    assert.deepEqual(fs.readdirSync(stateDir), []);
  });

  it("drops a restored completion when the control plane refuses to mint a token (run no longer active)", async () => {
    const stateDir = makeStateDir();
    const api = makeApi();
    const before = new CompletionOutbox({ ...fast, stateDir, fetchImpl: api.fetchImpl });
    void before.enqueue({ runId: "r-1", completeUrl, payload: makePayload("r-1"), runToken: "old" });
    await before.stop();

    api.state.up = true;
    const callsBefore = api.calls.length;
    const settled: Array<[string, CompletionOutcome]> = [];
    const after = track(
      new CompletionOutbox({
        ...fast,
        stateDir,
        fetchImpl: api.fetchImpl,
        refreshRunToken: async () => ({ kind: "rejected" }),
        onSettled: (runId, outcome) => settled.push([runId, outcome]),
      }),
    );
    after.restore();
    await waitFor(() => settled.length === 1);
    assert.deepEqual(settled, [["r-1", "rejected"]]);
    assert.equal(api.calls.length, callsBefore, "no completion may be posted without a valid token");
    assert.deepEqual(fs.readdirSync(stateDir), []);
  });

  it("does not retry a non-retryable 4xx and removes the persisted file", async () => {
    const stateDir = makeStateDir();
    const api = makeApi();
    api.state.up = true;
    api.state.status = 400;
    const outbox = track(new CompletionOutbox({ ...fast, stateDir, fetchImpl: api.fetchImpl }));
    const outcome = await outbox.enqueue({ runId: "r-1", completeUrl, payload: makePayload("r-1"), runToken: "tok" });
    assert.equal(outcome, "rejected");
    assert.equal(api.calls.length, 1);
    assert.equal(outbox.size, 0);
    assert.deepEqual(fs.readdirSync(stateDir), []);
  });

  it("gives up after the bounded window and reports the completion as expired", async () => {
    const stateDir = makeStateDir();
    const api = makeApi();
    const outbox = track(new CompletionOutbox({ ...fast, stateDir, fetchImpl: api.fetchImpl, maxWindowMs: 60 }));
    const outcome = await outbox.enqueue({ runId: "r-1", completeUrl, payload: makePayload("r-1"), runToken: "tok" });
    assert.equal(outcome, "expired");
    assert.ok(api.calls.length >= 2);
    assert.equal(outbox.size, 0);
    assert.deepEqual(fs.readdirSync(stateDir), []);
  });

  it("kick() retries immediately and drain() reports whether everything was delivered", async () => {
    const api = makeApi();
    const outbox = track(
      new CompletionOutbox({ stateDir: null, fetchImpl: api.fetchImpl, baseDelayMs: 60_000, maxDelayMs: 60_000 }),
    );
    void outbox.enqueue({ runId: "r-1", completeUrl, payload: makePayload("r-1"), runToken: "tok" });
    await waitFor(() => api.calls.length === 1);

    // Sleeping in a 30-60s backoff: a bounded drain times out and reports pending work.
    assert.equal(await outbox.drain(30), false);
    assert.equal(api.calls.length, 1);

    api.state.up = true;
    outbox.kick();
    assert.equal(await outbox.drain(2000), true);
    assert.equal(api.calls.length, 2);
  });

  it("ignores corrupt files when restoring", () => {
    const stateDir = makeStateDir();
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "broken.json"), "{not json");
    fs.writeFileSync(path.join(stateDir, "leftover.json.123.tmp"), "partial");
    const outbox = track(new CompletionOutbox({ ...fast, stateDir, fetchImpl: makeApi().fetchImpl }));
    assert.deepEqual(outbox.restore(), []);
    assert.deepEqual(fs.readdirSync(stateDir), []);
  });
});
