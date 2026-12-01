import type { StageConfig } from "./config";
import type { TaskDetail, TaskSummary } from "./domain";

export type ActionAvailability = { allowed: true } | { allowed: false; reason: string };

export interface AvailableActions {
  start: ActionAvailability;
  retry: ActionAvailability;
  retryWithNewBranch: ActionAvailability;
  stop: ActionAvailability;
  pause: ActionAvailability;
  resume: ActionAvailability;
  steer: ActionAvailability;
  sendBack: ActionAvailability;
  answerQuestion: ActionAvailability;
  approve: ActionAvailability;
  reject: ActionAvailability;
  merge: ActionAvailability;
  delete: ActionAvailability;
}

export type ActionTaskInput = Pick<TaskSummary, "stageId" | "stageKind" | "status"> & {
  stageVisit?: number;
  branchName?: string | null;
};
export type ActionDetailInput = Partial<
  Pick<TaskDetail, "questions" | "approvals" | "reviews" | "configSnapshot" | "agentRuns">
>;

const SEND_BACK_STAGE_KINDS = new Set<string>(["VERIFY_COMPONENT", "COMMAND_GATE", "GITHUB_CHECKS", "AGENT_REVIEW"]);
const DIRECT_LLM_STAGE_KINDS = new Set<string>(["PLANNING", "DEVELOPMENT", "AGENT_REVIEW"]);

export function startAvailability(task: ActionTaskInput): ActionAvailability {
  if (task.stageKind !== "TODO") {
    return { allowed: false, reason: "Only a Task in TODO can be started." };
  }
  if (task.status !== "READY") {
    return { allowed: false, reason: "Only a READY Task can be started." };
  }
  return { allowed: true };
}

/**
 * Retry re-runs the current Stage's work after a FAILED Status.
 */
export function retryAvailability(task: ActionTaskInput): ActionAvailability {
  if (task.status !== "FAILED") return { allowed: false, reason: "Only a FAILED Task can be retried." };
  if (task.stageKind === "TODO") return { allowed: false, reason: "Nothing to retry in TODO." };
  if (task.stageKind === "DONE") return { allowed: false, reason: "Nothing to retry in DONE." };
  return { allowed: true };
}

/**
 * Retry with a fresh branch abandons the existing task branch and PR refs and
 * restarts the failed stage on a new branch.
 */
export function retryWithNewBranchAvailability(task: ActionTaskInput): ActionAvailability {
  if (task.status !== "FAILED") {
    return { allowed: false, reason: "Only a FAILED Task can be retried with a new branch." };
  }
  if (task.stageKind === "TODO" || task.stageKind === "DONE" || task.stageKind === "DEPLOY") {
    return { allowed: false, reason: `Retry with new branch is not available in ${task.stageKind}.` };
  }
  if (task.stageKind === "PLANNING") {
    return { allowed: false, reason: "Planning does not use a task branch." };
  }
  if (!task.branchName) {
    return { allowed: false, reason: "Task has no branch to replace." };
  }
  return { allowed: true };
}

/**
 * Stop cancels every live run of a RUNNING or PAUSED Task and parks it in FAILED.
 */
export function stopAvailability(task: Pick<TaskSummary, "status">): ActionAvailability {
  if (task.status !== "RUNNING" && task.status !== "PAUSED") {
    return { allowed: false, reason: "Only a RUNNING or PAUSED Task can be stopped." };
  }
  return { allowed: true };
}

