import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { organizations, users } from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { EventBus } from "../events/bus.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { DbMcpTokenStore } from "../mcp/tokens.js";
import { createDeps } from "../pipeline/deps.js";
import { WorkflowService } from "../pipeline/workflow.js";
import { createApp } from "../routes/app.js";
import { createSession, sessionCookieName } from "./session.js";

/**
 * Pins the exact set of (method, path) pairs that are browser-session-only bootstrap endpoints:
 * `POST /orgs` and `POST /invitations/:token/accept`, with or without the `/api` prefix and with an
 * optional trailing slash. On those paths any `Authorization: Bearer` header is rejected with 403
 * before the token is even looked up (so an invalid token also yields 403), and a signed-in user
 * with zero organizations is admitted. Everywhere else a bogus bearer token yields 401.
 */
const TOKEN_NOT_ALLOWED = "This endpoint is not available to API tokens; sign in via the browser.";

const USER_ONLY_SUFFIXES = [
  "/orgs",
  "/orgs/",
  "/invitations/tok-123/accept",
  "/invitations/tok-123/accept/",
  "/invitations/a%2Fb/accept",
] as const;

const USER_ONLY_PATHS: readonly string[] = USER_ONLY_SUFFIXES.flatMap((suffix) => [suffix, `/api${suffix}`]);

const NOT_USER_ONLY: ReadonlyArray<{ method: string; path: string }> = [
  ...["GET", "PUT", "PATCH", "DELETE"].flatMap((method) =>
    ["/orgs", "/api/orgs", "/invitations/tok-123/accept", "/api/invitations/tok-123/accept"].map((p) => ({
      method,
      path: p,
    })),
  ),
  { method: "POST", path: "/orgs//" },
  { method: "POST", path: "/orgsx" },
  { method: "POST", path: "/Orgs" },
  { method: "POST", path: "/api/orgs/abc" },
  { method: "POST", path: "/api/api/orgs" },
  { method: "POST", path: "/invitations//accept" },
  { method: "POST", path: "/invitations/a/b/accept" },
  { method: "POST", path: "/invitations/tok-123/accept/extra" },
  { method: "POST", path: "/api/invitations/tok-123" },
  { method: "POST", path: "/api/tasks" },
];

describe("browser-session-only bootstrap routes", () => {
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
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    await closeDb();
  });

  function setupApp() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-user-only-test-"));
    tempDirs.push(dataDir);
    const deps = createDeps({
      dbScope,
      vault: defaultTenantVault,
      bus: new EventBus(),
      artifacts: new LocalFsArtifactStore(path.join(dataDir, "artifacts")),
      executionPlane: new FakeExecutionPlane({ stepDelayMs: 25 }),
      registry: new ProjectRegistry({ fakes: true, dbScope, vault: defaultTenantVault }),
    });
    const tokenStore = new DbMcpTokenStore(dbScope);
    const app = createApp(new WorkflowService(deps), {
      controlPlaneUrl,
      authMode: "required",
      mcpTokenStore: tokenStore,
      rateLimit: false,
    });
    return { app, tokenStore };
  }

  async function seedOrg(): Promise<string> {
    const orgId = randomUUID();
    const dek = await defaultTenantVault.generateWrappedDek();
    await dbScope.system().transaction((tx) =>
      tx.insert(organizations).values({
        id: orgId,
        slug: `user-only-${orgId.slice(0, 8)}`,
        name: "User-only Org",
        encryptedDek: dek.encryptedDek,
        dekVersion: dek.dekVersion,
        maxConcurrentTasks: 10,
      }),
    );
    createdOrgIds.push(orgId);
    return orgId;
  }

  async function seedOrglessUserCookie(): Promise<string> {
    const userId = randomUUID();
    await dbScope.system().transaction((tx) =>
      tx.insert(users).values({
        id: userId,
        githubId: `gh-uo-${userId}`,
        githubLogin: `uo-${userId.slice(0, 6)}`,
        name: "Orgless User",
        email: `uo-${userId.slice(0, 6)}@example.com`,
      }),
    );
    createdUserIds.push(userId);
    const { rawToken } = await createSession(dbScope, { userId, activeOrgId: null, ttlDays: 7 });
    return `${cookieName}=${rawToken}`;
  }

  it("rejects valid and invalid API tokens with 403 on every user-only path", async () => {
    const { app, tokenStore } = setupApp();
    const orgId = await seedOrg();
    const { rawToken } = await tokenStore.createToken(orgId, { name: "admin-token", role: "admin" });

    for (const p of USER_ONLY_PATHS) {
      for (const bearer of [rawToken, "sdlc_mcp_definitely_not_a_token"]) {
        const res = await app.request(p, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify({ name: "Nope" }),
        });
        assert.equal(res.status, 403, `POST ${p}: ${await res.clone().text()}`);
        assert.deepEqual(await res.json(), { error: TOKEN_NOT_ALLOWED }, `POST ${p}`);
      }
    }
  });

  it("does not treat any other method/path as user-only", async () => {
    const { app } = setupApp();
    for (const { method, path: p } of NOT_USER_ONLY) {
      const res = await app.request(p, {
        method,
        headers: { authorization: "Bearer sdlc_mcp_definitely_not_a_token", "content-type": "application/json" },
        body: method === "GET" ? undefined : "{}",
      });
      assert.equal(res.status, 401, `${method} ${p}: ${await res.clone().text()}`);
    }
  });

  it("admits a signed-in user with no organization on user-only paths", async () => {
    const { app } = setupApp();
    const cookie = await seedOrglessUserCookie();
    const statuses: Record<string, string> = {};
    for (const p of USER_ONLY_PATHS) {
      // Empty body: the real handlers reject it with 400 after auth; unrouted variants fall through to 404.
      const res = await app.request(p, {
        method: "POST",
        headers: { cookie, origin: controlPlaneUrl, "content-type": "application/json" },
        body: "{}",
      });
      statuses[p] = `${res.status} ${await res.text()}`;
    }
    assert.deepEqual(statuses, EXPECTED_ORGLESS_STATUSES);

    // The same user is not admitted on an ordinary org-scoped POST.
    const res = await app.request("/api/tasks", {
      method: "POST",
      headers: { cookie, origin: controlPlaneUrl, "content-type": "application/json" },
      body: "{}",
    });
    assert.ok(res.status === 401 || res.status === 403, `POST /api/tasks: ${res.status}`);
  });
});

const EXPECTED_ORGLESS_STATUSES: Record<string, string> = {
  "/orgs": '400 {"error":"name: Required"}',
  "/api/orgs": '400 {"error":"name: Required"}',
  "/orgs/": '404 {"error":"Not Found"}',
  "/api/orgs/": '404 {"error":"Not Found"}',
  "/invitations/tok-123/accept": '404 {"error":"Invitation not found"}',
  "/api/invitations/tok-123/accept": '404 {"error":"Invitation not found"}',
  "/invitations/tok-123/accept/": '404 {"error":"Not Found"}',
  "/api/invitations/tok-123/accept/": '404 {"error":"Not Found"}',
  "/invitations/a%2Fb/accept": '404 {"error":"Invitation not found"}',
  "/api/invitations/a%2Fb/accept": '404 {"error":"Invitation not found"}',
};
