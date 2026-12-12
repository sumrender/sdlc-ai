import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import {
  PREVIEW_BRIDGE_PORT,
  ProjectConfigV3Schema,
  hashProjectConfig,
  type PreviewLogLine,
  type SandboxCommand,
  type SandboxImageStatus,
} from "@sdlc-ai/shared";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { agentRuns, organizations, projects, taskSandboxes, tasks } from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { env } from "../env.js";
import { EventBus } from "../events/bus.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import type {
  ExecutionHandle,
  ExecutionPlane,
  ExecutionStatus,
  LaunchRunRequest,
  PreviewEndpoint,
} from "../ports.js";
import { verifyRunToken, verifySandboxToken } from "./run-tokens.js";
import {
  TaskSandboxManager,
  buildSandboxSidecarSecrets,
  computeSandboxConfigHash,
  mergeLiveAgentBootstrapConfig,
} from "./sandbox-manager.js";

class StubExecutionPlane implements ExecutionPlane {
  readonly kind = "local-docker" as const;
  readonly capabilities = { survivesApiRestart: false, reconcileGraceMs: 30_000 };
  readonly launches: LaunchRunRequest[] = [];
  readonly stops: string[] = [];
  readonly states = new Map<string, ExecutionStatus>();
  launchDelayMs = 0;

