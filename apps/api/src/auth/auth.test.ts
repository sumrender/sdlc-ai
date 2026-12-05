import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Hono } from "hono";
import postgres from "postgres";
import type { AuthMode } from "@sdlc-ai/shared";
import { EnvKekProvider } from "../crypto/secrets.js";
import { TenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations, type Db } from "../db/index.js";
import * as schema from "../db/schema.js";
import { orgSecrets, organizations, sessions, users } from "../db/schema.js";
import { createDbScope, type DbScope } from "../db/tenant.js";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { authRoutes } from "../routes/auth.js";
import { orgRoutes } from "../routes/orgs.js";
import { createCsrfMiddleware } from "./csrf.js";
import {
  buildCookieHeader,
  createSession,
  hashToken,
  oauthStateCookieName,
  parseCookies,
  resolveSession,
  revokeSession,
  sanitizeReturnTo,
  sessionCookieName,
  signStateToken,
  verifyStateToken,
} from "./session.js";

const TEST_KEK = crypto.randomBytes(32).toString("hex");
const STATE_SECRET = "test-state-secret-32-bytes-minimum!!";

function buildTestHono(options: {
  dbScope: DbScope;
  vault: TenantVault;
  authMode: AuthMode;
  controlPlaneUrl: string;
  githubOAuthClientId?: string;
  githubOAuthClientSecret?: string;
  fetchFn?: typeof fetch;
  invalidateOrgSpy?: (orgId: string) => void;
  onDeleteOrgSpy?: (orgId: string) => Promise<void>;
}): Hono {
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json(err.code ? { error: err.message, code: err.code } : { error: err.message }, err.status as 400);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  });

  const origin = new URL(options.controlPlaneUrl).origin;
  app.use(
    "*",
    createCsrfMiddleware({
      allowedOrigins: [origin],
      sessionCookieName: sessionCookieName(options.controlPlaneUrl),
    }),
  );

  const api = new Hono();
  api.route(
    "/",
    authRoutes({
      dbScope: options.dbScope,
      vault: options.vault,
      authMode: options.authMode,
      controlPlaneUrl: options.controlPlaneUrl,
      sessionTtlDays: 14,
      stateSecret: STATE_SECRET,
      githubOAuthClientId: options.githubOAuthClientId,
      githubOAuthClientSecret: options.githubOAuthClientSecret,
      githubAppEnabled: false,
      fetchFn: options.fetchFn,
    }),
  );
  api.route(
    "/",
    orgRoutes({
      dbScope: options.dbScope,
      vault: options.vault,
      authMode: options.authMode,
      controlPlaneUrl: options.controlPlaneUrl,
      sessionTtlDays: 14,
      registry: options.invalidateOrgSpy ? { invalidateOrg: options.invalidateOrgSpy } : undefined,
      onDeleteOrg: options.onDeleteOrgSpy,
    }),
  );

  app.route("/api", api);
  return app;
}

function extractSetCookieValue(res: Response, cookieName: string): string | null {
  const headers = res.headers.getSetCookie();
  for (const h of headers) {
    const first = h.split(";")[0];
    if (!first) continue;
    const eqIdx = first.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = first.slice(0, eqIdx).trim();
    if (name === cookieName) {
      return decodeURIComponent(first.slice(eqIdx + 1).trim());
    }
  }
  return null;
}

