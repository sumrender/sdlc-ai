import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { ProjectConfigV3Schema, type ProjectSettings, type TaskSummary } from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { createSession, sessionCookieName } from "../auth/session.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { orgMembers, organizations, testRuns, users } from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { EventBus } from "../events/bus.js";
import { mintRunTokenForStage } from "../execution/run-tokens.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { DbMcpTokenStore } from "../mcp/tokens.js";
import { createDeps } from "../pipeline/deps.js";
import { WorkflowService } from "../pipeline/workflow.js";
import { createRunLivenessProbe } from "../security/run-liveness.js";
import { createApp, rateLimitGroupForPath, type CreateAppOptions } from "./app.js";
import { GITHUB_WEBHOOK_MAX_BODY_BYTES } from "./github-app.js";

const CONTROL_PLANE_URL = "https://app.example.com";
const SESSION_COOKIE = sessionCookieName(CONTROL_PLANE_URL);
const RUN_TOKEN_SECRET = "app-hardening-test-secret-32-bytes!";
const MIB = 1024 * 1024;

describe("API hardening: body caps, rate limits, readiness, run-token liveness", () => {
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
    await closeDb().catch(() => undefined);
  });

  function buildApp(options: Partial<CreateAppOptions> = {}) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-app-test-"));
    tempDirs.push(tempDir);
    const executionPlane = new FakeExecutionPlane({ stepDelayMs: 20 });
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
      bus: new EventBus(dbScope),
      executionPlane,
      artifacts: new LocalFsArtifactStore(tempDir),
      registry,
      runTokenSecret: RUN_TOKEN_SECRET,
    });
    const workflow = new WorkflowService(deps, { controlPlanePublicUrl: CONTROL_PLANE_URL });
    return createApp(workflow, {
      controlPlaneUrl: CONTROL_PLANE_URL,
      mcpTokenStore: new DbMcpTokenStore(dbScope),
      authMode: "required",
      allowPlatformLlmFallback: false,
      ...options,
    });
  }

  async function seedTenant(label: string) {
    const orgId = randomUUID();
    const userId = randomUUID();
    const dek = await defaultTenantVault.generateWrappedDek();
    await dbScope.system().transaction(async (tx) => {
      await tx.insert(users).values({
        id: userId,
        githubId: `apph-gh-${userId}`,
        githubLogin: `apph-${label}-${userId.slice(0, 5)}`,
        name: `User ${label}`,
      });
      await tx.insert(organizations).values({
        id: orgId,
        slug: `apph-${label}-${orgId.slice(0, 6)}`,
        name: `Org ${label}`,
        encryptedDek: dek.encryptedDek,
        dekVersion: dek.dekVersion,
        maxConcurrentTasks: 10,
      });
      await tx.insert(orgMembers).values({ orgId, userId, role: "owner" });
    });
    createdOrgIds.push(orgId);
    createdUserIds.push(userId);
    const { rawToken } = await createSession(dbScope, { userId, activeOrgId: orgId, ttlDays: 7 });
    return { orgId, userId, cookieHeader: `${SESSION_COOKIE}=${encodeURIComponent(rawToken)}` };
  }

  it("applies a 1 MiB default body cap to /api, /mcp and OAuth endpoints before auth or parsing", async () => {
    const app = buildApp();
    const oversized = "x".repeat(MIB + 1);

    for (const target of ["/api/projects", "/api/tasks", "/mcp", "/api/mcp", "/api/oauth/register", "/oauth/token"]) {
      const declared = await app.request(target, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(oversized.length) },
        body: oversized,
      });
      assert.equal(declared.status, 413, `${target} must reject an oversized declared body`);
      assert.equal(((await declared.json()) as { code?: string }).code, "PAYLOAD_TOO_LARGE");
    }

    // No Content-Length (chunked): enforced while streaming.
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > 2 * MIB) {
          controller.close();
          return;
        }
        sent += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024).fill(97));
      },
    });
    const chunked = await app.request(
      new Request("http://localhost/api/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    assert.equal(chunked.status, 413);
    assert.ok(sent <= MIB + 128 * 1024, "stops reading shortly after the cap is crossed");

    // A small body still reaches the handler (which rejects it on its own terms, not with 413).
    const small = await app.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.notEqual(small.status, 413);

    const customCap = buildApp({ maxRequestBodyBytes: 2048 });
    const overCustom = await customCap.request("/api/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "p".repeat(4096) }),
    });
    assert.equal(overCustom.status, 413);
  });

  it("caps the unauthenticated GitHub webhook body before the HMAC check", async () => {
    const app = buildApp();
    const tooBig = new Uint8Array(GITHUB_WEBHOOK_MAX_BODY_BYTES + 1);
    for (const target of ["/api/github/webhooks", "/github/webhooks"]) {
      const res = await app.request(target, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(tooBig.byteLength),
          "x-hub-signature-256": `sha256=${createHmac("sha256", "wrong").update("x").digest("hex")}`,
        },
        body: tooBig,
      });
      assert.equal(res.status, 413);
    }

    // Larger than the 1 MiB default but within the webhook cap: reaches signature verification.
    const medium = await app.request("/api/github/webhooks", {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=deadbeef" },
      body: new Uint8Array(2 * MIB),
    });
    assert.equal(medium.status, 401);
  });

  it("rate limits unauthenticated auth/OAuth/webhook endpoints per client IP with 429 + Retry-After", async () => {
    const app = buildApp({
      rateLimit: { windowMs: 60_000, authMax: 3, webhookMax: 2, mcpMax: 4, apiMax: 6, trustedProxyHops: 1 },
    });
    const from = (ip: string, spoof = "10.9.8.7") => ({ "x-forwarded-for": `${spoof}, ${ip}` });
    const drain = async (res: Response) => {
      await res.body?.cancel().catch(() => undefined);
      return res;
    };

    // Auth group shares one budget across login start/callback and OAuth register/token/revoke.
    const authCalls: Array<() => Promise<Response>> = [
      () => app.request("/api/auth/github", { headers: from("198.51.100.1") }),
      () => app.request("/api/auth/github/callback?code=x&state=y", { headers: from("198.51.100.1", "1.2.3.4") }),
      () =>
        app.request("/api/oauth/token", {
          method: "POST",
          headers: { ...from("198.51.100.1", "5.6.7.8"), "content-type": "application/x-www-form-urlencoded" },
          body: "grant_type=authorization_code",
        }),
    ];
    for (const call of authCalls) {
      assert.notEqual((await drain(await call())).status, 429);
    }
    for (const target of ["/api/oauth/register", "/oauth/revoke", "/api/oauth/token"]) {
      const blocked = await app.request(target, {
        method: "POST",
        headers: { ...from("198.51.100.1", "9.9.9.9"), "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(blocked.status, 429, `${target} must be throttled once the auth budget is spent`);
      assert.deepEqual(await blocked.json(), { error: "Too many requests", code: "RATE_LIMITED" });
      const retryAfter = Number(blocked.headers.get("retry-after"));
      assert.ok(retryAfter >= 1 && retryAfter <= 60, `Retry-After was ${blocked.headers.get("retry-after")}`);
    }
    assert.equal((await drain(await app.request("/api/auth/github", { headers: from("198.51.100.1") }))).status, 429);

    // Another client is unaffected.
    assert.notEqual((await drain(await app.request("/api/auth/github", { headers: from("198.51.100.2") }))).status, 429);

    // Webhook budget.
    const hook = () =>
      app.request("/api/github/webhooks", {
        method: "POST",
        headers: { ...from("192.0.2.10"), "content-type": "application/json" },
        body: "{}",
      });
    assert.equal((await hook()).status, 401);
    assert.equal((await hook()).status, 401);
    assert.equal((await hook()).status, 429);

    // /mcp and general /api have their own, looser budgets.
    const mcpStatuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      mcpStatuses.push((await drain(await app.request("/mcp", { method: "POST", headers: from("192.0.2.20"), body: "{}" }))).status);
    }
    assert.equal(mcpStatuses.filter((s) => s === 429).length, 1);
    assert.equal(mcpStatuses[4], 429);

    const apiStatuses: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      apiStatuses.push((await drain(await app.request("/api/projects", { headers: from("192.0.2.30") }))).status);
    }
    assert.deepEqual(apiStatuses.slice(0, 6), [401, 401, 401, 401, 401, 401]);
    assert.equal(apiStatuses[6], 429);

    // Health checks are never throttled.
    for (let i = 0; i < 20; i += 1) {
      assert.equal((await app.request("/api/health", { headers: from("192.0.2.30") })).status, 200);
    }

    // Disabled => no limiting at all.
    const unlimited = buildApp({ rateLimit: false });
    for (let i = 0; i < 10; i += 1) {
      assert.notEqual(
        (await drain(await unlimited.request("/api/auth/github", { headers: from("198.51.100.1") }))).status,
        429,
      );
    }
  });

  it("maps paths to rate-limit groups", () => {
    assert.equal(rateLimitGroupForPath("/api/auth/github"), "auth");
    assert.equal(rateLimitGroupForPath("/auth/github/callback"), "auth");
    assert.equal(rateLimitGroupForPath("/api/oauth/register"), "auth");
    assert.equal(rateLimitGroupForPath("/oauth/token"), "auth");
    assert.equal(rateLimitGroupForPath("/api/oauth/revoke"), "auth");
    assert.equal(rateLimitGroupForPath("/api/github/webhooks"), "webhook");
    assert.equal(rateLimitGroupForPath("/mcp"), "mcp");
    assert.equal(rateLimitGroupForPath("/api/mcp/anything"), "mcp");
    assert.equal(rateLimitGroupForPath("/api/tasks"), "api");
    assert.equal(rateLimitGroupForPath("/api/auth/me"), "api");
    assert.equal(rateLimitGroupForPath("/.well-known/oauth-authorization-server"), "api");
    assert.equal(rateLimitGroupForPath("/api/health"), null);
    assert.equal(rateLimitGroupForPath("/api/health/ready"), null);
    assert.equal(rateLimitGroupForPath("/internal/runs/x/logs"), null);
  });

  it("keeps /api/health dependency-free and exposes a DB-backed /api/health/ready that leaks no details", async () => {
    const app = buildApp();
    const ready = await app.request("/api/health/ready");
    assert.equal(ready.status, 200);
    assert.equal(((await ready.json()) as { ok: boolean }).ok, true);

    let probes = 0;
    const down = buildApp({
      readinessCheck: async () => {
        probes += 1;
        throw new Error("connect ECONNREFUSED 10.0.3.17:5432 (password=hunter2)");
      },
    });
    const live = await down.request("/api/health");
    assert.equal(live.status, 200, "liveness must not depend on the database");
    assert.equal(probes, 0);

    const notReady = await down.request("/health/ready");
    assert.equal(notReady.status, 503);
    const text = await notReady.text();
    assert.deepEqual(JSON.parse(text), { ok: false });
    assert.ok(!text.includes("ECONNREFUSED") && !text.includes("hunter2") && !text.includes("10.0.3.17"));
    assert.equal(probes, 1);
  });

  it("binds run tokens to run liveness end-to-end (DB-backed probe)", async () => {
    const app = buildApp();
    const tenant = await seedTenant("live");
    const headers = { "content-type": "application/json", cookie: tenant.cookieHeader, origin: CONTROL_PLANE_URL };

    const projRes = await app.request("/api/projects", {
      method: "POST",
      headers,
      body: JSON.stringify({
        slug: "live-proj",
        name: "live-proj",
        repository: { owner: "acme", repo: "live-proj", defaultBranch: "main" },
        config: ProjectConfigV3Schema.parse({
          version: 3,
          components: [{ id: "app", name: "App" }],
          pipeline: [
            { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false },
            { id: "development", name: "Development", kind: "DEVELOPMENT" },
            { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
          ],
        }),
      }),
    });
    assert.equal(projRes.status, 201);
    const project = ((await projRes.json()) as ProjectSettings).project;
    const taskRes = await app.request("/api/tasks", {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: project.id, title: "Liveness", description: "desc" }),
    });
    assert.equal(taskRes.status, 201);
    const task = (await taskRes.json()) as TaskSummary;

    const activeRunId = randomUUID();
    const recentlyEndedRunId = randomUUID();
    const longEndedRunId = randomUUID();
    await dbScope.forOrg(tenant.orgId).transaction(async (tx) => {
      await tx.insert(testRuns).values([
        { id: activeRunId, orgId: tenant.orgId, taskId: task.id, stageId: "development", stageVisit: 1, status: "RUNNING" },
        {
          id: recentlyEndedRunId,
          orgId: tenant.orgId,
          taskId: task.id,
          stageId: "development",
          stageVisit: 2,
          status: "CANCELLED",
          completedAt: new Date(Date.now() - 5_000),
        },
        {
          id: longEndedRunId,
          orgId: tenant.orgId,
          taskId: task.id,
          stageId: "development",
          stageVisit: 3,
          status: "COMPLETED",
          completedAt: new Date(Date.now() - 10 * 60_000),
        },
      ]);
    });

    const probe = createRunLivenessProbe(dbScope, { cacheTtlMs: 0 });
    assert.deepEqual(await probe(activeRunId), { state: "active" });
    assert.equal((await probe(recentlyEndedRunId)).state, "ended");
    assert.equal((await probe(longEndedRunId)).state, "ended");
    assert.deepEqual(await probe(randomUUID()), { state: "unknown" });
    assert.deepEqual(await probe("not-a-uuid"), { state: "unknown" });

    const tokenFor = (runId: string) =>
      mintRunTokenForStage(
        {
          orgId: tenant.orgId,
          runId,
          taskId: task.id,
          projectId: project.id,
          stageId: "development",
          stageKind: "DEVELOPMENT",
          allowedBranch: "task/1-live",
        },
        RUN_TOKEN_SECRET,
      );
    const llm = (runId: string) =>
      app.request("/internal/proxy/llm/opencode/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${tokenFor(runId)}`, "content-type": "application/json" },
        body: "{}",
      });
    const spec = (runId: string) =>
      app.request(`/internal/runs/${runId}/spec`, { headers: { authorization: `Bearer ${tokenFor(runId)}` } });
    const upload = (runId: string) =>
      app.request(`/internal/runs/${runId}/artifacts`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokenFor(runId)}`,
          "content-type": "text/plain",
          "x-artifact-type": "LOG",
          "x-artifact-name": "final.log",
        },
        body: "final",
      });

    // Active run: passes the liveness gate (404 = provider not configured, i.e. the request got past auth).
    assert.equal((await llm(activeRunId)).status, 404);
    assert.equal((await upload(activeRunId)).status, 201);

    // Finished runs: unexpired tokens are refused for spec and LLM...
    for (const runId of [recentlyEndedRunId, longEndedRunId]) {
      const res = await llm(runId);
      assert.equal(res.status, 403);
      assert.deepEqual(await res.json(), { error: "Run is not active", code: "RUN_NOT_ACTIVE" });
      assert.equal((await spec(runId)).status, 403);
    }
    // ...while a final artifact upload is accepted only inside the grace window.
    assert.equal((await upload(recentlyEndedRunId)).status, 201);
    assert.equal((await upload(longEndedRunId)).status, 403);
  });
});