  async launch(req: LaunchRunRequest): Promise<ExecutionHandle> {
    if (this.launchDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.launchDelayMs));
    }
    this.launches.push(req);
    const ref = `exec-${this.launches.length}-${req.runId.slice(0, 8)}`;
    this.states.set(ref, { state: "RUNNING" });
    return { executionRef: ref };
  }

  async stop(executionRef: string): Promise<void> {
    this.stops.push(executionRef);
    this.states.set(executionRef, { state: "EXITED", exitCode: 0 });
  }

  async inspect(executionRef: string): Promise<ExecutionStatus> {
    return this.states.get(executionRef) ?? { state: "MISSING" };
  }

  async resolvePreviewEndpoint(): Promise<PreviewEndpoint | null> {
    return null;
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

describe("TaskSandboxManager", () => {
  const createdOrgIds: string[] = [];
  const secret = "sandbox-manager-test-secret";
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

  async function seedProjectAndTask(opts?: { previewEnabled?: boolean }) {
    const orgId = randomUUID();
    const projectId = randomUUID();
    const taskId = randomUUID();
    const orgSlug = `sbx-org-${orgId.slice(0, 8)}`;
    const slug = `sbx-proj-${projectId.slice(0, 8)}`;
    const dek = await defaultTenantVault.generateWrappedDek();

    await db.insert(organizations).values({
      id: orgId,
      slug: orgSlug,
      name: `Sandbox Org ${orgSlug}`,
      encryptedDek: dek.encryptedDek,
      dekVersion: dek.dekVersion,
    });
    createdOrgIds.push(orgId);

    const config = ProjectConfigV3Schema.parse({
      version: 3,
      components: [{ id: "api", name: "API" }],
      runtime: {
        image: "sdlc-ai-sandbox:local",
        env: { APP_SECRET: "${{ secrets.APP_SECRET }}" },
        sidecars: [
          {
            name: "postgres",
            image: "postgres:16-alpine",
            ports: [5432],
            env: { POSTGRES_PASSWORD: "${{ secrets.PG_PASS }}" },
          },
        ],
      },
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false },
        { id: "development", name: "Development", kind: "DEVELOPMENT" },
        { id: "review", name: "Review", kind: "AGENT_REVIEW", reviewerIds: ["sec", "perf"] },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
      reviewers: [
        { id: "sec", name: "Security", checklist: ["Check auth"], prompt: "Check security" },
        { id: "perf", name: "Performance", checklist: ["Check latency"], prompt: "Check perf" },
      ],
      ...(opts?.previewEnabled
        ? {
            preview: {
              enabled: true,
              componentId: "api",
              processes: [{ name: "api", command: "pnpm dev", readyUrl: "http://127.0.0.1:3000" }],
              expose: { port: 3000, path: "/" },
            },
          }
        : {}),
    });

    const [project] = await db
      .insert(projects)
      .values({
        id: projectId,
        orgId,
        slug,
        previewSlug: `${slug}-pv`,
        name: "Sandbox Test",
        owner: "acme",
        repo: "app",
        defaultBranch: "main",
        config,
        configHash: hashProjectConfig(config),
      })
      .returning();

    const [task] = await db
      .insert(tasks)
      .values({
        id: taskId,
        orgId,
        projectId,
        title: "Test task",
        description: "Test description",
        stageId: "development",
        stageKind: "DEVELOPMENT",
        stageVisit: 1,
        status: "RUNNING",
        branchName: "sdlc/test-branch",
        configSnapshot: config,
      })
      .returning();

    const registry = new ProjectRegistry({
      fakes: true,
      env,
      dbScope,
      loadSecrets: async () => ({
        APP_SECRET: "should-not-be-in-bootstrap",
        PG_PASS: "pg-sidecar-secret",
        GITHUB_TOKEN: "gh-forbidden",
      }),
    });
    const runtime = await registry.forProject(orgId, projectId);

    return { orgId, project: project!, task: task!, config, runtime, registry };
  }

  it("buildSandboxSidecarSecrets includes only sidecar-referenced non-forbidden secrets", async () => {
    const { config } = await seedProjectAndTask();
    const out = buildSandboxSidecarSecrets(config, {
      APP_SECRET: "hidden-app",
      PG_PASS: "pg-val",
      GITHUB_TOKEN: "gh-val",
      OPENAI_API_KEY: "sk-val",
    });
    assert.deepEqual(out, { PG_PASS: "pg-val" });
  });

  it("serializes concurrent ensureSandbox calls so parallel reviewers share one container", async (t) => {
    const { orgId, task, runtime, config, registry } = await seedProjectAndTask({ previewEnabled: true });
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });
    const plane = new StubExecutionPlane();
    plane.launchDelayMs = 40;
    const bus = new EventBus();
    bus.setDbScope(dbScope);
    const manager = new TaskSandboxManager(
      {
        dbScope,
        executionPlane: plane,
        bus,
        registry,
        runTokenSecret: secret,
        workerControlPlaneUrl: "http://127.0.0.1:4100",
        getRunSpec: async () => null,
      },
      { mode: "persistent", idleTimeoutSec: 1200, gracefulStopWaitMs: 50 },
    );

    const headSha = "a".repeat(40);
    const [s1, s2, s3] = await Promise.all([
      manager.ensureSandbox(task, runtime, config, headSha),
      manager.ensureSandbox(task, runtime, config, headSha),
      manager.ensureSandbox(task, runtime, config, headSha),
    ]);

    assert.equal(plane.launches.length, 1);
    assert.equal(s1.id, s2.id);
    assert.equal(s2.id, s3.id);
    assert.equal(plane.launches[0]!.orgId, orgId);
    assert.equal(plane.launches[0]!.publishPort, PREVIEW_BRIDGE_PORT);
    assert.ok(plane.launches[0]!.sandbox);
    const sbxClaims = verifySandboxToken(plane.launches[0]!.sandbox!.sandboxToken, secret);
    assert.equal(sbxClaims.orgId, orgId);
    assert.equal(sbxClaims.sandboxId, s1.id);
    assert.equal(sbxClaims.taskId, task.id);

    const bootstrap = await manager.getBootstrapSpec(s1.id);
    assert.ok(bootstrap);
    assert.deepEqual(bootstrap.sidecarSecrets, { PG_PASS: "pg-sidecar-secret" });
    assert.equal(bootstrap.idleTimeoutSec, 1200);
  });

  it("queues commands before stream attaches, flushes in order on attach, and handles config drift", async (t) => {
    const { orgId, task, runtime, config, registry } = await seedProjectAndTask();
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });
    const plane = new StubExecutionPlane();
    const bus = new EventBus();
    bus.setDbScope(dbScope);
    const manager = new TaskSandboxManager(
      {
        dbScope,
        executionPlane: plane,
        bus,
        registry,
        runTokenSecret: secret,
        workerControlPlaneUrl: "http://127.0.0.1:4100",
        getRunSpec: async () => null,
      },
      { mode: "persistent", gracefulStopWaitMs: 50 },
    );

    const sandbox = await manager.ensureSandbox(task, runtime, config);
    await manager.dispatchRun(sandbox, {
      runId: randomUUID(),
      runSpecUrl: "http://127.0.0.1:4100/internal/runs/r1/spec",
      runToken: "tok-1",
    });
    await manager.sendRunControl(sandbox.id, {
      type: "RUN_CONTROL",
      runId: "r1",
      kind: "STEER",
      message: "focus on tests",
    });

    const received: SandboxCommand[] = [];
    let closed = false;
    const detach = manager.attachStream(sandbox.id, {
      send: async (cmd) => {
        received.push(cmd);
      },
      close: () => {
        closed = true;
      },
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(received.length, 2);
    assert.equal(received[0]!.type, "START_RUN");
    assert.equal(received[1]!.type, "RUN_CONTROL");

    // Config change (enable preview) must stop old sandbox and launch a new one
    const updatedConfig = ProjectConfigV3Schema.parse({
      ...config,
      preview: {
        enabled: true,
        componentId: "api",
        processes: [{ name: "api", command: "pnpm dev", readyUrl: "http://127.0.0.1:3000" }],
        expose: { port: 3000, path: "/" },
      },
    });
    const replaced = await manager.ensureSandbox(task, runtime, updatedConfig);
    assert.notEqual(replaced.id, sandbox.id);
    assert.equal(plane.stops.length, 1);
    assert.equal(closed, true);
    detach();
  });

  it("transitions ACTIVE -> IDLE on run completion and reaps idle sandboxes during reconcile", async (t) => {
    const { orgId, task, runtime, config, registry } = await seedProjectAndTask();
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });
    const plane = new StubExecutionPlane();
    const bus = new EventBus();
    bus.setDbScope(dbScope);
    const manager = new TaskSandboxManager(
      {
        dbScope,
        executionPlane: plane,
        bus,
        registry,
        runTokenSecret: secret,
        workerControlPlaneUrl: "http://127.0.0.1:4100",
        getRunSpec: async () => null,
      },
      { mode: "persistent", idleTimeoutSec: 1, gracefulStopWaitMs: 40 },
    );

    const sandbox = await manager.ensureSandbox(task, runtime, config);
    const runId = randomUUID();
    await db.insert(agentRuns).values({
      id: runId,
      orgId,
      taskId: task.id,
      stageId: "development",
      stageVisit: 1,
      agent: "DEVELOPER",
      model: "opencode/big-pickle",
      status: "RUNNING",
      attempt: 1,
      sandboxId: sandbox.id,
      executionRef: sandbox.executionRef,
    });

    await manager.onSandboxReady(sandbox.id, {
      sandboxId: sandbox.id,
      workspaceHeadSha: "deadbeef",
      setupComponentIds: ["api"],
    });
    await manager.dispatchRun(sandbox, {
      runId,
      runSpecUrl: "http://127.0.0.1:4100/internal/runs/run1/spec",
      runToken: "tok",
    });

    const refreshed = await manager.refreshRunToken(sandbox.id, runId);
    assert.ok(refreshed);
    const runClaims = verifyRunToken(refreshed.token, secret);
    assert.equal(runClaims.orgId, orgId);
    assert.equal(runClaims.runId, runId);
    assert.ok(runClaims.scopes.includes("git:push"));

    // Mark run finished and call onRunCompleted -> sandbox moves ACTIVE -> IDLE
    await db.update(agentRuns).set({ status: "COMPLETED", completedAt: new Date() }).where(eq(agentRuns.id, runId));
    await manager.onRunCompleted(sandbox.id, runId);

    const idleRow = await manager.getSandbox(sandbox.id);
    assert.equal(idleRow?.status, "IDLE");

    // Cross-org stop must not stop another org's sandbox
    await manager.stopSandboxesForTask(randomUUID(), task.id, "wrong org");
    assert.equal((await manager.getSandbox(sandbox.id))?.status, "IDLE");

    // Backdate lastActivityAt past idleTimeoutSec and reconcile
    await db
      .update(taskSandboxes)
      .set({ lastActivityAt: new Date(Date.now() - 10_000) })
      .where(eq(taskSandboxes.id, sandbox.id));
    await manager.reconcileSandboxes();

    const stoppedRow = await manager.getSandbox(sandbox.id);
    assert.equal(stoppedRow?.status, "STOPPED");
    assert.equal(plane.stops.length, 1);
    assert.equal(await manager.refreshSandboxToken(sandbox.id), null);
  });

  it("marks sandbox FAILED and invokes onSandboxDied if container exits unexpectedly", async (t) => {
    const { orgId, task, runtime, config, registry } = await seedProjectAndTask();
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });
    const plane = new StubExecutionPlane();
    const bus = new EventBus();
    bus.setDbScope(dbScope);
    const diedCalls: Array<{ sandboxId: string; reason: string }> = [];
    const manager = new TaskSandboxManager(
      {
        dbScope,
        executionPlane: plane,
        bus,
        registry,
        runTokenSecret: secret,
        workerControlPlaneUrl: "http://127.0.0.1:4100",
        getRunSpec: async () => null,
        onSandboxDied: async (sandboxId, reason) => {
          diedCalls.push({ sandboxId, reason });
        },
      },
      { mode: "persistent", idleTimeoutSec: 1200, reconcileGraceMs: 30_000 },
    );

    const sandbox = await manager.ensureSandbox(task, runtime, config);
    plane.states.set(sandbox.executionRef!, { state: "EXITED", exitCode: 137, error: "OOM killed" });

    await manager.reconcileSandboxes();

    const row = await manager.getSandbox(sandbox.id);
    assert.equal(row?.status, "FAILED");
    assert.match(row?.error ?? "", /OOM killed/);
    assert.equal(diedCalls.length, 1);
    assert.equal(diedCalls[0]!.sandboxId, sandbox.id);
  });

  it("syncs live runtime agent models/providers over stale task configSnapshot and updates sandbox configHash", async (t) => {
    const { orgId, project, task, registry } = await seedProjectAndTask();
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });

    const staleSnapshot = ProjectConfigV3Schema.parse({
      ...(task.configSnapshot as Record<string, unknown>),
      agent: {
        models: {
          developer: "opencode/deepseek-v4.1-flash-free",
          fast: "opencode/deepseek-v4.1-flash-free",
        },
        providers: {},
      },
    });
    const [staleTask] = await db
      .update(tasks)
      .set({ configSnapshot: staleSnapshot })
      .where(eq(tasks.id, task.id))
      .returning();

    const updatedConfig = ProjectConfigV3Schema.parse({
      ...(project.config as Record<string, unknown>),
      agent: {
        models: {
          developer: "opencode-go/deepseek-v4-pro",
          fast: "opencode-go/deepseek-v4-pro",
        },
        providers: {
          customllm: { baseUrl: "https://llm.example/v1", apiKeySecret: "CUSTOM_KEY" },
        },
      },
    });
    await db
      .update(projects)
      .set({ config: updatedConfig, configHash: hashProjectConfig(updatedConfig) })
      .where(eq(projects.id, project.id));
    registry.invalidateProject(project.id);

    const liveRuntime = await registry.forProject(orgId, project.id);
    const merged = mergeLiveAgentBootstrapConfig(staleSnapshot, liveRuntime);
    assert.equal(merged.agent.models.developer, "opencode-go/deepseek-v4-pro");
    assert.equal(merged.agent.models.fast, "opencode-go/deepseek-v4-pro");
    assert.equal(merged.agent.providers.customllm?.baseUrl, "https://llm.example/v1");
    assert.deepEqual(merged.pipeline, staleSnapshot.pipeline);

    assert.notEqual(
      computeSandboxConfigHash(staleSnapshot, project, {}),
      computeSandboxConfigHash(merged, project, {}),
    );

    const plane = new StubExecutionPlane();
    const bus = new EventBus();
    bus.setDbScope(dbScope);
    const manager = new TaskSandboxManager(
      {
        dbScope,
        executionPlane: plane,
        bus,
        registry,
        runTokenSecret: secret,
        workerControlPlaneUrl: "http://127.0.0.1:4100",
        getRunSpec: async () => null,
      },
      { mode: "persistent", idleTimeoutSec: 1200 },
    );

    const sandbox = await manager.ensureSandbox(staleTask!, liveRuntime, staleSnapshot);
    const bootstrap = await manager.getBootstrapSpec(sandbox.id);
    assert.equal(bootstrap?.config.agent.models.developer, "opencode-go/deepseek-v4-pro");
    assert.equal(bootstrap?.config.agent.models.fast, "opencode-go/deepseek-v4-pro");
    assert.equal(bootstrap?.config.agent.providers.customllm?.baseUrl, "https://llm.example/v1");
  });
});

