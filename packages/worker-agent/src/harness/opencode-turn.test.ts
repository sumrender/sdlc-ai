import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emptyTokenUsage, RunControlMonitor } from "../control.js";
import { OpenCodeServerManager, type SessionEventSubscriber } from "./opencode-server.js";
import { OpenCodeSessionApi } from "./opencode-session-api.js";
import { runOpenCodeTurn, type OpenCodeTurnOptions } from "./opencode-turn.js";
import { createSecretScrubber } from "./shared.js";

interface RecordedCall {
  path: string;
  body: unknown;
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A manager whose HTTP layer is replaced by `respond`, exposing the turn's event subscriber. */
class FakeServer extends OpenCodeServerManager {
  readonly calls: RecordedCall[] = [];
  subscriber: SessionEventSubscriber | null = null;

  constructor(respond: (path: string) => Promise<unknown> | unknown = () => ({})) {
    super({
      baseUrl: "http://opencode.test",
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/info") return new Response("{}");
        if (url.pathname === "/api/event") return new Promise<Response>(() => undefined);
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        this.calls.push({ path: url.pathname, body });
        return new Response(JSON.stringify(await respond(url.pathname)));
      },
    });
  }

  override subscribeSession(_sessionId: string, subscriber: SessionEventSubscriber): () => void {
    this.subscriber = subscriber;
    return () => {
      this.subscriber = null;
    };
  }

  paths(): string[] {
    return this.calls.map((c) => c.path);
  }
}

function turnOptions(server: FakeServer, overrides: Partial<OpenCodeTurnOptions> = {}): OpenCodeTurnOptions {
  return {
    server,
    sessions: new OpenCodeSessionApi(server),
    sessionId: "ses_1",
    prompt: "Do it",
    skill: null,
    timeoutMs: 60_000,
    signal: undefined,
    run: { repoDir: "/tmp/repo", onLine: () => undefined },
    scrubber: createSecretScrubber(["s3cret-value"]),
    totalUsage: emptyTokenUsage(),
    ...overrides,
  };
}

describe("runOpenCodeTurn", () => {
  it("interrupts again once an in-flight prompt lands after the abort", async () => {
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const server = new FakeServer(async (path) => {
      if (path.endsWith("/prompt")) await promptGate;
      return {};
    });
    await server.ensureStarted();
    const controller = new AbortController();
    const turn = runOpenCodeTurn(turnOptions(server, { signal: controller.signal }));
    await tick();
    controller.abort();

    const result = await turn;
    assert.equal(result.cancelled, true);
    assert.equal(result.exitCode, 1);
    await tick();
    assert.equal(server.paths().filter((p) => p.endsWith("/interrupt")).length, 1);
    releasePrompt();
    await tick();
    await tick();
    assert.equal(server.paths().filter((p) => p.endsWith("/interrupt")).length, 2);
    assert.equal(server.subscriber, null);
  });

  it("recovers the outcome, scrubbed text and usage over HTTP after an SSE reconnect", async () => {
    const server = new FakeServer((path) => {
      if (path === "/api/session/ses_1") {
        return { data: { id: "ses_1", outcome: "succeeded", cost: 0.5, tokens: { input: 10, output: 4 } } };
      }
      if (path === "/api/session/ses_1/message") {
        return { data: [{ type: "assistant", content: [{ type: "text", text: "Done s3cret-value" }] }] };
      }
      return {};
    });
    await server.ensureStarted();
    const lines: string[] = [];
    const totalUsage = emptyTokenUsage();
    const turn = runOpenCodeTurn(
      turnOptions(server, { totalUsage, run: { repoDir: "/tmp/repo", onLine: (line) => lines.push(line) } }),
    );
    server.subscriber?.onSseReconnect?.();

    const result = await turn;
    assert.equal(result.exitCode, 0);
    assert.equal(result.serverFailed, false);
    assert.match(result.text, /^Done /);
    assert.doesNotMatch(result.text + lines.join("\n"), /s3cret-value/);
    assert.equal(totalUsage.inputTokens, 10);
    assert.equal(totalUsage.costUsd, 0.5);
  });

  for (const endsOverSse of [true, false]) {
    it(`logs text that arrives over SSE while the outcome is read only once (turn ${endsOverSse ? "ends" : "does not end"} over SSE)`, async () => {
      let releaseMessages!: () => void;
      const messagesGate = new Promise<void>((resolve) => (releaseMessages = resolve));
      const server = new FakeServer(async (path) => {
        if (path === "/api/session/ses_1") return { data: { id: "ses_1", outcome: "succeeded" } };
        if (path === "/api/session/ses_1/message") {
          await messagesGate;
          return { data: [{ type: "assistant", content: [{ type: "text", text: "All done" }] }] };
        }
        return {};
      });
      await server.ensureStarted();
      const lines: string[] = [];
      const turn = runOpenCodeTurn(
        turnOptions(server, { run: { repoDir: "/tmp/repo", onLine: (line) => lines.push(line) } }),
      );
      const { subscriber } = server;
      subscriber?.onSseReconnect?.();
      while (!server.paths().includes("/api/session/ses_1/message")) await tick();

      subscriber?.onEvent({ type: "session.text.ended", data: { sessionID: "ses_1", assistantMessageID: "m1", ordinal: 0, text: "All done" } });
      if (endsOverSse) {
        subscriber?.onEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
        await turn;
      }
      releaseMessages();
      await turn;
      for (let i = 0; i < 10; i += 1) await tick();
      assert.equal(lines.filter((line) => line.includes("All done")).length, 1);
    });
  }

  it("ignores a resumed session's previous outcome until the new prompt has been accepted", async () => {
    let acceptPrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => (acceptPrompt = resolve));
    let accepted = false;
    const server = new FakeServer(async (path) => {
      if (path.endsWith("/prompt")) {
        await promptGate;
        accepted = true;
      }
      if (path === "/api/session/ses_1") {
        return { data: accepted ? { id: "ses_1" } : { id: "ses_1", outcome: "interrupted" } };
      }
      return {};
    });
    await server.ensureStarted();
    let ended = false;
    const turn = runOpenCodeTurn(turnOptions(server)).finally(() => (ended = true));
    server.subscriber?.onSseReconnect?.();
    for (let i = 0; i < 10; i += 1) await tick();
    assert.equal(ended, false, "the previous turn's outcome must not end this one");
    acceptPrompt();
    for (let i = 0; i < 10; i += 1) await tick();
    assert.equal(ended, false);
    server.subscriber?.onEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    assert.equal((await turn).exitCode, 0);
  });

  it("sends command skills to /command and live steers with their delivery mode", async () => {
    const server = new FakeServer();
    await server.ensureStarted();
    const control = new RunControlMonitor({
      runId: "run-1",
      runToken: "tok",
      outerController: new AbortController(),
    });
    control.beginSegment();
    const turn = runOpenCodeTurn(
      turnOptions(server, {
        skill: { skillName: "review", skillKind: "command" },
        run: { repoDir: "/tmp/repo", onLine: () => undefined, control },
      }),
    );
    control.pushCommand({ id: "c1", kind: "STEER", message: "Use X", delivery: "steer", skillName: "lint", skillKind: "skill" });
    await tick();
    await tick();
    server.subscriber?.onEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
    assert.equal((await turn).exitCode, 0);
    control.endSegment();
    control.stop();

    assert.deepEqual(server.calls, [
      { path: "/api/session/ses_1/command", body: { name: "review", text: "Do it" } },
      { path: "/api/session/ses_1/prompt", body: { text: "Use X", delivery: "steer", skills: [{ id: "lint" }] } },
    ]);
  });
});
