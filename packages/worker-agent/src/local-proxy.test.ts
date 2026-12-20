import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, describe, it } from "node:test";
import { LocalProxy } from "./local-proxy.js";

describe("LocalProxy", () => {
  const servers: http.Server[] = [];
  const proxies: LocalProxy[] = [];

  afterEach(async () => {
    await Promise.all(proxies.splice(0).map((p) => p.stop()));
    await Promise.all(
      servers.splice(0).map(
        (s) =>
          new Promise<void>((resolve) => {
            s.close(() => resolve());
          }),
      ),
    );
  });

  async function startUpstream(): Promise<{
    url: string;
    captured: Array<{ url: string; auth: string | undefined; stageKind: string | undefined; body: string }>;
  }> {
    const captured: Array<{ url: string; auth: string | undefined; stageKind: string | undefined; body: string }> = [];
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        captured.push({
          url: req.url ?? "",
          auth: req.headers.authorization,
          stageKind: typeof req.headers["x-sdlc-stage-kind"] === "string" ? req.headers["x-sdlc-stage-kind"] : undefined,
          body,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("bad addr");
    return { url: `http://127.0.0.1:${addr.port}`, captured };
  }

  it("rejects unauthorized requests and injects active run token for single-run LLM calls", async () => {
    const upstream = await startUpstream();
    let sandboxToken = "sb-tok-1";
    const proxy = new LocalProxy({
      llmProxyUrl: `${upstream.url}/internal/proxy/llm`,
      mcpProxyUrl: `${upstream.url}/internal/proxy/mcp`,
      getSandboxToken: () => sandboxToken,
    });
    proxies.push(proxy);
    await proxy.start();

    const unauth = await fetch(`${proxy.llmBaseUrl}/openai/v1/chat/completions`, { method: "POST", body: "{}" });
    assert.equal(unauth.status, 401);

    proxy.registerRun({
      runId: "run-dev",
      stageKind: "DEVELOPMENT",
      runToken: "run-tok-1",
      allowedMcpServers: new Set(["github"]),
    });

    const res1 = await fetch(`${proxy.llmBaseUrl}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.localApiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o" }),
    });
    assert.equal(res1.status, 200);
    assert.equal(upstream.captured[0]?.auth, "Bearer run-tok-1");
    assert.equal(upstream.captured[0]?.url, "/internal/proxy/llm/openai/v1/chat/completions");

    // Token refresh updates future requests seamlessly
    proxy.updateRunToken("run-dev", "run-tok-2");
    await fetch(`${proxy.llmBaseUrl}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "x-api-key": proxy.localApiKey },
      body: "{}",
    });
    assert.equal(upstream.captured[1]?.auth, "Bearer run-tok-2");
  });

  it("uses sandbox token when multiple concurrent runs are active (parallel AGENT_REVIEW) and enforces MCP allowlist", async () => {
    const upstream = await startUpstream();
    let sandboxToken = "sb-tok-fresh";
    const proxy = new LocalProxy({
      llmProxyUrl: `${upstream.url}/internal/proxy/llm`,
      mcpProxyUrl: `${upstream.url}/internal/proxy/mcp`,
      getSandboxToken: () => sandboxToken,
    });
    proxies.push(proxy);
    await proxy.start();

    proxy.registerRun({
      runId: "rev-1",
      stageKind: "AGENT_REVIEW",
      runToken: "rev-tok-1",
      allowedMcpServers: new Set(["docs"]),
    });
    proxy.registerRun({
      runId: "rev-2",
      stageKind: "AGENT_REVIEW",
      runToken: "rev-tok-2",
      allowedMcpServers: new Set(["docs"]),
    });

    const llmRes = await fetch(`${proxy.llmBaseUrl}/anthropic/v1/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.localApiKey}` },
      body: "{}",
    });
    assert.equal(llmRes.status, 200);
    assert.equal(upstream.captured[0]?.auth, "Bearer sb-tok-fresh");
    assert.equal(upstream.captured[0]?.stageKind, "AGENT_REVIEW");

    const allowedMcp = await fetch(`${proxy.mcpBaseUrl}/docs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.localApiKey}` },
      body: "{}",
    });
    assert.equal(allowedMcp.status, 200);
    assert.equal(upstream.captured[1]?.auth, "Bearer sb-tok-fresh");

    const blockedMcp = await fetch(`${proxy.mcpBaseUrl}/deploy-prod`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.localApiKey}` },
      body: "{}",
    });
    assert.equal(blockedMcp.status, 403);
  });
  it("always uses the run token on the run-pinned path, including with concurrent runs, and refuses unknown runs", async () => {
    const upstream = await startUpstream();
    const proxy = new LocalProxy({
      llmProxyUrl: `${upstream.url}/internal/proxy/llm`,
      getSandboxToken: () => "sb-tok",
    });
    proxies.push(proxy);
    await proxy.start();

    proxy.registerRun({ runId: "rev-1", stageKind: "AGENT_REVIEW", runToken: "rev-tok-1", allowedMcpServers: new Set() });
    proxy.registerRun({ runId: "rev-2", stageKind: "AGENT_REVIEW", runToken: "rev-tok-2", allowedMcpServers: new Set() });
    const headers = { Authorization: `Bearer ${proxy.localApiKey}` };

    assert.equal(proxy.llmBaseUrlForRun("rev-1"), `${proxy.llmBaseUrl}/run/rev-1`);
    for (const [runId, token] of [
      ["rev-1", "rev-tok-1"],
      ["rev-2", "rev-tok-2"],
    ] as const) {
      const res = await fetch(`${proxy.llmBaseUrlForRun(runId)}/anthropic/v1/messages`, { method: "POST", headers, body: "{}" });
      assert.equal(res.status, 200);
      const seen = upstream.captured.at(-1);
      assert.equal(seen?.auth, `Bearer ${token}`);
      assert.equal(seen?.url, "/internal/proxy/llm/anthropic/v1/messages");
      assert.equal(seen?.stageKind, undefined);
    }

    // A refreshed token is picked up on the pinned path too.
    proxy.updateRunToken("rev-2", "rev-tok-2b");
    await fetch(`${proxy.llmBaseUrlForRun("rev-2")}/anthropic/v1/messages`, { method: "POST", headers, body: "{}" });
    assert.equal(upstream.captured.at(-1)?.auth, "Bearer rev-tok-2b");

    // A pinned path never falls back to another run's token or to the sandbox token.
    const before = upstream.captured.length;
    proxy.unregisterRun("rev-1");
    const gone = await fetch(`${proxy.llmBaseUrlForRun("rev-1")}/anthropic/v1/messages`, { method: "POST", headers, body: "{}" });
    assert.equal(gone.status, 403);
    const unknown = await fetch(`${proxy.llmBaseUrlForRun("nope")}/anthropic/v1/messages`, { method: "POST", headers, body: "{}" });
    assert.equal(unknown.status, 403);
    assert.equal(upstream.captured.length, before);
  });

  it("attributes concurrent sessions to their own run via the OpenCode session header", async () => {
    const upstream = await startUpstream();
    const proxy = new LocalProxy({
      llmProxyUrl: `${upstream.url}/internal/proxy/llm`,
      mcpProxyUrl: `${upstream.url}/internal/proxy/mcp`,
      getSandboxToken: () => "sb-tok",
    });
    proxies.push(proxy);
    await proxy.start();

    proxy.registerRun({ runId: "rev-1", stageKind: "AGENT_REVIEW", runToken: "rev-tok-1", allowedMcpServers: new Set(["docs"]) });
    proxy.registerRun({ runId: "rev-2", stageKind: "AGENT_REVIEW", runToken: "rev-tok-2", allowedMcpServers: new Set(["docs"]) });
    proxy.bindSession("rev-1", "ses_a");
    proxy.bindSession("rev-2", "ses_b");
    proxy.bindSession("not-registered", "ses_c");

    const call = async (base: string, session?: string): Promise<string | undefined> => {
      const res = await fetch(base, {
        method: "POST",
        headers: { Authorization: `Bearer ${proxy.localApiKey}`, ...(session ? { "x-opencode-session": session } : {}) },
        body: "{}",
      });
      assert.equal(res.status, 200);
      return upstream.captured.at(-1)?.auth;
    };

    assert.equal(await call(`${proxy.llmBaseUrl}/opencode/v1/chat/completions`, "ses_a"), "Bearer rev-tok-1");
    assert.equal(await call(`${proxy.llmBaseUrl}/opencode/v1/chat/completions`, "ses_b"), "Bearer rev-tok-2");
    assert.equal(await call(`${proxy.mcpBaseUrl}/docs`, "ses_b"), "Bearer rev-tok-2");
    // Unknown / unbound session with two candidate runs: shared sandbox token, never a guess.
    assert.equal(await call(`${proxy.llmBaseUrl}/opencode/v1/chat/completions`, "ses_c"), "Bearer sb-tok");
    assert.equal(await call(`${proxy.llmBaseUrl}/opencode/v1/chat/completions`), "Bearer sb-tok");

    // Bindings die with the run.
    proxy.unregisterRun("rev-1");
    assert.equal(await call(`${proxy.llmBaseUrl}/opencode/v1/chat/completions`, "ses_a"), "Bearer rev-tok-2");
  });

  it("ignores runs that never call an LLM (preview/verify) when attributing LLM traffic", async () => {
    const upstream = await startUpstream();
    const proxy = new LocalProxy({
      llmProxyUrl: `${upstream.url}/internal/proxy/llm`,
      mcpProxyUrl: `${upstream.url}/internal/proxy/mcp`,
      getSandboxToken: () => "sb-tok",
    });
    proxies.push(proxy);
    await proxy.start();

    // A long-lived preview plus one agent run used to mean "2 active runs" -> sandbox token (unmetered).
    proxy.registerRun({ runId: "preview", stageKind: "HUMAN_REVIEW", runToken: "prev-tok", allowedMcpServers: new Set(), usesLlm: false });
    proxy.registerRun({ runId: "dev", stageKind: "DEVELOPMENT", runToken: "dev-tok", allowedMcpServers: new Set(["github"]) });
    const headers = { Authorization: `Bearer ${proxy.localApiKey}` };

    const llm = await fetch(`${proxy.llmBaseUrl}/openai/v1/chat/completions`, { method: "POST", headers, body: "{}" });
    assert.equal(llm.status, 200);
    assert.equal(upstream.captured.at(-1)?.auth, "Bearer dev-tok");

    // MCP: exactly one active run is allowed to use this server, so it is that run's traffic.
    const mcp = await fetch(`${proxy.mcpBaseUrl}/github`, { method: "POST", headers, body: "{}" });
    assert.equal(mcp.status, 200);
    assert.equal(upstream.captured.at(-1)?.auth, "Bearer dev-tok");
  });

  it("refuses unattributable requests when there is no sandbox token to fall back to (one-shot worker)", async () => {
    const upstream = await startUpstream();
    const proxy = new LocalProxy({ llmProxyUrl: `${upstream.url}/internal/proxy/llm` });
    proxies.push(proxy);
    await proxy.start();
    const headers = { Authorization: `Bearer ${proxy.localApiKey}` };

    const idle = await fetch(`${proxy.llmBaseUrl}/openai/v1/chat/completions`, { method: "POST", headers, body: "{}" });
    assert.equal(idle.status, 403);
    assert.equal(upstream.captured.length, 0);

    proxy.registerRun({ runId: "r-1", stageKind: "DEVELOPMENT", runToken: "run-tok", allowedMcpServers: new Set() });
    const pinned = await fetch(`${proxy.llmBaseUrlForRun("r-1")}/openai/v1/chat/completions`, { method: "POST", headers, body: "{}" });
    assert.equal(pinned.status, 200);
    assert.equal(upstream.captured.at(-1)?.auth, "Bearer run-tok");
  });

  it("returns 400 JSON for malformed percent-encoded MCP server id and runId", async () => {
    const upstream = await startUpstream();
    const proxy = new LocalProxy({
      llmProxyUrl: `${upstream.url}/internal/proxy/llm`,
      mcpProxyUrl: `${upstream.url}/internal/proxy/mcp`,
      getSandboxToken: () => "sb-tok",
    });
    proxies.push(proxy);
    await proxy.start();
    const headers = { Authorization: `Bearer ${proxy.localApiKey}` };

    const badMcp = await fetch(`${proxy.mcpBaseUrl}/%E0%A4%A/tools`, { method: "POST", headers, body: "{}" });
    assert.equal(badMcp.status, 400);
    const mcpBody = (await badMcp.json()) as { error?: string };
    assert.match(mcpBody.error ?? "", /Malformed MCP server id/i);

    const badRun = await fetch(`${proxy.llmBaseUrl}/run/%E0%A4%A/openai/v1/chat/completions`, {
      method: "POST",
      headers,
      body: "{}",
    });
    assert.equal(badRun.status, 400);
    assert.equal(upstream.captured.length, 0);
  });

  it("validates Authorization, x-api-key, and x-goog-api-key in constant time and rejects invalid keys", async () => {
    const upstream = await startUpstream();
    const proxy = new LocalProxy({
      llmProxyUrl: `${upstream.url}/internal/proxy/llm`,
      getSandboxToken: () => "sb-tok",
    });
    proxies.push(proxy);
    await proxy.start();
    proxy.registerRun({ runId: "r-auth", stageKind: "DEVELOPMENT", runToken: "run-tok", allowedMcpServers: new Set() });

    const target = `${proxy.llmBaseUrl}/openai/v1/chat/completions`;
    // Valid x-goog-api-key
    const googOk = await fetch(target, {
      method: "POST",
      headers: { "x-goog-api-key": proxy.localApiKey },
      body: "{}",
    });
    assert.equal(googOk.status, 200);

    // Same-length wrong key
    const wrongSameLen = `${proxy.localApiKey.slice(0, -1)}${proxy.localApiKey.endsWith("0") ? "1" : "0"}`;
    const badHeaders: Array<Record<string, string>> = [
      { Authorization: `Bearer ${wrongSameLen}` },
      { "x-api-key": wrongSameLen },
      { "x-goog-api-key": wrongSameLen },
      { Authorization: `Bearer ${proxy.localApiKey}extra` },
      { "x-api-key": "short" },
      { "x-goog-api-key": "é".repeat(proxy.localApiKey.length) },
    ];
    for (const headers of badHeaders) {
      const res = await fetch(target, { method: "POST", headers, body: "{}" });
      assert.equal(res.status, 401);
    }
  });

  it("returns 500 JSON instead of hanging if an unexpected error occurs inside request handling", async () => {
    const upstream = await startUpstream();
    const proxy = new LocalProxy({
      llmProxyUrl: `${upstream.url}/internal/proxy/llm`,
      getSandboxToken: () => {
        throw new Error("boom in sandbox token provider");
      },
    });
    proxies.push(proxy);
    await proxy.start();

    const res = await fetch(`${proxy.llmBaseUrl}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.localApiKey}` },
      body: "{}",
    });
    assert.equal(res.status, 500);
    const body = (await res.json()) as { error?: string };
    assert.equal(body.error, "Local proxy internal error");
    assert.doesNotMatch(JSON.stringify(body), /boom in sandbox token provider/);
  });
});
