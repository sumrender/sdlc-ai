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
  type E2eLogsResponse,
  type E2eRunDetailDto,
  type E2eRunSummaryDto,
  type WorkerCompletePayload,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { e2eRuns, organizations, projects } from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { env } from "../env.js";
import { EventBus } from "../events/bus.js";
import { FakeExecutionPlane, FakeVcsProvider } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { DbMcpTokenStore } from "../mcp/tokens.js";
import { createDeps } from "../pipeline/deps.js";
import { WorkflowService } from "../pipeline/workflow.js";
import { createApp } from "../routes/app.js";
import { buildE2eResolvedSecrets, type EphemeralE2EService } from "./service.js";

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

describe("EphemeralE2EService and REST/Bearer endpoints", () => {
  const createdOrgIds: string[] = [];
  const tempDirs: string[] = [];
  const dbScope = createDbScope(db);

  before(async () => {
    await runMigrations();
  });

  after(async () => {
    for (const orgId of createdOrgIds) {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    }
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await closeDb();
  });

  async function seedOrgAndProject(label: string) {
    const orgId = randomUUID();
    const orgSlug = `${label}-${orgId.slice(0, 6)}`;
    const dek = await defaultTenantVault.generateWrappedDek();
    await db.insert(organizations).values({
      id: orgId,
      slug: orgSlug,
      name: `Org ${orgSlug}`,
      encryptedDek: dek.encryptedDek,
      dekVersion: dek.dekVersion,
    });
    createdOrgIds.push(orgId);

    const config = ProjectConfigV3Schema.parse({
      version: 3,
      runtime: {
        sidecars: [
          {
            name: "postgres",
            image: "postgres:16-alpine",
            ports: [5432],
            env: { POSTGRES_PASSWORD: "${{ secrets.DB_PASS }}" },
          },
        ],
      },
      agent: {
        providers: {
          anthropic: { apiKeySecret: "${{ secrets.ANTHROPIC_API_KEY }}" },
        },
      },
      components: [
        {
          id: "api",
          name: "API",
          dir: "apps/api",
          verify: {
            runner: "generic",
            tests: [{ name: "api-e2e", command: "pnpm --filter api test:e2e" }],
          },
        },
        {
          id: "web",
          name: "Web",
          dir: "apps/web",
          dependsOn: ["api"],
          verify: {
            runner: "playwright",
            processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:4173" }],
            tests: [{ name: "web-e2e", command: "pnpm test:e2e" }],
            capture: { video: "retain-on-failure", trace: "retain-on-failure", htmlReport: true },
          },
        },
      ],
      pipeline: [
        { id: "plan", name: "Plan", kind: "PLANNING" },
        { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
        { id: "human", name: "Human", kind: "HUMAN_REVIEW" },
      ],
    });

    const projectId = randomUUID();
    const slug = `${label}-app-${projectId.slice(0, 6)}`;
    await dbScope.forOrg(orgId).transaction((tx) =>
      tx.insert(projects).values({
        id: projectId,
        orgId,
        slug,
        previewSlug: `prev-${projectId.slice(0, 8)}`,
        name: `Project ${slug}`,
        owner: "acme",
        repo: "web",
        defaultBranch: "main",
        config,
        configHash: hashProjectConfig(config),
        maxConcurrentTasks: 3,
      }),
    );

    return { orgId, projectId, slug, config };
  }

  function setupHarness(stepDelayMs = 25) {
    const bus = new EventBus();
    const executionPlane = new FakeExecutionPlane({ stepDelayMs });
    const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-e2e-svc-test-"));
    tempDirs.push(artifactsDir);
    const artifacts = new LocalFsArtifactStore(artifactsDir);
    const vcsByProject = new Map<string, FakeVcsProvider>();

    const registry = new ProjectRegistry({
      fakes: true,
      env,
      dbScope,
      vault: defaultTenantVault,
      onFakeVcs: (projectId, vcs) => {
        vcsByProject.set(projectId, vcs);
        executionPlane.registerVcs(projectId, vcs);
      },
    });
    const deps = createDeps({
      db,
      dbScope,
      vault: defaultTenantVault,
      bus,
      executionPlane,
      artifacts,
      registry,
      runTokenSecret: "e2e-service-test-secret",
    });
    const workflow = new WorkflowService(deps, { controlPlanePublicUrl: "https://sdlc.example.com" });
    const tokenStore = new DbMcpTokenStore(dbScope);
    const app = createApp(workflow, {
      controlPlaneUrl: "https://sdlc.example.com",
      mcpTokenStore: tokenStore,
      authMode: "dev",
    });
    return { app, workflow, tokenStore, executionPlane, vcsByProject };
  }

  it("filters forbidden GitHub/LLM secrets in buildE2eResolvedSecrets", async () => {
    const { config } = await seedOrgAndProject("secrets");
    const resolved = buildE2eResolvedSecrets(config, ["web"], {
      DB_PASS: "pg-secret-123",
      ANTHROPIC_API_KEY: "sk-ant-forbidden",
      GITHUB_TOKEN: "ghp_forbidden",
    });
    assert.deepEqual(resolved, { DB_PASS: "pg-secret-123" });
  });

  it("enforces Bearer token roles & project scoping, captures configurable video/trace/HTML report, posts PR comment, and isolates tenants", async () => {
    const { app, tokenStore, vcsByProject } = setupHarness(25);
    const orgA = await seedOrgAndProject("orga");
    const orgB = await seedOrgAndProject("orgb");

    const otherProjectId = randomUUID();
    const otherConfig = ProjectConfigV3Schema.parse({
      version: 3,
      components: [{ id: "app", name: "App" }],
      pipeline: [
        { id: "plan", name: "Plan", kind: "PLANNING" },
        { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
        { id: "human", name: "Human", kind: "HUMAN_REVIEW" },
      ],
    });
    await dbScope.forOrg(orgA.orgId).transaction((tx) =>
      tx.insert(projects).values({
        id: otherProjectId,
        orgId: orgA.orgId,
        slug: `other-${otherProjectId.slice(0, 6)}`,
        previewSlug: `prev-${otherProjectId.slice(0, 8)}`,
        name: "Other Project",
        owner: "acme",
        repo: "other",
        defaultBranch: "main",
        config: otherConfig,
        configHash: hashProjectConfig(otherConfig),
        maxConcurrentTasks: 3,
      }),
    );

    const writer = await tokenStore.createToken(orgA.orgId, {
      name: "ci-writer",
      role: "write",
      projectIds: [orgA.projectId],
    });
    const reader = await tokenStore.createToken(orgA.orgId, {
      name: "ci-reader",
      role: "read",
    });
    const otherProjWriter = await tokenStore.createToken(orgA.orgId, {
      name: "other-proj",
      role: "write",
      projectIds: [otherProjectId],
    });
    const orgBReader = await tokenStore.createToken(orgB.orgId, {
      name: "orgb-reader",
      role: "read",
    });

    // Invalid Bearer token must return 401 even when authMode=dev
    const badAuth = await app.request(`/api/projects/${orgA.slug}/e2e-runs`, {
      method: "POST",
      headers: {
        authorization: "Bearer invalid_token_123",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ref: "main" }),
    });
    assert.equal(badAuth.status, 401);

    // Read-only token -> 403 on POST
    const readForbidden = await app.request(`/api/projects/${orgA.slug}/e2e-runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reader.rawToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ref: "main" }),
    });
    assert.equal(readForbidden.status, 403);

    // Project-scoped token for another project -> 403
    const scopeForbidden = await app.request(`/api/projects/${orgA.slug}/e2e-runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${otherProjWriter.rawToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ref: "main" }),
    });
    assert.equal(scopeForbidden.status, 403);

    // Trigger with capture: { video: "on", trace: "on", htmlReport: true }, omitting componentIds -> runs all verifiable components in topological order
    const startRes = await app.request(`/api/projects/${orgA.slug}/e2e-runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${writer.rawToken}`,
        "x-sdlc-trigger-source": "github_actions",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ref: "feature/checkout",
        pullRequestNumber: 42,
        postPrComment: true,
        capture: { video: "on", trace: "on", htmlReport: true },
      }),
    });
    assert.equal(startRes.status, 201);
    const started = (await startRes.json()) as E2eRunDetailDto;
    assert.equal(started.triggerSource, "github_actions");
    assert.deepEqual(started.componentIds, ["api", "web"]);
    assert.deepEqual(started.capture, { video: "on", trace: "on", htmlReport: true });

    const completed = await waitFor(async () => {
      const res = await app.request(`/api/e2e-runs/${started.id}`, {
        headers: { authorization: `Bearer ${reader.rawToken}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as E2eRunDetailDto;
      return body.status === "COMPLETED" ? body : null;
    });

    assert.equal(completed.passed, 6);
    assert.equal(completed.failed, 0);
    assert.ok(completed.reportUrl);
    assert.ok(completed.artifacts.some((a) => a.type === "REPORT" && a.name.endsWith("playwright-report/index.html")));
    assert.ok(completed.artifacts.some((a) => a.type === "VIDEO"));
    assert.ok(completed.artifacts.some((a) => a.type === "TRACE"));
    assert.ok(completed.artifacts.some((a) => a.type === "LOG" && a.name === "run-output.log"));

    // Watchable HTML report route + video content route
    const reportPath = new URL(completed.reportUrl!).pathname;
    const reportRes = await app.request(reportPath, {
      headers: { authorization: `Bearer ${reader.rawToken}` },
    });
    assert.equal(reportRes.status, 200);
    assert.match(reportRes.headers.get("content-security-policy") ?? "", /sandbox allow-scripts/);
    assert.match(await reportRes.text(), /Fake Playwright Report/);

    // Traversal attempt blocked
    const travRes = await app.request(`/api/e2e-runs/${completed.id}/report/..%2f..%2fsecret`, {
      headers: { authorization: `Bearer ${reader.rawToken}` },
    });
    assert.equal(travRes.status, 403);

    const videoArt = completed.artifacts.find((a) => a.type === "VIDEO")!;
    const videoRes = await app.request(`/api/e2e-runs/${completed.id}/artifacts/${videoArt.id}/content`, {
      headers: { authorization: `Bearer ${reader.rawToken}` },
    });
    assert.equal(videoRes.status, 200);
    assert.equal(await videoRes.text(), "fake-webm-video");

    // Logs snapshot works post-completion (reads persisted run-output.log)
    const logsRes = await app.request(`/api/e2e-runs/${completed.id}/logs`, {
      headers: { authorization: `Bearer ${reader.rawToken}` },
    });
    assert.equal(logsRes.status, 200);
    const logsBody = (await logsRes.json()) as E2eLogsResponse;
    assert.equal(logsBody.status, "COMPLETED");
    assert.ok(logsBody.lines.length > 0);

    // List project runs
    const listRes = await app.request(`/api/projects/${orgA.slug}/e2e-runs`, {
      headers: { authorization: `Bearer ${reader.rawToken}` },
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as E2eRunSummaryDto[];
    assert.ok(listBody.some((r) => r.id === completed.id));

    // PR comment posted with <!-- sdlc-ai-e2e -->
    const vcs = vcsByProject.get(orgA.projectId);
    assert.ok(vcs);
    assert.ok(vcs.comments.some((c) => c.targetNumber === 42 && c.body.includes("<!-- sdlc-ai-e2e -->")));

    // Cross-tenant isolation: Org B cannot access Org A's E2E run
    const crossTenant = await app.request(`/api/e2e-runs/${completed.id}`, {
      headers: { authorization: `Bearer ${orgBReader.rawToken}` },
    });
    assert.equal(crossTenant.status, 404);
  });

  it("cancels an active E2E run and tears down its executionRef cleanly", async () => {
    const { app, tokenStore, executionPlane } = setupHarness(5_000);
    const orgA = await seedOrgAndProject("cancel");
    const writer = await tokenStore.createToken(orgA.orgId, { name: "canceller", role: "write" });

    const startRes = await app.request(`/api/projects/${orgA.slug}/e2e-runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${writer.rawToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ componentId: "web", capture: { video: "off", trace: "off", htmlReport: false } }),
    });
    assert.equal(startRes.status, 201);
    const started = (await startRes.json()) as E2eRunDetailDto;
    assert.ok(started.executionRef);

    const cancelRes = await app.request(`/api/e2e-runs/${started.id}/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${writer.rawToken}` },
    });
    assert.equal(cancelRes.status, 200);
    const cancelled = (await cancelRes.json()) as E2eRunDetailDto;
    assert.equal(cancelled.status, "CANCELLED");

    const inspected = await executionPlane.inspect(started.executionRef!);
    assert.equal(inspected.state, "EXITED");
  });

  it("respects retain-on-failure vs off capture modes on passing vs failing runs", async () => {
    const { app, tokenStore } = setupHarness(25);
    const orgA = await seedOrgAndProject("capture");
    const writer = await tokenStore.createToken(orgA.orgId, { name: "cap-writer", role: "write" });

    // Passing run with retain-on-failure + trace off -> no video, no trace, yes HTML report
    const passRes = await app.request(`/api/projects/${orgA.slug}/e2e-runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${writer.rawToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        componentId: "web",
        capture: { video: "retain-on-failure", trace: "off", htmlReport: true },
      }),
    });
    assert.equal(passRes.status, 201);
    const passStart = (await passRes.json()) as E2eRunDetailDto;

    const passDone = await waitFor(async () => {
      const r = await app.request(`/api/e2e-runs/${passStart.id}`, {
        headers: { authorization: `Bearer ${writer.rawToken}` },
      });
      const body = (await r.json()) as E2eRunDetailDto;
      return body.status === "COMPLETED" ? body : null;
    });
    assert.equal(passDone.artifacts.some((a) => a.type === "VIDEO"), false);
    assert.equal(passDone.artifacts.some((a) => a.type === "TRACE"), false);
    assert.equal(passDone.artifacts.some((a) => a.type === "REPORT"), true);

    // Failing run (FORCE_FAIL) with video=retain-on-failure, trace=off, htmlReport=false -> yes video, no trace, no report
    const failRes = await app.request(`/api/projects/${orgA.slug}/e2e-runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${writer.rawToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        componentId: "web",
        grep: "FORCE_FAIL",
        capture: { video: "retain-on-failure", trace: "off", htmlReport: false },
      }),
    });
    assert.equal(failRes.status, 201);
    const failStart = (await failRes.json()) as E2eRunDetailDto;

    const failDone = await waitFor(async () => {
      const r = await app.request(`/api/e2e-runs/${failStart.id}`, {
        headers: { authorization: `Bearer ${writer.rawToken}` },
      });
      const body = (await r.json()) as E2eRunDetailDto;
      return body.status === "FAILED" ? body : null;
    });
    assert.equal(failDone.failed, 1);
    assert.equal(failDone.artifacts.some((a) => a.type === "VIDEO"), true);
    assert.equal(failDone.artifacts.some((a) => a.type === "TRACE"), false);
    assert.equal(failDone.artifacts.some((a) => a.type === "REPORT"), false);
  });

  function completionPayload(runId: string, status: WorkerCompletePayload["status"]): WorkerCompletePayload {
    return {
      runId,
      status,
      exitCode: status === "COMPLETED" ? 0 : 1,
      error: null,
      opencodeSessionId: null,
      durationMs: 1234,
      planner: null,
      review: null,
      testSummary: null,
      commandResults: [],
      commitSha: null,
      changedFiles: [],
      artifacts: [],
      usage: null,
    };
  }

  function hasRunMeta(service: EphemeralE2EService, runId: string): boolean {
    return (service as unknown as { ctx: { state: { runMeta: Map<string, unknown> } } }).ctx.state.runMeta.has(runId);
  }

  function hasLogBuffer(service: EphemeralE2EService, runId: string): boolean {
    return (service as unknown as { ctx: { state: { logBuffers: Map<string, unknown> } } }).ctx.state.logBuffers.has(
      runId,
    );
  }

  it("rebuilds the run spec from the database after an API restart, but not for settled runs", async () => {
    const first = setupHarness(5_000);
    const org = await seedOrgAndProject("respec");
    const started = await first.workflow.e2e.startRun(org.orgId, org.slug, {
      componentId: "web",
      grep: "@smoke",
      specPaths: ["tests/a.spec.ts"],
      capture: { video: "off", trace: "on", htmlReport: false },
      timeoutSec: 900,
    });
    const original = await first.workflow.e2e.getRunSpec(started.id);
    assert.ok(original);

    // "Restart": a new service instance has no in-memory spec for the still-running worker.
    const restarted = setupHarness(5_000);
    const rebuilt = await restarted.workflow.e2e.getRunSpec(started.id);
    assert.deepEqual(rebuilt, original);
    assert.equal(await restarted.workflow.e2e.getRunSpec(randomUUID()), null);
    assert.equal(await restarted.workflow.e2e.getRunSpec("not-a-uuid"), null);

    await first.workflow.e2e.cancelRun(org.orgId, started.id);
    const afterCancel = setupHarness(5_000);
    assert.equal(await afterCancel.workflow.e2e.getRunSpec(started.id), null, "settled runs get no spec");
  });

  it("does not let a late completion overwrite CANCELLED or TIMED_OUT", async () => {
    const first = setupHarness(5_000);
    const org = await seedOrgAndProject("late");

    const cancelledRun = await first.workflow.e2e.startRun(org.orgId, org.slug, { componentId: "web" });
    await first.workflow.e2e.cancelRun(org.orgId, cancelledRun.id, "operator cancel");

    // A different API process (no in-memory cancelledRuns) receives the worker's late completion.
    const other = setupHarness(5_000);
    const events: string[] = [];
    other.workflow.e2e.subscribeLogs(cancelledRun.id, (evt) => {
      if (evt.kind === "done") events.push(evt.status);
    });
    await other.workflow.e2e.onComplete(cancelledRun.id, completionPayload(cancelledRun.id, "COMPLETED"));
    const afterLate = await other.workflow.e2e.getRun(org.orgId, cancelledRun.id);
    assert.equal(afterLate.status, "CANCELLED");
    assert.equal(afterLate.error, "operator cancel");
    assert.equal(afterLate.exitCode, null);
    assert.deepEqual(events, ["CANCELLED"], "subscribers are told the real terminal status");

    const timedOutRun = await first.workflow.e2e.startRun(org.orgId, org.slug, { componentId: "web" });
    await db
      .update(e2eRuns)
      .set({ status: "TIMED_OUT", error: "timed out", completedAt: new Date() })
      .where(eq(e2eRuns.id, timedOutRun.id));
    await first.workflow.e2e.onComplete(timedOutRun.id, completionPayload(timedOutRun.id, "COMPLETED"));
    const afterTimeout = await first.workflow.e2e.getRun(org.orgId, timedOutRun.id);
    assert.equal(afterTimeout.status, "TIMED_OUT");
    assert.equal(afterTimeout.error, "timed out");

    // Cancelling an already-completed run must not rewrite it either.
    const completedRun = await first.workflow.e2e.startRun(org.orgId, org.slug, { componentId: "web" });
    await first.workflow.e2e.onComplete(completedRun.id, completionPayload(completedRun.id, "COMPLETED"));
    const cancelAfterDone = await first.workflow.e2e.cancelRun(org.orgId, completedRun.id);
    assert.equal(cancelAfterDone.status, "COMPLETED");
  });

  it("releases per-run in-memory state on every terminal path", async () => {
    const { workflow } = setupHarness(5_000);
    const service = workflow.e2e;
    const org = await seedOrgAndProject("meta");
    const logBatch = { entries: [{ stream: "stdout" as const, line: "late line", at: new Date().toISOString() }] };

    // Normal completion.
    const done = await service.startRun(org.orgId, org.slug, { componentId: "web" });
    assert.equal(hasRunMeta(service, done.id), true);
    await service.onComplete(done.id, completionPayload(done.id, "COMPLETED"));
    assert.equal(hasRunMeta(service, done.id), false);
    assert.equal(await service.getRunSpec(done.id), null);
    // Logs or artifacts arriving after the run settled must not re-create the entry.
    await service.onLogs(done.id, logBatch);
    await service.recordArtifact({
      orgId: org.orgId,
      runId: done.id,
      type: "LOG",
      name: "web/late.log",
      storageKey: `orgs/${org.orgId}/e2e-runs/${done.id}/web/late.log`,
      contentType: "text/plain",
      sizeBytes: 1,
    });
    assert.equal(hasRunMeta(service, done.id), false);

    // Cancellation.
    const cancelled = await service.startRun(org.orgId, org.slug, { componentId: "web" });
    await service.cancelRun(org.orgId, cancelled.id);
    assert.equal(hasRunMeta(service, cancelled.id), false);

    // Reconciler timeout.
    const timedOut = await service.startRun(org.orgId, org.slug, { componentId: "web" });
    await db
      .update(e2eRuns)
      .set({ startedAt: new Date(Date.now() - 3 * 3600_000), createdAt: new Date(Date.now() - 3 * 3600_000) })
      .where(eq(e2eRuns.id, timedOut.id));
    await service.reconcileRuns();
    assert.equal((await service.getRun(org.orgId, timedOut.id)).status, "TIMED_OUT");
    assert.equal(hasRunMeta(service, timedOut.id), false);
  });

  it("frees a settled run's log buffer once stored, and keeps serving it when storing failed", async () => {
    const { workflow } = setupHarness(5_000);
    const service = workflow.e2e;
    const org = await seedOrgAndProject("logbuf");
    const logs = (line: string) => ({ entries: [{ stream: "stdout" as const, line, at: new Date().toISOString() }] });

    const stored = await service.startRun(org.orgId, org.slug, { componentId: "web" });
    await service.onLogs(stored.id, logs("stored line"));
    assert.equal(hasLogBuffer(service, stored.id), true);
    await service.onComplete(stored.id, completionPayload(stored.id, "COMPLETED"));
    assert.equal(hasLogBuffer(service, stored.id), false);
    const snapshot = await service.getLogsSnapshot(org.orgId, stored.id);
    assert.deepEqual(snapshot.lines.map((l) => l.line), ["stored line"]);

    const realPut = service.deps.artifacts.put.bind(service.deps.artifacts);
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args);
    try {
      service.deps.artifacts.put = async () => {
        throw new Error("bucket unavailable");
      };
      const unstored = await service.startRun(org.orgId, org.slug, { componentId: "web" });
      await service.onLogs(unstored.id, logs("only copy"));
      await service.onComplete(unstored.id, completionPayload(unstored.id, "COMPLETED"));
      const kept = await service.getLogsSnapshot(org.orgId, unstored.id);
      assert.deepEqual(kept.lines.map((l) => l.line), ["only copy"]);
      assert.deepEqual(warnings, [[`[e2e] failed to flush log artifact for ${unstored.id}: bucket unavailable`]]);
    } finally {
      console.warn = originalWarn;
      service.deps.artifacts.put = realPut;
    }
  });

  it("stores the lines a run prints while it is being cancelled", async () => {
    const { workflow, executionPlane } = setupHarness(5_000);
    const service = workflow.e2e;
    const org = await seedOrgAndProject("cancellog");
    const run = await service.startRun(org.orgId, org.slug, { componentId: "web" });
    const stop = executionPlane.stop.bind(executionPlane);
    executionPlane.stop = async (ref) => {
      await service.onLogs(run.id, {
        entries: [{ stream: "stdout", line: "shutting down", at: new Date().toISOString() }],
      });
      await stop(ref);
    };
    await service.cancelRun(org.orgId, run.id);
    assert.equal(hasLogBuffer(service, run.id), false);
    const { lines } = await service.getLogsSnapshot(org.orgId, run.id);
    assert.deepEqual(lines.map((l) => l.line), ["shutting down"]);
  });

  it("fails a run right away when its spec cannot be built", async () => {
    const { workflow } = setupHarness(5_000);
    const org = await seedOrgAndProject("badspec");
    // The artifact/log/complete URLs in the spec are built from this and must be valid URLs.
    Object.assign(workflow.deps, { workerControlPlaneUrl: "not a url" });
    await assert.rejects(workflow.e2e.startRun(org.orgId, org.slug, { componentId: "web" }));
    const [run] = await workflow.e2e.listRuns(org.orgId, org.slug);
    assert.equal(run?.status, "FAILED");
  });
});
