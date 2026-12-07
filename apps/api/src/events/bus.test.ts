import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SseMessage } from "@sdlc-ai/shared";
import type { DbScope, DbTx, SystemDb, TenantDb } from "../db/tenant.js";
import {
  EventBus,
  MAX_PG_NOTIFY_BYTES,
  SDLC_EVENTS_CHANNEL,
  messageOrgId,
  messageProjectId,
  messageTaskId,
  serializeForNotify,
} from "./bus.js";

const ORG_1 = "11111111-1111-4111-8111-111111111111";
const PROJ_1 = "33333333-3333-4333-8333-333333333333";
const TASK_1 = "44444444-4444-4444-8444-444444444444";

describe("serializeForNotify", () => {
  it("truncates huge agent_output lines strictly below 8000 bytes", () => {
    const hugeLine = "x".repeat(25_000);
    const msg: SseMessage = {
      kind: "agent_output",
      orgId: ORG_1,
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
    assert.equal(parsed.orgId, ORG_1);
  });

  it("truncates huge event payloads strictly below 8000 bytes", () => {
    const msg: SseMessage = {
      kind: "event",
      orgId: ORG_1,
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
    assert.equal(parsed.orgId, ORG_1);
  });

  it("accounts for multi-byte UTF-8 emojis and JSON escaping without exceeding byte budget", () => {
    const trickyLine = '😀"\\'.repeat(4000);
    const msg: SseMessage = {
      kind: "agent_output",
      orgId: ORG_1,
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

  it("compacts oversized agent_chat payloads with truncated: true below 8000 bytes", () => {
    const msg: SseMessage = {
      kind: "agent_chat",
      orgId: ORG_1,
      projectId: PROJ_1,
      taskId: TASK_1,
      item: {
        id: "chat-1",
        taskId: TASK_1,
        agentRunId: "run-1",
        seq: 1,
        itemKey: "tool-1",
        kind: "tool",
        role: "assistant",
        text: "Run verification " + "a".repeat(12_000),
        toolName: "bash",
        toolStatus: "completed",
        toolInput: { command: "pnpm test", extra: "b".repeat(8_000) },
        toolOutput: "ok\n".repeat(10_000),
        durationMs: 250,
        delivery: null,
        skillName: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    };

    const payload = serializeForNotify(msg);
    const byteLen = Buffer.byteLength(payload, "utf8");
    assert.ok(byteLen <= MAX_PG_NOTIFY_BYTES, `expected <= ${MAX_PG_NOTIFY_BYTES}, got ${byteLen}`);
    const parsed = JSON.parse(payload) as Extract<SseMessage, { kind: "agent_chat" }>;
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.item.toolOutput, null);
    assert.equal(parsed.item.toolInput, null);
    assert.match(parsed.item.text ?? "", /\[truncated\]$/);
  });
});

describe("EventBus LISTEN/NOTIFY and org-scoped isolation", () => {
  it("delivers org-scoped output/usage in-process and drops messages with empty orgId", () => {
    const testBus = new EventBus();
    const received: SseMessage[] = [];
    const unsub = testBus.subscribe((msg) => received.push(msg));

    // Unbound task without explicit orgId must NOT publish to SSE
    testBus.output("task-unbound", { agentRunId: "run-1" }, "should drop");
    testBus.usage("task-unbound", "run-1", {
      inputTokens: 1,
      outputTokens: 1,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: null,
      pricingTier: null,
    });
    assert.equal(received.length, 0);

    // Bound task resolves orgId + projectId automatically
    testBus.bindTaskScope("task-1", ORG_1, "proj-1");
    testBus.output("task-1", { agentRunId: "run-1" }, "hello local");
    testBus.usage("task-1", "run-1", {
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.01,
      pricingTier: "paid",
    });

    unsub();
    testBus.output("task-1", { agentRunId: "run-1" }, "after unsub");

    assert.equal(received.length, 2);
    assert.equal(received[0]?.kind, "agent_output");
    assert.equal(messageOrgId(received[0]!), ORG_1);
    assert.equal(messageProjectId(received[0]!), "proj-1");
    assert.equal(messageTaskId(received[0]!), "task-1");
    if (received[0]?.kind === "agent_output") {
      assert.equal(received[0].line, "hello local");
    }
    assert.equal(received[1]?.kind, "agent_usage");
    assert.equal(messageOrgId(received[1]!), ORG_1);
  });

  it("persists events inside dbScope.forOrg(orgId) and resolves scope via dbScope.system() when omitted", async () => {
    const forOrgCalls: string[] = [];
    let systemCalls = 0;
    const insertedRows: Array<{ orgId: string; taskId: string; type: string }> = [];

    const fakeTx = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ orgId: ORG_1, projectId: PROJ_1 }],
          }),
        }),
      }),
      insert: () => ({
        values: (vals: { orgId: string; taskId: string; type: string; payload: Record<string, unknown> }) => {
          insertedRows.push({ orgId: vals.orgId, taskId: vals.taskId, type: vals.type });
          return {
            returning: async () => [
              {
                id: "55555555-5555-4555-8555-555555555555",
                orgId: vals.orgId,
                taskId: vals.taskId,
                type: vals.type,
                payload: vals.payload,
                createdAt: new Date("2026-01-01T00:00:00.000Z"),
              },
            ],
          };
        },
      }),
    } as unknown as DbTx;

    const dbScope: DbScope = {
      forOrg(orgId: string): TenantDb {
        forOrgCalls.push(orgId);
        return {
          orgId,
          query: async <T>(fn: (tx: DbTx) => Promise<T>) => fn(fakeTx),
          transaction: async <T>(fn: (tx: DbTx) => Promise<T>) => fn(fakeTx),
        };
      },
      system(): SystemDb {
        return {
          query: async <T>(fn: (tx: DbTx) => Promise<T>) => {
            systemCalls += 1;
            return fn(fakeTx);
          },
          transaction: async <T>(fn: (tx: DbTx) => Promise<T>) => {
            systemCalls += 1;
            return fn(fakeTx);
          },
        };
      },
    };

    const testBus = new EventBus(dbScope);
    const received: SseMessage[] = [];
    testBus.subscribe((msg) => received.push(msg));

    const row = await testBus.emit(TASK_1, "TASK_CREATED", { hello: "world" });
    assert.equal(systemCalls, 1);
    assert.deepEqual(forOrgCalls, [ORG_1]);
    assert.deepEqual(insertedRows, [{ orgId: ORG_1, taskId: TASK_1, type: "TASK_CREATED" }]);
    assert.equal(row.orgId, ORG_1);
    assert.equal(received.length, 1);
    assert.equal(received[0]?.kind, "event");
    assert.equal(messageOrgId(received[0]!), ORG_1);
    assert.equal(messageProjectId(received[0]!), PROJ_1);

    // Subsequent emit uses cached taskScope without querying system() again
    await testBus.emit(TASK_1, "STAGE_ENTERED", { stageId: "plan" }, { orgId: ORG_1, projectId: PROJ_1 });
    assert.equal(systemCalls, 1);
    assert.deepEqual(forOrgCalls, [ORG_1, ORG_1]);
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
      orgId: ORG_1,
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
    assert.equal(received[0]?.orgId, ORG_1);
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
      orgId: ORG_1,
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
      assert.equal(received[0].orgId, ORG_1);
    }
    await testBus.close();
  });
});
