import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { eq, inArray } from "drizzle-orm";
import {
  MAX_CONCURRENT_PREVIEWS_ERROR_CODE,
  ProjectConfigV3Schema,
  WorkerCompletePayloadSchema,
  hashProjectConfig,
  type PreviewLogLine,
  type TaskDetail,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { organizations, projects, taskPreviews, tasks } from "../db/schema.js";
import { createDbScope, type DbScope, type DbTx } from "../db/tenant.js";
import { env } from "../env.js";
import { HttpError } from "../errors.js";
import { EventBus } from "../events/bus.js";
import { verifyRunToken } from "../execution/run-tokens.js";
import { FakeExecutionPlane } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { createDeps } from "../pipeline/deps.js";
import { createProjectRecord, deleteProjectRecord } from "../pipeline/projects-service.js";
import { WorkflowService } from "../pipeline/workflow.js";
import { PreviewService } from "./service.js";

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
  const createdOrgIds: string[] = [];
  const dbScope = createDbScope(db);

  before(async () => {
    await runMigrations();
    // Clean up any leftover STARTING/RUNNING preview rows from prior interrupted test runs
    // so global MAX_CONCURRENT_PREVIEWS capacity is deterministic.
    await db
      .update(taskPreviews)
      .set({ status: "STOPPED", stopReason: "Cleaned up prior test run", stoppedAt: new Date() })
      .where(inArray(taskPreviews.status, ["STARTING", "RUNNING"]));
  });

  after(async () => {
    for (const orgId of createdOrgIds) {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    }
    await closeDb();
  });

  async function seedOrg(label = "org") {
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
    return { orgId, orgSlug };
  }

  function setupHarness(opts?: { autoStart?: boolean }) {
    const bus = new EventBus();
    const executionPlane = new FakeExecutionPlane({ stepDelayMs: 25 });
    const artifacts = new LocalFsArtifactStore(path.join(os.tmpdir(), `sdlc-prev-test-${Date.now()}`));
    const registry = new ProjectRegistry({
      fakes: true,
      env,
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
      artifacts,
      registry,
      runTokenSecret: "preview-service-test-secret",
    });
    const workflow = new WorkflowService(deps, { controlPlanePublicUrl: "https://sdlc.example.com" });
    executionPlane.setCallbacks({
      getRunSpec: async (runId) =>
        (await workflow.getRunSpec(runId)) ?? (await workflow.preview.getRunSpecForPreview(runId)),
      onLogs: async (runId, batch) =>
        (await workflow.preview.isPreviewRun(runId))
          ? workflow.preview.onPreviewLogs(runId, batch)
          : workflow.onWorkerLogs(runId, batch),
      onComplete: async (runId, payload) =>
        (await workflow.preview.isPreviewRun(runId))
          ? workflow.preview.onPreviewComplete(runId, payload)
          : workflow.onWorkerComplete(runId, payload),
      getRunControl: async (runId) =>
        (await workflow.getWorkerControl(runId)) ?? (await workflow.preview.getPreviewControl(runId)),
      onRunState: (runId, report) => workflow.handleWorkerState(runId, report),
      onProxyUsage: (runId, delta) => workflow.recordProxyUsage(runId, delta),
      onPreviewReady: (runId, payload) => workflow.preview.onPreviewReady(runId, payload),
    });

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

    return { bus, executionPlane, deps, workflow, config };
  }

  it("supports on-demand start, ready transition, session ticket mint, extend, manual stop, and TTL expiration", async () => {
    const { workflow, config, executionPlane } = setupHarness();
    const { orgId } = await seedOrg("prev-life");
    const otherOrgId = randomUUID();
    const slug = `prev-test-${Date.now().toString(36)}`;
    const [proj] = await db
      .insert(projects)
      .values({
        orgId,
        slug,
        previewSlug: `${slug}-pv`,
        name: "Preview Test",
        owner: "org",
        repo: "app",
        config,
        configHash: hashProjectConfig(config),
      })
      .returning();

    const [task] = await db
      .insert(tasks)
      .values({
        orgId,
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

    // Cross-org access must fail/return null
    assert.equal(await workflow.preview.getLatestForTask(otherOrgId, task!.id), null);
    await assert.rejects(() => workflow.preview.startPreview(otherOrgId, task!.id), /Task not found/);

    // Start preview
    const started = await workflow.preview.startPreview(orgId, task!.id, {});
    assert.equal(started.orgId, orgId);
    assert.equal(started.status, "STARTING");

    // Wait for fake worker to report preview-ready
    const running = await waitFor(async () => {
      const detail = await workflow.taskDetail(orgId, task!.id);
      return detail.preview?.status === "RUNNING" ? detail.preview : null;
    });
    assert.equal(running.slug, started.slug);
    assert.equal(running.orgId, orgId);

    // Mint open session URL
    const sess = await workflow.preview.createOpenSession(orgId, task!.id);
    assert.match(sess.url, /\/__sdlc_preview_auth\?ticket=/);

    // Extend TTL
    const beforeExp = new Date(running.expiresAt).getTime();
    const extended = await workflow.preview.extendPreview(orgId, task!.id, 30);
    assert.ok(new Date(extended.expiresAt).getTime() > beforeExp);

    // Stop preview
    const stopped = await workflow.preview.stopPreview(orgId, task!.id);
    assert.equal(stopped?.status, "STOPPED");

    // Restart preview & simulate TTL expiration via reconciler
    const restarted = await workflow.preview.startPreview(orgId, task!.id, { ttlMinutes: 15 });
    const ready2 = await waitFor(async () => {
      const p = await workflow.preview.getLatestForTask(orgId, task!.id);
      return p?.id === restarted.id && p.status === "RUNNING" ? p : null;
    });

    await db
      .update(taskPreviews)
      .set({ expiresAt: new Date(Date.now() - 5_000) })
      .where(eq(taskPreviews.id, ready2.id));

    await workflow.preview.reconcilePreviews();
    const expired = await workflow.preview.getLatestForTask(orgId, task!.id);
    assert.equal(expired?.status, "STOPPED");
    assert.equal(expired?.error, "Preview TTL expired");
    await executionPlane.sweepOrphans(new Set());
  });

  it("enforces MAX_CONCURRENT_PREVIEWS globally across orgs without leaking tenant info", async () => {
    const { deps, config } = setupHarness();
    const previewLimited = new PreviewService(deps, {
      maxConcurrentPreviews: 1,
    });

    const orgA = await seedOrg("prev-cap-a");
    const orgB = await seedOrg("prev-cap-b");
    const slugA = `prev-cap-a-${Date.now().toString(36)}`;
    const slugB = `prev-cap-b-${Date.now().toString(36)}`;
    const [projA] = await db
      .insert(projects)
      .values({
        orgId: orgA.orgId,
        slug: slugA,
        previewSlug: `${slugA}-pv`,
        name: "Preview Cap A",
        owner: "orgA",
        repo: "app",
        config,
        configHash: hashProjectConfig(config),
      })
      .returning();
    const [projB] = await db
      .insert(projects)
      .values({
        orgId: orgB.orgId,
        slug: slugB,
        previewSlug: `${slugB}-pv`,
        name: "Preview Cap B",
        owner: "orgB",
        repo: "app",
        config,
        configHash: hashProjectConfig(config),
      })
      .returning();

    const [t1] = await db
      .insert(tasks)
      .values({
        orgId: orgA.orgId,
        projectId: projA!.id,
        title: "T1",
        stageId: "human-review",
        stageKind: "HUMAN_REVIEW",
        status: "WAITING",
        branchName: "task/cap-1",
        configHash: projA!.configHash,
        configSnapshot: config,
      })
      .returning();

    const [t2] = await db
      .insert(tasks)
      .values({
        orgId: orgB.orgId,
        projectId: projB!.id,
        title: "T2",
        stageId: "human-review",
        stageKind: "HUMAN_REVIEW",
        status: "WAITING",
        branchName: "task/cap-2",
        configHash: projB!.configHash,
        configSnapshot: config,
      })
      .returning();

    // Deterministic under parallel test files sharing one database: other files may create (or stop)
    // previews at any moment, which can only raise the platform-wide count. So org A's occupying
    // preview is inserted directly, in STARTING (which must count too), instead of being started
    // through the capped service, and no other test's previews are touched.
    const [occupying] = await db
      .insert(taskPreviews)
      .values({
        orgId: orgA.orgId,
        taskId: t1!.id,
        projectId: projA!.id,
        slug: `cap${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        status: "STARTING",
        branchName: "task/cap-1",
        targetPort: 5173,
        expiresAt: new Date(Date.now() + 30 * 60_000),
      })
      .returning();

    try {
      await assert.rejects(
        () => previewLimited.startPreview(orgB.orgId, t2!.id),
        (err: unknown) => {
          const httpErr = err as { status?: number; code?: string; message?: string };
          return (
            httpErr?.status === 429 &&
            httpErr?.code === MAX_CONCURRENT_PREVIEWS_ERROR_CODE &&
            /Platform preview capacity/.test(httpErr?.message ?? "") &&
            !(httpErr?.message ?? "").includes("Preview Cap A")
          );
        },
      );
      assert.equal(await previewLimited.getLatestForTask(orgB.orgId, t2!.id), null);
    } finally {
      await db.delete(taskPreviews).where(eq(taskPreviews.id, occupying!.id));
    }
  });

  it("enforces a per-org preview cap alongside the global cap", async () => {
    const { deps, config } = setupHarness();
    // A global cap far above anything parallel test files can create isolates the per-org check.
    const service = new PreviewService(deps, { maxConcurrentPreviews: 1_000_000, maxConcurrentPreviewsPerOrg: 1 });
    assert.equal(
      (new PreviewService(deps, { maxConcurrentPreviews: 1 }) as unknown as { maxConcurrentPreviewsPerOrg: number })
        .maxConcurrentPreviewsPerOrg,
      1,
      "default per-org cap is at least 1",
    );
    assert.equal(
      (new PreviewService(deps, { maxConcurrentPreviews: 5 }) as unknown as { maxConcurrentPreviewsPerOrg: number })
        .maxConcurrentPreviewsPerOrg,
      3,
      "default per-org cap is half the global cap, rounded up",
    );

    const seedTask = async (label: string, count: number) => {
      const org = await seedOrg(label);
      const slug = `${label}-${randomUUID().slice(0, 8)}`;
      const [proj] = await db
        .insert(projects)
        .values({
          orgId: org.orgId,
          slug,
          previewSlug: `${slug}-pv`,
          name: label,
          owner: "org",
          repo: "app",
          config,
          configHash: hashProjectConfig(config),
        })
        .returning();
      const rows = await db
        .insert(tasks)
        .values(
          Array.from({ length: count }, (_, i) => ({
            orgId: org.orgId,
            projectId: proj!.id,
            title: `T${i}`,
            stageId: "human-review",
            stageKind: "HUMAN_REVIEW" as const,
            status: "WAITING" as const,
            branchName: `task/org-cap-${i}`,
            configHash: proj!.configHash,
            configSnapshot: config,
          })),
        )
        .returning();
      return { orgId: org.orgId, taskIds: rows.map((r) => r.id) };
    };

    const a = await seedTask("prev-orgcap-a", 2);
    const b = await seedTask("prev-orgcap-b", 1);

    await service.startPreview(a.orgId, a.taskIds[0]!);
    await assert.rejects(
      () => service.startPreview(a.orgId, a.taskIds[1]!),
      (err: unknown) => {
        const httpErr = err as { status?: number; code?: string; message?: string };
        return (
          httpErr?.status === 429 &&
          httpErr?.code === MAX_CONCURRENT_PREVIEWS_ERROR_CODE &&
          /Your organization/.test(httpErr?.message ?? "")
        );
      },
    );
    // Another org is unaffected by org A being at its cap.
    const startedB = await service.startPreview(b.orgId, b.taskIds[0]!);
    assert.equal(startedB.orgId, b.orgId);

    await service.stopPreview(a.orgId, a.taskIds[0]!);
    await service.stopPreview(b.orgId, b.taskIds[0]!);
    // Capacity is released once the first preview stops.
    const again = await service.startPreview(a.orgId, a.taskIds[1]!);
    assert.equal(again.status, "STARTING");
    await service.stopPreview(a.orgId, a.taskIds[1]!);
  });

  it("caps a preview's total lifetime across repeated extensions", async () => {
    const { deps, config } = setupHarness();
    const service = new PreviewService(deps, {
      maxConcurrentPreviews: 1_000_000,
      maxConcurrentPreviewsPerOrg: 5,
      maxPreviewTotalLifetimeMinutes: 60,
    });
    const org = await seedOrg("prev-life-cap");
    const slug = `prev-life-cap-${randomUUID().slice(0, 8)}`;
    const [proj] = await db
      .insert(projects)
      .values({
        orgId: org.orgId,
        slug,
        previewSlug: `${slug}-pv`,
        name: "Lifetime Cap",
        owner: "org",
        repo: "app",
        config,
        configHash: hashProjectConfig(config),
      })
      .returning();
    const [task] = await db
      .insert(tasks)
      .values({
        orgId: org.orgId,
        projectId: proj!.id,
        title: "T",
        stageId: "human-review",
        stageKind: "HUMAN_REVIEW",
        status: "WAITING",
        branchName: "task/life-cap",
        configHash: proj!.configHash,
        configSnapshot: config,
      })
      .returning();

    const started = await service.startPreview(org.orgId, task!.id, { ttlMinutes: 30 });
    const createdMs = new Date(started.createdAt).getTime();
    const capMs = createdMs + 60 * 60_000;

    const first = await service.extendPreview(org.orgId, task!.id, 20);
    assert.ok(new Date(first.expiresAt).getTime() < capMs);
    // 50 + 30 would be 80 minutes: clamped to the 60-minute lifetime.
    const second = await service.extendPreview(org.orgId, task!.id, 30);
    assert.equal(new Date(second.expiresAt).getTime(), capMs);
    await assert.rejects(
      () => service.extendPreviewById(org.orgId, started.id, 30),
      (err: unknown) => (err as { status?: number }).status === 409 && /maximum total lifetime/.test(String(err)),
    );
    const final = await service.getById(org.orgId, started.id);
    assert.equal(new Date(final!.expiresAt).getTime(), capMs);
    await service.stopPreview(org.orgId, task!.id);
  });

  it("bounds the host cache, rejects invalid slugs before any query, and serves cached misses from memory", async () => {
    const { deps } = setupHarness();
    let queries = 0;
    const countingScope: DbScope = {
      forOrg: (orgId) => deps.dbScope.forOrg(orgId),
      system: () => {
        const inner = deps.dbScope.system();
        return {
          transaction: <T>(fn: (tx: DbTx) => Promise<T>) => inner.transaction(fn),
          query: <T>(fn: (tx: DbTx) => Promise<T>) => {
            queries += 1;
            return inner.query(fn);
          },
        };
      },
    };
    const service = new PreviewService({ ...deps, dbScope: countingScope }, { hostCacheMaxEntries: 5 });

    for (const bad of ["", "  ", "UPPER_case", "a..b", "-lead", "trail-", "a b", "x".repeat(64), "a/b", "a%00b"]) {
      assert.equal(await service.resolvePreviewHost(bad), null);
    }
    assert.equal(queries, 0, "syntactically invalid slugs never reach the database");
    assert.equal(service.hostCacheSize, 0, "invalid slugs are not cached");

    for (let i = 0; i < 50; i += 1) {
      assert.equal(await service.resolvePreviewHost(`missing${randomUUID().replace(/-/g, "").slice(0, 9)}`), null);
      assert.ok(service.hostCacheSize <= 5, "cache never exceeds its bound");
    }
    assert.equal(service.hostCacheSize, 5);

    // A cached miss is served from memory...
    const miss = `missing${randomUUID().replace(/-/g, "").slice(0, 9)}`;
    await service.resolvePreviewHost(miss);
    const afterFirst = queries;
    await service.resolvePreviewHost(miss);
    assert.equal(queries, afterFirst);
  });

  it("auto-starts preview on HUMAN_REVIEW when enabled and auto-stops on approval", async () => {
    const { deps, workflow, config } = setupHarness({ autoStart: true });
    const { orgId, orgSlug } = await seedOrg("prev-auto");
    const slug = `prev-auto-${Date.now().toString(36)}`;
    const project = await createProjectRecord(deps, orgId, orgSlug, {
      slug,
      name: "Preview Auto",
      repository: { owner: "org", repo: "app", defaultBranch: "main" },
      config,
      secrets: { GITHUB_TOKEN: "ghp_fake_preview_token" },
    });

    const created = await workflow.createTask(orgId, {
      projectId: project.id,
      title: "Auto preview task",
    });

    await workflow.start(orgId, created.id);

    const detail = await waitFor<TaskDetail>(async () => {
      const d = await workflow.taskDetail(orgId, created.id);
      return d.stageKind === "HUMAN_REVIEW" && d.status === "WAITING" && d.preview?.status === "RUNNING"
        ? d
        : null;
    });
    assert.equal(detail.preview?.status, "RUNNING");

    const pendingApproval = detail.approvals.find((a) => a.status === "PENDING");
    assert.ok(pendingApproval);

    await workflow.decideApproval(orgId, created.id, pendingApproval.id, { decision: "APPROVED" });

    await waitFor(async () => {
      const d = await workflow.taskDetail(orgId, created.id);
      return d.stageKind === "DONE" && d.preview?.status === "STOPPED" ? d : null;
    });
  });

  it("inherits runtime.config.preview when task.configSnapshot predates preview config", async () => {
    const { deps, workflow, config } = setupHarness({ autoStart: false });
    const { orgId, orgSlug } = await seedOrg("prev-fb");
    const slug = `prev-fallback-${Date.now().toString(36)}`;
    const project = await createProjectRecord(deps, orgId, orgSlug, {
      slug,
      name: "Preview Fallback",
      repository: { owner: "org", repo: "app", defaultBranch: "main" },
      config,
      secrets: { GITHUB_TOKEN: "ghp_fake_preview_token" },
    });

    const { preview: _omitted, ...legacyConfig } = config;
    const [legacyTask] = await db
      .insert(tasks)
      .values({
        orgId,
        projectId: project.id,
        title: "Legacy snapshot task",
        stageId: "human-review",
        stageKind: "HUMAN_REVIEW",
        status: "WAITING",
        branchName: "sdlc/legacy-task",
        configHash: hashProjectConfig(legacyConfig as typeof config),
        configSnapshot: JSON.stringify(legacyConfig),
      })
      .returning();

    const started = await workflow.preview.startPreview(orgId, legacyTask!.id, {});
    assert.equal(started.status, "STARTING");
    const spec = await workflow.preview.getRunSpecForPreview(started.id);
    assert.ok(spec);
    assert.equal(spec.runKind, "PREVIEW");
    assert.match(spec.previewReadyUrl ?? "", new RegExp(`/internal/runs/${started.id}/preview-ready$`));
    assert.equal(spec.config.preview?.processes[0]?.readyUrl, "http://127.0.0.1:5173");

    await waitFor(async () => {
      const d = await workflow.taskDetail(orgId, legacyTask!.id);
      return d.preview?.status === "RUNNING" ? d : null;
    });

    await workflow.preview.stopPreview(orgId, legacyTask!.id);
  });

  it("supports promoting, atomically swapping, demoting, and auto-unpinning a project's Main Preview using previewSlug", async () => {
    const { deps, workflow, config } = setupHarness({ autoStart: false });
    const { orgId, orgSlug } = await seedOrg("prev-main");
    const slug = `prev-main-${Date.now().toString(36)}`;
    const project = await createProjectRecord(deps, orgId, orgSlug, {
      slug,
      name: "Preview Main",
      repository: { owner: "org", repo: "app", defaultBranch: "main" },
      config,
      secrets: { GITHUB_TOKEN: "ghp_fake_preview_token" },
    });
    const initialMain = await workflow.preview.getProjectMainPreview(orgId, project.id);
    assert.ok(initialMain.mainUrl?.includes(`preview-${project.previewSlug}.`));
    assert.equal(initialMain.preview, null);

    // Cross-org access to main preview must fail
    await assert.rejects(() => workflow.preview.getProjectMainPreview(randomUUID(), project.id), /not found/i);

    const [taskA, taskB] = await db
      .insert(tasks)
      .values([
        {
          orgId,
          projectId: project.id,
          title: "Task A",
          stageId: "human-review",
          stageKind: "HUMAN_REVIEW",
          status: "WAITING",
          branchName: "task/1-a",
          configHash: hashProjectConfig(config),
          configSnapshot: config,
        },
        {
          orgId,
          projectId: project.id,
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

    await workflow.preview.startPreview(orgId, taskA!.id);
    await workflow.preview.startPreview(orgId, taskB!.id);

    await waitFor(async () => {
      const [a, b] = await Promise.all([
        workflow.taskDetail(orgId, taskA!.id),
        workflow.taskDetail(orgId, taskB!.id),
      ]);
      return a.preview?.status === "RUNNING" && b.preview?.status === "RUNNING" ? true : null;
    });

    // Promote Task A -> isMain=true, mainUrl set using previewSlug, PREVIEW_PROMOTED emitted
    const promotedA = await workflow.preview.promotePreview(orgId, taskA!.id);
    assert.equal(promotedA.isMain, true);
    assert.ok(promotedA.promotedAt);
    assert.ok(promotedA.mainUrl?.includes(`preview-${project.previewSlug}.`));

    const mainAfterA = await workflow.preview.getProjectMainPreview(orgId, project.id);
    assert.equal(mainAfterA.taskTitle, "Task A");
    assert.equal(mainAfterA.preview?.taskId, taskA!.id);
    assert.equal(mainAfterA.preview?.isMain, true);

    // Task session with target="main" and project main session both return preview-<previewSlug> ticket URL
    const taskMainSession = await workflow.preview.createOpenSession(orgId, taskA!.id, "main");
    assert.match(taskMainSession.url, new RegExp(`preview-${project.previewSlug}\\.`));

    const projMainSession = await workflow.preview.createProjectMainOpenSession(orgId, project.id);
    assert.match(projMainSession.url, new RegExp(`preview-${project.previewSlug}\\.`));

    // Promote Task B -> atomically demotes Task A (still RUNNING) and promotes Task B
    const promotedB = await workflow.preview.promotePreview(orgId, taskB!.id);
    assert.equal(promotedB.isMain, true);

    // Idempotent re-promote
    const repromoteB = await workflow.preview.promotePreview(orgId, taskB!.id);
    assert.equal(repromoteB.isMain, true);

    const detailA = await workflow.taskDetail(orgId, taskA!.id);
    const detailB = await workflow.taskDetail(orgId, taskB!.id);
    assert.equal(detailA.preview?.status, "RUNNING");
    assert.equal(detailA.preview?.isMain, false);
    assert.ok(detailA.events.some((e) => e.type === "PREVIEW_PROMOTED"));
    assert.ok(detailA.events.some((e) => e.type === "PREVIEW_DEMOTED"));
    assert.equal(detailB.preview?.isMain, true);
    assert.ok(detailB.events.some((e) => e.type === "PREVIEW_PROMOTED"));

    const resolvedHost = await workflow.preview.resolvePreviewHost(project.previewSlug);
    assert.equal(resolvedHost?.kind, "project_main");
    assert.equal(resolvedHost?.orgId, orgId);
    assert.equal(resolvedHost?.preview?.taskId, taskB!.id);

    // Demote via project endpoint -> keeps container RUNNING, unpins main
    const demotedProj = await workflow.preview.demoteProjectMainPreview(orgId, project.id);
    assert.equal(demotedProj.preview, null);
    assert.equal((await workflow.taskDetail(orgId, taskB!.id)).preview?.status, "RUNNING");
    assert.equal((await workflow.taskDetail(orgId, taskB!.id)).preview?.isMain, false);

    // Promote Task B again, then stop it -> auto-unpins main
    await workflow.preview.promotePreview(orgId, taskB!.id);
    await workflow.preview.stopPreview(orgId, taskB!.id);
    const mainAfterStop = await workflow.preview.getProjectMainPreview(orgId, project.id);
    assert.equal(mainAfterStop.preview, null);

    await workflow.preview.stopPreview(orgId, taskA!.id);
  });

  it("buffers and streams preview service logs with secret redaction and without polluting EventBus", async () => {
    const { bus, deps, workflow } = setupHarness();
    const { orgId } = await seedOrg("prev-logs");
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
    deps.registry.forProject = async (reqOrgId, projectIdOrSlug) => {
      const rt = await origForProject(reqOrgId, projectIdOrSlug);
      return { ...rt, secrets: { ...rt.secrets, DB_SECRET: "super-secret-value-123" } };
    };

    const busKinds: string[] = [];
    const unsubscribeBus = bus.subscribe((msg) => {
      busKinds.push(msg.kind);
    });

    try {
      const slug = `prev-logs-${Date.now().toString(36)}`;
      const [proj] = await db
        .insert(projects)
        .values({
          orgId,
          slug,
          previewSlug: `${slug}-pv`,
          name: "Preview Logs Test",
          owner: "org",
          repo: "app",
          config: configWithSidecar,
          configHash: hashProjectConfig(configWithSidecar),
        })
        .returning();

      const [task] = await db
        .insert(tasks)
        .values({
          orgId,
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

      await workflow.preview.startPreview(orgId, task!.id, {});

      const running = await waitFor(async () => {
        const detail = await workflow.taskDetail(orgId, task!.id);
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

      const ctx = await workflow.preview.getPreviewLogsContext(orgId, task!.id);
      assert.equal(ctx.preview?.id, running.id);
      assert.deepEqual(ctx.services, ["web"]);
      assert.deepEqual(ctx.sidecars, ["postgres"]);
      assert.ok(ctx.secretValues.includes("super-secret-value-123"));

      // Cross-org log context must fail
      await assert.rejects(() => workflow.preview.getPreviewLogsContext(randomUUID(), task!.id), /Task not found/);

      const buffered = workflow.preview.getBufferedServiceLogs(running.id);
      assert.ok(buffered.some((l) => l.line === "server booted with <REDACTED>"));
      assert.equal(buffered.some((l) => l.line.includes("super-secret-value-123")), false);
      assert.equal(buffered.some((l) => l.line.includes("worker-agent internal")), false);
      assert.equal(buffered.some((l) => l.line.includes("[fake-worker] Starting PREVIEW")), false);

      const liveLines: PreviewLogLine[] = [];
      let ended = false;
      const unsubLogs = workflow.preview.subscribeServiceLogs(
        running.id,
        (line) => {
          liveLines.push(line);
        },
        () => {
          ended = true;
        },
      );

      // Push a live stderr line while subscribed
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
      assert.equal(liveLines.length, 1);
      assert.equal(liveLines[0]?.stream, "stderr");
      assert.equal(liveLines[0]?.line, "runtime warning <REDACTED>");

      // Stop preview and verify terminal end event
      await workflow.preview.stopPreview(orgId, task!.id);
      unsubLogs();
      assert.equal(ended, true);
      assert.equal(busKinds.includes("agent_output"), false);
    } finally {
      unsubscribeBus();
    }
  });

  it("exposes services, sidecars, and secrets on getPreviewLogsContext for backfill snapshot", async () => {
    const { deps, workflow } = setupHarness();
    const { orgId } = await seedOrg("prev-bf");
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
    deps.registry.forProject = async (reqOrgId, projectIdOrSlug) => {
      const rt = await origForProject(reqOrgId, projectIdOrSlug);
      return { ...rt, secrets: { ...rt.secrets, DB_SECRET: "super-secret-value-123" } };
    };

    const slug = `prev-backfill-${Date.now().toString(36)}`;
    const [proj] = await db
      .insert(projects)
      .values({
        orgId,
        slug,
        previewSlug: `${slug}-pv`,
        name: "Preview Backfill Test",
        owner: "org",
        repo: "app",
        config: configWithSidecar,
        configHash: hashProjectConfig(configWithSidecar),
      })
      .returning();

    const [task] = await db
      .insert(tasks)
      .values({
        orgId,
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

    await workflow.preview.startPreview(orgId, task!.id, {});

    await waitFor(async () => {
      const detail = await workflow.taskDetail(orgId, task!.id);
      return detail.preview?.status === "RUNNING" ? detail.preview : null;
    });

    // Drop in-memory buffer and verify logs context still exposes services, sidecars, and secrets
    workflow.preview.dropLogsForTask(task!.id);
    const activeCtx = await workflow.preview.getPreviewLogsContext(orgId, task!.id);
    assert.equal(activeCtx.preview?.status, "RUNNING");
    assert.deepEqual(activeCtx.services, ["backend", "frontend"]);
    assert.deepEqual(activeCtx.sidecars, ["postgres"]);
    assert.ok(activeCtx.secretValues.includes("super-secret-value-123"));
    assert.equal(workflow.preview.getBufferedServiceLogs(activeCtx.preview!.id).length, 0);

    await workflow.preview.stopPreview(orgId, task!.id);
  });

  it("starts, opens, extends, promotes, logs, reconciles, and deletes standalone project previews without any task", async () => {
    const { executionPlane, deps, workflow, config } = setupHarness();
    const { orgId, orgSlug } = await seedOrg("prev-standalone");
    const slug = `standalone-${Date.now().toString(36)}`;
    const project = await createProjectRecord(deps, orgId, orgSlug, {
      slug,
      name: "Standalone Preview Project",
      repository: { owner: "acme", repo: "standalone-app", defaultBranch: "main" },
      config,
      maxConcurrentTasks: 3,
    });

    // Zero tasks exist for this project; start standalone preview on defaultBranch
    const started = await workflow.preview.startProjectPreview(orgId, project.id, {});
    assert.equal(started.taskId, null);
    assert.equal(started.projectId, project.id);
    assert.equal(started.branchName, "main");
    assert.equal(started.status, "STARTING");

    // Idempotent for same project + branch while active
    const dup = await workflow.preview.startProjectPreview(orgId, project.id, { branchName: "main" });
    assert.equal(dup.id, started.id);

    // Clear in-memory RunSpec cache to verify DB fallback reconstruction for taskId === null
    (workflow.preview as unknown as { activeRunSpecs: Map<string, unknown> }).activeRunSpecs.delete(started.id);
    const rebuiltSpec = await workflow.preview.getRunSpecForPreview(started.id);
    assert.ok(rebuiltSpec);
    assert.equal(rebuiltSpec.runKind, "PREVIEW");
    assert.equal(rebuiltSpec.repo.branchName, "main");

    // Wait for FakeExecutionPlane -> RUNNING
    const running = await waitFor(async () => {
      const p = await workflow.preview.getLatestStandaloneForProject(orgId, project.id);
      return p?.status === "RUNNING" ? p : null;
    });
    assert.equal(running.taskId, null);

    // Create signed session URL for standalone preview
    const session = await workflow.preview.createStandaloneOpenSessionForProject(orgId, project.id, "task");
    assert.ok(session.url.includes("/__sdlc_preview_auth?ticket="));

    // Extend TTL
    const extended = await workflow.preview.extendStandalonePreviewForProject(orgId, project.id, 45);
    assert.ok(Date.parse(extended.expiresAt) > Date.parse(running.expiresAt));

    // Promote standalone preview to Main Preview
    const promoted = await workflow.preview.promoteStandalonePreviewForProject(orgId, project.id);
    assert.equal(promoted.isMain, true);
    assert.ok(promoted.mainUrl);

    const mainInfo = await workflow.preview.getProjectMainPreview(orgId, project.id);
    assert.equal(mainInfo.preview?.id, started.id);
    assert.equal(mainInfo.preview?.taskId, null);
    assert.equal(mainInfo.taskTitle, null);

    // Logs context & buffered service logs work for standalone preview
    await workflow.preview.onPreviewLogs(started.id, {
      runId: started.id,
      entries: [{ seq: 0, source: "web", stream: "stdout", line: "Standalone boot ok", at: new Date().toISOString() }],
    });
    const logCtx = await workflow.preview.getProjectPreviewLogsContext(orgId, project.id);
    assert.equal(logCtx.preview?.id, started.id);
    assert.deepEqual(logCtx.services, ["web"]);
    assert.ok(
      workflow.preview.getBufferedServiceLogs(started.id).some((l) => l.line.includes("Standalone boot ok")),
    );

    // Starting a second standalone preview on a feature branch works independently
    const branchPreview = await workflow.preview.startProjectPreview(orgId, project.id, {
      branchName: "feat/no-task",
    });
    assert.notEqual(branchPreview.id, started.id);
    assert.equal(branchPreview.branchName, "feat/no-task");
    await waitFor(async () => {
      const p = await workflow.preview.getById(orgId, branchPreview.id);
      return p?.status === "RUNNING" ? p : null;
    });

    const list = await workflow.preview.listStandaloneForProject(orgId, project.id);
    assert.equal(list.length, 2);

    // Reconcile expired standalone preview (taskId === null) without EventBus FK crash
    await db
      .update(taskPreviews)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(taskPreviews.id, branchPreview.id));
    await workflow.preview.reconcilePreviews();
    const expiredAfter = await workflow.preview.getById(orgId, branchPreview.id);
    assert.equal(expiredAfter?.status, "STOPPED");

    // Deleting the project cleanly stops any remaining active standalone previews
    const mainExecRef = (
      await db
        .select({ executionRef: taskPreviews.executionRef })
        .from(taskPreviews)
        .where(eq(taskPreviews.id, started.id))
        .limit(1)
    )[0]?.executionRef;
    await deleteProjectRecord(deps, workflow, orgId, project.id);
    if (mainExecRef) {
      const inspected = await executionPlane.inspect(mainExecRef);
      assert.notEqual(inspected.state, "RUNNING");
    }
  });

  describe("settling previews", () => {
    async function seedActivePreview(label: string, overrides: Partial<typeof taskPreviews.$inferInsert> = {}) {
      const harness = setupHarness();
      const { orgId } = await seedOrg(label);
      const slug = `${label}-${randomUUID().slice(0, 8)}`;
      const [project] = await db
        .insert(projects)
        .values({
          orgId,
          slug,
          previewSlug: `${slug}-pv`,
          name: label,
          owner: "org",
          repo: "app",
          config: harness.config,
          configHash: hashProjectConfig(harness.config),
        })
        .returning();
      assert.ok(project);
      const old = new Date(Date.now() - 60_000);
      const [preview] = await db
        .insert(taskPreviews)
        .values({
          orgId,
          projectId: project.id,
          slug: randomUUID().replaceAll("-", "").slice(0, 8),
          status: "RUNNING",
          branchName: "main",
          targetPort: 5173,
          ttlMinutes: 30,
          expiresAt: new Date(Date.now() + 600_000),
          createdAt: old,
          startedAt: old,
          ...overrides,
        })
        .returning();
      assert.ok(preview);
      let ends = 0;
      harness.workflow.preview.subscribeServiceLogs(preview.id, () => undefined, () => {
        ends += 1;
      });
      const current = async () => {
        const [row] = await db.select().from(taskPreviews).where(eq(taskPreviews.id, preview.id));
        assert.ok(row);
        return row;
      };
      return { ...harness, orgId, project, preview, current, ends: () => ends };
    }

    const completion = (runId: string, status: "CANCELLED" | "FAILED") =>
      WorkerCompletePayloadSchema.parse({ runId, status, exitCode: 1, error: status === "FAILED" ? "late" : null });

    for (const [exitCode, status, error] of [
      [1, "FAILED", "Preview exited (1)"],
      [0, "STOPPED", null],
    ] as const) {
      it(`records a container that exited with ${exitCode} and no error text as ${status}, ending its logs`, async () => {
        const s = await seedActivePreview(`prev-exit-${exitCode}`, { executionRef: "gone" });
        s.executionPlane.inspect = async () => ({ state: "EXITED", exitCode, error: null });
        await s.workflow.preview.reconcilePreviews();
        const row = await s.current();
        assert.deepEqual([row.status, row.error], [status, error]);
        assert.equal(s.ends(), 1);
      });
    }

    it("ends log streams when a preview never got a container, times out starting, or has no endpoint", async () => {
      const noRef = await seedActivePreview("prev-noref", { status: "STARTING" });
      await noRef.workflow.preview.reconcilePreviews();
      assert.equal((await noRef.current()).status, "FAILED");
      assert.equal(noRef.ends(), 1);

      const slow = await seedActivePreview("prev-slow", {
        status: "STARTING",
        executionRef: "slow",
        startedAt: new Date(Date.now() - 11 * 60_000),
      });
      await slow.workflow.preview.reconcilePreviews();
      assert.equal((await slow.current()).error, "Preview timed out while starting");
      assert.equal(slow.ends(), 1);

      const noEndpoint = await seedActivePreview("prev-noend", { status: "STARTING" });
      await noEndpoint.workflow.preview.onPreviewReady(noEndpoint.preview.id, { targetPort: 5173, bridgePort: 1 });
      assert.equal((await noEndpoint.current()).status, "FAILED");
      assert.equal(noEndpoint.ends(), 1);
    });

    it("finishes a stop that was left in STOPPING", async () => {
      const s = await seedActivePreview("prev-stopping", { status: "STOPPING" });
      await s.workflow.preview.reconcilePreviews();
      assert.equal((await s.current()).status, "STOPPED");
      assert.equal(s.ends(), 1);
    });

    it("does not overwrite a preview stopped while the reconciler was inspecting it", async () => {
      const s = await seedActivePreview("prev-race", { executionRef: "racing" });
      s.executionPlane.inspect = async () => {
        await s.workflow.preview.stopPreviewById(s.orgId, s.preview.id);
        return { state: "EXITED", exitCode: 137, error: "killed" };
      };
      await s.workflow.preview.reconcilePreviews();
      const row = await s.current();
      assert.deepEqual([row.status, row.error], ["STOPPED", null]);
    });

    it("keeps the TTL message when the worker's completion lands before the reconciler", async () => {
      const s = await seedActivePreview("prev-ttl", { expiresAt: new Date(Date.now() - 1_000) });
      await s.workflow.preview.onPreviewComplete(s.preview.id, completion(s.preview.id, "CANCELLED"));
      const row = await s.current();
      assert.deepEqual([row.status, row.error], ["STOPPED", "Preview TTL expired"]);
    });

    it("keeps the worker's reason when it ends a preview by itself", async () => {
      const s = await seedActivePreview("prev-extended");
      await s.workflow.preview.onPreviewComplete(s.preview.id, {
        ...completion(s.preview.id, "CANCELLED"),
        error: "Preview lifetime expired",
      });
      const row = await s.current();
      assert.deepEqual([row.status, row.error], ["STOPPED", "Preview lifetime expired"]);
    });

    it("lets the worker run for as long as the preview can be extended, also after an API restart", async () => {
      const s = await seedActivePreview("prev-extend", { status: "STOPPED" });
      let runToken = "";
      s.executionPlane.launch = async (req) => {
        runToken = req.runToken;
        return { executionRef: "extendable" };
      };
      const { preview } = s.workflow;
      const started = await preview.startProjectPreview(s.orgId, s.project.id, { ttlMinutes: 15 });
      const extended = await preview.extendPreviewById(s.orgId, started.id, 60);
      assert.equal(Date.parse(extended.expiresAt) - Date.parse(started.expiresAt), 60 * 60_000);

      const lifetimeCapMs = Date.parse(started.createdAt) + 12 * 60 * 60_000;
      const workerEndMs = async (service: PreviewService): Promise<number> => {
        const spec = await service.getRunSpecForPreview(started.id);
        assert.ok(spec?.timeoutSec);
        return Date.now() + spec.timeoutSec * 1000;
      };
      assert.ok((await workerEndMs(preview)) >= lifetimeCapMs);
      assert.ok((await workerEndMs(new PreviewService(s.deps))) >= lifetimeCapMs);
      assert.ok(verifyRunToken(runToken, "preview-service-test-secret").exp * 1000 >= lifetimeCapMs);

      // The longer worker limit does not outlive the preview: the API still ends it at its expiry.
      assert.equal((await preview.getPreviewControl(started.id))?.controlState, "RUNNING");
      await db.update(taskPreviews).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(taskPreviews.id, started.id));
      assert.equal((await preview.getPreviewControl(started.id))?.controlState, "CANCEL_REQUESTED");
    });

    it("fails a preview whose launch throws and ends its logs, but keeps one stopped meanwhile", async () => {
      for (const stopFirst of [false, true]) {
        const s = await seedActivePreview(`prev-launch-${stopFirst}`, { status: "STOPPED" });
        let ends = 0;
        s.executionPlane.launch = async (req) => {
          s.workflow.preview.subscribeServiceLogs(req.runId, () => undefined, () => {
            ends += 1;
          });
          if (stopFirst) await s.workflow.preview.stopPreviewById(s.orgId, req.runId);
          throw new Error("no capacity");
        };
        await assert.rejects(s.workflow.preview.startProjectPreview(s.orgId, s.project.id), /no capacity/);
        const latest = await s.workflow.preview.getLatestStandaloneForProject(s.orgId, s.project.id);
        assert.equal(latest?.status, stopFirst ? "STOPPED" : "FAILED");
        assert.ok(ends >= 1);
      }
    });
  });

  describe("when the project runtime cannot be loaded", () => {
    async function captureWarnings(run: () => Promise<void>): Promise<unknown[][]> {
      const calls: unknown[][] = [];
      const original = console.warn;
      console.warn = (...args: unknown[]) => {
        calls.push(args);
      };
      try {
        await run();
      } finally {
        console.warn = original;
      }
      return calls;
    }

    async function seedStoppedPreview(label: string) {
      const harness = setupHarness();
      const { orgId } = await seedOrg(label);
      const slug = `${label}-${randomUUID().slice(0, 8)}`;
      const [project] = await db
        .insert(projects)
        .values({
          orgId,
          slug,
          previewSlug: `${slug}-pv`,
          name: label,
          owner: "org",
          repo: "app",
          config: harness.config,
          configHash: hashProjectConfig(harness.config),
        })
        .returning();
      assert.ok(project);
      const [preview] = await db
        .insert(taskPreviews)
        .values({
          orgId,
          projectId: project.id,
          slug: randomUUID().replaceAll("-", "").slice(0, 8),
          status: "STOPPED",
          branchName: "main",
          targetPort: 5173,
          ttlMinutes: 30,
          expiresAt: new Date(),
        })
        .returning();
      assert.ok(preview);
      return { ...harness, orgId, project, preview };
    }

    it("keeps returning empty context or fallback data but logs unexpected errors by message only", async () => {
      const { deps, workflow, orgId, project, preview } = await seedStoppedPreview("prev-warn");
      deps.registry.forProject = async () => {
        throw new Error("vault unavailable", { cause: "cause-must-not-be-logged" });
      };

      const contextWarnings = await captureWarnings(async () => {
        const ctx = await workflow.preview.getPreviewLogsContextById(orgId, preview.id);
        assert.equal(ctx.preview?.id, preview.id);
        assert.deepEqual([ctx.services, ctx.sidecars, ctx.secretValues], [[], [], []]);
      });
      assert.deepEqual(contextWarnings, [
        [
          `[preview] project runtime load failed for logs context of preview ${preview.id} (project ${project.id}): vault unavailable`,
        ],
      ]);

      const slugWarnings = await captureWarnings(async () => {
        const dto = await workflow.preview.getById(orgId, preview.id);
        assert.ok(dto?.mainUrl?.includes(project.previewSlug), "slug still comes from the projects table");
      });
      assert.deepEqual(slugWarnings, [
        [`[preview] project runtime load failed for preview slug lookup (project ${project.id}): vault unavailable`],
      ]);

      const logWarnings = await captureWarnings(() =>
        workflow.preview.onPreviewLogs(preview.id, {
          runId: preview.id,
          entries: [{ seq: 0, source: "web", stream: "stdout", line: "raw-secret-value", at: new Date().toISOString() }],
        }),
      );
      assert.deepEqual(logWarnings, [
        [
          `[preview] project runtime load failed for log redaction of preview ${preview.id} (project ${project.id}): vault unavailable`,
        ],
      ]);
      assert.deepEqual(
        workflow.preview.getBufferedServiceLogs(preview.id).map((l) => [l.service, l.line]),
        [["system", "[1 log line withheld: secret redaction is unavailable]"]],
      );
    });

    it("stays silent when the project simply does not exist", async () => {
      const { deps, workflow, orgId, preview } = await seedStoppedPreview("prev-gone");
      deps.registry.forProject = async () => {
        throw new HttpError(404, "Project not found");
      };
      const warnings = await captureWarnings(async () => {
        const ctx = await workflow.preview.getPreviewLogsContextById(orgId, preview.id);
        assert.deepEqual(ctx.services, []);
        await workflow.preview.onPreviewLogs(preview.id, {
          runId: preview.id,
          entries: [
            { seq: 0, source: "web", stream: "stdout", line: "raw-secret-value", at: new Date().toISOString() },
            { seq: 1, source: "raw-secret-source", stream: "stderr", line: "again", at: new Date().toISOString() },
          ],
        });
      });
      assert.deepEqual(warnings, []);
      assert.deepEqual(
        workflow.preview.getBufferedServiceLogs(preview.id).map((l) => [l.service, l.line]),
        [["system", "[2 log lines withheld: secret redaction is unavailable]"]],
      );
    });

    it("lists no log sources from a Task's config snapshot, since their output could not be redacted", async () => {
      const { deps, workflow, orgId, project, preview, config } = await seedStoppedPreview("prev-snapshot");
      const configSnapshot = ProjectConfigV3Schema.parse({
        ...config,
        runtime: { ...config.runtime, sidecars: [{ name: "postgres", image: "postgres:16", ports: [5432] }] },
      });
      const [task] = await db
        .insert(tasks)
        .values({
          orgId,
          projectId: project.id,
          title: "Snapshot sources",
          stageId: "human-review",
          stageKind: "HUMAN_REVIEW",
          status: "WAITING",
          branchName: "task/snapshot-sources",
          configHash: project.configHash,
          configSnapshot,
        })
        .returning();
      assert.ok(task);
      await db.update(taskPreviews).set({ taskId: task.id }).where(eq(taskPreviews.id, preview.id));

      const loaded = await workflow.preview.getPreviewLogsContext(orgId, task.id);
      assert.equal(loaded.services.length > 0, true);
      assert.deepEqual(loaded.sidecars, ["postgres"]);

      deps.registry.forProject = async () => {
        throw new Error("vault unavailable");
      };
      await captureWarnings(async () => {
        for (const ctx of [
          await workflow.preview.getPreviewLogsContext(orgId, task.id),
          await workflow.preview.getPreviewLogsContextById(orgId, preview.id),
        ]) {
          assert.equal(ctx.preview?.id, preview.id);
          assert.deepEqual([ctx.services, ctx.sidecars, ctx.secretValues], [[], [], []]);
        }
      });
    });
  });
});
