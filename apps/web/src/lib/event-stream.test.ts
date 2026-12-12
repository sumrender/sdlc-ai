import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  connectEventStream,
  connectSseStream,
  probeResultForStatus,
  probeWith,
  reconnectDelayMs,
  type EventSourceLike,
  type EventStreamStatus,
  type StreamProbeResult,
  type VisibilitySource,
} from "./event-stream";

class FakeSource implements EventSourceLike {
  readyState = 0;
  onopen: EventSource["onopen"] = null;
  onerror: EventSource["onerror"] = null;
  closed = false;
  private readonly listeners = new Map<string, Array<(event: MessageEvent) => void>>();

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.call(this as unknown as EventSource, new Event("open"));
  }
  fail(): void {
    this.onerror?.call(this as unknown as EventSource, new Event("error"));
  }
  emit(type: string, data: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data } as MessageEvent);
  }
}

function harness(options: { probe?: () => Promise<StreamProbeResult>; hidden?: boolean } = {}) {
  const sources: FakeSource[] = [];
  const statuses: EventStreamStatus[] = [];
  let reconnects = 0;
  let hidden = options.hidden ?? false;
  const visibilityListeners = new Set<() => void>();
  const visibility: VisibilitySource = {
    isHidden: () => hidden,
    subscribe: (listener) => {
      visibilityListeners.add(listener);
      return () => visibilityListeners.delete(listener);
    },
  };
  const dispose = connectEventStream(
    "/api/events",
    {
      onMessage: () => {},
      onReconnect: () => (reconnects += 1),
      onStatus: (s) => statuses.push(s),
    },
    {
      createSource: () => {
        const source = new FakeSource();
        sources.push(source);
        return source;
      },
      retryDelayMs: 1000,
      maxRetryDelayMs: 8000,
      random: () => 1,
      visibility,
      ...(options.probe ? { probe: options.probe } : {}),
    },
  );
  return {
    sources,
    statuses,
    dispose,
    reconnects: () => reconnects,
    last: () => {
      const source = sources.at(-1);
      assert.ok(source);
      return source;
    },
    setHidden: (next: boolean) => {
      hidden = next;
      for (const listener of visibilityListeners) listener();
    },
    visibilityListenerCount: () => visibilityListeners.size,
  };
}

