import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { OpenCodeServerHarness, OpenCodeServerManager } from "./opencode-server.js";

describe("OpenCodeServerHarness", () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];
  const managers: OpenCodeServerManager[] = [];

  afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.stop()));
    await Promise.all(
      servers.splice(0).map(
        (s) =>
          new Promise<void>((resolve) => {
            s.close(() => resolve());
          }),
      ),
    );
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRepoDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-oc-srv-test-"));
    tempDirs.push(dir);
    return dir;
  }

  function createMockOpenCodeServer(options: {
    onPrompt: (
      sessionId: string,
      prompt: string,
      emit: (event: Record<string, unknown>) => void,
    ) => Promise<void> | void;
    onInterrupt?: (sessionId: string) => void;
    /** Runs after a session is created but before the HTTP response is written. */
    onSessionCreated?: (sessionId: string) => void;
    sessionLookup?: (sessionId: string) => Record<string, unknown> | null;
    messagesLookup?: (sessionId: string) => Array<Record<string, unknown>>;
  }) {
    let seq = 0;
    const sseClients = new Set<http.ServerResponse>();
    const sessions = new Map<string, { id: string; agent: string }>();

    const emit = (event: Record<string, unknown>) => {
      const payload = `data: ${JSON.stringify(event)}\n\n`;
      for (const client of sseClients) {
        if (!client.writableEnded) {
          client.write(payload);
        }
      }
    };

    const srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/info") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "2.0.8", pid: 1, urls: [], paths: { tmp: os.tmpdir() } }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (req.method === "DELETE" && url.pathname === "/api/debug/location") {
        res.writeHead(200);
        res.end();
        return;
      }

      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = body.trim() ? (JSON.parse(body) as Record<string, unknown>) : {};

        if (req.method === "POST" && url.pathname === "/api/session") {
          seq += 1;
          const id = `ses_test_${seq}`;
          sessions.set(id, { id, agent: String(parsed.agent ?? "default") });
          options.onSessionCreated?.(id);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { id } }));
          return;
        }

        const promptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
        if (req.method === "POST" && promptMatch?.[1]) {
          const sid = decodeURIComponent(promptMatch[1]);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { id: `msg_${seq}`, sessionID: sid } }));
          void Promise.resolve(options.onPrompt(sid, String(parsed.text ?? ""), emit));
          return;
        }

        const interruptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/);
        if (req.method === "POST" && interruptMatch?.[1]) {
          const sid = decodeURIComponent(interruptMatch[1]);
          options.onInterrupt?.(sid);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ interrupted: true }));
          return;
        }

        const msgMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/message$/);
        if (req.method === "GET" && msgMatch?.[1]) {
          const sid = decodeURIComponent(msgMatch[1]);
          const data = options.messagesLookup?.(sid) ?? [];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data }));
          return;
        }

        const getMatch = url.pathname.match(/^\/api\/session\/([^/]+)$/);
        if (req.method === "GET" && getMatch?.[1]) {
          const sid = decodeURIComponent(getMatch[1]);
          const lookedUp = options.sessionLookup?.(sid);
          if (lookedUp) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ data: lookedUp }));
            return;
          }
          const s = sessions.get(sid);
          if (!s) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: s }));
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });
    servers.push(srv);

    return {
      srv,
      sseClients,
      sessions,
      emit,
      async start(): Promise<string> {
        await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
        const addr = srv.address();
        if (!addr || typeof addr === "string") throw new Error("bad addr");
        return `http://127.0.0.1:${addr.port}`;
      },
    };
  }

  it("demultiplexes 3 concurrent reviewer sessions on one SSE stream and preserves sibling agent files until all finish", async () => {
    const repoDir = makeRepoDir();
    const agentFilesSeenDuringRun: Record<string, boolean> = {};

    const mock = createMockOpenCodeServer({
      onPrompt: (sid, prompt, emit) => {
        const tag = prompt.includes("sec") ? "sec" : prompt.includes("fe") ? "fe" : "be";
        agentFilesSeenDuringRun[tag] = fs.existsSync(path.join(repoDir, ".opencode", "agent", `sdlc-reviewer-${tag}.md`));
        setTimeout(() => {
          emit({
            type: "session.tool.input.started",
            data: { sessionID: sid, assistantMessageID: `m_${tag}`, id: `c_${tag}`, name: "read" },
          });
          emit({
            type: "session.tool.called",
            data: { sessionID: sid, assistantMessageID: `m_${tag}`, id: `c_${tag}`, input: { filePath: path.join(repoDir, "src/index.ts") } },
          });
          emit({
            type: "session.tool.success",
            data: { sessionID: sid, assistantMessageID: `m_${tag}`, id: `c_${tag}` },
          });
          emit({
            type: "session.text.delta",
            data: { sessionID: sid, assistantMessageID: `m_${tag}`, ordinal: 0, delta: `Review ${tag} ` },
          });
          emit({
            type: "session.text.delta",
            data: { sessionID: sid, assistantMessageID: `m_${tag}`, ordinal: 0, delta: "PASS\n" },
          });
          emit({
            type: "session.text.ended",
            data: { sessionID: sid, assistantMessageID: `m_${tag}`, ordinal: 0, text: `Review ${tag} PASS` },
          });
          emit({
            type: "session.step.ended",
            data: {
              sessionID: sid,
              assistantMessageID: `m_${tag}`,
              cost: 0.01,
              tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 0 } },
            },
          });
          emit({ type: "session.execution.succeeded", data: { sessionID: sid } });
        }, tag === "sec" ? 40 : tag === "fe" ? 20 : 60);
      },
    });
    const baseUrl = await mock.start();
    const mgr = new OpenCodeServerManager({ baseUrl, password: "pw" });
    managers.push(mgr);
    const harness = new OpenCodeServerHarness(mgr);

    const logs: Record<string, string[]> = { sec: [], fe: [], be: [] };
    const results = await Promise.all(
      (["sec", "fe", "be"] as const).map((id) =>
        harness.run({
          runId: `run-${id}`,
          repoDir,
          agentName: `sdlc-reviewer-${id}`,
          agentDescription: `Reviewer ${id}`,
          agentRolePrompt: `Review ${id}`,
          permissionMode: "read-only",
          model: "opencode/big-pickle",
          prompt: `Please review (${id})`,
          llmProxyUrl: "http://127.0.0.1:9999/llm",
          runToken: `tok-${id}`,
          timeoutMs: 10_000,
          onLine: (line) => {
            logs[id]!.push(line);
          },
        }),
      ),
    );

    assert.deepEqual(agentFilesSeenDuringRun, { sec: true, fe: true, be: true });
    assert.equal(fs.existsSync(path.join(repoDir, ".opencode")), false);

    assert.equal(results[0]?.text, "Review sec PASS");
    assert.equal(results[1]?.text, "Review fe PASS");
    assert.equal(results[2]?.text, "Review be PASS");

    for (const [idx, id] of (["sec", "fe", "be"] as const).entries()) {
      assert.equal(results[idx]?.exitCode, 0);
      assert.equal(results[idx]?.usage?.inputTokens, 100);
      assert.equal(results[idx]?.usage?.outputTokens, 20);
      assert.ok(logs[id]!.some((l) => l.includes("[tool] read src/index.ts")));
      assert.ok(logs[id]!.includes(`Review ${id} PASS`));
      // Must never leak sibling reviewer output
      const other = id === "sec" ? "fe" : "sec";
      assert.equal(logs[id]!.some((l) => l.includes(`Review ${other}`)), false);
    }
  });

  it("aborts one session cleanly without interrupting sibling concurrent sessions", async () => {
    const repoDir = makeRepoDir();
    const interrupted: string[] = [];
    const ac = new AbortController();

    const mock = createMockOpenCodeServer({
      onPrompt: (sid, prompt, emit) => {
        if (prompt === "abort-me") {
          // Deterministic: abort exactly when the server has accepted the prompt,
          // i.e. while the session is executing (no wall-clock race with session creation).
          ac.abort();
          return;
        }
        setTimeout(() => {
          emit({
            type: "session.text.ended",
            data: { sessionID: sid, assistantMessageID: "m1", ordinal: 0, text: "Sibling survived" },
          });
          emit({ type: "session.execution.succeeded", data: { sessionID: sid } });
        }, 80);
      },
      onInterrupt: (sid) => {
        interrupted.push(sid);
      },
    });
    const baseUrl = await mock.start();
    const mgr = new OpenCodeServerManager({ baseUrl, password: "pw" });
    managers.push(mgr);
    const harness = new OpenCodeServerHarness(mgr);

    const [abortedRes, survivorRes] = await Promise.all([
      harness.run({
        runId: "r-abort",
        repoDir,
        agentName: "sdlc-reviewer-a",
        agentDescription: "A",
        agentRolePrompt: "A",
        permissionMode: "read-only",
        model: "opencode/big-pickle",
        prompt: "abort-me",
        llmProxyUrl: "http://127.0.0.1:9999/llm",
        runToken: "tok-a",
        timeoutMs: 5_000,
        signal: ac.signal,
        onLine: () => undefined,
      }),
      harness.run({
        runId: "r-survive",
        repoDir,
        agentName: "sdlc-reviewer-b",
        agentDescription: "B",
        agentRolePrompt: "B",
        permissionMode: "read-only",
        model: "opencode/big-pickle",
        prompt: "keep-going",
        llmProxyUrl: "http://127.0.0.1:9999/llm",
        runToken: "tok-b",
        timeoutMs: 5_000,
        onLine: () => undefined,
      }),
    ]);

    assert.equal(abortedRes.cancelled, true);
    assert.ok(abortedRes.sessionId);
    // The interrupt may be re-sent once the in-flight prompt request settles; every
    // interrupt must target the aborted session and never the sibling.
    assert.ok(interrupted.length >= 1);
    assert.deepEqual([...new Set(interrupted)], [abortedRes.sessionId]);
    assert.equal(survivorRes.cancelled, false);
    assert.equal(survivorRes.exitCode, 0);
    assert.equal(survivorRes.text, "Sibling survived");
  });

  it("interrupts the session server-side when the abort lands while the session is still being created", async () => {
    const repoDir = makeRepoDir();
    const interrupted: string[] = [];
    const prompts: string[] = [];
    const ac = new AbortController();

    const mock = createMockOpenCodeServer({
      onPrompt: (_sid, prompt) => {
        prompts.push(prompt);
      },
      onInterrupt: (sid) => {
        interrupted.push(sid);
      },
      // Abort after the server created the session but before the harness learns its id.
      onSessionCreated: () => ac.abort(),
    });
    const baseUrl = await mock.start();
    const mgr = new OpenCodeServerManager({ baseUrl, password: "pw" });
    managers.push(mgr);
    const harness = new OpenCodeServerHarness(mgr);

    const res = await harness.run({
      runId: "r-early-abort",
      repoDir,
      agentName: "sdlc-reviewer-a",
      agentDescription: "A",
      agentRolePrompt: "A",
      permissionMode: "read-only",
      model: "opencode/big-pickle",
      prompt: "never-sent",
      llmProxyUrl: "http://127.0.0.1:9999/llm",
      runToken: "tok-a",
      timeoutMs: 5_000,
      signal: ac.signal,
      onLine: () => undefined,
    });

    assert.equal(res.cancelled, true);
    assert.equal(mock.sessions.size, 1);
    const [createdId] = [...mock.sessions.keys()];
    assert.equal(res.sessionId, createdId);
    // The session was created server-side, so it must have been interrupted, and no prompt may start it.
    assert.deepEqual(interrupted, [createdId]);
    assert.deepEqual(prompts, []);
  });

  it("creates no session at all when the run is already aborted before it starts", async () => {
    const repoDir = makeRepoDir();
    const prompts: string[] = [];
    const mock = createMockOpenCodeServer({
      onPrompt: (_sid, prompt) => {
        prompts.push(prompt);
      },
    });
    const baseUrl = await mock.start();
    const mgr = new OpenCodeServerManager({ baseUrl, password: "pw" });
    managers.push(mgr);
    const harness = new OpenCodeServerHarness(mgr);

    const ac = new AbortController();
    ac.abort();
    const res = await harness.run({
      runId: "r-pre-aborted",
      repoDir,
      agentName: "sdlc-reviewer-a",
      agentDescription: "A",
      agentRolePrompt: "A",
      permissionMode: "read-only",
      model: "opencode/big-pickle",
      prompt: "never-sent",
      llmProxyUrl: "http://127.0.0.1:9999/llm",
      runToken: "tok-a",
      timeoutMs: 5_000,
      signal: ac.signal,
      onLine: () => undefined,
    });

    assert.equal(res.cancelled, true);
    assert.equal(res.sessionId, null);
    assert.equal(mock.sessions.size, 0);
    assert.deepEqual(prompts, []);
    assert.equal(fs.existsSync(path.join(repoDir, ".opencode")), false);
  });

  it("reconciles completion via GET /api/session/:id when SSE drops and reconnects", async () => {
    const repoDir = makeRepoDir();
    let droppedOnce = false;
    const completedSessions = new Set<string>();

    const mock = createMockOpenCodeServer({
      onPrompt: (sid) => {
        if (!droppedOnce) {
          droppedOnce = true;
          setTimeout(() => {
            completedSessions.add(sid);
            for (const c of mock.sseClients) {
              c.end();
            }
          }, 30);
        }
      },
      sessionLookup: (sid) =>
        completedSessions.has(sid)
          ? {
              id: sid,
              outcome: "succeeded",
              cost: 0.02,
              tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
            }
          : null,
      messagesLookup: () => [
        { type: "idle" },
        { type: "assistant", content: [{ type: "text", text: "Recovered after SSE drop" }] },
      ],
    });
    const baseUrl = await mock.start();
    const mgr = new OpenCodeServerManager({ baseUrl, password: "pw" });
    managers.push(mgr);
    const harness = new OpenCodeServerHarness(mgr);

    const lines: string[] = [];
    const res = await harness.run({
      runId: "r-reconcile",
      repoDir,
      agentName: "sdlc-developer",
      agentDescription: "Dev",
      agentRolePrompt: "Dev",
      permissionMode: "full",
      model: "opencode/big-pickle",
      prompt: "Do work",
      llmProxyUrl: "http://127.0.0.1:9999/llm",
      runToken: "tok-r",
      timeoutMs: 5_000,
      onLine: (l) => lines.push(l),
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.text, "Recovered after SSE drop");
    assert.equal(res.usage?.inputTokens, 50);
    assert.ok(lines.includes("Recovered after SSE drop"));
  });

  it("caps serverFailed crash recovery retries at one fresh session and propagates external AbortSignal", async () => {
    const repoDir = makeRepoDir();
    let sessionSeq = 0;
    let promptCalls = 0;

    const srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/info") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "2.0.8", pid: 1, urls: [], paths: { tmp: os.tmpdir() } }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
        return;
      }
      if (req.method === "DELETE" && url.pathname === "/api/debug/location") {
        res.writeHead(200);
        res.end();
        return;
      }
      req.resume();
      req.on("end", () => {
        if (req.method === "POST" && url.pathname === "/api/session") {
          sessionSeq += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { id: `ses_fail_${sessionSeq}` } }));
          return;
        }
        if (req.method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
          promptCalls += 1;
          if (promptCalls > 10) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("boom");
          return;
        }
        if (url.pathname === "/api/hang") {
          // Intentionally keep connection open until client aborts.
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address();
    assert.ok(addr && typeof addr === "object");

    const mgr = new OpenCodeServerManager({ baseUrl: `http://127.0.0.1:${addr.port}`, password: "pw" });
    managers.push(mgr);
    const harness = new OpenCodeServerHarness(mgr);

    const lines: string[] = [];
    const res = await harness.run({
      runId: "r-cap-retry",
      repoDir,
      agentName: "sdlc-planner",
      agentDescription: "Planner",
      agentRolePrompt: "Plan",
      permissionMode: "read-only",
      model: "opencode-go/deepseek-v4-pro",
      prompt: "Plan task",
      llmProxyUrl: "http://127.0.0.1:9999/llm",
      runToken: "tok-cap",
      timeoutMs: 30_000,
      onLine: (l) => lines.push(l),
    });

    assert.equal(res.exitCode, 1);
    assert.equal(res.timedOut, false);
    assert.equal(promptCalls, 2);
    assert.equal(sessionSeq, 2);

    // Too little time left to retry: no session is created only to be abandoned.
    const short = await harness.run({
      runId: "r-no-time",
      repoDir,
      agentName: "sdlc-planner",
      agentDescription: "Planner",
      agentRolePrompt: "Plan",
      permissionMode: "read-only",
      model: "opencode-go/deepseek-v4-pro",
      prompt: "Plan task",
      llmProxyUrl: "http://127.0.0.1:9999/llm",
      runToken: "tok-cap",
      timeoutMs: 4_000,
      onLine: () => undefined,
    });
    assert.equal(short.exitCode, 1);
    assert.equal(sessionSeq, 3);

    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("external abort")), 20);
    await assert.rejects(
      () => mgr.requestJson("GET", "/api/hang", undefined, 15_000, ac.signal),
    );
  });

  it("replies to permission.asked with decision: reject schema required by OpenCode v2.0.8", async () => {
    const repoDir = makeRepoDir();
    const permissionReplies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const sseClients = new Set<http.ServerResponse>();

    const srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/info") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "2.0.8", pid: 1, urls: [], paths: { tmp: os.tmpdir() } }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.method === "DELETE" && url.pathname === "/api/debug/location") {
        res.writeHead(200);
        res.end();
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = body.trim() ? (JSON.parse(body) as Record<string, unknown>) : {};
        if (req.method === "POST" && url.pathname === "/api/session") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { id: "ses_perm_1" } }));
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/session/ses_perm_1/prompt") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { id: "msg_1", sessionID: "ses_perm_1" } }));
          const emit = (ev: Record<string, unknown>) => {
            const frame = `data: ${JSON.stringify(ev)}\n\n`;
            for (const client of sseClients) {
              if (!client.writableEnded) client.write(frame);
            }
          };
          setTimeout(() => {
            emit({ type: "permission.asked", data: { id: "per_123", sessionID: "ses_perm_1" } });
          }, 15);
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/session/ses_perm_1/permission/per_123/reply") {
          permissionReplies.push({ url: url.pathname, body: parsed });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          const emit = (ev: Record<string, unknown>) => {
            const frame = `data: ${JSON.stringify(ev)}\n\n`;
            for (const client of sseClients) {
              if (!client.writableEnded) client.write(frame);
            }
          };
          setTimeout(() => {
            emit({ type: "session.text.ended", data: { sessionID: "ses_perm_1", text: "Continued after reject" } });
            emit({ type: "session.execution.succeeded", data: { sessionID: "ses_perm_1" } });
          }, 15);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address();
    assert.ok(addr && typeof addr === "object");

    const mgr = new OpenCodeServerManager({ baseUrl: `http://127.0.0.1:${addr.port}`, password: "pw" });
    managers.push(mgr);
    const harness = new OpenCodeServerHarness(mgr);

    const res = await harness.run({
      runId: "r-perm",
      repoDir,
      agentName: "sdlc-developer",
      agentDescription: "Dev",
      agentRolePrompt: "Dev",
      permissionMode: "full",
      model: "opencode-go/deepseek-v4-pro",
      prompt: "Do work",
      llmProxyUrl: "http://127.0.0.1:9999/llm",
      runToken: "tok-perm",
      timeoutMs: 5_000,
      onLine: () => undefined,
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.text, "Continued after reject");
    assert.equal(permissionReplies.length, 1);
    assert.equal(permissionReplies[0]!.body.decision, "reject");
    assert.equal(typeof permissionReplies[0]!.body.message, "string");
  });
});
