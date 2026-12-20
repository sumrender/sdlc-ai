import { and, desc, eq, notInArray } from "drizzle-orm";
import type { ProjectConfigV3, StageConfig } from "@sdlc-ai/shared";
import { requireReturnedRow } from "../../../db/returning.js";
import { approvals, questions, type TaskRow, tasks } from "../../../db/schema.js";
import type { ProjectRuntime } from "../../../integrations/project-registry.js";
import { setStatus, failTask, toQuestionDto } from "../../tasks.js";
import type { WorkflowContext } from "../context.js";
import type { StageHandler, AgentRunCompletion } from "../stage-handler.js";

/** Pipeline stage handler for `PLANNING` stages. */
export class PlanningStageHandler implements StageHandler<"PLANNING"> {
  constructor(private readonly ctx: WorkflowContext) {}

  readonly kind = "PLANNING" as const;

  async dispatch(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "PLANNING" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const planState = await orgDb.query(async (tx) => {
      const [pendingQ] = await tx
        .select()
        .from(questions)
        .where(
          and(
            eq(questions.taskId, task.id),
            eq(questions.stageId, stage.id),
            eq(questions.stageVisit, task.stageVisit),
            eq(questions.status, "PENDING"),
          ),
        )
        .limit(1);
      if (pendingQ) {
        await setStatus(task, "WAITING", { agent: "PLANNER" }, tx, this.ctx.deps.bus);
        return "waiting_q" as const;
      }

      const [latestAp] = await tx
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.taskId, task.id),
            eq(approvals.stageId, stage.id),
            eq(approvals.stageVisit, task.stageVisit),
          ),
        )
        .orderBy(desc(approvals.createdAt))
        .limit(1);
      if (latestAp?.status === "PENDING") {
        await setStatus(task, "WAITING", { approvalId: latestAp.id }, tx, this.ctx.deps.bus);
        return "waiting_ap" as const;
      }
      if (latestAp?.status === "APPROVED") {
        return "approved" as const;
      }
      return "launch" as const;
    });

    if (planState === "waiting_q" || planState === "waiting_ap") return;
    if (planState === "approved") {
      await this.ctx.peers.flow.advanceToNextStage(task, runtime, config);
      return;
    }

    await this.ctx.peers.launcher.launchAgentRun(task, runtime, config, stage, {
      runKind: "PLANNER",
      model: runtime.models.fast,
      reviewerId: null,
      componentId: null,
      allowedBranch: null,
    });
  }

  async onAgentRunCompleted(completion: AgentRunCompletion<"PLANNING">): Promise<void> {
    if (completion.runKind !== "PLANNER") return;
    const { task, runtime, config, stage, run, payload } = completion;
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const planner = payload.planner;
    const question = planner?.question;
    if (question && question.text.trim().length > 0) {
      const q = await orgDb.query(async (tx) => {
        const [insertedQ] = await tx
          .insert(questions)
          .values({
            orgId,
            taskId: task.id,
            stageId: stage.id,
            stageVisit: task.stageVisit,
            agentRunId: run.id,
            text: question.text.trim(),
            options: question.options ?? null,
            status: "PENDING",
          })
          .returning();
        return requireReturnedRow(insertedQ, "question insert");
      });
      await this.ctx.deps.bus.emit(
        task.id,
        "QUESTION_CREATED",
        { question: toQuestionDto(q) },
        scope,
      );
      await orgDb.query((tx) => setStatus(task, "WAITING", { agent: "PLANNER" }, tx, this.ctx.deps.bus));
      return;
    }

    const plan = planner?.plan;
    if (plan && plan.trim().length > 0) {
      const planResult = await orgDb.query(async (tx) => {
        const [updatedTask] = await tx
          .update(tasks)
          .set({ plan: plan.trim(), pendingFeedback: null, updatedAt: new Date() })
          .where(
            and(
              eq(tasks.orgId, orgId),
              eq(tasks.id, task.id),
              eq(tasks.stageId, task.stageId),
              eq(tasks.stageVisit, task.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning();
        if (!updatedTask) return null;
        if (!stage.requireApproval) return { updatedTask, approval: null };
        const [ap] = await tx
          .insert(approvals)
          .values({
            orgId,
            taskId: task.id,
            stageId: stage.id,
            stageVisit: task.stageVisit,
            status: "PENDING",
          })
          .returning();
        return { updatedTask, approval: requireReturnedRow(ap, "plan approval insert") };
      });
      if (!planResult) return;

      const approval = planResult.approval;
      if (approval) {
        await this.ctx.deps.bus.emit(
          task.id,
          "APPROVAL_REQUESTED",
          { approvalId: approval.id, stageId: stage.id, stageVisit: task.stageVisit },
          scope,
        );
        await orgDb.query((tx) =>
          setStatus(planResult.updatedTask, "WAITING", { approvalId: approval.id }, tx, this.ctx.deps.bus),
        );
        return;
      }
      await this.ctx.peers.flow.advanceToNextStage(planResult.updatedTask, runtime, config);
      return;
    }

    await orgDb.query((tx) =>
      failTask(
        task.id,
        "Planner completed without returning a plan or clarifying question",
        tx,
        this.ctx.deps.bus,
        { stageId: stage.id, stageVisit: task.stageVisit },
      ),
    );
    return;
  }
}