/** Lets awaited probe promises settle between timer ticks. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe("reconnectDelayMs", () => {
  it("doubles per attempt, is capped, and keeps jitter within [half, full]", () => {
    assert.equal(reconnectDelayMs(0, 1000, 30_000, () => 1), 1000);
    assert.equal(reconnectDelayMs(1, 1000, 30_000, () => 1), 2000);
    assert.equal(reconnectDelayMs(3, 1000, 30_000, () => 1), 8000);
    assert.equal(reconnectDelayMs(10, 1000, 30_000, () => 1), 30_000);
    assert.equal(reconnectDelayMs(1000, 1000, 30_000, () => 1), 30_000);
    assert.equal(reconnectDelayMs(2, 1000, 30_000, () => 0), 2000);
    assert.equal(reconnectDelayMs(2, 1000, 30_000, () => 0.5), 3000);
  });
});

describe("probe helpers", () => {
  it("maps auth and not-found statuses to fatal and everything else to retry", () => {
    for (const status of [401, 403, 404, 410]) assert.equal(probeResultForStatus(status), "fatal");
    for (const status of [400, 409, 429, 500, 502, 503]) assert.equal(probeResultForStatus(status), "retry");
  });

  it("probeWith reads the HTTP status off the thrown error", async () => {
    assert.equal(await probeWith(async () => "fine")(), "ok");
    assert.equal(await probeWith(async () => Promise.reject(Object.assign(new Error("gone"), { status: 404 })))(), "fatal");
    assert.equal(await probeWith(async () => Promise.reject(Object.assign(new Error("boom"), { status: 503 })))(), "retry");
    assert.equal(await probeWith(async () => Promise.reject(new TypeError("Failed to fetch")))(), "retry");
  });
});

describe("connectEventStream reconnects", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  it("closes the failed source and backs off exponentially up to the cap", async () => {
    const h = harness();
    assert.equal(h.sources.length, 1);

    const expectedDelays = [1000, 2000, 4000, 8000, 8000];
    for (const [index, delay] of expectedDelays.entries()) {
      const failing = h.last();
      failing.fail();
      assert.equal(failing.closed, true, "a failed source is closed so the browser cannot retry it on its own schedule");
      mock.timers.tick(delay - 1);
      await flush();
      assert.equal(h.sources.length, index + 1, `no reconnect before ${delay}ms (attempt ${index})`);
      mock.timers.tick(1);
      await flush();
      assert.equal(h.sources.length, index + 2, `reconnect after ${delay}ms (attempt ${index})`);
    }
    h.dispose();
  });

  it("resets the backoff after a successful open and reports the reconnect", async () => {
    const h = harness();
    h.last().open();
    h.last().fail();
    mock.timers.tick(1000);
    await flush();
    h.last().fail();
    mock.timers.tick(2000);
    await flush();
    assert.equal(h.sources.length, 3);
    h.last().open();
    assert.equal(h.reconnects(), 1);

    h.last().fail();
    mock.timers.tick(1000);
    await flush();
    assert.equal(h.sources.length, 4, "delay is back to the base after an open");
    assert.deepEqual(h.statuses.slice(0, 3), ["connecting", "open", "reconnecting"]);
    h.dispose();
  });

  it("stops permanently when the probe reports a fatal status", async () => {
    let probes = 0;
    const h = harness({
      probe: async () => {
        probes += 1;
        return "fatal";
      },
    });
    h.last().open();
    h.last().fail();
    mock.timers.tick(1000);
    await flush();

    assert.equal(probes, 1);
    assert.equal(h.sources.length, 1, "no new EventSource after a fatal probe");
    assert.equal(h.statuses.at(-1), "closed");
    assert.equal(h.visibilityListenerCount(), 0);

    mock.timers.tick(120_000);
    await flush();
    assert.equal(probes, 1, "never probes or reconnects again");
    assert.equal(h.sources.length, 1);
    h.dispose();
  });

  it("keeps backing off without opening while the probe cannot reach the API", async () => {
    const results: StreamProbeResult[] = ["retry", "retry", "ok"];
    let probes = 0;
    const h = harness({
      probe: async () => {
        probes += 1;
        return results.shift() ?? "ok";
      },
    });
    h.last().fail();
    mock.timers.tick(1000);
    await flush();
    assert.equal(probes, 1);
    assert.equal(h.sources.length, 1);
    mock.timers.tick(2000);
    await flush();
    assert.equal(probes, 2);
    assert.equal(h.sources.length, 1);
    mock.timers.tick(4000);
    await flush();
    assert.equal(probes, 3);
    assert.equal(h.sources.length, 2);
    h.dispose();
  });

  it("treats a probe that throws as retry, not as fatal", async () => {
    const h = harness({
      probe: async () => {
        throw new Error("probe exploded");
      },
    });
    h.last().fail();
    mock.timers.tick(1000);
    await flush();
    assert.notEqual(h.statuses.at(-1), "closed");
    assert.equal(h.sources.length, 1);
    h.dispose();
  });

  it("does not reconnect while the tab is hidden and resumes when it is shown", async () => {
    let probes = 0;
    const h = harness({
      probe: async () => {
        probes += 1;
        return "ok";
      },
    });
    h.last().open();
    h.setHidden(true);
    h.last().fail();
    mock.timers.tick(60_000);
    await flush();
    assert.equal(h.sources.length, 1, "no reconnect while hidden");
    assert.equal(probes, 0, "no probe while hidden");

    h.setHidden(false);
    await flush();
    assert.equal(probes, 1);
    assert.equal(h.sources.length, 2);
    h.dispose();
  });

  it("dispose cancels a pending reconnect and removes the visibility listener", async () => {
    const h = harness();
    h.last().fail();
    h.dispose();
    mock.timers.tick(60_000);
    await flush();
    assert.equal(h.sources.length, 1);
    assert.equal(h.visibilityListenerCount(), 0);
    assert.notEqual(h.statuses.at(-1), "closed");
  });
});

describe("connectSseStream", () => {
  it("routes named events to their handlers and reports first open vs reconnect", () => {
    const sources: FakeSource[] = [];
    const lines: string[] = [];
    const opens: boolean[] = [];
    const dispose = connectSseStream(
      "/api/logs",
      {
        events: { log: (data) => lines.push(data) },
        onOpen: ({ reconnected }) => opens.push(reconnected),
      },
      {
        createSource: () => {
          const source = new FakeSource();
          sources.push(source);
          return source;
        },
        visibility: { isHidden: () => false, subscribe: () => () => {} },
      },
    );
    const source = sources[0];
    assert.ok(source);
    source.open();
    source.emit("log", "one");
    source.emit("log", 42);
    source.emit("other", "ignored");
    assert.deepEqual(lines, ["one"]);
    assert.deepEqual(opens, [false]);

    dispose();
    source.emit("log", "after dispose");
    assert.deepEqual(lines, ["one"]);
    assert.equal(source.closed, true);
  });
});
