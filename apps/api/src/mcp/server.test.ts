import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { eq, inArray } from "drizzle-orm";
import {
  ProjectConfigV3Schema,
  hashProjectConfig,
  type McpTokensListResponse,
  type CreateMcpTokenResponse,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { secretCrypto } from "../crypto/secrets.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { mcpTokens, projectSecrets, projects, questions, tasks } from "../db/schema.js";
import { EventBus } from "../events/bus.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { createDeps } from "../pipeline/deps.js";
import { WorkflowService } from "../pipeline/workflow.js";
import { createApp } from "../routes/app.js";
import { DbMcpTokenStore } from "./tokens.js";

interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

interface McpToolCallResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
}

async function waitFor<T>(
  check: () => Promise<T | null | false | undefined>,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function parseToolJson<T>(res: McpToolCallResult): T {
  const text = res.content.find((c) => c.type === "text")?.text;
  assert.ok(text, "Expected text content in MCP tool result");
  return JSON.parse(text) as T;
}

describe("Hosted Inbound MCP Server (/mcp) and Token Management", () => {
  const createdProjectIds: string[] = [];
  const createdTokenIds: string[] = [];

  before(async () => {
    await runMigrations();
  });

  after(async () => {
    if (createdProjectIds.length > 0) {
      await db.delete(projects).where(inArray(projects.id, createdProjectIds)).catch(() => undefined);
    }
    if (createdTokenIds.length > 0) {
      await db.delete(mcpTokens).where(inArray(mcpTokens.id, createdTokenIds)).catch(() => undefined);
    }
    await closeDb();
  });

  function setupHarness() {
    const bus = new EventBus();
    const executionPlane = new FakeExecutionPlane({ stepDelayMs: 25 });
    const artifacts = new LocalFsArtifactStore(path.join(os.tmpdir(), `sdlc-mcp-test-${Date.now()}`));
    const registry = new ProjectRegistry({
      fakes: true,
      onFakeVcs: (projectId, vcs) => executionPlane.registerVcs(projectId, vcs),
    });
    const deps = createDeps({
      db,
      bus,
      executionPlane,
      artifacts,
      registry,
      runTokenSecret: "mcp-server-test-secret",
    });
    const workflow = new WorkflowService(deps, { controlPlanePublicUrl: "https://sdlc.sumrender.in" });
    const tokenStore = new DbMcpTokenStore(db);
    const app = createApp(workflow, {
      controlPlaneUrl: "https://sdlc.sumrender.in",
      mcpTokenStore: tokenStore,
    });

    async function mcpRpc<T>(
      rawToken: string,
      method: string,
      params: Record<string, unknown> = {},
      endpoint: "/mcp" | "/api/mcp" = "/mcp",
      extraHeaders: Record<string, string> = {},
    ): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
      const res = await app.request(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${rawToken}`,
          ...extraHeaders,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params,
        }),
      });
      const body = (await res.json()) as JsonRpcResponse<T>;
      return { status: res.status, headers: res.headers, body };
    }

    async function callTool(
      rawToken: string,
      name: string,
      args: Record<string, unknown> = {},
      endpoint: "/mcp" | "/api/mcp" = "/mcp",
    ): Promise<McpToolCallResult> {
      const { status, body } = await mcpRpc<McpToolCallResult>(
        rawToken,
        "tools/call",
        { name, arguments: args },
        endpoint,
      );
      assert.equal(status, 200, `Expected 200 from tools/call ${name}, got ${status}`);
      assert.ok(body.result, `Expected JSON-RPC result from ${name}: ${JSON.stringify(body.error)}`);
      return body.result;
    }

    return { bus, executionPlane, deps, workflow, tokenStore, app, mcpRpc, callTool };
  }

  async function seedProject(slugSuffix: string, opts?: { withPreview?: boolean }) {
    const config = ProjectConfigV3Schema.parse({
      version: 3,
      components: [{ id: "web", name: "Web" }],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false },
        { id: "development", name: "Development", kind: "DEVELOPMENT" },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
      ...(opts?.withPreview
        ? {
            preview: {
              componentId: "web",
              processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:5173" }],
              expose: { port: 5173, path: "/" },
              ttlMinutes: 30,
              autoStartOnHumanReview: false,
            },
          }
        : {}),
    });

    const slug = `mcp-test-${slugSuffix}-${Date.now().toString(36)}`;
    const [proj] = await db
      .insert(projects)
      .values({
        slug,
        name: `Project ${slugSuffix}`,
        owner: "org",
        repo: slug,
        config,
        configHash: hashProjectConfig(config),
      })
      .returning();
    createdProjectIds.push(proj!.id);
    return { project: proj!, config };
  }

  it("enforces Bearer auth, stateless 405 on GET/DELETE, and open CORS on /mcp while keeping REST CORS strict", async () => {
    const { app, tokenStore, mcpRpc } = setupHarness();

    // Missing Bearer token -> 401 + WWW-Authenticate
    const unauthRes = await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(unauthRes.status, 401);
    assert.match(unauthRes.headers.get("www-authenticate") ?? "", /Bearer/i);

    // Invalid token -> 401
    const badRes = await app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer sdlc_mcp_not_a_real_token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(badRes.status, 401);

    const { token, rawToken } = await tokenStore.createToken({
      name: "cors-test",
      role: "read",
    });
    createdTokenIds.push(token.id);

    // Non-POST returns 405 Allow: POST
    const getRes = await app.request("/mcp", {
      method: "GET",
      headers: { authorization: `Bearer ${rawToken}` },
    });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get("allow"), "POST");

    const delRes = await app.request("/api/mcp", {
      method: "DELETE",
      headers: { authorization: `Bearer ${rawToken}` },
    });
    assert.equal(delRes.status, 405);

    // Cross-origin preflight and POST succeed on /mcp and /api/mcp
    const preflight = await app.request("/mcp", {
      method: "OPTIONS",
      headers: {
        origin: "https://inspector.example.com",
        "access-control-request-method": "POST",
        "access-control-request-headers": "Authorization, Content-Type",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");

    const init = await mcpRpc<{ serverInfo: { name: string } }>(
      rawToken,
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
      "/api/mcp",
      { origin: "https://inspector.example.com" },
    );
    assert.equal(init.status, 200);
    assert.equal(init.headers.get("access-control-allow-origin"), "*");
    assert.equal(init.body.result?.serverInfo.name, "sdlc-ai-control-plane");

    // Regular API route still rejects disallowed Origin
    const restCorsBlocked = await app.request("/api/projects", {
      method: "GET",
      headers: { origin: "https://inspector.example.com" },
    });
    assert.equal(restCorsBlocked.status, 403);
  });

  it("supports REST token CRUD, revocation, expiration, tools/list, and resources/read", async () => {
    const { app, mcpRpc, tokenStore } = setupHarness();

    // Create via REST
    const createRes = await app.request("/api/mcp-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "rest-created", role: "write", expiresInDays: 30 }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as CreateMcpTokenResponse;
    createdTokenIds.push(created.token.id);
    assert.ok(created.rawToken.startsWith("sdlc_mcp_"));
    assert.equal(created.token.role, "write");
    assert.ok(created.token.expiresAt !== null);

    // List via REST (never exposes rawToken)
    const listRes = await app.request("/api/mcp-tokens");
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as McpTokensListResponse;
    assert.equal(listed.mcpEndpointPath, "/mcp");
    const found = listed.tokens.find((t) => t.id === created.token.id);
    assert.ok(found);
    assert.equal("tokenHash" in found, false);

    // List tools and resources over /mcp
    const toolsRes = await mcpRpc<{ tools: Array<{ name: string }> }>(created.rawToken, "tools/list", {});
    assert.equal(toolsRes.status, 200);
    const toolNames = new Set((toolsRes.body.result?.tools ?? []).map((t) => t.name));
    for (const expected of [
      "list_projects",
      "get_project",
      "get_project_config_schema",
      "register_project",
      "list_tasks",
      "create_task",
      "start_task",
      "get_task_status",
      "steer_task",
      "retry_task",
      "stop_task",
      "start_preview",
      "get_preview",
      "stop_preview",
      "extend_preview",
      "promote_preview",
      "tail_preview_logs",
      "run_ephemeral_e2e",
    ]) {
      assert.ok(toolNames.has(expected), `Missing tool ${expected}`);
    }

    const resourcesRes = await mcpRpc<{ resources: Array<{ uri: string }> }>(created.rawToken, "resources/list", {});
    assert.ok(resourcesRes.body.result?.resources.some((r) => r.uri === "sdlc://schemas/project-config-v3"));

    const readSchema = await mcpRpc<{ contents: Array<{ text: string }> }>(created.rawToken, "resources/read", {
      uri: "sdlc://schemas/project-config-v3",
    });
    const schemaDoc = JSON.parse(readSchema.body.result?.contents[0]?.text ?? "{}") as { schemaVersion: number };
    assert.equal(schemaDoc.schemaVersion, 3);

    // Revoke via REST -> token immediately rejected
    const revokeRes = await app.request(`/api/mcp-tokens/${created.token.id}/revoke`, { method: "POST" });
    assert.equal(revokeRes.status, 200);
    const afterRevoke = await mcpRpc(created.rawToken, "tools/list", {});
    assert.equal(afterRevoke.status, 401);

    // Expired token -> 401
    const expiredCreated = await tokenStore.createToken({ name: "expired-tok", role: "read" });
    createdTokenIds.push(expiredCreated.token.id);
    await db
      .update(mcpTokens)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(mcpTokens.id, expiredCreated.token.id));
    const afterExpire = await mcpRpc(expiredCreated.rawToken, "tools/list", {});
    assert.equal(afterExpire.status, 401);

    // Delete via REST
    const delRes = await app.request(`/api/mcp-tokens/${created.token.id}`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
  });

  it("enforces role permissions and project allowlist scoping across tools", async () => {
    const { tokenStore, callTool } = setupHarness();
    const { project: p1 } = await seedProject("scope-one");
    const { project: p2 } = await seedProject("scope-two");

    const secretPlain = "ghp_super_secret_token_value_123";
    const encrypted = secretCrypto.encrypt(secretPlain);
    await db.insert(projectSecrets).values({
      projectId: p1.id,
      name: "GITHUB_TOKEN",
      ciphertext: encrypted.ciphertext,
      hint: encrypted.hint,
    });

    const readP1 = await tokenStore.createToken({
      name: "read-p1",
      role: "read",
      projectIds: [p1.id],
    });
    createdTokenIds.push(readP1.token.id);

    // list_projects only shows p1
    const listed = parseToolJson<{ projects: Array<{ id: string }> }>(await callTool(readP1.rawToken, "list_projects"));
    assert.equal(listed.projects.some((p) => p.id === p1.id), true);
    assert.equal(listed.projects.some((p) => p.id === p2.id), false);

    // get_project on p1 works and never exposes secret value
    const gotP1 = await callTool(readP1.rawToken, "get_project", { projectId: p1.slug });
    assert.equal(gotP1.isError, undefined);
    const gotText = gotP1.content[0]?.text ?? "";
    assert.equal(gotText.includes(secretPlain), false);
    const parsedGot = parseToolJson<{ secrets: Array<{ name: string }> }>(gotP1);
    assert.equal(parsedGot.secrets.some((s) => s.name === "GITHUB_TOKEN"), true);

    // get_project on p2 rejected (403)
    const gotP2 = await callTool(readP1.rawToken, "get_project", { projectId: p2.id });
    assert.equal(gotP2.isError, true);
    assert.match(gotP2.content[0]?.text ?? "", /403/);

    // read token cannot call write tools
    const writeAttempt = await callTool(readP1.rawToken, "create_task", {
      projectId: p1.id,
      title: "Should fail",
    });
    assert.equal(writeAttempt.isError, true);
    assert.match(writeAttempt.content[0]?.text ?? "", /write/i);

    // scoped admin token cannot call register_project
    const scopedAdmin = await tokenStore.createToken({
      name: "scoped-admin",
      role: "admin",
      projectIds: [p1.id],
    });
    createdTokenIds.push(scopedAdmin.token.id);
    const scopedReg = await callTool(scopedAdmin.rawToken, "register_project", {
      owner: "org",
      repo: "blocked-reg",
    });
    assert.equal(scopedReg.isError, true);
    assert.match(scopedReg.content[0]?.text ?? "", /unrestricted admin/i);
  });

  it("allows unrestricted admin to register_project without secrets and rejects secrets payloads", async () => {
    const { tokenStore, callTool } = setupHarness();
    const admin = await tokenStore.createToken({ name: "unrestricted-admin", role: "admin" });
    createdTokenIds.push(admin.token.id);

    // Reject if caller attempts to pass secrets
    const withSecrets = await callTool(admin.rawToken, "register_project", {
      owner: "sumrender",
      repo: `mcp-reg-blocked-${Date.now().toString(36)}`,
      secrets: { GITHUB_TOKEN: "ghp_nope" },
    });
    assert.equal(withSecrets.isError, true);
    assert.match(withSecrets.content[0]?.text ?? "", /Secrets cannot be passed/i);

    // Register cleanly with starter config
    const repoName = `mcp-reg-ok-${Date.now().toString(36)}`;
    const regRes = await callTool(admin.rawToken, "register_project", {
      owner: "sumrender",
      repo: repoName,
    });
    assert.equal(regRes.isError, undefined);
    const registered = parseToolJson<{
      project: { id: string; slug: string; owner: string; repo: string };
      settingsUrl: string;
    }>(regRes);
    createdProjectIds.push(registered.project.id);
    assert.equal(registered.project.owner, "sumrender");
    assert.equal(registered.project.repo, repoName);
    assert.equal(registered.settingsUrl, `https://sdlc.sumrender.in/projects/${registered.project.slug}/settings`);
  });

  it("creates, starts, inspects, steers (question + active run), stops, and retries tasks, plus run_ephemeral_e2e stub", async () => {
    const { tokenStore, callTool, workflow } = setupHarness();
    const { project } = await seedProject("tasks");

    const ghToken = secretCrypto.encrypt("ghp_fake_tasks_token");
    await db.insert(projectSecrets).values({
      projectId: project.id,
      name: "GITHUB_TOKEN",
      ciphertext: ghToken.ciphertext,
      hint: ghToken.hint,
    });

    const writer = await tokenStore.createToken({
      name: "writer",
      role: "write",
      projectIds: [project.id],
    });
    createdTokenIds.push(writer.token.id);

    // create_task with autoStart: false -> stays in TODO
    const queuedRes = parseToolJson<{
      task: { id: string; stageKind: string; status: string };
      started: boolean;
      taskUrl: string;
    }>(
      await callTool(writer.rawToken, "create_task", {
        projectId: project.slug,
        title: "Build MCP endpoint",
        description: "Expose /mcp with Bearer tokens",
        autoStart: false,
      }),
    );
    assert.equal(queuedRes.started, false);
    assert.equal(queuedRes.task.stageKind, "TODO");

    // start_task moves it out of TODO
    const startedRes = parseToolJson<{ task: { id: string; stageKind: string } }>(
      await callTool(writer.rawToken, "start_task", { taskId: queuedRes.task.id }),
    );
    assert.notEqual(startedRes.task.stageKind, "TODO");

    // Wait for task to reach RUNNING (or settle), then stop it before creating the next task
    await waitFor(async () => {
      const d = await workflow.taskDetail(queuedRes.task.id);
      return d.agentRuns.length > 0 ? d : null;
    });
    await callTool(writer.rawToken, "stop_task", { taskId: queuedRes.task.id }).catch(() => undefined);

    // Inject a synthetic PENDING Planner question on a second task to verify steer_task question routing
    const [waitingTask] = await db
      .insert(tasks)
      .values({
        projectId: project.id,
        title: "Clarify question routing",
        stageId: "planning",
        stageKind: "PLANNING",
        status: "WAITING",
        configHash: project.configHash,
        configSnapshot: project.config,
      })
      .returning();

    const [agentRun] = await db.query.agentRuns.findMany({ limit: 1 });
    assert.ok(agentRun, "Expected an agent run row for FK");

    const [pendingQ] = await db
      .insert(questions)
      .values({
        taskId: waitingTask!.id,
        stageId: "planning",
        stageVisit: 1,
        agentRunId: agentRun.id,
        text: "Which auth mode?",
        options: ["Bearer", "OAuth"],
        status: "PENDING",
      })
      .returning();

    const statusBefore = parseToolJson<{
      pendingQuestion: { id: string; text: string } | null;
      nextActionHint: string;
    }>(await callTool(writer.rawToken, "get_task_status", { taskId: waitingTask!.id }));
    assert.equal(statusBefore.pendingQuestion?.id, pendingQ!.id);
    assert.match(statusBefore.nextActionHint, /steer_task/);

    const steeredQ = parseToolJson<{ mode: string; questionId: string }>(
      await callTool(writer.rawToken, "steer_task", {
        taskId: waitingTask!.id,
        message: "Use Bearer tokens",
      }),
    );
    assert.equal(steeredQ.mode, "answered_question");
    assert.equal(steeredQ.questionId, pendingQ!.id);

    // After answering, task transitions to RUNNING; test active-run steering, stop, and retry
    const steeredRun = parseToolJson<{ mode: string; task: { id: string } }>(
      await callTool(writer.rawToken, "steer_task", {
        taskId: waitingTask!.id,
        message: "Keep token validation strict",
      }),
    );
    assert.equal(steeredRun.mode, "steered_run");

    // Stop and retry
    const stopped = parseToolJson<{ task: { status: string } }>(
      await callTool(writer.rawToken, "stop_task", { taskId: waitingTask!.id }),
    );
    assert.equal(stopped.task.status, "FAILED");

    const retried = parseToolJson<{ task: { status: string } }>(
      await callTool(writer.rawToken, "retry_task", { taskId: waitingTask!.id }),
    );
    assert.equal(retried.task.status, "RUNNING");

    // Wait briefly for fake run to settle before cleanup
    await callTool(writer.rawToken, "stop_task", { taskId: waitingTask!.id });

    // run_ephemeral_e2e stub returns NOT_IMPLEMENTED
    const e2eStub = parseToolJson<{ implemented: boolean; status: string; message: string }>(
      await callTool(writer.rawToken, "run_ephemeral_e2e", { projectId: project.slug, ref: "main" }),
    );
    assert.equal(e2eStub.implemented, false);
    assert.equal(e2eStub.status, "NOT_IMPLEMENTED");
  });

  it("manages previews, mints signed openUrl, promotes, and tails redacted logs", async () => {
    const { tokenStore, callTool, workflow } = setupHarness();
    const { project, config } = await seedProject("previews", { withPreview: true });

    const secretVal = "super_secret_preview_key_999";
    const encrypted = secretCrypto.encrypt(secretVal);
    await db.insert(projectSecrets).values({
      projectId: project.id,
      name: "API_SECRET",
      ciphertext: encrypted.ciphertext,
      hint: encrypted.hint,
    });

    const [task] = await db
      .insert(tasks)
      .values({
        projectId: project.id,
        title: "Preview feature",
        stageId: "human-review",
        stageKind: "HUMAN_REVIEW",
        status: "WAITING",
        branchName: "task/1-preview-feature",
        configHash: project.configHash,
        configSnapshot: config,
      })
      .returning();

    const writer = await tokenStore.createToken({
      name: "preview-writer",
      role: "write",
      projectIds: [project.id],
    });
    createdTokenIds.push(writer.token.id);

    const started = parseToolJson<{ preview: { id: string; status: string } }>(
      await callTool(writer.rawToken, "start_preview", { taskId: task!.id }),
    );
    assert.equal(started.preview.status, "STARTING");

    // Wait for FakeExecutionPlane to emit preview ready
    await waitFor(async () => {
      const d = await workflow.taskDetail(task!.id);
      return d.preview?.status === "RUNNING" ? d.preview : null;
    });

    // Inject buffered logs containing a secret to verify redaction + service filtering
    await workflow.preview.onPreviewLogs(started.preview.id, {
      entries: [
        { source: "web", stream: "stdout", line: `Server boot with ${secretVal}`, ts: new Date().toISOString() },
        { source: "worker", stream: "stderr", line: "Worker warning line", ts: new Date().toISOString() },
      ],
    });

    const gotPreview = parseToolJson<{
      preview: { status: string; expiresAt: string };
      openUrl: string | null;
    }>(await callTool(writer.rawToken, "get_preview", { taskId: task!.id }));
    assert.equal(gotPreview.preview.status, "RUNNING");
    assert.ok(gotPreview.openUrl && gotPreview.openUrl.includes("?ticket="));

    const promoted = parseToolJson<{
      preview: { isMain: boolean };
      mainOpenUrl: string | null;
    }>(await callTool(writer.rawToken, "promote_preview", { taskId: task!.id }));
    assert.equal(promoted.preview.isMain, true);
    assert.ok(promoted.mainOpenUrl && promoted.mainOpenUrl.includes("?ticket="));

    const extended = parseToolJson<{ preview: { expiresAt: string } }>(
      await callTool(writer.rawToken, "extend_preview", { taskId: task!.id, minutes: 45 }),
    );
    assert.ok(
      new Date(extended.preview.expiresAt).getTime() > new Date(gotPreview.preview.expiresAt).getTime(),
    );

    const tailed = parseToolJson<{
      lines: Array<{ service: string; line: string }>;
      totalReturned: number;
    }>(await callTool(writer.rawToken, "tail_preview_logs", { taskId: task!.id, service: "web", lines: 10 }));
    assert.ok(tailed.totalReturned >= 1);
    assert.equal(
      tailed.lines.every((l) => l.service === "web"),
      true,
    );
    assert.equal(
      tailed.lines.some((l) => l.line.includes("<REDACTED>")),
      true,
    );
    assert.equal(
      tailed.lines.some((l) => l.line.includes(secretVal)),
      false,
    );

    const stopped = parseToolJson<{ preview: { status: string } }>(
      await callTool(writer.rawToken, "stop_preview", { taskId: task!.id }),
    );
    assert.equal(stopped.preview.status, "STOPPED");
  });
});
