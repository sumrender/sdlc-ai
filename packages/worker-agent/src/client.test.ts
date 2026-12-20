import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkerCompletePayload } from "@sdlc-ai/shared";
import {
  backoffDelayMs,
  ChatBatcher,
  CompletionDeliveryError,
  decodeJwtExpiryMs,
  LogBatcher,
  postComplete,
  type RunTokenRefreshResult,
  postPreviewReady,
} from "./client.js";

type FetchCall = { url: string; auth: string | null; body: unknown };
type Responder = (call: FetchCall, index: number) => Response | Promise<Response>;

function jsonResponse(status: number, body: unknown = { ok: status < 400 }): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** `fetch` stand-in that records calls and answers from `responder` (throwing = network error). */
function makeFetch(responder: Responder): { fetchImpl: typeof globalThis.fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const call: FetchCall = {
      url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      auth: headers.get("authorization"),
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null,
    };
    calls.push(call);
    return responder(call, calls.length - 1);
  };
  return { fetchImpl, calls };
}

function makeJwt(expEpochSec: number): string {
  const enc = (obj: unknown): string => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ exp: expEpochSec, runId: "r-1" })}.sig`;
}

const payload: WorkerCompletePayload = {
  runId: "r-1",
  status: "COMPLETED",
  exitCode: 0,
  error: null,
  opencodeSessionId: null,
  durationMs: 10,
  planner: null,
  review: null,
  testSummary: null,
  commandResults: [],
  commitSha: null,
  changedFiles: [],
  artifacts: [],
  usage: null,
};
const spec = { completeUrl: "http://api.test/internal/runs/r-1/complete" };
/** Fast retry settings so outage scenarios run in milliseconds. */
const fast = { baseDelayMs: 2, maxDelayMs: 8, requestTimeoutMs: 1000 };

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("backoffDelayMs / decodeJwtExpiryMs", () => {
  it("grows exponentially, is capped, and jitters within [cap/2, cap]", () => {
    assert.equal(backoffDelayMs(1, 1000, 30_000, () => 1), 1000);
    assert.equal(backoffDelayMs(1, 1000, 30_000, () => 0), 500);
    assert.equal(backoffDelayMs(3, 1000, 30_000, () => 1), 4000);
    assert.equal(backoffDelayMs(10, 1000, 30_000, () => 1), 30_000);
    assert.equal(backoffDelayMs(10, 1000, 30_000, () => 0), 15_000);
    assert.equal(backoffDelayMs(500, 1000, 30_000, () => 1), 30_000);
  });

  it("reads exp from a JWT and returns null for opaque tokens", () => {
    assert.equal(decodeJwtExpiryMs(makeJwt(1_900_000_000)), 1_900_000_000_000);
    assert.equal(decodeJwtExpiryMs("opaque-token"), null);
    assert.equal(decodeJwtExpiryMs("a.b.c"), null);
  });
});

describe("postComplete (durable completion delivery)", () => {
  it("keeps retrying through a control-plane outage (network errors + 5xx) and then delivers", async () => {
    const retries: number[] = [];
    const { fetchImpl, calls } = makeFetch((_call, i) => {
      if (i < 3) throw new TypeError("fetch failed: ECONNREFUSED");
      if (i < 6) return jsonResponse(503);
      return jsonResponse(200);
    });

    await postComplete(spec, payload, "tok", {
      ...fast,
      fetchImpl,
      onRetry: ({ attempt }) => retries.push(attempt),
    });

    // The old implementation gave up after 3 attempts; this outage needs 7.
    assert.equal(calls.length, 7);
    assert.deepEqual(retries, [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(calls[6]?.body, payload);
    assert.equal(calls[6]?.auth, "Bearer tok");
  });

  it("retries 429 and 408", async () => {
    const { fetchImpl, calls } = makeFetch((_call, i) => jsonResponse(i === 0 ? 429 : i === 1 ? 408 : 200));
    await postComplete(spec, payload, "tok", { ...fast, fetchImpl });
    assert.equal(calls.length, 3);
  });

  it("does not retry non-retryable 4xx responses", async () => {
    for (const status of [400, 403, 404, 409, 422]) {
      const { fetchImpl, calls } = makeFetch(() => jsonResponse(status, { error: "nope" }));
      await assert.rejects(
        postComplete(spec, payload, "tok", { ...fast, fetchImpl }),
        (err: unknown) =>
          err instanceof CompletionDeliveryError && err.reason === "rejected" && err.status === status,
      );
      assert.equal(calls.length, 1, `status ${status} must not be retried`);
    }
  });

  it("on 401 refreshes the run token once and resends immediately with the new token", async () => {
    let refreshes = 0;
    const { fetchImpl, calls } = makeFetch((call) => jsonResponse(call.auth === "Bearer fresh" ? 200 : 401));
    await postComplete(spec, payload, "stale", {
      ...fast,
      fetchImpl,
      refreshToken: async (): Promise<RunTokenRefreshResult> => {
        refreshes += 1;
        return { kind: "refreshed", token: "fresh" };
      },
    });
    assert.equal(refreshes, 1);
    assert.deepEqual(
      calls.map((c) => c.auth),
      ["Bearer stale", "Bearer fresh"],
    );
  });

  it("treats 401 as final when there is no refresh path or the refresh is refused", async () => {
    const noRefresh = makeFetch(() => jsonResponse(401));
    await assert.rejects(
      postComplete(spec, payload, "tok", { ...fast, fetchImpl: noRefresh.fetchImpl }),
      (err: unknown) => err instanceof CompletionDeliveryError && err.reason === "rejected",
    );
    assert.equal(noRefresh.calls.length, 1);

    const refused = makeFetch(() => jsonResponse(401));
    await assert.rejects(
      postComplete(spec, payload, "tok", {
        ...fast,
        fetchImpl: refused.fetchImpl,
        refreshToken: async () => ({ kind: "rejected" }),
      }),
      (err: unknown) => err instanceof CompletionDeliveryError && err.reason === "rejected",
    );
    assert.equal(refused.calls.length, 1);
  });

  it("keeps retrying a 401 with backoff while the refresh endpoint is unreachable, then recovers", async () => {
    let refreshCalls = 0;
    const { fetchImpl, calls } = makeFetch((call) => jsonResponse(call.auth === "Bearer fresh" ? 200 : 401));
    await postComplete(spec, payload, "stale", {
      ...fast,
      fetchImpl,
      refreshToken: async (): Promise<RunTokenRefreshResult> => {
        refreshCalls += 1;
        return refreshCalls < 3 ? { kind: "unavailable" } : { kind: "refreshed", token: "fresh" };
      },
    });
    assert.equal(refreshCalls, 3);
    assert.equal(calls.at(-1)?.auth, "Bearer fresh");
  });

  it("obtains a token through the refresh path when none is available (completion restored from disk)", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(200));
    await postComplete(spec, payload, null, {
      ...fast,
      fetchImpl,
      refreshToken: async () => ({ kind: "refreshed", token: "minted" }),
    });
    assert.deepEqual(
      calls.map((c) => c.auth),
      ["Bearer minted"],
    );
  });

  it("gives up with reason=expired once the bounded window elapses", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(503));
    const startedAt = Date.now();
    await assert.rejects(
      postComplete(spec, payload, "tok", { ...fast, fetchImpl, maxWindowMs: 60 }),
      (err: unknown) => err instanceof CompletionDeliveryError && err.reason === "expired",
    );
    assert.ok(calls.length >= 2, "must retry within the window");
    assert.ok(Date.now() - startedAt < 2000);
  });

  it("without a refresh path the window is bounded by the run token's own expiry", async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(503));
    // Token already expired: retrying for the default 30 minutes could never succeed.
    const expired = makeJwt(Math.floor(Date.now() / 1000) - 60);
    await assert.rejects(
      postComplete(spec, payload, expired, { ...fast, fetchImpl }),
      (err: unknown) => err instanceof CompletionDeliveryError && err.reason === "expired",
    );
    assert.equal(calls.length, 1);
  });

  it("stops with reason=aborted when the caller's signal fires mid-backoff", async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse(503));
    const ac = new AbortController();
    const promise = postComplete(spec, payload, "tok", {
      fetchImpl,
      baseDelayMs: 60_000,
      maxDelayMs: 60_000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(
      promise,
      (err: unknown) => err instanceof CompletionDeliveryError && err.reason === "aborted",
    );
  });
});

describe("LogBatcher delivery", () => {
  function entriesOf(call: FetchCall): Array<{ seq: number; line: string; stream: string }> {
    return (call.body as { entries: Array<{ seq: number; line: string; stream: string }> }).entries;
  }

  it("retries a failed batch with the same seqs instead of dropping it, then continues in order", async () => {
    let healthy = false;
    const { fetchImpl, calls } = makeFetch((_call, i) => {
      if (healthy) return jsonResponse(200);
      if (i === 0) throw new TypeError("fetch failed");
      return jsonResponse(502);
    });
    const batcher = new LogBatcher({
      runId: "r-1",
      logUrl: "http://api.test/logs",
      runToken: "tok",
      fetchImpl,
      mirrorToConsole: false,
      flushIntervalMs: 5,
      retryBaseMs: 2,
      retryMaxMs: 6,
    });

    batcher.push("line-1");
    batcher.push("line-2");
    await waitFor(() => calls.length >= 3);
    // Still undelivered: nothing was dropped while the API is down.
    assert.equal(batcher.backlogSize, 2);
    batcher.push("line-3");

    healthy = true;
    await batcher.close({ drainTimeoutMs: 2000 });
    assert.equal(batcher.backlogSize, 0);

    const failed = entriesOf(calls[0]!);
    assert.deepEqual(failed.map((e) => e.line), ["line-1", "line-2"]);
    // Every retry of the first batch is byte-for-byte the same batch.
    for (const call of calls.slice(1, -2)) {
      assert.deepEqual(entriesOf(call), failed);
    }
    const delivered = calls.filter((_c, i) => i >= calls.length - 2).flatMap(entriesOf);
    assert.deepEqual(delivered.map((e) => e.line), ["line-1", "line-2", "line-3"]);
    assert.deepEqual(delivered.map((e) => e.seq), [0, 1, 2]);
  });

  it("bounds the backlog with drop-oldest and emits a single 'N lines dropped' marker", async () => {
    let healthy = false;
    const { fetchImpl, calls } = makeFetch(() => (healthy ? jsonResponse(200) : jsonResponse(503)));
    const batcher = new LogBatcher({
      runId: "r-1",
      logUrl: "http://api.test/logs",
      runToken: "tok",
      fetchImpl,
      mirrorToConsole: false,
      flushIntervalMs: 60_000,
      maxBatchSize: 1000,
      maxQueueEntries: 5,
      retryBaseMs: 2,
      retryMaxMs: 4,
    });

    for (let i = 1; i <= 12; i += 1) batcher.push(`line-${i}`);
    assert.equal(batcher.backlogSize, 5);

    healthy = true;
    await batcher.close({ drainTimeoutMs: 2000 });

    const delivered = calls.flatMap(entriesOf);
    const markers = delivered.filter((e) => e.line.includes("dropped"));
    assert.equal(markers.length, 1);
    assert.match(markers[0]!.line, /7 log lines dropped/);
    assert.equal(markers[0]!.stream, "system");
    assert.equal(delivered[0], markers[0]);
    assert.deepEqual(
      delivered.filter((e) => !e.line.includes("dropped")).map((e) => e.line),
      ["line-8", "line-9", "line-10", "line-11", "line-12"],
    );
  });

  it("drops a batch the control plane rejects as invalid (4xx) instead of retrying it forever", async () => {
    const { fetchImpl, calls } = makeFetch((_call, i) => jsonResponse(i === 0 ? 400 : 200));
    const batcher = new LogBatcher({
      runId: "r-1",
      logUrl: "http://api.test/logs",
      runToken: "tok",
      fetchImpl,
      mirrorToConsole: false,
      flushIntervalMs: 60_000,
    });
    batcher.push("bad");
    await batcher.flush();
    batcher.push("good");
    await batcher.close();
    assert.equal(calls.length, 2);
    assert.deepEqual(entriesOf(calls[1]!).map((e) => e.line), ["good"]);
  });

  it("uses a refreshed run token for retries after a 401", async () => {
    const { fetchImpl, calls } = makeFetch((call) => jsonResponse(call.auth === "Bearer new" ? 200 : 401));
    const batcher = new LogBatcher({
      runId: "r-1",
      logUrl: "http://api.test/logs",
      runToken: "old",
      fetchImpl,
      mirrorToConsole: false,
      flushIntervalMs: 60_000,
      retryBaseMs: 2,
      retryMaxMs: 4,
    });
    batcher.push("line");
    await batcher.flush();
    assert.equal(batcher.backlogSize, 1);
    batcher.updateRunToken("new");
    await batcher.close({ drainTimeoutMs: 2000 });
    assert.equal(batcher.backlogSize, 0);
    assert.equal(calls.at(-1)?.auth, "Bearer new");
  });

  it("close() returns after the drain timeout during an outage and keeps retrying in the background", async () => {
    let healthy = false;
    const { fetchImpl, calls } = makeFetch(() => (healthy ? jsonResponse(200) : jsonResponse(503)));
    const batcher = new LogBatcher({
      runId: "r-1",
      logUrl: "http://api.test/logs",
      runToken: "tok",
      fetchImpl,
      mirrorToConsole: false,
      flushIntervalMs: 5,
      retryBaseMs: 2,
      retryMaxMs: 6,
    });
    batcher.push("late");
    const startedAt = Date.now();
    await batcher.close({ drainTimeoutMs: 40, lingerMs: 5000 });
    assert.ok(Date.now() - startedAt < 1500, "close must not block for the whole outage");
    assert.equal(batcher.backlogSize, 1);

    healthy = true;
    await waitFor(() => batcher.backlogSize === 0);
    assert.deepEqual(entriesOf(calls.at(-1)!).map((e) => e.line), ["late"]);
  });
});

describe("ChatBatcher delivery", () => {
  function eventsOf(call: FetchCall): Array<{ seq: number; text: string; kind: string; itemKey?: string | null }> {
    return (call.body as { events: Array<{ seq: number; text: string; kind: string; itemKey?: string | null }> })
      .events;
  }

  it("retries a failed batch unchanged and delivers later updates afterwards", async () => {
    let healthy = false;
    const { fetchImpl, calls } = makeFetch(() => {
      if (healthy) return jsonResponse(200);
      throw new TypeError("fetch failed");
    });
    const batcher = new ChatBatcher({
      runId: "r-1",
      chatUrl: "http://api.test/chat",
      runToken: "tok",
      fetchImpl,
      flushIntervalMs: 5,
      retryBaseMs: 2,
      retryMaxMs: 6,
    });

    batcher.push({ kind: "assistant", role: "assistant", itemKey: "text:1", text: "Hel" });
    await waitFor(() => calls.length >= 2);
    assert.equal(batcher.backlogSize, 1);
    batcher.push({ kind: "assistant", role: "assistant", itemKey: "text:1", text: "Hello" });

    healthy = true;
    await batcher.close({ drainTimeoutMs: 2000 });
    assert.equal(batcher.backlogSize, 0);

    assert.deepEqual(eventsOf(calls[1]!), eventsOf(calls[0]!));
    const delivered = calls.slice(-2).flatMap(eventsOf);
    assert.deepEqual(delivered.map((e) => e.text), ["Hel", "Hello"]);
  });

  it("bounds the backlog with drop-oldest and a single dropped-events marker", async () => {
    let healthy = false;
    const { fetchImpl, calls } = makeFetch(() => (healthy ? jsonResponse(200) : jsonResponse(503)));
    const batcher = new ChatBatcher({
      runId: "r-1",
      chatUrl: "http://api.test/chat",
      runToken: "tok",
      fetchImpl,
      flushIntervalMs: 60_000,
      maxBatchSize: 1000,
      maxQueueEntries: 3,
      retryBaseMs: 2,
      retryMaxMs: 4,
    });
    for (let i = 1; i <= 8; i += 1) batcher.push({ kind: "assistant", role: "assistant", text: `msg-${i}` });
    assert.equal(batcher.backlogSize, 3);

    healthy = true;
    await batcher.close({ drainTimeoutMs: 2000 });
    const delivered = calls.flatMap(eventsOf);
    const markers = delivered.filter((e) => e.kind === "system");
    assert.equal(markers.length, 1);
    assert.match(markers[0]!.text, /5 chat events dropped/);
    assert.deepEqual(
      delivered.filter((e) => e.kind !== "system").map((e) => e.text),
      ["msg-6", "msg-7", "msg-8"],
    );
  });
});

describe("postPreviewReady", () => {
  const payload = { targetPort: 3000, bridgePort: 4000 };

  it("fails fast on a non-429 4xx response", async () => {
    let calls = 0;
    const fetchImpl: typeof globalThis.fetch = async () => {
      calls += 1;
      return new Response("bad", { status: 400, statusText: "Bad Request" });
    };
    await assert.rejects(
      () => postPreviewReady("http://cp/preview-ready", "tok", payload, fetchImpl),
      /postPreviewReady failed \(400/,
    );
    assert.equal(calls, 1);
  });

  it("retries network errors and 5xx responses until success", async () => {
    let calls = 0;
    const fetchImpl: typeof globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) throw new Error("ECONNRESET");
      if (calls === 2) return new Response("oops", { status: 503 });
      return new Response(null, { status: 204 });
    };
    await postPreviewReady("http://cp/preview-ready", "tok", payload, fetchImpl);
    assert.equal(calls, 3);
  });
});
