import assert from "node:assert/strict";
import crypto, { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import type { McpOAuthGrantsListResponse, OrgMemberRole } from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { createSession, sessionCookieName } from "../auth/session.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { mcpOAuthClients, orgMembers, organizations, users } from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { EventBus } from "../events/bus.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { createDeps } from "../pipeline/deps.js";
import { WorkflowService } from "../pipeline/workflow.js";
import { createApp } from "../routes/app.js";
import { computePkceS256 } from "./oauth.js";

describe("MCP OAuth 2.1 + PKCE + Dynamic Client Registration", () => {
  const controlPlaneUrl = "https://sdlc.sumrender.in";
  const cookieName = sessionCookieName(controlPlaneUrl);
  const dbScope = createDbScope(db);
  const createdOrgIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdClientIds: string[] = [];
  const tempDirs: string[] = [];

  before(async () => {
    await runMigrations();
  });

  after(async () => {
    await dbScope.system().transaction(async (tx) => {
      for (const clientId of createdClientIds) {
        await tx.delete(mcpOAuthClients).where(eq(mcpOAuthClients.clientId, clientId)).catch(() => undefined);
      }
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
        githubId: `gh-oauth-${userId}`,
        githubLogin: `oauth-${userId.slice(0, 6)}`,
        name: `OAuth User ${label}`,
        email: `${slug}@example.com`,
      });
      await tx.insert(organizations).values({
        id: orgId,
        slug,
        name: `OAuth Org ${label}`,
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
    const { rawToken: sessionToken } = await createSession(dbScope, {
      userId,
      activeOrgId: orgId,
      ttlDays: 7,
    });
    return { orgId, userId, slug, sessionCookie: `${cookieName}=${sessionToken}` };
  }

  function setupApp() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-oauth-test-"));
    tempDirs.push(dataDir);
    const artifacts = new LocalFsArtifactStore(path.join(dataDir, "artifacts"));
    const executionPlane = new FakeExecutionPlane({ stepDelayMs: 25 });
    const bus = new EventBus(dbScope);
    const registry = new ProjectRegistry({
      fakes: true,
      dbScope,
      vault: defaultTenantVault,
    });
    const deps = createDeps({
      dbScope,
      vault: defaultTenantVault,
      bus,
      artifacts,
      executionPlane,
      registry,
    });
    const workflow = new WorkflowService(deps);
    const app = createApp(workflow, {
      controlPlaneUrl,
      authMode: "required",
    });
    return { app };
  }

  it("advertises RFC 9728 + RFC 8414 metadata and resource_metadata in 401 WWW-Authenticate", async () => {
    const { app } = setupApp();

    const unauth = await app.request("/mcp", { method: "POST" });
    assert.equal(unauth.status, 401);
    const wwwAuth = unauth.headers.get("www-authenticate") ?? "";
    assert.match(wwwAuth, /resource_metadata="https:\/\/sdlc\.sumrender\.in\/\.well-known\/oauth-protected-resource"/);

    const prRes = await app.request("/.well-known/oauth-protected-resource");
    assert.equal(prRes.status, 200);
    const pr = (await prRes.json()) as {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: string[];
    };
    assert.equal(pr.resource, "https://sdlc.sumrender.in/mcp");
    assert.deepEqual(pr.authorization_servers, ["https://sdlc.sumrender.in"]);
    assert.deepEqual(pr.bearer_methods_supported, ["header"]);

    const prSubRes = await app.request("/.well-known/oauth-protected-resource/mcp");
    assert.equal(prSubRes.status, 200);

    const asRes = await app.request("/.well-known/oauth-authorization-server");
    assert.equal(asRes.status, 200);
    const asMeta = (await asRes.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    assert.equal(asMeta.issuer, "https://sdlc.sumrender.in");
    assert.equal(asMeta.authorization_endpoint, "https://sdlc.sumrender.in/oauth/authorize");
    assert.equal(asMeta.token_endpoint, "https://sdlc.sumrender.in/api/oauth/token");
    assert.equal(asMeta.registration_endpoint, "https://sdlc.sumrender.in/api/oauth/register");
    assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);
  });

  it("validates DCR redirect_uris and executes full OAuth 2.1 PKCE + refresh rotation + revocation flow", async () => {
    const { app } = setupApp();
    const { orgId, sessionCookie } = await seedOrgAndUser("flow", "owner");

    // Reject dangerous redirect URIs
    for (const badUri of ["javascript:alert(1)", "http://evil.example.com/cb", "http://127.0.0.1:4321/cb#frag"]) {
      const badReg = await app.request("/api/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Bad Client",
          redirect_uris: [badUri],
        }),
      });
      assert.equal(badReg.status, 400, `Expected 400 for ${badUri}`);
    }

    // Register valid loopback + editor scheme client
    const redirectUri = "http://127.0.0.1:49152/callback";
    const regRes = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Code Test",
        redirect_uris: [redirectUri, "cursor://anysphere.cursor-retrieval/oauth"],
      }),
    });
    assert.equal(regRes.status, 201);
    const client = (await regRes.json()) as { client_id: string; client_name: string };
    createdClientIds.push(client.client_id);

    const codeVerifier = crypto.randomBytes(48).toString("base64url");
    const codeChallenge = computePkceS256(codeVerifier);
    const state = "state-123";

    // Context endpoint requires session
    const unauthCtx = await app.request(
      `/api/oauth/authorize/context?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`,
    );
    assert.equal(unauthCtx.status, 401);

    const ctxRes = await app.request(
      `/api/oauth/authorize/context?client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&state=${state}&scope=mcp:admin&resource=${encodeURIComponent("https://sdlc.sumrender.in/mcp")}`,
      { headers: { cookie: sessionCookie } },
    );
    assert.equal(ctxRes.status, 200);
    const ctxData = (await ctxRes.json()) as { clientName: string; requestedRole: string };
    assert.equal(ctxData.clientName, "Claude Code Test");
    assert.equal(ctxData.requestedRole, "admin");

    // Approve authorization
    const approveRes = await app.request("/api/oauth/authorize/approve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: sessionCookie,
        origin: controlPlaneUrl,
      },
      body: JSON.stringify({
        clientId: client.client_id,
        redirectUri,
        codeChallenge,
        codeChallengeMethod: "S256",
        state,
        resource: "https://sdlc.sumrender.in/mcp",
        orgId,
        role: "admin",
        projectIds: null,
      }),
    });
    assert.equal(approveRes.status, 200);
    const { redirectUrl } = (await approveRes.json()) as { redirectUrl: string };
    const parsedRedirect = new URL(redirectUrl);
    assert.equal(parsedRedirect.searchParams.get("state"), state);
    const authCode = parsedRedirect.searchParams.get("code") ?? "";
    assert.ok(authCode.length > 10);

    // Reject bad PKCE verifier
    const badVerifierRes = await app.request("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_verifier: "wrong-verifier-padding-to-ensure-valid-length-at-least-43-chars",
      }).toString(),
    });
    assert.equal(badVerifierRes.status, 400);

    // Exchange valid authorization code
    const tokenRes = await app.request("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
        resource: "https://sdlc.sumrender.in/mcp",
      }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    const tokenPayload = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      scope: string;
    };
    assert.equal(tokenPayload.token_type, "Bearer");
    assert.ok(tokenPayload.access_token.startsWith("sdlc_oa_"));
    assert.ok(tokenPayload.refresh_token.startsWith("sdlc_or_"));
    assert.equal(tokenPayload.scope, "mcp:admin");

    // Reusing the same authorization code fails
    const replayCodeRes = await app.request("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }).toString(),
    });
    assert.equal(replayCodeRes.status, 400);

    // Access /mcp using the OAuth Bearer token
    const mcpRes = await app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tokenPayload.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpJson = (await mcpRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.equal(mcpJson.result.tools.some((t) => t.name === "register_project"), true);
    assert.equal(mcpJson.result.tools.some((t) => t.name === "get_action_links"), true);

    // Bearer token cannot call /api/oauth/authorize/approve
    const nestedApprove = await app.request("/api/oauth/authorize/approve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tokenPayload.access_token}`,
      },
      body: JSON.stringify({
        clientId: client.client_id,
        redirectUri,
        codeChallenge,
        codeChallengeMethod: "S256",
        orgId,
        role: "write",
      }),
    });
    assert.equal(nestedApprove.status, 403);

    // Refresh token rotation
    const refreshRes = await app.request("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenPayload.refresh_token,
        client_id: client.client_id,
      }).toString(),
    });
    assert.equal(refreshRes.status, 200);
    const rotated = (await refreshRes.json()) as { access_token: string; refresh_token: string };
    assert.notEqual(rotated.access_token, tokenPayload.access_token);
    assert.notEqual(rotated.refresh_token, tokenPayload.refresh_token);

    // Old access token stops working
    const oldAccessMcp = await app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tokenPayload.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(oldAccessMcp.status, 401);

    // Replay of already-rotated refresh_token revokes the whole grant!
    const replayRefresh = await app.request("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenPayload.refresh_token,
        client_id: client.client_id,
      }).toString(),
    });
    assert.equal(replayRefresh.status, 400);

    // Now even the rotated refresh token is rejected because grant was revoked
    const afterRevokeRefresh = await app.request("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: rotated.refresh_token,
        client_id: client.client_id,
      }).toString(),
    });
    assert.equal(afterRevokeRefresh.status, 400);

    // Grants list shows the revoked grant
    const grantsRes = await app.request("/api/oauth/grants", {
      headers: { cookie: sessionCookie },
    });
    assert.equal(grantsRes.status, 200);
    const grantsBody = (await grantsRes.json()) as McpOAuthGrantsListResponse;
    assert.equal(grantsBody.grants.length, 1);
    assert.ok(grantsBody.grants[0]?.revokedAt);
  });

  it("forbids non-admin org members from approving admin OAuth scopes", async () => {
    const { app } = setupApp();
    const { orgId, sessionCookie } = await seedOrgAndUser("member", "member");

    const regRes = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Member Client",
        redirect_uris: ["http://127.0.0.1:45555/cb"],
      }),
    });
    const client = (await regRes.json()) as { client_id: string };
    createdClientIds.push(client.client_id);

    const codeChallenge = computePkceS256(crypto.randomBytes(48).toString("base64url"));
    const approveAdmin = await app.request("/api/oauth/authorize/approve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: sessionCookie,
        origin: controlPlaneUrl,
      },
      body: JSON.stringify({
        clientId: client.client_id,
        redirectUri: "http://127.0.0.1:45555/cb",
        codeChallenge,
        codeChallengeMethod: "S256",
        orgId,
        role: "admin",
      }),
    });
    assert.equal(approveAdmin.status, 403);
  });
});
