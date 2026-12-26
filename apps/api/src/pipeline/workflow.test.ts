import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { eq, like } from "drizzle-orm";
import {
  MAX_CONCURRENT_TASKS_ERROR_CODE,
  ProjectConfigV3Schema,
  hashProjectConfig,
  type TaskDetail,
  type WorkerCompletePayload,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore, TenantArtifactStore } from "../artifacts/store.js";
import { defaultTenantVault } from "../crypto/vault.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { agentRuns, events, organizations, projectRepos, projects, taskRepos, tasks } from "../db/schema.js";
import { createDbScope } from "../db/tenant.js";
import { env } from "../env.js";
import { EventBus } from "../events/bus.js";
import { FakeExecutionPlane, FakeVcsProvider } from "../fakes/index.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import { createApp } from "../routes/app.js";
import { createDeps, type Deps } from "./deps.js";
import { renderPrDescription, renderVerificationComment } from "./pr-report.js";
import { pollDeploymentsForStage } from "./deployments.js";
import {
  PROJECT_REPO_IN_USE_ERROR_CODE,
  createProjectRecord,
  deleteOrganizationRecord,
  deleteProjectRecord,
  updateProjectRecord,
  updateProjectSettingsRecord,
} from "./projects-service.js";
import { requireProject, reviewsForLatestReviewCycle } from "./tasks.js";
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
        orgId: "org-1",
        taskId: "t-1",
        stageId: "verify-web",
        stageVisit: 1,
        componentId: "web",
        command: "npx playwright test",
        status: "COMPLETED",
        attempt: 1,
        executionRef: null,
        sandboxId: null,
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
        orgId: "org-1",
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
        repoSnapshot: null,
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
  const createdOrgIds: string[] = [];
  const dbScope = createDbScope(db);
  let tempDir = "";
  let defaultOrgId = "";
  let fakePlane: FakeExecutionPlane;
  let fakeVcs: FakeVcsProvider;
  let deps: Deps;
  let workflow: WorkflowService;
  let app: ReturnType<typeof createApp>;

  async function seedOrg(label = "wf-org", maxConcurrentTasks = 4) {
    const orgId = randomUUID();
    const orgSlug = `${label}-${orgId.slice(0, 6)}`;
    const dek = await defaultTenantVault.generateWrappedDek();
    await db.insert(organizations).values({
      id: orgId,
      slug: orgSlug,
      name: `Org ${orgSlug}`,
      encryptedDek: dek.encryptedDek,
      dekVersion: dek.dekVersion,
      maxConcurrentTasks,
    });
    createdOrgIds.push(orgId);
    return { orgId, orgSlug };
  }

  before(async () => {
    await runMigrations();
    // Clean up any leftover projects from interrupted test runs
    await db.delete(projects).where(like(projects.slug, "wf-test-%")).catch(() => undefined);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-wf-test-"));
    fakePlane = new FakeExecutionPlane({ stepDelayMs: 20, pauseableStepDelayMs: 40 });
    fakeVcs = new FakeVcsProvider("acme", "widget");

    const seeded = await seedOrg("wf-default", 50);
    defaultOrgId = seeded.orgId;

    const bus = new EventBus();
    const artifacts = new LocalFsArtifactStore(tempDir);

    const registry = new ProjectRegistry({
      fakes: false,
      env: { SANDBOX_IMAGE: "mcr.microsoft.com/playwright:v1.62.1-noble", MODEL_DEVELOPER: "dev-model", MODEL_FAST: "fast-model" },
      dbScope,
      vault: defaultTenantVault,
      loadSecrets: async () => ({
        GITHUB_TOKEN: "ghp_test_token",
        DB_PASSWORD: "db-password-secret",
        OPENAI_API_KEY: "sk-openai-secret",
      }),
      vcsProvider: fakeVcs,
    });

    const fakeRegistry = new ProjectRegistry({
      fakes: true,
      env: { SANDBOX_IMAGE: "mcr.microsoft.com/playwright:v1.62.1-noble", MODEL_DEVELOPER: "dev-model", MODEL_FAST: "fast-model" },
      dbScope,
      vault: defaultTenantVault,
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

    deps = createDeps({
      db,
      dbScope,
      vault: defaultTenantVault,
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
    app = createApp(workflow, { controlPlaneUrl: "http://localhost:3000", authMode: "dev" });
  });

  after(async () => {
    for (const orgId of createdOrgIds) {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    }
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    await closeDb().catch(() => undefined);
  });

  async function createTestProject(
    overrides?: Partial<import("@sdlc-ai/shared").ProjectConfigV3>,
    maxConcurrentTasks = 5,
    orgId = defaultOrgId,
  ) {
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
        orgId,
        slug,
        previewSlug: `${slug}-pv`,
        name: "WF Test",
        owner: "acme",
        repo: "widget",
        defaultBranch: "main",
        config,
        configHash: hashProjectConfig(config),
        maxConcurrentTasks,
      })
      .returning();
    return row!;
  }

  it("executes full linear pipeline: PLANNING (question + approval) -> DEV -> VERIFY -> GATE -> AGENT_REVIEW -> HUMAN_REVIEW -> DEPLOY -> DONE", async () => {
    const project = await createTestProject();
    const task = await workflow.createTask(defaultOrgId, {
      projectId: project.id,
      title: "Add feature X",
      description: "Implement feature X. ASK_QUESTION",
    });

    await workflow.start(defaultOrgId, task.id);

    // Start freezes the repo set next to configSnapshot (single repo here, keyed by repo name).
    const [startedRow] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    assert.deepEqual(startedRow?.repoSnapshot, [
      { key: "widget", owner: "acme", repo: "widget", defaultBranch: "main" },
    ]);

    // Wait for planner question
    const waitingQ = await waitFor(async () => {
      const detail = await workflow.taskDetail(defaultOrgId, task.id);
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
    await workflow.answerQuestion(defaultOrgId, task.id, waitingQ.questions[0]!.id, "Yes, add Playwright coverage");
    const waitingPlanApproval = await waitFor(async () => {
      const detail = await workflow.taskDetail(defaultOrgId, task.id);
      return detail.status === "WAITING" && detail.approvals.length === 1 ? detail : null;
    });
    assert.ok(waitingPlanApproval.plan);

    // Approve plan -> progresses through DEV -> VERIFY -> GATE -> AGENT_REVIEW -> HUMAN_REVIEW (WAITING)
    await workflow.decideApproval(defaultOrgId, task.id, waitingPlanApproval.approvals[0]!.id, { decision: "APPROVED" });

    const waitingHumanReview = await waitFor(async () => {
      const detail = await workflow.taskDetail(defaultOrgId, task.id);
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
    await workflow.humanReviewAction(defaultOrgId, task.id, { decision: "APPROVED" });

    const inDeployOrDone = await waitFor(async () => {
      const detail = await workflow.taskDetail(defaultOrgId, task.id);
      if (detail.stageKind === "DEPLOY" && detail.status === "RUNNING") {
        await workflow.pollDeployments();
      }
      const fresh = await workflow.taskDetail(defaultOrgId, task.id);
      return fresh.stageKind === "DONE" && fresh.status === "COMPLETED" ? fresh : null;
    }, 8_000);

    assert.ok(inDeployOrDone.mergedCommitSha);
    assert.equal(inDeployOrDone.deployments.length, 1);
    assert.equal(inDeployOrDone.deployments[0]?.status, "LIVE");

    // Dual-write: the primary task_repos row mirrors the legacy branch / PR / merged SHA columns.
    const mirrored = await db.select().from(taskRepos).where(eq(taskRepos.taskId, task.id));
    assert.equal(mirrored.length, 1);
    assert.equal(mirrored[0]?.branchName, inDeployOrDone.branchName);
    assert.equal(mirrored[0]?.pullRequestNumber, inDeployOrDone.pullRequestNumber);
    assert.equal(mirrored[0]?.pullRequestUrl, inDeployOrDone.pullRequestUrl);
    assert.equal(mirrored[0]?.mergedCommitSha, inDeployOrDone.mergedCommitSha);
    const mirroredRepo = await db.select().from(projectRepos).where(eq(projectRepos.id, mirrored[0]!.projectRepoId));
    assert.equal(mirroredRepo[0]?.isPrimary, true);
    assert.equal(mirroredRepo[0]?.projectId, project.id);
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

    const task = await workflow.createTask(defaultOrgId, {
      projectId: project.id,
      title: "Fix null guard",
      description: "FAKE_REVIEW_REJECT on first review visit",
    });

    await workflow.start(defaultOrgId, task.id);

    const atHuman = await waitFor(async () => {
      const detail = await workflow.taskDetail(defaultOrgId, task.id);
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

    const task = await workflow.createTask(defaultOrgId, {
      projectId: project.id,
      title: "Branch Retry Test",
      description: "desc",
    });
    fakePlane.setManualCompletion(task.id, "gate", true);
    await workflow.start(defaultOrgId, task.id);

    // Wait until COMMAND_GATE is RUNNING with logs flushed or executionRef assigned
    const gateRun = await waitFor(async () => {
      const detail = await workflow.taskDetail(defaultOrgId, task.id);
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
      usage: null,
    };
    await Promise.all([
      workflow.onWorkerComplete(gateRun.id, failPayload),
      workflow.onWorkerComplete(gateRun.id, failPayload),
    ]);

    const failedDetail = await workflow.taskDetail(defaultOrgId, task.id);
    assert.equal(failedDetail.status, "FAILED");
    assert.ok(failedDetail.branchName);
    const oldBranch = failedDetail.branchName!;
    assert.ok(failedDetail.pullRequestNumber != null);

    // Re-enable scripted completion for retryWithNewBranch
    fakePlane.setManualCompletion(task.id, "gate", false);
    await workflow.retryWithNewBranch(defaultOrgId, task.id);

    const recovered = await waitFor(async () => {
      const d = await workflow.taskDetail(defaultOrgId, task.id);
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

    const t1 = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Task One", description: "one" });
    const t2 = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Task Two", description: "two" });

    const results = await Promise.allSettled([workflow.start(defaultOrgId, t1.id), workflow.start(defaultOrgId, t2.id)]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const err = rejected[0]!.reason as { status?: number; code?: string };
    assert.equal(err.status, 409);
    assert.equal(err.code, MAX_CONCURRENT_TASKS_ERROR_CODE);

    // Create an orphaned RUNNING run with executionRef pointing to missing container and test reconciler
    const t3 = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Orphan Run", description: "orphan" });
    const [updatedT3] = await db
      .update(tasks)
      .set({ stageId: "planning", stageKind: "PLANNING", stageVisit: 1, status: "RUNNING", configSnapshot: project.config })
      .where(eq(tasks.id, t3.id))
      .returning();
    const [orphanRun] = await db
      .insert(agentRuns)
      .values({
        orgId: updatedT3!.orgId,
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

    const reconciledTask = await workflow.taskDetail(defaultOrgId, t3.id);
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
    const waitingTask = await workflow.createTask(defaultOrgId, { projectId: waitProject.id, title: "Waiting Task", description: "waiting" });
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
    assert.deepEqual(await workflow.activeTasks(defaultOrgId, waitProject.id), []);
    const nextTask = await workflow.createTask(defaultOrgId, { projectId: waitProject.id, title: "Next Task", description: "next" });
    const startedNext = await workflow.start(defaultOrgId, nextTask.id);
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

  it("reconstructs RunSpec from DB fallback, persists LOG artifacts under tenant prefix, and enforces duplicate action 409s", async () => {
    const project = await createTestProject({
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 0 },
        { id: "gate", name: "Gate", kind: "COMMAND_GATE", commands: [{ name: "lint", command: "pnpm lint" }], onFailure: "fail", maxRejectLoops: 0 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: false },
      ],
    });

    const task = await workflow.createTask(defaultOrgId, {
      projectId: project.id,
      title: "Adversarial HTTP & DB Fallback",
      description: "Please ASK_QUESTION first",
    });

    // Cross-org access to taskDetail is rejected with 404
    await assert.rejects(
      () => workflow.taskDetail(randomUUID(), task.id),
      (err: unknown) => (err as { status?: number })?.status === 404,
    );

    // Duplicate start -> ok then 409
    await workflow.start(defaultOrgId, task.id);
    await assert.rejects(
      () => workflow.start(defaultOrgId, task.id),
      (err: unknown) => (err as { status?: number })?.status === 409,
    );

    const waitingQ = await waitFor(async () => {
      const d = await workflow.taskDetail(defaultOrgId, task.id);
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

    // LOG artifact persisted under orgs/<orgId>/tasks/<taskId>/...
    const logArtifact = waitingQ.artifacts.find((a) => a.type === "LOG");
    assert.ok(logArtifact, "LOG artifact should be persisted after run completes");
    assert.match(logArtifact.storageKey, new RegExp(`^orgs/${defaultOrgId}/tasks/${task.id}/`));
    const { stream: logStream } = await TenantArtifactStore.forOrg(deps.artifacts, defaultOrgId).getStream(
      logArtifact.storageKey,
    );
    const logChunks: Buffer[] = [];
    for await (const chunk of logStream) {
      logChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const storedLogBody = Buffer.concat(logChunks).toString("utf8");
    assert.match(storedLogBody, /\[fake-worker\]/);

    // Duplicate answerQuestion -> ok then 409
    const qId = waitingQ.questions[0]!.id;
    await workflow.answerQuestion(defaultOrgId, task.id, qId, "Proceed");
    await assert.rejects(
      () => workflow.answerQuestion(defaultOrgId, task.id, qId, "Proceed again"),
      (err: unknown) => (err as { status?: number })?.status === 409,
    );

    const waitingPlan = await waitFor(async () => {
      const d = await workflow.taskDetail(defaultOrgId, task.id);
      return d.status === "WAITING" && d.approvals.length === 1 ? d : null;
    });

    // humanReviewAction refuses PLANNING stage with 409
    await assert.rejects(
      () => workflow.humanReviewAction(defaultOrgId, task.id, { decision: "APPROVED" }),
      (err: unknown) => (err as { status?: number })?.status === 409,
    );

    // Duplicate decideApproval -> ok then 409
    const apId = waitingPlan.approvals[0]!.id;
    await workflow.decideApproval(defaultOrgId, task.id, apId, { decision: "APPROVED" });
    await assert.rejects(
      () => workflow.decideApproval(defaultOrgId, task.id, apId, { decision: "APPROVED" }),
      (err: unknown) => (err as { status?: number })?.status === 409,
    );

    const waitingHr = await waitFor(async () => {
      const d = await workflow.taskDetail(defaultOrgId, task.id);
      return d.stageKind === "HUMAN_REVIEW" && d.status === "WAITING" ? d : null;
    }, 8_000);

    // DB fallback reconstruction for testRun (COMMAND_GATE)
    const gateTestRun = waitingHr.testRuns[0]!;
    const reconstructedTestSpec = await statelessWorkflow.getRunSpec(gateTestRun.id);
    assert.ok(reconstructedTestSpec);
    assert.equal(reconstructedTestSpec.runKind, "COMMAND_GATE");

    // Duplicate humanReviewAction -> ok then 409
    await workflow.humanReviewAction(defaultOrgId, task.id, { decision: "APPROVED" });
    await assert.rejects(
      () => workflow.humanReviewAction(defaultOrgId, task.id, { decision: "APPROVED" }),
      (err: unknown) => (err as { status?: number })?.status === 409,
    );

    const done = await waitFor(async () => {
      const d = await workflow.taskDetail(defaultOrgId, task.id);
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
    const task = await workflow.createTask(defaultOrgId, {
      projectId: project.id,
      title: "Stop Race",
      description: "stop race",
    });
    fakePlane.setManualCompletion(task.id, "development", true);

    await workflow.start(defaultOrgId, task.id);
    const devRun = await waitFor(async () => {
      const d = await workflow.taskDetail(defaultOrgId, task.id);
      return d.stageKind === "DEVELOPMENT" && d.agentRuns[0]?.executionRef ? d.agentRuns[0] : null;
    });

    await workflow.stop(defaultOrgId, task.id);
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
      usage: null,
    });

    const finalDetail = await workflow.taskDetail(defaultOrgId, task.id);
    assert.equal(finalDetail.status, "FAILED");
    assert.equal(finalDetail.stageId, "development");
    assert.equal(finalDetail.error, "Stopped by operator");
    assert.equal(finalDetail.agentRuns[0]?.status, "CANCELLED");
    fakePlane.setManualCompletion(task.id, "development", false);
  });

  it("updateProjectSettingsRecord updates models, serializes concurrent patches, and recomputes configHash", async () => {
    const project = await createTestProject();
    const initialHash = project.configHash;

    await assert.rejects(
      () => updateProjectSettingsRecord(deps, defaultOrgId, project.id, {}),
      (err: unknown) => (err as { status?: number })?.status === 400,
    );

    const updated = await updateProjectSettingsRecord(deps, defaultOrgId, project.id, {
      maxConcurrentTasks: 6,
      models: {
        developer: "opencode-go/gpt-5.6-luna",
        fast: "opencode-go/claude-haiku-5-5",
      },
    });
    assert.equal(updated.maxConcurrentTasks, 6);
    const parsedUpdatedCfg = ProjectConfigV3Schema.parse(updated.config);
    assert.deepEqual(parsedUpdatedCfg.agent.models, {
      developer: "opencode-go/gpt-5.6-luna",
      fast: "opencode-go/claude-haiku-5-5",
    });
    assert.notEqual(updated.configHash, initialHash);
    assert.equal(updated.configHash, hashProjectConfig(parsedUpdatedCfg));

    // Concurrent settings updates serialize cleanly via row lock without losing either change
    await Promise.all([
      updateProjectSettingsRecord(deps, defaultOrgId, project.id, { maxConcurrentTasks: 4 }),
      updateProjectSettingsRecord(deps, defaultOrgId, project.id, {
        models: {
          developer: "opencode/beam-free",
          fast: "opencode/big-pickle",
        },
      }),
    ]);

    const latest = await dbScope.forOrg(defaultOrgId).query((tx) => requireProject(defaultOrgId, project.id, tx));
    assert.equal(latest.maxConcurrentTasks, 4);
    const latestCfg = ProjectConfigV3Schema.parse(latest.config);
    assert.deepEqual(latestCfg.agent.models, {
      developer: "opencode/beam-free",
      fast: "opencode/big-pickle",
    });
  });

  it("supports pause -> steer -> resume, 1-click pause & steer, atomic proxy usage tap, and MAX_PAUSED_RUN_MIN timeout", async () => {
    const project = await createTestProject();
    const created = await workflow.createTask(defaultOrgId, {
      projectId: project.id,
      title: "Pauseable task",
      description: "Test pause, steer, resume, and usage. FAKE_PAUSEABLE",
    });

    const sseUsageMessages: Array<{ agentRunId: string; inputTokens: number }> = [];
    const unsub = workflow.deps.bus.subscribe((msg) => {
      if (msg.kind === "agent_usage" && msg.taskId === created.id) {
        sseUsageMessages.push({ agentRunId: msg.agentRunId, inputTokens: msg.usage.inputTokens });
      }
    });

    try {
      await workflow.start(defaultOrgId, created.id);

      // Wait until PLANNING run is active before pausing
      await waitFor(async () => {
        const d = await workflow.taskDetail(defaultOrgId, created.id);
        return d.status === "RUNNING" && d.agentRuns.some((r) => r.status === "RUNNING") ? d : null;
      });

      // Pause while running in PLANNING
      await workflow.pauseTask(defaultOrgId, created.id, {});

      const pausedDetail = await waitFor(async () => {
        const d = await workflow.taskDetail(defaultOrgId, created.id);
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

      const afterProxy = await workflow.taskDetail(defaultOrgId, created.id);
      assert.equal(afterProxy.agentRuns[0]!.inputTokens >= 5000, true);
      assert.ok(sseUsageMessages.some((m) => m.agentRunId === activeRunId && m.inputTokens >= 5000));

      // Steer while paused -> resumes and completes PLANNING into WAITING (approval)
      await workflow.steerTask(defaultOrgId, created.id, { message: "Keep the plan concise" });

      const waitingApproval = await waitFor(async () => {
        const d = await workflow.taskDetail(defaultOrgId, created.id);
        return d.status === "WAITING" && d.approvals.some((a) => a.status === "PENDING") ? d : null;
      });
      assert.ok(waitingApproval.runCommands.some((c) => c.kind === "STEER" && c.status === "APPLIED"));
      assert.ok(waitingApproval.events.some((e) => e.type === "AGENT_RUN_PAUSED"));
      assert.ok(waitingApproval.events.some((e) => e.type === "AGENT_RUN_RESUMED"));
      assert.ok(waitingApproval.events.some((e) => e.type === "AGENT_RUN_STEERED"));

      // Approve plan -> enters DEVELOPMENT (FAKE_PAUSEABLE) -> 1-click PAUSE_AND_STEER
      const planApproval = waitingApproval.approvals.find((a) => a.status === "PENDING")!;
      await workflow.decideApproval(defaultOrgId, created.id, planApproval.id, { decision: "APPROVED" });

      await waitFor(async () => {
        const d = await workflow.taskDetail(defaultOrgId, created.id);
        return d.stageKind === "DEVELOPMENT" && d.agentRuns.some((r) => r.agent === "DEVELOPER" && r.status === "RUNNING")
          ? d
          : null;
      });

      await workflow.steerTask(defaultOrgId, created.id, { message: "Add extra unit tests" });

      const humanReview = await waitFor(async () => {
        const d = await workflow.taskDetail(defaultOrgId, created.id);
        return d.stageKind === "HUMAN_REVIEW" && d.status === "WAITING" ? d : null;
      }, 15_000);
      assert.ok(
        humanReview.runCommands.some((c) => c.kind === "PAUSE_AND_STEER" && c.status === "APPLIED"),
      );

      // Test MAX_PAUSED_RUN_MIN idle cancellation in reconciler
      const task2 = await workflow.createTask(defaultOrgId, {
        projectId: project.id,
        title: "Expired pause task",
        description: "FAKE_PAUSEABLE",
      });
      await workflow.start(defaultOrgId, task2.id);
      await waitFor(async () => {
        const d = await workflow.taskDetail(defaultOrgId, task2.id);
        return d.status === "RUNNING" && d.agentRuns.some((r) => r.status === "RUNNING") ? d : null;
      });
      await workflow.pauseTask(defaultOrgId, task2.id, {});
      const paused2 = await waitFor(async () => {
        const d = await workflow.taskDetail(defaultOrgId, task2.id);
        return d.status === "PAUSED" ? d : null;
      });
      const stalePausedAt = new Date(Date.now() - 45 * 60_000);
      await db
        .update(agentRuns)
        .set({ pausedAt: stalePausedAt })
        .where(eq(agentRuns.id, paused2.agentRuns[0]!.id));

      await workflow.reconcileActiveRuns();
      const failed2 = await workflow.taskDetail(defaultOrgId, task2.id);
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

    const task = await workflow.createTask(defaultOrgId, {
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
        const d = await workflow.taskDetail(defaultOrgId, task.id);
        return d.agentRuns.length === 2 && d.agentRuns.every((r) => Boolean(r.executionRef)) ? d : null;
      });
      const rev1 = initialDetail.agentRuns.find((r) => r.reviewerId === "frontend")!;
      const rev2 = initialDetail.agentRuns.find((r) => r.reviewerId === "security")!;

      // Ambiguous steer without agentRunId when 2 reviewers are active -> 409
      await assert.rejects(
        () => workflow.steerTask(defaultOrgId, task.id, { message: "Focus on auth" }),
        (err: unknown) => {
          const e = err as { status?: number; message?: string };
          return e?.status === 409 && /specify agentRunId/i.test(e.message ?? "");
        },
      );

      // Pause ONLY rev2, then let rev1 complete -> task must NOT settle early and must transition to PAUSED
      await workflow.pauseTask(defaultOrgId, task.id, { agentRunId: rev2.id });

      await workflow.handleWorkerState(rev2.id, {
        runId: rev2.id,
        state: "PAUSED",
        ackedCommandIds: [],
        appliedCommandIds: [],
      });

      const whileRev1Running = await workflow.taskDetail(defaultOrgId, task.id);
      assert.equal(whileRev1Running.status, "RUNNING");

      // Resume rev2 directly while rev1 is still running (partial pause resume)
      await workflow.resumeTask(defaultOrgId, task.id, { agentRunId: rev2.id });
      await workflow.handleWorkerState(rev2.id, {
        runId: rev2.id,
        state: "RUNNING",
        ackedCommandIds: [],
        appliedCommandIds: [],
      });

      // Pause rev2 again and complete rev1 -> task transitions to PAUSED and waits
      await workflow.pauseTask(defaultOrgId, task.id, { agentRunId: rev2.id });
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
        usage: null,
      });

      const afterRev1Complete = await workflow.taskDetail(defaultOrgId, task.id);
      assert.equal(afterRev1Complete.stageKind, "AGENT_REVIEW");
      assert.equal(afterRev1Complete.status, "PAUSED");

      // Targeting terminal rev1 with pause or steer -> 409
      await assert.rejects(
        () => workflow.pauseTask(defaultOrgId, task.id, { agentRunId: rev1.id }),
        (err: unknown) => {
          const e = err as { status?: number; message?: string };
          return e?.status === 409 && /COMPLETED/.test(e.message ?? "");
        },
      );
      await assert.rejects(
        () => workflow.steerTask(defaultOrgId, task.id, { agentRunId: rev1.id, message: "Too late" }),
        (err: unknown) => (err as { status?: number })?.status === 409,
      );

      // Unknown agentRunId -> 404
      await assert.rejects(
        () => workflow.pauseTask(defaultOrgId, task.id, { agentRunId: "00000000-0000-4000-8000-000000000099" }),
        (err: unknown) => (err as { status?: number })?.status === 404,
      );

      // If rev2 exceeds MAX_PAUSED_RUN_MIN, reconciler must FAIL the task instead of advancing as PASS!
      await db
        .update(agentRuns)
        .set({ pausedAt: new Date(Date.now() - 45 * 60_000) })
        .where(eq(agentRuns.id, rev2.id));
      await workflow.reconcileActiveRuns();

      const failedAfterPauseTimeout = await workflow.taskDetail(defaultOrgId, task.id);
      assert.equal(failedAfterPauseTimeout.stageKind, "AGENT_REVIEW");
      assert.equal(failedAfterPauseTimeout.status, "FAILED");
      assert.match(failedAfterPauseTimeout.error ?? "", /idle limit/i);
    } finally {
      fakePlane.setManualCompletion(task.id, "agent-review", false);
    }
  });

  it("injects DEVELOPMENT checks and VERIFY_COMPONENT / COMMAND_GATE results into AGENT_REVIEW prompts", async () => {
    const project = await createTestProject();
    const task = await workflow.createTask(defaultOrgId, {
      projectId: project.id,
      title: "Review evidence propagation",
      description: "Verify review prompt receives check and verify results",
    });

    fakePlane.setManualCompletion(task.id, "agent-review", true);
    try {
      await workflow.start(defaultOrgId, task.id);

      const waitingApproval = await waitFor(async () => {
        const detail = await workflow.taskDetail(defaultOrgId, task.id);
        return detail.stageKind === "PLANNING" && detail.status === "WAITING" && detail.approvals.length === 1
          ? detail
          : null;
      });
      await workflow.decideApproval(defaultOrgId, task.id, waitingApproval.approvals[0]!.id, { decision: "APPROVED" });

      const inAgentReview = await waitFor(async () => {
        const detail = await workflow.taskDetail(defaultOrgId, task.id);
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
    const task = await workflow.createTask(defaultOrgId, {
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
      await workflow.start(defaultOrgId, task.id);

      const waitingApproval = await waitFor(async () => {
        const detail = await workflow.taskDetail(defaultOrgId, task.id);
        return detail.stageKind === "PLANNING" && detail.status === "WAITING" && detail.approvals.length === 1
          ? detail
          : null;
      });
      await workflow.decideApproval(defaultOrgId, task.id, waitingApproval.approvals[0]!.id, { decision: "APPROVED" });

      const inVerify = await waitFor(async () => {
        const detail = await workflow.taskDetail(defaultOrgId, task.id);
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
        const detail = await workflow.taskDetail(defaultOrgId, task.id);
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

  it("enforces 3-tier concurrency caps (project 409, org 409, global 429 generic error) and cleans up project/org records", async () => {
    // 1. Org cap (maxConcurrentTasks = 1) enforced across projects within the org
    const orgA = await seedOrg("cap-a", 1);
    const orgB = await seedOrg("cap-b", 4);
    const projA1 = await createTestProject(
      { pipeline: [{ id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true }] },
      5,
      orgA.orgId,
    );
    const projA2 = await createTestProject(
      { pipeline: [{ id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true }] },
      5,
      orgA.orgId,
    );
    const projB = await createTestProject(
      { pipeline: [{ id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true }] },
      5,
      orgB.orgId,
    );

    const tA1 = await workflow.createTask(orgA.orgId, { projectId: projA1.id, title: "OrgA P1" });
    const tA2 = await workflow.createTask(orgA.orgId, { projectId: projA2.id, title: "OrgA P2" });
    fakePlane.setManualCompletion(tA1.id, "planning", true);

    await workflow.start(orgA.orgId, tA1.id);
    await assert.rejects(
      () => workflow.start(orgA.orgId, tA2.id),
      (err: unknown) => {
        const e = err as { status?: number; code?: string; message?: string };
        return e?.status === 409 && e?.code === MAX_CONCURRENT_TASKS_ERROR_CODE && /Organization task limit/.test(e.message ?? "");
      },
    );

    // 2. Global cap (429 without leaking other tenants' counts)
    const tightGlobalWorkflow = new WorkflowService(deps, {
      reconcileGraceMs: 25,
      maxGlobalConcurrentTasks: 1,
      controlPlanePublicUrl: "http://localhost:3000",
    });
    const tB = await tightGlobalWorkflow.createTask(orgB.orgId, { projectId: projB.id, title: "OrgB P1" });
    await assert.rejects(
      () => tightGlobalWorkflow.start(orgB.orgId, tB.id),
      (err: unknown) => {
        const e = err as { status?: number; code?: string; message?: string };
        return (
          e?.status === 429 &&
          e?.code === MAX_CONCURRENT_TASKS_ERROR_CODE &&
          e?.message === "Platform capacity limit reached. Please retry shortly."
        );
      },
    );

    fakePlane.setManualCompletion(tA1.id, "planning", false);
    await workflow.stop(orgA.orgId, tA1.id).catch(() => undefined);

    // 3. createProjectRecord + deleteProjectRecord + deleteOrganizationRecord cleanup
    const createdViaService = await createProjectRecord(deps, orgB.orgId, orgB.orgSlug, {
      slug: `svc-del-${Date.now().toString(36)}`,
      name: "Service Delete Project",
      repository: { owner: "acme", repo: "cleanup", defaultBranch: "main" },
      config: ProjectConfigV3Schema.parse({
        version: 3,
        components: [{ id: "app", name: "App" }],
        pipeline: [{ id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false }],
      }),
      secrets: { API_KEY: "super-secret" },
    });
    assert.ok(createdViaService.previewSlug.startsWith(`${orgB.orgSlug}-`));
    const taskForDelete = await workflow.createTask(orgB.orgId, {
      projectId: createdViaService.id,
      title: "Cleanup Task",
    });
    await workflow.start(orgB.orgId, taskForDelete.id);
    await deleteProjectRecord(deps, workflow, orgB.orgId, createdViaService.id);
    await assert.rejects(
      () => workflow.taskDetail(orgB.orgId, taskForDelete.id),
      (err: unknown) => (err as { status?: number })?.status === 404,
    );

    await deleteOrganizationRecord(deps, workflow, orgB.orgId);
    const remainingOrgB = await db.select().from(organizations).where(eq(organizations.id, orgB.orgId));
    assert.equal(remainingOrgB.length, 0);
  });

  it("upserts agent_chat_items on (agentRunId, itemKey) and persists steering delivery + skill metadata", async () => {
    const project = await createTestProject({
      pipeline: [{ id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true }],
    });
    const created = await workflow.createTask(defaultOrgId, {
      projectId: project.id,
      title: "Interactive chat upsert & steer test",
      description: "FAKE_PAUSEABLE",
    });

    const chatEvents: Array<{ kind: string; itemKey: string | null; skillName: string | null; delivery: string | null }> = [];
    const unsub = workflow.deps.bus.subscribe((msg) => {
      if (msg.kind === "agent_chat" && msg.taskId === created.id) {
        chatEvents.push({
          kind: msg.item.kind,
          itemKey: msg.item.itemKey,
          skillName: msg.item.skillName,
          delivery: msg.item.delivery,
        });
      }
    });

    try {
      await workflow.start(defaultOrgId, created.id);
      const runningDetail = await waitFor(async () => {
        const d = await workflow.taskDetail(defaultOrgId, created.id);
        return d.status === "RUNNING" && d.agentRuns.some((r) => r.status === "RUNNING") ? d : null;
      });
      const activeRunId = runningDetail.agentRuns[0]!.id;

      // Post same itemKey twice: running -> completed should upsert a single row
      await workflow.onWorkerChat(activeRunId, {
        runId: activeRunId,
        events: [
          {
            seq: 1,
            itemKey: "tool-call-1",
            kind: "tool",
            role: "assistant",
            text: "Read src/index.ts",
            toolName: "read",
            toolStatus: "running",
            toolInput: { filePath: "src/index.ts" },
            at: new Date().toISOString(),
          },
        ],
      });
      await workflow.onWorkerChat(activeRunId, {
        runId: activeRunId,
        events: [
          {
            seq: 2,
            itemKey: "tool-call-1",
            kind: "tool",
            role: "assistant",
            text: "Read src/index.ts (lines 1-42)",
            toolName: "read",
            toolStatus: "completed",
            toolInput: { filePath: "src/index.ts" },
            toolOutput: "export const ok = true;",
            durationMs: 18,
            at: new Date().toISOString(),
          },
        ],
      });

      // Steer mid-turn with explicit delivery="steer" and skill="tdd"
      await workflow.steerTask(defaultOrgId, created.id, {
        message: "Use red-green-refactor",
        delivery: "steer",
        skill: "tdd",
        skillKind: "skill",
      });

      const afterDetail = await workflow.taskDetail(defaultOrgId, created.id);
      const steerCmd = afterDetail.runCommands.find(
        (c) => c.kind === "STEER" && c.message === "Use red-green-refactor",
      );
      assert.ok(steerCmd, "expected persisted STEER command");
      assert.equal(steerCmd.delivery, "steer");
      assert.equal(steerCmd.skillName, "tdd");
      assert.equal(steerCmd.skillKind, "skill");
      const toolRows = afterDetail.chatItems.filter((c) => c.itemKey === "tool-call-1");
      assert.equal(toolRows.length, 1);
      assert.equal(toolRows[0]!.toolStatus, "completed");
      assert.equal(toolRows[0]!.text, "Read src/index.ts (lines 1-42)");
      assert.equal(toolRows[0]!.durationMs, 18);

      // Without the project's secrets nothing can be redacted, so batches are rejected, not stored raw.
      const { registry } = workflow.deps;
      const loadRuntime = registry.forProject.bind(registry);
      registry.forProject = async () => {
        throw new Error("vault unavailable");
      };
      try {
        const at = new Date().toISOString();
        await assert.rejects(
          workflow.onWorkerChat(activeRunId, {
            runId: activeRunId,
            events: [{ seq: 3, itemKey: "raw-item", kind: "tool", role: "assistant", text: "raw-secret-value", at }],
          }),
          /vault unavailable/,
        );
        await assert.rejects(
          workflow.onWorkerLogs(activeRunId, {
            runId: activeRunId,
            entries: [{ seq: 0, stream: "stdout", line: "raw-secret-value", at }],
          }),
          /vault unavailable/,
        );
      } finally {
        registry.forProject = loadRuntime;
      }
      const afterFailure = await workflow.taskDetail(defaultOrgId, created.id);
      assert.equal(afterFailure.chatItems.some((c) => c.itemKey === "raw-item"), false);

      const userRows = afterDetail.chatItems.filter((c) => c.kind === "user");
      assert.ok(
        userRows.some(
          (u) =>
            u.text === "Use red-green-refactor" &&
            u.delivery === "steer" &&
            u.skillName === "tdd",
        ),
      );
      assert.ok(chatEvents.some((e) => e.kind === "user" && e.skillName === "tdd" && e.delivery === "steer"));
    } finally {
      unsub();
      await workflow.stop(defaultOrgId, created.id).catch(() => undefined);
    }
  });
  // ---- Audit remediation ----------------------------------------------------

  const isCapacityError = (err: unknown): boolean => {
    const e = err as { status?: number; code?: string };
    return e?.status === 409 && e?.code === MAX_CONCURRENT_TASKS_ERROR_CODE;
  };

  async function fakeVcsFor(projectId: string, orgId = defaultOrgId): Promise<FakeVcsProvider> {
    const runtime = await deps.registry.forProject(orgId, projectId);
    assert.ok(runtime.vcs instanceof FakeVcsProvider);
    return runtime.vcs;
  }

  async function waitForStage(taskId: string, stageKind: string, status: string, orgId = defaultOrgId) {
    return waitFor(async () => {
      const d = await workflow.taskDetail(orgId, taskId);
      return d.stageKind === stageKind && d.status === status ? d : null;
    }, 8_000);
  }

  const devAndHumanReview = {
    pipeline: [
      { id: "development", name: "Development", kind: "DEVELOPMENT" as const, maxCheckFixLoops: 0 },
      { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" as const, allowMerge: true },
    ],
  };

  it("merge is idempotent: an already-merged PR is adopted instead of merged again (pre-check and refused-merge paths)", async () => {
    const project = await createTestProject(devAndHumanReview as Partial<import("@sdlc-ai/shared").ProjectConfigV3>);
    const vcs = await fakeVcsFor(project.id);

    // 1. The PR was merged by an earlier attempt whose result never reached the database.
    const first = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Merge once", description: "d" });
    await workflow.start(defaultOrgId, first.id);
    const firstWaiting = await waitForStage(first.id, "HUMAN_REVIEW", "WAITING");
    const firstPr = firstWaiting.pullRequestNumber!;
    const outOfBand = await vcs.mergePr({ owner: "acme", repo: "widget", pullNumber: firstPr }, "t");
    await assert.rejects(
      () => vcs.mergePr({ owner: "acme", repo: "widget", pullNumber: firstPr }, "t"),
      "the fake refuses a second merge like GitHub does",
    );

    await workflow.humanReviewAction(defaultOrgId, first.id, { decision: "APPROVED" });
    const firstDone = await waitForStage(first.id, "DONE", "COMPLETED");
    assert.equal(firstDone.mergedCommitSha, outOfBand.sha, "the existing merge commit is adopted");
    assert.equal(vcs.log.filter((l) => l === `merged pr #${firstPr}`).length, 1, "no second merge call was made");
    const mergedEvent = firstDone.events.find((e) => e.type === "MERGED");
    assert.equal((mergedEvent?.payload as { alreadyMerged?: boolean } | undefined)?.alreadyMerged, true);

    // 2. The pre-check cannot read the PR, the merge is refused because it is already merged: still adopted.
    const second = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Merge twice", description: "d" });
    await workflow.start(defaultOrgId, second.id);
    const secondWaiting = await waitForStage(second.id, "HUMAN_REVIEW", "WAITING");
    const secondPr = secondWaiting.pullRequestNumber!;
    const secondOutOfBand = await vcs.mergePr({ owner: "acme", repo: "widget", pullNumber: secondPr }, "t");
    vcs.failNext("getPullRequest", new Error("GitHub 502"));
    await workflow.humanReviewAction(defaultOrgId, second.id, { decision: "APPROVED" });
    const secondDone = await waitForStage(second.id, "DONE", "COMPLETED");
    assert.equal(secondDone.mergedCommitSha, secondOutOfBand.sha);

    // 3. A merge that genuinely fails still fails the Task, and Retry then completes it.
    const third = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Merge fails", description: "d" });
    await workflow.start(defaultOrgId, third.id);
    await waitForStage(third.id, "HUMAN_REVIEW", "WAITING");
    vcs.failNext("mergePr", new Error("Base branch was modified"));
    await workflow.humanReviewAction(defaultOrgId, third.id, { decision: "APPROVED" });
    const thirdFailed = await waitForStage(third.id, "HUMAN_REVIEW", "FAILED");
    assert.match(thirdFailed.error ?? "", /Failed to merge PR: Base branch was modified/);
    await workflow.retry(defaultOrgId, third.id);
    const thirdDone = await waitForStage(third.id, "DONE", "COMPLETED");
    assert.ok(thirdDone.mergedCommitSha);
  });

  it("fails the Task (retryable) instead of stranding it RUNNING when PR creation, the deploy SHA lookup or the runtime load throws", async () => {
    // PR creation fails after the DEVELOPER run was claimed COMPLETED.
    const project = await createTestProject(devAndHumanReview as Partial<import("@sdlc-ai/shared").ProjectConfigV3>);
    const vcs = await fakeVcsFor(project.id);
    const task = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "PR fails", description: "d" });
    vcs.failNext(
      "createOrUpdatePr",
      new Error('Cannot open a pull request: branch "x" has no commits that "main" lacks'),
    );
    await workflow.start(defaultOrgId, task.id);
    const failed = await waitForStage(task.id, "DEVELOPMENT", "FAILED");
    assert.match(failed.error ?? "", /pull request could not be opened: Cannot open a pull request: branch "x" has no commits/);
    assert.equal(failed.agentRuns.at(-1)?.status, "COMPLETED");
    await workflow.retry(defaultOrgId, task.id);
    const recovered = await waitForStage(task.id, "HUMAN_REVIEW", "WAITING");
    assert.ok(recovered.pullRequestNumber != null);
    await workflow.stop(defaultOrgId, task.id).catch(() => undefined);

    // DEPLOY cannot read the default branch SHA.
    const deployProject = await createTestProject({
      pipeline: [{ id: "deploy", name: "Deploy", kind: "DEPLOY", deployTargetIds: ["web-prod"] }],
    });
    const deployVcs = await fakeVcsFor(deployProject.id);
    deployVcs.failNext("getDefaultBranchSha", new Error("GitHub 503"));
    const deployTask = await workflow.createTask(defaultOrgId, { projectId: deployProject.id, title: "Deploy SHA fails" });
    const afterStart = await workflow.start(defaultOrgId, deployTask.id);
    assert.equal(afterStart.status, "FAILED");
    assert.match(afterStart.error ?? "", /DEPLOY could not read the default branch SHA: GitHub 503/);

    // The runtime cannot be loaded after Start committed the Task RUNNING.
    const brokenRegistry: ProjectRegistry = Object.create(deps.registry, {
      forProject: {
        value: async () => {
          throw new Error("vault unavailable");
        },
      },
    });
    const brokenWorkflow = new WorkflowService(
      { ...deps, registry: brokenRegistry },
      { reconcileGraceMs: 25, maxGlobalConcurrentTasks: 100, controlPlanePublicUrl: "http://localhost:3000" },
    );
    const strandedTask = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Runtime fails" });
    const stranded = await brokenWorkflow.start(defaultOrgId, strandedTask.id);
    assert.equal(stranded.status, "FAILED");
    assert.match(stranded.error ?? "", /Failed to load the project runtime: vault unavailable/);
  });

  it("deploy polling survives a failing token mint and still times the stage out", async () => {
    const project = await createTestProject({
      pipeline: [{ id: "deploy", name: "Deploy", kind: "DEPLOY", deployTargetIds: ["web-prod"] }],
    });
    const realRuntime = await deps.registry.forProject(defaultOrgId, project.id);
    // Shared with the cached runtime: a deploy that never goes live.
    realRuntime.deployProvidersByTargetId.set("web-prod", {
      id: "http-health",
      triggerOrPoll: async () => ({ status: "BUILDING", url: null, providerRef: "never-live" }),
    });
    const created = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Deploy token fails" });
    await db.update(tasks).set({ mergedCommitSha: "a".repeat(40) }).where(eq(tasks.id, created.id));

    const tokenlessRegistry: ProjectRegistry = Object.create(deps.registry, {
      forProject: {
        value: async (orgId: string, idOrSlug: string) => ({
          ...(await deps.registry.forProject(orgId, idOrSlug)),
          resolveVcsToken: async () => {
            throw new Error("installation token mint failed");
          },
        }),
      },
    });
    const tokenlessWorkflow = new WorkflowService(
      { ...deps, registry: tokenlessRegistry },
      { reconcileGraceMs: 25, maxGlobalConcurrentTasks: 100, controlPlanePublicUrl: "http://localhost:3000" },
    );

    const started = await tokenlessWorkflow.start(defaultOrgId, created.id);
    assert.equal(started.status, "RUNNING", "a failing token mint does not throw out of the deploy poll");
    assert.equal(started.stageKind, "DEPLOY");

    const [row] = await db.select().from(tasks).where(eq(tasks.id, created.id));
    const tokenlessRuntime = await tokenlessRegistry.forProject(defaultOrgId, project.id);
    const polled = await pollDeploymentsForStage(deps, defaultOrgId, row!, tokenlessRuntime, { ignorePollInterval: true });
    assert.equal(polled.length, 1);
    assert.equal(polled[0]?.status, "BUILDING");

    await db
      .update(tasks)
      .set({ stageEnteredAt: new Date(Date.now() - 16 * 60_000) })
      .where(eq(tasks.id, created.id));
    await tokenlessWorkflow.pollDeployments();
    const timedOut = await workflow.taskDetail(defaultOrgId, created.id);
    assert.equal(timedOut.status, "FAILED");
    assert.equal(timedOut.error, "Deployment not live within 15 minutes");
    assert.equal(timedOut.deployments[0]?.status, "TIMED_OUT");
  });

  it("fails a Task that is RUNNING with nothing driving it as stalled, and leaves driven Tasks alone", async () => {
    const sweeper = new WorkflowService(deps, {
      reconcileGraceMs: 25,
      maxGlobalConcurrentTasks: 100,
      controlPlanePublicUrl: "http://localhost:3000",
      stalledTaskThresholdMs: 30 * 60_000,
    });
    const project = await createTestProject({
      pipeline: [{ id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true }],
    });
    const task = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Stalled", description: "d" });
    fakePlane.setManualCompletion(task.id, "planning", true);
    await workflow.start(defaultOrgId, task.id);
    const run = await waitFor(async () => {
      const d = await workflow.taskDetail(defaultOrgId, task.id);
      return d.agentRuns[0]?.executionRef ? d.agentRuns[0] : null;
    });
    const longAgo = new Date(Date.now() - 2 * 60 * 60_000);
    const backdateTask = () =>
      db.update(tasks).set({ updatedAt: longAgo, stageEnteredAt: longAgo }).where(eq(tasks.id, task.id));

    // Old, but a run is active: legitimately busy.
    await backdateTask();
    assert.ok(!(await sweeper.failStalledTasks()).includes(task.id));

    // The run is gone but finished only just now: its result may still be being processed.
    await db
      .update(agentRuns)
      .set({ status: "CANCELLED", completedAt: new Date() })
      .where(eq(agentRuns.id, run.id));
    assert.ok(!(await sweeper.failStalledTasks()).includes(task.id));

    // Touched recently: between two steps.
    await db.update(agentRuns).set({ completedAt: longAgo }).where(eq(agentRuns.id, run.id));
    await db.update(tasks).set({ updatedAt: new Date() }).where(eq(tasks.id, task.id));
    assert.ok(!(await sweeper.failStalledTasks()).includes(task.id));

    // Nothing drives it and nothing has for the whole threshold.
    await backdateTask();
    assert.ok((await sweeper.failStalledTasks()).includes(task.id));
    const stalled = await workflow.taskDetail(defaultOrgId, task.id);
    assert.equal(stalled.status, "FAILED");
    assert.match(stalled.error ?? "", /^Task stalled: it was RUNNING in stage "planning" for more than 30 minute/);
    assert.ok(stalled.events.some((e) => e.type === "TASK_FAILED"));

    // A stalled Task is retryable.
    fakePlane.setManualCompletion(task.id, "planning", false);
    await workflow.retry(defaultOrgId, task.id);
    await waitForStage(task.id, "PLANNING", "WAITING");

    // WAITING on an approval for hours is not a stall.
    await db.update(tasks).set({ updatedAt: longAgo, stageEnteredAt: longAgo }).where(eq(tasks.id, task.id));
    assert.ok(!(await sweeper.failStalledTasks()).includes(task.id));
    assert.equal((await workflow.taskDetail(defaultOrgId, task.id)).status, "WAITING");
  });

  it("enforces the concurrency caps on answerQuestion, decideApproval and retry without counting the Task against itself", async () => {
    const project = await createTestProject(
      {
        pipeline: [
          { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
          { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 0 },
        ],
      },
      1,
    );
    const a = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Cap A", description: "ASK_QUESTION" });
    const b = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Cap B", description: "d" });

    // A waits on a question (holds no slot); B takes the only slot.
    await workflow.start(defaultOrgId, a.id);
    const aQuestion = await waitFor(async () => {
      const d = await workflow.taskDetail(defaultOrgId, a.id);
      return d.status === "WAITING" && d.questions.length === 1 ? d : null;
    });
    fakePlane.setManualCompletion(b.id, "planning", true);
    await workflow.start(defaultOrgId, b.id);

    await assert.rejects(() => workflow.answerQuestion(defaultOrgId, a.id, aQuestion.questions[0]!.id, "yes"), isCapacityError);
    const aStillWaiting = await workflow.taskDetail(defaultOrgId, a.id);
    assert.equal(aStillWaiting.status, "WAITING");
    assert.equal(aStillWaiting.questions[0]?.status, "PENDING", "a refused answer is not recorded");

    // B frees the slot: A can answer and reaches plan approval (WAITING again, no slot).
    await workflow.stop(defaultOrgId, b.id);
    await workflow.answerQuestion(defaultOrgId, a.id, aQuestion.questions[0]!.id, "yes");
    const aApproval = await waitFor(async () => {
      const d = await workflow.taskDetail(defaultOrgId, a.id);
      return d.status === "WAITING" && d.approvals.length === 1 ? d : null;
    });

    // Retry of B with a free slot works: the retried Task is not counted against itself.
    await workflow.retry(defaultOrgId, b.id);
    assert.equal((await workflow.taskDetail(defaultOrgId, b.id)).status, "RUNNING");

    // B holds the slot again: A's plan can be neither approved nor rejected.
    for (const decision of ["APPROVED", "REJECTED"] as const) {
      await assert.rejects(
        () =>
          workflow.decideApproval(defaultOrgId, a.id, aApproval.approvals[0]!.id, {
            decision,
            ...(decision === "REJECTED" ? { feedback: "redo" } : {}),
          }),
        isCapacityError,
      );
    }
    assert.equal((await workflow.taskDetail(defaultOrgId, a.id)).approvals[0]?.status, "PENDING");

    // Swap: B stops, A is approved into DEVELOPMENT and holds the slot, so B's retry is refused.
    await workflow.stop(defaultOrgId, b.id);
    fakePlane.setManualCompletion(a.id, "development", true);
    await workflow.decideApproval(defaultOrgId, a.id, aApproval.approvals[0]!.id, { decision: "APPROVED" });
    await waitForStage(a.id, "DEVELOPMENT", "RUNNING");
    await assert.rejects(() => workflow.retry(defaultOrgId, b.id), isCapacityError);
    assert.equal((await workflow.taskDetail(defaultOrgId, b.id)).status, "FAILED");

    // The platform cap uses the same 429 shape as Start.
    const tightGlobal = new WorkflowService(deps, {
      reconcileGraceMs: 25,
      maxGlobalConcurrentTasks: 1,
      controlPlanePublicUrl: "http://localhost:3000",
    });
    await db.update(projects).set({ maxConcurrentTasks: 5 }).where(eq(projects.id, project.id));
    await assert.rejects(
      () => tightGlobal.retry(defaultOrgId, b.id),
      (err: unknown) => {
        const e = err as { status?: number; code?: string; message?: string };
        return (
          e?.status === 429 &&
          e?.code === MAX_CONCURRENT_TASKS_ERROR_CODE &&
          e?.message === "Platform capacity limit reached. Please retry shortly."
        );
      },
    );

    fakePlane.setManualCompletion(a.id, "development", false);
    fakePlane.setManualCompletion(b.id, "planning", false);
    await workflow.stop(defaultOrgId, a.id).catch(() => undefined);
  });

  it("refuses to re-point a project's repository under in-flight Tasks and keeps PR operations on the Task's repo snapshot", async () => {
    const project = await createTestProject(devAndHumanReview as Partial<import("@sdlc-ai/shared").ProjectConfigV3>);
    const idle = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Not started", description: "d" });

    // Only an unstarted Task with no branch or PR: the repository may change.
    await updateProjectRecord(deps, defaultOrgId, project.id, {
      repository: { owner: "acme", repo: "widget-two", defaultBranch: "main" },
    });
    await updateProjectRecord(deps, defaultOrgId, project.id, {
      repository: { owner: "acme", repo: "widget", defaultBranch: "main" },
    });

    const task = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "In flight", description: "d" });
    fakePlane.setManualCompletion(task.id, "development", true);
    await workflow.start(defaultOrgId, task.id);
    const devRun = await waitFor(async () => {
      const d = await workflow.taskDetail(defaultOrgId, task.id);
      return d.stageKind === "DEVELOPMENT" && d.agentRuns[0]?.executionRef ? d.agentRuns[0] : null;
    });

    await assert.rejects(
      () =>
        updateProjectRecord(deps, defaultOrgId, project.id, {
          repository: { owner: "acme", repo: "elsewhere", defaultBranch: "main" },
        }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string; message?: string };
        return (
          e?.status === 409 &&
          e?.code === PROJECT_REPO_IN_USE_ERROR_CODE &&
          /Cannot change the repository .* from acme\/widget to acme\/elsewhere: 1 unfinished task\(s\)/.test(e.message ?? "")
        );
      },
    );
    const [unchanged] = await db.select().from(projects).where(eq(projects.id, project.id));
    assert.equal(unchanged?.repo, "widget");

    // Changes that keep the repository are still allowed (name, default branch, letter case).
    const renamed = await updateProjectRecord(deps, defaultOrgId, project.id, {
      name: "WF Test renamed",
      repository: { owner: "Acme", repo: "widget", defaultBranch: "trunk" },
    });
    assert.equal(renamed.defaultBranch, "trunk");
    await updateProjectRecord(deps, defaultOrgId, project.id, {
      repository: { owner: "acme", repo: "widget", defaultBranch: "main" },
    });

    // Defence in depth: even if the legacy columns move underneath the Task, its PR is opened in the
    // repository frozen in its snapshot.
    await db.update(projects).set({ repo: "moved" }).where(eq(projects.id, project.id));
    deps.registry.invalidateProject(project.id);
    await workflow.onWorkerComplete(devRun.id, {
      runId: devRun.id,
      status: "COMPLETED",
      exitCode: 0,
      error: null,
      opencodeSessionId: null,
      durationMs: 25,
      planner: null,
      review: null,
      testSummary: null,
      commandResults: [],
      commitSha: "deadbeef",
      changedFiles: ["src/index.ts"],
      artifacts: [],
      usage: null,
    });
    const withPr = await waitForStage(task.id, "HUMAN_REVIEW", "WAITING");
    assert.match(withPr.pullRequestUrl ?? "", /github\.com\/acme\/widget\/pull\//);

    // Once the in-flight Task is gone the repository can change again.
    fakePlane.setManualCompletion(task.id, "development", false);
    await db.update(projects).set({ repo: "widget" }).where(eq(projects.id, project.id));
    await workflow.deleteTask(defaultOrgId, task.id, { closePullRequest: false, closeIssue: false });
    await workflow.deleteTask(defaultOrgId, idle.id, { closePullRequest: false, closeIssue: false });
    const moved = await updateProjectRecord(deps, defaultOrgId, project.id, {
      repository: { owner: "acme", repo: "elsewhere", defaultBranch: "main" },
    });
    assert.equal(moved.repo, "elsewhere");
  });

  it("bounds the board list (finished history capped) and loads a single Task for boardTask", async () => {
    const project = await createTestProject({
      pipeline: [{ id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true }],
    });
    const open = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Open one", description: "d" });
    const waiting = await workflow.createTask(defaultOrgId, { projectId: project.id, title: "Waiting one", description: "d" });
    await workflow.start(defaultOrgId, waiting.id);
    const waitingDetail = await waitForStage(waiting.id, "PLANNING", "WAITING");

    const base = Date.now() - 10 * 60_000;
    await db.insert(tasks).values(
      Array.from({ length: 230 }, (_, i) => ({
        orgId: defaultOrgId,
        projectId: project.id,
        title: `Done ${i}`,
        stageId: "DONE",
        stageKind: "DONE",
        status: "COMPLETED" as const,
        updatedAt: new Date(base + i * 1_000),
      })),
    );

    const board = await workflow.listTasks(defaultOrgId, project.id);
    const done = board.filter((t) => t.stageKind === "DONE");
    assert.equal(done.length, 200, "finished history is capped");
    assert.ok(done.some((t) => t.title === "Done 229"), "the most recently finished Tasks are kept");
    assert.ok(!done.some((t) => t.title === "Done 0"), "the oldest finished Tasks are dropped");
    assert.equal(board.length, 202, "every unfinished Task is still listed");
    for (let i = 1; i < board.length; i += 1) {
      assert.ok(board[i - 1]!.createdAt >= board[i]!.createdAt, "newest first, as before");
    }

    const listed = board.find((t) => t.id === waiting.id);
    assert.equal(listed?.pendingApprovalId, waitingDetail.approvals[0]?.id);
    assert.deepEqual(await workflow.boardTask(defaultOrgId, waiting.id), listed, "same shape as the list row");
    assert.deepEqual(await workflow.boardTask(defaultOrgId, open.id), board.find((t) => t.id === open.id));
    await assert.rejects(
      () => workflow.boardTask(defaultOrgId, randomUUID()),
      (err: unknown) => (err as { status?: number })?.status === 404,
    );
  });
});
