import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  availableActions,
  closableIssue,
  closablePullRequest,
  pauseAvailability,
  resumeAvailability,
  steerAvailability,
  stopAvailability,
} from "./actions.js";
import { ProjectConfigV3Schema } from "./config.js";

const configWithVerify = ProjectConfigV3Schema.parse({
  version: 3,
  components: [
    {
      id: "web",
      name: "Web",
      verify: {
        tests: [{ name: "e2e", command: "pnpm test:e2e" }],
      },
    },
  ],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
    { id: "development", name: "Development", kind: "DEVELOPMENT" },
    { id: "verify-web", name: "Verify Web", kind: "VERIFY_COMPONENT", componentId: "web" },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
    { id: "human-signoff", name: "Signoff", kind: "HUMAN_REVIEW", allowMerge: false },
  ],
});

describe("availableActions", () => {
  it("allows start only for TODO + READY", () => {
    const actions = availableActions({ stageId: "TODO", stageKind: "TODO", status: "READY" });
    assert.equal(actions.start.allowed, true);
    assert.equal(actions.retry.allowed, false);
    assert.equal(actions.stop.allowed, false);
    assert.equal(actions.delete.allowed, true);
  });

  it("distinguishes pending question vs pending approval in PLANNING + WAITING", () => {
    const withQuestion = availableActions(
      { stageId: "planning", stageKind: "PLANNING", status: "WAITING" },
      {
        questions: [
          {
            id: "q1",
            taskId: "t1",
            stageId: "planning",
            stageVisit: 1,
            agentRunId: "r1",
            text: "Use JWT?",
            options: null,
            status: "PENDING",
            answer: null,
            createdAt: "2026-01-01T00:00:00Z",
            answeredAt: null,
          },
        ],
        approvals: [],
      },
    );
    assert.equal(withQuestion.answerQuestion.allowed, true);
    assert.equal(withQuestion.approve.allowed, false);

    const withApproval = availableActions(
      { stageId: "planning", stageKind: "PLANNING", status: "WAITING" },
      {
        questions: [],
        approvals: [
          {
            id: "a1",
            taskId: "t1",
            stageId: "planning",
            stageVisit: 1,
            status: "PENDING",
            feedback: null,
            createdAt: "2026-01-01T00:00:00Z",
            decidedAt: null,
          },
        ],
      },
    );
    assert.equal(withApproval.answerQuestion.allowed, false);
    assert.equal(withApproval.approve.allowed, true);
    assert.equal(withApproval.reject.allowed, true);
    assert.equal(withApproval.merge.allowed, false);
  });

  it("allows stop on RUNNING and retry + sendBack on FAILED gate/verify stages", () => {
    const running = availableActions({ stageId: "development", stageKind: "DEVELOPMENT", status: "RUNNING" });
    assert.equal(running.stop.allowed, true);
    assert.equal(running.retry.allowed, false);

    const failedVerify = availableActions(
      { stageId: "verify-web", stageKind: "VERIFY_COMPONENT", status: "FAILED" },
      { configSnapshot: configWithVerify },
    );
    assert.equal(failedVerify.retry.allowed, true);
    assert.equal(failedVerify.sendBack.allowed, true);

    const failedGate = availableActions(
      { stageId: "gate", stageKind: "COMMAND_GATE", status: "FAILED" },
      { configSnapshot: configWithVerify },
    );
    assert.equal(failedGate.retry.allowed, true);
    assert.equal(failedGate.sendBack.allowed, true);

    const failedGhChecks = availableActions(
      { stageId: "gh-checks", stageKind: "GITHUB_CHECKS", status: "FAILED" },
      { configSnapshot: configWithVerify },
    );
    assert.equal(failedGhChecks.retry.allowed, true);
    assert.equal(failedGhChecks.sendBack.allowed, true);

    const failedDev = availableActions(
      { stageId: "development", stageKind: "DEVELOPMENT", status: "FAILED" },
      { configSnapshot: configWithVerify },
    );
    assert.equal(failedDev.retry.allowed, true);
    assert.equal(failedDev.sendBack.allowed, false);
  });

  it("respects HUMAN_REVIEW allowMerge flag", () => {
    const mergeable = availableActions(
      { stageId: "human-review", stageKind: "HUMAN_REVIEW", status: "WAITING" },
      { configSnapshot: configWithVerify },
    );
    assert.equal(mergeable.approve.allowed, true);
    assert.equal(mergeable.reject.allowed, true);
    assert.equal(mergeable.merge.allowed, true);

    const signoffOnly = availableActions(
      { stageId: "human-signoff", stageKind: "HUMAN_REVIEW", status: "WAITING" },
      { configSnapshot: configWithVerify },
    );
    assert.equal(signoffOnly.approve.allowed, true);
    assert.equal(signoffOnly.reject.allowed, true);
    assert.equal(signoffOnly.merge.allowed, false);
  });

  it("covers HUMAN_REVIEW with pending approvals vs rejected/decided approvals and agent reviews", () => {
    const pendingApproval = {
      id: "a1",
      taskId: "t1",
      stageId: "human-review",
      stageVisit: 1,
      status: "PENDING" as const,
      feedback: null,
      createdAt: "2026-01-01T00:00:00Z",
      decidedAt: null,
    };
    const rejectedReview = {
      id: "rev1",
      taskId: "t1",
      stageId: "agent-review",
      stageVisit: 1,
      agentRunId: "r1",
      reviewerId: "security",
      verdict: "REJECT" as const,
      findings: [{ severity: "HIGH" as const, message: "Check auth" }],
      humanDecision: "REJECTED" as const,
      humanComment: "False positive",
      humanDecidedAt: "2026-01-01T00:00:00Z",
      humanEdited: false,
      originalVerdict: null,
      originalFindings: null,
      createdAt: "2026-01-01T00:00:00Z",
    };

    const withPendingAndRejectedReview = availableActions(
      { stageId: "human-review", stageKind: "HUMAN_REVIEW", status: "WAITING", stageVisit: 1 },
      { configSnapshot: configWithVerify, approvals: [pendingApproval], reviews: [rejectedReview] },
    );
    assert.equal(withPendingAndRejectedReview.approve.allowed, true);
    assert.equal(withPendingAndRejectedReview.reject.allowed, true);
    assert.equal(withPendingAndRejectedReview.merge.allowed, true);

    const noPendingApproval = availableActions(
      { stageId: "human-review", stageKind: "HUMAN_REVIEW", status: "WAITING", stageVisit: 1 },
      {
        configSnapshot: configWithVerify,
        approvals: [{ ...pendingApproval, status: "REJECTED", feedback: "Fix it", decidedAt: "2026-01-01T00:05:00Z" }],
      },
    );
    assert.equal(noPendingApproval.approve.allowed, false);
    assert.equal(noPendingApproval.reject.allowed, false);
    assert.equal(noPendingApproval.merge.allowed, false);
  });

  it("gates retryWithNewBranch on FAILED status and existing branchName", () => {
    const failedWithBranch = availableActions({
      stageId: "development",
      stageKind: "DEVELOPMENT",
      status: "FAILED",
      branchName: "task/123-fix",
    });
    assert.equal(failedWithBranch.retry.allowed, true);
    assert.equal(failedWithBranch.retryWithNewBranch.allowed, true);

    const failedWithoutBranch = availableActions({
      stageId: "development",
      stageKind: "DEVELOPMENT",
      status: "FAILED",
      branchName: null,
    });
    assert.equal(failedWithoutBranch.retry.allowed, true);
    assert.equal(failedWithoutBranch.retryWithNewBranch.allowed, false);

    const failedPlanning = availableActions({
      stageId: "planning",
      stageKind: "PLANNING",
      status: "FAILED",
      branchName: null,
    });
    assert.equal(failedPlanning.retry.allowed, true);
    assert.equal(failedPlanning.retryWithNewBranch.allowed, false);
  });

  it("supports pause, resume, steer, and stop across LLM stages and PAUSED status", () => {
    const devRunning = availableActions({ stageId: "development", stageKind: "DEVELOPMENT", status: "RUNNING" });
    assert.equal(devRunning.pause.allowed, true);
    assert.equal(devRunning.resume.allowed, false);
    assert.equal(devRunning.steer.allowed, true);
    assert.equal(devRunning.stop.allowed, true);

    const devPaused = availableActions({ stageId: "development", stageKind: "DEVELOPMENT", status: "PAUSED" });
    assert.equal(devPaused.pause.allowed, false);
    assert.equal(devPaused.resume.allowed, true);
    assert.equal(devPaused.steer.allowed, true);
    assert.equal(devPaused.stop.allowed, true);

    const commandGate = availableActions({ stageId: "gate", stageKind: "COMMAND_GATE", status: "RUNNING" });
    assert.equal(commandGate.pause.allowed, false);
    assert.equal(commandGate.resume.allowed, false);
    assert.equal(commandGate.steer.allowed, false);

    const makeRun = (agent: "TEST_WRITER" | "REVIEWER", status: "RUNNING" | "PAUSED") => ({
      id: "r1",
      taskId: "t1",
      stageId: "verify-web",
      stageVisit: 1,
      agent,
      reviewerId: null,
      componentId: "web",
      status,
      controlState: status === "PAUSED" ? ("PAUSED" as const) : ("RUNNING" as const),
      pausedAt: null,
      totalPausedMs: 0,
      attempt: 1,
      opencodeSessionId: null,
      model: "opencode/deepseek-v4.1-flash-free",
      executionRef: null,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: null,
      pricingTier: null,
      startedAt: "2026-01-01T00:00:00Z",
      completedAt: null,
      exitCode: null,
      error: null,
      createdAt: "2026-01-01T00:00:00Z",
    });

    assert.equal(
      pauseAvailability(
        { stageId: "verify-web", stageKind: "VERIFY_COMPONENT", status: "RUNNING" },
        { agentRuns: [makeRun("TEST_WRITER", "RUNNING")] },
      ).allowed,
      true,
    );
    assert.equal(
      pauseAvailability(
        { stageId: "verify-web", stageKind: "VERIFY_COMPONENT", status: "RUNNING" },
        { agentRuns: [] },
      ).allowed,
      false,
    );
    assert.equal(
      resumeAvailability(
        { stageId: "verify-web", stageKind: "VERIFY_COMPONENT", status: "PAUSED" },
        { agentRuns: [makeRun("TEST_WRITER", "PAUSED")] },
      ).allowed,
      true,
    );
    assert.equal(
      resumeAvailability(
        { stageId: "agent-review", stageKind: "AGENT_REVIEW", status: "RUNNING" },
        { agentRuns: [makeRun("REVIEWER", "RUNNING"), { ...makeRun("REVIEWER", "PAUSED"), id: "r2" }] },
      ).allowed,
      true,
    );
    assert.equal(
      steerAvailability(
        { stageId: "verify-web", stageKind: "VERIFY_COMPONENT", status: "PAUSED" },
        { agentRuns: [makeRun("TEST_WRITER", "PAUSED")] },
      ).allowed,
      true,
    );
    assert.equal(stopAvailability({ status: "PAUSED" }).allowed, true);
  });
});

describe("closableIssue & closablePullRequest", () => {
  it("never offers to close an already-merged PR", () => {
    assert.equal(closableIssue({ issueNumber: 12, pullRequestNumber: null, mergedCommitSha: null }), true);
    assert.equal(closablePullRequest({ issueNumber: null, pullRequestNumber: 34, mergedCommitSha: null }), true);
    assert.equal(closablePullRequest({ issueNumber: null, pullRequestNumber: 34, mergedCommitSha: "abc123" }), false);
  });
});
