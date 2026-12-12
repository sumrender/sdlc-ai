import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  ProjectConfigV3Schema,
  hashProjectConfig,
  type BoardTask,
  type McpTokenDto,
  type OrgMemberRole,
  type ProjectSummary,
  type SseMessage,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { mcpTokens, orgMembers, organizations, projects, sessions, users } from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { HttpError } from "../errors.js";
import { EventBus } from "../events/bus.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { DbMcpTokenStore } from "../mcp/tokens.js";
import { createDeps } from "../pipeline/deps.js";
import { WorkflowService } from "../pipeline/workflow.js";
import { createApp } from "../routes/app.js";
import { createAuthMiddleware, getApiAuth, getAuth, tokenProjectScope } from "./middleware.js";
import {
  SESSION_ABSOLUTE_MAX_DAYS,
  createSession,
  hashToken,
  resolveSession,
  sessionCookieName,
} from "./session.js";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("API token scope enforcement, role gates and session lifetime", () => {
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

  function setupApp() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-token-access-test-"));
    tempDirs.push(dataDir);
    const bus = new EventBus();
    const deps = createDeps({
      dbScope,
      vault: defaultTenantVault,
      bus,
      artifacts: new LocalFsArtifactStore(path.join(dataDir, "artifacts")),
      executionPlane: new FakeExecutionPlane({ stepDelayMs: 25 }),
      registry: new ProjectRegistry({ fakes: true, dbScope, vault: defaultTenantVault }),
    });
    const workflow = new WorkflowService(deps);
    const tokenStore = new DbMcpTokenStore(dbScope);
    const app = createApp(workflow, { controlPlaneUrl, authMode: "required", mcpTokenStore: tokenStore });
    return { app, bus, tokenStore };
  }

  async function seedUser(orgId: string, role: OrgMemberRole, label: string) {
    const userId = randomUUID();
    await dbScope.system().transaction(async (tx) => {
      await tx.insert(users).values({
        id: userId,
        githubId: `gh-ta-${userId}`,
        githubLogin: `ta-${label}-${userId.slice(0, 6)}`,
        name: `Token Access ${label}`,
        email: `${label}-${userId.slice(0, 6)}@example.com`,
      });
      await tx.insert(orgMembers).values({ orgId, userId, role });
    });
    createdUserIds.push(userId);
    const { rawToken } = await createSession(dbScope, { userId, activeOrgId: orgId, ttlDays: 7 });
    return { userId, cookie: `${cookieName}=${rawToken}` };
  }

  async function seedProject(orgId: string, label: string) {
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
    const slug = `${label}-${projectId.slice(0, 6)}`;
    await dbScope.forOrg(orgId).transaction((tx) =>
      tx.insert(projects).values({
        id: projectId,
        orgId,
        slug,
        previewSlug: `prev-${projectId.slice(0, 8)}`,
        name: `Project ${slug}`,
        owner: "acme",
        repo: label,
        defaultBranch: "main",
        config,
        configHash: hashProjectConfig(config),
        maxConcurrentTasks: 3,
      }),
    );
    return { projectId, slug };
  }

  async function seedOrg(label: string) {
    const orgId = randomUUID();
    const dek = await defaultTenantVault.generateWrappedDek();
    await dbScope.system().transaction((tx) =>
      tx.insert(organizations).values({
        id: orgId,
        slug: `${label}-${orgId.slice(0, 8)}`,
        name: `Token Access Org ${label}`,
        encryptedDek: dek.encryptedDek,
        dekVersion: dek.dekVersion,
        maxConcurrentTasks: 10,
      }),
    );
    createdOrgIds.push(orgId);
    const owner = await seedUser(orgId, "owner", "owner");
    const projectA = await seedProject(orgId, "alpha");
    const projectB = await seedProject(orgId, "beta");
    return { orgId, owner, projectA, projectB };
  }

  type App = ReturnType<typeof setupApp>["app"];

  function bearer(rawToken: string, extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${rawToken}`, "content-type": "application/json", ...extra };
  }

  function browser(cookie: string): Record<string, string> {
    return { cookie, origin: controlPlaneUrl, "content-type": "application/json" };
  }

  async function createTaskAsBrowser(app: App, cookie: string, projectId: string, title: string): Promise<BoardTask> {
    const res = await app.request("/api/tasks", {
      method: "POST",
      headers: browser(cookie),
      body: JSON.stringify({ projectId, title, description: "token access test" }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    return (await res.json()) as BoardTask;
  }

  it("enforces token role and project scope on task, project and event routes", async () => {
    const { app, tokenStore } = setupApp();
    const { orgId, owner, projectA, projectB } = await seedOrg("scope");
    const taskA = await createTaskAsBrowser(app, owner.cookie, projectA.projectId, "Task in alpha");
    const taskB = await createTaskAsBrowser(app, owner.cookie, projectB.projectId, "Task in beta");

    const reader = await tokenStore.createToken(orgId, { name: "reader", role: "read" });
    const scopedWriter = await tokenStore.createToken(orgId, {
      name: "alpha-writer",
      role: "write",
      projectIds: [projectA.projectId],
    });

    // Role: a read token can list but cannot mutate.
    const readList = await app.request("/api/tasks", { headers: bearer(reader.rawToken) });
    assert.equal(readList.status, 200);
    assert.deepEqual(
      ((await readList.json()) as BoardTask[]).map((t) => t.id).sort(),
      [taskA.id, taskB.id].sort(),
    );
    for (const [method, url, body] of [
      ["POST", "/api/tasks", { projectId: projectA.projectId, title: "nope" }],
      ["POST", `/api/tasks/${taskA.id}/start`, {}],
      ["POST", `/api/tasks/${taskA.id}/stop`, {}],
      ["DELETE", `/api/tasks/${taskA.id}`, {}],
      ["PATCH", `/api/projects/${projectA.projectId}`, { name: "renamed" }],
      ["POST", `/api/projects/${projectA.projectId}/archive`, {}],
    ] as const) {
      const res = await app.request(url, {
        method,
        headers: bearer(reader.rawToken),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 403, `${method} ${url} with a read token`);
    }

    // Project scope: lists are filtered, out-of-scope resources are rejected.
    const scopedTasks = await app.request("/api/tasks", { headers: bearer(scopedWriter.rawToken) });
    assert.equal(scopedTasks.status, 200);
    assert.deepEqual(((await scopedTasks.json()) as BoardTask[]).map((t) => t.id), [taskA.id]);

    const scopedTasksOtherProject = await app.request(`/api/tasks?projectId=${projectB.projectId}`, {
      headers: bearer(scopedWriter.rawToken),
    });
    assert.equal(scopedTasksOtherProject.status, 200);
    assert.deepEqual(await scopedTasksOtherProject.json(), []);

    const scopedProjects = await app.request("/api/projects", { headers: bearer(scopedWriter.rawToken) });
    assert.equal(scopedProjects.status, 200);
    assert.deepEqual(((await scopedProjects.json()) as ProjectSummary[]).map((p) => p.id), [projectA.projectId]);

    assert.equal((await app.request(`/api/tasks/${taskA.id}`, { headers: bearer(scopedWriter.rawToken) })).status, 200);
    for (const [method, url, body] of [
      ["GET", `/api/tasks/${taskB.id}`, undefined],
      ["GET", `/api/tasks/${taskB.id}/artifacts`, undefined],
      ["GET", `/api/tasks/${taskB.id}/preview`, undefined],
      ["POST", `/api/tasks/${taskB.id}/start`, {}],
      ["POST", `/api/tasks/${taskB.id}/steer`, { message: "hi" }],
      ["DELETE", `/api/tasks/${taskB.id}`, {}],
      ["POST", "/api/tasks", { projectId: projectB.projectId, title: "cross-project" }],
      ["POST", "/api/tasks", { projectId: projectB.slug, title: "cross-project by slug" }],
      ["GET", `/api/projects/${projectB.projectId}`, undefined],
      ["GET", `/api/projects/${projectB.slug}/config`, undefined],
      ["GET", `/api/projects/${projectB.projectId}/preview/main`, undefined],
      ["GET", `/api/events?projectId=${projectB.projectId}`, undefined],
      ["GET", `/api/events?taskId=${taskB.id}`, undefined],
    ] as const) {
      const res = await app.request(url, {
        method,
        headers: bearer(scopedWriter.rawToken),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(res.status, 403, `${method} ${url} with a token scoped to another project`);
    }
    assert.equal(
      (await app.request(`/api/projects/${projectA.slug}/config`, { headers: bearer(scopedWriter.rawToken) })).status,
      200,
    );

    // In-scope writes still work for the scoped token.
    const created = await app.request("/api/tasks", {
      method: "POST",
      headers: bearer(scopedWriter.rawToken),
      body: JSON.stringify({ projectId: projectA.projectId, title: "created by token", description: "" }),
    });
    assert.equal(created.status, 201, await created.clone().text());
  });

  it("filters the org-wide SSE stream to a project-scoped token's projects", async () => {
    const { app, bus, tokenStore } = setupApp();
    const { orgId, projectA, projectB } = await seedOrg("sse");
    const scoped = await tokenStore.createToken(orgId, {
      name: "alpha-reader",
      role: "read",
      projectIds: [projectA.projectId],
    });

    const controller = new AbortController();
    const res = await app.request("/api/events", { headers: bearer(scoped.rawToken), signal: controller.signal });
    assert.equal(res.status, 200);
    assert.ok(res.body);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (needle: string): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (!buffer.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${needle}; got: ${buffer}`);
        const { value, done } = await reader.read();
        if (done) throw new Error(`Stream ended before ${needle}`);
        buffer += decoder.decode(value, { stream: true });
      }
    };
    await readUntil("event: ready");

    const message = (projectId: string, line: string): SseMessage => ({
      kind: "agent_output",
      orgId,
      projectId,
      taskId: randomUUID(),
      agentRunId: null,
      testRunId: null,
      line,
      at: new Date().toISOString(),
    });
    await bus.publish(message(projectB.projectId, "secret-line-from-beta"));
    await bus.publish(message(projectA.projectId, "visible-line-from-alpha"));
    await readUntil("visible-line-from-alpha");
    assert.ok(!buffer.includes("secret-line-from-beta"), "out-of-scope project event leaked to scoped token");

    controller.abort();
    await reader.cancel().catch(() => undefined);
  });

  it("rejects token auth on browser-only actions, including admin and project-scoped admin tokens", async () => {
    const { app, tokenStore } = setupApp();
    const { orgId, owner, projectA, projectB } = await seedOrg("browseronly");
    const member = await seedUser(orgId, "member", "victim");
    const taskA = await createTaskAsBrowser(app, owner.cookie, projectA.projectId, "Needs approval");
    const target = await tokenStore.createToken(orgId, { name: "target", role: "read" });

    const admin = await tokenStore.createToken(orgId, { name: "org-admin-token", role: "admin" });
    const scopedAdmin = await tokenStore.createToken(orgId, {
      name: "alpha-admin-token",
      role: "admin",
      projectIds: [projectA.projectId],
    });

    const browserOnly: ReadonlyArray<readonly [string, string, unknown]> = [
      ["POST", `/api/tasks/${taskA.id}/approvals/${randomUUID()}/decide`, { decision: "APPROVED" }],
      ["POST", `/api/tasks/${taskA.id}/human-review`, { decision: "APPROVED" }],
      ["PUT", `/api/projects/${projectA.projectId}/secrets/API_KEY`, { value: "s3cret-value" }],
      ["DELETE", `/api/projects/${projectA.projectId}/secrets/API_KEY`, undefined],
      ["PATCH", `/api/projects/${projectA.projectId}`, { secrets: { API_KEY: "s3cret-value" } }],
      ["PUT", `/api/orgs/${orgId}/secrets/API_KEY`, { value: "s3cret-value" }],
      ["DELETE", `/api/orgs/${orgId}/secrets/API_KEY`, undefined],
      ["GET", `/api/orgs/${orgId}/secrets`, undefined],
      ["GET", "/api/mcp-tokens", undefined],
      ["POST", "/api/mcp-tokens", { name: "escalated", role: "admin" }],
      ["POST", `/api/mcp-tokens/${target.token.id}/revoke`, {}],
      ["DELETE", `/api/mcp-tokens/${target.token.id}`, undefined],
      ["GET", "/api/orgs", undefined],
      ["POST", "/api/orgs", { name: "Token Made Org" }],
      ["GET", `/api/orgs/${orgId}`, undefined],
      ["PATCH", `/api/orgs/${orgId}`, { name: "Renamed By Token" }],
      ["DELETE", `/api/orgs/${orgId}`, undefined],
      ["GET", `/api/orgs/${orgId}/members`, undefined],
      ["PATCH", `/api/orgs/${orgId}/members/${member.userId}`, { role: "owner" }],
      ["DELETE", `/api/orgs/${orgId}/members/${member.userId}`, undefined],
      ["GET", `/api/orgs/${orgId}/invitations`, undefined],
      ["POST", `/api/orgs/${orgId}/invitations`, { role: "admin", expiresInDays: 7 }],
      ["DELETE", `/api/orgs/${orgId}/invitations/${randomUUID()}`, undefined],
      ["GET", `/api/orgs/${orgId}/github-installations`, undefined],
      ["DELETE", `/api/orgs/${orgId}/github-installations/${randomUUID()}`, undefined],
      ["GET", "/api/oauth/grants", undefined],
      ["DELETE", `/api/oauth/grants/${randomUUID()}`, undefined],
      ["POST", "/api/oauth/authorize/approve", {}],
    ];

    for (const token of [admin, scopedAdmin]) {
      for (const [method, url, body] of browserOnly) {
        const res = await app.request(url, {
          method,
          headers: bearer(token.rawToken),
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        assert.equal(res.status, 403, `${method} ${url} with ${token.token.name}`);
      }
    }

    // Nothing above took effect.
    const state = await dbScope.system().query(async (tx) => ({
      org: (await tx.select().from(organizations).where(eq(organizations.id, orgId)))[0],
      memberRole: (
        await tx
          .select({ role: orgMembers.role })
          .from(orgMembers)
          .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, member.userId)))
      )[0]?.role,
      tokens: await tx.select().from(mcpTokens).where(eq(mcpTokens.orgId, orgId)),
    }));
    assert.ok(state.org);
    assert.equal(state.org.name, "Token Access Org browseronly");
    assert.equal(state.memberRole, "member");
    assert.equal(state.tokens.length, 3);
    assert.ok(state.tokens.every((t) => t.revokedAt === null));

    // A project-scoped admin token is not an org admin: org-wide and out-of-scope actions are denied.
    for (const [method, url, body] of [
      ["POST", "/api/projects", { name: "New", repository: { owner: "acme", repo: "new" } }],
      ["POST", "/api/projects/test-connection", {}],
      ["DELETE", `/api/projects/${projectB.projectId}`, undefined],
      ["PATCH", `/api/projects/${projectB.projectId}`, { name: "Hijacked" }],
      ["PATCH", `/api/projects/${projectB.projectId}/settings`, {}],
      ["POST", `/api/projects/${projectB.projectId}/archive`, undefined],
    ] as const) {
      const res = await app.request(url, {
        method,
        headers: bearer(scopedAdmin.rawToken),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(res.status, 403, `${method} ${url} with a project-scoped admin token`);
    }

    // ...but it can administer the project it is scoped to.
    const rename = await app.request(`/api/projects/${projectA.projectId}/archive`, {
      method: "POST",
      headers: bearer(scopedAdmin.rawToken),
    });
    assert.equal(rename.status, 200, await rename.clone().text());
  });

  it("denies token auth by default on routes that never opted in (fail-closed middleware)", async () => {
    const { orgId, projectA } = await seedOrg("backstop");
    const tokenStore = new DbMcpTokenStore(dbScope);
    const unrestricted = await tokenStore.createToken(orgId, { name: "unrestricted", role: "admin" });
    const scoped = await tokenStore.createToken(orgId, {
      name: "scoped",
      role: "admin",
      projectIds: [projectA.projectId],
    });

    const app = new Hono();
    app.onError((err, c) =>
      err instanceof HttpError ? c.json({ error: err.message }, err.status as 403) : c.json({ error: "boom" }, 500),
    );
    app.use("*", createAuthMiddleware({ dbScope, vault: defaultTenantVault, authMode: "required", controlPlaneUrl, tokenStore }));
    let sideEffects = 0;
    // A future route whose author forgot every auth helper.
    app.get("/forgot-everything", (c) => c.json({ secret: "leak" }));
    // A future route using the default helper.
    app.post("/default-helper", (c) => {
      getAuth(c);
      sideEffects += 1;
      return c.json({ ok: true });
    });
    // Declares a token role but never consults the project scope.
    app.get("/role-only", (c) => {
      getApiAuth(c, "read");
      return c.json({ secret: "org-wide data" });
    });
    // Declares a role and consults the scope.
    app.get("/scoped", (c) => {
      const auth = getApiAuth(c, "read");
      return c.json({ scope: tokenProjectScope(auth) });
    });

    for (const token of [unrestricted, scoped]) {
      const forgot = await app.request("/forgot-everything", { headers: bearer(token.rawToken) });
      assert.equal(forgot.status, 403);
      assert.ok(!(await forgot.text()).includes("leak"));
      assert.equal((await app.request("/default-helper", { method: "POST", headers: bearer(token.rawToken) })).status, 403);
    }
    assert.equal(sideEffects, 0);

    assert.equal((await app.request("/role-only", { headers: bearer(unrestricted.rawToken) })).status, 200);
    const roleOnlyScoped = await app.request("/role-only", { headers: bearer(scoped.rawToken) });
    assert.equal(roleOnlyScoped.status, 403);
    assert.ok(!(await roleOnlyScoped.text()).includes("org-wide data"));

    const scopedOk = await app.request("/scoped", { headers: bearer(scoped.rawToken) });
    assert.equal(scopedOk.status, 200);
    assert.deepEqual(await scopedOk.json(), { scope: [projectA.projectId] });
  });

  it("requires org admin for project secret mutations and project deletion, but not for config updates", async () => {
    const { app } = setupApp();
    const { orgId, owner, projectA } = await seedOrg("roles");
    const member = await seedUser(orgId, "member", "member");
    const admin = await seedUser(orgId, "admin", "admin");
    const base = `/api/projects/${projectA.projectId}`;

    const memberPut = await app.request(`${base}/secrets/API_KEY`, {
      method: "PUT",
      headers: browser(member.cookie),
      body: JSON.stringify({ value: "member-value-1234" }),
    });
    assert.equal(memberPut.status, 403);

    const adminPut = await app.request(`${base}/secrets/API_KEY`, {
      method: "PUT",
      headers: browser(admin.cookie),
      body: JSON.stringify({ value: "admin-value-1234" }),
    });
    assert.equal(adminPut.status, 200, await adminPut.clone().text());

    const memberSecretsViaPatch = await app.request(base, {
      method: "PATCH",
      headers: browser(member.cookie),
      body: JSON.stringify({ secrets: { API_KEY: "overwritten-by-member" } }),
    });
    assert.equal(memberSecretsViaPatch.status, 403);

    const memberDeleteSecret = await app.request(`${base}/secrets/API_KEY`, {
      method: "DELETE",
      headers: browser(member.cookie),
    });
    assert.equal(memberDeleteSecret.status, 403);

    const memberDeleteProject = await app.request(base, { method: "DELETE", headers: browser(member.cookie) });
    assert.equal(memberDeleteProject.status, 403);

    // Members may still edit non-secret project configuration.
    const memberRename = await app.request(base, {
      method: "PATCH",
      headers: browser(member.cookie),
      body: JSON.stringify({ name: "Renamed by member" }),
    });
    assert.equal(memberRename.status, 200, await memberRename.clone().text());

    const adminDeleteSecret = await app.request(`${base}/secrets/API_KEY`, {
      method: "DELETE",
      headers: browser(admin.cookie),
    });
    assert.equal(adminDeleteSecret.status, 200);

    const ownerDeleteProject = await app.request(base, { method: "DELETE", headers: browser(owner.cookie) });
    assert.equal(ownerDeleteProject.status, 200, await ownerDeleteProject.clone().text());
  });

  it("stops static tokens from authenticating once their creator is removed or demoted", async () => {
    const { app } = setupApp();
    const { orgId, owner, projectA } = await seedOrg("creator");
    const member = await seedUser(orgId, "member", "leaver");
    const admin = await seedUser(orgId, "admin", "demoted");

    const createToken = async (cookie: string, body: Record<string, unknown>) => {
      const res = await app.request("/api/mcp-tokens", {
        method: "POST",
        headers: browser(cookie),
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 201, await res.clone().text());
      return (await res.json()) as { token: McpTokenDto; rawToken: string };
    };
    const probe = async (rawToken: string) =>
      (await app.request("/api/tasks", { headers: bearer(rawToken) })).status;

    const memberToken = await createToken(member.cookie, {
      name: "member-scoped",
      role: "write",
      projectIds: [projectA.projectId],
    });
    const adminUnrestricted = await createToken(admin.cookie, { name: "admin-unrestricted", role: "write" });
    const adminScoped = await createToken(admin.cookie, {
      name: "admin-scoped",
      role: "write",
      projectIds: [projectA.projectId],
    });

    const [stored] = await dbScope
      .system()
      .query((tx) => tx.select().from(mcpTokens).where(eq(mcpTokens.id, memberToken.token.id)));
    assert.equal(stored?.createdByUserId, member.userId);

    assert.equal(await probe(memberToken.rawToken), 200);
    assert.equal(await probe(adminUnrestricted.rawToken), 200);
    assert.equal(await probe(adminScoped.rawToken), 200);

    // Demotion: the unrestricted token exceeds what a member may hold and is revoked; the scoped one survives.
    const demote = await app.request(`/api/orgs/${orgId}/members/${admin.userId}`, {
      method: "PATCH",
      headers: browser(owner.cookie),
      body: JSON.stringify({ role: "member" }),
    });
    assert.equal(demote.status, 200, await demote.clone().text());
    assert.equal(await probe(adminUnrestricted.rawToken), 401);
    assert.equal(await probe(adminScoped.rawToken), 200);

    // Removal: every token the member issued is revoked.
    const remove = await app.request(`/api/orgs/${orgId}/members/${member.userId}`, {
      method: "DELETE",
      headers: browser(owner.cookie),
    });
    assert.equal(remove.status, 200, await remove.clone().text());
    assert.equal(await probe(memberToken.rawToken), 401);

    const rows = await dbScope.system().query((tx) => tx.select().from(mcpTokens).where(eq(mcpTokens.orgId, orgId)));
    const revoked = new Map(rows.map((row) => [row.id, row.revokedAt !== null]));
    assert.equal(revoked.get(memberToken.token.id), true);
    assert.equal(revoked.get(adminUnrestricted.token.id), true);
    assert.equal(revoked.get(adminScoped.token.id), false);

    // Even without the route's revocation (e.g. membership row deleted elsewhere), authentication
    // re-checks the creator's membership on every request.
    await dbScope
      .system()
      .transaction((tx) =>
        tx.delete(orgMembers).where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, admin.userId))),
      );
    assert.equal(await probe(adminScoped.rawToken), 401);
  });

  it("caps sliding session expiry at an absolute lifetime from creation", async () => {
    const { orgId } = await seedOrg("sessioncap");
    const user = await seedUser(orgId, "member", "longlived");
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const { rawToken } = await createSession(dbScope, {
      userId: user.userId,
      activeOrgId: orgId,
      ttlDays: 14,
      now: createdAt,
    });
    const at = (days: number, extraMs = 0) => new Date(createdAt.getTime() + days * DAY_MS + extraMs);
    const absolute = at(SESSION_ABSOLUTE_MAX_DAYS).getTime();

    const day10 = await resolveSession(dbScope, rawToken, { ttlDays: 14, now: at(10) });
    assert.ok(day10);
    assert.equal(day10.session.expiresAt.getTime(), at(24).getTime());

    // Sliding renewal would reach day 34; it is clamped to the absolute cap.
    const day20 = await resolveSession(dbScope, rawToken, { ttlDays: 14, now: at(20) });
    assert.ok(day20);
    assert.equal(day20.session.expiresAt.getTime(), absolute);

    const day29 = await resolveSession(dbScope, rawToken, { ttlDays: 14, now: at(29) });
    assert.ok(day29);
    assert.equal(day29.session.expiresAt.getTime(), absolute);

    assert.equal(await resolveSession(dbScope, rawToken, { ttlDays: 14, now: at(SESSION_ABSOLUTE_MAX_DAYS, 1) }), null);

    // A stored expiry beyond the cap (e.g. a row written before the cap existed) is not honoured either.
    await dbScope
      .system()
      .transaction((tx) =>
        tx
          .update(sessions)
          .set({ expiresAt: at(90) })
          .where(eq(sessions.tokenHash, hashToken(rawToken))),
      );
    assert.equal(await resolveSession(dbScope, rawToken, { ttlDays: 14, now: at(31) }), null);
  });

  it("signs the user out everywhere via POST /api/auth/logout-all", async () => {
    const { app } = setupApp();
    const { orgId } = await seedOrg("logoutall");
    const user = await seedUser(orgId, "member", "multi");
    const other = await seedUser(orgId, "member", "bystander");
    const { rawToken: second } = await createSession(dbScope, { userId: user.userId, activeOrgId: orgId, ttlDays: 7 });
    const secondCookie = `${cookieName}=${second}`;

    assert.equal((await app.request("/api/auth/me", { headers: { cookie: user.cookie } })).status, 200);
    assert.equal((await app.request("/api/auth/me", { headers: { cookie: secondCookie } })).status, 200);

    assert.equal((await app.request("/api/auth/logout-all", { method: "POST" })).status, 401);

    const res = await app.request("/api/auth/logout-all", { method: "POST", headers: browser(user.cookie) });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("set-cookie") ?? "", /Max-Age=0/);

    assert.equal((await app.request("/api/auth/me", { headers: { cookie: user.cookie } })).status, 401);
    assert.equal((await app.request("/api/auth/me", { headers: { cookie: secondCookie } })).status, 401);
    assert.equal((await app.request("/api/auth/me", { headers: { cookie: other.cookie } })).status, 200);
  });
});
