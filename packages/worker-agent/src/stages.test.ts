import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CommandSpecSchema, ProjectConfigV3Schema, RunSpecSchema } from "@sdlc-ai/shared";
import { RunControlMonitor } from "./control.js";
import type { AgentHarness } from "./harness/types.js";
import { runAgentReviewStage } from "./stages/agent-review.js";
import { resolveComponentsWithDeps, resolveVerifyComponents, runCommandList } from "./stages/common.js";
import { runDevelopmentStage } from "./stages/development.js";
import { runPlanningStage } from "./stages/planning.js";

function initGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdlc-stage-test-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

describe("stages and dependency ordering", () => {
  it("resolves component dependencies in topological order", () => {
    const config = ProjectConfigV3Schema.parse({
      version: 3,
      components: [
        { id: "web", name: "Web", dependsOn: ["api", "shared"] },
        { id: "api", name: "API", dependsOn: ["shared"] },
        { id: "shared", name: "Shared" },
      ],
      pipeline: [
        { id: "plan", kind: "PLANNING", name: "Plan" },
        { id: "dev", kind: "DEVELOPMENT", name: "Dev" },
      ],
    });
    assert.deepEqual(
      resolveComponentsWithDeps(config, ["web"]).map((c) => c.id),
      ["shared", "api", "web"],
    );
    assert.deepEqual(
      resolveComponentsWithDeps(config, ["api"]).map((c) => c.id),
      ["shared", "api"],
    );
  });

  it("resolves verify setup components according to includeDependencySetup and setupComponents overrides", () => {
    const config = ProjectConfigV3Schema.parse({
      version: 3,
      components: [
        { id: "shared", name: "Shared" },
        { id: "backend", name: "Backend", dependsOn: ["shared"] },
        {
          id: "fe-default",
          name: "FE Default",
          dependsOn: ["backend"],
          verify: { tests: [{ name: "e2e", command: "true" }] },
        },
        {
          id: "fe-mocked",
          name: "FE Mocked",
          dependsOn: ["backend"],
          verify: { includeDependencySetup: false, tests: [{ name: "e2e", command: "true" }] },
        },
        {
          id: "fe-explicit",
          name: "FE Explicit",
          dependsOn: ["backend"],
          verify: { setupComponents: ["shared"], tests: [{ name: "e2e", command: "true" }] },
        },
      ],
      pipeline: [
        { id: "plan", kind: "PLANNING", name: "Plan" },
        { id: "dev", kind: "DEVELOPMENT", name: "Dev" },
      ],
    });

    assert.deepEqual(
      resolveVerifyComponents(config, "fe-default").map((c) => c.id),
      ["shared", "backend", "fe-default"],
    );
    assert.deepEqual(
      resolveVerifyComponents(config, "fe-mocked").map((c) => c.id),
      ["fe-mocked"],
    );
    assert.deepEqual(
      resolveVerifyComponents(config, "fe-explicit").map((c) => c.id),
      ["shared", "fe-explicit"],
    );
  });

  it("enforces allowDirtyWorktree and optional: true in runCommandList", async () => {
    const repo = initGitRepo();
    try {
      const cmds = [
        CommandSpecSchema.parse({ name: "opt-fail", command: "exit 2", optional: true }),
        CommandSpecSchema.parse({ name: "clean-ok", command: "true" }),
      ];
      const okRes = await runCommandList(repo, cmds, null, {}, {}, () => undefined, {
        enforceCleanWorktree: true,
      });
      assert.equal(okRes.passed, true);
      assert.equal(okRes.results.length, 2);
      assert.equal(okRes.results[0]?.passed, true);

      const dirtyCmd = [
        CommandSpecSchema.parse({ name: "dirty", command: "echo hi > dirty.txt", allowDirtyWorktree: false }),
      ];
      const dirtyRes = await runCommandList(repo, dirtyCmd, null, {}, {}, () => undefined, {
        enforceCleanWorktree: true,
      });
      assert.equal(dirtyRes.passed, false);
      assert.match(dirtyRes.firstFailureOutput ?? "", /dirtied the worktree/);

      const allowedDirtyCmd = [
        CommandSpecSchema.parse({ name: "dirty-ok", command: "echo hi > dirty2.txt", allowDirtyWorktree: true }),
      ];
      const allowedRes = await runCommandList(repo, allowedDirtyCmd, null, {}, {}, () => undefined, {
        enforceCleanWorktree: true,
      });
      assert.equal(allowedRes.passed, true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("fails DEVELOPMENT when harness exits non-zero even on an existing PR (REJECT loop) and cancels cleanly on abort", async () => {
    const repo = initGitRepo();
    try {
      const baseCfg = ProjectConfigV3Schema.parse({
        version: 3,
        components: [{ id: "web", name: "Web", dir: "apps/web", paths: ["apps/web/**"] }],
        reviewers: [{ id: "security", name: "Security", preset: "security", checklist: ["Check auth"], appliesTo: "all" }],
        pipeline: [
          { id: "planning", name: "Planning", kind: "PLANNING" },
          { id: "development", name: "Development", kind: "DEVELOPMENT" },
          { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["security"] },
          { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
        ],
      });
      const spec = RunSpecSchema.parse({
        runId: "run-dev-fail",
        runKind: "DEVELOPER",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "development",
        stageKind: "DEVELOPMENT",
        stageVisit: 2,
        attempt: 1,
        repo: { owner: "org", repo: "app", defaultBranch: "main", branchName: "task/1-feat" },
        task: { title: "Fix PR", description: "Details", plan: "Step 1", pullRequestNumber: 42 },
        config: baseCfg,
        gitProxyUrl: "http://127.0.0.1:1/git",
        llmProxyUrl: "http://127.0.0.1:1/llm",
        artifactUploadUrl: "http://127.0.0.1:1/artifacts",
        logUrl: "http://127.0.0.1:1/logs",
        completeUrl: "http://127.0.0.1:1/complete",
        agentPrompt: "Fix review comments",
      });

      const failingHarness: AgentHarness = {
        async run() {
          return { text: "proxy error", sessionId: null, exitCode: 1, timedOut: false };
        },
      };

      const controller = new AbortController();
      const failOutcome = await runDevelopmentStage({
        spec,
        runToken: "tok",
        repoDir: repo,
        harness: failingHarness,
        log: () => undefined,
        signal: controller.signal,
      });
      assert.equal(failOutcome.status, "FAILED");
      assert.match(failOutcome.error ?? "", /exited with code 1/);

      // Review stage cancellation should return CANCELLED rather than REJECT/COMPLETED
      const reviewSpec = RunSpecSchema.parse({
        runId: "run-rev-cancel",
        runKind: "REVIEWER",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: baseCfg.pipeline.find((s) => s.kind === "AGENT_REVIEW")!.id,
        stageKind: "AGENT_REVIEW",
        stageVisit: 1,
        attempt: 1,
        repo: { owner: "org", repo: "app", defaultBranch: "main", branchName: "task/1-feat" },
        task: { title: "Fix PR", description: "Details" },
        config: baseCfg,
        gitProxyUrl: "http://127.0.0.1:1/git",
        llmProxyUrl: "http://127.0.0.1:1/llm",
        artifactUploadUrl: "http://127.0.0.1:1/artifacts",
        logUrl: "http://127.0.0.1:1/logs",
        completeUrl: "http://127.0.0.1:1/complete",
        agentPrompt: "Review",
        reviewerId: baseCfg.reviewers[0]!.id,
      });

      let runCalls = 0;
      const cancelController = new AbortController();
      const abortingHarness: AgentHarness = {
        async run() {
          runCalls += 1;
          cancelController.abort(new Error("SIGTERM"));
          return { text: "", sessionId: null, exitCode: 143, timedOut: false };
        },
      };
      const cancelOutcome = await runAgentReviewStage({
        spec: reviewSpec,
        runToken: "tok",
        repoDir: repo,
        harness: abortingHarness,
        log: () => undefined,
        signal: cancelController.signal,
      });
      assert.equal(runCalls, 1);
      assert.equal(cancelOutcome.status, "CANCELLED");

      // Reviewer role prompt explicitly documents read-only inspection tools and forbids running builds/tests
      let capturedRolePrompt = "";
      let capturedPrompt = "";
      const inspectHarness: AgentHarness = {
        async run(opts) {
          capturedRolePrompt = opts.agentRolePrompt;
          capturedPrompt = opts.prompt;
          return { text: '```json\n{"verdict":"PASS","findings":[]}\n```', sessionId: null, exitCode: 0, timedOut: false };
        },
      };
      const passOutcome = await runAgentReviewStage({
        spec: {
          ...reviewSpec,
          agentPrompt: "## Completed Pipeline Verification\n\n- pnpm build passed",
        },
        runToken: "tok",
        repoDir: repo,
        harness: inspectHarness,
        log: () => undefined,
        signal: new AbortController().signal,
      });
      assert.equal(passOutcome.status, "COMPLETED");
      assert.match(capturedRolePrompt, /git rev-parse/);
      assert.match(capturedRolePrompt, /Do NOT attempt to run builds, typecheckers, linters, package managers, or test suites/);
      assert.match(capturedRolePrompt, /Completed Pipeline Verification/);
      assert.match(capturedPrompt, /## Completed Pipeline Verification/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("pauses and applies steer between check commands in development check-fix loop and accumulates usage across iterations", async () => {
    const repo = initGitRepo();
    try {
      const cfg = ProjectConfigV3Schema.parse({
        version: 3,
        components: [
          {
            id: "app",
            name: "App",
            checks: [
              { name: "check-1", command: "sleep 0.15" },
              { name: "check-2", command: "test -f fixed.txt" },
            ],
          },
        ],
        pipeline: [{ id: "dev", name: "Dev", kind: "DEVELOPMENT", maxCheckFixLoops: 2 }],
      });

      const spec = RunSpecSchema.parse({
        runId: "run-dev-pause-loop",
        runKind: "DEVELOPER",
        taskId: "task-1",
        projectId: "proj-1",
        stageId: "dev",
        stageKind: "DEVELOPMENT",
        stageVisit: 1,
        attempt: 1,
        repo: { owner: "org", repo: "app", defaultBranch: "main", branchName: "task/1-loop" },
        task: { title: "Loop test", description: "Details", pullRequestNumber: 12 },
        config: cfg,
        gitProxyUrl: "http://127.0.0.1:1/git",
        llmProxyUrl: "http://127.0.0.1:1/llm",
        artifactUploadUrl: "http://127.0.0.1:1/artifacts",
        logUrl: "http://127.0.0.1:1/logs",
        completeUrl: "http://127.0.0.1:1/complete",
        agentPrompt: "Implement",
      });

      const outerController = new AbortController();
      let pauseDone = false;
      let pollCount = 0;
      const control = new RunControlMonitor({
        runId: "run-dev-pause-loop",
        controlUrl: "http://127.0.0.1:4000/control",
        stateUrl: "http://127.0.0.1:4000/state",
        runToken: "tok",
        outerController,
        sleep: async () => undefined,
        fetch: async (input) => {
          const url = typeof input === "string" ? input : input.toString();
          if (!url.endsWith("/control")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
          pollCount += 1;
          if (pollCount === 1) {
            return new Response(
              JSON.stringify({
                controlState: "PAUSE_REQUESTED",
                commands: [
                  {
                    id: "c-pause",
                    agentRunId: "run-dev-pause-loop",
                    taskId: "task-1",
                    seq: 1,
                    kind: "PAUSE",
                    message: null,
                    status: "PENDING",
                    createdAt: "2026-01-01T00:00:00Z",
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              controlState: "PAUSED",
              commands: [
                {
                  id: "c-steer",
                  agentRunId: "run-dev-pause-loop",
                  taskId: "task-1",
                  seq: 2,
                  kind: "STEER",
                  message: "Create fixed.txt before continuing",
                  status: "PENDING",
                  createdAt: "2026-01-01T00:00:01Z",
                },
              ],
            }),
            { status: 200 },
          );
        },
      });

      let harnessCalls = 0;
      const prompts: string[] = [];
      const harness: AgentHarness = {
        async run(opts) {
          harnessCalls += 1;
          prompts.push(opts.prompt);
          if (harnessCalls === 1) {
            fs.mkdirSync(path.join(repo, "src"), { recursive: true });
            fs.writeFileSync(path.join(repo, "src/app.ts"), "export const x = 1;\n", "utf8");
            control.addStepUsage({
              inputTokens: 100,
              outputTokens: 20,
              reasoningTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.001,
            });
            return { text: "first pass", sessionId: "s1", exitCode: 0, timedOut: false };
          }
          fs.writeFileSync(path.join(repo, "fixed.txt"), "ok\n", "utf8");
          control.addStepUsage({
            inputTokens: 250,
            outputTokens: 50,
            reasoningTokens: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.002,
          });
          return { text: "fixed pass", sessionId: "s1", exitCode: 0, timedOut: false };
        },
      };

      const seenLogs: string[] = [];
      await assert.rejects(
        () =>
          runDevelopmentStage({
            spec,
            runToken: "tok",
            repoDir: repo,
            harness,
            log: (line) => {
              seenLogs.push(line);
              if (line.includes("$ sleep 0.15") && !pauseDone) {
                pauseDone = true;
                // Trigger pause right after check-1 starts so check-2 pauses before executing
                void control.pollOnce();
              }
            },
            signal: outerController.signal,
            control,
          }),
        /git push failed/,
      );

      assert.equal(harnessCalls, 2);
      assert.match(prompts[1]!, /Create fixed\.txt before continuing/);
      assert.ok(seenLogs.some((l) => l.includes("Run paused between steps")));
      assert.ok(seenLogs.some((l) => l.includes("$ test -f fixed.txt")));
      assert.deepEqual(control.getTotalUsage(), {
        inputTokens: 350,
        outputTokens: 70,
        reasoningTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.003,
        pricingTier: null,
      });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps harness usage on the success path when the control monitor recorded none (BUG-05)", async () => {
    const repo = initGitRepo();
    try {
      const cfg = ProjectConfigV3Schema.parse({
        version: 3,
        components: [{ id: "web", name: "Web" }],
        reviewers: [{ id: "security", name: "Security", preset: "security", checklist: ["Check auth"], appliesTo: "all" }],
        pipeline: [
          { id: "planning", name: "Planning", kind: "PLANNING" },
          { id: "development", name: "Development", kind: "DEVELOPMENT" },
          { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["security"] },
          { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
        ],
      });
      const common = {
        taskId: "task-1",
        projectId: "proj-1",
        stageVisit: 1,
        attempt: 1,
        repo: { owner: "org", repo: "app", defaultBranch: "main", branchName: "task/1-feat" },
        task: { title: "Feat", description: "Details" },
        config: cfg,
        gitProxyUrl: "http://127.0.0.1:1/git",
        llmProxyUrl: "http://127.0.0.1:1/llm",
        artifactUploadUrl: "http://127.0.0.1:1/artifacts",
        logUrl: "http://127.0.0.1:1/logs",
        completeUrl: "http://127.0.0.1:1/complete",
        agentPrompt: "Do it",
      };
      const usage = {
        inputTokens: 42,
        outputTokens: 7,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.01,
        pricingTier: null,
      };
      const makeControl = (runId: string): RunControlMonitor =>
        new RunControlMonitor({
          runId,
          controlUrl: "http://127.0.0.1:4000/control",
          stateUrl: "http://127.0.0.1:4000/state",
          runToken: "tok",
          outerController: new AbortController(),
          sleep: async () => undefined,
          fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
        });

      const planSpec = RunSpecSchema.parse({
        ...common,
        runId: "run-plan-usage",
        runKind: "PLANNER",
        stageId: "planning",
        stageKind: "PLANNING",
      });
      const planHarness: AgentHarness = {
        async run() {
          return {
            text: '```json\n{"plan":"Step 1","question":null}\n```',
            sessionId: "s-plan",
            exitCode: 0,
            timedOut: false,
            usage,
          };
        },
      };
      const planOutcome = await runPlanningStage({
        spec: planSpec,
        runToken: "tok",
        repoDir: repo,
        harness: planHarness,
        log: () => undefined,
        signal: new AbortController().signal,
        control: makeControl("run-plan-usage"),
      });
      assert.equal(planOutcome.status, "COMPLETED");
      assert.deepEqual(planOutcome.usage, usage);

      const reviewSpec = RunSpecSchema.parse({
        ...common,
        runId: "run-review-usage",
        runKind: "REVIEWER",
        stageId: "agent-review",
        stageKind: "AGENT_REVIEW",
        reviewerId: "security",
      });
      const reviewHarness: AgentHarness = {
        async run() {
          return {
            text: '```json\n{"verdict":"PASS","findings":[]}\n```',
            sessionId: "s-review",
            exitCode: 0,
            timedOut: false,
            usage,
          };
        },
      };
      const reviewOutcome = await runAgentReviewStage({
        spec: reviewSpec,
        runToken: "tok",
        repoDir: repo,
        harness: reviewHarness,
        log: () => undefined,
        signal: new AbortController().signal,
        control: makeControl("run-review-usage"),
      });
      assert.equal(reviewOutcome.status, "COMPLETED");
      assert.deepEqual(reviewOutcome.usage, usage);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
