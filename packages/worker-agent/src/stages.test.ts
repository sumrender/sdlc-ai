import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { CommandSpecSchema, PRESETS_BY_ID, ProjectConfigV3Schema, RunSpecSchema } from "@sdlc-ai/shared";
import type { AgentHarness } from "./harness/types.js";
import { runAgentReviewStage } from "./stages/agent-review.js";
import { resolveComponentsWithDeps, runCommandList } from "./stages/common.js";
import { runDevelopmentStage } from "./stages/development.js";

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
      const baseCfg = PRESETS_BY_ID["node-monorepo"]!.config;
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
        gitProxyUrl: "http://127.0.0.1:4000/git",
        llmProxyUrl: "http://127.0.0.1:4000/llm",
        artifactUploadUrl: "http://127.0.0.1:4000/artifacts",
        logUrl: "http://127.0.0.1:4000/logs",
        completeUrl: "http://127.0.0.1:4000/complete",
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
        gitProxyUrl: "http://127.0.0.1:4000/git",
        llmProxyUrl: "http://127.0.0.1:4000/llm",
        artifactUploadUrl: "http://127.0.0.1:4000/artifacts",
        logUrl: "http://127.0.0.1:4000/logs",
        completeUrl: "http://127.0.0.1:4000/complete",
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
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
