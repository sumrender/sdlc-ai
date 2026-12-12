import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Hono } from "hono";
import type { Octokit } from "octokit";
import postgres from "postgres";
import { ProjectConfigV3Schema, hashProjectConfig } from "@sdlc-ai/shared";
import { createCsrfMiddleware } from "../auth/csrf.js";
import { createSession, sessionCookieName } from "../auth/session.js";
import { EnvKekProvider } from "../crypto/secrets.js";
import { TenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations, type Db } from "../db/index.js";
import * as schema from "../db/schema.js";
import { githubInstallations, orgMembers, organizations, projects, users } from "../db/schema.js";
import { createDbScope, type DbScope } from "../db/tenant.js";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { STARTER_PROJECT_CONFIG_V3 } from "../mcp/server.js";
import { createDeps } from "../pipeline/deps.js";
import { createProjectRecord } from "../pipeline/projects-service.js";
import { githubAppRoutes } from "../routes/github-app.js";
import { GitHubAppService, signGitHubAppJwt } from "./github-app.js";
import { GitHubVcsProvider } from "./github.js";

const TEST_KEK = crypto.randomBytes(32).toString("hex");
const STATE_SECRET = "github-app-state-secret-32-bytes!!";
const WEBHOOK_SECRET = "whsec_test_secret_123456";

