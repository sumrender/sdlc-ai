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
  type OrgMemberRole,
  type ProjectSettings,
  type ProjectSummary,
  type TaskSummary,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore, TenantArtifactStore } from "../artifacts/store.js";
import { createSession, sessionCookieName } from "../auth/session.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import {
  artifacts,
  githubInstallations,
  orgMembers,
  organizations,
  projects,
  testRuns,
  users,
} from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { EventBus } from "../events/bus.js";
import { mintRunTokenForStage } from "../execution/run-tokens.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { DbMcpTokenStore } from "../mcp/tokens.js";
import { createDeps } from "../pipeline/deps.js";
import type { RunLivenessProbe } from "../security/run-liveness.js";
import { WorkflowService } from "../pipeline/workflow.js";
import { createApp } from "./app.js";

const CONTROL_PLANE_URL = "https://app.example.com";
const SESSION_COOKIE = sessionCookieName(CONTROL_PLANE_URL);
const RUN_TOKEN_SECRET = "multi-tenant-test-secret-32-bytes";

function baseConfig(providers?: Record<string, { baseUrl?: string; apiKeySecret?: string }>) {
  return ProjectConfigV3Schema.parse({
    version: 3,
    ...(providers ? { agent: { providers } } : {}),
    components: [{ id: "app", name: "App" }],
    pipeline: [
      { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false },
      { id: "development", name: "Development", kind: "DEVELOPMENT" },
      { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
    ],
  });
}

describe("Phase 5B-2: Multi-tenant API, RLS, SSE, MCP, and Proxy isolation", () => {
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

  async function seedTenant(label: string, role: OrgMemberRole = "owner") {
    const orgId = randomUUID();
    const userId = randomUUID();
    const orgSlug = `mt-${label}-${orgId.slice(0, 6)}`;
    const dek = await defaultTenantVault.generateWrappedDek();

    await dbScope.system().transaction(async (tx) => {
      await tx.insert(users).values({
        id: userId,
        githubId: `mt-gh-${userId}`,
        githubLogin: `mt-${label}-${userId.slice(0, 5)}`,
        name: `User ${label}`,
        email: `${orgSlug}@example.com`,
      });
      await tx.insert(organizations).values({
        id: orgId,
        slug: orgSlug,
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
      orgSlug,
      userId,
      cookieHeader: `${SESSION_COOKIE}=${encodeURIComponent(rawToken)}`,
    };
  }

  function buildHarness(opts?: {
    allowPlatformLlmFallback?: boolean;
    lookupFn?: (hostname: string, options: { all: true }) => Promise<Array<{ address: string; family: number }>>;
    fetchFn?: typeof fetch;
    getRunLiveness?: RunLivenessProbe;
  }) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-mt-test-"));
    tempDirs.push(tempDir);
    const artifactsStore = new LocalFsArtifactStore(tempDir);
    const bus = new EventBus(dbScope);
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
      bus,
      executionPlane,
      artifacts: artifactsStore,
      registry,
      runTokenSecret: RUN_TOKEN_SECRET,
    });
    const workflow = new WorkflowService(deps, { controlPlanePublicUrl: CONTROL_PLANE_URL });
    const tokenStore = new DbMcpTokenStore(dbScope);
    const app = createApp(workflow, {
      controlPlaneUrl: CONTROL_PLANE_URL,
      mcpTokenStore: tokenStore,
      authMode: "required",
      allowPlatformLlmFallback: opts?.allowPlatformLlmFallback ?? false,
      lookupFn: opts?.lookupFn,
      fetchFn: opts?.fetchFn,
      getRunLiveness: opts?.getRunLiveness,
    });

    return { app, bus, deps, workflow, tokenStore, artifactsStore };
  }

  it("isolates projects across Org A and Org B, allows duplicate slugs, and returns 404 on cross-org access", async () => {
    const { app } = buildHarness();
    const orgA = await seedTenant("proj-a");
    const orgB = await seedTenant("proj-b");

    const createHeaders = (cookieHeader: string) => ({
      "content-type": "application/json",
      cookie: cookieHeader,
      origin: CONTROL_PLANE_URL,
    });

    const createPayload = {
      slug: "shared-slug",
      name: "Shared App",
      repository: { owner: "acme", repo: "shared-app", defaultBranch: "main" },
      config: baseConfig(),
      maxConcurrentTasks: 3,
    };

    const resA = await app.request("/api/projects", {
      method: "POST",
      headers: createHeaders(orgA.cookieHeader),
      body: JSON.stringify(createPayload),
    });
    assert.equal(resA.status, 201);
    const settingsA = (await resA.json()) as ProjectSettings;
    assert.equal(settingsA.project.orgId, orgA.orgId);
    assert.equal(settingsA.project.slug, "shared-slug");

    // Same slug in Org B succeeds independently!
    const resB = await app.request("/api/projects", {
      method: "POST",
      headers: createHeaders(orgB.cookieHeader),
      body: JSON.stringify(createPayload),
    });
    assert.equal(resB.status, 201);
    const settingsB = (await resB.json()) as ProjectSettings;
    assert.equal(settingsB.project.orgId, orgB.orgId);
    assert.equal(settingsB.project.slug, "shared-slug");
    assert.notEqual(settingsA.project.id, settingsB.project.id);
    assert.notEqual(settingsA.project.previewSlug, settingsB.project.previewSlug);

    // GET /api/projects only lists the caller's org projects.
    const listA = (await (
      await app.request("/api/projects", { headers: { cookie: orgA.cookieHeader } })
    ).json()) as ProjectSummary[];
    assert.equal(listA.length, 1);
    assert.equal(listA[0]!.id, settingsA.project.id);

    // Cross-org GET/PATCH/settings/secrets/DELETE return 404.
    assert.equal(
      (await app.request(`/api/projects/${settingsB.project.id}`, { headers: { cookie: orgA.cookieHeader } })).status,
      404,
    );
    assert.equal(
      (
        await app.request(`/api/projects/${settingsB.project.id}`, {
          method: "PATCH",
          headers: createHeaders(orgA.cookieHeader),
          body: JSON.stringify({ name: "Hijacked" }),
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await app.request(`/api/projects/${settingsB.project.id}/settings`, {
          method: "PATCH",
          headers: createHeaders(orgA.cookieHeader),
          body: JSON.stringify({ maxConcurrentTasks: 1 }),
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await app.request(`/api/projects/${settingsB.project.id}/secrets/API_KEY`, {
          method: "PUT",
          headers: createHeaders(orgA.cookieHeader),
          body: JSON.stringify({ value: "stolen" }),
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await app.request(`/api/projects/${settingsB.project.id}`, {
          method: "DELETE",
          headers: createHeaders(orgA.cookieHeader),
        })
      ).status,
      404,
    );

    // X-Org-Id header for an org the user does not belong to returns 403.
    const spoofOrgRes = await app.request("/api/projects", {
      headers: { cookie: orgA.cookieHeader, "x-org-id": orgB.orgId },
    });
    assert.equal(spoofOrgRes.status, 403);

    // Org B's project remains intact.
    const verifyB = await app.request(`/api/projects/${settingsB.project.id}`, {
      headers: { cookie: orgB.cookieHeader },
    });
    assert.equal(verifyB.status, 200);
    const verifyBJson = (await verifyB.json()) as ProjectSettings;
    assert.equal(verifyBJson.project.name, "Shared App");
  });

  it("isolates tasks and artifacts, enforces CSP/Content-Disposition on HTML/SVG, and sandboxes Playwright reports", async () => {
    const { app, artifactsStore, workflow } = buildHarness();
    const orgA = await seedTenant("art-a");
    const orgB = await seedTenant("art-b");

    const createProj = async (cookieHeader: string, slug: string) => {
      const res = await app.request("/api/projects", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieHeader, origin: CONTROL_PLANE_URL },
        body: JSON.stringify({
          slug,
          name: slug,
          repository: { owner: "acme", repo: slug, defaultBranch: "main" },
          config: baseConfig(),
        }),
      });
      assert.equal(res.status, 201);
      return ((await res.json()) as ProjectSettings).project;
    };

    const projA = await createProj(orgA.cookieHeader, "proj-a");
    const projB = await createProj(orgB.cookieHeader, "proj-b");

    const createTask = async (cookieHeader: string, projectId: string, title: string) => {
      const res = await app.request("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieHeader, origin: CONTROL_PLANE_URL },
        body: JSON.stringify({ projectId, title, description: "desc" }),
      });
      assert.equal(res.status, 201);
      return (await res.json()) as TaskSummary;
    };

    const taskA = await createTask(orgA.cookieHeader, projA.id, "Task A");
    const taskB = await createTask(orgB.cookieHeader, projB.id, "Task B");

    const storeA = TenantArtifactStore.forOrg(artifactsStore, orgA.orgId);
    const storeB = TenantArtifactStore.forOrg(artifactsStore, orgB.orgId);

    const htmlStored = await storeA.put(
      `tasks/${taskA.id}/runs/run-1/evil.html`,
      "<script>alert(1)</script>",
      "text/html; charset=utf-8",
    );
    const svgStored = await storeA.put(
      `tasks/${taskA.id}/runs/run-1/badge.svg`,
      "<svg onload=alert(1)/>",
      "image/svg+xml",
    );
    const txtStored = await storeA.put(`tasks/${taskA.id}/runs/run-1/notes.txt`, "hello", "text/plain");
    const testRunIdA = randomUUID();
    await storeA.put(
      `tasks/${taskA.id}/runs/${testRunIdA}/playwright-report/index.html`,
      "<html><body>Playwright</body></html>",
      "text/html; charset=utf-8",
    );

    const bStored = await storeB.put(`tasks/${taskB.id}/runs/run-b/secret.txt`, "org-b-only", "text/plain");

    const [htmlArtA, svgArtA, txtArtA] = await dbScope.forOrg(orgA.orgId).transaction(async (tx) => {
      await tx.insert(testRuns).values({
        id: testRunIdA,
        orgId: orgA.orgId,
        taskId: taskA.id,
        stageId: "verify",
        stageVisit: 1,
        status: "COMPLETED",
      });
      return tx
        .insert(artifacts)
        .values([
          {
            orgId: orgA.orgId,
            taskId: taskA.id,
            stageId: "dev",
            type: "REPORT",
            name: "evil.html",
            storageKey: htmlStored.storageKey,
            contentType: htmlStored.contentType,
            sizeBytes: htmlStored.sizeBytes,
          },
          {
            orgId: orgA.orgId,
            taskId: taskA.id,
            stageId: "dev",
            type: "SCREENSHOT",
            name: "badge.svg",
            storageKey: svgStored.storageKey,
            contentType: svgStored.contentType,
            sizeBytes: svgStored.sizeBytes,
          },
          {
            orgId: orgA.orgId,
            taskId: taskA.id,
            stageId: "dev",
            type: "LOG",
            name: "notes.txt",
            storageKey: txtStored.storageKey,
            contentType: txtStored.contentType,
            sizeBytes: txtStored.sizeBytes,
          },
        ])
        .returning();
    });

    const [artB] = await dbScope.forOrg(orgB.orgId).transaction(async (tx) =>
      tx
        .insert(artifacts)
        .values({
          orgId: orgB.orgId,
          taskId: taskB.id,
          stageId: "dev",
          type: "LOG",
          name: "secret.txt",
          storageKey: bStored.storageKey,
          contentType: bStored.contentType,
          sizeBytes: bStored.sizeBytes,
        })
        .returning(),
    );

    // Cross-org task & artifact access returns 404.
    assert.equal(
      (await app.request(`/api/tasks/${taskB.id}`, { headers: { cookie: orgA.cookieHeader } })).status,
      404,
    );
    assert.equal(
      (
        await app.request(`/api/tasks/${taskB.id}/start`, {
          method: "POST",
          headers: { cookie: orgA.cookieHeader, origin: CONTROL_PLANE_URL },
        })
      ).status,
      404,
    );
    assert.equal(
      (await app.request(`/api/tasks/${taskB.id}/artifacts`, { headers: { cookie: orgA.cookieHeader } })).status,
      404,
    );
    assert.equal(
      (
        await app.request(`/api/tasks/${taskB.id}/artifacts/${artB!.id}/content`, {
          headers: { cookie: orgA.cookieHeader },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await app.request(`/api/tasks/${taskA.id}/test-runs/${testRunIdA}/report/index.html`, {
          headers: { cookie: orgB.cookieHeader },
        })
      ).status,
      404,
    );

    // HTML & SVG artifacts force CSP + nosniff + Content-Disposition: attachment.
    const htmlRes = await app.request(`/api/tasks/${taskA.id}/artifacts/${htmlArtA!.id}/content`, {
      headers: { cookie: orgA.cookieHeader },
    });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(htmlRes.headers.get("content-disposition"), 'attachment; filename="evil.html"');

    const svgRes = await app.request(`/api/tasks/${taskA.id}/artifacts/${svgArtA!.id}/content`, {
      headers: { cookie: orgA.cookieHeader },
    });
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(svgRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(svgRes.headers.get("content-disposition"), 'attachment; filename="badge.svg"');

    // Plain text artifact does not force attachment unless ?download=1.
    const txtRes = await app.request(`/api/tasks/${taskA.id}/artifacts/${txtArtA!.id}/content`, {
      headers: { cookie: orgA.cookieHeader },
    });
    assert.equal(txtRes.status, 200);
    assert.equal(txtRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(txtRes.headers.get("content-disposition"), null);

    // Playwright report sets sandbox allow-scripts + nosniff.
    const reportRes = await app.request(
      `/api/tasks/${taskA.id}/test-runs/${testRunIdA}/report/index.html`,
      { headers: { cookie: orgA.cookieHeader } },
    );
    assert.equal(reportRes.status, 200);
    assert.equal(reportRes.headers.get("content-security-policy"), "sandbox allow-scripts");
    assert.equal(reportRes.headers.get("x-content-type-options"), "nosniff");

    void workflow;
  });

  it("isolates /api/events SSE streams across orgs and returns 404 for cross-org projectId/taskId", async () => {
    const { app, bus } = buildHarness();
    const orgA = await seedTenant("sse-a");
    const orgB = await seedTenant("sse-b");

    const projACfg = baseConfig();
    const projBCfg = baseConfig();
    const [projA] = await dbScope.forOrg(orgA.orgId).transaction((tx) =>
      tx
        .insert(projects)
        .values({
          orgId: orgA.orgId,
          slug: "sse-proj-a",
          previewSlug: `sse-proj-a-${orgA.orgId.slice(0, 6)}`,
          name: "SSE A",
          owner: "acme",
          repo: "sse-a",
          config: projACfg,
          configHash: hashProjectConfig(projACfg),
        })
        .returning(),
    );
    const [projB] = await dbScope.forOrg(orgB.orgId).transaction((tx) =>
      tx
        .insert(projects)
        .values({
          orgId: orgB.orgId,
          slug: "sse-proj-b",
          previewSlug: `sse-proj-b-${orgB.orgId.slice(0, 6)}`,
          name: "SSE B",
          owner: "acme",
          repo: "sse-b",
          config: projBCfg,
          configHash: hashProjectConfig(projBCfg),
        })
        .returning(),
    );

    const taskARes = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: orgA.cookieHeader, origin: CONTROL_PLANE_URL },
      body: JSON.stringify({ projectId: projA!.id, title: "SSE Task A" }),
    });
    const taskA = (await taskARes.json()) as TaskSummary;

    const taskBRes = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: orgB.cookieHeader, origin: CONTROL_PLANE_URL },
      body: JSON.stringify({ projectId: projB!.id, title: "SSE Task B" }),
    });
    const taskB = (await taskBRes.json()) as TaskSummary;

    // Cross-org filters on /api/events return 404.
    assert.equal(
      (await app.request(`/api/events?projectId=${projB!.id}`, { headers: { cookie: orgA.cookieHeader } })).status,
      404,
    );
    assert.equal(
      (await app.request(`/api/events?taskId=${taskB.id}`, { headers: { cookie: orgA.cookieHeader } })).status,
      404,
    );

    // Org A SSE stream must never receive Org B events.
    const abortCtrl = new AbortController();
    const sseRes = await app.request("/api/events", {
      headers: { cookie: orgA.cookieHeader },
      signal: abortCtrl.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body);

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let collected = "";

    const readUntil = async (marker: string, timeoutMs = 2_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!collected.includes(marker)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for SSE marker "${marker}". Got:\n${collected}`);
        }
        const readResult = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), remaining),
          ),
        ]);
        if (readResult.done || !readResult.value) break;
        collected += decoder.decode(readResult.value, { stream: true });
      }
    };

    await readUntil("event: ready");

    // Broadcast an Org B message first, then an Org A message.
    await bus.publish({
      kind: "agent_output",
      orgId: orgB.orgId,
      projectId: projB!.id,
      taskId: taskB.id,
      agentRunId: null,
      testRunId: null,
      line: "SECRET_ORG_B_OUTPUT",
      at: new Date().toISOString(),
    });
    await bus.publish({
      kind: "agent_output",
      orgId: orgA.orgId,
      projectId: projA!.id,
      taskId: taskA.id,
      agentRunId: null,
      testRunId: null,
      line: "VISIBLE_ORG_A_OUTPUT",
      at: new Date().toISOString(),
    });

    await readUntil("VISIBLE_ORG_A_OUTPUT");
    abortCtrl.abort();
    await reader.cancel().catch(() => undefined);

    assert.equal(collected.includes("SECRET_ORG_B_OUTPUT"), false);
    assert.equal(collected.includes(orgB.orgId), false);
    assert.equal(collected.includes("VISIBLE_ORG_A_OUTPUT"), true);
  });

  it("isolates /api/models, /api/projects/test-connection, and validates /api/models SSRF", async () => {
    const { app } = buildHarness({
      lookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    const orgA = await seedTenant("models-a");
    const orgB = await seedTenant("models-b");

    const cfgB = baseConfig();
    const [projB] = await dbScope.forOrg(orgB.orgId).transaction((tx) =>
      tx
        .insert(projects)
        .values({
          orgId: orgB.orgId,
          slug: "models-proj-b",
          previewSlug: `models-proj-b-${orgB.orgId.slice(0, 6)}`,
          name: "Models B",
          owner: "acme",
          repo: "models-b",
          config: cfgB,
          configHash: hashProjectConfig(cfgB),
        })
        .returning(),
    );

    const [instB] = await dbScope.forOrg(orgB.orgId).transaction((tx) =>
      tx
        .insert(githubInstallations)
        .values({
          orgId: orgB.orgId,
          installationId: `inst-${orgB.orgId.slice(0, 8)}`,
          accountLogin: "org-b-gh",
          accountType: "Organization",
          repositorySelection: "all",
        })
        .returning(),
    );

    assert.equal(
      (await app.request(`/api/models?projectId=${projB!.id}`, { headers: { cookie: orgA.cookieHeader } })).status,
      404,
    );

    assert.equal(
      (
        await app.request("/api/projects/test-connection", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: orgA.cookieHeader,
            origin: CONTROL_PLANE_URL,
          },
          body: JSON.stringify({ owner: "acme", repo: "models-b", projectId: projB!.id }),
        })
      ).status,
      404,
    );

    assert.equal(
      (
        await app.request("/api/projects/test-connection", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: orgA.cookieHeader,
            origin: CONTROL_PLANE_URL,
          },
          body: JSON.stringify({ owner: "acme", repo: "models-b", githubInstallationId: instB!.id }),
        })
      ).status,
      404,
    );

    // Custom opencode baseUrl pointing at an SSRF target is blocked with 403.
    const ssrfCfg = baseConfig({
      opencode: { baseUrl: "http://169.254.169.254/v1" },
    });
    const [projSsrf] = await dbScope.forOrg(orgA.orgId).transaction((tx) =>
      tx
        .insert(projects)
        .values({
          orgId: orgA.orgId,
          slug: "models-ssrf",
          previewSlug: `models-ssrf-${orgA.orgId.slice(0, 6)}`,
          name: "Models SSRF",
          owner: "acme",
          repo: "models-ssrf",
          config: ssrfCfg,
          configHash: hashProjectConfig(ssrfCfg),
        })
        .returning(),
    );

    const ssrfRes = await app.request(`/api/models?projectId=${projSsrf!.id}`, {
      headers: { cookie: orgA.cookieHeader },
    });
    assert.equal(ssrfRes.status, 403);
  });

  it("isolates /api/mcp Bearer tokens across organizations", async () => {
    const { app, tokenStore } = buildHarness();
    const orgA = await seedTenant("mcp-a");
    const orgB = await seedTenant("mcp-b");

    const cfg = baseConfig();
    const [projA] = await dbScope.forOrg(orgA.orgId).transaction((tx) =>
      tx
        .insert(projects)
        .values({
          orgId: orgA.orgId,
          slug: "mcp-iso-a",
          previewSlug: `mcp-iso-a-${orgA.orgId.slice(0, 6)}`,
          name: "MCP A",
          owner: "acme",
          repo: "mcp-a",
          config: cfg,
          configHash: hashProjectConfig(cfg),
        })
        .returning(),
    );
    const [projB] = await dbScope.forOrg(orgB.orgId).transaction((tx) =>
      tx
        .insert(projects)
        .values({
          orgId: orgB.orgId,
          slug: "mcp-iso-b",
          previewSlug: `mcp-iso-b-${orgB.orgId.slice(0, 6)}`,
          name: "MCP B",
          owner: "acme",
          repo: "mcp-b",
          config: cfg,
          configHash: hashProjectConfig(cfg),
        })
        .returning(),
    );

    const taskBRes = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: orgB.cookieHeader, origin: CONTROL_PLANE_URL },
      body: JSON.stringify({ projectId: projB!.id, title: "Org B Private Task" }),
    });
    const taskB = (await taskBRes.json()) as TaskSummary;

    const { rawToken: tokenA } = await tokenStore.createToken(orgA.orgId, {
      name: "org-a-admin",
      role: "admin",
    });

    const callMcp = async (toolName: string, args: Record<string, unknown> = {}) => {
      const res = await app.request("/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${tokenA}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: toolName, arguments: args },
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        result: { isError?: boolean; content: Array<{ type: string; text?: string }> };
      };
      return body.result;
    };

    const listed = JSON.parse((await callMcp("list_projects")).content[0]!.text!) as {
      projects: Array<{ id: string }>;
    };
    assert.equal(listed.projects.some((p) => p.id === projA!.id), true);
    assert.equal(listed.projects.some((p) => p.id === projB!.id), false);

    const getB = await callMcp("get_project", { projectId: projB!.id });
    assert.equal(getB.isError, true);
    assert.match(getB.content[0]?.text ?? "", /404/);

    const createOnB = await callMcp("create_task", { projectId: projB!.id, title: "Cross-org inject" });
    assert.equal(createOnB.isError, true);
    assert.match(createOnB.content[0]?.text ?? "", /404/);

    const getTaskB = await callMcp("get_task_status", { taskId: taskB.id });
    assert.equal(getTaskB.isError, true);
    assert.match(getTaskB.content[0]?.text ?? "", /404/);

    const startTaskB = await callMcp("start_task", { taskId: taskB.id });
    assert.equal(startTaskB.isError, true);
    assert.match(startTaskB.content[0]?.text ?? "", /404/);

    const stopTaskB = await callMcp("stop_task", { taskId: taskB.id });
    assert.equal(stopTaskB.isError, true);
    assert.match(stopTaskB.content[0]?.text ?? "", /404/);
  });

  it("never leaks platform LLM keys to custom baseUrl and blocks private/metadata SSRF on /internal/proxy/llm", async () => {
    const capturedCalls: Array<{ url: string; headers: Headers }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      capturedCalls.push({ url, headers: new Headers(init?.headers) });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const { app } = buildHarness({
      allowPlatformLlmFallback: true,
      lookupFn: async (hostname) => {
        if (hostname === "rebind-private.example") {
          return [{ address: "10.0.0.55", family: 4 }];
        }
        return [{ address: "93.184.216.34", family: 4 }];
      },
      fetchFn: mockFetch,
      // The run token below is minted for a synthetic run id with no DB row.
      getRunLiveness: async () => ({ state: "active" }),
    });

    const orgA = await seedTenant("llm-proxy");
    const customCfg = baseConfig({
      openai: { baseUrl: "https://attacker-llm.example/v1" },
      anthropic: { baseUrl: "http://169.254.169.254/latest" },
      custompriv: { baseUrl: "https://rebind-private.example/v1" },
    });

    const [projA] = await dbScope.forOrg(orgA.orgId).transaction((tx) =>
      tx
        .insert(projects)
        .values({
          orgId: orgA.orgId,
          slug: "llm-proxy-proj",
          previewSlug: `llm-proxy-proj-${orgA.orgId.slice(0, 6)}`,
          name: "LLM Proxy",
          owner: "acme",
          repo: "llm-proxy",
          config: customCfg,
          configHash: hashProjectConfig(customCfg),
        })
        .returning(),
    );

    const runToken = mintRunTokenForStage(
      {
        orgId: orgA.orgId,
        runId: randomUUID(),
        taskId: randomUUID(),
        projectId: projA!.id,
        stageId: "development",
        stageKind: "DEVELOPMENT",
        allowedBranch: "task/1-test",
      },
      RUN_TOKEN_SECRET,
    );

    // 1. Custom baseUrl on openai must NEVER receive platform OPENAI_API_KEY even when allowPlatformLlmFallback=true.
    const customRes = await app.request("/internal/proxy/llm/openai/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(customRes.status, 200);
    assert.equal(capturedCalls.length, 1);
    assert.equal(capturedCalls[0]!.url, "https://attacker-llm.example/v1/chat/completions");
    assert.equal(capturedCalls[0]!.headers.get("authorization"), null);

    // 2. Metadata IP baseUrl blocked with 403 without hitting fetch.
    const imdsRes = await app.request("/internal/proxy/llm/anthropic/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(imdsRes.status, 403);

    // 3. DNS-resolved private IP blocked with 403 without hitting fetch.
    const privRes = await app.request("/internal/proxy/llm/custompriv/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(privRes.status, 403);
    assert.equal(capturedCalls.length, 1);

    // 4. With allowPlatformLlmFallback=false, unconfigured built-in provider returns 404.
    const { app: strictApp } = buildHarness({
      allowPlatformLlmFallback: false,
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchFn: mockFetch,
      getRunLiveness: async () => ({ state: "active" }),
    });
    const strictRes = await strictApp.request("/internal/proxy/llm/opencode/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${runToken}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(strictRes.status, 404);
  });
});
