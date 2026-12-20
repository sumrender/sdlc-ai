import { randomUUID } from "node:crypto";
import { and, asc, eq, notInArray } from "drizzle-orm";
import {
  affectedComponents,
  applicableReviewers,
  type ProjectConfigV3,
  type RunSpec,
  type StageConfig,
} from "@sdlc-ai/shared";
import { agentRuns, reviews, tasks, type TaskRow } from "../../../db/schema.js";
import { mintRunTokenForStage } from "../../../execution/run-tokens.js";
import type { ProjectRuntime } from "../../../integrations/project-registry.js";
import {
  acquireTaskLock,
  emitStageTransitionEvents,
  isActiveRun,
  nextAgentAttempt,
  nextStageVisit,
} from "../../tasks.js";
import { formatReviewRejectFeedback } from "../helpers.js";
import type { WorkflowContext } from "../context.js";
import type { StageHandler } from "../stage-handler.js";

/** Pipeline stage handler for `AGENT_REVIEW` stages. */
export class AgentReviewStageHandler implements StageHandler<"AGENT_REVIEW"> {
  constructor(private readonly ctx: WorkflowContext) {}

  readonly kind = "AGENT_REVIEW" as const;

  async dispatch(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "AGENT_REVIEW" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const changedFiles = await this.ctx.peers.launcher.resolveChangedFiles(task, runtime);
    const affected = affectedComponents(config, changedFiles);
    const reviewersToRun = applicableReviewers(
      config,
      affected.map((c) => c.id),
      stage.reviewerIds,
    );

    if (reviewersToRun.length === 0) {
      await this.ctx.deps.bus.emit(
        task.id,
        "STAGE_COMPLETED",
        {
          stageId: stage.id,
          stageKind: stage.kind,
          stageVisit: task.stageVisit,
          skipped: true,
          reason: "No applicable reviewers for changed files",
        },
        scope,
      );
      await this.ctx.peers.flow.advanceToNextStage(task, runtime, config);
      return;
    }

    // Pre-build prompts outside the transaction, then insert all reviewer agent_runs rows
    // atomically under acquireTaskLock so stop() cannot race and a fast-finishing
    // reviewer cannot observe an incomplete set of sibling runs.
    const promptsByReviewer = new Map<string, string | null>();
    for (const reviewer of reviewersToRun) {
      promptsByReviewer.set(
        reviewer.id,
        await this.ctx.peers.launcher.buildPromptForStage(task, config, stage, "REVIEWER", reviewer.id),
      );
    }

    const claimed = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id)))
        .for("update")
        .limit(1);
      if (
        !fresh ||
        fresh.status !== "RUNNING" ||
        fresh.stageId !== stage.id ||
        fresh.stageVisit !== task.stageVisit
      ) {
        return null;
      }

      let nextAttempt = await nextAgentAttempt(fresh.id, "REVIEWER", tx);
      const rows: Array<{ runId: string; reviewerId: string; attempt: number; prompt: string | null }> = [];
      const now = new Date();
      for (const reviewer of reviewersToRun) {
        const runId = randomUUID();
        const attempt = nextAttempt++;
        await tx.insert(agentRuns).values({
          id: runId,
          orgId,
          taskId: fresh.id,
          stageId: stage.id,
          stageVisit: fresh.stageVisit,
          agent: "REVIEWER",
          reviewerId: reviewer.id,
          componentId: null,
          status: "RUNNING",
          attempt,
          model: runtime.models.fast,
          startedAt: now,
        });
        rows.push({
          runId,
          reviewerId: reviewer.id,
          attempt,
          prompt: promptsByReviewer.get(reviewer.id) ?? null,
        });
      }
      return { fresh, rows };
    });

    if (!claimed) return;

    const prepared: Array<{
      runId: string;
      reviewerId: string;
      spec: RunSpec;
      runToken: string;
    }> = [];

    for (const item of claimed.rows) {
      const spec = this.ctx.peers.launcher.assembleRunSpec({
        runId: item.runId,
        runKind: "REVIEWER",
        task: claimed.fresh,
        runtime,
        config,
        stage,
        stageVisit: claimed.fresh.stageVisit,
        attempt: item.attempt,
        agentPrompt: item.prompt,
        reviewerId: item.reviewerId,
        verifyComponentId: null,
        model: runtime.models.fast,
      });
      this.ctx.state.activeRunSpecs.set(item.runId, spec);
      this.ctx.state.runOrgIds.set(item.runId, orgId);

      const runToken = mintRunTokenForStage(
        {
          runId: item.runId,
          orgId,
          taskId: claimed.fresh.id,
          projectId: claimed.fresh.projectId,
          stageId: stage.id,
          stageKind: stage.kind,
          runKind: "REVIEWER",
          allowedBranch: claimed.fresh.branchName,
        },
        this.ctx.deps.runTokenSecret,
      );

      await this.ctx.deps.bus.emit(
        claimed.fresh.id,
        "AGENT_RUN_STARTED",
        {
          agentRunId: item.runId,
          stageId: stage.id,
          stageVisit: claimed.fresh.stageVisit,
          agent: "REVIEWER",
          reviewerId: item.reviewerId,
          componentId: null,
          attempt: item.attempt,
          model: runtime.models.fast,
        },
        scope,
      );

      prepared.push({ runId: item.runId, reviewerId: item.reviewerId, spec, runToken });
    }

    for (const item of prepared) {
      await this.ctx.peers.launcher.launchExecution(item.runId, "agent", claimed.fresh, runtime, config, stage, item.spec, item.runToken);
    }
  }

  async evaluateAgentReviewSettlement(
    task: TaskRow,
    config: ProjectConfigV3,
    stage: StageConfig,
  ): Promise<void> {
    if (stage.kind !== "AGENT_REVIEW") return;

    type SettlementOutcome =
      | { kind: "noop" }
      | { kind: "paused"; fromTask: TaskRow }
      | { kind: "failed"; fromTask: TaskRow; updatedTask: TaskRow; error: string }
      | {
          kind: "completed";
          fromTask: TaskRow;
          updatedTask: TaskRow;
          targetStage: StageConfig | null;
          stageCompletedPayload: Record<string, unknown>;
        }
      | {
          kind: "rejected_to_dev";
          fromTask: TaskRow;
          updatedTask: TaskRow;
          devStage: Extract<StageConfig, { kind: "DEVELOPMENT" }>;
          rejectorCount: number;
        };

    const orgId = task.orgId;
    const scope = { orgId, projectId: task.projectId };
    const outcome: SettlementOutcome = await this.ctx.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await acquireTaskLock(tx, task.id);

      const [freshTask] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, task.id))
        .for("update")
        .limit(1);

      if (
        !freshTask ||
        freshTask.status === "FAILED" ||
        freshTask.status === "COMPLETED" ||
        freshTask.stageId !== stage.id ||
        freshTask.stageVisit !== task.stageVisit
      ) {
        return { kind: "noop" };
      }

      const allRunsInVisit = await tx
        .select()
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.taskId, freshTask.id),
            eq(agentRuns.stageId, stage.id),
            eq(agentRuns.stageVisit, freshTask.stageVisit),
            eq(agentRuns.agent, "REVIEWER"),
          ),
        );

      const runsInVisit = allRunsInVisit.filter((r) => r.status !== "CANCELLED");

      if (runsInVisit.some((r) => isActiveRun(r.status))) {
        const anyRunning = runsInVisit.some((r) => r.status === "QUEUED" || r.status === "RUNNING");
        const anyPaused = runsInVisit.some((r) => r.status === "PAUSED");
        if (!anyRunning && anyPaused && freshTask.status === "RUNNING") {
          await tx
            .update(tasks)
            .set({ status: "PAUSED", updatedAt: new Date() })
            .where(and(eq(tasks.id, freshTask.id), eq(tasks.status, "RUNNING")));
          return { kind: "paused", fromTask: freshTask };
        }
        return { kind: "noop" };
      }

      const failedRun = runsInVisit.find((r) => r.status === "FAILED" || r.status === "TIMED_OUT");
      if (failedRun) {
        const error = failedRun.error ?? `Reviewer ${failedRun.reviewerId ?? ""} ${failedRun.status}`;
        const now = new Date();
        const [updatedTask] = await tx
          .update(tasks)
          .set({ status: "FAILED", error, updatedAt: now })
          .where(
            and(
              eq(tasks.id, freshTask.id),
              eq(tasks.stageId, stage.id),
              eq(tasks.stageVisit, freshTask.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning();
        if (!updatedTask) return { kind: "noop" };
        return { kind: "failed", fromTask: freshTask, updatedTask, error };
      }

      const liveReviewerIds = new Set(runsInVisit.map((r) => r.reviewerId ?? ""));
      const cancelledUnreplaced = allRunsInVisit.find(
        (r) => r.status === "CANCELLED" && !liveReviewerIds.has(r.reviewerId ?? ""),
      );
      if (cancelledUnreplaced) {
        const error =
          cancelledUnreplaced.error ?? `Reviewer ${cancelledUnreplaced.reviewerId ?? ""} was cancelled`;
        const now = new Date();
        const [updatedTask] = await tx
          .update(tasks)
          .set({ status: "FAILED", error, updatedAt: now })
          .where(
            and(
              eq(tasks.id, freshTask.id),
              eq(tasks.stageId, stage.id),
              eq(tasks.stageVisit, freshTask.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning();
        if (!updatedTask) return { kind: "noop" };
        return { kind: "failed", fromTask: freshTask, updatedTask, error };
      }

      const visitReviews = await tx
        .select()
        .from(reviews)
        .where(
          and(
            eq(reviews.taskId, freshTask.id),
            eq(reviews.stageId, stage.id),
            eq(reviews.stageVisit, freshTask.stageVisit),
          ),
        )
        .orderBy(asc(reviews.createdAt));

      const rejected = visitReviews.filter((r) => r.verdict === "REJECT");

      if (rejected.length === 0 || stage.onReject === "human_review") {
        const currentIdx = config.pipeline.findIndex((s) => s.id === stage.id);
        let targetStage: StageConfig | null = null;
        if (rejected.length === 0) {
          targetStage = currentIdx !== -1 && currentIdx + 1 < config.pipeline.length ? config.pipeline[currentIdx + 1]! : null;
        } else {
          targetStage =
            config.pipeline.find((s, i) => i > currentIdx && s.kind === "HUMAN_REVIEW") ??
            (currentIdx !== -1 && currentIdx + 1 < config.pipeline.length ? config.pipeline[currentIdx + 1]! : null);
        }

        const now = new Date();
        const visit = targetStage ? await nextStageVisit(freshTask.id, targetStage.id, tx) : 1;
        const [updatedTask] = await tx
          .update(tasks)
          .set({
            stageId: targetStage ? targetStage.id : "DONE",
            stageKind: targetStage ? targetStage.kind : "DONE",
            stageVisit: visit,
            status: targetStage ? "RUNNING" : "COMPLETED",
            stageEnteredAt: now,
            error: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(tasks.id, freshTask.id),
              eq(tasks.stageId, stage.id),
              eq(tasks.stageVisit, freshTask.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning();
        if (!updatedTask) return { kind: "noop" };

        const stageCompletedPayload: Record<string, unknown> =
          rejected.length === 0
            ? { stageId: stage.id, stageKind: stage.kind, stageVisit: freshTask.stageVisit, verdict: "PASS" }
            : {
                stageId: stage.id,
                stageKind: stage.kind,
                stageVisit: freshTask.stageVisit,
                verdict: "REJECT",
                routedTo: "HUMAN_REVIEW",
              };

        return {
          kind: "completed",
          fromTask: freshTask,
          updatedTask,
          targetStage,
          stageCompletedPayload,
        };
      }

      if (stage.onReject === "reject_to_dev") {
        const devStage = this.ctx.peers.flow.findPrecedingDevelopmentStage(config.pipeline, stage.id);
        if (!devStage) {
          const error = "AGENT_REVIEW rejected but no earlier DEVELOPMENT stage exists";
          const now = new Date();
          const [updatedTask] = await tx
            .update(tasks)
            .set({ status: "FAILED", error, updatedAt: now })
            .where(
              and(
                eq(tasks.id, freshTask.id),
                eq(tasks.stageId, stage.id),
                eq(tasks.stageVisit, freshTask.stageVisit),
                notInArray(tasks.status, ["FAILED", "COMPLETED"]),
              ),
            )
            .returning();
          if (!updatedTask) return { kind: "noop" };
          return { kind: "failed", fromTask: freshTask, updatedTask, error };
        }

        const feedback = formatReviewRejectFeedback("Agent Review requested changes", rejected);
        const visit = await nextStageVisit(freshTask.id, devStage.id, tx);
        const prevCounts = freshTask.rejectCounts ?? {};
        const nextCounts = {
          ...prevCounts,
          [stage.id]: (prevCounts[stage.id] ?? 0) + 1,
        };
        const now = new Date();
        const [updatedTask] = await tx
          .update(tasks)
          .set({
            stageId: devStage.id,
            stageKind: devStage.kind,
            stageVisit: visit,
            status: "RUNNING",
            pendingFeedback: feedback,
            rejectCounts: nextCounts,
            stageEnteredAt: now,
            error: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(tasks.id, freshTask.id),
              eq(tasks.stageId, stage.id),
              eq(tasks.stageVisit, freshTask.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning();
        if (!updatedTask) return { kind: "noop" };
        return {
          kind: "rejected_to_dev",
          fromTask: freshTask,
          updatedTask,
          devStage,
          rejectorCount: rejected.length,
        };
      }

      // stage.onReject === "fail"
      const error = formatReviewRejectFeedback(`Agent Review "${stage.name}" rejected`, rejected);
      const now = new Date();
      const [updatedTask] = await tx
        .update(tasks)
        .set({ status: "FAILED", error, updatedAt: now })
        .where(
          and(
            eq(tasks.id, freshTask.id),
            eq(tasks.stageId, stage.id),
            eq(tasks.stageVisit, freshTask.stageVisit),
            notInArray(tasks.status, ["FAILED", "COMPLETED"]),
          ),
        )
        .returning();
      if (!updatedTask) return { kind: "noop" };
      return { kind: "failed", fromTask: freshTask, updatedTask, error };
    });

    if (outcome.kind === "noop") return;

    if (outcome.kind === "paused") {
      await this.ctx.deps.bus.emit(
        outcome.fromTask.id,
        "TASK_STATUS_CHANGED",
        {
          status: "PAUSED",
          from: outcome.fromTask.status,
          to: "PAUSED",
          stageId: stage.id,
          stageKind: stage.kind,
          stageVisit: outcome.fromTask.stageVisit,
        },
        scope,
      );
      return;
    }

    if (outcome.kind === "failed") {
      await this.ctx.peers.flow.emitTaskFailedEvents(outcome.fromTask, outcome.error);
      return;
    }

    const runtime = await this.ctx.deps.registry.forProject(orgId, outcome.updatedTask.projectId);

    if (outcome.kind === "completed") {
      await this.ctx.deps.bus.emit(
        outcome.fromTask.id,
        "STAGE_COMPLETED",
        outcome.stageCompletedPayload,
        scope,
      );
      await emitStageTransitionEvents(
        outcome.fromTask,
        {
          stageId: outcome.updatedTask.stageId,
          stageKind: outcome.updatedTask.stageKind as StageConfig["kind"] | "DONE",
          stageVisit: outcome.updatedTask.stageVisit,
          status: outcome.updatedTask.status,
        },
        this.ctx.deps.bus,
      );
      if (!outcome.targetStage) {
        await this.ctx.deps.bus.emit(
          outcome.fromTask.id,
          "TASK_STATUS_CHANGED",
          {
            status: "COMPLETED",
            from: outcome.fromTask.status,
            to: "COMPLETED",
            stageId: "DONE",
            stageKind: "DONE",
          },
          scope,
        );
        return;
      }
      await this.ctx.peers.flow.dispatchStage(outcome.updatedTask, runtime, config);
      return;
    }

    await this.ctx.deps.bus.emit(
      outcome.fromTask.id,
      "STAGE_REJECTED_TO_DEV",
      {
        fromStageId: stage.id,
        toStageId: outcome.devStage.id,
        stageVisit: outcome.fromTask.stageVisit,
        rejectorCount: outcome.rejectorCount,
      },
      scope,
    );
    await emitStageTransitionEvents(
      outcome.fromTask,
      {
        stageId: outcome.devStage.id,
        stageKind: "DEVELOPMENT",
        stageVisit: outcome.updatedTask.stageVisit,
        status: "RUNNING",
      },
      this.ctx.deps.bus,
    );
    await this.ctx.peers.flow.dispatchStage(outcome.updatedTask, runtime, config);
  }
}
