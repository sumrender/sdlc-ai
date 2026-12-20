import { and, desc, eq, notInArray } from "drizzle-orm";
import type {
  DecideReviewInput,
  Finding,
  HumanReviewInput,
  ProjectConfigV3,
  SendReviewBackInput,
  StageConfig,
  UpdateReviewInput,
  Verdict,
} from "@sdlc-ai/shared";
import { requireReturnedRow } from "../../db/returning.js";
import { approvals, questions, reviews, tasks, type ReviewRow, type TaskRow } from "../../db/schema.js";
import type { DbExecutor } from "../../db/tenant.js";
import { HttpError, errorMessage } from "../../errors.js";
import type { ProjectRuntime } from "../../integrations/project-registry.js";
import {
  acquireTaskLock,
  emitStageTransitionEvents,
  failTask,
  isUuid,
  nextStageVisit,
  parseSnapshotConfig,
  requireTask,
  reviewsForLatestReviewCycle,
  setStatus,
  syncTaskReposAfter,
} from "../tasks.js";
import { formatReviewRejectFeedback } from "./helpers.js";
import type { WorkflowContext } from "./context.js";

/** Human-in-the-loop decisions: questions, approvals, review findings and the approved-merge path. */
export class HumanReviewService {
  constructor(private readonly ctx: WorkflowContext) {}

  async answerQuestion(orgId: string, taskId: string, questionId: string, answer: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (!isUuid(questionId)) throw new HttpError(404, "Question not found");

    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const claimed = await this.ctx.peers.capacity.capacityTransaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const now = new Date();
      const [prevTask] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!prevTask) throw new HttpError(404, "Task not found");

      const [existingQ] = await tx
        .select()
        .from(questions)
        .where(and(eq(questions.id, questionId), eq(questions.taskId, taskId)))
        .for("update")
        .limit(1);
      if (!existingQ) throw new HttpError(404, "Question not found");
      if (existingQ.status !== "PENDING") throw new HttpError(409, "Question already answered");

      if (
        prevTask.status !== "WAITING" ||
        prevTask.stageId !== existingQ.stageId ||
        prevTask.stageVisit !== existingQ.stageVisit
      ) {
        throw new HttpError(
          409,
          `Task is not WAITING on question stage ${existingQ.stageId} (currently ${prevTask.stageId} · ${prevTask.status}).`,
        );
      }
      // Answering resumes the planner, so the Task takes an execution slot again.
      await this.ctx.peers.capacity.assertCapacityForResume(tx, prevTask, prevTask.stageKind);

      const [answered] = await tx
        .update(questions)
        .set({ status: "ANSWERED", answer, answeredAt: now })
        .where(and(eq(questions.id, questionId), eq(questions.taskId, taskId), eq(questions.status, "PENDING")))
        .returning();
      if (!answered) throw new HttpError(409, "Question already answered");

