import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { eq, like } from "drizzle-orm";
import {
  AvailableModelsResponseSchema,
  MAX_CONCURRENT_TASKS_ERROR_CODE,
  ProjectConfigV3Schema,
  ProjectSettingsSchema,
  hashProjectConfig,
  type RunSpec,
  type TaskDetail,
  type WorkerCompletePayload,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { agentRuns, events, projects, reviews, tasks, testRuns } from "../db/schema.js";
import { EventBus } from "../events/bus.js";
import { FakeDeployProvider, FakeExecutionPlane, FakeVcsProvider } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { createApp } from "../routes/app.js";
import { createDeps } from "./deps.js";
import { renderPrDescription, renderVerificationComment } from "./pr-report.js";
import { reviewsForLatestReviewCycle } from "./tasks.js";
import { WorkflowService, buildWorkerResolvedSecrets, nextRetryBranchName } from "./workflow.js";

async function waitFor<T>(
  check: () => Promise<T | null | false | undefined>,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("WorkflowService pure helpers", () => {
  it("buildWorkerResolvedSecrets filters out GitHub, LLM provider, and deploy tokens", () => {
    const config = ProjectConfigV3Schema.parse({
      version: 3,
      runtime: {
        env: {
          APP_SECRET: "${{ secrets.APP_API_SECRET }}",
          LEAK_ATTEMPT: "${{ secrets.GITHUB_TOKEN }}",
          LEAK_MCP: "${{ secrets.REMOTE_MCP_TOKEN }}",
          LEAK_CUSTOM_MCP: "${{ secrets.REMOTE_MCP_HDR }}",
        },
        sidecars: [
          {
            name: "postgres",
            image: "postgres:16-alpine",
            ports: [5432],
            env: { POSTGRES_PASSWORD: "${{ secrets.DB_PASSWORD }}" },
          },
        ],
      },
      agent: {
        providers: {
          agnes: { baseUrl: "https://apihub.agnes-ai.com/v1", apiKeySecret: "${{ secrets.AGNES_API_KEY }}" },
        },
        mcpServers: [
          {
            type: "remote",
            id: "figma",
            url: "https://mcp.figma.com/mcp",
            apiKeySecret: "${{ secrets.REMOTE_MCP_TOKEN }}",
            headers: { "X-Custom": "Prefix ${{ secrets.REMOTE_MCP_HDR }}" },
          },
          {
            type: "local",
            id: "jira",
            command: ["npx", "-y", "@sooperset/mcp-atlassian"],
            stages: ["DEVELOPMENT"],
            env: {
              JIRA_API_TOKEN: "${{ secrets.JIRA_API_TOKEN }}",
              LEAK_GH_IN_MCP: "${{ secrets.GITHUB_TOKEN }}",
            },
          },
        ],
      },
      components: [
        {
          id: "api",
          name: "API",
          envFiles: [{ path: ".env", content: "STRIPE_KEY=${{ secrets.STRIPE_KEY }}" }],
        },
      ],
      deployTargets: [
        {
          id: "cf",
          name: "CF",
          componentId: "api",
          provider: "cloudflare-worker",
          config: { workerName: "w", apiToken: "${{ secrets.CLOUDFLARE_API_TOKEN }}" },
        },
      ],
      pipeline: [{ id: "dev", name: "Dev", kind: "DEVELOPMENT" }],
    });

    const stage = config.pipeline[0]!;
    const allSecrets = {
      APP_API_SECRET: "app-sec",
      DB_PASSWORD: "db-pw",
      STRIPE_KEY: "sk-stripe",
      GITHUB_TOKEN: "ghp_must_not_leak",
      AGNES_API_KEY: "agnes_must_not_leak",
      RENDER_API_KEY: "rnd_must_not_leak",
      CLOUDFLARE_API_TOKEN: "cf_must_not_leak",
      OPENAI_API_KEY: "sk-openai-must-not-leak",
      REMOTE_MCP_TOKEN: "remote_mcp_must_not_leak",
      REMOTE_MCP_HDR: "remote_hdr_must_not_leak",
      JIRA_API_TOKEN: "jira_tok_for_dev",
    };

    const devResolved = buildWorkerResolvedSecrets(config, stage, allSecrets, "DEVELOPER");
    assert.deepEqual(devResolved, {
      APP_API_SECRET: "app-sec",
      DB_PASSWORD: "db-pw",
      STRIPE_KEY: "sk-stripe",
      JIRA_API_TOKEN: "jira_tok_for_dev",
    });

    // Disallowed stage for "jira" (and PLANNING read-only stage) must not receive JIRA_API_TOKEN or sidecar-only DB_PASSWORD.
    const planStage = ProjectConfigV3Schema.parse({
      version: 3,
      components: [{ id: "api", name: "API" }],
      pipeline: [{ id: "plan", name: "Plan", kind: "PLANNING" }],
    }).pipeline[0]!;
    const planResolved = buildWorkerResolvedSecrets(config, planStage, allSecrets, "PLANNER");
    assert.deepEqual(planResolved, {
      APP_API_SECRET: "app-sec",
      STRIPE_KEY: "sk-stripe",
    });

    // VERIFY stage retains sidecar secrets because sidecars boot during VERIFY_COMPONENT.
    const verifyStage = ProjectConfigV3Schema.parse({
      version: 3,
      components: [
        { id: "api", name: "API", verify: { tests: [{ name: "t", command: "true" }] } },
      ],
      pipeline: [{ id: "verify-api", name: "Verify", kind: "VERIFY_COMPONENT", componentId: "api", onFailure: "fail" }],
    }).pipeline[0]!;
    const verifyResolved = buildWorkerResolvedSecrets(config, verifyStage, allSecrets, "VERIFY");
    assert.deepEqual(verifyResolved, {
      APP_API_SECRET: "app-sec",
      DB_PASSWORD: "db-pw",
      STRIPE_KEY: "sk-stripe",
    });
  });

  it("nextRetryBranchName increments -rN suffixes cleanly", () => {
    assert.equal(nextRetryBranchName("task/abc-feat", "abc", "Feat", "task/{{id}}-{{slug}}"), "task/abc-feat-r2");
    assert.equal(nextRetryBranchName("task/abc-feat-r2", "abc", "Feat", "task/{{id}}-{{slug}}"), "task/abc-feat-r3");
    assert.equal(nextRetryBranchName("task/abc-feat-r9", "abc", "Feat", "task/{{id}}-{{slug}}"), "task/abc-feat-r10");
  });

  it("renders verification PR comments and PR descriptions", () => {
    const comment = renderVerificationComment({
      stageName: "Verify Web",
      componentId: "web",
      testRun: {
        id: "tr-1",
        taskId: "t-1",
        stageId: "verify-web",
        stageVisit: 1,
        componentId: "web",
        command: "npx playwright test",
        status: "COMPLETED",
        attempt: 1,
        executionRef: null,
        exitCode: 0,
        passed: 5,
        failed: 0,
        skipped: 1,
        durationMs: 2500,
        output: null,
        summaryMarkdown: "All critical flows passed.",
        error: null,
        coverageChecked: true,
        generatedSpecPath: "e2e/generated.spec.ts",
        startedAt: new Date(),
        completedAt: new Date(),
        createdAt: new Date(),
      },
      commandResults: [
        { name: "playwright", command: "npx playwright test", componentId: "web", exitCode: 0, durationMs: 2500, optional: false, passed: true, error: null },
      ],
    });
    assert.match(comment, /PASSED/);
    assert.match(comment, /5 passed/);
    assert.match(comment, /e2e\/generated\.spec\.ts/);

    const body = renderPrDescription({
      task: {
        id: "t-1",
        projectId: "p-1",
        title: "Add toggle",
        description: "Adds dark mode toggle.",
        stageId: "dev",
        stageKind: "DEVELOPMENT",
        stageVisit: 1,
        status: "RUNNING",
        rejectCounts: {},
        plan: "1. Edit App.tsx",
        issueNumber: 17,
        issueUrl: null,
        branchName: "task/t-1-add-toggle",
        pullRequestNumber: null,
        pullRequestUrl: null,
        mergedCommitSha: null,
        pendingFeedback: null,
        error: null,
        configHash: "abc",
        configSnapshot: null,
        stageEnteredAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      plan: "1. Edit App.tsx",
      changedFiles: ["src/App.tsx"],
    });
    assert.match(body, /Closes #17/);
    assert.match(body, /src\/App\.tsx/);
  });
});

describe("WorkflowService & App v3 pipeline engine", () => {
  const createdProjectIds: string[] = [];
  let tempDir = "";
  let fakePlane: FakeExecutionPlane;
  let fakeVcs: FakeVcsProvider;
  let workflow: WorkflowService;
  let app: ReturnType<typeof createApp>;

  before(async () => {
    await runMigrations();
    // Clean up any leftover projects from interrupted test runs
    await db.delete(projects).where(like(projects.slug, "wf-test-%")).catch(() => undefined);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-wf-test-"));
    fakePlane = new FakeExecutionPlane({ stepDelayMs: 20, pauseableStepDelayMs: 40 });
    fakeVcs = new FakeVcsProvider("acme", "widget");

    const bus = new EventBus();
    const artifacts = new LocalFsArtifactStore(tempDir);

    const registry = new ProjectRegistry({
      fakes: false,
      env: { SANDBOX_IMAGE: "mcr.microsoft.com/playwright:v1.62.1-noble", MODEL_DEVELOPER: "dev-model", MODEL_FAST: "fast-model" },
      loadSecrets: async () => ({
        GITHUB_TOKEN: "ghp_test_token",
        DB_PASSWORD: "db-password-secret",
        OPENAI_API_KEY: "sk-openai-secret",
      }),
      vcsProvider: fakeVcs,
    });

    // Override buildRuntime deploy provider via fakes=true? Instead test with fakes=true for FakeDeployProvider
    const fakeRegistry = new ProjectRegistry({
      fakes: true,
      env: { SANDBOX_IMAGE: "mcr.microsoft.com/playwright:v1.62.1-noble", MODEL_DEVELOPER: "dev-model", MODEL_FAST: "fast-model" },
      loadSecrets: async () => ({
        GITHUB_TOKEN: "ghp_test_token",
        DB_PASSWORD: "db-password-secret",
        OPENAI_API_KEY: "sk-openai-secret",
      }),
      onFakeVcs: (projectId, vcs) => {
        fakePlane.registerVcs(projectId, vcs);
      },
    });
    void registry;

    const deps = createDeps({
      db,
      executionPlane: fakePlane,
      artifacts,
      bus,
      registry: fakeRegistry,
      runTokenSecret: "workflow-test-secret-32-bytes-long",
      workerControlPlaneUrl: "http://127.0.0.1:4000",
    });

    workflow = new WorkflowService(deps, {
      reconcileGraceMs: 25,
      maxGlobalConcurrentTasks: 100,
      controlPlanePublicUrl: "http://localhost:3000",
    });
    app = createApp(workflow, { controlPlaneUrl: "http://localhost:3000" });
  });

  after(async () => {
    for (const pid of createdProjectIds) {
      await db.delete(projects).where(eq(projects.id, pid)).catch(() => undefined);
    }
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    await closeDb().catch(() => undefined);
  });

  async function createTestProject(overrides?: Partial<ProjectConfigV3>, maxConcurrentTasks = 5) {
    const config = ProjectConfigV3Schema.parse({
      version: 3,
      vcs: { provider: "github", createIssueOnTask: true, branchTemplate: "task/{{id}}-{{slug}}" },
      runtime: {
        env: { DB_PASS: "${{ secrets.DB_PASSWORD }}" },
      },
      components: [
        {
          id: "web",
          name: "Web",
          dir: ".",
          paths: ["src/**"],
          checks: [{ name: "build", command: "pnpm build" }],
          verify: {
            runner: "generic",
            tests: [{ name: "smoke", command: "pnpm test:smoke" }],
          },
        },
      ],
      reviewers: [
        { id: "frontend", name: "Frontend", preset: "frontend", checklist: ["Check UI"], appliesTo: ["web"] },
        { id: "security", name: "Security", preset: "security", checklist: ["Check XSS"], appliesTo: "all" },
      ],
      deployTargets: [
        {
          id: "web-prod",
          name: "Web Prod",
          componentId: "web",
          provider: "http-health",
          config: { healthUrl: "https://widget.example/health" },
        },
      ],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 1 },
        { id: "verify-web", name: "Verify Web", kind: "VERIFY_COMPONENT", componentId: "web", onFailure: "reject_to_dev", maxRejectLoops: 1 },
        { id: "gate", name: "Command Gate", kind: "COMMAND_GATE", commands: [{ name: "lint", command: "pnpm lint" }], onFailure: "reject_to_dev", maxRejectLoops: 1 },
        { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend", "security"], onReject: "human_review" },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
        { id: "deploy", name: "Deploy", kind: "DEPLOY", deployTargetIds: ["web-prod"] },
      ],
      ...overrides,
    });

    const slug = `wf-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const [row] = await db
      .insert(projects)
      .values({
        slug,
        name: "WF Test",
        owner: "acme",
        repo: "widget",
        defaultBranch: "main",
        config,
        configHash: hashProjectConfig(config),
        maxConcurrentTasks,
      })
      .returning();
    createdProjectIds.push(row!.id);
    return row!;
  }

  it("executes full linear pipeline: PLANNING (question + approval) -> DEV -> VERIFY -> GATE -> AGENT_REVIEW -> HUMAN_REVIEW -> DEPLOY -> DONE", async () => {
    const project = await createTestProject();
    const task = await workflow.createTask({
      projectId: project.id,
      title: "Add feature X",
      description: "Implement feature X. ASK_QUESTION",
    });

    await workflow.start(task.id);

    // Wait for planner question
    const waitingQ = await waitFor(async () => {
      const detail = await workflow.taskDetail(task.id);
      return detail.status === "WAITING" && detail.questions.length === 1 ? detail : null;
    });
    assert.equal(waitingQ.stageKind, "PLANNING");
    assert.ok(waitingQ.issueNumber != null, "createIssueOnTask should create issue on start");

    // Verify planner run spec never leaked GITHUB_TOKEN or OPENAI_API_KEY
    const plannerRun = waitingQ.agentRuns[0]!;
    const spec = await workflow.getRunSpec(plannerRun.id);
    assert.ok(spec);
    assert.deepEqual(spec.resolvedSecrets, { DB_PASSWORD: "db-password-secret" });

    // Answer question -> planner resumes -> creates plan approval -> WAITING
    await workflow.answerQuestion(task.id, waitingQ.questions[0]!.id, "Yes, add Playwright coverage");
    const waitingPlanApproval = await waitFor(async () => {
      const detail = await workflow.taskDetail(task.id);
      return detail.status === "WAITING" && detail.approvals.length === 1 ? detail : null;
    });
    assert.ok(waitingPlanApproval.plan);

    // Approve plan -> progresses through DEV -> VERIFY -> GATE -> AGENT_REVIEW -> HUMAN_REVIEW (WAITING)
    await workflow.decideApproval(task.id, waitingPlanApproval.approvals[0]!.id, { decision: "APPROVED" });

    const waitingHumanReview = await waitFor(async () => {
      const detail = await workflow.taskDetail(task.id);
      return detail.stageKind === "HUMAN_REVIEW" && detail.status === "WAITING" ? detail : null;
    }, 8_000);

    assert.ok(waitingHumanReview.pullRequestNumber != null);
    assert.ok(waitingHumanReview.branchName);
    assert.equal(waitingHumanReview.reviews.length, 2);
    assert.equal(waitingHumanReview.testRuns.length, 2); // VERIFY + COMMAND_GATE

    // Verify reviewsForLatestReviewCycle returns the 2 reviews while in HUMAN_REVIEW
    const latestReviews = await reviewsForLatestReviewCycle(task.id, db);
    assert.equal(latestReviews.length, 2);

    // Approve HUMAN_REVIEW -> merges PR -> DEPLOY -> polls to LIVE -> DONE
    await workflow.humanReviewAction(task.id, { decision: "APPROVED" });

    const inDeployOrDone = await waitFor(async () => {
      const detail = await workflow.taskDetail(task.id);
      if (detail.stageKind === "DEPLOY" && detail.status === "RUNNING") {
        await workflow.pollDeployments();
      }
      const fresh = await workflow.taskDetail(task.id);
      return fresh.stageKind === "DONE" && fresh.status === "COMPLETED" ? fresh : null;
    }, 8_000);

    assert.ok(inDeployOrDone.mergedCommitSha);
    assert.equal(inDeployOrDone.deployments.length, 1);
    assert.equal(inDeployOrDone.deployments[0]?.status, "LIVE");
  });

  it("supports AGENT_REVIEW reject_to_dev loop and isolates reviewsForLatestReviewCycle to latest cycle", async () => {
    const project = await createTestProject({
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 1 },
        { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend", "security"], onReject: "reject_to_dev" },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
    });

    const task = await workflow.createTask({
      projectId: project.id,
      title: "Fix null guard",
      description: "FAKE_REVIEW_REJECT on first review visit",
    });

    await workflow.start(task.id);

    const atHuman = await waitFor(async () => {
      const detail = await workflow.taskDetail(task.id);
      return detail.stageKind === "HUMAN_REVIEW" && detail.status === "WAITING" ? detail : null;
    }, 8_000);

    // First AGENT_REVIEW (stageVisit=1) rejected back to DEVELOPMENT, second (stageVisit=2) passed!
    assert.equal(atHuman.rejectCounts["agent-review"], 1);
    assert.equal(atHuman.reviews.length, 4); // 2 reviewers * 2 visits

    // C3 fix: reviewsForLatestReviewCycle must return ONLY visit 2's 2 PASS reviews!
    const cycleReviews = await reviewsForLatestReviewCycle(task.id, db);
    assert.equal(cycleReviews.length, 2);
    assert.ok(cycleReviews.every((r) => r.stageVisit === 2 && r.verdict === "PASS"));
  });

  it("handles retryWithNewBranch (C3 fix) and idempotent onWorkerComplete", async () => {
    const project = await createTestProject({
      pipeline: [
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 0 },
        { id: "gate", name: "Gate", kind: "COMMAND_GATE", commands: [{ name: "lint", command: "pnpm lint" }], onFailure: "fail", maxRejectLoops: 0 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
    });

    const task = await workflow.createTask({ projectId: project.id, title: "Branch Retry Test", description: "desc" });
    fakePlane.setManualCompletion(task.id, "gate", true);
    await workflow.start(task.id);

    // Wait until COMMAND_GATE is RUNNING with logs flushed or executionRef assigned
    const gateRun = await waitFor(async () => {
      const detail = await workflow.taskDetail(task.id);
      return detail.stageKind === "COMMAND_GATE" && detail.testRuns[0]?.executionRef ? detail.testRuns[0] : null;
    });

    // Simulate failed COMMAND_GATE completion + duplicate callback
    const failPayload: WorkerCompletePayload = {
      runId: gateRun.id,
      status: "FAILED",
      exitCode: 1,
      error: "Lint error",
      opencodeSessionId: null,
      durationMs: 50,
      planner: null,
      review: null,
      testSummary: null,
      commandResults: [{ name: "lint", command: "pnpm lint", componentId: null, exitCode: 1, durationMs: 50, optional: false, passed: false, error: "Lint error" }],
      commitSha: null,
      changedFiles: [],
      artifacts: [],
    };
    await Promise.all([
      workflow.onWorkerComplete(gateRun.id, failPayload),
      workflow.onWorkerComplete(gateRun.id, failPayload),
    ]);

    const failedDetail = await workflow.taskDetail(task.id);
    assert.equal(failedDetail.status, "FAILED");
    assert.ok(failedDetail.branchName);
    const oldBranch = failedDetail.branchName!;
    assert.ok(failedDetail.pullRequestNumber != null);

    // Re-enable scripted completion for retryWithNewBranch
    fakePlane.setManualCompletion(task.id, "gate", false);
    await workflow.retryWithNewBranch(task.id);

    const recovered = await waitFor(async () => {
      const d = await workflow.taskDetail(task.id);
      return d.stageKind === "HUMAN_REVIEW" && d.status === "WAITING" ? d : null;
    }, 8_000);

    assert.equal(recovered.branchName, `${oldBranch}-r2`);
    assert.ok(recovered.pullRequestNumber != null);
  });

  it("enforces maxConcurrentTasks race-free with pg_advisory_xact_lock and fails orphaned runs in reconciler", async () => {
    const project = await createTestProject(
      {
        pipeline: [
          { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
          { id: "development", name: "Development", kind: "DEVELOPMENT" },
        ],
      },
      1,
    );

    const t1 = await workflow.createTask({ projectId: project.id, title: "Task One", description: "one" });
    const t2 = await workflow.createTask({ projectId: project.id, title: "Task Two", description: "two" });

    const results = await Promise.allSettled([workflow.start(t1.id), workflow.start(t2.id)]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const err = rejected[0]!.reason as { status?: number; code?: string };
    assert.equal(err.status, 409);
    assert.equal(err.code, MAX_CONCURRENT_TASKS_ERROR_CODE);

    // Create an orphaned RUNNING run with executionRef pointing to missing container and test reconciler
    const t3 = await workflow.createTask({ projectId: project.id, title: "Orphan Run", description: "orphan" });
    const [updatedT3] = await db
      .update(tasks)
      .set({ stageId: "planning", stageKind: "PLANNING", stageVisit: 1, status: "RUNNING", configSnapshot: project.config })
      .where(eq(tasks.id, t3.id))
      .returning();
    const [orphanRun] = await db
      .insert(agentRuns)
      .values({
        taskId: updatedT3!.id,
        stageId: "planning",
        stageVisit: 1,
        agent: "PLANNER",
        status: "RUNNING",
        attempt: 1,
        model: "fast-model",
        executionRef: "fake-nonexistent-container",
        startedAt: new Date(),
      })
      .returning();
    assert.ok(orphanRun);

    // First pass records firstSeen timestamp
    await workflow.reconcileActiveRuns();
    // Wait past reconcileGraceMs (25ms)
    await new Promise((r) => setTimeout(r, 40));
    await workflow.reconcileActiveRuns();

    const reconciledTask = await workflow.taskDetail(t3.id);
    assert.equal(reconciledTask.status, "FAILED");
    assert.match(reconciledTask.error ?? "", /disappeared/);

    // A task parked in WAITING (no active container) must not consume a concurrency slot.
    const waitProject = await createTestProject(
      {
        pipeline: [
          { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
          { id: "development", name: "Development", kind: "DEVELOPMENT" },
          { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: false },
        ],
      },
      1,
    );
    const waitingTask = await workflow.createTask({ projectId: waitProject.id, title: "Waiting Task", description: "waiting" });
    await db
      .update(tasks)
      .set({
        stageId: "human-review",
        stageKind: "HUMAN_REVIEW",
        stageVisit: 1,
        status: "WAITING",
        configSnapshot: waitProject.config,
      })
      .where(eq(tasks.id, waitingTask.id));
    assert.deepEqual(await workflow.activeTasks(waitProject.id), []);
    const nextTask = await workflow.createTask({ projectId: waitProject.id, title: "Next Task", description: "next" });
    const startedNext = await workflow.start(nextTask.id);
    assert.equal(startedNext.status, "RUNNING");
  });

  it("restricts CORS to CONTROL_PLANE_URL, removes /demo/* and /projects/inspect*", async () => {
    // Allowed origin
    const okRes = await app.request("/api/health", { headers: { Origin: "http://localhost:3000" } });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("access-control-allow-origin"), "http://localhost:3000");

    // No-origin server-to-server request
    const s2sRes = await app.request("/api/health");
    assert.equal(s2sRes.status, 200);

    // Foreign browser origin rejected (including path-suffixed or null origins)
    const evilRes = await app.request("/api/health", { headers: { Origin: "https://evil.example" } });
    assert.equal(evilRes.status, 403);
    assert.equal(evilRes.headers.get("access-control-allow-origin"), null);

    const pathOriginRes = await app.request("/api/health", { headers: { Origin: "http://localhost:3000/extra" } });
    assert.equal(pathOriginRes.status, 403);

    const nullOriginRes = await app.request("/api/health", { headers: { Origin: "null" } });
    assert.equal(nullOriginRes.status, 403);

    // /demo/* removed
    const demoRes = await app.request("/api/projects/some-id/demo/run", { method: "POST" });
    assert.equal(demoRes.status, 404);
  });

  it("reconstructs RunSpec from DB fallback, persists LOG artifacts scoped by taskId, and returns 409 on duplicate HTTP actions", async () => {
    const project = await createTestProject({
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 0 },
        { id: "gate", name: "Gate", kind: "COMMAND_GATE", commands: [{ name: "lint", command: "pnpm lint" }], onFailure: "fail", maxRejectLoops: 0 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: false },
      ],
    });

    const task = await workflow.createTask({
      projectId: project.id,
      title: "Adversarial HTTP & DB Fallback",
      description: "Please ASK_QUESTION first",
    });
    const otherTask = await workflow.createTask({
      projectId: project.id,
      title: "Other Task",
      description: "isolation check",
    });

    // Duplicate POST /start -> 200 then 409
    const start1 = await app.request(`/api/tasks/${task.id}/start`, { method: "POST" });
    assert.equal(start1.status, 200);
    const start2 = await app.request(`/api/tasks/${task.id}/start`, { method: "POST" });
    assert.equal(start2.status, 409);

    const waitingQ = await waitFor(async () => {
      const d = await workflow.taskDetail(task.id);
      return d.status === "WAITING" && d.questions.length === 1 ? d : null;
    });

    // Fresh WorkflowService with empty activeRunSpecs reconstructs agentRun RunSpec from DB without leaking secrets
    const statelessWorkflow = new WorkflowService(workflow.deps, {
      reconcileGraceMs: 25,
      maxGlobalConcurrentTasks: 10,
      controlPlanePublicUrl: "http://localhost:3000",
    });
    const plannerRun = waitingQ.agentRuns[0]!;
    const reconstructedAgentSpec = await statelessWorkflow.getRunSpec(plannerRun.id);
    assert.ok(reconstructedAgentSpec);
    assert.equal(reconstructedAgentSpec.runKind, "PLANNER");
    assert.deepEqual(reconstructedAgentSpec.resolvedSecrets, { DB_PASSWORD: "db-password-secret" });
    assert.equal(reconstructedAgentSpec.resolvedSecrets.GITHUB_TOKEN, undefined);
    assert.equal(reconstructedAgentSpec.resolvedSecrets.OPENAI_API_KEY, undefined);

    // LOG artifact persisted and scoped strictly by taskId
    const logArtifact = waitingQ.artifacts.find((a) => a.type === "LOG");
    assert.ok(logArtifact, "LOG artifact should be persisted after run completes");
    const artRes = await app.request(`/api/tasks/${task.id}/artifacts/${logArtifact.id}/content?download=1`);
    assert.equal(artRes.status, 200);
    assert.equal(artRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(artRes.headers.get("content-disposition") ?? "", /attachment; filename="run\.log"/);
    const artBody = await artRes.text();
    assert.match(artBody, /\[fake-worker\]/);

    // Cross-task artifact access is rejected with 404
    const crossTaskArt = await app.request(`/api/tasks/${otherTask.id}/artifacts/${logArtifact.id}/content`);
    assert.equal(crossTaskArt.status, 404);

    // Duplicate answerQuestion -> 200 then 409
    const qId = waitingQ.questions[0]!.id;
    const ans1 = await app.request(`/api/tasks/${task.id}/questions/${qId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer: "Proceed" }),
    });
    assert.equal(ans1.status, 200);
    const ans2 = await app.request(`/api/tasks/${task.id}/questions/${qId}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer: "Proceed again" }),
    });
    assert.equal(ans2.status, 409);

    const waitingPlan = await waitFor(async () => {
      const d = await workflow.taskDetail(task.id);
      return d.status === "WAITING" && d.approvals.length === 1 ? d : null;
    });

    // human-review endpoint refuses PLANNING stage with 409
    const wrongStageHr = await app.request(`/api/tasks/${task.id}/human-review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "APPROVED" }),
    });
    assert.equal(wrongStageHr.status, 409);

    // Duplicate decideApproval -> 200 then 409
    const apId = waitingPlan.approvals[0]!.id;
    const dec1 = await app.request(`/api/tasks/${task.id}/approvals/${apId}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "APPROVED" }),
    });
    assert.equal(dec1.status, 200);
    const dec2 = await app.request(`/api/tasks/${task.id}/approvals/${apId}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "APPROVED" }),
    });
    assert.equal(dec2.status, 409);

    const waitingHr = await waitFor(async () => {
      const d = await workflow.taskDetail(task.id);
      return d.stageKind === "HUMAN_REVIEW" && d.status === "WAITING" ? d : null;
    }, 8_000);

    // DB fallback reconstruction for testRun (COMMAND_GATE)
    const gateTestRun = waitingHr.testRuns[0]!;
    const reconstructedTestSpec = await statelessWorkflow.getRunSpec(gateTestRun.id);
    assert.ok(reconstructedTestSpec);
    assert.equal(reconstructedTestSpec.runKind, "COMMAND_GATE");

    // Duplicate human-review -> 200 then 409
    const hr1 = await app.request(`/api/tasks/${task.id}/human-review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "APPROVED" }),
    });
    assert.equal(hr1.status, 200);
    const hr2 = await app.request(`/api/tasks/${task.id}/human-review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "APPROVED" }),
    });
    assert.equal(hr2.status, 409);

    const done = await waitFor(async () => {
      const d = await workflow.taskDetail(task.id);
      return d.stageKind === "DONE" && d.status === "COMPLETED" ? d : null;
    });
    assert.equal(done.status, "COMPLETED");
  });

  it("handles stop() vs late onWorkerComplete() race cleanly without advancing stopped task", async () => {
    const project = await createTestProject({
      pipeline: [
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 0 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: false },
      ],
    });
    const task = await workflow.createTask({ projectId: project.id, title: "Stop Race", description: "stop race" });
    fakePlane.setManualCompletion(task.id, "development", true);

    await workflow.start(task.id);
    const devRun = await waitFor(async () => {
      const d = await workflow.taskDetail(task.id);
      return d.stageKind === "DEVELOPMENT" && d.agentRuns[0]?.executionRef ? d.agentRuns[0] : null;
    });

    await workflow.stop(task.id);
    await workflow.onWorkerComplete(devRun.id, {
      runId: devRun.id,
      status: "COMPLETED",
      exitCode: 0,
      error: null,
      opencodeSessionId: "ses_late",
      durationMs: 25,
      planner: null,
      review: null,
      testSummary: null,
      commandResults: [],
      commitSha: "deadbeef",
      changedFiles: ["src/index.ts"],
      artifacts: [],
    });

    const finalDetail = await workflow.taskDetail(task.id);
    assert.equal(finalDetail.status, "FAILED");
    assert.equal(finalDetail.stageId, "development");
    assert.equal(finalDetail.error, "Stopped by operator");
    assert.equal(finalDetail.agentRuns[0]?.status, "CANCELLED");
    fakePlane.setManualCompletion(task.id, "development", false);
  });

  it("GET /api/models and PATCH /api/projects/:projectId/settings update models and recompute configHash", async () => {
    const project = await createTestProject();
    const initialHash = project.configHash;

    const missingModelsRes = await app.request("/api/models?projectId=does-not-exist-project");
    assert.equal(missingModelsRes.status, 404);

    const modelsRes = await app.request(`/api/models?projectId=${encodeURIComponent(project.id)}`);
    assert.equal(modelsRes.status, 200);
    const modelsJson = AvailableModelsResponseSchema.parse(await modelsRes.json());
    assert.ok(modelsJson.models.length >= 3);
    assert.ok(modelsJson.models.some((m) => m.free));

    const emptyPatch = await app.request(`/api/projects/${project.id}/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(emptyPatch.status, 400);

    const patchRes = await app.request(`/api/projects/${project.id}/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        maxConcurrentTasks: 6,
        models: {
          developer: "opencode-go/gpt-5.6-luna",
          fast: "opencode-go/claude-haiku-5-5",
        },
      }),
    });
    assert.equal(patchRes.status, 200);
    const updatedSettings = ProjectSettingsSchema.parse(await patchRes.json());
    assert.equal(updatedSettings.maxConcurrentTasks, 6);
    assert.deepEqual(updatedSettings.project.config.agent.models, {
      developer: "opencode-go/gpt-5.6-luna",
      fast: "opencode-go/claude-haiku-5-5",
    });
    assert.notEqual(updatedSettings.project.configHash, initialHash);
    assert.equal(updatedSettings.project.configHash, hashProjectConfig(updatedSettings.project.config));

    // Concurrent settings updates serialize cleanly via row lock without losing either change
    const [rConcurrency, rModels] = await Promise.all([
      app.request(`/api/projects/${project.id}/settings`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ maxConcurrentTasks: 4 }),
      }),
      app.request(`/api/projects/${project.id}/settings`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          models: {
            developer: "opencode/beam-free",
            fast: "opencode/big-pickle",
          },
        }),
      }),
    ]);
    assert.equal(rConcurrency.status, 200);
    assert.equal(rModels.status, 200);

    const invalidModelPatch = await app.request(`/api/projects/${project.id}/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: {
          developer: "opencode-go/bad\nmodel",
          fast: "opencode-go/claude-haiku-5-5",
        },
      }),
    });
    assert.equal(invalidModelPatch.status, 400);

    const latestRes = await app.request(`/api/projects/${project.id}`);
    assert.equal(latestRes.status, 200);
    const latestSettings = ProjectSettingsSchema.parse(await latestRes.json());
    assert.equal(latestSettings.maxConcurrentTasks, 4);
    assert.deepEqual(latestSettings.project.config.agent.models, {
      developer: "opencode/beam-free",
      fast: "opencode/big-pickle",
    });
  });

  it("supports pause -> steer -> resume, 1-click pause & steer, atomic proxy usage tap, and MAX_PAUSED_RUN_MIN timeout", async () => {
    const project = await createTestProject();
    const taskRes = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: project.id,
        title: "Pauseable task",
        description: "Test pause, steer, resume, and usage. FAKE_PAUSEABLE",
      }),
    });
    assert.equal(taskRes.status, 201);
    const created = (await taskRes.json()) as { id: string };

    const sseUsageMessages: Array<{ agentRunId: string; inputTokens: number }> = [];
    const unsub = workflow.deps.bus.subscribe((msg) => {
      if (msg.kind === "agent_usage" && msg.taskId === created.id) {
        sseUsageMessages.push({ agentRunId: msg.agentRunId, inputTokens: msg.usage.inputTokens });
      }
    });

    try {
      const startRes = await app.request(`/api/tasks/${created.id}/start`, { method: "POST" });
      assert.equal(startRes.status, 200);

      // Wait until PLANNING run is active before pausing
      await waitFor(async () => {
        const d = (await (await app.request(`/api/tasks/${created.id}`)).json()) as TaskDetail;
        return d.status === "RUNNING" && d.agentRuns.some((r) => r.status === "RUNNING") ? d : null;
      });

      // Pause while running in PLANNING
      const pauseRes = await app.request(`/api/tasks/${created.id}/pause`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(pauseRes.status, 200);

      const pausedDetail = await waitFor(async () => {
        const d = (await (await app.request(`/api/tasks/${created.id}`)).json()) as TaskDetail;
        return d.status === "PAUSED" ? d : null;
      });
      assert.equal(pausedDetail.status, "PAUSED");
      assert.ok(pausedDetail.agentRuns.some((r) => r.status === "PAUSED"));
      assert.ok(pausedDetail.runCommands.some((c) => c.kind === "PAUSE" && c.status === "ACKED"));

      // Record atomic proxy delta while paused/running & verify max(worker, proxy)
      const activeRunId = pausedDetail.agentRuns[0]!.id;
      await workflow.recordProxyUsage(activeRunId, {
        inputTokens: 5000,
        outputTokens: 600,
        reasoningTokens: 50,
        cacheReadTokens: 1000,
        cacheWriteTokens: 0,
      });

      const afterProxy = (await (await app.request(`/api/tasks/${created.id}`)).json()) as TaskDetail;
      assert.equal(afterProxy.agentRuns[0]!.inputTokens >= 5000, true);
      assert.ok(sseUsageMessages.some((m) => m.agentRunId === activeRunId && m.inputTokens >= 5000));

      // Steer while paused -> resumes and completes PLANNING into WAITING (approval)
      const steerRes = await app.request(`/api/tasks/${created.id}/steer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Keep the plan concise" }),
      });
      assert.equal(steerRes.status, 200);

      const waitingApproval = await waitFor(async () => {
        const d = (await (await app.request(`/api/tasks/${created.id}`)).json()) as TaskDetail;
        return d.status === "WAITING" && d.approvals.some((a) => a.status === "PENDING") ? d : null;
      });
      assert.ok(waitingApproval.runCommands.some((c) => c.kind === "STEER" && c.status === "APPLIED"));
      assert.ok(waitingApproval.events.some((e) => e.type === "AGENT_RUN_PAUSED"));
      assert.ok(waitingApproval.events.some((e) => e.type === "AGENT_RUN_RESUMED"));
      assert.ok(waitingApproval.events.some((e) => e.type === "AGENT_RUN_STEERED"));

      // Approve plan -> enters DEVELOPMENT (FAKE_PAUSEABLE) -> 1-click PAUSE_AND_STEER
      const planApproval = waitingApproval.approvals.find((a) => a.status === "PENDING")!;
      await app.request(`/api/tasks/${created.id}/approvals/${planApproval.id}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "APPROVED" }),
      });

      await waitFor(async () => {
        const d = (await (await app.request(`/api/tasks/${created.id}`)).json()) as TaskDetail;
        return d.stageKind === "DEVELOPMENT" && d.agentRuns.some((r) => r.agent === "DEVELOPER" && r.status === "RUNNING")
          ? d
          : null;
      });

      const oneClickSteer = await app.request(`/api/tasks/${created.id}/steer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Add extra unit tests" }),
      });
      assert.equal(oneClickSteer.status, 200);

      const humanReview = await waitFor(async () => {
        const d = (await (await app.request(`/api/tasks/${created.id}`)).json()) as TaskDetail;
        return d.stageKind === "HUMAN_REVIEW" && d.status === "WAITING" ? d : null;
      }, 15_000);
      assert.ok(
        humanReview.runCommands.some((c) => c.kind === "PAUSE_AND_STEER" && c.status === "APPLIED"),
      );

      // Test MAX_PAUSED_RUN_MIN idle cancellation in reconciler
      const task2Res = await app.request("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: project.id,
          title: "Expired pause task",
          description: "FAKE_PAUSEABLE",
        }),
      });
      const task2 = (await task2Res.json()) as { id: string };
      await app.request(`/api/tasks/${task2.id}/start`, { method: "POST" });
      await waitFor(async () => {
        const d = (await (await app.request(`/api/tasks/${task2.id}`)).json()) as TaskDetail;
        return d.status === "RUNNING" && d.agentRuns.some((r) => r.status === "RUNNING") ? d : null;
      });
      await app.request(`/api/tasks/${task2.id}/pause`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      const paused2 = await waitFor(async () => {
        const d = (await (await app.request(`/api/tasks/${task2.id}`)).json()) as TaskDetail;
        return d.status === "PAUSED" ? d : null;
      });
      const stalePausedAt = new Date(Date.now() - 45 * 60_000);
      await db
        .update(agentRuns)
        .set({ pausedAt: stalePausedAt })
        .where(eq(agentRuns.id, paused2.agentRuns[0]!.id));

      await workflow.reconcileActiveRuns();
      const failed2 = (await (await app.request(`/api/tasks/${task2.id}`)).json()) as TaskDetail;
      assert.equal(failed2.status, "FAILED");
      assert.match(failed2.error ?? "", /idle limit/i);
    } finally {
      unsub();
    }
  });

  it("handles multi-reviewer AGENT_REVIEW partial pause, explicit/ambiguous/terminal agentRunId validation, and paused reviewer timeout failure", async () => {
    const project = await createTestProject({
      pipeline: [
        { id: "development", name: "Development", kind: "DEVELOPMENT" },
        { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend", "security"], onReject: "human_review" },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: false },
      ],
    });

    const task = await workflow.createTask({
      projectId: project.id,
      title: "Multi-reviewer control",
      description: "Test partial pause & agentRunId validation",
    });

    fakePlane.setManualCompletion(task.id, "agent-review", true);
    try {
      await db
        .update(tasks)
        .set({
          stageId: "agent-review",
          stageKind: "AGENT_REVIEW",
          stageVisit: 1,
          status: "RUNNING",
          branchName: "task/multi-rev",
          configSnapshot: project.config,
        })
        .where(eq(tasks.id, task.id));

      const taskRow = (await db.select().from(tasks).where(eq(tasks.id, task.id)))[0]!;
      await workflow.dispatchStage(taskRow);

      const initialDetail = await waitFor(async () => {
        const d = await workflow.taskDetail(task.id);
        return d.agentRuns.length === 2 && d.agentRuns.every((r) => Boolean(r.executionRef)) ? d : null;
      });
      const rev1 = initialDetail.agentRuns.find((r) => r.reviewerId === "frontend")!;
      const rev2 = initialDetail.agentRuns.find((r) => r.reviewerId === "security")!;

      // Ambiguous steer without agentRunId when 2 reviewers are active -> 409
      const ambiguousSteer = await app.request(`/api/tasks/${task.id}/steer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Focus on auth" }),
      });
      assert.equal(ambiguousSteer.status, 409);
      assert.match(await ambiguousSteer.text(), /specify agentRunId/i);

      // Pause ONLY rev2, then let rev1 complete -> task must NOT settle early and must transition to PAUSED
      const pauseRev2 = await app.request(`/api/tasks/${task.id}/pause`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentRunId: rev2.id }),
      });
      assert.equal(pauseRev2.status, 200);

      await workflow.handleWorkerState(rev2.id, {
        runId: rev2.id,
        state: "PAUSED",
        ackedCommandIds: [],
        appliedCommandIds: [],
      });

      const whileRev1Running = await workflow.taskDetail(task.id);
      assert.equal(whileRev1Running.status, "RUNNING");

      // Resume rev2 directly while rev1 is still running -> 200 (partial pause resume)
      const resumePartial = await app.request(`/api/tasks/${task.id}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentRunId: rev2.id }),
      });
      assert.equal(resumePartial.status, 200);

      // Pause rev2 again and complete rev1 -> task transitions to PAUSED and waits
      await app.request(`/api/tasks/${task.id}/pause`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentRunId: rev2.id }),
      });
      await workflow.handleWorkerState(rev2.id, {
        runId: rev2.id,
        state: "PAUSED",
        ackedCommandIds: [],
        appliedCommandIds: [],
      });

      await workflow.onWorkerComplete(rev1.id, {
        runId: rev1.id,
        status: "COMPLETED",
        exitCode: 0,
        error: null,
        opencodeSessionId: "ses_r1",
        durationMs: 20,
        planner: null,
        review: { verdict: "PASS", findings: [] },
        testSummary: null,
        commandResults: [],
        commitSha: null,
        changedFiles: ["src/index.ts"],
        artifacts: [],
      });

      const afterRev1Complete = await workflow.taskDetail(task.id);
      assert.equal(afterRev1Complete.stageKind, "AGENT_REVIEW");
      assert.equal(afterRev1Complete.status, "PAUSED");

      // Targeting terminal rev1 with pause or steer -> 409
      const pauseTerminal = await app.request(`/api/tasks/${task.id}/pause`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentRunId: rev1.id }),
      });
      assert.equal(pauseTerminal.status, 409);
      assert.match(await pauseTerminal.text(), /COMPLETED/);

      const steerTerminal = await app.request(`/api/tasks/${task.id}/steer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentRunId: rev1.id, message: "Too late" }),
      });
      assert.equal(steerTerminal.status, 409);

      // Unknown agentRunId -> 404
      const unknownRun = await app.request(`/api/tasks/${task.id}/pause`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentRunId: "00000000-0000-4000-8000-000000000099" }),
      });
      assert.equal(unknownRun.status, 404);

      // If rev2 exceeds MAX_PAUSED_RUN_MIN, reconciler must FAIL the task instead of advancing as PASS!
      await db
        .update(agentRuns)
        .set({ pausedAt: new Date(Date.now() - 45 * 60_000) })
        .where(eq(agentRuns.id, rev2.id));
      await workflow.reconcileActiveRuns();

      const failedAfterPauseTimeout = await workflow.taskDetail(task.id);
      assert.equal(failedAfterPauseTimeout.stageKind, "AGENT_REVIEW");
      assert.equal(failedAfterPauseTimeout.status, "FAILED");
      assert.match(failedAfterPauseTimeout.error ?? "", /idle limit/i);
    } finally {
      fakePlane.setManualCompletion(task.id, "agent-review", false);
    }
  });

  it("injects DEVELOPMENT checks and VERIFY_COMPONENT / COMMAND_GATE results into AGENT_REVIEW prompts", async () => {
    const project = await createTestProject();
    const task = await workflow.createTask({
      projectId: project.id,
      title: "Review evidence propagation",
      description: "Verify review prompt receives check and verify results",
    });

    fakePlane.setManualCompletion(task.id, "agent-review", true);
    try {
      await workflow.start(task.id);

      const waitingApproval = await waitFor(async () => {
        const detail = await workflow.taskDetail(task.id);
        return detail.stageKind === "PLANNING" && detail.status === "WAITING" && detail.approvals.length === 1
          ? detail
          : null;
      });
      await workflow.decideApproval(task.id, waitingApproval.approvals[0]!.id, { decision: "APPROVED" });

      const inAgentReview = await waitFor(async () => {
        const detail = await workflow.taskDetail(task.id);
        const revRuns = detail.agentRuns.filter((r) => r.agent === "REVIEWER" && r.status === "RUNNING");
        return detail.stageKind === "AGENT_REVIEW" && revRuns.length === 2 ? detail : null;
      }, 8_000);

      const revRun = inAgentReview.agentRuns.find((r) => r.agent === "REVIEWER")!;
      const revSpec = await workflow.getRunSpec(revRun.id);
      assert.ok(revSpec);
      const prompt = revSpec.agentPrompt ?? "";
      assert.match(prompt, /## Completed Pipeline Verification/);
      assert.match(prompt, /### Development Checks/);
      assert.match(prompt, /`pnpm build`/);
      assert.match(prompt, /### Verification & Command Gate Stages/);
      assert.match(prompt, /`verify-web`/);
      assert.match(prompt, /`gate`/);
    } finally {
      fakePlane.setManualCompletion(task.id, "agent-review", false);
    }
  });

  it("skips sidecars on PLANNING/AGENT_REVIEW while keeping them on DEVELOPMENT/VERIFY_COMPONENT and passes dev commitSha to VERIFY_COMPONENT", async () => {
    const project = await createTestProject({
      runtime: {
        env: { APP_SECRET: "${{ secrets.DB_PASSWORD }}" },
        sidecars: [
          {
            name: "postgres",
            image: "postgres:16-alpine",
            ports: [5432],
            env: { POSTGRES_PASSWORD: "${{ secrets.DB_PASSWORD }}" },
          },
        ],
      },
    });
    const task = await workflow.createTask({
      projectId: project.id,
      title: "Sidecar gating & handoff sha",
      description: "Ensure read-only stages omit sidecars and VERIFY gets dev headSha",
    });

    const launchedSidecars: Array<{ stageKind: string; sidecarNames: string[] }> = [];
    const origLaunch = fakePlane.launch.bind(fakePlane);
    fakePlane.launch = async (req) => {
      if (req.taskId === task.id) {
        launchedSidecars.push({
          stageKind: req.stageKind,
          sidecarNames: req.sidecars.map((s) => s.name),
        });
      }
      return origLaunch(req);
    };

    fakePlane.setManualCompletion(task.id, "verify-web", true);
    try {
      await workflow.start(task.id);

      const waitingApproval = await waitFor(async () => {
        const detail = await workflow.taskDetail(task.id);
        return detail.stageKind === "PLANNING" && detail.status === "WAITING" && detail.approvals.length === 1
          ? detail
          : null;
      });
      await workflow.decideApproval(task.id, waitingApproval.approvals[0]!.id, { decision: "APPROVED" });

      const inVerify = await waitFor(async () => {
        const detail = await workflow.taskDetail(task.id);
        const run = detail.testRuns.find((r) => r.stageId === "verify-web" && r.status === "RUNNING");
        return detail.stageKind === "VERIFY_COMPONENT" && run ? { detail, run } : null;
      }, 8_000);

      const verifySpec = await workflow.getRunSpec(inVerify.run.id);
      assert.ok(verifySpec);

      const devEvents = await db
        .select()
        .from(events)
        .where(eq(events.taskId, task.id));
      const devCompleted = devEvents.find(
        (e) => e.type === "AGENT_RUN_COMPLETED" && e.payload.agent === "DEVELOPER",
      );
      assert.ok(devCompleted);
      assert.equal(verifySpec.repo.headSha, devCompleted.payload.commitSha);

      // Complete verify-web manually so pipeline advances to AGENT_REVIEW
      fakePlane.setManualCompletion(task.id, "verify-web", false);
      await workflow.onWorkerComplete(inVerify.run.id, {
        runId: inVerify.run.id,
        status: "COMPLETED",
        exitCode: 0,
        error: null,
        opencodeSessionId: null,
        durationMs: 25,
        planner: null,
        review: null,
        testSummary: { passed: 1, failed: 0, skipped: 0, summaryMarkdown: "ok", coverageChecked: false, generatedSpecPath: null },
        commandResults: [],
        commitSha: null,
        changedFiles: [],
        artifacts: [],
        usage: null,
      });

      await waitFor(async () => {
        const detail = await workflow.taskDetail(task.id);
        return detail.stageKind === "HUMAN_REVIEW" && detail.status === "WAITING" ? detail : null;
      }, 8_000);

      assert.deepEqual(
        launchedSidecars.find((l) => l.stageKind === "PLANNING")?.sidecarNames,
        [],
      );
      assert.deepEqual(
        launchedSidecars.find((l) => l.stageKind === "DEVELOPMENT")?.sidecarNames,
        ["postgres"],
      );
      assert.deepEqual(
        launchedSidecars.find((l) => l.stageKind === "VERIFY_COMPONENT")?.sidecarNames,
        ["postgres"],
      );
      const reviewLaunches = launchedSidecars.filter((l) => l.stageKind === "AGENT_REVIEW");
      assert.ok(reviewLaunches.length >= 1);
      for (const rl of reviewLaunches) {
        assert.deepEqual(rl.sidecarNames, []);
      }
    } finally {
      fakePlane.launch = origLaunch;
      fakePlane.setManualCompletion(task.id, "verify-web", false);
    }
  });
});
