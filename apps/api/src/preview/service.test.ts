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

  it("supports promoting, atomically swapping, demoting, and auto-unpinning a project's Main Preview", async () => {
    const { workflow, app, config } = setupHarness({ autoStart: false });
    const slug = `prev-main-${Date.now().toString(36)}`;
    const createProjRes = await app.request("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slug,
        name: "Preview Main",
        repository: { owner: "org", repo: "app", defaultBranch: "main" },
        config,
        secrets: { GITHUB_TOKEN: "ghp_fake_preview_token" },
      }),
    });
    assert.equal(createProjRes.status, 201);
    const createdProj = (await createProjRes.json()) as {
      project: { id: string };
      mainPreview: { mainUrl: string | null; preview: TaskDetail["preview"] } | null;
    };
    createdProjectIds.push(createdProj.project.id);
    assert.ok(createdProj.mainPreview?.mainUrl?.includes(`preview-${slug}.`));
    assert.equal(createdProj.mainPreview?.preview, null);

    const [taskA, taskB] = await db
      .insert(tasks)
      .values([
        {
          projectId: createdProj.project.id,
          title: "Task A",
          stageId: "human-review",
          stageKind: "HUMAN_REVIEW",
          status: "WAITING",
          branchName: "task/1-a",
          configHash: hashProjectConfig(config),
          configSnapshot: config,
        },
        {
          projectId: createdProj.project.id,
          title: "Task B",
          stageId: "human-review",
          stageKind: "HUMAN_REVIEW",
          status: "WAITING",
          branchName: "task/2-b",
          configHash: hashProjectConfig(config),
          configSnapshot: config,
        },
      ])
      .returning();

    assert.equal((await app.request(`/api/tasks/${taskA!.id}/preview/start`, { method: "POST" })).status, 201);
    assert.equal((await app.request(`/api/tasks/${taskB!.id}/preview/start`, { method: "POST" })).status, 201);

    await waitFor(async () => {
      const [a, b] = await Promise.all([workflow.taskDetail(taskA!.id), workflow.taskDetail(taskB!.id)]);
      return a.preview?.status === "RUNNING" && b.preview?.status === "RUNNING" ? true : null;
    });

    // Promote Task A -> isMain=true, mainUrl set, PREVIEW_PROMOTED emitted
    const promoteARes = await app.request(`/api/tasks/${taskA!.id}/preview/promote`, { method: "POST" });
    assert.equal(promoteARes.status, 200);
    const promotedA = (await promoteARes.json()) as NonNullable<TaskDetail["preview"]>;
    assert.equal(promotedA.isMain, true);
    assert.ok(promotedA.promotedAt);
    assert.ok(promotedA.mainUrl?.includes(`preview-${slug}.`));

    const mainAfterARes = await app.request(`/api/projects/${createdProj.project.id}/preview/main`);
    assert.equal(mainAfterARes.status, 200);
    const mainAfterA = (await mainAfterARes.json()) as {
      taskTitle: string | null;
      preview: { id: string; taskId: string; isMain: boolean } | null;
    };
    assert.equal(mainAfterA.taskTitle, "Task A");
    assert.equal(mainAfterA.preview?.taskId, taskA!.id);
    assert.equal(mainAfterA.preview?.isMain, true);

    // Task session with target="main" and project main session both return preview-<slug> ticket URL
    const taskMainSessionRes = await app.request(`/api/tasks/${taskA!.id}/preview/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "main" }),
    });
    assert.equal(taskMainSessionRes.status, 200);
    const taskMainSession = (await taskMainSessionRes.json()) as { url: string };
    assert.match(taskMainSession.url, new RegExp(`preview-${slug}\\.`));

    const projMainSessionRes = await app.request(`/api/projects/${createdProj.project.id}/preview/main/session`, {
      method: "POST",
    });
    assert.equal(projMainSessionRes.status, 200);

    // Promote Task B -> atomically demotes Task A (still RUNNING) and promotes Task B
    const promoteBRes = await app.request(`/api/tasks/${taskB!.id}/preview/promote`, { method: "POST" });
    assert.equal(promoteBRes.status, 200);
    const promotedB = (await promoteBRes.json()) as NonNullable<TaskDetail["preview"]>;
    assert.equal(promotedB.isMain, true);

    // Idempotent re-promote
    const repromoteBRes = await app.request(`/api/tasks/${taskB!.id}/preview/promote`, { method: "POST" });
    assert.equal(repromoteBRes.status, 200);

    const detailA = await workflow.taskDetail(taskA!.id);
    const detailB = await workflow.taskDetail(taskB!.id);
    assert.equal(detailA.preview?.status, "RUNNING");
    assert.equal(detailA.preview?.isMain, false);
    assert.ok(detailA.events.some((e) => e.type === "PREVIEW_PROMOTED"));
    assert.ok(detailA.events.some((e) => e.type === "PREVIEW_DEMOTED"));
    assert.equal(detailB.preview?.isMain, true);
    assert.ok(detailB.events.some((e) => e.type === "PREVIEW_PROMOTED"));

    const resolvedHost = await workflow.preview.resolvePreviewHost(slug);
    assert.equal(resolvedHost?.kind, "project_main");
    assert.equal(resolvedHost?.preview?.taskId, taskB!.id);

    // Demote via project endpoint -> keeps container RUNNING, unpins main
    const demoteProjRes = await app.request(`/api/projects/${createdProj.project.id}/preview/main/demote`, {
      method: "POST",
    });
    assert.equal(demoteProjRes.status, 200);
    const demotedProj = (await demoteProjRes.json()) as { preview: unknown };
    assert.equal(demotedProj.preview, null);
    assert.equal((await workflow.taskDetail(taskB!.id)).preview?.status, "RUNNING");
    assert.equal((await workflow.taskDetail(taskB!.id)).preview?.isMain, false);

    // Promote Task B again, then stop it -> auto-unpins main
    assert.equal((await app.request(`/api/tasks/${taskB!.id}/preview/promote`, { method: "POST" })).status, 200);
    await workflow.preview.stopPreview(taskB!.id);
    const mainAfterStop = await workflow.preview.getProjectMainPreview(createdProj.project.id);
    assert.equal(mainAfterStop.preview, null);

    await workflow.preview.stopPreview(taskA!.id);
  });

  it("streams buffered, live, and sidecar preview service logs over SSE with secret redaction and without polluting EventBus", async () => {
    const { bus, executionPlane, deps, workflow, app } = setupHarness();
    const configWithSidecar = ProjectConfigV3Schema.parse({
      version: 3,
      components: [{ id: "web", name: "Web" }],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false },
        { id: "development", name: "Development", kind: "DEVELOPMENT" },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
      runtime: {
        sidecars: [{ name: "postgres", image: "postgres:16", ports: [5432], env: {}, readyTimeoutSec: 30 }],
      },
      preview: {
        componentId: "web",
        processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:5173" }],
        expose: { port: 5173, path: "/" },
        ttlMinutes: 30,
        autoStartOnHumanReview: false,
      },
    });

    const origForProject = deps.registry.forProject.bind(deps.registry);
    deps.registry.forProject = async (projectIdOrSlug) => {
      const rt = await origForProject(projectIdOrSlug);
      if (!rt) return null;
      return { ...rt, secrets: { ...rt.secrets, DB_SECRET: "super-secret-value-123" } };
    };

    const busKinds: string[] = [];
    const unsubscribeBus = bus.subscribe((msg) => {
      busKinds.push(msg.kind);
    });

    let sidecarAborted = false;
    executionPlane.streamSidecarLogs = async ({ sidecars, onLine, signal }) => {
      assert.deepEqual(sidecars, ["postgres"]);
      onLine({
        service: "postgres",
        stream: "stdout",
        line: "pg ready with super-secret-value-123",
        at: new Date().toISOString(),
      });
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          sidecarAborted = true;
          resolve();
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            sidecarAborted = true;
            resolve();
          },
          { once: true },
        );
      });
    };

    try {
      const slug = `prev-logs-${Date.now().toString(36)}`;
      const [proj] = await db
        .insert(projects)
        .values({
          slug,
          name: "Preview Logs Test",
          owner: "org",
          repo: "app",
          config: configWithSidecar,
          configHash: hashProjectConfig(configWithSidecar),
        })
        .returning();
      createdProjectIds.push(proj!.id);

      const [task] = await db
        .insert(tasks)
        .values({
          projectId: proj!.id,
          title: "Preview Logs Task",
          stageId: "human-review",
          stageKind: "HUMAN_REVIEW",
          status: "WAITING",
          branchName: "task/1-preview-logs",
          configHash: proj!.configHash,
          configSnapshot: configWithSidecar,
        })
        .returning();

      const startRes = await app.request(`/api/tasks/${task!.id}/preview/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(startRes.status, 201);

      const running = await waitFor(async () => {
        const detail = await workflow.taskDetail(task!.id);
        return detail.preview?.status === "RUNNING" ? detail.preview : null;
      });

      // Buffer one non-service system line (must be ignored) and one service line with a secret (must be redacted)
      await workflow.preview.onPreviewLogs(running.id, {
        runId: running.id,
        entries: [
          {
            seq: 10,
            stream: "system",
            line: "worker-agent internal git setup message",
            at: new Date().toISOString(),
          },
          {
            seq: 11,
            stream: "stdout",
            source: "web",
            line: "server booted with super-secret-value-123",
            at: new Date().toISOString(),
          },
        ],
      });

      const sseRes = await app.request(`/api/tasks/${task!.id}/preview/logs`);
      assert.equal(sseRes.status, 200);
      assert.equal(sseRes.headers.get("x-accel-buffering"), "no");
      assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);

      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let sseText = "";
      const readUntil = async (needle: string) => {
        const deadline = Date.now() + 5_000;
        while (!sseText.includes(needle)) {
          if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for ${needle} in SSE output:\n${sseText}`);
          }
          const chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_res, rej) => setTimeout(() => rej(new Error("SSE read timeout")), 2_000)),
          ]);
          if (chunk.done) break;
          sseText += decoder.decode(chunk.value, { stream: true });
        }
      };

      await readUntil("server booted with <REDACTED>");
      await readUntil("pg ready with <REDACTED>");

      assert.equal(sseText.includes("worker-agent internal git setup message"), false);
      assert.equal(sseText.includes("[fake-worker] Starting PREVIEW"), false);
      assert.equal(sseText.includes("super-secret-value-123"), false);

      // Push a live stderr line while stream is connected
      await workflow.preview.onPreviewLogs(running.id, {
        runId: running.id,
        entries: [
          {
            seq: 12,
            stream: "stderr",
            source: "web",
            line: "runtime warning super-secret-value-123",
            at: new Date().toISOString(),
          },
        ],
      });
      await readUntil("runtime warning <REDACTED>");
      assert.equal(sseText.includes("super-secret-value-123"), false);

      // Stop preview and verify terminal end event + sidecar abort
      const stopRes = await app.request(`/api/tasks/${task!.id}/preview/stop`, { method: "POST" });
      assert.equal(stopRes.status, 200);
      await readUntil("event: end");
      await reader.cancel().catch(() => undefined);

      assert.equal(sidecarAborted, true);
      assert.equal(busKinds.includes("agent_output"), false);
    } finally {
      unsubscribeBus();
    }
  });

  it("backfills worker service logs and terminal sidecar logs from CloudWatch snapshot when memory buffer is empty", async () => {
    const { executionPlane, deps, workflow, app } = setupHarness();
    const configWithSidecar = ProjectConfigV3Schema.parse({
      version: 3,
      runtime: {
        sidecars: [{ name: "postgres", image: "postgres:16-alpine", ports: [5432] }],
      },
      components: [{ id: "web", name: "Web" }],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false },
        { id: "development", name: "Development", kind: "DEVELOPMENT" },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
      preview: {
        componentId: "web",
        processes: [
          { name: "backend", command: "node be.mjs", readyUrl: "http://127.0.0.1:8080", readyTimeoutSec: 30 },
          { name: "frontend", command: "node fe.mjs", readyUrl: "http://127.0.0.1:4200", readyTimeoutSec: 30 },
        ],
        expose: { port: 4200 },
      },
    });

    const origForProject = deps.registry.forProject.bind(deps.registry);
    deps.registry.forProject = async (projectIdOrSlug) => {
      const rt = await origForProject(projectIdOrSlug);
      if (!rt) return null;
      return { ...rt, secrets: { ...rt.secrets, DB_SECRET: "super-secret-value-123" } };
    };

    const snapshotCalls: Array<{ services: readonly string[]; sidecars: readonly string[] }> = [];
    executionPlane.readPreviewLogsSnapshot = async ({ services, sidecars = [] }) => {
      snapshotCalls.push({ services, sidecars });
      return [
        ...(services.includes("backend")
          ? [
              {
                service: "backend",
                stream: "stdout" as const,
                line: "backend booted with super-secret-value-123",
                at: "2026-12-04T06:00:01.000Z",
              },
            ]
          : []),
        ...(sidecars.includes("postgres")
          ? [
              {
                service: "postgres",
                stream: "stdout" as const,
                line: "pg ready with super-secret-value-123",
                at: "2026-12-04T06:00:00.000Z",
              },
            ]
          : []),
      ];
    };

    const slug = `prev-backfill-${Date.now().toString(36)}`;
    const [proj] = await db
      .insert(projects)
      .values({
        slug,
        name: "Preview Backfill Test",
        owner: "org",
        repo: "app",
        config: configWithSidecar,
        configHash: hashProjectConfig(configWithSidecar),
      })
      .returning();
    createdProjectIds.push(proj!.id);

    const [task] = await db
      .insert(tasks)
      .values({
        projectId: proj!.id,
        title: "Preview Backfill Task",
        stageId: "human-review",
        stageKind: "HUMAN_REVIEW",
        status: "WAITING",
        branchName: "task/1-preview-backfill",
        configHash: proj!.configHash,
        configSnapshot: configWithSidecar,
      })
      .returning();

    const startRes = await app.request(`/api/tasks/${task!.id}/preview/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 201);

    await waitFor(async () => {
      const detail = await workflow.taskDetail(task!.id);
      return detail.preview?.status === "RUNNING" ? detail.preview : null;
    });

    // Simulate an API restart dropping the in-memory serviceLogs buffer while preview is still running.
    workflow.preview.dropLogsForTask(task!.id);

    const activeSse = await app.request(`/api/tasks/${task!.id}/preview/logs`);
    assert.equal(activeSse.status, 200);
    const activeReader = activeSse.body!.getReader();
    const decoder = new TextDecoder();
    let activeText = "";
    const deadline = Date.now() + 5_000;
    while (!activeText.includes("backend booted with <REDACTED>") && Date.now() < deadline) {
      const chunk = await activeReader.read();
      if (chunk.done) break;
      activeText += decoder.decode(chunk.value, { stream: true });
    }
    await activeReader.cancel().catch(() => undefined);

    assert.match(activeText, /backend booted with <REDACTED>/);
    assert.equal(activeText.includes("super-secret-value-123"), false);
    assert.deepEqual(snapshotCalls[0], { services: ["backend", "frontend"], sidecars: [] });

    // Now stop the preview, keep memory empty, and verify terminal backfill includes both services + sidecars.
    const stopRes = await app.request(`/api/tasks/${task!.id}/preview/stop`, { method: "POST" });
    assert.equal(stopRes.status, 200);
    workflow.preview.dropLogsForTask(task!.id);

    const stoppedSse = await app.request(`/api/tasks/${task!.id}/preview/logs`);
    assert.equal(stoppedSse.status, 200);
    const stoppedText = await stoppedSse.text();
    assert.match(stoppedText, /backend booted with <REDACTED>/);
    assert.match(stoppedText, /pg ready with <REDACTED>/);
    assert.match(stoppedText, /event: end/);
    assert.equal(stoppedText.includes("super-secret-value-123"), false);
    assert.deepEqual(snapshotCalls[1], { services: ["backend", "frontend"], sidecars: ["postgres"] });
  });
});
