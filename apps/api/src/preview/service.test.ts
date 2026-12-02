import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import {
  MAX_CONCURRENT_PREVIEWS_ERROR_CODE,
  ProjectConfigV3Schema,
  hashProjectConfig,
  type TaskDetail,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { projects, taskPreviews, tasks } from "../db/schema.js";
import { EventBus } from "../events/bus.js";
import { FakeExecutionPlane, FakeVcsProvider } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { createDeps } from "../pipeline/deps.js";
import { WorkflowService } from "../pipeline/workflow.js";
import { createApp } from "../routes/app.js";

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

describe("PreviewService lifecycle", () => {
  const createdProjectIds: string[] = [];

  before(async () => {
    await runMigrations();
  });

  after(async () => {
    for (const id of createdProjectIds) {
      await db.delete(projects).where(eq(projects.id, id)).catch(() => undefined);
    }
    await closeDb();
  });

  function setupHarness(opts?: { autoStart?: boolean }) {
    const bus = new EventBus();
    const executionPlane = new FakeExecutionPlane({ stepDelayMs: 25 });
    const artifacts = new LocalFsArtifactStore(path.join(os.tmpdir(), `sdlc-prev-test-${Date.now()}`));
    const registry = new ProjectRegistry({
      fakes: true,
      onFakeVcs: (projectId, vcs) => executionPlane.registerVcs(projectId, vcs),
    });
    const deps = createDeps({
      db,
      bus,
      executionPlane,
      artifacts,
      registry,
      runTokenSecret: "preview-service-test-secret",
    });
    const workflow = new WorkflowService(deps, { controlPlanePublicUrl: "https://sdlc.sumrender.in" });
    const app = createApp(workflow, { controlPlaneUrl: "https://sdlc.sumrender.in" });

    const config = ProjectConfigV3Schema.parse({
      version: 3,
      components: [{ id: "web", name: "Web" }],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false },
        { id: "development", name: "Development", kind: "DEVELOPMENT" },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
      preview: {
        componentId: "web",
        processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:5173" }],
        expose: { port: 5173, path: "/" },
        ttlMinutes: 30,
        autoStartOnHumanReview: opts?.autoStart ?? false,
      },
    });

    return { bus, executionPlane, deps, workflow, app, config };
  }

  it("supports on-demand start, ready transition, session ticket mint, extend, manual stop, and TTL expiration", async () => {
    const { workflow, app, config, executionPlane } = setupHarness();
    const slug = `prev-test-${Date.now().toString(36)}`;
    const [proj] = await db
      .insert(projects)
      .values({
        slug,
        name: "Preview Test",
        owner: "org",
        repo: "app",
        config,
        configHash: hashProjectConfig(config),
      })
      .returning();
    createdProjectIds.push(proj!.id);

    const [task] = await db
      .insert(tasks)
      .values({
        projectId: proj!.id,
        title: "Feature A",
        stageId: "human-review",
        stageKind: "HUMAN_REVIEW",
        status: "WAITING",
        branchName: "task/1-feature-a",
        configHash: proj!.configHash,
        configSnapshot: config,
      })
      .returning();

    // Start preview via HTTP route
    const startRes = await app.request(`/api/tasks/${task!.id}/preview/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 201);
    const started = (await startRes.json()) as { id: string; slug: string; status: string };
    assert.equal(started.status, "STARTING");

    // Wait for fake worker to report preview-ready
    const running = await waitFor(async () => {
      const detail = await workflow.taskDetail(task!.id);
      return detail.preview?.status === "RUNNING" ? detail.preview : null;
    });
    assert.equal(running.slug, started.slug);
    assert.ok(running.executionRef === undefined); // executionRef is internal, never exposed on DTO

    // Mint open session URL
    const sessRes = await app.request(`/api/tasks/${task!.id}/preview/session`, { method: "POST" });
    assert.equal(sessRes.status, 200);
    const sess = (await sessRes.json()) as { url: string; expiresAt: string };
    assert.match(sess.url, new RegExp(`/__sdlc_preview_auth\\?ticket=`));

    // Extend TTL
    const beforeExp = new Date(running.expiresAt).getTime();
    const extRes = await app.request(`/api/tasks/${task!.id}/preview/extend`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ minutes: 30 }),
    });
    assert.equal(extRes.status, 200);
    const extended = (await extRes.json()) as { expiresAt: string };
    assert.ok(new Date(extended.expiresAt).getTime() > beforeExp);

    // Stop preview
    const stopRes = await app.request(`/api/tasks/${task!.id}/preview/stop`, { method: "POST" });
    assert.equal(stopRes.status, 200);
    const stopped = (await stopRes.json()) as { status: string };
    assert.equal(stopped.status, "STOPPED");

    // Restart preview & simulate TTL expiration via reconciler
    const restartRes = await app.request(`/api/tasks/${task!.id}/preview/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ttlMinutes: 15 }),
    });
    assert.equal(restartRes.status, 201);
    const restarted = (await restartRes.json()) as { id: string };
    const ready2 = await waitFor(async () => {
      const p = await workflow.preview.getLatestForTask(task!.id);
      return p?.id === restarted.id && p.status === "RUNNING" ? p : null;
    });

    await db
      .update(taskPreviews)
      .set({ expiresAt: new Date(Date.now() - 5_000) })
      .where(eq(taskPreviews.id, ready2.id));

    await workflow.preview.reconcilePreviews();
    const expired = await workflow.preview.getLatestForTask(task!.id);
    assert.equal(expired?.status, "STOPPED");
    assert.equal(expired?.error, "Preview TTL expired");
    await executionPlane.sweepOrphans(new Set());
  });

  it("enforces MAX_CONCURRENT_PREVIEWS limit cleanly", async () => {
    const { deps, config } = setupHarness();
    const previewLimited = new (await import("./service.js")).PreviewService(deps, {
      maxConcurrentPreviews: 1,
    });

    const slug = `prev-cap-${Date.now().toString(36)}`;
    const [proj] = await db
      .insert(projects)
      .values({
        slug,
        name: "Preview Cap",
        owner: "org",
        repo: "app",
        config,
        configHash: hashProjectConfig(config),
      })
      .returning();
    createdProjectIds.push(proj!.id);

    const [t1] = await db
      .insert(tasks)
      .values({
        projectId: proj!.id,
        title: "T1",
        stageId: "human-review",
        stageKind: "HUMAN_REVIEW",
        status: "WAITING",
        branchName: "task/cap-1",
        configHash: proj!.configHash,
        configSnapshot: config,
      })
      .returning();

    const [t2] = await db
      .insert(tasks)
      .values({
        projectId: proj!.id,
        title: "T2",
        stageId: "human-review",
        stageKind: "HUMAN_REVIEW",
        status: "WAITING",
        branchName: "task/cap-2",
        configHash: proj!.configHash,
        configSnapshot: config,
      })
      .returning();

    // Ensure no unrelated live previews interfere with this test
    await db
      .update(taskPreviews)
      .set({ status: "STOPPED", stoppedAt: new Date() })
      .where(eq(taskPreviews.status, "RUNNING"));

    await previewLimited.startPreview(t1!.id);
    await assert.rejects(
      () => previewLimited.startPreview(t2!.id),
      (err: unknown) => (err as { code?: string })?.code === MAX_CONCURRENT_PREVIEWS_ERROR_CODE,
    );
    await previewLimited.stopPreview(t1!.id);
  });

  it("auto-starts preview on HUMAN_REVIEW when enabled and auto-stops on approval", async () => {
    const { workflow, app, config } = setupHarness({ autoStart: true });
    const slug = `prev-auto-${Date.now().toString(36)}`;
    const createProjRes = await app.request("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slug,
        name: "Preview Auto",
        repository: { owner: "org", repo: "app", defaultBranch: "main" },
        config,
        secrets: { GITHUB_TOKEN: "ghp_fake_preview_token" },
      }),
    });
    assert.equal(createProjRes.status, 201);
    const createdProj = (await createProjRes.json()) as { project: { id: string } };
    createdProjectIds.push(createdProj.project.id);

    const createRes = await app.request("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: createdProj.project.id, title: "Auto preview task" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { id: string };

    const startRes = await app.request(`/api/tasks/${created.id}/start`, { method: "POST" });
    assert.equal(startRes.status, 200);

    const detail = await waitFor<TaskDetail>(async () => {
      const d = await workflow.taskDetail(created.id);
      return d.stageKind === "HUMAN_REVIEW" && d.status === "WAITING" && d.preview?.status === "RUNNING"
        ? d
        : null;
    });
    assert.equal(detail.preview?.status, "RUNNING");

    const pendingApproval = detail.approvals.find((a) => a.status === "PENDING");
    assert.ok(pendingApproval);

    const approveRes = await app.request(`/api/tasks/${created.id}/approvals/${pendingApproval.id}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "APPROVED" }),
    });
    assert.equal(approveRes.status, 200);

    await waitFor(async () => {
      const d = await workflow.taskDetail(created.id);
      return d.stageKind === "DONE" && d.preview?.status === "STOPPED" ? d : null;
    });
  });

  it("inherits runtime.config.preview when task.configSnapshot predates preview config", async () => {
    const { workflow, app, config } = setupHarness({ autoStart: false });
    const slug = `prev-fallback-${Date.now().toString(36)}`;
    const createProjRes = await app.request("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slug,
        name: "Preview Fallback",
        repository: { owner: "org", repo: "app", defaultBranch: "main" },
        config,
        secrets: { GITHUB_TOKEN: "ghp_fake_preview_token" },
      }),
    });
    assert.equal(createProjRes.status, 201);
    const createdProj = (await createProjRes.json()) as { project: { id: string } };
    createdProjectIds.push(createdProj.project.id);

    const { preview: _omitted, ...legacyConfig } = config;
    const [legacyTask] = await db
      .insert(tasks)
      .values({
        projectId: createdProj.project.id,
        title: "Legacy snapshot task",
        stageId: "human-review",
        stageKind: "HUMAN_REVIEW",
        status: "WAITING",
        branchName: "sdlc/legacy-task",
        configHash: hashProjectConfig(legacyConfig as typeof config),
        configSnapshot: JSON.stringify(legacyConfig),
      })
      .returning();

    const startRes = await app.request(`/api/tasks/${legacyTask!.id}/preview/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 201);

    const started = (await startRes.json()) as { id: string; status: string };
    assert.equal(started.status, "STARTING");
    const spec = await workflow.preview.getRunSpecForPreview(started.id);
    assert.ok(spec);
    assert.equal(spec.runKind, "PREVIEW");
    assert.match(spec.previewReadyUrl ?? "", new RegExp(`/internal/runs/${started.id}/preview-ready$`));
    assert.equal(spec.config.preview?.processes[0]?.readyUrl, "http://127.0.0.1:5173");

    await waitFor(async () => {
      const d = await workflow.taskDetail(legacyTask!.id);
      return d.preview?.status === "RUNNING" ? d : null;
    });

    await workflow.preview.stopPreview(legacyTask!.id);
  });
});
