import assert from "node:assert/strict";
import crypto, { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { and, eq } from "drizzle-orm";
import { ProjectConfigV3Schema, hashProjectConfig, type McpTokenRole, type OrgMemberRole } from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { createSession, sessionCookieName } from "../auth/session.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { mcpOAuthClients, mcpOAuthGrants, orgMembers, organizations, projects, users } from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { EventBus } from "../events/bus.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { createDeps } from "../pipeline/deps.js";
import { WorkflowService } from "../pipeline/workflow.js";
import { createApp } from "../routes/app.js";
import {
  MCP_OAUTH_MAX_CLIENT_NAME_LENGTH,
  MCP_OAUTH_MAX_REDIRECT_URI_LENGTH,
  MCP_OAUTH_MAX_REDIRECT_URIS,
  computePkceS256,
} from "./oauth.js";

interface TokenPayload {
  access_token: string;
  refresh_token: string;
  scope: string;
}

describe("MCP OAuth hardening: membership, consent role, atomic exchange, registration caps", () => {
  const controlPlaneUrl = "https://sdlc.example.com";
  const cookieName = sessionCookieName(controlPlaneUrl);
  const redirectUri = "http://127.0.0.1:49200/callback";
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

  function setupApp() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-oauth-hardening-test-"));
    tempDirs.push(dataDir);
    const deps = createDeps({
      dbScope,
      vault: defaultTenantVault,
      bus: new EventBus(),
      artifacts: new LocalFsArtifactStore(path.join(dataDir, "artifacts")),
      executionPlane: new FakeExecutionPlane({ stepDelayMs: 25 }),
      registry: new ProjectRegistry({ fakes: true, dbScope, vault: defaultTenantVault }),
    });
    return createApp(new WorkflowService(deps), { controlPlaneUrl, authMode: "required" });
  }
  type App = ReturnType<typeof setupApp>;

  async function seedUser(orgId: string, role: OrgMemberRole) {
    const userId = randomUUID();
    await dbScope.system().transaction(async (tx) => {
      await tx.insert(users).values({
        id: userId,
        githubId: `gh-oh-${userId}`,
        githubLogin: `oh-${userId.slice(0, 6)}`,
        name: `OAuth Hardening ${role}`,
        email: `oh-${userId.slice(0, 6)}@example.com`,
      });
      await tx.insert(orgMembers).values({ orgId, userId, role });
    });
    createdUserIds.push(userId);
    const { rawToken } = await createSession(dbScope, { userId, activeOrgId: orgId, ttlDays: 7 });
    return { userId, cookie: `${cookieName}=${rawToken}` };
  }

  async function seedOrg(label: string) {
    const orgId = randomUUID();
    const dek = await defaultTenantVault.generateWrappedDek();
    await dbScope.system().transaction((tx) =>
      tx.insert(organizations).values({
        id: orgId,
        slug: `${label}-${orgId.slice(0, 8)}`,
        name: `OAuth Hardening ${label}`,
        encryptedDek: dek.encryptedDek,
        dekVersion: dek.dekVersion,
      }),
    );
    createdOrgIds.push(orgId);

    const config = ProjectConfigV3Schema.parse({
      version: 3,
      components: [{ id: "app", name: "App" }],
      pipeline: [
        { id: "plan", name: "Plan", kind: "PLANNING" },
        { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
        { id: "human", name: "Human", kind: "HUMAN_REVIEW" },
      ],
    });
    const projectId = randomUUID();
    await dbScope.forOrg(orgId).transaction((tx) =>
      tx.insert(projects).values({
        id: projectId,
        orgId,
        slug: `proj-${projectId.slice(0, 6)}`,
        previewSlug: `prev-${projectId.slice(0, 8)}`,
        name: "Hardening Project",
        owner: "acme",
        repo: "web",
        defaultBranch: "main",
        config,
        configHash: hashProjectConfig(config),
        maxConcurrentTasks: 3,
      }),
    );
    return { orgId, projectId, owner: await seedUser(orgId, "owner") };
  }

  async function registerClient(app: App): Promise<string> {
    const res = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Hardening Client", redirect_uris: [redirectUri] }),
    });
    assert.equal(res.status, 201);
    const { client_id: clientId } = (await res.json()) as { client_id: string };
    createdClientIds.push(clientId);
    return clientId;
  }

  async function approve(
    app: App,
    input: { cookie: string; clientId: string; orgId: string; role: McpTokenRole; projectIds?: string[] },
  ): Promise<{ status: number; code: string | null; codeVerifier: string }> {
    const codeVerifier = crypto.randomBytes(48).toString("base64url");
    const res = await app.request("/api/oauth/authorize/approve", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: input.cookie, origin: controlPlaneUrl },
      body: JSON.stringify({
        clientId: input.clientId,
        redirectUri,
        codeChallenge: computePkceS256(codeVerifier),
        codeChallengeMethod: "S256",
        orgId: input.orgId,
        role: input.role,
        ...(input.projectIds ? { projectIds: input.projectIds } : {}),
      }),
    });
    if (res.status !== 200) return { status: res.status, code: null, codeVerifier };
    const { redirectUrl } = (await res.json()) as { redirectUrl: string };
    return { status: 200, code: new URL(redirectUrl).searchParams.get("code"), codeVerifier };
  }

  function tokenRequest(app: App, params: Record<string, string>) {
    return app.request("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });
  }

  function exchangeCode(app: App, clientId: string, code: string, codeVerifier: string) {
    return tokenRequest(app, {
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
  }

  async function issueGrant(
    app: App,
    input: { cookie: string; clientId: string; orgId: string; role: McpTokenRole; projectIds?: string[] },
  ): Promise<TokenPayload> {
    const approved = await approve(app, input);
    assert.equal(approved.status, 200);
    assert.ok(approved.code);
    const res = await exchangeCode(app, input.clientId, approved.code, approved.codeVerifier);
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as TokenPayload;
  }

  const probe = async (app: App, accessToken: string) =>
    (await app.request("/api/tasks", { headers: { authorization: `Bearer ${accessToken}` } })).status;

  it("requires an org admin to approve unrestricted (all-project) access, matching static tokens", async () => {
    const app = setupApp();
    const { orgId, projectId } = await seedOrg("consent");
    const member = await seedUser(orgId, "member");
    const admin = await seedUser(orgId, "admin");
    const clientId = await registerClient(app);

    for (const role of ["read", "write", "admin"] as const) {
      assert.equal((await approve(app, { cookie: member.cookie, clientId, orgId, role })).status, 403, role);
    }
    assert.equal(
      (await approve(app, { cookie: member.cookie, clientId, orgId, role: "admin", projectIds: [projectId] })).status,
      403,
    );
    assert.equal(
      (await approve(app, { cookie: member.cookie, clientId, orgId, role: "write", projectIds: [projectId] })).status,
      200,
    );
    assert.equal((await approve(app, { cookie: admin.cookie, clientId, orgId, role: "write" })).status, 200);
    assert.equal((await approve(app, { cookie: admin.cookie, clientId, orgId, role: "admin" })).status, 200);
  });

  it("rejects access and refresh tokens once the granting user is removed, and revokes on removal/demotion", async () => {
    const app = setupApp();
    const { orgId, projectId, owner } = await seedOrg("membership");
    const clientId = await registerClient(app);

    // 1) Membership row deleted out-of-band: authenticate and refresh both re-check membership.
    const leaver = await seedUser(orgId, "member");
    const leaverGrant = await issueGrant(app, {
      cookie: leaver.cookie,
      clientId,
      orgId,
      role: "write",
      projectIds: [projectId],
    });
    assert.equal(await probe(app, leaverGrant.access_token), 200);
    await dbScope
      .system()
      .transaction((tx) =>
        tx.delete(orgMembers).where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, leaver.userId))),
      );
    assert.equal(await probe(app, leaverGrant.access_token), 401);
    const mcpRes = await app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${leaverGrant.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(mcpRes.status, 401);
    const leaverRefresh = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: leaverGrant.refresh_token,
      client_id: clientId,
    });
    assert.equal(leaverRefresh.status, 400);
    assert.equal(((await leaverRefresh.json()) as { error: string }).error, "invalid_grant");

    // 2) Demotion via the API revokes grants the new role may not hold, keeps the rest.
    const demoted = await seedUser(orgId, "admin");
    const unrestricted = await issueGrant(app, { cookie: demoted.cookie, clientId, orgId, role: "write" });
    const scoped = await issueGrant(app, {
      cookie: demoted.cookie,
      clientId,
      orgId,
      role: "read",
      projectIds: [projectId],
    });
    const demote = await app.request(`/api/orgs/${orgId}/members/${demoted.userId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: owner.cookie, origin: controlPlaneUrl },
      body: JSON.stringify({ role: "member" }),
    });
    assert.equal(demote.status, 200, await demote.clone().text());
    assert.equal(await probe(app, unrestricted.access_token), 401);
    assert.equal(await probe(app, scoped.access_token), 200);

    // 3) Removal via the API revokes every remaining grant of that user.
    const remove = await app.request(`/api/orgs/${orgId}/members/${demoted.userId}`, {
      method: "DELETE",
      headers: { cookie: owner.cookie, origin: controlPlaneUrl },
    });
    assert.equal(remove.status, 200, await remove.clone().text());
    assert.equal(await probe(app, scoped.access_token), 401);

    const grants = await dbScope
      .system()
      .query((tx) =>
        tx
          .select({ userId: mcpOAuthGrants.userId, revokedAt: mcpOAuthGrants.revokedAt })
          .from(mcpOAuthGrants)
          .where(eq(mcpOAuthGrants.orgId, orgId)),
      );
    assert.equal(grants.length, 3);
    assert.ok(grants.every((g) => g.revokedAt !== null), "all grants of removed users must be revoked");
  });

  it("lets exactly one of several concurrent authorization-code exchanges succeed", async () => {
    const app = setupApp();
    const { orgId, owner } = await seedOrg("coderace");
    const clientId = await registerClient(app);
    const approved = await approve(app, { cookie: owner.cookie, clientId, orgId, role: "write" });
    assert.ok(approved.code);
    const code = approved.code;

    const results = await Promise.all(
      Array.from({ length: 8 }, () => exchangeCode(app, clientId, code, approved.codeVerifier)),
    );
    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 200).length, 1, `statuses: ${statuses.join(",")}`);
    assert.equal(statuses.filter((s) => s === 400).length, 7);

    const grants = await dbScope
      .system()
      .query((tx) => tx.select({ id: mcpOAuthGrants.id }).from(mcpOAuthGrants).where(eq(mcpOAuthGrants.orgId, orgId)));
    assert.equal(grants.length, 1, "a code must mint exactly one grant");
  });

  it("requires a matching client_id on refresh and rotates atomically under concurrency", async () => {
    const app = setupApp();
    const { orgId, owner } = await seedOrg("refreshrace");
    const clientId = await registerClient(app);
    const otherClientId = await registerClient(app);
    const grant = await issueGrant(app, { cookie: owner.cookie, clientId, orgId, role: "write" });

    const missingClient = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: grant.refresh_token,
    });
    assert.equal(missingClient.status, 400);
    assert.equal(((await missingClient.json()) as { error: string }).error, "invalid_request");

    const wrongClient = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: grant.refresh_token,
      client_id: otherClientId,
    });
    assert.equal(wrongClient.status, 400);
    assert.equal(((await wrongClient.json()) as { error: string }).error, "invalid_grant");

    // Neither failed attempt consumed or revoked the refresh token.
    assert.equal(await probe(app, grant.access_token), 200);

    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        tokenRequest(app, {
          grant_type: "refresh_token",
          refresh_token: grant.refresh_token,
          client_id: clientId,
        }),
      ),
    );
    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 200).length, 1, `statuses: ${statuses.join(",")}`);
    assert.equal(statuses.filter((s) => s === 400).length, 5);
  });

  it("caps the count and length of everything stored by unauthenticated client registration", async () => {
    const app = setupApp();
    const register = (body: Record<string, unknown>) =>
      app.request("/api/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const uri = (i: number) => `http://127.0.0.1:${40000 + i}/cb`;

    const tooMany = await register({
      redirect_uris: Array.from({ length: MCP_OAUTH_MAX_REDIRECT_URIS + 1 }, (_, i) => uri(i)),
    });
    assert.equal(tooMany.status, 400);

    const tooLong = await register({
      redirect_uris: [`https://client.example.com/cb?p=${"a".repeat(MCP_OAUTH_MAX_REDIRECT_URI_LENGTH)}`],
    });
    assert.equal(tooLong.status, 400);

    // Fits the raw limit but grows past it once the URL is normalized (percent-encoding).
    const growsWhenNormalized = await register({
      redirect_uris: [`https://client.example.com/${" ".repeat(1).padEnd(900, "é")}`],
    });
    assert.equal(growsWhenNormalized.status, 400);

    assert.equal(
      (await register({ client_name: "n".repeat(MCP_OAUTH_MAX_CLIENT_NAME_LENGTH + 1), redirect_uris: [uri(1)] })).status,
      400,
    );
    assert.equal(
      (await register({ redirect_uris: [uri(1)], grant_types: Array.from({ length: 11 }, () => "authorization_code") }))
        .status,
      400,
    );
    assert.equal((await register({ redirect_uris: [uri(1)], scope: "s".repeat(5000) })).status, 400);
    assert.equal(
      (await register({ redirect_uris: [uri(1)], token_endpoint_auth_method: "x".repeat(500) })).status,
      400,
    );

    const ok = await register({
      client_name: "n".repeat(MCP_OAUTH_MAX_CLIENT_NAME_LENGTH),
      redirect_uris: Array.from({ length: MCP_OAUTH_MAX_REDIRECT_URIS }, (_, i) => uri(i)),
    });
    assert.equal(ok.status, 201);
    const registered = (await ok.json()) as { client_id: string; redirect_uris: string[] };
    createdClientIds.push(registered.client_id);
    assert.equal(registered.redirect_uris.length, MCP_OAUTH_MAX_REDIRECT_URIS);
  });
});