describe("computeSandboxConfigHash repo set", () => {
  const config = ProjectConfigV3Schema.parse({
    version: 3,
    components: [{ id: "app", name: "App" }],
    pipeline: [{ id: "planning", name: "Planning", kind: "PLANNING" }],
  });
  const project = { owner: "acme", repo: "web", defaultBranch: "main" };
  const web = { key: "web", owner: "acme", repo: "web", defaultBranch: "main" };
  const infra = { key: "infra", owner: "acme", repo: "infra", defaultBranch: "main" };

  it("leaves the hash unchanged for a single-repo set so warm sandboxes keep being reused", () => {
    const legacy = computeSandboxConfigHash(config, project, {});
    assert.equal(computeSandboxConfigHash(config, project, {}, undefined), legacy);
    assert.equal(computeSandboxConfigHash(config, project, {}, [web]), legacy);
  });

  it("changes the hash when the repo set has more than one repo, and when it changes", () => {
    const single = computeSandboxConfigHash(config, project, {}, [web]);
    const two = computeSandboxConfigHash(config, project, {}, [web, infra]);
    const twoOtherBranch = computeSandboxConfigHash(config, project, {}, [web, { ...infra, defaultBranch: "dev" }]);
    assert.notEqual(two, single);
    assert.notEqual(two, twoOtherBranch);
    assert.equal(computeSandboxConfigHash(config, project, {}, [web, infra]), two);
  });
});
