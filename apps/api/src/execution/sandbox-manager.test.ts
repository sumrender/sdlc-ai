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
  inspectError: Error | null = null;
  inspectCalls = 0;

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
    this.inspectCalls += 1;
    if (this.inspectError) throw this.inspectError;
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

  function makeManager(
    registry: ProjectRegistry,
    plane: StubExecutionPlane,
    options: ConstructorParameters<typeof TaskSandboxManager>[1] = {},
    onSandboxDied?: (sandboxId: string, reason: string) => Promise<void>,
  ): TaskSandboxManager {
    const bus = new EventBus();
    bus.setDbScope(dbScope);
    return new TaskSandboxManager(
      {
        dbScope,
        executionPlane: plane,
        bus,
        registry,
        runTokenSecret: secret,
        workerControlPlaneUrl: "http://127.0.0.1:4100",
        getRunSpec: async () => null,
        ...(onSandboxDied ? { onSandboxDied } : {}),
      },
      { mode: "persistent", gracefulStopWaitMs: 40, inspectRetryDelayMs: 1, ...options },
    );
  }

  async function insertAgentRun(
    orgId: string,
    taskId: string,
    sandbox: { id: string; executionRef: string | null },
    status: "QUEUED" | "RUNNING",
  ): Promise<string> {
    const runId = randomUUID();
    await db.insert(agentRuns).values({
      id: runId,
      orgId,
      taskId,
      stageId: "development",
      stageVisit: 1,
      agent: "DEVELOPER",
      model: "opencode/big-pickle",
      status,
      attempt: 1,
      sandboxId: sandbox.id,
      executionRef: sandbox.executionRef,
    });
    return runId;
  }

  function collectingSink(received: SandboxCommand[]) {
    return {
      send: async (cmd: SandboxCommand) => {
        received.push(cmd);
      },
      close: () => undefined,
    };
  }

  it("treats a failing inspect as unknown: keeps the warm sandbox and does not fail it during reconcile", async (t) => {
    const { orgId, task, runtime, config, registry } = await seedProjectAndTask();
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });
    const plane = new StubExecutionPlane();
    const died: string[] = [];
    const manager = makeManager(registry, plane, { reconcileGraceMs: 0, inspectAttempts: 3 }, async (id) => {
      died.push(id);
    });

    const sandbox = await manager.ensureSandbox(task, runtime, config);
    plane.inspectError = new Error("ThrottlingException: Rate exceeded");
    plane.inspectCalls = 0;

    const reused = await manager.ensureSandbox(task, runtime, config);
    assert.equal(reused.id, sandbox.id, "a throttled inspect must not replace a healthy sandbox");
    assert.equal(plane.inspectCalls, 3, "inspect is retried before giving up");
    assert.equal(plane.launches.length, 1);
    assert.deepEqual(plane.stops, []);

    // reconcileGraceMs is 0, so the old "error => missing" mapping would fail it immediately.
    await manager.reconcileSandboxes();
    await manager.reconcileSandboxes();
    assert.equal((await manager.getSandbox(sandbox.id))?.status, "STARTING");
    assert.deepEqual(plane.stops, []);
    assert.deepEqual(died, []);

    // Once inspect answers again and reports the task gone, it is failed as before.
    plane.inspectError = null;
    plane.states.delete(sandbox.executionRef!);
    await manager.reconcileSandboxes();
    assert.equal((await manager.getSandbox(sandbox.id))?.status, "FAILED");
    assert.deepEqual(died, [sandbox.id]);
  });

  it("stops the execution when a sandbox is marked FAILED", async (t) => {
    const { orgId, task, runtime, config, registry } = await seedProjectAndTask();
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });
    const plane = new StubExecutionPlane();
    const manager = makeManager(registry, plane, { reconcileGraceMs: 0 });

    const sandbox = await manager.ensureSandbox(task, runtime, config);
    plane.states.set(sandbox.executionRef!, { state: "MISSING" });
    await manager.reconcileSandboxes();

    assert.equal((await manager.getSandbox(sandbox.id))?.status, "FAILED");
    assert.deepEqual(plane.stops, [sandbox.executionRef]);
  });

  it("does not let heartbeats defer the idle timeout when the sandbox has no active runs", async (t) => {
    const { orgId, task, runtime, config, registry } = await seedProjectAndTask();
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });
    const plane = new StubExecutionPlane();
    const manager = makeManager(registry, plane, { idleTimeoutSec: 5 });

    const sandbox = await manager.ensureSandbox(task, runtime, config);
    await manager.onSandboxReady(sandbox.id, { sandboxId: sandbox.id, setupComponentIds: [], availableSkills: [] });

    const stale = new Date(Date.now() - 60_000);
    await db.update(taskSandboxes).set({ lastActivityAt: stale }).where(eq(taskSandboxes.id, sandbox.id));

    // Idle heartbeat, and one naming a run the DB does not track: neither is activity.
    assert.equal(
      await manager.onSandboxHeartbeat(sandbox.id, { sandboxId: sandbox.id, activeRunIds: [], setupComponentIds: [] }),
      true,
    );
    await manager.onSandboxHeartbeat(sandbox.id, {
      sandboxId: sandbox.id,
      activeRunIds: [randomUUID()],
      setupComponentIds: [],
    });
    assert.equal((await manager.getSandbox(sandbox.id))?.lastActivityAt.getTime(), stale.getTime());

    // With a run the DB tracks as active, the heartbeat does count as activity.
    const runId = await insertAgentRun(orgId, task.id, sandbox, "RUNNING");
    await manager.onSandboxHeartbeat(sandbox.id, { sandboxId: sandbox.id, activeRunIds: [runId], setupComponentIds: [] });
    const active = await manager.getSandbox(sandbox.id);
    assert.equal(active?.status, "ACTIVE");
    assert.ok(active!.lastActivityAt.getTime() > stale.getTime());

    await db.update(agentRuns).set({ status: "COMPLETED", completedAt: new Date() }).where(eq(agentRuns.id, runId));
    await db.update(taskSandboxes).set({ lastActivityAt: stale }).where(eq(taskSandboxes.id, sandbox.id));
    await manager.onSandboxHeartbeat(sandbox.id, { sandboxId: sandbox.id, activeRunIds: [], setupComponentIds: [] });

    await manager.reconcileSandboxes();
    assert.equal((await manager.getSandbox(sandbox.id))?.status, "STOPPED");
    assert.deepEqual(plane.stops, [sandbox.executionRef]);
  });

  it("stops a sandbox with handoff once it exceeds the maximum lifetime, even with an active run", async (t) => {
    const { orgId, task, runtime, config, registry } = await seedProjectAndTask();
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });
    const plane = new StubExecutionPlane();
    const manager = makeManager(registry, plane, { idleTimeoutSec: 1200, maxLifetimeSec: 3600 });

    const sandbox = await manager.ensureSandbox(task, runtime, config);
    await insertAgentRun(orgId, task.id, sandbox, "RUNNING");
    const received: SandboxCommand[] = [];
    manager.attachStream(sandbox.id, collectingSink(received));

    await manager.reconcileSandboxes();
    assert.equal((await manager.getSandbox(sandbox.id))?.status, "STARTING", "young sandbox is left alone");

    await db
      .update(taskSandboxes)
      .set({ startedAt: new Date(Date.now() - 3_601_000) })
      .where(eq(taskSandboxes.id, sandbox.id));
    await manager.reconcileSandboxes();

    assert.equal((await manager.getSandbox(sandbox.id))?.status, "STOPPED");
    assert.deepEqual(plane.stops, [sandbox.executionRef]);
    const shutdown = received.find((cmd) => cmd.type === "SHUTDOWN");
    assert.ok(shutdown && shutdown.type === "SHUTDOWN");
    assert.equal(shutdown.saveHandoff, true);
    assert.match(shutdown.reason, /Maximum sandbox lifetime/);
  });

  it("never queues commands for a stopped sandbox and bounds the pending queue", async (t) => {
    const { orgId, task, runtime, config, registry } = await seedProjectAndTask();
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });
    const plane = new StubExecutionPlane();
    const manager = makeManager(registry, plane, { maxPendingCommands: 3 });

    const sandbox = await manager.ensureSandbox(task, runtime, config);
    for (let i = 0; i < 5; i += 1) {
      await manager.sendRunControl(sandbox.id, { type: "RUN_CONTROL", runId: "r1", kind: "STEER", message: `m${i}` });
    }
    const received: SandboxCommand[] = [];
    const detach = manager.attachStream(sandbox.id, collectingSink(received));
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      received.map((cmd) => (cmd.type === "RUN_CONTROL" ? cmd.message : cmd.type)),
      ["m2", "m3", "m4"],
      "queue keeps only the newest maxPendingCommands entries",
    );
    detach();

    await manager.stopSandboxRow(sandbox, "test stop", false, true);
    await assert.rejects(
      manager.dispatchRun(sandbox, { runId: randomUUID(), runSpecUrl: "http://x/spec", runToken: "tok" }),
      /no longer active/,
    );
    await manager.sendRunControl(sandbox.id, { type: "RUN_CONTROL", runId: "r1", kind: "STEER", message: "late" });

    const afterStop: SandboxCommand[] = [];
    manager.attachStream(sandbox.id, collectingSink(afterStop));
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(afterStop, [], "nothing was buffered for the stopped sandbox");
  });

  it("re-dispatches START_RUN after an API restart for runs the daemon does not know about", async (t) => {
    const { orgId, task, runtime, config, registry } = await seedProjectAndTask();
    t.after(async () => {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    });
    const plane = new StubExecutionPlane();
    const before = makeManager(registry, plane);
    const sandbox = await before.ensureSandbox(task, runtime, config);
    await before.onSandboxReady(sandbox.id, { sandboxId: sandbox.id, setupComponentIds: [], availableSkills: [] });

    const lostRunId = await insertAgentRun(orgId, task.id, sandbox, "QUEUED");
    const knownRunId = await insertAgentRun(orgId, task.id, sandbox, "RUNNING");
    // The START_RUN for lostRunId was only buffered in the old process and dies with it.
    await before.dispatchRun(sandbox, { runId: lostRunId, runSpecUrl: "http://old/spec", runToken: "old" });
    await before.shutdown();

    // "Restart": a fresh manager with empty in-memory state; the daemon re-attaches and heartbeats.
    const manager = makeManager(registry, plane);
    const received: SandboxCommand[] = [];
    manager.attachStream(sandbox.id, collectingSink(received));
    await manager.onSandboxHeartbeat(sandbox.id, {
      sandboxId: sandbox.id,
      activeRunIds: [knownRunId],
      setupComponentIds: [],
    });

    assert.equal(received.length, 1);
    const cmd = received[0]!;
    assert.ok(cmd.type === "START_RUN");
    assert.equal(cmd.runId, lostRunId);
    assert.equal(cmd.runSpecUrl, `http://127.0.0.1:4100/internal/runs/${lostRunId}/spec`);
    const claims = verifyRunToken(cmd.runToken, secret);
    assert.equal(claims.runId, lostRunId);
    assert.equal(claims.orgId, orgId);

    // The next heartbeat may still not list it (daemon is fetching the spec): no duplicate.
    await manager.onSandboxHeartbeat(sandbox.id, {
      sandboxId: sandbox.id,
      activeRunIds: [knownRunId],
      setupComponentIds: [],
    });
    assert.equal(received.length, 1);

    // A run this process dispatched itself is never re-sent by the reconciliation.
    const freshRunId = await insertAgentRun(orgId, task.id, sandbox, "QUEUED");
    await manager.dispatchRun(sandbox, { runId: freshRunId, runSpecUrl: "http://new/spec", runToken: "new" });
    assert.deepEqual(await manager.redispatchUndeliveredRuns(sandbox.id, []), [knownRunId]);
    assert.equal(received.filter((c) => c.type === "START_RUN" && c.runId === freshRunId).length, 1);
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
