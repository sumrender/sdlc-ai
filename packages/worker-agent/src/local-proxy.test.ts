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
});
