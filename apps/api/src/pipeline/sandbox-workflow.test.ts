import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { and, eq } from "drizzle-orm";
import {
  PREVIEW_BRIDGE_PORT,
  ProjectConfigV3Schema,
  hashProjectConfig,
  type PreviewLogLine,
  type SandboxCommand,
  type SandboxImageStatus,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { agentRuns, organizations, projects, taskPreviews, taskSandboxes } from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { env } from "../env.js";
import { EventBus } from "../events/bus.js";
import { FakeVcsProvider } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import type {
  ExecutionHandle,
  ExecutionPlane,
  ExecutionStatus,
  LaunchRunRequest,
  PreviewEndpoint,
} from "../ports.js";
import { createDeps } from "./deps.js";
import { WorkflowService } from "./workflow.js";

class PersistentStubPlane implements ExecutionPlane {
  readonly kind = "local-docker" as const;
  readonly capabilities = { survivesApiRestart: false, reconcileGraceMs: 500 };
  readonly launches: LaunchRunRequest[] = [];
  readonly stops: string[] = [];
  readonly states = new Map<string, ExecutionStatus>();

  async launch(req: LaunchRunRequest): Promise<ExecutionHandle> {
    this.launches.push(req);
    const executionRef = `sbx-exec-${this.launches.length}-${req.runId.slice(0, 8)}`;
    this.states.set(executionRef, { state: "RUNNING" });
    return { executionRef };
  }

  async stop(executionRef: string): Promise<void> {
    this.stops.push(executionRef);
    this.states.set(executionRef, { state: "EXITED", exitCode: 0 });
  }

  async inspect(executionRef: string): Promise<ExecutionStatus> {
    return this.states.get(executionRef) ?? { state: "MISSING" };
  }

  async resolvePreviewEndpoint(): Promise<PreviewEndpoint | null> {
    return { host: "127.0.0.1", port: 49123 };
  }

  async sweepOrphans(): Promise<void> {}

  async checkRuntimeHealth(): Promise<SandboxImageStatus> {
    return {
      ok: true,
      mode: "local-docker",
      image: "sdlc-ai-sandbox:local",
      message: "ok",
      runtimeStamps: [],
      checkedAt: new Date().toISOString(),
    };
  }

  async readPreviewLogsSnapshot(): Promise<PreviewLogLine[]> {
    return [];
  }

  async onControlPlaneShutdown(): Promise<void> {}
}

describe("WorkflowService persistent 1-container-per-task lifecycle", () => {
  const createdOrgIds: string[] = [];
  const dbScope = createDbScope(db);

  before(async () => {
    await runMigrations();
  });

  after(async () => {
    for (const orgId of createdOrgIds) {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    }
    await closeDb();
  });

  it("reuses one sandbox container across PLANNING, DEVELOPMENT, parallel AGENT_REVIEW, and PREVIEW", async (t) => {
    const orgId = randomUUID();
    const orgSlug = `pwf-org-${orgId.slice(0, 6)}`;
    const dek = await defaultTenantVault.generateWrappedDek();
    await db.insert(organizations).values({
      id: orgId,
      slug: orgSlug,
      name: `Org ${orgSlug}`,
      encryptedDek: dek.encryptedDek,
      dekVersion: dek.dekVersion,
    });
    createdOrgIds.push(orgId);

    const projectId = randomUUID();
    const slug = `pwf-${projectId.slice(0, 8)}`;
    const config = ProjectConfigV3Schema.parse({
      version: 3,
      runtime: { image: "sdlc-ai-sandbox:local" },
      components: [{ id: "api", name: "API" }],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false },
        { id: "development", name: "Development", kind: "DEVELOPMENT" },
        {
          id: "review",
          name: "Agent Review",
          kind: "AGENT_REVIEW",
          reviewerIds: ["sec", "perf"],
          onReject: "human_review",
        },
        { id: "human", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
      reviewers: [
        { id: "sec", name: "Security", checklist: ["Check auth"] },
        { id: "perf", name: "Performance", checklist: ["Check latency"] },
      ],
      preview: {
        enabled: true,
        componentId: "api",
        processes: [{ name: "api", command: "pnpm dev", readyUrl: "http://127.0.0.1:3000" }],
        expose: { port: 3000, path: "/" },
        ttlMinutes: 30,
        autoStartOnHumanReview: false,
      },
    });

    await db.insert(projects).values({
      id: projectId,
      orgId,
      slug,
      previewSlug: `${slug}-pv`,
      name: "Persistent Workflow Test",
      owner: "acme",
      repo: "widget",
      defaultBranch: "main",
      config,
      configHash: hashProjectConfig(config),
    });
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });

    const plane = new PersistentStubPlane();
    const bus = new EventBus();
    const artifacts = new LocalFsArtifactStore(path.join(os.tmpdir(), `sdlc-pwf-${Date.now()}`));
    const vcs = new FakeVcsProvider();
    const registry = new ProjectRegistry({
      fakes: true,
      env,
      dbScope,
      vault: defaultTenantVault,
      vcsProvider: vcs,
      loadSecrets: async () => ({ GITHUB_TOKEN: "ghp_fake" }),
    });
    const deps = createDeps({
      db,
      dbScope,
      vault: defaultTenantVault,
      bus,
      executionPlane: plane,
      artifacts,
      registry,
      runTokenSecret: "persistent-workflow-test-secret",
    });

    const workflow = new WorkflowService(deps, {
      controlPlanePublicUrl: "http://127.0.0.1:4100",
      sandboxManagerEnabled: true,
      sandboxIdleTimeoutSec: 1200,
    });

    const task = await workflow.createTask(orgId, {
      projectId,
      title: "Build widget",
      description: "Implement persistent sandbox widget",
    });
    await workflow.start(orgId, task.id);

    const streamCommands: SandboxCommand[] = [];
    const sandbox = await workflow.sandboxManager.getActiveSandboxForTask(orgId, task.id);
    assert.ok(sandbox, "sandbox row must exist after PLANNING launch");
    assert.equal(plane.launches.length, 1);
    assert.equal(plane.launches[0]!.publishPort, PREVIEW_BRIDGE_PORT);

    const detach = workflow.sandboxManager.attachStream(sandbox.id, {
      send: async (cmd) => {
        streamCommands.push(cmd);
      },
      close: () => undefined,
    });
    t.after(detach);

    await workflow.sandboxManager.onSandboxReady(sandbox.id, {
      sandboxId: sandbox.id,
      workspaceHeadSha: "1".repeat(40),
      setupComponentIds: ["api"],
    });

    const [plannerRun] = await db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.taskId, task.id), eq(agentRuns.stageId, "planning")));
    assert.ok(plannerRun);
    assert.equal(plannerRun.sandboxId, sandbox.id);
    assert.equal(plannerRun.executionRef, sandbox.executionRef);

    await workflow.onWorkerComplete(plannerRun.id, {
      runId: plannerRun.id,
      status: "COMPLETED",
      exitCode: 0,
      error: null,
      opencodeSessionId: "sess-plan",
      durationMs: 120,
      planner: { plan: "1. Implement widget", question: null },
      review: null,
      testSummary: null,
      commandResults: [],
      commitSha: null,
      changedFiles: [],
      artifacts: [],
      usage: null,
    });

    // No stop called when transitioning PLANNING -> DEVELOPMENT
    assert.equal(plane.stops.length, 0);
    assert.equal(plane.launches.length, 1);

    const [devRun] = await db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.taskId, task.id), eq(agentRuns.stageId, "development")));
    assert.ok(devRun);
    assert.equal(devRun.sandboxId, sandbox.id);
    assert.equal(devRun.executionRef, sandbox.executionRef);

    const headSha = "2".repeat(40);
    await workflow.onWorkerComplete(devRun.id, {
      runId: devRun.id,
      status: "COMPLETED",
      exitCode: 0,
      error: null,
      opencodeSessionId: "sess-dev",
      durationMs: 250,
      planner: null,
      review: null,
      testSummary: null,
      commandResults: [],
      commitSha: headSha,
      changedFiles: ["src/index.ts"],
      artifacts: [],
      usage: null,
    });

    // Parallel AGENT_REVIEW: 2 reviewers, still 1 sandbox launch and 0 stops
    assert.equal(plane.launches.length, 1);
    assert.equal(plane.stops.length, 0);

    const reviewerRuns = await db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.taskId, task.id), eq(agentRuns.stageId, "review")));
    assert.equal(reviewerRuns.length, 2);
    for (const r of reviewerRuns) {
      assert.equal(r.sandboxId, sandbox.id);
      assert.equal(r.executionRef, sandbox.executionRef);
    }

    for (const r of reviewerRuns) {
      await workflow.onWorkerComplete(r.id, {
        runId: r.id,
        status: "COMPLETED",
        exitCode: 0,
        error: null,
        opencodeSessionId: `sess-${r.reviewerId}`,
        durationMs: 90,
        planner: null,
        review: { verdict: "PASS", findings: [] },
        testSummary: null,
        commandResults: [],
        commitSha: null,
        changedFiles: [],
        artifacts: [],
        usage: null,
      });
    }

    // Reached HUMAN_REVIEW with 0 active runs -> sandbox transitions IDLE, container stays warm
    await new Promise((r) => setTimeout(r, 30));
    const idleSandbox = await workflow.sandboxManager.getSandbox(sandbox.id);
    assert.equal(idleSandbox?.status, "IDLE");
    assert.equal(plane.stops.length, 0);

    // Start Preview inside the same sandbox
    const previewDto = await workflow.preview.startPreview(orgId, task.id);
    assert.equal(plane.launches.length, 1);
    const [previewRow] = await db.select().from(taskPreviews).where(eq(taskPreviews.id, previewDto.id));
    assert.equal(previewRow?.sandboxId, sandbox.id);
    assert.equal(previewRow?.executionRef, sandbox.executionRef);

    await workflow.preview.onPreviewReady(previewDto.id, { targetPort: 3000, bridgePort: PREVIEW_BRIDGE_PORT });
    const activeAfterPreview = await workflow.sandboxManager.getSandbox(sandbox.id);
    assert.equal(activeAfterPreview?.status, "ACTIVE");

    // Stop Preview -> sends RUN_CONTROL CANCEL & returns sandbox to IDLE without stopping container
    await workflow.preview.stopPreview(orgId, task.id, "Done inspecting");
    assert.equal(plane.stops.length, 0);
    const idleAfterPreview = await workflow.sandboxManager.getSandbox(sandbox.id);
    assert.equal(idleAfterPreview?.status, "IDLE");

    // Verify all 6 START_RUN commands (PLANNER, DEVELOPER, 2x REVIEWER, PREVIEW = 5) + 1 RUN_CONTROL CANCEL arrived on stream
    await new Promise((r) => setTimeout(r, 30));
    const startRuns = streamCommands.filter((c) => c.type === "START_RUN");
    const cancels = streamCommands.filter((c) => c.type === "RUN_CONTROL" && c.kind === "CANCEL");
    assert.equal(startRuns.length, 5);
    assert.equal(cancels.length, 1);

    // Stop/delete task -> finally stops the single sandbox container
    await workflow.deleteTask(orgId, task.id, { closeIssue: false, closePullRequest: false });
    assert.equal(plane.stops.length, 1);
    const deletedSandboxes = await db.select().from(taskSandboxes).where(eq(taskSandboxes.id, sandbox.id));
    assert.equal(deletedSandboxes.length, 0); // cascaded with task delete
  });
  it("logs instead of raising an unhandled rejection when a pause control cannot reach the sandbox", async (t) => {
    const orgId = randomUUID();
    const orgSlug = `pwf-ctl-${orgId.slice(0, 6)}`;
    const dek = await defaultTenantVault.generateWrappedDek();
    await db.insert(organizations).values({
      id: orgId,
      slug: orgSlug,
      name: `Org ${orgSlug}`,
      encryptedDek: dek.encryptedDek,
      dekVersion: dek.dekVersion,
    });
    createdOrgIds.push(orgId);

    const projectId = randomUUID();
    const slug = `pwf-ctl-${projectId.slice(0, 8)}`;
    const config = ProjectConfigV3Schema.parse({
      version: 3,
      runtime: { image: "sdlc-ai-sandbox:local" },
      components: [{ id: "api", name: "API" }],
      pipeline: [{ id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false }],
    });
    await db.insert(projects).values({
      id: projectId,
      orgId,
      slug,
      previewSlug: `${slug}-pv`,
      name: "Control Delivery Test",
      owner: "acme",
      repo: "widget",
      defaultBranch: "main",
      config,
      configHash: hashProjectConfig(config),
    });

    const registry = new ProjectRegistry({
      fakes: true,
      env,
      dbScope,
      vault: defaultTenantVault,
      vcsProvider: new FakeVcsProvider(),
      loadSecrets: async () => ({ GITHUB_TOKEN: "ghp_fake" }),
    });
    const deps = createDeps({
      db,
      dbScope,
      vault: defaultTenantVault,
      bus: new EventBus(),
      executionPlane: new PersistentStubPlane(),
      artifacts: new LocalFsArtifactStore(path.join(os.tmpdir(), `sdlc-pwf-ctl-${Date.now()}`)),
      registry,
      runTokenSecret: "persistent-workflow-test-secret",
    });
    const workflow = new WorkflowService(deps, {
      controlPlanePublicUrl: "http://127.0.0.1:4100",
      sandboxManagerEnabled: true,
      sandboxIdleTimeoutSec: 1200,
    });

    const task = await workflow.createTask(orgId, { projectId, title: "Pause me", description: "d" });
    await workflow.start(orgId, task.id);
    const [plannerRun] = await db.select().from(agentRuns).where(eq(agentRuns.taskId, task.id));
    assert.ok(plannerRun?.sandboxId, "the planner run is bound to a sandbox");

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    let controlCalls = 0;
    workflow.sandboxManager.sendRunControl = async () => {
      controlCalls += 1;
      throw new Error("sandbox stream is gone");
    };
    t.after(() => {
      process.off("unhandledRejection", onUnhandled);
      console.warn = originalWarn;
    });

    await workflow.pauseTask(orgId, task.id);
    await new Promise((r) => setTimeout(r, 50));
    console.warn = originalWarn;

    assert.equal(controlCalls, 1);
    assert.deepEqual(unhandled, []);
    assert.ok(
      warnings.some((args) => /PAUSE control for run .* was not delivered/.test(String(args[0]))),
      "the delivery failure is logged",
    );

    await workflow.deleteTask(orgId, task.id, { closeIssue: false, closePullRequest: false });
  });
});