function supportsControlInStage(
  task: Pick<ActionTaskInput, "stageKind">,
  detail?: ActionDetailInput,
  allowedAgentStatuses: readonly ("QUEUED" | "RUNNING" | "PAUSED")[] = ["QUEUED", "RUNNING", "PAUSED"],
): ActionAvailability {
  if (DIRECT_LLM_STAGE_KINDS.has(task.stageKind)) {
    if (detail?.agentRuns !== undefined) {
      const hasMatchingRun = detail.agentRuns.some((r) =>
        allowedAgentStatuses.includes(r.status as "QUEUED" | "RUNNING" | "PAUSED"),
      );
      if (!hasMatchingRun) {
        return { allowed: false, reason: "No controllable Agent Run is active right now." };
      }
    }
    return { allowed: true };
  }
  if (task.stageKind === "VERIFY_COMPONENT") {
    const hasTestWriterRun = detail?.agentRuns?.some(
      (r) =>
        r.agent === "TEST_WRITER" &&
        allowedAgentStatuses.includes(r.status as "QUEUED" | "RUNNING" | "PAUSED"),
    );
    if (!hasTestWriterRun) {
      return { allowed: false, reason: "Control is only available during TEST_WRITER in VERIFY_COMPONENT." };
    }
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: "Only LLM stages (PLANNING, DEVELOPMENT, AGENT_REVIEW, TEST_WRITER) support pause, resume, and steer.",
  };
}

/**
 * Pause suspends active LLM agent run(s) of a RUNNING Task in an LLM stage.
 */
export function pauseAvailability(task: ActionTaskInput, detail?: ActionDetailInput): ActionAvailability {
  if (task.status === "PAUSED") {
    return { allowed: false, reason: "Task is already PAUSED." };
  }
  if (task.status !== "RUNNING") {
    return { allowed: false, reason: "Only a RUNNING Task can be paused." };
  }
  return supportsControlInStage(task, detail, ["QUEUED", "RUNNING"]);
}

/**
 * Resume unpauses PAUSED LLM agent run(s) of a PAUSED Task.
 */
export function resumeAvailability(task: ActionTaskInput, detail?: ActionDetailInput): ActionAvailability {
  const hasPausedRun = Boolean(detail?.agentRuns?.some((r) => r.status === "PAUSED"));
  if (task.status !== "PAUSED" && !(task.status === "RUNNING" && hasPausedRun)) {
    return { allowed: false, reason: "Only a PAUSED Task can be resumed." };
  }
  return supportsControlInStage(task, detail, ["PAUSED"]);
}

/**
 * Steer injects operator guidance into an active (RUNNING or PAUSED) LLM agent run.
 */
export function steerAvailability(task: ActionTaskInput, detail?: ActionDetailInput): ActionAvailability {
  if (task.status !== "RUNNING" && task.status !== "PAUSED") {
    return { allowed: false, reason: "Only a RUNNING or PAUSED Task can be steered." };
  }
  return supportsControlInStage(task, detail, ["QUEUED", "RUNNING", "PAUSED"]);
}

/**
 * Send back to Development is the operator's recovery for a Task that FAILED in
 * a verification, command gate, or agent review stage once automatic reject loops
 * are exhausted.
 */
export function sendBackAvailability(
  task: ActionTaskInput,
  detail?: ActionDetailInput,
): ActionAvailability {
  if (task.status !== "FAILED" || !SEND_BACK_STAGE_KINDS.has(task.stageKind)) {
    return {
      allowed: false,
      reason: "Send back is only available for a Task that FAILED in VERIFY_COMPONENT, COMMAND_GATE, GITHUB_CHECKS, or AGENT_REVIEW.",
    };
  }
  if (detail?.configSnapshot) {
    const pipeline = detail.configSnapshot.pipeline;
    const currentIdx = pipeline.findIndex((s) => s.id === task.stageId);
    const devIdx = pipeline.findIndex((s) => s.kind === "DEVELOPMENT");
    if (devIdx === -1 || (currentIdx !== -1 && devIdx > currentIdx)) {
      return { allowed: false, reason: "Pipeline has no earlier DEVELOPMENT stage to send back to." };
    }
  }
  return { allowed: true };
}

export type ClosableRefs = Pick<TaskSummary, "issueNumber" | "pullRequestNumber" | "mergedCommitSha">;

