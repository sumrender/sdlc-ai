import { and, eq, inArray } from "drizzle-orm";
import type { ProjectConfigV3, StageConfig } from "@sdlc-ai/shared";
import { taskPreviews, tasks, type TaskRow } from "../../db/schema.js";
import type { DbTx } from "../../db/tenant.js";
import { errorMessage } from "../../errors.js";
import type { ProjectRuntime } from "../../integrations/project-registry.js";
import {
  acquireTaskLock,
  emitStageTransitionEvents,
  failTask,
  nextStageVisit,
  parseSnapshotConfig,
  transitionStageInTx,
} from "../tasks.js";
import type { WorkflowContext } from "./context.js";
import { dispatchToStageHandler } from "./stage-handler.js";

/** Stage transitions: advancing, jumping back to development, and dispatching a stage through the `StageHandlerRegistry`. */
export class StageFlow {
  constructor(private readonly ctx: WorkflowContext) {}

  async emitTaskFailedEvents(fromTask: TaskRow, error: string): Promise<void> {
    const scope = { orgId: fromTask.orgId, projectId: fromTask.projectId };
    await this.ctx.deps.bus.emit(
      fromTask.id,
      "TASK_STATUS_CHANGED",
      {
        status: "FAILED",
        from: fromTask.status,
        to: "FAILED",
        stageId: fromTask.stageId,
        stageKind: fromTask.stageKind,
        stageVisit: fromTask.stageVisit,
      },
      scope,
    );
    await this.ctx.deps.bus.emit(
      fromTask.id,
      "TASK_FAILED",
      {
        stageId: fromTask.stageId,
        stageKind: fromTask.stageKind,
        stageVisit: fromTask.stageVisit,
        error,
      },
      scope,
    );
  }

