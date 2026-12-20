import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import {
  ProjectConfigV3Schema,
  hashProjectConfig,
  type CreateMcpTokenResponse,
  type McpTokensListResponse,
  type OrgMemberRole,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { createSession, sessionCookieName } from "../auth/session.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import {
  agentRuns,
  approvals,
  artifacts,
  mcpTokens,
  orgMembers,
  organizations,
  projectSecrets,
  projects,
  questions,
  reviews,
  tasks,
  users,
} from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { EventBus } from "../events/bus.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { createDeps } from "../pipeline/deps.js";
import { WorkflowService } from "../pipeline/workflow.js";
import { createApp } from "../routes/app.js";
import { DbMcpTokenStore } from "./tokens.js";

/** Every tool registered by the original monolithic `createConfiguredMcpServer` (39 tools, plus 1 prompt and 1 resource). */
const EXPECTED_MCP_TOOL_NAMES: readonly string[] = [
  "list_projects",
  "get_project",
  "get_project_config_schema",
  "register_project",
  "update_project",
  "update_project_settings",
  "archive_project",
  "restore_project",
  "delete_project",
  "list_tasks",
  "create_task",
  "start_task",
  "get_task_status",
  "steer_task",
  "retry_task",
  "stop_task",
  "pause_task",
  "resume_task",
  "send_back_task",
  "retry_task_new_branch",
  "answer_task_question",
  "delete_task",
  "decide_review",
  "update_review",
  "send_review_back",
  "demote_preview",
  "list_models",
  "list_task_artifacts",
  "get_action_links",
  "start_preview",
  "get_preview",
  "stop_preview",
  "extend_preview",
  "promote_preview",
  "tail_preview_logs",
  "run_ephemeral_e2e",
  "get_ephemeral_e2e_status",
  "tail_ephemeral_e2e_logs",
  "cancel_ephemeral_e2e",
];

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
  const controlPlaneUrl = "https://sdlc.example.com";
  const cookieName = sessionCookieName(controlPlaneUrl);
  const dbScope = createDbScope(db);
  const createdOrgIds: string[] = [];
  const createdUserIds: string[] = [];
  const tempDirs: string[] = [];

  before(async () => {
    await runMigrations();
  });

  after(async () => {
    await dbScope.system().transaction(async (tx) => {
      for (const orgId of createdOrgIds) {
        await tx.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
      }
      for (const userId of createdUserIds) {
        await tx.delete(users).where(eq(users.id, userId)).catch(() => undefined);
      }
    });
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await closeDb();
  });

  async function seedOrgAndUser(label: string, role: OrgMemberRole = "owner") {
    const orgId = randomUUID();
    const userId = randomUUID();
    const slug = `${label}-${orgId.slice(0, 8)}`;
    const dek = await defaultTenantVault.generateWrappedDek();

    await dbScope.system().transaction(async (tx) => {
      await tx.insert(users).values({
        id: userId,
        githubId: `gh-${userId}`,
        githubLogin: `user-${userId.slice(0, 6)}`,
        name: `User ${label}`,
        email: `${slug}@example.com`,
      });
      await tx.insert(organizations).values({
        id: orgId,
        slug,
        name: `Org ${label}`,
        encryptedDek: dek.encryptedDek,
        dekVersion: dek.dekVersion,
        maxConcurrentTasks: 10,
      });
      await tx.insert(orgMembers).values({
        orgId,
        userId,
        role,
      });
    });

    createdOrgIds.push(orgId);
    createdUserIds.push(userId);

    const { rawToken } = await createSession(dbScope, {
      userId,
      activeOrgId: orgId,
      ttlDays: 7,
    });

    return {
      orgId,
      orgSlug: slug,
      userId,
      sessionCookie: `${cookieName}=${encodeURIComponent(rawToken)}`,
    };
  }

  function setupHarness() {
    const bus = new EventBus(dbScope);
    const executionPlane = new FakeExecutionPlane({ stepDelayMs: 25 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-mcp-test-"));
    tempDirs.push(dir);
    const artifacts = new LocalFsArtifactStore(dir);
    const registry = new ProjectRegistry({
      fakes: true,
      env: {
        SANDBOX_IMAGE: "mcr.microsoft.com/playwright:v1.62.1-noble",
        MODEL_DEVELOPER: "opencode/deepseek-v4.1-flash-free",
        MODEL_FAST: "opencode/deepseek-v4.1-flash-free",
      },
      dbScope,
      vault: defaultTenantVault,
      onFakeVcs: (projectId, vcs) => executionPlane.registerVcs(projectId, vcs),
    });
    const deps = createDeps({
      db,
      dbScope,
      vault: defaultTenantVault,
      bus,
      executionPlane,
      artifacts,
      registry,
      runTokenSecret: "mcp-server-test-secret",
    });
    const workflow = new WorkflowService(deps, { controlPlanePublicUrl: controlPlaneUrl });
    const tokenStore = new DbMcpTokenStore(dbScope);
    const app = createApp(workflow, {
      controlPlaneUrl,
      mcpTokenStore: tokenStore,
      authMode: "required",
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

  async function seedProject(orgId: string, slugSuffix: string, opts?: { withPreview?: boolean; withVerify?: boolean }) {
    const config = ProjectConfigV3Schema.parse({
      version: 3,
      components: [
        {
          id: "web",
          name: "Web",
          ...(opts?.withVerify
            ? {
                verify: {
                  runner: "playwright",
                  processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:5173" }],
                  tests: [{ name: "e2e", command: "pnpm test:e2e" }],
                },
              }
            : {}),
        },
      ],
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

    const slug = `mcp-test-${slugSuffix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const proj = await dbScope.forOrg(orgId).transaction(async (tx) => {
      const [row] = await tx
        .insert(projects)
        .values({
          orgId,
          slug,
          previewSlug: slug,
          name: `Project ${slugSuffix}`,
          owner: "org",
          repo: slug,
          config,
          configHash: hashProjectConfig(config),
        })
        .returning();
      return row!;
    });
    return { project: proj, config };
  }

  it("enforces Bearer auth, stateless 405 on GET/DELETE, and open CORS on /mcp while keeping REST CORS strict", async () => {
    const { app, tokenStore, mcpRpc } = setupHarness();
    const { orgId } = await seedOrgAndUser("cors");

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

    const { rawToken } = await tokenStore.createToken(orgId, {
      name: "cors-test",
      role: "read",
    });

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

  it("supports REST token CRUD, role gating, revocation, expiration, tools/list, and resources/read", async () => {
    const { app, callTool, mcpRpc, tokenStore } = setupHarness();
    const { orgId, sessionCookie } = await seedOrgAndUser("crud", "owner");
    const { sessionCookie: memberCookie } = await seedOrgAndUser("member-check", "member");

    // Member cannot create an unrestricted/admin token (403)
    const memberForbidden = await app.request("/api/mcp-tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: memberCookie,
        origin: controlPlaneUrl,
      },
      body: JSON.stringify({ name: "unrestricted-by-member", role: "write" }),
    });
    assert.equal(memberForbidden.status, 403);

    // Create via REST as owner
    const createRes = await app.request("/api/mcp-tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: sessionCookie,
        origin: controlPlaneUrl,
      },
      body: JSON.stringify({ name: "rest-created", role: "write", expiresInDays: 30 }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as CreateMcpTokenResponse;
    assert.ok(created.rawToken.startsWith("sdlc_mcp_"));
    assert.equal(created.token.orgId, orgId);
    assert.equal(created.token.role, "write");
    assert.ok(created.token.expiresAt !== null);

    // List via REST (never exposes rawToken)
    const listRes = await app.request("/api/mcp-tokens", {
      headers: { cookie: sessionCookie },
    });
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as McpTokensListResponse;
    assert.equal(listed.mcpEndpointPath, "/mcp");
    const found = listed.tokens.find((t) => t.id === created.token.id);
    assert.ok(found);
    assert.equal("tokenHash" in found, false);

    // Initialize exposes server instructions enforcing full-stack & sidecar audit
    const initRes = await mcpRpc<{ instructions?: string; capabilities?: { prompts?: Record<string, unknown> } }>(
      created.rawToken,
      "initialize",
      {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    );
    assert.equal(initRes.status, 200);
    assert.match(initRes.body.result?.instructions ?? "", /runtime\.sidecars/);
    assert.match(initRes.body.result?.instructions ?? "", /databases/i);
    assert.ok(initRes.body.result?.capabilities?.prompts, "Expected prompts capability");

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
      "get_ephemeral_e2e_status",
      "tail_ephemeral_e2e_logs",
      "cancel_ephemeral_e2e",
    ]) {
      assert.ok(toolNames.has(expected), `Missing tool ${expected}`);
    }
    // Exact registered tool set: guards the per-domain split of mcp/tools/* against
    // dropped or accidentally added tools.
    assert.deepEqual([...toolNames].sort(), [...EXPECTED_MCP_TOOL_NAMES].sort());

    const resourcesRes = await mcpRpc<{ resources: Array<{ uri: string }> }>(created.rawToken, "resources/list", {});
    assert.ok(resourcesRes.body.result?.resources.some((r) => r.uri === "sdlc://schemas/project-config-v3"));
    assert.deepEqual(
      (resourcesRes.body.result?.resources ?? []).map((r) => r.uri),
      ["sdlc://schemas/project-config-v3"],
    );

    const readSchema = await mcpRpc<{ contents: Array<{ text: string }> }>(created.rawToken, "resources/read", {
      uri: "sdlc://schemas/project-config-v3",
    });
    const schemaDoc = JSON.parse(readSchema.body.result?.contents[0]?.text ?? "{}") as {
      schemaVersion: number;
      fieldGuide: { components: string; preview: string; runtime: string };
      localDependencyAuditChecklist: string[];
      fullStackExample: { runtime: { sidecars: Array<{ name: string }> } };
    };
    assert.equal(schemaDoc.schemaVersion, 3);
    assert.match(schemaDoc.fieldGuide.components, /\bdir\b/);
    assert.match(schemaDoc.fieldGuide.components, /\bpaths\b/);
    assert.match(schemaDoc.fieldGuide.runtime, /\bsidecars\b/);
    assert.match(schemaDoc.fieldGuide.preview, /\bprocesses\b/);
    assert.ok(schemaDoc.localDependencyAuditChecklist.length >= 6);
    assert.equal(ProjectConfigV3Schema.safeParse(schemaDoc.fullStackExample).success, true);
    assert.ok(schemaDoc.fullStackExample.runtime.sidecars.some((s) => s.name === "postgres"));

    const schemaToolRes = await callTool(created.rawToken, "get_project_config_schema");
    const schemaToolDoc = parseToolJson<typeof schemaDoc>(schemaToolRes);
    assert.equal(schemaToolDoc.schemaVersion, 3);
    assert.ok(schemaToolDoc.fullStackExample.runtime.sidecars.length > 0);

    const promptsRes = await mcpRpc<{ prompts: Array<{ name: string }> }>(created.rawToken, "prompts/list", {});
    assert.equal(promptsRes.status, 200);
    assert.ok(promptsRes.body.result?.prompts.some((p) => p.name === "onboard_project"));
    assert.deepEqual(
      (promptsRes.body.result?.prompts ?? []).map((p) => p.name),
      ["onboard_project"],
    );

    const promptGetRes = await mcpRpc<{
      messages: Array<{ role: string; content: { type: string; text: string } }>;
    }>(created.rawToken, "prompts/get", {
      name: "onboard_project",
      arguments: { owner: "acme", repo: "fullstack-app", defaultBranch: "main" },
    });
    assert.equal(promptGetRes.status, 200);
    const promptText = promptGetRes.body.result?.messages[0]?.content.text ?? "";
    assert.match(promptText, /acme\/fullstack-app/);
    assert.match(promptText, /runtime\.sidecars/);
    assert.match(promptText, /docker-compose/i);

    // Revoke via REST -> token immediately rejected
    const revokeRes = await app.request(`/api/mcp-tokens/${created.token.id}/revoke`, {
      method: "POST",
      headers: { cookie: sessionCookie, origin: controlPlaneUrl },
    });
    assert.equal(revokeRes.status, 200);
    const afterRevoke = await mcpRpc(created.rawToken, "tools/list", {});
    assert.equal(afterRevoke.status, 401);

    // Expired token -> 401
    const expiredCreated = await tokenStore.createToken(orgId, { name: "expired-tok", role: "read" });
    await dbScope.forOrg(orgId).transaction(async (tx) => {
      await tx
        .update(mcpTokens)
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(mcpTokens.id, expiredCreated.token.id));
    });
    const afterExpire = await mcpRpc(expiredCreated.rawToken, "tools/list", {});
    assert.equal(afterExpire.status, 401);

    // Delete via REST
    const delRes = await app.request(`/api/mcp-tokens/${created.token.id}`, {
      method: "DELETE",
      headers: { cookie: sessionCookie, origin: controlPlaneUrl },
    });
    assert.equal(delRes.status, 200);
  });

  it("enforces role permissions and project allowlist scoping across tools", async () => {
    const { tokenStore, callTool } = setupHarness();
    const { orgId } = await seedOrgAndUser("scope");
    const { project: p1 } = await seedProject(orgId, "scope-one");
    const { project: p2 } = await seedProject(orgId, "scope-two");

    const secretPlain = "ghp_super_secret_token_value_123";
    await dbScope.forOrg(orgId).transaction(async (tx) => {
      const encrypted = await defaultTenantVault.encryptSecret(
        orgId,
        `project:${p1.id}`,
        "GITHUB_TOKEN",
        secretPlain,
        tx,
      );
      await tx.insert(projectSecrets).values({
        orgId,
        projectId: p1.id,
        name: "GITHUB_TOKEN",
        ciphertext: encrypted.ciphertext,
        hint: encrypted.hint,
        dekVersion: encrypted.dekVersion,
      });
    });

    const readP1 = await tokenStore.createToken(orgId, {
      name: "read-p1",
      role: "read",
      projectIds: [p1.id],
    });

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
    const scopedAdmin = await tokenStore.createToken(orgId, {
      name: "scoped-admin",
      role: "admin",
      projectIds: [p1.id],
    });
    const scopedReg = await callTool(scopedAdmin.rawToken, "register_project", {
      owner: "org",
      repo: "blocked-reg",
    });
    assert.equal(scopedReg.isError, true);
    assert.match(scopedReg.content[0]?.text ?? "", /unrestricted admin/i);
  });

  it("allows unrestricted admin to register_project without secrets and rejects secrets payloads", async () => {
    const { tokenStore, callTool } = setupHarness();
    const { orgId } = await seedOrgAndUser("reg");
    const admin = await tokenStore.createToken(orgId, { name: "unrestricted-admin", role: "admin" });

    // Reject if caller attempts to pass secrets
    const withSecrets = await callTool(admin.rawToken, "register_project", {
      owner: "acme",
      repo: `mcp-reg-blocked-${Date.now().toString(36)}`,
      secrets: { GITHUB_TOKEN: "ghp_nope" },
    });
    assert.equal(withSecrets.isError, true);
    assert.match(withSecrets.content[0]?.text ?? "", /Secrets cannot be passed/i);

    // Register cleanly with starter config -> warns when sidecars are omitted
    const repoName = `mcp-reg-ok-${Date.now().toString(36)}`;
    const regRes = await callTool(admin.rawToken, "register_project", {
      owner: "acme",
      repo: repoName,
    });
    assert.equal(regRes.isError, undefined);
    const registered = parseToolJson<{
      project: { id: string; slug: string; owner: string; repo: string };
      settingsUrl: string;
      configWarnings: string[];
    }>(regRes);
    assert.equal(registered.project.owner, "acme");
    assert.equal(registered.project.repo, repoName);
    assert.equal(registered.settingsUrl, `${controlPlaneUrl}/projects/${registered.project.slug}/settings`);
    assert.equal(registered.configWarnings.length, 1);
    assert.match(registered.configWarnings[0] ?? "", /runtime\.sidecars/);

    // Register with explicit DB sidecar -> no sidecar omission warning
    const repoWithDb = `mcp-reg-db-${Date.now().toString(36)}`;
    const regDbRes = await callTool(admin.rawToken, "register_project", {
      owner: "acme",
      repo: repoWithDb,
      config: {
        version: 3,
        runtime: {
          sidecars: [
            {
              name: "postgres",
              image: "postgres:16-alpine",
              ports: [5432],
              env: { POSTGRES_USER: "postgres", POSTGRES_PASSWORD: "dev", POSTGRES_DB: "app" },
            },
          ],
        },
        components: [{ id: "api", name: "API" }],
        pipeline: [
          { id: "plan", name: "Plan", kind: "PLANNING" },
          { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
          { id: "human", name: "Human Review", kind: "HUMAN_REVIEW" },
        ],
      },
    });
    assert.equal(regDbRes.isError, undefined);
    const registeredWithDb = parseToolJson<{ configWarnings: string[] }>(regDbRes);
    assert.deepEqual(registeredWithDb.configWarnings, []);
  });

  it("creates, starts, inspects, steers (question + active run), stops, and retries tasks, plus run_ephemeral_e2e stub", async () => {
    const { tokenStore, callTool, workflow } = setupHarness();
    const { orgId } = await seedOrgAndUser("tasks");
    const { project } = await seedProject(orgId, "tasks");

    await dbScope.forOrg(orgId).transaction(async (tx) => {
      const ghToken = await defaultTenantVault.encryptSecret(
        orgId,
        `project:${project.id}`,
        "GITHUB_TOKEN",
        "ghp_fake_tasks_token",
        tx,
      );
      await tx.insert(projectSecrets).values({
        orgId,
        projectId: project.id,
        name: "GITHUB_TOKEN",
        ciphertext: ghToken.ciphertext,
        hint: ghToken.hint,
        dekVersion: ghToken.dekVersion,
      });
    });

    const writer = await tokenStore.createToken(orgId, {
      name: "writer",
      role: "write",
      projectIds: [project.id],
    });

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
      const d = await workflow.taskDetail(orgId, queuedRes.task.id);
      return d.agentRuns.length > 0 ? d : null;
    });
    await callTool(writer.rawToken, "stop_task", { taskId: queuedRes.task.id }).catch(() => undefined);

    // Inject a synthetic PENDING Planner question on a second task to verify steer_task question routing
    const { waitingTask, pendingQ } = await dbScope.forOrg(orgId).transaction(async (tx) => {
      const [wt] = await tx
        .insert(tasks)
        .values({
          orgId,
          projectId: project.id,
          title: "Clarify question routing",
          stageId: "planning",
          stageKind: "PLANNING",
          status: "WAITING",
          configHash: project.configHash,
          configSnapshot: project.config,
        })
        .returning();

      const [agentRun] = await tx.query.agentRuns.findMany({ limit: 1 });
      assert.ok(agentRun, "Expected an agent run row for FK");

      const [pq] = await tx
        .insert(questions)
        .values({
          orgId,
          taskId: wt!.id,
          stageId: "planning",
          stageVisit: 1,
          agentRunId: agentRun.id,
          text: "Which auth mode?",
          options: ["Bearer", "OAuth"],
          status: "PENDING",
        })
        .returning();

      return { waitingTask: wt!, pendingQ: pq! };
    });

    const statusBefore = parseToolJson<{
      pendingQuestion: { id: string; text: string } | null;
      nextActionHint: string;
    }>(await callTool(writer.rawToken, "get_task_status", { taskId: waitingTask.id }));
    assert.equal(statusBefore.pendingQuestion?.id, pendingQ.id);
    assert.match(statusBefore.nextActionHint, /steer_task/);

    const steeredQ = parseToolJson<{ mode: string; questionId: string }>(
      await callTool(writer.rawToken, "steer_task", {
        taskId: waitingTask.id,
        message: "Use Bearer tokens",
      }),
    );
    assert.equal(steeredQ.mode, "answered_question");
    assert.equal(steeredQ.questionId, pendingQ.id);

    // After answering, task transitions to RUNNING; test active-run steering, stop, and retry
    const steeredRun = parseToolJson<{ mode: string; task: { id: string } }>(
      await callTool(writer.rawToken, "steer_task", {
        taskId: waitingTask.id,
        message: "Keep token validation strict",
      }),
    );
    assert.equal(steeredRun.mode, "steered_run");

    // Stop and retry
    const stopped = parseToolJson<{ task: { status: string } }>(
      await callTool(writer.rawToken, "stop_task", { taskId: waitingTask.id }),
    );
    assert.equal(stopped.task.status, "FAILED");

    const retried = parseToolJson<{ task: { status: string } }>(
      await callTool(writer.rawToken, "retry_task", { taskId: waitingTask.id }),
    );
    assert.equal(retried.task.status, "RUNNING");

    // Wait briefly for fake run to settle before cleanup
    await callTool(writer.rawToken, "stop_task", { taskId: waitingTask.id });
  });

  it("launches, inspects, tails logs, and cancels standalone ephemeral E2E runs over MCP", async () => {
    const { tokenStore, callTool } = setupHarness();
    const { orgId } = await seedOrgAndUser("e2e-mcp");
    const { project } = await seedProject(orgId, "e2e-mcp", { withVerify: true });

    const writer = await tokenStore.createToken(orgId, {
      name: "e2e-writer",
      role: "write",
      projectIds: [project.id],
    });
    const reader = await tokenStore.createToken(orgId, {
      name: "e2e-reader",
      role: "read",
      projectIds: [project.id],
    });

    const e2eStarted = parseToolJson<{ run: { id: string; status: string; capture: { video: string; trace: string } }; uiUrl: string }>(
      await callTool(writer.rawToken, "run_ephemeral_e2e", {
        projectId: project.slug,
        ref: "main",
        capture: { video: "on", trace: "retain-on-failure", htmlReport: true },
      }),
    );
    assert.ok(e2eStarted.run.id);
    assert.equal(e2eStarted.run.capture.video, "on");
    assert.match(e2eStarted.uiUrl, new RegExp(`/e2e-runs/${e2eStarted.run.id}$`));

    const e2eDone = await waitFor(async () => {
      const status = parseToolJson<{ run: { id: string; status: string; passed: number | null; reportUrl: string | null } }>(
        await callTool(reader.rawToken, "get_ephemeral_e2e_status", { e2eRunId: e2eStarted.run.id }),
      );
      return status.run.status === "COMPLETED" ? status : null;
    });
    assert.equal(e2eDone.run.status, "COMPLETED");
    assert.ok((e2eDone.run.passed ?? 0) > 0);
    assert.ok(e2eDone.run.reportUrl);

    const e2eLogs = parseToolJson<{ e2eRunId: string; status: string; lines: unknown[] }>(
      await callTool(reader.rawToken, "tail_ephemeral_e2e_logs", { e2eRunId: e2eStarted.run.id, lines: 50 }),
    );
    assert.equal(e2eLogs.e2eRunId, e2eStarted.run.id);
    assert.ok(e2eLogs.lines.length > 0);

    // Read-only token cannot trigger run_ephemeral_e2e
    const e2eReadForbidden = await callTool(reader.rawToken, "run_ephemeral_e2e", {
      projectId: project.slug,
      ref: "main",
    });
    assert.equal(e2eReadForbidden.isError, true);

    const cancelRes = parseToolJson<{ run: { id: string; status: string } }>(
      await callTool(writer.rawToken, "cancel_ephemeral_e2e", { e2eRunId: e2eStarted.run.id }),
    );
    assert.equal(cancelRes.run.id, e2eStarted.run.id);
  });

  it("manages previews, mints signed openUrl, promotes, and tails redacted logs", async () => {
    const { tokenStore, callTool, workflow } = setupHarness();
    const { orgId } = await seedOrgAndUser("previews");
    const { project, config } = await seedProject(orgId, "previews", { withPreview: true });

    const secretVal = "super_secret_preview_key_999";
    const task = await dbScope.forOrg(orgId).transaction(async (tx) => {
      const encrypted = await defaultTenantVault.encryptSecret(
        orgId,
        `project:${project.id}`,
        "API_SECRET",
        secretVal,
        tx,
      );
      await tx.insert(projectSecrets).values({
        orgId,
        projectId: project.id,
        name: "API_SECRET",
        ciphertext: encrypted.ciphertext,
        hint: encrypted.hint,
        dekVersion: encrypted.dekVersion,
      });

      const [t] = await tx
        .insert(tasks)
        .values({
          orgId,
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
      return t!;
    });

    const writer = await tokenStore.createToken(orgId, {
      name: "preview-writer",
      role: "write",
      projectIds: [project.id],
    });

    const started = parseToolJson<{ preview: { id: string; status: string } }>(
      await callTool(writer.rawToken, "start_preview", { taskId: task.id }),
    );
    assert.equal(started.preview.status, "STARTING");

    // Wait for FakeExecutionPlane to emit preview ready
    await waitFor(async () => {
      const d = await workflow.taskDetail(orgId, task.id);
      return d.preview?.status === "RUNNING" ? d.preview : null;
    });

    // Inject buffered logs containing a secret to verify redaction + service filtering
    await workflow.preview.onPreviewLogs(started.preview.id, {
      runId: started.preview.id,
      entries: [
        { seq: 0, source: "web", stream: "stdout", line: `Server boot with ${secretVal}`, at: new Date().toISOString() },
        { seq: 1, source: "worker", stream: "stderr", line: "Worker warning line", at: new Date().toISOString() },
      ],
    });

    const gotPreview = parseToolJson<{
      preview: { status: string; expiresAt: string };
      openUrl: string | null;
    }>(await callTool(writer.rawToken, "get_preview", { taskId: task.id }));
    assert.equal(gotPreview.preview.status, "RUNNING");
    assert.ok(gotPreview.openUrl && gotPreview.openUrl.includes("?ticket="));

    const promoted = parseToolJson<{
      preview: { isMain: boolean };
      mainOpenUrl: string | null;
    }>(await callTool(writer.rawToken, "promote_preview", { taskId: task.id }));
    assert.equal(promoted.preview.isMain, true);
    assert.ok(promoted.mainOpenUrl && promoted.mainOpenUrl.includes("?ticket="));

    const extended = parseToolJson<{ preview: { expiresAt: string } }>(
      await callTool(writer.rawToken, "extend_preview", { taskId: task.id, minutes: 45 }),
    );
    assert.ok(
      new Date(extended.preview.expiresAt).getTime() > new Date(gotPreview.preview.expiresAt).getTime(),
    );

    const tailed = parseToolJson<{
      lines: Array<{ service: string; line: string }>;
      totalReturned: number;
    }>(await callTool(writer.rawToken, "tail_preview_logs", { taskId: task.id, service: "web", lines: 10 }));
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
      await callTool(writer.rawToken, "stop_preview", { taskId: task.id }),
    );
    assert.equal(stopped.preview.status, "STOPPED");
  });

  it("supports standalone preview lifecycle via MCP without any task", async () => {
    const { deps, workflow, tokenStore, callTool } = setupHarness();
    const { orgId } = await seedOrgAndUser("prev-standalone-mcp");
    const { project } = await seedProject(orgId, "prev-standalone-mcp", { withPreview: true });

    const secretVal = "standalone_secret_abc_789";
    await dbScope.forOrg(orgId).transaction(async (tx) => {
      const encrypted = await defaultTenantVault.encryptSecret(
        orgId,
        `project:${project.id}`,
        "API_SECRET",
        secretVal,
        tx,
      );
      await tx.insert(projectSecrets).values({
        orgId,
        projectId: project.id,
        name: "API_SECRET",
        ciphertext: encrypted.ciphertext,
        hint: encrypted.hint,
        dekVersion: encrypted.dekVersion,
      });
    });

    const writer = await tokenStore.createToken(orgId, {
      name: "standalone-preview-writer",
      role: "write",
      projectIds: [project.id],
    });

    // Validation: must provide exactly one of taskId or projectId
    const missingBoth = await callTool(writer.rawToken, "start_preview", {});
    assert.equal(missingBoth.isError, true);

    const started = parseToolJson<{
      preview: { id: string; taskId: string | null; branchName: string; status: string };
      projectUrl: string;
    }>(await callTool(writer.rawToken, "start_preview", { projectId: project.slug }));
    assert.equal(started.preview.taskId, null);
    assert.equal(started.preview.branchName, "main");
    assert.equal(started.preview.status, "STARTING");
    assert.ok(started.projectUrl.includes(`/projects/${project.slug}`));

    await waitFor(async () => {
      const p = await workflow.preview.getById(orgId, started.preview.id);
      return p?.status === "RUNNING" ? p : null;
    });

    const gotByProject = parseToolJson<{
      preview: { id: string; status: string; taskId: string | null };
      openUrl: string | null;
      projectUrl: string;
    }>(await callTool(writer.rawToken, "get_preview", { projectId: project.slug }));
    assert.equal(gotByProject.preview.id, started.preview.id);
    assert.equal(gotByProject.preview.status, "RUNNING");
    assert.equal(gotByProject.preview.taskId, null);
    assert.ok(gotByProject.openUrl && gotByProject.openUrl.includes("?ticket="));

    const gotById = parseToolJson<{
      preview: { id: string; status: string };
      openUrl: string | null;
    }>(await callTool(writer.rawToken, "get_preview", { previewId: started.preview.id }));
    assert.equal(gotById.preview.id, started.preview.id);
    assert.ok(gotById.openUrl);

    const promoted = parseToolJson<{
      preview: { isMain: boolean };
      mainOpenUrl: string | null;
    }>(await callTool(writer.rawToken, "promote_preview", { projectId: project.slug }));
    assert.equal(promoted.preview.isMain, true);
    assert.ok(promoted.mainOpenUrl && promoted.mainOpenUrl.includes("?ticket="));

    const extended = parseToolJson<{ preview: { expiresAt: string } }>(
      await callTool(writer.rawToken, "extend_preview", { previewId: started.preview.id, minutes: 45 }),
    );
    assert.ok(Date.parse(extended.preview.expiresAt) > Date.now());

    await workflow.preview.onPreviewLogs(started.preview.id, {
      runId: started.preview.id,
      entries: [
        { seq: 0, source: "web", stream: "stdout", line: `Booted with ${secretVal}`, at: new Date().toISOString() },
      ],
    });
    const tailed = parseToolJson<{ lines: Array<{ service: string; line: string }>; totalReturned: number }>(
      await callTool(writer.rawToken, "tail_preview_logs", { projectId: project.slug, service: "web", lines: 10 }),
    );
    assert.ok(tailed.totalReturned >= 1);
    assert.equal(tailed.lines.some((l) => l.line.includes("<REDACTED>")), true);
    assert.equal(tailed.lines.some((l) => l.line.includes(secretVal)), false);

    const demoted = parseToolJson<{ preview: { isMain: boolean } }>(
      await callTool(writer.rawToken, "demote_preview", { previewId: started.preview.id }),
    );
    assert.equal(demoted.preview.isMain, false);

    const stopped = parseToolJson<{ preview: { status: string } }>(
      await callTool(writer.rawToken, "stop_preview", { projectId: project.slug }),
    );
    assert.equal(stopped.preview.status, "STOPPED");
    deps.registry.invalidateProject(project.id);
  });

  it("supports Bucket 2 project/task/review tools and returns browser deep-links", async () => {
    const { tokenStore, callTool } = setupHarness();
    const { orgId } = await seedOrgAndUser("bucket2");
    const { project, config } = await seedProject(orgId, "bucket2");

    const admin = await tokenStore.createToken(orgId, {
      name: "bucket2-admin",
      role: "admin",
    });

    // Reject secrets in update_project
    const updateWithSecrets = await callTool(admin.rawToken, "update_project", {
      projectId: project.slug,
      name: "Should fail",
      secrets: { API_KEY: "nope" },
    });
    assert.equal(updateWithSecrets.isError, true);

    // update_project with missing secret reference returns secretsUrl + missingSecrets
    const updatedConfig = {
      ...config,
      runtime: {
        ...config.runtime,
        env: { CUSTOM_KEY: "${{ secrets.CUSTOM_KEY }}" },
      },
    };
    const updatedProj = parseToolJson<{
      project: { name: string };
      missingSecrets: string[];
      links: { secretsUrl: string; githubAppUrl: string };
    }>(
      await callTool(admin.rawToken, "update_project", {
        projectId: project.slug,
        name: "Renamed Project",
        config: updatedConfig,
      }),
    );
    assert.equal(updatedProj.project.name, "Renamed Project");
    assert.deepEqual(updatedProj.missingSecrets, ["CUSTOM_KEY"]);
    assert.equal(
      updatedProj.links.secretsUrl,
      `${controlPlaneUrl}/projects/${project.slug}/settings?action=edit-secrets#secrets`,
    );
    assert.equal(updatedProj.links.githubAppUrl, `${controlPlaneUrl}/projects/${project.slug}/settings#github-app`);

    // update_project_settings
    const settingsUpdated = parseToolJson<{ project: { maxConcurrentTasks: number } }>(
      await callTool(admin.rawToken, "update_project_settings", {
        projectId: project.id,
        maxConcurrentTasks: 5,
      }),
    );
    assert.equal(settingsUpdated.project.maxConcurrentTasks, 5);

    // archive & restore
    const archived = parseToolJson<{ project: { archivedAt: string | null } }>(
      await callTool(admin.rawToken, "archive_project", { projectId: project.slug }),
    );
    assert.ok(archived.project.archivedAt);

    const restored = parseToolJson<{ project: { archivedAt: string | null } }>(
      await callTool(admin.rawToken, "restore_project", { projectId: project.slug }),
    );
    assert.equal(restored.project.archivedAt, null);

    // list_models & get_action_links
    const models = parseToolJson<{ models: unknown[] }>(
      await callTool(admin.rawToken, "list_models", { projectId: project.id }),
    );
    assert.ok(Array.isArray(models.models));

    const seededTask = await dbScope.forOrg(orgId).transaction(async (tx) => {
      const [t] = await tx
        .insert(tasks)
        .values({
          orgId,
          projectId: project.id,
          title: "Reviewable task",
          stageId: "human-review",
          stageKind: "HUMAN_REVIEW",
          status: "WAITING",
          branchName: "task/99-reviewable",
          configHash: project.configHash,
          configSnapshot: config,
        })
        .returning();
      const [ap] = await tx
        .insert(approvals)
        .values({
          orgId,
          taskId: t!.id,
          stageId: "human-review",
          status: "PENDING",
        })
        .returning();
      const [run] = await tx
        .insert(agentRuns)
        .values({
          orgId,
          taskId: t!.id,
          stageId: "review",
          stageVisit: 1,
          agent: "REVIEWER",
          reviewerId: "quality",
          model: "opencode/deepseek-v4.1-flash-free",
          status: "COMPLETED",
        })
        .returning();
      const [rev] = await tx
        .insert(reviews)
        .values({
          orgId,
          taskId: t!.id,
          stageId: "review",
          stageVisit: 1,
          agentRunId: run!.id,
          reviewerId: "quality",
          verdict: "PASS",
          findings: [],
        })
        .returning();
      await tx.insert(artifacts).values({
        orgId,
        taskId: t!.id,
        projectId: project.id,
        stageId: "dev",
        type: "PLAN",
        name: "summary.md",
        storageKey: `orgs/${orgId}/tasks/${t!.id}/summary.md`,
        contentType: "text/markdown",
        sizeBytes: 12,
      });
      return { task: t!, approval: ap!, review: rev! };
    });

    // get_task_status includes decisionUrl + pendingApproval in HUMAN_REVIEW
    const statusRes = parseToolJson<{
      pendingApproval: { id: string; decisionUrl: string } | null;
      links: { decisionUrl: string };
      nextActionHint: string;
    }>(await callTool(admin.rawToken, "get_task_status", { taskId: seededTask.task.id }));
    assert.equal(statusRes.pendingApproval?.id, seededTask.approval.id);
    assert.equal(statusRes.links.decisionUrl, `${controlPlaneUrl}/tasks/${seededTask.task.id}#decision`);
    assert.match(statusRes.nextActionHint, /#decision/);

    // list_task_artifacts & get_action_links
    const artRes = parseToolJson<{ artifacts: Array<{ name: string; contentUrl: string }> }>(
      await callTool(admin.rawToken, "list_task_artifacts", { taskId: seededTask.task.id }),
    );
    assert.equal(artRes.artifacts.length, 1);
    assert.equal(artRes.artifacts[0]?.name, "summary.md");

    const linksRes = parseToolJson<{
      orgSecretsUrl: string;
      project: { secretsUrl: string } | null;
      task: { decisionUrl: string } | null;
    }>(await callTool(admin.rawToken, "get_action_links", { projectId: project.slug, taskId: seededTask.task.id }));
    assert.equal(linksRes.orgSecretsUrl, `${controlPlaneUrl}/settings/org#secrets`);
    assert.equal(linksRes.project?.secretsUrl, updatedProj.links.secretsUrl);
    assert.equal(linksRes.task?.decisionUrl, statusRes.links.decisionUrl);

    // decide_review & update_review
    const decideRes = parseToolJson<{ task: { id: string } }>(
      await callTool(admin.rawToken, "decide_review", {
        taskId: seededTask.task.id,
        reviewId: seededTask.review.id,
        decision: "ACCEPTED",
        comment: "Looks solid",
      }),
    );
    assert.equal(decideRes.task.id, seededTask.task.id);

    const editRevRes = await callTool(admin.rawToken, "update_review", {
      taskId: seededTask.task.id,
      reviewId: seededTask.review.id,
      verdict: "REJECT",
    });
    assert.equal(editRevRes.isError, undefined);

    // delete_task
    const delTaskRes = parseToolJson<{ id: string }>(
      await callTool(admin.rawToken, "delete_task", { taskId: seededTask.task.id, confirm: true }),
    );
    assert.equal(delTaskRes.id, seededTask.task.id);

    // delete_project requires matching confirmSlug
    const badDelProj = await callTool(admin.rawToken, "delete_project", {
      projectId: project.id,
      confirmSlug: "wrong-slug",
    });
    assert.equal(badDelProj.isError, true);

    const delProj = parseToolJson<{ id: string }>(
      await callTool(admin.rawToken, "delete_project", {
        projectId: project.id,
        confirmSlug: project.slug,
      }),
    );
    assert.equal(delProj.id, project.id);
  });
});
