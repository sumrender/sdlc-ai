import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  ProjectConfigV3Schema,
  type RunSpec,
  type WorkerLogBatch,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { mintRunTokenForStage, signRunToken } from "../execution/run-tokens.js";
import { createInternalRouter } from "./internal.js";
import { probeMcpServer, resolveConfiguredMcpServer } from "./mcp-proxy.js";

const SECRET = "test-mcp-router-secret-32-bytes!";
const ORG_ID = "11111111-1111-4111-8111-111111111111";
const tempDirs: string[] = [];

function makeTempStore(): LocalFsArtifactStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-mcp-test-"));
  tempDirs.push(dir);
  return new LocalFsArtifactStore(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildSampleConfig() {
  return ProjectConfigV3Schema.parse({
    version: 3,
    agent: {
      mcpServers: [
        {
          type: "remote",
          id: "atlassian",
          name: "Atlassian Remote MCP",
          url: "https://mcp.atlassian.com/v1/mcp",
          apiKeySecret: "${{ secrets.ATLASSIAN_MCP_TOKEN }}",
          headers: { "X-Custom-Header": "token-${{ secrets.CUSTOM_MCP_HDR }}" },
          stages: ["PLANNING", "DEVELOPMENT"],
          allowedTools: ["jira_get_*", "figma_*"],
        },
        {
          type: "remote",
          id: "dev-only",
          url: "https://mcp.example.com/sse",
          stages: ["DEVELOPMENT"],
        },
        {
          type: "local",
          id: "jira-local",
          command: ["npx", "-y", "@sooperset/mcp-atlassian"],
          stages: ["PLANNING", "DEVELOPMENT"],
        },
      ],
    },
    components: [{ id: "app", name: "App" }],
    pipeline: [
      { id: "plan", name: "Plan", kind: "PLANNING" },
      { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
      { id: "review", name: "Review", kind: "AGENT_REVIEW", reviewerIds: ["sec"], onReject: "reject_to_dev" },
    ],
    reviewers: [{ id: "sec", name: "Security", checklist: ["Check auth"] }],
  });
}

function buildRunSpec(overrides: Partial<RunSpec> = {}): RunSpec {
  return {
    runId: "run-mcp-1",
    runKind: "PLANNER",
    taskId: "task-1",
    projectId: "proj-1",
    stageId: "plan",
    stageKind: "PLANNING",
    stageVisit: 1,
    attempt: 1,
    repo: { owner: "acme", repo: "widget", defaultBranch: "main", branchName: null },
    task: {
      title: "Add feature",
      description: "Implement widget",
      plan: null,
      pendingFeedback: null,
      pullRequestNumber: null,
      pullRequestUrl: null,
    },
    config: buildSampleConfig(),
    gitProxyUrl: "http://host.docker.internal:3998/internal/proxy/git/proj-1/acme/widget.git",
    llmProxyUrl: "http://host.docker.internal:3998/internal/proxy/llm",
    mcpProxyUrl: "http://host.docker.internal:3998/internal/proxy/mcp",
    artifactUploadUrl: "http://host.docker.internal:3998/internal/runs/run-mcp-1/artifacts",
    logUrl: "http://host.docker.internal:3998/internal/runs/run-mcp-1/logs",
    completeUrl: "http://host.docker.internal:3998/internal/runs/run-mcp-1/complete",
    agentPrompt: "Plan it",
    resolvedSecrets: {},
    componentIds: ["app"],
    commandGateCommands: [],
    verifyComponentId: null,
    reviewerId: null,
    model: null,
    ...overrides,
  };
}

describe("MCP proxy resolution & security boundaries", () => {
  it("resolves remote MCP secrets, ignores local stdio entries, and blocks cloud metadata IPs", () => {
    const cfg = buildSampleConfig();
    assert.equal(resolveConfiguredMcpServer("jira-local", cfg, {}), null);

    const resolved = resolveConfiguredMcpServer("atlassian", cfg, {
      ATLASSIAN_MCP_TOKEN: "atl-secret-xyz",
      CUSTOM_MCP_HDR: "hdr-secret-999",
    });
    assert.ok(resolved);
    assert.equal(resolved.url, "https://mcp.atlassian.com/v1/mcp");
    assert.equal(resolved.headers.authorization, "Bearer atl-secret-xyz");
    assert.equal(resolved.headers["X-Custom-Header"], "token-hdr-secret-999");
    assert.ok(resolved.secretsToRedact.includes("atl-secret-xyz"));
    assert.ok(resolved.secretsToRedact.includes("token-hdr-secret-999"));

    const imdsConfig = ProjectConfigV3Schema.parse({
      version: 3,
      agent: {
        mcpServers: [{ type: "remote", id: "imds", url: "http://169.254.169.254/latest/meta-data" }],
      },
      components: [{ id: "app", name: "App" }],
      pipeline: [{ id: "dev", name: "Dev", kind: "DEVELOPMENT" }],
    });
    assert.throws(
      () => resolveConfiguredMcpServer("imds", imdsConfig, {}),
      /forbidden/i,
    );
  });

  it("injects secrets on /internal/proxy/mcp/:serverId, preserves Mcp-Session-Id, enforces stages & allowedTools", async () => {
    let activeSpec: RunSpec | null = buildRunSpec();
    const logs: Array<{ runId: string; batch: WorkerLogBatch }> = [];
    const upstreamCalls: Array<{ url: string; method: string; headers: Headers; body: string }> = [];

    const router = createInternalRouter({
      runTokenSecret: SECRET,
      artifacts: makeTempStore(),
      getRunSpec: async () => activeSpec,
      onLogs: async (runId, batch) => {
        logs.push({ runId, batch });
      },
      recordArtifact: async () => undefined,
      onComplete: async () => undefined,
      getProjectGitTarget: async () => null,
      resolveLlmProvider: async () => null,
      resolveMcpServer: async (_orgId, _projectId, serverId, configOverride) =>
        resolveConfiguredMcpServer(serverId, configOverride ?? buildSampleConfig(), {
          ATLASSIAN_MCP_TOKEN: "real-remote-token-123",
          CUSTOM_MCP_HDR: "tenant-key-456",
        }),
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = new Headers(init?.headers);
        const body = init?.body ? Buffer.from(init.body as Uint8Array).toString("utf8") : "";
        upstreamCalls.push({ url, method: init?.method ?? "GET", headers, body });
        assert.equal(init?.redirect, "error");

        if (body.includes('"tools/list"')) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              result: {
                tools: [
                  { name: "jira_get_issue", description: "read issue" },
                  { name: "jira_delete_issue", description: "destructive" },
                  { name: "figma_get_node", description: "read frame" },
                ],
              },
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "mcp-session-id": "sess-abc-123",
              },
            },
          );
        }

        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 3, result: { ok: true, echoed: "ok" } }),
          {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "sess-abc-123" },
          },
        );
      },
    });

    const planToken = mintRunTokenForStage(
      {
        orgId: ORG_ID,
        runId: "run-mcp-1",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        stageKind: "PLANNING",
        allowedBranch: null,
      },
      SECRET,
    );

    // 1. Disallowed server for PLANNING stage returns 403
    const forbiddenStageRes = await router.request("http://api.local/internal/proxy/mcp/dev-only", {
      method: "POST",
      headers: {
        authorization: `Bearer ${planToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(forbiddenStageRes.status, 403);

    // 2. Local stdio server ID is not exposed via remote HTTP proxy (404)
    const localViaProxyRes = await router.request("http://api.local/internal/proxy/mcp/jira-local", {
      method: "POST",
      headers: { authorization: `Bearer ${planToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(localViaProxyRes.status, 404);

    // 3. VERIFY token without "mcp" scope is rejected with 403
    const verifyToken = signRunToken(
      {
        orgId: ORG_ID,
        runId: "run-mcp-1",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "verify",
        allowedBranch: null,
        scopes: ["spec", "logs"],
      },
      SECRET,
    );
    const noScopeRes = await router.request("http://api.local/internal/proxy/mcp/atlassian", {
      method: "POST",
      headers: { authorization: `Bearer ${verifyToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(noScopeRes.status, 403);

    // 4. Allowed server tools/list strips disallowed tool & injects upstream secret headers
    const listRes = await router.request("http://api.local/internal/proxy/mcp/atlassian", {
      method: "POST",
      headers: {
        authorization: `Bearer ${planToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        cookie: "evil=should-strip",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get("mcp-session-id"), "sess-abc-123");
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(
      listJson.result.tools.map((t) => t.name),
      ["jira_get_issue", "figma_get_node"],
    );
    assert.equal(upstreamCalls[0]?.headers.get("authorization"), "Bearer real-remote-token-123");
    assert.equal(upstreamCalls[0]?.headers.get("x-custom-header"), "token-tenant-key-456");
    assert.equal(upstreamCalls[0]?.headers.get("cookie"), null);

    // 5. Disallowed tools/call is blocked before touching upstream
    const callsBeforeBlocked = upstreamCalls.length;
    const blockedCallRes = await router.request("http://api.local/internal/proxy/mcp/atlassian", {
      method: "POST",
      headers: { authorization: `Bearer ${planToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "jira_delete_issue", arguments: { key: "KLAR-1" } },
      }),
    });
    assert.equal(blockedCallRes.status, 403);
    assert.equal(upstreamCalls.length, callsBeforeBlocked);

    // 6. Allowed tools/call succeeds, passes Mcp-Session-Id, logs audit line without args
    const allowedCallRes = await router.request("http://api.local/internal/proxy/mcp/atlassian", {
      method: "POST",
      headers: {
        authorization: `Bearer ${planToken}`,
        "content-type": "application/json",
        "mcp-session-id": "sess-abc-123",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "jira_get_issue", arguments: { key: "KLAR-1" } },
      }),
    });
    assert.equal(allowedCallRes.status, 200);
    assert.equal(upstreamCalls[1]?.headers.get("mcp-session-id"), "sess-abc-123");
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(
      logs.some((l) => l.batch.entries.some((entry) => entry.line.includes("[mcp] atlassian -> jira_get_issue (200)"))),
    );

    // 7. Inactive run returns 403
    activeSpec = null;
    const inactiveRes = await router.request("http://api.local/internal/proxy/mcp/atlassian", {
      method: "DELETE",
      headers: { authorization: `Bearer ${planToken}` },
    });
    assert.equal(inactiveRes.status, 403);
  });

  it("probeMcpServer supports SSE Streamable HTTP responses and redacts secrets on error", async () => {
    const resolved = resolveConfiguredMcpServer("atlassian", buildSampleConfig(), {
      ATLASSIAN_MCP_TOKEN: "super-secret-probe-key",
      CUSTOM_MCP_HDR: "custom-probe",
    })!;

    const sseOk = await probeMcpServer(resolved, async (_url, init) => {
      const body = init?.body ? String(init.body) : "";
      if (body.includes('"initialize"')) {
        return new Response(
          'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","serverInfo":{"name":"atlassian-mcp"}}}\n\n',
          {
            status: 200,
            headers: { "content-type": "text/event-stream", "mcp-session-id": "probe-sess" },
          },
        );
      }
      if (body.includes('"notifications/initialized"')) {
        return new Response(null, { status: 202 });
      }
      return new Response(
        'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"jira_get_issue"},{"name":"slack_post_message"},{"name":"figma_get_file"}]}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    assert.equal(sseOk.ok, true);
    assert.equal(sseOk.serverName, "atlassian-mcp");
    assert.equal(sseOk.protocolVersion, "2025-03-26");
    assert.deepEqual(sseOk.toolNames, ["jira_get_issue", "figma_get_file"]);
    assert.equal(sseOk.toolCount, 2);

    const errProbe = await probeMcpServer(resolved, async () => {
      throw new Error("Connection failed using super-secret-probe-key");
    });
    assert.equal(errProbe.ok, false);
    assert.ok(errProbe.error);
    assert.equal(errProbe.error.includes("super-secret-probe-key"), false);
  });

  it("blocks private IPs literally and via DNS resolution in probeMcpServer and internal proxy", async () => {
    const privateLiteralCfg = ProjectConfigV3Schema.parse({
      version: 3,
      agent: {
        mcpServers: [{ type: "remote", id: "priv", url: "http://10.0.0.5:8080/mcp" }],
      },
      components: [{ id: "app", name: "App" }],
      pipeline: [{ id: "dev", name: "Dev", kind: "DEVELOPMENT" }],
    });
    assert.throws(() => resolveConfiguredMcpServer("priv", privateLiteralCfg, {}), /forbidden/i);

    const resolved = resolveConfiguredMcpServer("atlassian", buildSampleConfig(), {
      ATLASSIAN_MCP_TOKEN: "tok",
      CUSTOM_MCP_HDR: "hdr",
    })!;
    let probedFetch = false;
    const dnsBlocked = await probeMcpServer(
      resolved,
      async () => {
        probedFetch = true;
        return new Response("ok");
      },
      5_000,
      async () => [{ address: "127.0.0.1", family: 4 }],
    );
    assert.equal(probedFetch, false);
    assert.equal(dnsBlocked.ok, false);
    assert.match(dnsBlocked.error ?? "", /forbidden/i);

    let proxyFetched = false;
    const router = createInternalRouter({
      runTokenSecret: SECRET,
      artifacts: makeTempStore(),
      getRunSpec: async () => buildRunSpec(),
      onLogs: async () => undefined,
      recordArtifact: async () => undefined,
      onComplete: async () => undefined,
      getProjectGitTarget: async () => null,
      resolveLlmProvider: async () => null,
      resolveMcpServer: async () => resolved,
      lookupFn: async () => [{ address: "10.0.0.5", family: 4 }],
      fetch: async () => {
        proxyFetched = true;
        return new Response("ok");
      },
    });
    const planToken = mintRunTokenForStage(
      {
        orgId: ORG_ID,
        runId: "run-mcp-1",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "plan",
        stageKind: "PLANNING",
        allowedBranch: null,
      },
      SECRET,
    );
    const res = await router.request("http://api.local/internal/proxy/mcp/atlassian", {
      method: "POST",
      headers: { authorization: `Bearer ${planToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(res.status, 403);
    assert.equal(proxyFetched, false);
  });
});
