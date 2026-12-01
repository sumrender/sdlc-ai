import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { like } from "drizzle-orm";
import {
  GitHubWorkflowsResponseSchema,
  ProjectConfigV3Schema,
  hashProjectConfig,
  type StageConfig,
  type TaskDetail,
} from "@sdlc-ai/shared";
import { LocalFsArtifactStore } from "../artifacts/store.js";
import { closeDb, db, runMigrations } from "../db/index.js";
import { projects } from "../db/schema.js";
import { EventBus } from "../events/bus.js";
import { FakeDeployProvider, FakeExecutionPlane, FakeVcsProvider } from "../fakes/index.js";
import { parseWorkflowTriggers } from "../integrations/github.js";
import { ProjectRegistry } from "../integrations/project-registry.js";
import type { VcsCheckRun } from "../ports.js";
import { createApp } from "../routes/app.js";
import { createDeps } from "./deps.js";
import { evaluateGitHubChecks, isControlPlaneTestRunRef } from "./github-checks.js";
import { WorkflowService } from "./workflow.js";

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

describe("parseWorkflowTriggers", () => {
  it("parses inline scalar, inline array, block mapping, and ignores commented on: blocks", () => {
    assert.deepEqual(parseWorkflowTriggers("name: A\non: pull_request\njobs: {}\n"), ["pull_request"]);
    assert.deepEqual(parseWorkflowTriggers("name: B\non: [push, pull_request]\njobs: {}\n"), [
      "push",
      "pull_request",
    ]);

    const fallowYaml = `
name: Fallow Code Analysis

on:
  workflow_dispatch:
  pull_request:
    types: [opened, reopened, synchronize, "ready_for_review"]

jobs:
  fallow:
    runs-on: ubuntu-latest
`;
    assert.deepEqual(parseWorkflowTriggers(fallowYaml), ["workflow_dispatch", "pull_request"]);

    const commentedCiYaml = `
name: CI

# on:
#   pull_request:
#     branches:
#       - main

jobs:
  validate:
    runs-on: ubuntu-latest
`;
    assert.deepEqual(parseWorkflowTriggers(commentedCiYaml), []);
  });
});

describe("evaluateGitHubChecks", () => {
  const stage: Extract<StageConfig, { kind: "GITHUB_CHECKS" }> = {
    id: "github-checks",
    name: "GitHub PR Checks",
    kind: "GITHUB_CHECKS",
    include: ["*fallow*"],
    exclude: ["Vercel*"],
    requireAtLeastOne: true,
    waitForAppearanceSec: 30,
    timeoutSec: 600,
    onFailure: "reject_to_dev",
    maxRejectLoops: 1,
  };

  it("respects grace window and requireAtLeastOne when matching checks are absent", () => {
    const pendingRes = evaluateGitHubChecks([], stage, 5_000, "abcdef1234567");
    assert.equal(pendingRes.state, "PENDING");

    const failedRes = evaluateGitHubChecks([], stage, 35_000, "abcdef1234567");
    assert.equal(failedRes.state, "FAILED");
    assert.match(failedRes.error ?? "", /No matching GitHub PR checks appeared/);

    const optionalRes = evaluateGitHubChecks(
      [],
      { ...stage, requireAtLeastOne: false },
      35_000,
      "abcdef1234567",
    );
    assert.equal(optionalRes.state, "PASSED");
  });

  it("ignores excluded Vercel failures and gates on matching fallow check with annotations", () => {
    const vercelFail: VcsCheckRun = {
      id: "1",
      name: "Vercel – klar-app",
      source: "commit_status",
      status: "completed",
      conclusion: "failure",
      htmlUrl: "https://vercel.com/deploy/1",
      title: null,
      summary: "Cannot deploy from a pr",
      annotations: [],
    };
    const fallowPending: VcsCheckRun = {
      id: "2",
      name: "fallow",
      source: "check_run",
      status: "in_progress",
      conclusion: null,
      htmlUrl: "https://github.com/acme/klar/runs/2",
      title: null,
      summary: null,
      annotations: [],
    };

    const pending = evaluateGitHubChecks([vercelFail, fallowPending], stage, 10_000, "abcdef1234567");
    assert.equal(pending.state, "PENDING");
    assert.equal(pending.failed, 0);

    const timedOut = evaluateGitHubChecks([vercelFail, fallowPending], stage, 650_000, "abcdef1234567");
    assert.equal(timedOut.state, "TIMED_OUT");

    const fallowFail: VcsCheckRun = {
      ...fallowPending,
      status: "completed",
      conclusion: "failure",
      title: "Fallow audit failed",
      summary: "Dead code detected in src/unused.ts",
      annotations: [{ path: "src/unused.ts", startLine: 12, level: "failure", message: "Unused export foo" }],
    };

    const failed = evaluateGitHubChecks([vercelFail, fallowFail], stage, 15_000, "abcdef1234567");
    assert.equal(failed.state, "FAILED");
    assert.equal(failed.failed, 1);
    assert.match(failed.summaryMarkdown, /1 non-matching or excluded check\(s\) ignored/);
    assert.match(failed.feedback, /src\/unused\.ts:12/);
    assert.match(failed.feedback, /Unused export foo/);

    const fallowPass: VcsCheckRun = {
      ...fallowPending,
      status: "completed",
      conclusion: "success",
      title: "Fallow audit passed",
    };

    const passed = evaluateGitHubChecks([vercelFail, fallowPass], stage, 20_000, "abcdef1234567");
    assert.equal(passed.state, "PASSED");
    assert.equal(passed.passed, 1);
    assert.equal(passed.failed, 0);
  });
});