const { privateKey: TEST_PRIVATE_PEM, publicKey: TEST_PUBLIC_PEM } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function signWebhookPayload(rawBody: Buffer, secret: string): string {
  return `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

describe("Phase 4: GitHub App Service, Routes, Webhooks & testConnection", () => {
  const testRunId = crypto.randomUUID().slice(0, 8);
  const simRole = `sdlc_ghapp_sim_${testRunId}`;
  const simPassword = crypto.randomBytes(16).toString("hex");

  let simClient: postgres.Sql;
  let simDb: Db;
  let dbScope: DbScope;
  let vault: TenantVault;

  const createdUserIds: string[] = [];
  const createdOrgIds: string[] = [];

  before(async () => {
    await runMigrations();

    await db.execute(
      sql.raw(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${simRole}') THEN
            CREATE ROLE "${simRole}" LOGIN PASSWORD '${simPassword}' NOSUPERUSER NOBYPASSRLS;
          END IF;
        END $$;
      `),
    );
    await db.execute(sql.raw(`GRANT sdlc_app TO "${simRole}"`));
    await db.execute(sql.raw(`GRANT USAGE ON SCHEMA public TO "${simRole}"`));
    await db.execute(sql.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${simRole}"`));

    const simUrl = new URL(env.DATABASE_URL);
    simUrl.username = simRole;
    simUrl.password = simPassword;
    simClient = postgres(simUrl.toString(), {
      max: 5,
      idle_timeout: 10,
      connect_timeout: 15,
      onnotice: () => undefined,
    });
    simDb = drizzle(simClient, { schema });
    dbScope = createDbScope(simDb);
    vault = new TenantVault(new EnvKekProvider({ key: TEST_KEK }));
  });

  after(async () => {
    try {
      await dbScope.system().transaction(async (tx) => {
        if (createdOrgIds.length > 0) {
          await tx.delete(organizations).where(inArray(organizations.id, createdOrgIds));
        }
        if (createdUserIds.length > 0) {
          await tx.delete(users).where(inArray(users.id, createdUserIds));
        }
      });
    } finally {
      await simClient.end({ timeout: 5 }).catch(() => undefined);
      await db.execute(sql.raw(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM "${simRole}"`)).catch(() => undefined);
      await db.execute(sql.raw(`REVOKE USAGE ON SCHEMA public FROM "${simRole}"`)).catch(() => undefined);
      await db.execute(sql.raw(`REVOKE sdlc_app FROM "${simRole}"`)).catch(() => undefined);
      await db.execute(sql.raw(`DROP ROLE IF EXISTS "${simRole}"`)).catch(() => undefined);
      await closeDb().catch(() => undefined);
    }
  });

  it("signs RS256 GitHub App JWTs and normalizes escaped or base64 PEMs", () => {
    const escapedPem = TEST_PRIVATE_PEM.replace(/\n/g, "\\n");
    const base64Pem = Buffer.from(TEST_PRIVATE_PEM, "utf8").toString("base64");

    for (const pem of [TEST_PRIVATE_PEM, escapedPem, base64Pem]) {
      const jwt = signGitHubAppJwt("12345", pem, 1_700_000_000);
      const parts = jwt.split(".");
      assert.equal(parts.length, 3);

      const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as { alg: string; typ: string };
      const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
        iat: number;
        exp: number;
        iss: string;
      };
      assert.equal(header.alg, "RS256");
      assert.equal(header.typ, "JWT");
      assert.equal(payload.iss, "12345");
      assert.equal(payload.iat, 1_700_000_000 - 60);
      assert.equal(payload.exp, 1_700_000_000 + 540);

      const verifier = crypto.createVerify("RSA-SHA256");
      verifier.update(`${parts[0]}.${parts[1]}`);
      verifier.end();
      assert.equal(verifier.verify(TEST_PUBLIC_PEM, Buffer.from(parts[2]!, "base64url")), true);
    }
  });

  it("enforces /user/installations anti-hijack (403) and cross-org uniqueness (409), caches repo-scoped tokens, and handles webhooks", async () => {
    const invalidatedOrgs: string[] = [];
    let currentNowMs = new Date("2026-06-01T12:00:00.000Z").getTime();
    let userInstallationsForOAuth: Array<{ id: number }> = [];
    let accessTokenCallCount = 0;
    const accessTokenBodies: Array<string | null> = [];
    let orgMembership: { status: number; body: unknown } = {
      status: 200,
      body: { state: "active", role: "admin" },
    };

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gho_user_token" }), { status: 200 });
      }
      if (url.startsWith("https://api.github.com/user/installations")) {
        return new Response(
          JSON.stringify({
            total_count: userInstallationsForOAuth.length,
            installations: userInstallationsForOAuth,
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: 4242, login: "octo-admin" }), { status: 200 });
      }
      if (url === "https://api.github.com/user/memberships/orgs/acme-org") {
        return new Response(JSON.stringify(orgMembership.body), { status: orgMembership.status });
      }
      if (url === "https://api.github.com/app/installations/777001") {
        return new Response(
          JSON.stringify({
            id: 777001,
            account: {
              login: "acme-org",
              type: "Organization",
              avatar_url: "https://avatars.example.com/acme",
            },
            repository_selection: "selected",
            suspended_at: null,
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.github.com/app/installations/777001/access_tokens") {
        accessTokenCallCount += 1;
        accessTokenBodies.push(typeof init?.body === "string" ? init.body : null);
        const expIso = new Date(currentNowMs + 60 * 60 * 1000).toISOString();
        return new Response(
          JSON.stringify({
            token: `ghs_inst_${accessTokenCallCount}`,
            expires_at: expIso,
          }),
          { status: 201 },
        );
      }
      if (url.startsWith("https://api.github.com/installation/repositories")) {
        return new Response(
          JSON.stringify({
            total_count: 1,
            repositories: [
              {
                id: 501,
                name: "web-app",
                full_name: "acme-org/web-app",
                default_branch: "main",
                private: true,
                owner: { login: "acme-org" },
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const githubApp = new GitHubAppService({
      appId: "999",
      appSlug: "sdlc-test-app",
      privateKey: TEST_PRIVATE_PEM,
      webhookSecret: WEBHOOK_SECRET,
      stateSecret: STATE_SECRET,
      dbScope,
      fetchFn: fakeFetch,
      nowMs: () => currentNowMs,
      onOrgInvalidated: (orgId) => invalidatedOrgs.push(orgId),
    });

    // Seed two users and two organizations.
    const { userA, userB, orgA, orgB } = await dbScope.system().transaction(async (tx) => {
      const { encryptedDek, dekVersion } = await vault.generateWrappedDek();
      const [uA, uB] = await tx
        .insert(users)
        .values([
          { githubId: `ga-a-${testRunId}`, githubLogin: `ga-a-${testRunId}`, name: "User A" },
          { githubId: `ga-b-${testRunId}`, githubLogin: `ga-b-${testRunId}`, name: "User B" },
        ])
        .returning();
      const [oA, oB] = await tx
        .insert(organizations)
        .values([
          { slug: `ghorg-a-${testRunId}`, name: "GH Org A", encryptedDek, dekVersion },
          { slug: `ghorg-b-${testRunId}`, name: "GH Org B", encryptedDek, dekVersion },
        ])
        .returning();
      assert.ok(uA && uB && oA && oB);
      await tx.insert(orgMembers).values([
        { orgId: oA.id, userId: uA.id, role: "admin" },
        { orgId: oB.id, userId: uB.id, role: "owner" },
      ]);
      return { userA: uA, userB: uB, orgA: oA, orgB: oB };
    });
    createdUserIds.push(userA.id, userB.id);
    createdOrgIds.push(orgA.id, orgB.id);

    const { rawToken: tokenA } = await createSession(dbScope, {
      userId: userA.id,
      activeOrgId: orgA.id,
      ttlDays: 14,
    });
    const { rawToken: tokenB } = await createSession(dbScope, {
      userId: userB.id,
      activeOrgId: orgB.id,
      ttlDays: 14,
    });

    const app = new Hono();
    app.onError((err, c) => {
      if (err instanceof HttpError) {
        return c.json({ error: err.message }, err.status as 400);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    });
    app.use(
      "*",
      createCsrfMiddleware({
        allowedOrigins: ["https://app.example.com"],
        sessionCookieName: sessionCookieName("https://app.example.com"),
      }),
    );
    const api = new Hono();
    api.route(
      "/",
      githubAppRoutes({
        dbScope,
        vault,
        authMode: "required",
        controlPlaneUrl: "https://app.example.com",
        githubApp,
        githubOAuthClientId: "oauth-id",
        githubOAuthClientSecret: "oauth-secret",
        registry: { invalidateOrg: (orgId) => invalidatedOrgs.push(`reg:${orgId}`) },
      }),
    );
    app.route("/api", api);

    // Build install URL for Org A.
    const installUrlRes = await app.request(`/api/orgs/${orgA.id}/github-app/install-url`, {
      headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenA)}` },
    });
    assert.equal(installUrlRes.status, 200);
    const { url: installUrl } = (await installUrlRes.json()) as { url: string };
    const stateA = new URL(installUrl).searchParams.get("state")!;
    assert.ok(stateA);

    // Anti-hijack: user's /user/installations does NOT include 777001 -> 403.
    userInstallationsForOAuth = [{ id: 111111 }];
    const hijackRes = await app.request(
      `/api/github/app/callback?installation_id=777001&code=code-1&state=${encodeURIComponent(stateA)}`,
      {
        headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenA)}` },
      },
    );
    assert.equal(hijackRes.status, 403);

    // Installation is visible to the user, but they are only a plain member of the
    // GitHub organization that owns it -> 403 and nothing is linked.
    userInstallationsForOAuth = [{ id: 777001 }];
    orgMembership = { status: 200, body: { state: "active", role: "member" } };
    const memberOnlyRes = await app.request(
      `/api/github/app/callback?installation_id=777001&code=code-member&state=${encodeURIComponent(stateA)}`,
      {
        headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenA)}` },
      },
    );
    assert.equal(memberOnlyRes.status, 403);

    // Pending (not yet accepted) admin invitation and "not a member" are denied too.
    orgMembership = { status: 200, body: { state: "pending", role: "admin" } };
    const pendingRes = await app.request(
      `/api/github/app/callback?installation_id=777001&code=code-pending&state=${encodeURIComponent(stateA)}`,
      {
        headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenA)}` },
      },
    );
    assert.equal(pendingRes.status, 403);
    orgMembership = { status: 404, body: { message: "Not Found" } };
    const nonMemberRes = await app.request(
      `/api/github/app/callback?installation_id=777001&code=code-nonmember&state=${encodeURIComponent(stateA)}`,
      {
        headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenA)}` },
      },
    );
    assert.equal(nonMemberRes.status, 403);
    const linkedBeforeAdmin = await dbScope
      .system()
      .query((tx) => tx.select().from(githubInstallations).where(eq(githubInstallations.installationId, "777001")));
    assert.equal(linkedBeforeAdmin.length, 0);

    // A state minted for user A cannot be redeemed from user B's session.
    orgMembership = { status: 200, body: { state: "active", role: "admin" } };
    const stolenStateRes = await app.request(
      `/api/github/app/callback?installation_id=777001&code=code-stolen&state=${encodeURIComponent(stateA)}`,
      {
        headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenB)}` },
      },
    );
    assert.equal(stolenStateRes.status, 403);

    // Now the user is an active admin of the GitHub org -> links to Org A and redirects.
    const okCbRes = await app.request(
      `/api/github/app/callback?installation_id=777001&code=code-2&state=${encodeURIComponent(stateA)}`,
      {
        headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenA)}` },
        redirect: "manual",
      },
    );
    assert.equal(okCbRes.status, 302);
    assert.equal(okCbRes.headers.get("location"), "/settings/org?github_app=connected");

    // Cross-org conflict: User B tries to link 777001 to Org B -> 409.
    const installUrlBRes = await app.request(`/api/orgs/${orgB.id}/github-app/install-url`, {
      headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenB)}` },
    });
    const { url: installUrlB } = (await installUrlBRes.json()) as { url: string };
    const stateB = new URL(installUrlB).searchParams.get("state")!;
    const conflictRes = await app.request(
      `/api/github/app/callback?installation_id=777001&code=code-3&state=${encodeURIComponent(stateB)}`,
      {
        headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenB)}` },
      },
    );
    assert.equal(conflictRes.status, 409);

    // Token caching & repo scoping.
    const tokWeb1 = await githubApp.getInstallationToken("777001", "web-app");
    const tokWeb2 = await githubApp.getInstallationToken("777001", "web-app");
    assert.equal(tokWeb1, tokWeb2);
    assert.equal(accessTokenCallCount, 1);
    assert.equal(accessTokenBodies[0], JSON.stringify({ repositories: ["web-app"] }));

    // Different repo mints separate token.
    const tokApi = await githubApp.getInstallationToken("777001", "api-svc");
    assert.notEqual(tokApi, tokWeb1);
    assert.equal(accessTokenCallCount, 2);

    // Advance clock past 50 min (60m - 10m margin) -> cache expires and refreshes.
    currentNowMs += 51 * 60 * 1000;
    const tokWeb3 = await githubApp.getInstallationToken("777001", "web-app");
    assert.notEqual(tokWeb3, tokWeb1);
    assert.equal(accessTokenCallCount, 3);

    // List installations & repos via HTTP routes.
    const listInstRes = await app.request(`/api/orgs/${orgA.id}/github-installations`, {
      headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenA)}` },
    });
    assert.equal(listInstRes.status, 200);
    const instList = (await listInstRes.json()) as Array<{ id: string; installationId: string }>;
    assert.equal(instList.length, 1);
    const instDbId = instList[0]!.id;

    const reposRes = await app.request(`/api/orgs/${orgA.id}/github-installations/${instDbId}/repos`, {
      headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenA)}` },
    });
    assert.equal(reposRes.status, 200);
    const reposBody = (await reposRes.json()) as { repos: Array<{ fullName: string }> };
    assert.equal(reposBody.repos[0]?.fullName, "acme-org/web-app");

    // Raw-bytes webhook HMAC tests.
    const suspendPayload = Buffer.from(
      JSON.stringify({
        action: "suspend",
        installation: { id: 777001, suspended_at: "2026-06-01T13:00:00.000Z" },
      }),
      "utf8",
    );
    const validSig = signWebhookPayload(suspendPayload, WEBHOOK_SECRET);

    // Tampered body -> 401.
    const tamperedBody = Buffer.from(suspendPayload.toString("utf8").replace("777001", "777002"), "utf8");
    const tamperedRes = await app.request("/api/github/webhooks", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "installation",
        "x-hub-signature-256": validSig,
      },
      body: tamperedBody,
    });
    assert.equal(tamperedRes.status, 401);

    // Unconfigured webhook secret -> 401.
    const noSecretService = new GitHubAppService({
      appId: "999",
      appSlug: "sdlc-test-app",
      privateKey: TEST_PRIVATE_PEM,
      stateSecret: STATE_SECRET,
      dbScope,
    });
    assert.equal(noSecretService.verifyWebhookSignature(suspendPayload, validSig), false);

    // Valid suspend webhook -> marks suspendedAt, clears cache, invalidates org.
    invalidatedOrgs.length = 0;
    const suspendRes = await app.request("/api/github/webhooks", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "installation",
        "x-hub-signature-256": validSig,
      },
      body: suspendPayload,
    });
    assert.equal(suspendRes.status, 200);
    assert.equal(invalidatedOrgs.includes(orgA.id), true);

    // Suspended installation blocks /repos with 409.
    const suspendedReposRes = await app.request(`/api/orgs/${orgA.id}/github-installations/${instDbId}/repos`, {
      headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(tokenA)}` },
    });
    assert.equal(suspendedReposRes.status, 409);

    // Unsuspend webhook restores it.
    const unsuspendPayload = Buffer.from(
      JSON.stringify({ action: "unsuspend", installation: { id: 777001 } }),
      "utf8",
    );
    const unsuspendRes = await app.request("/api/github/webhooks", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "installation",
        "x-hub-signature-256": signWebhookPayload(unsuspendPayload, WEBHOOK_SECRET),
      },
      body: unsuspendPayload,
    });
    assert.equal(unsuspendRes.status, 200);

    const [unsuspendedRow] = await dbScope
      .forOrg(orgA.id)
      .query((tx) => tx.select().from(githubInstallations).where(eq(githubInstallations.id, instDbId)));
    assert.equal(unsuspendedRow?.suspendedAt, null);

    // installation.deleted webhook deletes the row.
    const deletePayload = Buffer.from(
      JSON.stringify({ action: "deleted", installation: { id: 777001 } }),
      "utf8",
    );
    const delWebhookRes = await app.request("/api/github/webhooks", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "installation",
        "x-hub-signature-256": signWebhookPayload(deletePayload, WEBHOOK_SECRET),
      },
      body: deletePayload,
    });
    assert.equal(delWebhookRes.status, 200);

    const remaining = await dbScope
      .forOrg(orgA.id)
      .query((tx) => tx.select().from(githubInstallations).where(eq(githubInstallations.id, instDbId)));
    assert.equal(remaining.length, 0);
  });

  it("requires the caller to administer the installation's account (User account id match, GitHub identity bound to the session user)", async () => {
    const numericGithubId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    let tokenUser: { id: number | string; login: string } = { id: numericGithubId, login: "solo-dev" };
    let installationAccount: { id?: number | string; login: string; type: string } = {
      id: numericGithubId,
      login: "solo-dev",
      type: "User",
    };

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gho_user_token" }), { status: 200 });
      }
      if (url.startsWith("https://api.github.com/user/installations")) {
        return new Response(JSON.stringify({ total_count: 1, installations: [{ id: 999101 }] }), { status: 200 });
      }
      if (url === "https://api.github.com/user") {
        return new Response(JSON.stringify(tokenUser), { status: 200 });
      }
      if (url === "https://api.github.com/app/installations/999101") {
        return new Response(
          JSON.stringify({
            id: 999101,
            account: { ...installationAccount, avatar_url: null },
            repository_selection: "all",
            suspended_at: null,
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.github.com/app/installations/999101/access_tokens") {
        return new Response(JSON.stringify({ message: "nope" }), { status: 403 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const githubApp = new GitHubAppService({
      appId: "999",
      appSlug: "sdlc-test-app",
      privateKey: TEST_PRIVATE_PEM,
      webhookSecret: WEBHOOK_SECRET,
      stateSecret: STATE_SECRET,
      dbScope,
      fetchFn: fakeFetch,
    });

    const { user, org } = await dbScope.system().transaction(async (tx) => {
      const { encryptedDek, dekVersion } = await vault.generateWrappedDek();
      const [u] = await tx
        .insert(users)
        .values({ githubId: numericGithubId, githubLogin: `solo-${testRunId}`, name: "Solo Dev" })
        .returning();
      const [o] = await tx
        .insert(organizations)
        .values({ slug: `ghorg-solo-${testRunId}`, name: "GH Solo Org", encryptedDek, dekVersion })
        .returning();
      assert.ok(u && o);
      await tx.insert(orgMembers).values({ orgId: o.id, userId: u.id, role: "owner" });
      return { user: u, org: o };
    });
    createdUserIds.push(user.id);
    createdOrgIds.push(org.id);

    const complete = () =>
      githubApp.completeInstallation({
        installationId: "999101",
        code: "code-solo",
        state: new URL(githubApp.buildInstallUrl(org.id, user.id)).searchParams.get("state")!,
        sessionUserId: user.id,
        oauthClientId: "oauth-id",
        oauthClientSecret: "oauth-secret",
      });
    const isForbidden = (err: unknown) => err instanceof HttpError && err.status === 403;
    const linkedCount = async () =>
      (
        await dbScope
          .system()
          .query((tx) => tx.select().from(githubInstallations).where(eq(githubInstallations.installationId, "999101")))
      ).length;

    // Installation belongs to a DIFFERENT personal account that merely shares a repo with the caller.
    installationAccount = { id: 31337, login: "someone-else", type: "User" };
    await assert.rejects(complete(), isForbidden);

    // User-account installation without an account id cannot be proven -> denied.
    installationAccount = { login: "solo-dev", type: "User" };
    await assert.rejects(complete(), isForbidden);

    // The GitHub identity that authorized the install is not the signed-in user's GitHub identity.
    installationAccount = { id: 31337, login: "someone-else", type: "User" };
    tokenUser = { id: 31337, login: "someone-else" };
    await assert.rejects(complete(), isForbidden);

    // Unknown account types are denied.
    tokenUser = { id: numericGithubId, login: "solo-dev" };
    installationAccount = { id: numericGithubId, login: "solo-dev", type: "Enterprise" };
    await assert.rejects(complete(), isForbidden);
    assert.equal(await linkedCount(), 0);

    // Legitimate path: the caller installs the App on their own personal account.
    installationAccount = { id: numericGithubId, login: "solo-dev", type: "User" };
    const { installation } = await complete();
    assert.equal(installation.orgId, org.id);
    assert.equal(installation.accountType, "User");
    assert.equal(await linkedCount(), 1);
  });

  it("GitHubVcsProvider.testConnection returns github-app[bot] when getAuthenticated throws 403", async () => {
    const fakeOctokit = {
      rest: {
        repos: {
          get: async () => ({ data: { id: 1 } }),
        },
        users: {
          getAuthenticated: async () => {
            const err = new Error("Resource not accessible by integration") as Error & { status: number };
            err.status = 403;
            throw err;
          },
        },
      },
    } as unknown as Octokit;

    const vcs = new GitHubVcsProvider(() => fakeOctokit);
    const status = await vcs.testConnection({ owner: "acme", repo: "app" }, "ghs_installation_token");
    assert.deepEqual(status, { ok: true, login: "github-app[bot]" });
  });

  it("auto-links unlinked projects on install, webhook, project creation, and lazy self-heal when repo access is granted", async () => {
    const allowedRepos = new Set<string>(["web-app", "web-app-2"]);

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gho_user_autolink" }), { status: 200 });
      }
      if (url.startsWith("https://api.github.com/user/installations")) {
        return new Response(JSON.stringify({ total_count: 1, installations: [{ id: 888001 }] }), { status: 200 });
      }
      if (url === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: 5151, login: "auto-admin" }), { status: 200 });
      }
      if (url === "https://api.github.com/user/memberships/orgs/acme-org") {
        return new Response(JSON.stringify({ state: "active", role: "admin" }), { status: 200 });
      }
      if (url === "https://api.github.com/app/installations/888001") {
        return new Response(
          JSON.stringify({
            id: 888001,
            account: {
              login: "acme-org",
              type: "Organization",
              avatar_url: null,
            },
            repository_selection: "selected",
            suspended_at: null,
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.github.com/app/installations/888001/access_tokens") {
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { repositories?: string[] }) : {};
        const requestedRepo = body.repositories?.[0];
        if (!requestedRepo || allowedRepos.has(requestedRepo)) {
          return new Response(
            JSON.stringify({
              token: `ghs_${requestedRepo ?? "all"}`,
              expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            }),
            { status: 201 },
          );
        }
        return new Response(
          JSON.stringify({ message: "There is at least one repository that does not exist or is not accessible" }),
          { status: 422 },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const githubApp = new GitHubAppService({
      appId: "999",
      appSlug: "sdlc-test-app",
      privateKey: TEST_PRIVATE_PEM,
      webhookSecret: WEBHOOK_SECRET,
      stateSecret: STATE_SECRET,
      dbScope,
      fetchFn: fakeFetch,
    });

    const { user, org } = await dbScope.system().transaction(async (tx) => {
      const { encryptedDek, dekVersion } = await vault.generateWrappedDek();
      const [u] = await tx
        .insert(users)
        .values({ githubId: `ga-auto-${testRunId}`, githubLogin: `ga-auto-${testRunId}`, name: "Auto User" })
        .returning();
      const [o] = await tx
        .insert(organizations)
        .values({ slug: `ghorg-auto-${testRunId}`, name: "Auto Org", encryptedDek, dekVersion })
        .returning();
      assert.ok(u && o);
      await tx.insert(orgMembers).values({ orgId: o.id, userId: u.id, role: "owner" });
      return { user: u, org: o };
    });
    createdUserIds.push(user.id);
    createdOrgIds.push(org.id);

    const parsedConfig = ProjectConfigV3Schema.parse(STARTER_PROJECT_CONFIG_V3);
    const configHash = hashProjectConfig(parsedConfig);

    // Seed three unlinked projects before the GitHub App is installed:
    // 1. Matching owner (case-insensitive) + repo has access -> should auto-link on install.
    // 2. Matching owner + repo denied (422) -> should stay unlinked until access is granted.
    // 3. Different owner -> should stay unlinked.
    const [projAllowed, projDenied, projOtherOwner] = await dbScope.forOrg(org.id).transaction(async (tx) => {
      return tx
        .insert(projects)
        .values([
          {
            orgId: org.id,
            slug: "web-app",
            previewSlug: `auto-web-app-${testRunId}`,
            name: "Web App",
            owner: "Acme-Org",
            repo: "web-app",
            config: parsedConfig,
            configHash,
          },
          {
            orgId: org.id,
            slug: "private-no-access",
            previewSlug: `auto-priv-${testRunId}`,
            name: "Private No Access",
            owner: "Acme-Org",
            repo: "private-no-access",
            config: parsedConfig,
            configHash,
          },
          {
            orgId: org.id,
            slug: "other-owner-repo",
            previewSlug: `auto-other-${testRunId}`,
            name: "Other Owner Repo",
            owner: "someone-else",
            repo: "web-app",
            config: parsedConfig,
            configHash,
          },
        ])
        .returning();
    });
    assert.ok(projAllowed && projDenied && projOtherOwner);

    // 1. Install callback auto-links only projAllowed.
    const installUrl = githubApp.buildInstallUrl(org.id, user.id, "/settings/org");
    const state = new URL(installUrl).searchParams.get("state")!;
    const { installation } = await githubApp.completeInstallation({
      installationId: "888001",
      code: "code-auto",
      state,
      sessionUserId: user.id,
      oauthClientId: "oauth-id",
      oauthClientSecret: "oauth-secret",
    });

    const afterInstallRows = await dbScope
      .forOrg(org.id)
      .query((tx) => tx.select().from(projects).where(eq(projects.orgId, org.id)));
    const bySlugAfterInstall = new Map(afterInstallRows.map((p) => [p.slug, p]));
    assert.equal(bySlugAfterInstall.get("web-app")?.githubInstallationId, installation.id);
    assert.equal(bySlugAfterInstall.get("private-no-access")?.githubInstallationId, null);
    assert.equal(bySlugAfterInstall.get("other-owner-repo")?.githubInstallationId, null);

    // 2. Grant repo access and deliver installation_repositories webhook -> auto-links projDenied.
    allowedRepos.add("private-no-access");
    await githubApp.handleWebhook("installation_repositories", {
      action: "added",
      repository_selection: "selected",
      installation: { id: 888001, repository_selection: "selected" },
    });

    const [afterWebhookDenied] = await dbScope
      .forOrg(org.id)
      .query((tx) => tx.select().from(projects).where(eq(projects.id, projDenied.id)));
    assert.equal(afterWebhookDenied?.githubInstallationId, installation.id);

    // 3. createProjectRecord auto-links when repo access is present, and leaves null when denied.
    const deps = createDeps({ db: simDb, dbScope, vault, githubApp });
    const createdAccessible = await createProjectRecord(deps, org.id, org.slug, {
      slug: "web-app-2",
      name: "Web App 2",
      repository: { owner: "Acme-Org", repo: "web-app-2", defaultBranch: "main" },
      config: parsedConfig,
      maxConcurrentTasks: 3,
    });
    assert.equal(createdAccessible.githubInstallationId, installation.id);

    const createdDenied = await createProjectRecord(deps, org.id, org.slug, {
      slug: "lazy-heal-repo",
      name: "Lazy Heal Repo",
      repository: { owner: "Acme-Org", repo: "lazy-heal-repo", defaultBranch: "main" },
      config: parsedConfig,
      maxConcurrentTasks: 3,
    });
    assert.equal(createdDenied.githubInstallationId, null);

    // 4. Lazy self-heal reports repo_access_missing when denied, links once access is granted,
    // and returns no_matching_installation for an unrelated owner.
    const missingOutcome = await githubApp.autoLinkProjectIfUnlinked(org.id, createdDenied);
    assert.equal(missingOutcome.status, "repo_access_missing");
    if (missingOutcome.status === "repo_access_missing") {
      assert.equal(missingOutcome.installation.id, installation.id);
    }

    allowedRepos.add("lazy-heal-repo");
    const linkedOutcome = await githubApp.autoLinkProjectIfUnlinked(org.id, createdDenied);
    assert.equal(linkedOutcome.status, "linked");
    const [healedRow] = await dbScope
      .forOrg(org.id)
      .query((tx) => tx.select().from(projects).where(eq(projects.id, createdDenied.id)));
    assert.equal(healedRow?.githubInstallationId, installation.id);

    const otherOwnerOutcome = await githubApp.autoLinkProjectIfUnlinked(org.id, projOtherOwner);
    assert.equal(otherOwnerOutcome.status, "no_matching_installation");
  });
});