export function closableIssue(task: ClosableRefs): boolean {
  return task.issueNumber != null;
}

/** A merged PR is already closed on GitHub; offering the checkbox would lie. */
export function closablePullRequest(task: ClosableRefs): boolean {
  return task.pullRequestNumber != null && !task.mergedCommitSha;
}

/**
 * Computes all operator action availabilities for a Task from its current
 * `stageKind`, `status`, optional `detail` records, and optional `stageConfig`.
 */
export function availableActions(
  task: ActionTaskInput,
  detail?: ActionDetailInput,
  stageConfig?: StageConfig,
): AvailableActions {
  const resolvedStage =
    stageConfig ?? detail?.configSnapshot?.pipeline.find((stage) => stage.id === task.stageId);

  const matchesStageAndVisit = (entry: { stageId: string; stageVisit: number }): boolean =>
    entry.stageId === task.stageId && (task.stageVisit === undefined || entry.stageVisit === task.stageVisit);

  const hasPendingQuestion =
    detail?.questions !== undefined
      ? detail.questions.some((q) => matchesStageAndVisit(q) && q.status === "PENDING")
      : task.stageKind === "PLANNING" && task.status === "WAITING";

  const hasPendingApproval =
    detail?.approvals !== undefined
      ? detail.approvals.some((a) => matchesStageAndVisit(a) && a.status === "PENDING")
      : task.status === "WAITING" && (task.stageKind === "HUMAN_REVIEW" || task.stageKind === "PLANNING");

  let answerQuestion: ActionAvailability;
  if (task.stageKind !== "PLANNING" || task.status !== "WAITING") {
    answerQuestion = { allowed: false, reason: "Questions are only answered while WAITING in PLANNING." };
  } else if (!hasPendingQuestion) {
    answerQuestion = { allowed: false, reason: "No pending question to answer." };
  } else {
    answerQuestion = { allowed: true };
  }

  let approve: ActionAvailability;
  let reject: ActionAvailability;
  if (task.status !== "WAITING" || (task.stageKind !== "PLANNING" && task.stageKind !== "HUMAN_REVIEW")) {
    const reason = "Approval decisions are only available while WAITING in PLANNING or HUMAN_REVIEW.";
    approve = { allowed: false, reason };
    reject = { allowed: false, reason };
  } else if (detail?.questions !== undefined && hasPendingQuestion) {
    const reason = "Answer the pending planning question before deciding approval.";
    approve = { allowed: false, reason };
    reject = { allowed: false, reason };
  } else if (detail?.approvals !== undefined && !hasPendingApproval) {
    const reason = "No pending approval to decide.";
    approve = { allowed: false, reason };
    reject = { allowed: false, reason };
  } else {
    approve = { allowed: true };
    reject = { allowed: true };
  }

  let merge: ActionAvailability;
  if (task.stageKind !== "HUMAN_REVIEW" || task.status !== "WAITING") {
    merge = { allowed: false, reason: "Merge is only available while WAITING in HUMAN_REVIEW." };
  } else if (resolvedStage?.kind === "HUMAN_REVIEW" && !resolvedStage.allowMerge) {
    merge = { allowed: false, reason: "Merge is disabled for this Human Review stage." };
  } else if (detail?.approvals !== undefined && !hasPendingApproval) {
    merge = { allowed: false, reason: "No pending approval for merge." };
  } else {
    merge = { allowed: true };
  }

  return {
    start: startAvailability(task),
    retry: retryAvailability(task),
    retryWithNewBranch: retryWithNewBranchAvailability(task),
    stop: stopAvailability(task),
    pause: pauseAvailability(task, detail),
    resume: resumeAvailability(task, detail),
    steer: steerAvailability(task, detail),
    sendBack: sendBackAvailability(task, detail),
    answerQuestion,
    approve,
    reject,
    merge,
    delete: { allowed: true },
  };
}