      const [updatedTask] = await tx
        .update(tasks)
        .set({ status: "RUNNING", updatedAt: now })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.status, "WAITING"),
            eq(tasks.stageId, answered.stageId),
            eq(tasks.stageVisit, answered.stageVisit),
          ),
        )
        .returning();
      if (!updatedTask) throw new HttpError(409, "Task state changed concurrently.");

      return { prevTask, updatedTask };
    });

    const scope = { orgId, projectId: claimed.prevTask.projectId };
    this.ctx.deps.bus.bindTaskScope(taskId, orgId, claimed.prevTask.projectId);
    await this.ctx.deps.bus.emit(taskId, "QUESTION_ANSWERED", { questionId, answer }, scope);

    if (claimed.updatedTask) {
      const resumed = claimed.updatedTask;
      await this.ctx.deps.bus.emit(
        taskId,
        "TASK_STATUS_CHANGED",
        {
          status: "RUNNING",
          from: claimed.prevTask.status,
          to: "RUNNING",
          stageId: resumed.stageId,
          stageKind: resumed.stageKind,
          stageVisit: resumed.stageVisit,
          agent: "PLANNER",
        },
        scope,
      );
      await this.ctx.withTaskChain(taskId, () => this.ctx.peers.flow.dispatchStageOrFail(resumed));
    }
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
  }

  async humanReviewAction(orgId: string, taskId: string, input: HumanReviewInput): Promise<TaskRow> {
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const approval = await orgDb.query(async (tx) => {
      const task = await requireTask(orgId, taskId, tx, this.ctx.deps.bus);
      if (task.stageKind !== "HUMAN_REVIEW" || task.status !== "WAITING") {
        throw new HttpError(409, `Task is not WAITING in HUMAN_REVIEW (currently ${task.stageId} · ${task.status}).`);
      }
      const [found] = await tx
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.taskId, taskId),
            eq(approvals.stageId, task.stageId),
            eq(approvals.stageVisit, task.stageVisit),
            eq(approvals.status, "PENDING"),
          ),
        )
        .orderBy(desc(approvals.createdAt))
        .limit(1);
      return found;
    });

    if (!approval) {
      throw new HttpError(409, "No pending approval found for the current stage.");
    }
    return this.decideApproval(orgId, taskId, approval.id, input);
  }

  async decideApproval(orgId: string, taskId: string, approvalId: string, input: HumanReviewInput): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (!isUuid(approvalId)) throw new HttpError(404, "Approval not found");

    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const preTask = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
    const runtime = await this.ctx.deps.registry.forProject(orgId, preTask.projectId);
    const feedback = input.decision === "REJECTED" ? input.feedback : null;

    const claimed = await this.ctx.peers.capacity.capacityTransaction(async (tx) => {
      await acquireTaskLock(tx, taskId);

      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!task) throw new HttpError(404, "Task not found");

      const [approval] = await tx
        .select()
        .from(approvals)
        .where(and(eq(approvals.id, approvalId), eq(approvals.taskId, taskId)))
        .for("update")
        .limit(1);
      if (!approval) throw new HttpError(404, "Approval not found");
      if (approval.status !== "PENDING") throw new HttpError(409, "Approval already decided");

      if (
        task.status !== "WAITING" ||
        task.stageId !== approval.stageId ||
        task.stageVisit !== approval.stageVisit
      ) {
        throw new HttpError(
          409,
          `Task is no longer WAITING on approval stage ${approval.stageId} (currently ${task.stageId} · ${task.status}).`,
        );
      }

      const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
      const stage = config.pipeline.find((s) => s.id === task.stageId);
      if (!stage) throw new HttpError(409, `Current stage "${task.stageId}" missing from pipeline`);
      if (stage.kind !== "PLANNING" && stage.kind !== "HUMAN_REVIEW") {
        throw new HttpError(409, `Approvals cannot be decided in stage kind ${stage.kind}`);
      }

      let devStage: Extract<StageConfig, { kind: "DEVELOPMENT" }> | null = null;
      let combinedFeedback: string | null = feedback;
      if (stage.kind === "HUMAN_REVIEW" && input.decision === "REJECTED") {
        devStage = this.ctx.peers.flow.findPrecedingDevelopmentStage(config.pipeline, stage.id);
        if (!devStage) {
          throw new HttpError(409, "Pipeline has no earlier DEVELOPMENT stage to reject back to.");
        }
        const cycleReviews = await reviewsForLatestReviewCycle(taskId, tx);
        combinedFeedback = formatReviewRejectFeedback(feedback ?? "", cycleReviews);
      }

      // Every decision except approving a HUMAN_REVIEW puts an agent back to work (next stage, a
      // re-plan, or DEVELOPMENT), so it must fit under the caps. Approving a HUMAN_REVIEW only merges
      // the PR and needs no execution slot.
      if (!(stage.kind === "HUMAN_REVIEW" && input.decision === "APPROVED")) {
        await this.ctx.peers.capacity.assertCapacityForResume(tx, task, devStage?.kind ?? stage.kind);
      }

      const now = new Date();
      const [decided] = await tx
        .update(approvals)
        .set({ status: input.decision, feedback, decidedAt: now })
        .where(and(eq(approvals.id, approvalId), eq(approvals.status, "PENDING")))
        .returning();
      if (!decided) throw new HttpError(409, "Approval already decided");

      // Atomically claim task transition out of WAITING inside the same transaction.
      if (stage.kind === "PLANNING") {
        if (input.decision === "APPROVED") {
          const [runningTask] = await tx
            .update(tasks)
            .set({ status: "RUNNING", updatedAt: now })
            .where(and(eq(tasks.id, taskId), eq(tasks.status, "WAITING"), eq(tasks.stageId, stage.id), eq(tasks.stageVisit, task.stageVisit)))
            .returning();
          if (!runningTask) throw new HttpError(409, "Task state changed concurrently.");
          return { mode: "planning_approved" as const, prevTask: task, updatedTask: runningTask, stage, config };
        }
        const visit = await nextStageVisit(taskId, stage.id, tx);
        const [requeued] = await tx
          .update(tasks)
          .set({
            stageId: stage.id,
            stageKind: stage.kind,
            stageVisit: visit,
            status: "RUNNING",
            pendingFeedback: feedback,
            stageEnteredAt: now,
            error: null,
            updatedAt: now,
          })
          .where(and(eq(tasks.id, taskId), eq(tasks.status, "WAITING"), eq(tasks.stageId, stage.id), eq(tasks.stageVisit, task.stageVisit)))
          .returning();
        if (!requeued) throw new HttpError(409, "Task state changed concurrently.");
        return { mode: "planning_rejected" as const, prevTask: task, updatedTask: requeued, stage, config };
      }

      // HUMAN_REVIEW
      if (input.decision === "REJECTED") {
        const targetDev = devStage;
        if (!targetDev) throw new HttpError(409, "Pipeline has no earlier DEVELOPMENT stage to reject back to.");
        const visit = await nextStageVisit(taskId, targetDev.id, tx);
        const [requeued] = await tx
          .update(tasks)
          .set({
            stageId: targetDev.id,
            stageKind: targetDev.kind,
            stageVisit: visit,
            status: "RUNNING",
            pendingFeedback: combinedFeedback,
            stageEnteredAt: now,
            error: null,
            updatedAt: now,
          })
          .where(and(eq(tasks.id, taskId), eq(tasks.status, "WAITING"), eq(tasks.stageId, stage.id), eq(tasks.stageVisit, task.stageVisit)))
          .returning();
        if (!requeued) throw new HttpError(409, "Task state changed concurrently.");
        return { mode: "human_rejected" as const, prevTask: task, updatedTask: requeued, stage, config };
      }

      const [runningTask] = await tx
        .update(tasks)
        .set({ status: "RUNNING", updatedAt: now })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "WAITING"), eq(tasks.stageId, stage.id), eq(tasks.stageVisit, task.stageVisit)))
        .returning();
      if (!runningTask) throw new HttpError(409, "Task state changed concurrently.");
      return { mode: "human_approved" as const, prevTask: task, updatedTask: runningTask, stage, config };
    });

    const scope = { orgId, projectId: claimed.prevTask.projectId };
    await this.ctx.deps.bus.emit(
      taskId,
      "APPROVAL_DECIDED",
      { approvalId, decision: input.decision, feedback },
      scope,
    );

    if (claimed.mode === "planning_approved") {
      await this.ctx.deps.bus.emit(
        taskId,
        "TASK_STATUS_CHANGED",
        {
          status: "RUNNING",
          from: claimed.prevTask.status,
          to: "RUNNING",
          stageId: claimed.prevTask.stageId,
          stageKind: claimed.prevTask.stageKind,
          stageVisit: claimed.prevTask.stageVisit,
        },
        scope,
      );
      await this.ctx.withTaskChain(taskId, () =>
        this.ctx.peers.flow.advanceToNextStage(claimed.updatedTask, runtime, claimed.config),
      );
      return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
    }

    if (claimed.mode === "planning_rejected" || claimed.mode === "human_rejected") {
      if (claimed.mode === "human_rejected") {
        await this.ctx.preview.stopPreview(orgId, taskId, "Changes requested in Human Review").catch(() => undefined);
      }
      await emitStageTransitionEvents(
        claimed.prevTask,
        {
          stageId: claimed.updatedTask.stageId,
          stageKind: claimed.updatedTask.stageKind as StageConfig["kind"],
          stageVisit: claimed.updatedTask.stageVisit,
          status: "RUNNING",
        },
        this.ctx.deps.bus,
      );
      await this.ctx.withTaskChain(taskId, () =>
        this.ctx.peers.flow.dispatchStageOrFail(claimed.updatedTask, runtime, claimed.config),
      );
      return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
    }

    const humanStage = claimed.stage as Extract<StageConfig, { kind: "HUMAN_REVIEW" }>;
    await this.ctx.deps.bus.emit(
      taskId,
      "TASK_STATUS_CHANGED",
      {
        status: "RUNNING",
        from: claimed.prevTask.status,
        to: "RUNNING",
        stageId: claimed.prevTask.stageId,
        stageKind: claimed.prevTask.stageKind,
        stageVisit: claimed.prevTask.stageVisit,
        merging: humanStage.allowMerge,
      },
      scope,
    );
    await this.ctx.withTaskChain(taskId, () =>
      this.completeApprovedHumanReview(claimed.updatedTask, runtime, claimed.config, humanStage),
    );
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
  }

  async completeApprovedHumanReview(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "HUMAN_REVIEW" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    await this.ctx.preview.stopPreview(orgId, task.id, "Approved in Human Review").catch(() => undefined);
    let activeTask = await orgDb.query((tx) =>
      setStatus(task, "RUNNING", { merging: stage.allowMerge }, tx, this.ctx.deps.bus),
    );

    if (stage.allowMerge && !activeTask.mergedCommitSha) {
      if (!activeTask.pullRequestNumber || !activeTask.branchName) {
        await orgDb.query((tx) =>
          failTask(
            activeTask.id,
            "Approved Task has no pull request to merge",
            tx,
            this.ctx.deps.bus,
            { stageId: stage.id, stageVisit: activeTask.stageVisit },
          ),
        );
        return;
      }

      const pullNumber = activeTask.pullRequestNumber;
      const branchName = activeTask.branchName;
      try {
        // Inside the try: a failing token mint must fail the Task (retryable), not strand it RUNNING.
        const token = await this.ctx.peers.launcher.requireVcsToken(runtime);
        const taskRepo = this.ctx.peers.launcher.repoForTask(activeTask, runtime);
        const prInput = { owner: taskRepo.owner, repo: taskRepo.repo, pullNumber };
        const changedFiles = await runtime.vcs.getPullRequestFiles(prInput, token).catch(() => [] as string[]);

        const { sha, alreadyMerged } = await this.mergeOrAdoptPr(runtime, taskRepo, pullNumber, activeTask.title, token);

        await runtime.vcs
          .deleteBranch({ owner: taskRepo.owner, repo: taskRepo.repo, branch: branchName }, token)
          .catch(() => undefined);

        const [mergedTask] = await orgDb.query((tx) =>
          syncTaskReposAfter(
            tx,
            tx
              .update(tasks)
              .set({ mergedCommitSha: sha, updatedAt: new Date() })
              .where(
                and(
                  eq(tasks.orgId, orgId),
                  eq(tasks.id, activeTask.id),
                  eq(tasks.stageId, stage.id),
                  eq(tasks.stageVisit, activeTask.stageVisit),
                  notInArray(tasks.status, ["FAILED", "COMPLETED"]),
                ),
              )
              .returning(),
          ),
        );
        if (!mergedTask) return;
        activeTask = mergedTask;

        await this.ctx.deps.bus.emit(
          activeTask.id,
          "MERGED",
          { sha, pullRequestNumber: activeTask.pullRequestNumber, changedFiles, alreadyMerged },
          scope,
        );
      } catch (err) {
        await orgDb.query((tx) =>
          failTask(
            activeTask.id,
            `Failed to merge PR: ${errorMessage(err)}`,
            tx,
            this.ctx.deps.bus,
            { stageId: stage.id, stageVisit: activeTask.stageVisit },
          ),
        );
        return;
      }
    }

    await this.ctx.peers.flow.advanceToNextStage(activeTask, runtime, config);
  }

  /**
   * Idempotent merge. A previous attempt may have merged the PR without `mergedCommitSha` being
   * persisted (process death, Stop, or a failed write in between), so the PR state is read first and an
   * already-merged PR is adopted instead of merged again. A merge the provider refuses because the PR
   * turned out to be merged meanwhile is adopted the same way.
   */
  private async mergeOrAdoptPr(
    runtime: ProjectRuntime,
    repo: { owner: string; repo: string; defaultBranch: string },
    pullNumber: number,
    commitTitle: string,
    token: string,
  ): Promise<{ sha: string; alreadyMerged: boolean }> {
    const prInput = { owner: repo.owner, repo: repo.repo, pullNumber };
    const adopt = async (mergeCommitSha: string | null | undefined): Promise<{ sha: string; alreadyMerged: boolean }> => ({
      // A provider that reports "merged" without the merge commit leaves the default-branch head as
      // the closest known commit that contains the change.
      sha: mergeCommitSha || (await runtime.vcs.getDefaultBranchSha(repo, token)),
      alreadyMerged: true,
    });

    // An unreadable PR is not proof of anything: fall through to the merge, which the provider refuses
    // for a PR that is already merged.
    const before = await runtime.vcs.getPullRequest(prInput, token).catch(() => null);
    if (before?.merged) return adopt(before.mergeCommitSha);

    try {
      const { sha } = await runtime.vcs.mergePr({ ...prInput, commitTitle, mergeMethod: "squash" }, token);
      return { sha, alreadyMerged: false };
    } catch (err) {
      const after = await runtime.vcs.getPullRequest(prInput, token).catch(() => null);
      if (after?.merged) return adopt(after.mergeCommitSha);
      throw err;
    }
  }

  async decideReview(orgId: string, taskId: string, reviewId: string, input: DecideReviewInput): Promise<TaskRow> {
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const comment = input.comment.trim();
    if (input.decision === "REJECTED" && !comment) {
      throw new HttpError(400, "A comment is required when marking a review invalid.");
    }
    const { task, review } = await orgDb.query(async (tx) => {
      const t = await requireTask(orgId, taskId, tx, this.ctx.deps.bus);
      const r = await this.requireReview(orgId, taskId, reviewId, tx);
      await tx
        .update(reviews)
        .set({ humanDecision: input.decision, humanComment: comment || null, humanDecidedAt: new Date() })
        .where(eq(reviews.id, r.id));
      return { task: t, review: r };
    });
    await this.ctx.deps.bus.emit(
      taskId,
      input.decision === "ACCEPTED" ? "REVIEW_ACCEPTED" : "REVIEW_REJECTED",
      {
        reviewId: review.id,
        reviewerId: review.reviewerId,
        decision: input.decision,
        comment: comment || null,
      },
      { orgId, projectId: task.projectId },
    );
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
  }

  async updateReview(orgId: string, taskId: string, reviewId: string, input: UpdateReviewInput): Promise<TaskRow> {
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const { task, review, patch } = await orgDb.query(async (tx) => {
      const t = await requireTask(orgId, taskId, tx, this.ctx.deps.bus);
      const r = await this.requireReview(orgId, taskId, reviewId, tx);
      const nextPatch: Partial<typeof reviews.$inferInsert> = {};
      if (input.verdict !== undefined) nextPatch.verdict = input.verdict as Verdict;
      if (input.findings !== undefined) nextPatch.findings = input.findings as Finding[];
      if (!r.humanEdited) {
        nextPatch.originalVerdict = r.verdict;
        nextPatch.originalFindings = r.findings;
      }
      nextPatch.humanEdited = true;
      await tx.update(reviews).set(nextPatch).where(eq(reviews.id, r.id));
      return { task: t, review: r, patch: nextPatch };
    });
    await this.ctx.deps.bus.emit(
      taskId,
      "REVIEW_EDITED",
      {
        reviewId: review.id,
        reviewerId: review.reviewerId,
        verdict: patch.verdict ?? review.verdict,
        findingCount: (patch.findings ?? review.findings).length,
      },
      { orgId, projectId: task.projectId },
    );
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
  }

  async sendReviewBackToDeveloper(
    orgId: string,
    taskId: string,
    reviewId: string,
    input: SendReviewBackInput,
  ): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    if (!isUuid(reviewId)) throw new HttpError(404, "Review not found");

    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const preTask = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
    const runtime = await this.ctx.deps.registry.forProject(orgId, preTask.projectId);

    const claimed = await this.ctx.peers.capacity.capacityTransaction(async (tx) => {
      await acquireTaskLock(tx, taskId);

      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!task) throw new HttpError(404, "Task not found");
      const [review] = await tx
        .select()
        .from(reviews)
        .where(and(eq(reviews.id, reviewId), eq(reviews.taskId, taskId)))
        .limit(1);
      if (!review) throw new HttpError(404, "Review not found");

      if (task.stageKind !== "HUMAN_REVIEW" || task.status !== "WAITING") {
        throw new HttpError(409, "Send back is only available while the Task awaits your decision in HUMAN REVIEW.");
      }

      const [approval] = await tx
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.taskId, taskId),
            eq(approvals.stageId, task.stageId),
            eq(approvals.stageVisit, task.stageVisit),
            eq(approvals.status, "PENDING"),
          ),
        )
        .orderBy(desc(approvals.createdAt))
        .limit(1);

      if (!approval) {
        throw new HttpError(409, "Send back needs a PENDING Approval.");
      }

      const cycleReviews = await reviewsForLatestReviewCycle(taskId, tx);
      const latestForReviewer = cycleReviews
        .filter((r) => r.reviewerId === review.reviewerId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
      if (!latestForReviewer || latestForReviewer.id !== review.id) {
        throw new HttpError(409, "That Review was superseded by a newer one.");
      }

      const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
      const devStage = this.ctx.peers.flow.findPrecedingDevelopmentStage(config.pipeline, task.stageId);
      if (!devStage) {
        throw new HttpError(409, "Pipeline has no earlier DEVELOPMENT stage to send back to.");
      }
      await this.ctx.peers.capacity.assertCapacityForResume(tx, task, devStage.kind);

      let effective: ReviewRow = review;
      let reviewEdited = false;
      if (input.verdict !== undefined || input.findings !== undefined) {
        const patch: Partial<typeof reviews.$inferInsert> = { humanEdited: true };
        if (!review.humanEdited) {
          patch.originalVerdict = review.verdict;
          patch.originalFindings = review.findings;
        }
        if (input.verdict !== undefined) patch.verdict = input.verdict as Verdict;
        if (input.findings !== undefined) patch.findings = input.findings as Finding[];
        const [updated] = await tx.update(reviews).set(patch).where(eq(reviews.id, review.id)).returning();
        effective = requireReturnedRow(updated, "review edit");
        reviewEdited = true;
      }

      const comment = input.comment.trim();
      const feedback = formatReviewRejectFeedback(comment, [effective]);
      const approvalFeedback = `[${effective.reviewerId}]${comment ? ` ${comment}` : " — sent back to Development."}`;
      const now = new Date();

      const [decided] = await tx
        .update(approvals)
        .set({ status: "REJECTED", feedback: approvalFeedback, decidedAt: now })
        .where(and(eq(approvals.id, approval.id), eq(approvals.status, "PENDING")))
        .returning();
      if (!decided) throw new HttpError(409, "Send back needs a PENDING Approval.");

      const visit = await nextStageVisit(taskId, devStage.id, tx);
      const [updatedTask] = await tx
        .update(tasks)
        .set({
          stageId: devStage.id,
          stageKind: devStage.kind,
          stageVisit: visit,
          status: "RUNNING",
          pendingFeedback: feedback,
          stageEnteredAt: now,
          error: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.status, "WAITING"),
            eq(tasks.stageId, task.stageId),
            eq(tasks.stageVisit, task.stageVisit),
          ),
        )
        .returning();
      if (!updatedTask) throw new HttpError(409, "Task state changed concurrently.");

      return {
        prevTask: task,
        updatedTask,
        effective,
        reviewEdited,
        approvalId: approval.id,
        approvalFeedback,
        config,
      };
    });

    const scope = { orgId, projectId: claimed.prevTask.projectId };
    if (claimed.reviewEdited) {
      await this.ctx.deps.bus.emit(
        taskId,
        "REVIEW_EDITED",
        {
          reviewId: claimed.effective.id,
          reviewerId: claimed.effective.reviewerId,
          verdict: claimed.effective.verdict,
          findingCount: claimed.effective.findings.length,
        },
        scope,
      );
    }

    await this.ctx.deps.bus.emit(
      taskId,
      "APPROVAL_DECIDED",
      { approvalId: claimed.approvalId, decision: "REJECTED", feedback: claimed.approvalFeedback },
      scope,
    );
    await this.ctx.deps.bus.emit(
      taskId,
      "REVIEW_SENT_BACK",
      { reviewId: claimed.effective.id, reviewerId: claimed.effective.reviewerId, approvalId: claimed.approvalId },
      scope,
    );
    await emitStageTransitionEvents(
      claimed.prevTask,
      {
        stageId: claimed.updatedTask.stageId,
        stageKind: "DEVELOPMENT",
        stageVisit: claimed.updatedTask.stageVisit,
        status: "RUNNING",
      },
      this.ctx.deps.bus,
    );
    await this.ctx.preview.stopPreview(orgId, taskId, "Review sent back to Development").catch(() => undefined);

    await this.ctx.withTaskChain(taskId, () =>
      this.ctx.peers.flow.dispatchStageOrFail(claimed.updatedTask, runtime, claimed.config),
    );
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
  }

  private async requireReview(
    _orgId: string,
    taskId: string,
    reviewId: string,
    database: DbExecutor,
  ): Promise<ReviewRow> {
    if (!isUuid(reviewId)) throw new HttpError(404, "Review not found");
    const [review] = await database
      .select()
      .from(reviews)
      .where(and(eq(reviews.id, reviewId), eq(reviews.taskId, taskId)))
      .limit(1);
    if (!review) throw new HttpError(404, "Review not found");
    return review;
  }
}