describe("WorkflowService GITHUB_CHECKS integration", () => {
  let tempDir: string;
  let fakePlane: FakeExecutionPlane;
  let fakeVcs: FakeVcsProvider;
  let workflow: WorkflowService;
  let app: ReturnType<typeof createApp>;
  let projectId: string;
  let projectSlug: string;

  before(async () => {
    await runMigrations();
    await db.delete(projects).where(like(projects.slug, "gh-checks-test-%")).catch(() => undefined);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-gh-checks-"));
    fakePlane = new FakeExecutionPlane({ stepDelayMs: 15, pauseableStepDelayMs: 30 });
    fakeVcs = new FakeVcsProvider("acme", "klar");
    fakeVcs.setWorkflows([
      {
        id: 101,
        name: "Fallow Code Analysis",
        path: ".github/workflows/fallow.yaml",
        state: "active",
        htmlUrl: "https://github.com/acme/klar/actions/workflows/fallow.yaml",
        triggers: ["workflow_dispatch", "pull_request"],
        runsOnPullRequest: true,
      },
    ]);

    const bus = new EventBus();
    const artifacts = new LocalFsArtifactStore(tempDir);
    const registry = new ProjectRegistry({
      fakes: false,
      env: {
        SANDBOX_IMAGE: "mcr.microsoft.com/playwright:v1.62.1-noble",
        MODEL_DEVELOPER: "dev-model",
        MODEL_FAST: "fast-model",
      },
      loadSecrets: async () => ({
        GITHUB_TOKEN: "ghp_test_token",
      }),
      vcsProvider: fakeVcs,
      deployProviderFactory: () => new FakeDeployProvider("https://fake.example"),
    });

    const deps = createDeps({
      db,
      executionPlane: fakePlane,
      artifacts,
      bus,
      registry,
    });
    workflow = new WorkflowService(deps, { reconcileGraceMs: 50, maxGlobalConcurrentTasks: 5 });
    fakePlane.setCallbacks({
      getRunSpec: (id) => workflow.getRunSpec(id),
      onLogs: (id, b) => workflow.onWorkerLogs(id, b),
      onComplete: (id, p) => workflow.onWorkerComplete(id, p),
    });
    app = createApp(workflow);

    const config = ProjectConfigV3Schema.parse({
      version: 3,
      components: [{ id: "app", name: "App" }],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: false },
        { id: "development", name: "Development", kind: "DEVELOPMENT" },
        {
          id: "github-checks",
          name: "GitHub PR Checks",
          kind: "GITHUB_CHECKS",
          include: ["*fallow*"],
          exclude: ["Vercel*"],
          requireAtLeastOne: true,
          waitForAppearanceSec: 10,
          timeoutSec: 60,
          onFailure: "reject_to_dev",
          maxRejectLoops: 1,
        },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
    });

    projectSlug = `gh-checks-test-${Date.now()}`;
    const [proj] = await db
      .insert(projects)
      .values({
        slug: projectSlug,
        name: "GH Checks Test",
        owner: "acme",
        repo: "klar",
        defaultBranch: "main",
        config,
        configHash: hashProjectConfig(config),
      })
      .returning();
    projectId = proj!.id;
  });

  after(async () => {
    await db.delete(projects).where(like(projects.slug, "gh-checks-test-%")).catch(() => undefined);
    fs.rmSync(tempDir, { recursive: true, force: true });
    await closeDb();
  });

  it("exposes repo workflows via GET /api/projects/:id/github-workflows", async () => {
    const res = await app.request(`/api/projects/${projectSlug}/github-workflows`);
    assert.equal(res.status, 200);
    const body = GitHubWorkflowsResponseSchema.parse(await res.json());
    assert.equal(body.error, null);
    assert.equal(body.workflows.length, 1);
    assert.equal(body.workflows[0]?.name, "Fallow Code Analysis");
    assert.equal(body.workflows[0]?.runsOnPullRequest, true);
  });

  it("rejects failed PR checks back to DEVELOPMENT with feedback, tolerates reconciler, and advances on pass", async () => {
    const createRes = await app.request("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId, title: "Fix unused export" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { id: string; branchName: string | null };

    const startRes = await app.request(`/api/tasks/${created.id}/start`, { method: "POST" });
    assert.equal(startRes.status, 200);

    // Wait until task enters GITHUB_CHECKS and opens a PR + testRun.
    const enteredGh = await waitFor<TaskDetail>(async () => {
      const r = await app.request(`/api/tasks/${created.id}`);
      const d = (await r.json()) as TaskDetail;
      return d.stageKind === "GITHUB_CHECKS" && d.testRuns.length >= 1 ? d : null;
    });

    const branch = enteredGh.branchName!;
    const sha1 = "sha1111111111111111111111111111111111111";
    fakeVcs.setBranchHeadSha(branch, sha1);
    // Update the testRun's ref indirectly or configure checks for the current headSha.
    const firstRun = enteredGh.testRuns[0]!;
    assert.equal(isControlPlaneTestRunRef(firstRun.executionRef), true);
    const actualSha1 = firstRun.executionRef!.slice("github-checks:".length);

    // 1. Reconciler must leave control-plane GITHUB_CHECKS testRun RUNNING when check is in_progress.
    fakeVcs.setCommitChecks(actualSha1, [
      {
        id: "fallow-1",
        name: "fallow",
        source: "check_run",
        status: "in_progress",
        conclusion: null,
        htmlUrl: "https://github.com/acme/klar/runs/1",
        title: null,
        summary: null,
        annotations: [],
      },
    ]);
    await workflow.pollGitHubChecks();
    await workflow.reconcileActiveRuns();

    const stillRunningRes = await app.request(`/api/tasks/${created.id}`);
    const stillRunning = (await stillRunningRes.json()) as TaskDetail;
    assert.equal(stillRunning.stageKind, "GITHUB_CHECKS");
    assert.equal(stillRunning.status, "RUNNING");

    // 2. Fallow fails + Vercel fails -> reject_to_dev with Fallow annotation feedback.
    fakeVcs.setCommitChecks(actualSha1, [
      {
        id: "vercel-1",
        name: "Vercel – klar-app",
        source: "commit_status",
        status: "completed",
        conclusion: "failure",
        htmlUrl: "https://vercel.com/1",
        title: null,
        summary: "Cannot deploy from a pr",
        annotations: [],
      },
      {
        id: "fallow-1",
        name: "fallow",
        source: "check_run",
        status: "completed",
        conclusion: "failure",
        htmlUrl: "https://github.com/acme/klar/runs/1",
        title: "Fallow failed",
        summary: "Unused export found",
        annotations: [{ path: "packages/services/src/foo.ts", startLine: 8, level: "failure", message: "Unused export bar" }],
      },
    ]);
    await workflow.pollGitHubChecks();

    // Wait for DEVELOPMENT reject loop to complete and re-enter GITHUB_CHECKS (visit 2).
    const secondVisit = await waitFor<TaskDetail>(async () => {
      const r = await app.request(`/api/tasks/${created.id}`);
      const d = (await r.json()) as TaskDetail;
      return d.stageKind === "GITHUB_CHECKS" && d.testRuns.length >= 2 ? d : null;
    });

    assert.equal(
      secondVisit.events.some((e) => e.type === "STAGE_REJECTED_TO_DEV"),
      true,
    );

    const secondRun = secondVisit.testRuns.at(-1)!;
    const actualSha2 = secondRun.executionRef!.slice("github-checks:".length);
    fakeVcs.setCommitChecks(actualSha2, [
      {
        id: "vercel-2",
        name: "Vercel – klar-app",
        source: "commit_status",
        status: "completed",
        conclusion: "failure",
        htmlUrl: "https://vercel.com/2",
        title: null,
        summary: "Cannot deploy from a pr",
        annotations: [],
      },
      {
        id: "fallow-2",
        name: "fallow",
        source: "check_run",
        status: "completed",
        conclusion: "success",
        htmlUrl: "https://github.com/acme/klar/runs/2",
        title: "Fallow passed",
        summary: null,
        annotations: [],
      },
    ]);
    await workflow.pollGitHubChecks();

    const humanReview = await waitFor<TaskDetail>(async () => {
      const r = await app.request(`/api/tasks/${created.id}`);
      const d = (await r.json()) as TaskDetail;
      return d.stageKind === "HUMAN_REVIEW" && d.status === "WAITING" ? d : null;
    });
    assert.equal(humanReview.testRuns.at(-1)?.status, "COMPLETED");
  });
});
