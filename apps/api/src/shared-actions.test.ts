import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ProjectConfigV3Schema,
  closableIssue,
  closablePullRequest,
  retryAvailability,
  retryWithNewBranchAvailability,
  sendBackAvailability,
  stopAvailability,
  type TaskStageKind,
  type TaskStatus,
} from "@sdlc-ai/shared";

const sampleConfig = ProjectConfigV3Schema.parse({
  version: 3,
  components: [{ id: "app", name: "App" }],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING" },
    { id: "development", name: "Development", kind: "DEVELOPMENT" },
    { id: "verify-app", name: "Verify App", kind: "COMMAND_GATE", commands: [{ name: "test", command: "pnpm test" }] },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
  ],
});

const task = (
  overrides: Partial<{
    status: TaskStatus;
    stageId: string;
    stageKind: TaskStageKind;
    stageVisit: number;
    branchName: string | null;
    issueNumber: number | null;
    pullRequestNumber: number | null;
    mergedCommitSha: string | null;
  }> = {},
) => ({
  status: "RUNNING" as TaskStatus,
  stageId: "development",
  stageKind: "DEVELOPMENT" as TaskStageKind,
  stageVisit: 1,
  branchName: "task/1234abcd-demo",
  issueNumber: 41,
  pullRequestNumber: 120,
  mergedCommitSha: null,
  ...overrides,
});

describe("stopAvailability", () => {
  it("allows a RUNNING or PAUSED task in any active stage", () => {
    assert.deepEqual(stopAvailability(task({ status: "RUNNING", stageKind: "PLANNING" })), { allowed: true });
    assert.deepEqual(stopAvailability(task({ status: "PAUSED", stageKind: "DEVELOPMENT" })), { allowed: true });
    assert.deepEqual(stopAvailability(task({ status: "RUNNING", stageKind: "VERIFY_COMPONENT" })), { allowed: true });
  });

  it("refuses tasks that are not RUNNING", () => {
    for (const status of ["READY", "WAITING", "FAILED", "COMPLETED"] as const) {
      const result = stopAvailability(task({ status }));
      assert.equal(result.allowed, false);
      assert.match(result.allowed ? "" : result.reason, /RUNNING/);
    }
  });
});

describe("closableIssue / closablePullRequest", () => {
  it("offers the issue checkbox whenever the task has an issue", () => {
    assert.equal(closableIssue(task()), true);
    assert.equal(closableIssue(task({ issueNumber: null })), false);
  });

  it("offers the PR checkbox for an open PR with no merge yet", () => {
    assert.equal(closablePullRequest(task()), true);
  });

  it("never offers the PR checkbox for an already-merged PR", () => {
    assert.equal(closablePullRequest(task({ mergedCommitSha: "abc123" })), false);
  });

  it("offers nothing when the task has no GitHub refs", () => {
    const t = task({ issueNumber: null, pullRequestNumber: null });
    assert.equal(closableIssue(t), false);
    assert.equal(closablePullRequest(t), false);
  });
});

describe("retryAvailability / retryWithNewBranchAvailability / sendBackAvailability", () => {
  it("keeps retry restricted to FAILED non-TODO/DONE tasks", () => {
    assert.equal(retryAvailability(task({ status: "FAILED" })).allowed, true);
    assert.equal(retryAvailability(task({ status: "RUNNING" })).allowed, false);
    assert.equal(retryAvailability(task({ status: "FAILED", stageKind: "TODO" })).allowed, false);
    assert.equal(retryAvailability(task({ status: "FAILED", stageKind: "DONE" })).allowed, false);
  });

  it("gates retryWithNewBranch on FAILED status, branchName, and non-PLANNING/TODO/DONE/DEPLOY", () => {
    assert.equal(retryWithNewBranchAvailability(task({ status: "FAILED", stageKind: "DEVELOPMENT" })).allowed, true);
    assert.equal(retryWithNewBranchAvailability(task({ status: "FAILED", stageKind: "PLANNING" })).allowed, false);
    assert.equal(retryWithNewBranchAvailability(task({ status: "FAILED", branchName: null })).allowed, false);
    assert.equal(retryWithNewBranchAvailability(task({ status: "FAILED", stageKind: "DEPLOY" })).allowed, false);
  });

  it("keeps send-back restricted to FAILED in VERIFY_COMPONENT, COMMAND_GATE, GITHUB_CHECKS, or AGENT_REVIEW", () => {
    assert.equal(
      sendBackAvailability(
        task({ status: "FAILED", stageId: "verify-app", stageKind: "COMMAND_GATE" }),
        { configSnapshot: sampleConfig },
      ).allowed,
      true,
    );
    assert.equal(
      sendBackAvailability(
        task({ status: "FAILED", stageId: "gh-checks", stageKind: "GITHUB_CHECKS" }),
        { configSnapshot: sampleConfig },
      ).allowed,
      true,
    );
    assert.equal(
      sendBackAvailability(
        task({ status: "RUNNING", stageId: "verify-app", stageKind: "COMMAND_GATE" }),
        { configSnapshot: sampleConfig },
      ).allowed,
      false,
    );
    assert.equal(
      sendBackAvailability(
        task({ status: "FAILED", stageId: "development", stageKind: "DEVELOPMENT" }),
        { configSnapshot: sampleConfig },
      ).allowed,
      false,
    );
  });
});
