import { and, desc, eq } from "drizzle-orm";
import type { ProjectConfigV3, StageConfig } from "@sdlc-ai/shared";
import { requireReturnedRow } from "../../../db/returning.js";
import { approvals, type TaskRow } from "../../../db/schema.js";
import type { ProjectRuntime } from "../../../integrations/project-registry.js";
import { setStatus } from "../../tasks.js";
import type { WorkflowContext } from "../context.js";
import type { StageHandler } from "../stage-handler.js";

/** Pipeline stage handler for `HUMAN_REVIEW` stages. */
export class HumanReviewStageHandler implements StageHandler<"HUMAN_REVIEW"> {
  constructor(private readonly ctx: WorkflowContext) {}

  readonly kind = "HUMAN_REVIEW" as const;

  async dispatch(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "HUMAN_REVIEW" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const { existing, approval } = await orgDb.query(async (tx) => {
      const [found] = await tx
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
      if (found) {
        return { existing: found, approval: found };
      }
      const [created] = await tx
        .insert(approvals)
        .values({
          orgId,
          taskId: task.id,
          stageId: stage.id,
          stageVisit: task.stageVisit,
          status: "PENDING",
        })
        .returning();
      return { existing: undefined, approval: requireReturnedRow(created, "approval insert") };
    });

    if (!existing) {
      await this.ctx.deps.bus.emit(
        task.id,
        "APPROVAL_REQUESTED",
        { approvalId: approval.id, stageId: stage.id, stageVisit: task.stageVisit },
        scope,
      );
    }

    if (approval.status === "PENDING") {
      await orgDb.query((tx) => setStatus(task, "WAITING", { approvalId: approval.id }, tx, this.ctx.deps.bus));
      if (!existing && config.preview?.enabled && config.preview.autoStartOnHumanReview && task.branchName) {
        void this.ctx.preview.startPreview(orgId, task.id).catch((err) => {
          console.warn(`[preview] auto-start skipped for task ${task.id}:`, err);
        });
      }
      return;
    }

    if (approval.status === "APPROVED") {
      await this.ctx.peers.humanReview.completeApprovedHumanReview(task, runtime, config, stage);
    }
  }
}