describe("Phase 4: Auth, Sessions, CSRF, GitHub OAuth & Orgs", () => {
  const testRunId = crypto.randomUUID().slice(0, 8);
  const simRole = `sdlc_auth_sim_${testRunId}`;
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
        await tx.delete(users).where(eq(users.githubId, "dev-local"));
        await tx.delete(organizations).where(eq(organizations.slug, "default"));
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

  it("formats __Host- cookies on HTTPS, non-prefixed on HTTP, and sanitizes returnTo", () => {
    assert.equal(sessionCookieName("https://app.example.com"), "__Host-sdlc_session");
    assert.equal(sessionCookieName("http://localhost:3999"), "sdlc_session");
    assert.equal(oauthStateCookieName("https://app.example.com"), "__Host-sdlc_oauth_state");
    assert.equal(oauthStateCookieName("http://localhost:3999"), "sdlc_oauth_state");

    const httpsCookie = buildCookieHeader("__Host-sdlc_session", "tok123", { maxAgeSec: 3600, https: true });
    assert.match(httpsCookie, /^__Host-sdlc_session=tok123;/);
    assert.match(httpsCookie, /Path=\//);
    assert.match(httpsCookie, /HttpOnly/);
    assert.match(httpsCookie, /SameSite=Lax/);
    assert.match(httpsCookie, /Secure/);
    assert.equal(httpsCookie.includes("Domain="), false);

    const httpCookie = buildCookieHeader("sdlc_session", "tok123", { maxAgeSec: 3600, https: false });
    assert.equal(httpCookie.includes("Secure"), false);

    const parsed = parseCookies("a=1; __Host-sdlc_session=tok123; empty=");
    assert.equal(parsed.get("__Host-sdlc_session"), "tok123");

    assert.equal(sanitizeReturnTo("/projects/123?tab=settings"), "/projects/123?tab=settings");
    assert.equal(sanitizeReturnTo("//evil.com"), "/");
    assert.equal(sanitizeReturnTo("/\\evil.com"), "/");
    assert.equal(sanitizeReturnTo("https://evil.com"), "/");
    assert.equal(sanitizeReturnTo("/bad\npath"), "/");
    assert.equal(sanitizeReturnTo(undefined), "/");

    const tok = signStateToken({ orgId: "abc" }, STATE_SECRET, 60, 1000);
    assert.equal(verifyStateToken(tok, STATE_SECRET, 1010)?.orgId, "abc");
    assert.equal(verifyStateToken(tok, STATE_SECRET, 1061), null);
    assert.equal(verifyStateToken(`${tok}x`, STATE_SECRET, 1010), null);
  });

  it("stores hashed opaque session tokens, throttles sliding expiry, and revokes cleanly", async () => {
    const user = await dbScope.system().transaction(async (tx) => {
      const [u] = await tx
        .insert(users)
        .values({
          githubId: `sess-gh-${testRunId}`,
          githubLogin: `sess-user-${testRunId}`,
          name: "Session User",
          email: "sess@example.com",
        })
        .returning();
      assert.ok(u);
      createdUserIds.push(u.id);
      return u;
    });

    const t0 = new Date("2026-01-01T00:00:00.000Z");
    const { session, rawToken } = await createSession(dbScope, {
      userId: user.id,
      activeOrgId: null,
      ttlDays: 14,
      now: t0,
    });
    assert.notEqual(session.tokenHash, rawToken);
    assert.equal(session.tokenHash, hashToken(rawToken));

    // Within 5 minutes: lastSeenAt does NOT update.
    const t2m = new Date(t0.getTime() + 2 * 60 * 1000);
    const res1 = await resolveSession(dbScope, rawToken, { ttlDays: 14, now: t2m });
    assert.ok(res1);
    assert.equal(res1.session.lastSeenAt.getTime(), t0.getTime());

    // After 6 minutes: lastSeenAt & expiresAt slide forward.
    const t6m = new Date(t0.getTime() + 6 * 60 * 1000);
    const res2 = await resolveSession(dbScope, rawToken, { ttlDays: 14, now: t6m });
    assert.ok(res2);
    assert.equal(res2.session.lastSeenAt.getTime(), t6m.getTime());
    assert.ok(res2.session.expiresAt.getTime() > session.expiresAt.getTime());

    // Revoke invalidates session immediately.
    await revokeSession(dbScope, rawToken, t6m);
    const res3 = await resolveSession(dbScope, rawToken, { ttlDays: 14, now: t6m });
    assert.equal(res3, null);

    // Verify DB row has revokedAt set.
    const [dbRow] = await dbScope.system().query((tx) => tx.select().from(sessions).where(eq(sessions.id, session.id)));
    assert.ok(dbRow?.revokedAt);
  });

  it("enforces CSRF on cookie-authenticated mutations while allowing same-origin and Bearer tokens", async () => {
    const app = new Hono();
    app.use(
      "*",
      createCsrfMiddleware({
        allowedOrigins: ["https://app.example.com"],
        sessionCookieName: "__Host-sdlc_session",
      }),
    );
    app.post("/mutate", (c) => c.json({ ok: true }));
    app.get("/read", (c) => c.json({ ok: true }));

    // GET without Origin is allowed.
    const getRes = await app.request("/read", {
      headers: { Cookie: "__Host-sdlc_session=raw" },
    });
    assert.equal(getRes.status, 200);

    // Allowlisted Origin + Sec-Fetch-Site: same-site -> allowed 200 (subdomain / port split).
    const allowlistedSameSiteRes = await app.request("/mutate", {
      method: "POST",
      headers: {
        Cookie: "__Host-sdlc_session=raw",
        Origin: "https://app.example.com",
        "Sec-Fetch-Site": "same-site",
      },
    });
    assert.equal(allowlistedSameSiteRes.status, 200);

    // Untrusted subdomain Origin + Sec-Fetch-Site: same-site -> blocked 403.
    const evilSameSiteRes = await app.request("/mutate", {
      method: "POST",
      headers: {
        Cookie: "__Host-sdlc_session=raw",
        Origin: "https://preview-evil.example.com",
        "Sec-Fetch-Site": "same-site",
      },
    });
    assert.equal(evilSameSiteRes.status, 403);

    // Missing Origin/Referer + Sec-Fetch-Site: same-site -> blocked 403.
    const missingOriginSameSiteRes = await app.request("/mutate", {
      method: "POST",
      headers: {
        Cookie: "__Host-sdlc_session=raw",
        "Sec-Fetch-Site": "same-site",
      },
    });
    assert.equal(missingOriginSameSiteRes.status, 403);

    // Missing Origin/Referer + Sec-Fetch-Site: cross-site -> blocked 403.
    const crossSiteRes = await app.request("/mutate", {
      method: "POST",
      headers: {
        Cookie: "__Host-sdlc_session=raw",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    assert.equal(crossSiteRes.status, 403);

    // Missing Origin/Referer + Sec-Fetch-Site: none -> blocked 403.
    const noneSiteRes = await app.request("/mutate", {
      method: "POST",
      headers: {
        Cookie: "__Host-sdlc_session=raw",
        "Sec-Fetch-Site": "none",
      },
    });
    assert.equal(noneSiteRes.status, 403);

    // Untrusted Origin -> blocked 403.
    const badOriginRes = await app.request("/mutate", {
      method: "POST",
      headers: {
        Cookie: "__Host-sdlc_session=raw",
        Origin: "https://evil.example.com",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    assert.equal(badOriginRes.status, 403);

    // Both Origin and Sec-Fetch-Site absent on cookie-authenticated mutation -> blocked 403.
    const missingBothRes = await app.request("/mutate", {
      method: "POST",
      headers: { Cookie: "__Host-sdlc_session=raw" },
    });
    assert.equal(missingBothRes.status, 403);

    // Missing Origin/Referer + Sec-Fetch-Site: same-origin -> allowed 200.
    const missingOriginSameOriginRes = await app.request("/mutate", {
      method: "POST",
      headers: {
        Cookie: "__Host-sdlc_session=raw",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    assert.equal(missingOriginSameOriginRes.status, 200);

    // Trusted Origin + same-origin -> allowed 200.
    const okRes = await app.request("/mutate", {
      method: "POST",
      headers: {
        Cookie: "__Host-sdlc_session=raw",
        Origin: "https://app.example.com",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    assert.equal(okRes.status, 200);

    // Trusted Referer when Origin is absent -> allowed 200; untrusted Referer -> blocked 403.
    const okRefererRes = await app.request("/mutate", {
      method: "POST",
      headers: {
        Cookie: "__Host-sdlc_session=raw",
        Referer: "https://app.example.com/settings",
        "Sec-Fetch-Site": "same-site",
      },
    });
    assert.equal(okRefererRes.status, 200);

    const badRefererRes = await app.request("/mutate", {
      method: "POST",
      headers: {
        Cookie: "__Host-sdlc_session=raw",
        Referer: "https://preview-evil.example.com/attack",
        "Sec-Fetch-Site": "same-site",
      },
    });
    assert.equal(badRefererRes.status, 403);

    // Authorization: Bearer skips CSRF even if session cookie is present.
    const bearerRes = await app.request("/mutate", {
      method: "POST",
      headers: {
        Cookie: "__Host-sdlc_session=raw",
        Authorization: "Bearer mcp_token_123",
      },
    });
    assert.equal(bearerRes.status, 200);
  });

  it("enforces AUTH_MODE=required (401 on /auth/me, 404 on /auth/dev-login) vs AUTH_MODE=dev", async () => {
    const reqApp = buildTestHono({
      dbScope,
      vault,
      authMode: "required",
      controlPlaneUrl: "https://app.example.com",
    });

    const unauthMe = await reqApp.request("/api/auth/me");
    assert.equal(unauthMe.status, 401);

    const devLoginInRequired = await reqApp.request("/api/auth/dev-login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://app.example.com" },
      body: JSON.stringify({ githubLogin: "alice" }),
    });
    assert.equal(devLoginInRequired.status, 404);

    // Dev mode auto-creates dev-local user & default org, and enables /auth/dev-login.
    const devApp = buildTestHono({
      dbScope,
      vault,
      authMode: "dev",
      controlPlaneUrl: "http://localhost:3999",
    });

    const devMeRes = await devApp.request("/api/auth/me");
    assert.equal(devMeRes.status, 200);
    const devMe = (await devMeRes.json()) as {
      user: { githubLogin: string };
      activeOrg: { slug: string; role: string };
      authMode: string;
    };
    assert.equal(devMe.user.githubLogin, "dev");
    assert.equal(devMe.activeOrg.slug, "default");
    assert.equal(devMe.activeOrg.role, "owner");
    assert.equal(devMe.authMode, "dev");

    const loginRes = await devApp.request("/api/auth/dev-login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:3999",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({
        githubLogin: `dev-bob-${testRunId}`,
        name: "Dev Bob",
        orgSlug: `dev-org-${testRunId}`,
        orgName: "Dev Org",
      }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody = (await loginRes.json()) as {
      user: { id: string; githubLogin: string };
      activeOrg: { id: string; slug: string };
    };
    createdUserIds.push(loginBody.user.id);
    createdOrgIds.push(loginBody.activeOrg.id);

    const cookieVal = extractSetCookieValue(loginRes, "sdlc_session");
    assert.ok(cookieVal);

    const authedMe = await devApp.request("/api/auth/me", {
      headers: { Cookie: `sdlc_session=${cookieVal}` },
    });
    assert.equal(authedMe.status, 200);
    const authedMeBody = (await authedMe.json()) as { user: { githubLogin: string } };
    assert.equal(authedMeBody.user.githubLogin, `dev-bob-${testRunId}`);
  });

  it("handles GitHub OAuth flow, rejects state mismatch, rejects open redirects, and creates personal org with wrapped DEK", async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gho_test_token" }), { status: 200 });
      }
      if (url === "https://api.github.com/user") {
        return new Response(
          JSON.stringify({
            id: 900001,
            login: `OAuth-Alice-${testRunId}`,
            name: "OAuth Alice",
            email: null,
            avatar_url: "https://avatars.example.com/1",
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.github.com/user/emails") {
        return new Response(
          JSON.stringify([
            { email: "unverified@example.com", primary: false, verified: false },
            { email: `alice-${testRunId}@example.com`, primary: true, verified: true },
          ]),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const app = buildTestHono({
      dbScope,
      vault,
      authMode: "required",
      controlPlaneUrl: "https://app.example.com",
      githubOAuthClientId: "client-id",
      githubOAuthClientSecret: "client-secret",
      fetchFn: fakeFetch,
    });

    // Attempt open redirect via returnTo=//evil.com -> sanitized to / inside state.
    const startRes = await app.request("/api/auth/github?returnTo=//evil.com", { redirect: "manual" });
    assert.equal(startRes.status, 302);
    const stateCookieVal = extractSetCookieValue(startRes, "__Host-sdlc_oauth_state");
    assert.ok(stateCookieVal);
    const location = startRes.headers.get("location");
    assert.ok(location);
    const authUrl = new URL(location);
    const stateParam = authUrl.searchParams.get("state");
    assert.equal(stateParam, stateCookieVal);

    // Mismatched state cookie -> 403.
    const badStateRes = await app.request(
      `/api/auth/github/callback?code=abc&state=${encodeURIComponent(stateParam!)}`,
      {
        headers: { Cookie: "__Host-sdlc_oauth_state=wrong-state" },
      },
    );
    assert.equal(badStateRes.status, 403);

    // Valid state -> creates user + personal org + session cookie + redirects to "/".
    const cbRes = await app.request(
      `/api/auth/github/callback?code=abc&state=${encodeURIComponent(stateParam!)}`,
      {
        headers: { Cookie: `__Host-sdlc_oauth_state=${encodeURIComponent(stateCookieVal)}` },
        redirect: "manual",
      },
    );
    assert.equal(cbRes.status, 302);
    assert.equal(cbRes.headers.get("location"), "/");
    const sessVal = extractSetCookieValue(cbRes, "__Host-sdlc_session");
    assert.ok(sessVal);

    const meRes = await app.request("/api/auth/me", {
      headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(sessVal)}` },
    });
    assert.equal(meRes.status, 200);
    const me = (await meRes.json()) as {
      user: { id: string; email: string | null };
      activeOrg: { id: string; isPersonal: boolean; role: string };
    };
    createdUserIds.push(me.user.id);
    createdOrgIds.push(me.activeOrg.id);
    assert.equal(me.user.email, `alice-${testRunId}@example.com`);
    assert.equal(me.activeOrg.isPersonal, true);
    assert.equal(me.activeOrg.role, "owner");

    // Verify personal org has a valid wrapped DEK in Postgres.
    const [orgRow] = await dbScope
      .system()
      .query((tx) => tx.select().from(organizations).where(eq(organizations.id, me.activeOrg.id)));
    assert.ok(orgRow?.encryptedDek.startsWith("kek_v1:"));

    // Logout revokes session and clears cookie.
    const logoutRes = await app.request("/api/auth/logout", {
      method: "POST",
      headers: {
        Cookie: `__Host-sdlc_session=${encodeURIComponent(sessVal)}`,
        Origin: "https://app.example.com",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    assert.equal(logoutRes.status, 200);
    const cleared = extractSetCookieValue(logoutRes, "__Host-sdlc_session");
    assert.equal(cleared, "");

    const afterLogoutMe = await app.request("/api/auth/me", {
      headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(sessVal)}` },
    });
    assert.equal(afterLogoutMe.status, 401);
  });

  it("supports Org CRUD, RBAC, last-owner protection, verified-email invitations, and org secrets", async () => {
    const invalidatedOrgs: string[] = [];
    const deletedOrgs: string[] = [];

    const app = buildTestHono({
      dbScope,
      vault,
      authMode: "required",
      controlPlaneUrl: "https://app.example.com",
      invalidateOrgSpy: (orgId) => invalidatedOrgs.push(orgId),
      onDeleteOrgSpy: async (orgId) => {
        deletedOrgs.push(orgId);
      },
    });

    // Seed Owner and Invitees directly.
    const [ownerUser, inviteeUser, outsiderUser] = await dbScope.system().transaction(async (tx) => {
      const inserted = await tx
        .insert(users)
        .values([
          {
            githubId: `owner-${testRunId}`,
            githubLogin: `owner-${testRunId}`,
            name: "Owner",
            email: `owner-${testRunId}@example.com`,
            verifiedEmails: [`owner-${testRunId}@example.com`],
          },
          {
            githubId: `invitee-${testRunId}`,
            githubLogin: `invitee-${testRunId}`,
            name: "Invitee",
            email: `invitee-${testRunId}@example.com`,
            verifiedEmails: [`invitee-${testRunId}@example.com`],
          },
          {
            githubId: `outsider-${testRunId}`,
            githubLogin: `outsider-${testRunId}`,
            name: "Outsider",
            email: `outsider-${testRunId}@example.com`,
            verifiedEmails: [`outsider-${testRunId}@example.com`],
          },
        ])
        .returning();
      return inserted;
    });
    assert.ok(ownerUser && inviteeUser && outsiderUser);
    createdUserIds.push(ownerUser.id, inviteeUser.id, outsiderUser.id);

    const { rawToken: ownerToken } = await createSession(dbScope, {
      userId: ownerUser.id,
      activeOrgId: null,
      ttlDays: 14,
    });
    const { rawToken: inviteeToken } = await createSession(dbScope, {
      userId: inviteeUser.id,
      activeOrgId: null,
      ttlDays: 14,
    });
    const { rawToken: outsiderToken } = await createSession(dbScope, {
      userId: outsiderUser.id,
      activeOrgId: null,
      ttlDays: 14,
    });

    // Owner needs an initial org to authenticate create-org? Wait: Owner has no org yet -> POST /orgs only needs auth?
    // Wait: resolveRequestAuth checks user has at least 1 org! So give owner & invitee & outsider personal orgs first.
    const [ownerPersonal, inviteePersonal, outsiderPersonal] = await dbScope.system().transaction(async (tx) => {
      const { encryptedDek, dekVersion } = await vault.generateWrappedDek();
      const orgs = await tx
        .insert(organizations)
        .values([
          { slug: `own-p-${testRunId}`, name: "Owner Personal", isPersonal: true, encryptedDek, dekVersion },
          { slug: `inv-p-${testRunId}`, name: "Invitee Personal", isPersonal: true, encryptedDek, dekVersion },
          { slug: `out-p-${testRunId}`, name: "Outsider Personal", isPersonal: true, encryptedDek, dekVersion },
        ])
        .returning();
      await tx.insert(schema.orgMembers).values([
        { orgId: orgs[0]!.id, userId: ownerUser.id, role: "owner" },
        { orgId: orgs[1]!.id, userId: inviteeUser.id, role: "owner" },
        { orgId: orgs[2]!.id, userId: outsiderUser.id, role: "owner" },
      ]);
      return orgs;
    });
    assert.ok(ownerPersonal && inviteePersonal && outsiderPersonal);
    createdOrgIds.push(ownerPersonal.id, inviteePersonal.id, outsiderPersonal.id);

    const authHeaders = (tok: string) => ({
      Cookie: `__Host-sdlc_session=${encodeURIComponent(tok)}`,
      Origin: "https://app.example.com",
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json",
    });

    // Create a shared team org.
    const createOrgRes = await app.request("/api/orgs", {
      method: "POST",
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ name: "Acme Team", slug: `acme-${testRunId}` }),
    });
    assert.equal(createOrgRes.status, 201);
    const teamOrg = (await createOrgRes.json()) as { id: string; slug: string; dekVersion: number };
    createdOrgIds.push(teamOrg.id);
    assert.equal(teamOrg.dekVersion, 1);

    // Owner creates an email-restricted invitation for invitee.
    const invRes = await app.request(`/api/orgs/${teamOrg.id}/invitations`, {
      method: "POST",
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ email: `Invitee-${testRunId}@example.com`, role: "member", expiresInDays: 7 }),
    });
    assert.equal(invRes.status, 201);
    const invBody = (await invRes.json()) as { id: string; inviteUrl: string };
    const inviteToken = invBody.inviteUrl.split("/invite/")[1]!;
    assert.ok(inviteToken);

    // Outsider with different verified email cannot accept email-restricted invitation -> 403.
    const wrongEmailRes = await app.request(`/api/invitations/${inviteToken}/accept`, {
      method: "POST",
      headers: authHeaders(outsiderToken),
    });
    assert.equal(wrongEmailRes.status, 403);

    // Invitee with matching verified email succeeds -> joins as member.
    const acceptRes = await app.request(`/api/invitations/${inviteToken}/accept`, {
      method: "POST",
      headers: authHeaders(inviteeToken),
    });
    assert.equal(acceptRes.status, 200);

    // Member cannot PATCH org or PUT secrets -> 403.
    const memberPatchRes = await app.request(`/api/orgs/${teamOrg.id}`, {
      method: "PATCH",
      headers: authHeaders(inviteeToken),
      body: JSON.stringify({ name: "Hacked" }),
    });
    assert.equal(memberPatchRes.status, 403);

    const memberPutSecretRes = await app.request(`/api/orgs/${teamOrg.id}/secrets/OPENAI_API_KEY`, {
      method: "PUT",
      headers: authHeaders(inviteeToken),
      body: JSON.stringify({ value: "sk-nope" }),
    });
    assert.equal(memberPutSecretRes.status, 403);

    // Owner promotes invitee to admin -> now can PATCH org and PUT secret.
    const promoteRes = await app.request(`/api/orgs/${teamOrg.id}/members/${inviteeUser.id}`, {
      method: "PATCH",
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ role: "admin" }),
    });
    assert.equal(promoteRes.status, 200);

    const adminPatchRes = await app.request(`/api/orgs/${teamOrg.id}`, {
      method: "PATCH",
      headers: authHeaders(inviteeToken),
      body: JSON.stringify({ name: "Acme Renamed", maxConcurrentTasks: 8 }),
    });
    assert.equal(adminPatchRes.status, 200);

    const putSecretRes = await app.request(`/api/orgs/${teamOrg.id}/secrets/ANTHROPIC_API_KEY`, {
      method: "PUT",
      headers: authHeaders(inviteeToken),
      body: JSON.stringify({ value: "sk-ant-secret-1234" }),
    });
    assert.equal(putSecretRes.status, 200, await putSecretRes.clone().text());
    const secretMeta = (await putSecretRes.json()) as { name: string; hint: string };
    assert.equal(secretMeta.name, "ANTHROPIC_API_KEY");
    assert.equal(secretMeta.hint, "••••1234");
    assert.equal(invalidatedOrgs.includes(teamOrg.id), true);

    // Verify encrypted in org_secrets and decryptable via TenantVault.
    const [secretRow] = await dbScope
      .forOrg(teamOrg.id)
      .query((tx) => tx.select().from(orgSecrets).where(eq(orgSecrets.orgId, teamOrg.id)));
    assert.ok(secretRow);
    assert.ok(secretRow.ciphertext.startsWith("v1:1:"));
    const decrypted = await dbScope
      .forOrg(teamOrg.id)
      .query((tx) => vault.decryptSecret(teamOrg.id, "org", "ANTHROPIC_API_KEY", secretRow.ciphertext, tx));
    assert.equal(decrypted, "sk-ant-secret-1234");

    // Member+ can list secrets metadata.
    const listSecretsRes = await app.request(`/api/orgs/${teamOrg.id}/secrets`, {
      headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(inviteeToken)}` },
    });
    assert.equal(listSecretsRes.status, 200);
    const listSecretsBody = (await listSecretsRes.json()) as { secrets: Array<{ name: string }>; dekVersion: number };
    assert.equal(listSecretsBody.secrets.length, 1);
    assert.equal(listSecretsBody.dekVersion, 1);

    // Last-owner protection: cannot demote or remove last owner.
    const demoteLastOwner = await app.request(`/api/orgs/${teamOrg.id}/members/${ownerUser.id}`, {
      method: "PATCH",
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ role: "admin" }),
    });
    assert.equal(demoteLastOwner.status, 409);

    const removeLastOwner = await app.request(`/api/orgs/${teamOrg.id}/members/${ownerUser.id}`, {
      method: "DELETE",
      headers: authHeaders(ownerToken),
    });
    assert.equal(removeLastOwner.status, 409);

    // Admin cannot delete org (owner only) -> 403.
    const adminDeleteOrg = await app.request(`/api/orgs/${teamOrg.id}`, {
      method: "DELETE",
      headers: authHeaders(inviteeToken),
    });
    assert.equal(adminDeleteOrg.status, 403);

    // X-Org-Id header for non-member -> 403.
    const crossOrgMe = await app.request("/api/auth/me", {
      headers: {
        Cookie: `__Host-sdlc_session=${encodeURIComponent(outsiderToken)}`,
        "X-Org-Id": teamOrg.id,
      },
    });
    assert.equal(crossOrgMe.status, 403);

    // Owner can switch-org to teamOrg and delete org (invoking onDeleteOrg callback).
    const switchRes = await app.request("/api/auth/switch-org", {
      method: "POST",
      headers: authHeaders(ownerToken),
      body: JSON.stringify({ orgId: teamOrg.id }),
    });
    assert.equal(switchRes.status, 200);
    const switchBody = (await switchRes.json()) as { activeOrg: { id: string } };
    assert.equal(switchBody.activeOrg.id, teamOrg.id);

    const deleteSecretRes = await app.request(`/api/orgs/${teamOrg.id}/secrets/ANTHROPIC_API_KEY`, {
      method: "DELETE",
      headers: authHeaders(inviteeToken),
    });
    assert.equal(deleteSecretRes.status, 200);

    const deleteOrgRes = await app.request(`/api/orgs/${teamOrg.id}`, {
      method: "DELETE",
      headers: authHeaders(ownerToken),
    });
    assert.equal(deleteOrgRes.status, 200);
    assert.deepEqual(deletedOrgs, [teamOrg.id]);
  });

  it("H1: never treats unverified GitHub profile email as verified, and persists secondary verified GitHub emails across sessions", async () => {
    // 1. Create org & email-restricted invitations for unverified vs secondary verified email.
    const [inviter] = await dbScope.system().transaction(async (tx) => {
      return tx
        .insert(users)
        .values({
          githubId: `h1-inviter-${testRunId}`,
          githubLogin: `h1-inviter-${testRunId}`,
          name: "H1 Inviter",
          email: `h1-inviter-${testRunId}@example.com`,
          verifiedEmails: [`h1-inviter-${testRunId}@example.com`],
        })
        .returning();
    });
    assert.ok(inviter);
    createdUserIds.push(inviter.id);

    const [teamOrg] = await dbScope.system().transaction(async (tx) => {
      const { encryptedDek, dekVersion } = await vault.generateWrappedDek();
      const [org] = await tx
        .insert(organizations)
        .values({ slug: `h1-org-${testRunId}`, name: "H1 Org", isPersonal: false, encryptedDek, dekVersion })
        .returning();
      assert.ok(org);
      await tx.insert(schema.orgMembers).values({ orgId: org.id, userId: inviter.id, role: "owner" });
      return [org];
    });
    createdOrgIds.push(teamOrg.id);

    const { rawToken: inviterSession } = await createSession(dbScope, {
      userId: inviter.id,
      activeOrgId: teamOrg.id,
      ttlDays: 14,
    });

    const unverifiedProfileEmail = `unverified-profile-${testRunId}@example.com`;
    const primaryVerifiedEmail = `primary-verified-${testRunId}@example.com`;
    const secondaryVerifiedEmail = `secondary-verified-${testRunId}@example.com`;

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gho_h1_token" }), { status: 200 });
      }
      if (url === "https://api.github.com/user") {
        // GitHub public profile returns an UNVERIFIED email!
        return new Response(
          JSON.stringify({
            id: 900777,
            login: `h1-oauth-${testRunId}`,
            name: "H1 OAuth User",
            email: unverifiedProfileEmail,
            avatar_url: null,
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.github.com/user/emails") {
        // /user/emails fails or omits unverifiedProfileEmail; wait: first test /user/emails omits unverifiedProfileEmail
        return new Response(
          JSON.stringify([
            { email: unverifiedProfileEmail, primary: false, verified: false },
            { email: primaryVerifiedEmail, primary: true, verified: true },
            { email: `  ${secondaryVerifiedEmail.toUpperCase()}  `, primary: false, verified: true },
          ]),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const app = buildTestHono({
      dbScope,
      vault,
      authMode: "required",
      controlPlaneUrl: "https://app.example.com",
      githubOAuthClientId: "client-id",
      githubOAuthClientSecret: "client-secret",
      fetchFn: fakeFetch,
    });

    const authHeaders = (tok: string) => ({
      Cookie: `__Host-sdlc_session=${encodeURIComponent(tok)}`,
      Origin: "https://app.example.com",
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json",
    });

    // Create two email-restricted invitations: one for the unverified email, one for the secondary verified email.
    const unverifiedInvRes = await app.request(`/api/orgs/${teamOrg.id}/invitations`, {
      method: "POST",
      headers: authHeaders(inviterSession),
      body: JSON.stringify({ email: unverifiedProfileEmail, role: "member", expiresInDays: 7 }),
    });
    assert.equal(unverifiedInvRes.status, 201);
    const unverifiedInviteToken = ((await unverifiedInvRes.json()) as { inviteUrl: string }).inviteUrl.split("/invite/")[1]!;

    const secondaryInvRes = await app.request(`/api/orgs/${teamOrg.id}/invitations`, {
      method: "POST",
      headers: authHeaders(inviterSession),
      body: JSON.stringify({ email: secondaryVerifiedEmail, role: "member", expiresInDays: 7 }),
    });
    assert.equal(secondaryInvRes.status, 201);
    const secondaryInviteToken = ((await secondaryInvRes.json()) as { inviteUrl: string }).inviteUrl.split("/invite/")[1]!;

    // Complete OAuth login.
    const startRes = await app.request("/api/auth/github", { redirect: "manual" });
    const stateCookieVal = extractSetCookieValue(startRes, "__Host-sdlc_oauth_state");
    assert.ok(stateCookieVal);
    const cbRes = await app.request(
      `/api/auth/github/callback?code=abc&state=${encodeURIComponent(stateCookieVal)}`,
      {
        headers: { Cookie: `__Host-sdlc_oauth_state=${encodeURIComponent(stateCookieVal)}` },
        redirect: "manual",
      },
    );
    assert.equal(cbRes.status, 302);
    const sessVal = extractSetCookieValue(cbRes, "__Host-sdlc_session");
    assert.ok(sessVal);

    const meRes = await app.request("/api/auth/me", {
      headers: { Cookie: `__Host-sdlc_session=${encodeURIComponent(sessVal)}` },
    });
    assert.equal(meRes.status, 200);
    const me = (await meRes.json()) as { user: { id: string }; activeOrg: { id: string } };
    createdUserIds.push(me.user.id);
    createdOrgIds.push(me.activeOrg.id);

    // Check DB row directly: verifiedEmails contains ONLY primary + secondary verified emails, never unverifiedProfileEmail.
    const [dbUser] = await dbScope.system().query((tx) => tx.select().from(users).where(eq(users.id, me.user.id)));
    assert.ok(dbUser);
    assert.deepEqual(dbUser.verifiedEmails, [primaryVerifiedEmail, secondaryVerifiedEmail]);
    assert.equal(dbUser.verifiedEmails.includes(unverifiedProfileEmail), false);

    // Unverified profile email MUST be rejected (403) even if a user only has unverified profile email on DB.
    const [unverifiedOnlyUser] = await dbScope.system().transaction(async (tx) => {
      return tx
        .insert(users)
        .values({
          githubId: `h1-unverified-only-${testRunId}`,
          githubLogin: `h1-unverified-only-${testRunId}`,
          name: "Unverified Only",
          email: unverifiedProfileEmail,
          verifiedEmails: [],
        })
        .returning();
    });
    assert.ok(unverifiedOnlyUser);
    createdUserIds.push(unverifiedOnlyUser.id);
    const [unverifiedOnlyOrg] = await dbScope.system().transaction(async (tx) => {
      const { encryptedDek, dekVersion } = await vault.generateWrappedDek();
      const [org] = await tx
        .insert(organizations)
        .values({ slug: `h1-unv-org-${testRunId}`, name: "Unv Org", isPersonal: true, encryptedDek, dekVersion })
        .returning();
      assert.ok(org);
      await tx.insert(schema.orgMembers).values({ orgId: org.id, userId: unverifiedOnlyUser.id, role: "owner" });
      return [org];
    });
    createdOrgIds.push(unverifiedOnlyOrg.id);
    const { rawToken: unverifiedOnlySess } = await createSession(dbScope, {
      userId: unverifiedOnlyUser.id,
      activeOrgId: unverifiedOnlyOrg.id,
      ttlDays: 14,
    });

    const rejectUnverifiedProfile = await app.request(`/api/invitations/${unverifiedInviteToken}/accept`, {
      method: "POST",
      headers: authHeaders(unverifiedOnlySess),
    });
    assert.equal(rejectUnverifiedProfile.status, 403);

    const rejectOauthUnverified = await app.request(`/api/invitations/${unverifiedInviteToken}/accept`, {
      method: "POST",
      headers: authHeaders(sessVal),
    });
    assert.equal(rejectOauthUnverified.status, 403);

    // Create a fresh session lookup for the OAuth user and accept via secondary verified email -> 200!
    const { rawToken: freshSess } = await createSession(dbScope, {
      userId: me.user.id,
      activeOrgId: me.activeOrg.id,
      ttlDays: 14,
    });
    const acceptSecondary = await app.request(`/api/invitations/${secondaryInviteToken}/accept`, {
      method: "POST",
      headers: authHeaders(freshSess),
    });
    assert.equal(acceptSecondary.status, 200);
  });

  it("H3: atomically claims single-use invitations under 5-way concurrent accept (1x 200, 4x 409)", async () => {
    const app = buildTestHono({
      dbScope,
      vault,
      authMode: "required",
      controlPlaneUrl: "https://app.example.com",
    });

    const [ownerUser, ...claimants] = await dbScope.system().transaction(async (tx) => {
      const inserted = await tx
        .insert(users)
        .values([
          {
            githubId: `h3-owner-${testRunId}`,
            githubLogin: `h3-owner-${testRunId}`,
            name: "H3 Owner",
            verifiedEmails: [`h3-owner-${testRunId}@example.com`],
          },
          ...Array.from({ length: 5 }, (_, i) => ({
            githubId: `h3-claimant-${i}-${testRunId}`,
            githubLogin: `h3-claimant-${i}-${testRunId}`,
            name: `H3 Claimant ${i}`,
            verifiedEmails: [`h3-claimant-${i}-${testRunId}@example.com`],
          })),
        ])
        .returning();
      return inserted;
    });
    assert.ok(ownerUser && claimants.length === 5);
    createdUserIds.push(ownerUser.id, ...claimants.map((u) => u.id));

    const createdOrgs = await dbScope.system().transaction(async (tx) => {
      const { encryptedDek, dekVersion } = await vault.generateWrappedDek();
      const orgs = await tx
        .insert(organizations)
        .values([
          { slug: `h3-team-${testRunId}`, name: "H3 Team", isPersonal: false, encryptedDek, dekVersion },
          ...claimants.map((_, i) => ({
            slug: `h3-p-${i}-${testRunId}`,
            name: `H3 Personal ${i}`,
            isPersonal: true,
            encryptedDek,
            dekVersion,
          })),
        ])
        .returning();
      await tx.insert(schema.orgMembers).values([
        { orgId: orgs[0]!.id, userId: ownerUser.id, role: "owner" },
        ...claimants.map((u, i) => ({ orgId: orgs[i + 1]!.id, userId: u.id, role: "owner" as const })),
      ]);
      return orgs;
    });
    createdOrgIds.push(...createdOrgs.map((o) => o.id));
    const teamOrg = createdOrgs[0]!;

    const { rawToken: ownerSess } = await createSession(dbScope, {
      userId: ownerUser.id,
      activeOrgId: teamOrg.id,
      ttlDays: 14,
    });
    const claimantSessions = await Promise.all(
      claimants.map((u, i) =>
        createSession(dbScope, {
          userId: u.id,
          activeOrgId: createdOrgs[i + 1]!.id,
          ttlDays: 14,
        }),
      ),
    );

    const authHeaders = (tok: string) => ({
      Cookie: `__Host-sdlc_session=${encodeURIComponent(tok)}`,
      Origin: "https://app.example.com",
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json",
    });

    const invRes = await app.request(`/api/orgs/${teamOrg.id}/invitations`, {
      method: "POST",
      headers: authHeaders(ownerSess),
      body: JSON.stringify({ role: "member", expiresInDays: 7 }),
    });
    assert.equal(invRes.status, 201);
    const inviteToken = ((await invRes.json()) as { inviteUrl: string }).inviteUrl.split("/invite/")[1]!;

    const responses = await Promise.all(
      claimantSessions.map((s) =>
        app.request(`/api/invitations/${inviteToken}/accept`, {
          method: "POST",
          headers: authHeaders(s.rawToken),
        }),
      ),
    );

    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409, 409, 409, 409]);

    const members = await dbScope
      .forOrg(teamOrg.id)
      .query((tx) => tx.select().from(schema.orgMembers).where(eq(schema.orgMembers.orgId, teamOrg.id)));
    assert.equal(members.length, 2); // owner + 1 winning claimant
  });

  it("M1: serializes concurrent mutual owner demotion so at least one owner always remains", async () => {
    const app = buildTestHono({
      dbScope,
      vault,
      authMode: "required",
      controlPlaneUrl: "https://app.example.com",
    });

    const [ownerA, ownerB] = await dbScope.system().transaction(async (tx) => {
      return tx
        .insert(users)
        .values([
          { githubId: `m1-a-${testRunId}`, githubLogin: `m1-a-${testRunId}`, name: "Owner A" },
          { githubId: `m1-b-${testRunId}`, githubLogin: `m1-b-${testRunId}`, name: "Owner B" },
        ])
        .returning();
    });
    assert.ok(ownerA && ownerB);
    createdUserIds.push(ownerA.id, ownerB.id);

    const [teamOrg] = await dbScope.system().transaction(async (tx) => {
      const { encryptedDek, dekVersion } = await vault.generateWrappedDek();
      const [org] = await tx
        .insert(organizations)
        .values({ slug: `m1-org-${testRunId}`, name: "M1 Org", isPersonal: false, encryptedDek, dekVersion })
        .returning();
      assert.ok(org);
      await tx.insert(schema.orgMembers).values([
        { orgId: org.id, userId: ownerA.id, role: "owner" },
        { orgId: org.id, userId: ownerB.id, role: "owner" },
      ]);
      return [org];
    });
    createdOrgIds.push(teamOrg.id);

    const [{ rawToken: tokenA }, { rawToken: tokenB }] = await Promise.all([
      createSession(dbScope, { userId: ownerA.id, activeOrgId: teamOrg.id, ttlDays: 14 }),
      createSession(dbScope, { userId: ownerB.id, activeOrgId: teamOrg.id, ttlDays: 14 }),
    ]);

    const authHeaders = (tok: string) => ({
      Cookie: `__Host-sdlc_session=${encodeURIComponent(tok)}`,
      Origin: "https://app.example.com",
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json",
    });

    const [resA, resB] = await Promise.all([
      app.request(`/api/orgs/${teamOrg.id}/members/${ownerB.id}`, {
        method: "PATCH",
        headers: authHeaders(tokenA),
        body: JSON.stringify({ role: "admin" }),
      }),
      app.request(`/api/orgs/${teamOrg.id}/members/${ownerA.id}`, {
        method: "PATCH",
        headers: authHeaders(tokenB),
        body: JSON.stringify({ role: "admin" }),
      }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);

    const members = await dbScope
      .forOrg(teamOrg.id)
      .query((tx) => tx.select().from(schema.orgMembers).where(eq(schema.orgMembers.orgId, teamOrg.id)));
    const remainingOwners = members.filter((m) => m.role === "owner");
    assert.equal(remainingOwners.length, 1);
  });

  it("M4: handles 8-way concurrent POST /api/auth/dev-login for the same new orgSlug without 500s", async () => {
    const devApp = buildTestHono({
      dbScope,
      vault,
      authMode: "dev",
      controlPlaneUrl: "http://localhost:3999",
    });

    const sharedSlug = `m4-concurrent-${testRunId}`;
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        devApp.request("/api/auth/dev-login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://localhost:3999",
            "Sec-Fetch-Site": "same-origin",
          },
          body: JSON.stringify({
            githubLogin: `m4-user-${i}-${testRunId}`,
            name: `M4 User ${i}`,
            orgSlug: sharedSlug,
            orgName: "M4 Shared Org",
          }),
        }),
      ),
    );

    const bodies = await Promise.all(
      responses.map(async (res) => {
        assert.equal(res.status, 200);
        return (await res.json()) as { user: { id: string }; activeOrg: { id: string; slug: string } };
      }),
    );

    const orgIds = new Set(bodies.map((b) => b.activeOrg.id));
    assert.equal(orgIds.size, 1);
    const singleOrgId = bodies[0]!.activeOrg.id;
    createdOrgIds.push(singleOrgId);
    createdUserIds.push(...bodies.map((b) => b.user.id));
    assert.equal(bodies[0]!.activeOrg.slug, sharedSlug);
  });
});
