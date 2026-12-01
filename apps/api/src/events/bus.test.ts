import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SseMessage } from "@sdlc-ai/shared";

process.env.DATABASE_URL ??= "postgres://sdlc:sdlc@127.0.0.1:5432/sdlc_test";
const { EventBus, MAX_PG_NOTIFY_BYTES, SDLC_EVENTS_CHANNEL, serializeForNotify } = await import("./bus.js");

describe("serializeForNotify", () => {
  it("truncates huge agent_output lines strictly below 8000 bytes", () => {
    const hugeLine = "x".repeat(25_000);
    const msg: SseMessage = {
      kind: "agent_output",
      projectId: "proj-1",
      taskId: "task-1",
      agentRunId: "run-1",
      testRunId: null,
      line: hugeLine,
      at: "2026-01-01T00:00:00.000Z",
    };

    const payload = serializeForNotify(msg);
    const byteLen = Buffer.byteLength(payload, "utf8");
    assert.ok(byteLen <= MAX_PG_NOTIFY_BYTES, `expected <= ${MAX_PG_NOTIFY_BYTES}, got ${byteLen}`);
    assert.ok(byteLen < 8000);
    const parsed = JSON.parse(payload) as Extract<SseMessage, { kind: "agent_output" }>;
    assert.match(parsed.line, /\[truncated\]$/);
  });

  it("truncates huge event payloads strictly below 8000 bytes", () => {
    const msg: SseMessage = {
      kind: "event",
      projectId: "proj-1",
      event: {
        id: "evt-1",
        taskId: "task-1",
        type: "AGENT_RUN_COMPLETED",
        payload: { bigBlob: "y".repeat(20_000) },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    };

    const payload = serializeForNotify(msg);
    assert.ok(Buffer.byteLength(payload, "utf8") <= MAX_PG_NOTIFY_BYTES);
    const parsed = JSON.parse(payload) as Extract<SseMessage, { kind: "event" }>;
    assert.equal(parsed.event.payload._truncated, true);
  });

  it("accounts for multi-byte UTF-8 emojis and JSON escaping without exceeding byte budget", () => {
    const trickyLine = '😀"\\'.repeat(4000);
    const msg: SseMessage = {
      kind: "agent_output",
      projectId: "proj-1",
      taskId: "task-1",
      agentRunId: "run-1",
      testRunId: null,
      line: trickyLine,
      at: "2026-01-01T00:00:00.000Z",
    };

    const payload = serializeForNotify(msg);
    const byteLen = Buffer.byteLength(payload, "utf8");
    assert.ok(byteLen <= MAX_PG_NOTIFY_BYTES, `expected <= ${MAX_PG_NOTIFY_BYTES}, got ${byteLen}`);
    const parsed = JSON.parse(payload) as Extract<SseMessage, { kind: "agent_output" }>;
    assert.match(parsed.line, /\[truncated\]$/);
    assert.ok(parsed.line.startsWith('😀"\\'));
  });
});

describe("EventBus LISTEN/NOTIFY and in-process fallback", () => {
  it("delivers messages in-process when PG client is not connected", () => {
    const testBus = new EventBus();
    const received: SseMessage[] = [];
    const unsub = testBus.subscribe((msg) => received.push(msg));

    testBus.output("task-1", { agentRunId: "run-1" }, "hello local", "proj-1");
    unsub();
    testBus.output("task-1", { agentRunId: "run-1" }, "after unsub", "proj-1");

    assert.equal(received.length, 1);
    assert.equal(received[0]?.kind, "agent_output");
    if (received[0]?.kind === "agent_output") {
      assert.equal(received[0].line, "hello local");
      assert.equal(received[0].projectId, "proj-1");
    }
  });

  it("publishes via PG NOTIFY and fans out via PG LISTEN when connected", async () => {
    const testBus = new EventBus();
    const received: SseMessage[] = [];
    testBus.subscribe((msg) => received.push(msg));

    let listenCb: ((value: string) => void) | null = null;
    let unlistened = false;
    let ended = false;
    const notified: Array<{ channel: string; payload: string }> = [];

    await testBus.connect("postgres://fake/db", () => ({
      async listen(channel, onnotify) {
        assert.equal(channel, SDLC_EVENTS_CHANNEL);
        listenCb = onnotify;
        return {
          async unlisten() {
            unlistened = true;
          },
        };
      },
      async notify(channel, payload) {
        notified.push({ channel, payload });
        listenCb?.(payload);
      },
      async end() {
        ended = true;
      },
    }));

    await testBus.publish({
      kind: "agent_output",
      projectId: "proj-2",
      taskId: "task-2",
      agentRunId: null,
      testRunId: "test-1",
      line: "z".repeat(12_000),
      at: "2026-01-01T00:00:00.000Z",
    });

    assert.equal(notified.length, 1);
    assert.equal(notified[0]?.channel, SDLC_EVENTS_CHANNEL);
    assert.ok(Buffer.byteLength(notified[0]!.payload, "utf8") < 8000);
    assert.equal(received.length, 1);
    assert.equal(received[0]?.projectId, "proj-2");

    await testBus.close();
    assert.equal(unlistened, true);
    assert.equal(ended, true);
  });

  it("cleans up PG client on listen failure and falls back to in-process broadcast if NOTIFY fails", async () => {
    const testBus = new EventBus();
    let endedOnError = false;

    await assert.rejects(
      () =>
        testBus.connect("postgres://fake/fail", () => ({
          async listen() {
            throw new Error("listen failed");
          },
          async notify() {
            return undefined;
          },
          async end() {
            endedOnError = true;
          },
        })),
      /listen failed/,
    );
    assert.equal(endedOnError, true);

    const received: SseMessage[] = [];
    testBus.subscribe((msg) => received.push(msg));
    await testBus.connect("postgres://fake/notify-err", () => ({
      async listen() {
        return { async unlisten() {} };
      },
      async notify() {
        throw new Error("connection lost");
      },
      async end() {},
    }));

    await testBus.publish({
      kind: "agent_output",
      projectId: "proj-3",
      taskId: "task-3",
      agentRunId: "run-3",
      testRunId: null,
      line: "fallback works",
      at: "2026-01-01T00:00:00.000Z",
    });

    assert.equal(received.length, 1);
    if (received[0]?.kind === "agent_output") {
      assert.equal(received[0].line, "fallback works");
    }
    await testBus.close();
  });
});