  async handleRejectToDevOrFail(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "VERIFY_COMPONENT" | "COMMAND_GATE" | "GITHUB_CHECKS" }>,
    feedback: string,
  ): Promise<void> {
    const scope = { orgId: task.orgId, projectId: task.projectId };
    const usedLoops = task.rejectCounts?.[stage.id] ?? 0;
    if (stage.onFailure === "reject_to_dev" && usedLoops < stage.maxRejectLoops) {
      const devStage = this.findPrecedingDevelopmentStage(config.pipeline, stage.id);
      if (devStage) {
        const transitioned = await this.jumpToStage(task, runtime, config, devStage, {
          pendingFeedback: feedback,
          incrementRejectForStageId: stage.id,
          beforeDispatch: async () => {
            await this.ctx.deps.bus.emit(
              task.id,
              "STAGE_REJECTED_TO_DEV",
              {
                fromStageId: stage.id,
                toStageId: devStage.id,
                loop: usedLoops + 1,
                maxRejectLoops: stage.maxRejectLoops,
              },
              scope,
            );
          },
        });
        if (transitioned) return;
      }
    }

    await this.ctx.deps.dbScope.forOrg(task.orgId).query((tx) =>
      failTask(task.id, feedback, tx, this.ctx.deps.bus, {
        stageId: stage.id,
        stageVisit: task.stageVisit,
      }),
    );
  }

  findPrecedingDevelopmentStage(
    pipeline: readonly StageConfig[],
    currentStageId: string,
  ): Extract<StageConfig, { kind: "DEVELOPMENT" }> | null {
    const currentIdx = pipeline.findIndex((s) => s.id === currentStageId);
    const limit = currentIdx === -1 ? pipeline.length : currentIdx;
    for (let i = limit - 1; i >= 0; i -= 1) {
      const s = pipeline[i];
      if (s?.kind === "DEVELOPMENT") return s;
    }
    return null;
  }

  async advanceToNextStage(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const idx = config.pipeline.findIndex((s) => s.id === task.stageId);
    if (idx === -1) {
      await orgDb.query((tx) =>
        failTask(task.id, `Stage "${task.stageId}" not found in pipeline`, tx, this.ctx.deps.bus, {
          stageId: task.stageId,
          stageVisit: task.stageVisit,
        }),
      );
      return;
    }

    if (idx + 1 >= config.pipeline.length) {
      const claimed = await orgDb.transaction(async (tx) => {
        await acquireTaskLock(tx, task.id);
        const [fresh] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id)))
          .for("update")
          .limit(1);
        if (!fresh) return null;
        if (fresh.stageId !== task.stageId || fresh.stageVisit !== task.stageVisit) return null;
        if (fresh.status === "FAILED" || fresh.status === "COMPLETED") return null;
        const updated = await transitionStageInTx(
          fresh,
          { stageId: "DONE", stageKind: "DONE", stageVisit: 1, status: "COMPLETED" },
          {},
          tx,
        );
        return updated ? { prev: fresh, updated } : null;
      });
      if (!claimed) return;
      await emitStageTransitionEvents(
        claimed.prev,
        { stageId: "DONE", stageKind: "DONE", stageVisit: 1, status: "COMPLETED" },
        this.ctx.deps.bus,
      );
      await this.ctx.deps.bus.emit(
        task.id,
        "TASK_STATUS_CHANGED",
        { status: "COMPLETED", from: claimed.prev.status, to: "COMPLETED", stageId: "DONE", stageKind: "DONE" },
        scope,
      );
      const hasMainPreview = await orgDb.query((tx) =>
        tx
          .select({ id: taskPreviews.id })
          .from(taskPreviews)
          .where(
            and(
              eq(taskPreviews.taskId, task.id),
              eq(taskPreviews.isMain, true),
              inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
            ),
          )
          .limit(1)
          .then((rows) => rows.length > 0),
      );
      if (!hasMainPreview) {
        await this.ctx.sandboxManager.stopSandboxForTask(orgId, task.id, "Task completed", { saveHandoff: false }).catch(() => undefined);
      }
      return;
    }

    const nextStage = config.pipeline[idx + 1];
    if (!nextStage) throw new Error(`Stage ${task.stageId} has no successor in the pipeline`);
    await this.jumpToStage(task, runtime, config, nextStage);
  }

  async jumpToStage(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    targetStage: StageConfig,
    options?: {
      pendingFeedback?: string | null;
      incrementRejectForStageId?: string;
      allowFromFailed?: boolean;
      /** Operator-initiated jumps out of a non-counted state must pass the concurrency caps. */
      enforceCapacity?: boolean;
      beforeDispatch?: () => Promise<void>;
    },
  ): Promise<boolean> {
    const orgId = task.orgId;
    const runClaim = <T>(fn: (tx: DbTx) => Promise<T>): Promise<T> =>
      options?.enforceCapacity ? this.ctx.peers.capacity.capacityTransaction(fn) : this.ctx.deps.dbScope.forOrg(orgId).transaction(fn);
    const claimed = await runClaim(async (tx) => {
      await acquireTaskLock(tx, task.id);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id)))
        .for("update")
        .limit(1);
      if (!fresh) return null;
      if (fresh.stageId !== task.stageId || fresh.stageVisit !== task.stageVisit) return null;
      if (!options?.allowFromFailed && (fresh.status === "FAILED" || fresh.status === "COMPLETED")) {
        return null;
      }
      if (options?.allowFromFailed && fresh.status !== "FAILED") {
        return null;
      }
      if (options?.enforceCapacity) {
        await this.ctx.peers.capacity.assertCapacityForResume(tx, fresh, targetStage.kind);
      }

      const visit = await nextStageVisit(fresh.id, targetStage.id, tx);
      const extraPatch: Partial<typeof tasks.$inferInsert> = {};
      if (options?.pendingFeedback !== undefined) {
        extraPatch.pendingFeedback = options.pendingFeedback;
      }
      if (options?.incrementRejectForStageId) {
        const prevCounts = fresh.rejectCounts ?? {};
        extraPatch.rejectCounts = {
          ...prevCounts,
          [options.incrementRejectForStageId]: (prevCounts[options.incrementRejectForStageId] ?? 0) + 1,
        };
      }

      const updated = await transitionStageInTx(
        fresh,
        {
          stageId: targetStage.id,
          stageKind: targetStage.kind,
          stageVisit: visit,
          status: "RUNNING",
        },
        extraPatch,
        tx,
        { allowFromFailed: options?.allowFromFailed },
      );
      return updated ? { prev: fresh, updated } : null;
    });

    if (!claimed) return false;
    await emitStageTransitionEvents(
      claimed.prev,
      {
        stageId: targetStage.id,
        stageKind: targetStage.kind,
        stageVisit: claimed.updated.stageVisit,
        status: "RUNNING",
      },
      this.ctx.deps.bus,
    );
    if (options?.beforeDispatch) {
      await options.beforeDispatch();
    }
    await this.dispatchStageOrFail(claimed.updated, runtime, config);
    return true;
  }

  /**
   * Dispatches a stage the Task was already committed into. A throw here would otherwise leave the
   * Task RUNNING with nothing driving it, so it is failed (retryable) at that stage visit instead.
   */
  async dispatchStageOrFail(
    task: TaskRow,
    providedRuntime?: ProjectRuntime,
    providedConfig?: ProjectConfigV3,
  ): Promise<void> {
    try {
      await this.dispatchStage(task, providedRuntime, providedConfig);
    } catch (err) {
      console.error(`[workflow] dispatch of stage ${task.stageId} for task ${task.id} failed:`, err);
      await this.ctx.deps.dbScope.forOrg(task.orgId).query((tx) =>
        failTask(
          task.id,
          `Failed to start stage "${task.stageId}": ${errorMessage(err)}. Retry to run the stage again.`,
          tx,
          this.ctx.deps.bus,
          { stageId: task.stageId, stageVisit: task.stageVisit },
        ),
      );
    }
  }

  async dispatchStage(task: TaskRow, providedRuntime?: ProjectRuntime, providedConfig?: ProjectConfigV3): Promise<void> {
    const runtime = providedRuntime ?? (await this.ctx.deps.registry.forProject(task.orgId, task.projectId));
    const config = providedConfig ?? parseSnapshotConfig(task.configSnapshot) ?? runtime.config;

    if (task.stageKind === "TODO" || task.stageKind === "DONE") return;

    const stage = config.pipeline.find((s) => s.id === task.stageId);
    if (!stage) {
      await this.ctx.deps.dbScope
        .forOrg(task.orgId)
        .query((tx) => failTask(task.id, `Stage "${task.stageId}" missing from pipeline`, tx, this.ctx.deps.bus));
      return;
    }

    await dispatchToStageHandler(this.ctx.peers.stageHandlers, task, runtime, config, stage);
  }
}
