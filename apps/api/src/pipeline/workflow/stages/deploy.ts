import { and, eq } from "drizzle-orm";
import type { ProjectConfigV3, StageConfig } from "@sdlc-ai/shared";
import { deployments, type TaskRow } from "../../../db/schema.js";
import { errorMessage } from "../../../errors.js";
import type { ProjectRuntime } from "../../../integrations/project-registry.js";
import { resolveVcsTokenOrFake } from "../../../integrations/vcs-token.js";
import { TIMEOUTS } from "../../deps.js";
import { isTerminalDeployment, pollDeploymentsForStage } from "../../deployments.js";
import { failTask } from "../../tasks.js";
import type { WorkflowContext } from "../context.js";
import type { StageHandler } from "../stage-handler.js";

/** Pipeline stage handler for `DEPLOY` stages. */
export class DeployStageHandler implements StageHandler<"DEPLOY"> {
  constructor(private readonly ctx: WorkflowContext) {}

  readonly kind = "DEPLOY" as const;

  async dispatch(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "DEPLOY" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const matchingTargets = config.deployTargets.filter((t) => stage.deployTargetIds.includes(t.id));
    if (matchingTargets.length === 0) {
      await this.ctx.peers.flow.advanceToNextStage(task, runtime, config);
      return;
    }

    const existingRows = await orgDb.query((tx) =>
      tx
        .select()
        .from(deployments)
        .where(
          and(
            eq(deployments.taskId, task.id),
            eq(deployments.stageId, stage.id),
            eq(deployments.stageVisit, task.stageVisit),
          ),
        ),
    );

    if (existingRows.length === 0) {
      let commitSha = task.mergedCommitSha;
      if (!commitSha) {
        const token = await resolveVcsTokenOrFake(runtime, `task ${task.id}`);
        if (!token) {
          await orgDb.query((tx) =>
            failTask(
              task.id,
              "DEPLOY requires mergedCommitSha or GitHub connection to read default branch SHA",
              tx,
              this.ctx.deps.bus,
            ),
          );
          return;
        }
        try {
          const taskRepo = this.ctx.peers.launcher.repoForTask(task, runtime);
          commitSha = await runtime.vcs.getDefaultBranchSha(
            { owner: taskRepo.owner, repo: taskRepo.repo, defaultBranch: taskRepo.defaultBranch },
            token,
          );
        } catch (err) {
          await orgDb.query((tx) =>
            failTask(
              task.id,
              `DEPLOY could not read the default branch SHA: ${errorMessage(err)}`,
              tx,
              this.ctx.deps.bus,
              { stageId: stage.id, stageVisit: task.stageVisit },
            ),
          );
          return;
        }
      }

      await orgDb.query((tx) =>
        tx
          .insert(deployments)
          .values(
            matchingTargets.map((t) => ({
              orgId,
              taskId: task.id,
              stageId: stage.id,
              stageVisit: task.stageVisit,
              targetId: t.id,
              componentId: t.componentId,
              provider: t.provider,
              commitSha,
              url: t.config.url ?? t.config.healthUrl ?? null,
              status: "PENDING" as const,
            })),
          )
          .returning(),
      );
    }

    await this.evaluateDeployStage(task, runtime, config, { ignorePollInterval: true });
  }

  async evaluateDeployStage(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    options?: { ignorePollInterval?: boolean },
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const rows = await pollDeploymentsForStage(this.ctx.deps, orgId, task, runtime, options);
    if (rows.length === 0 || rows.every((d) => d.status === "LIVE")) {
      await this.ctx.peers.flow.advanceToNextStage(task, runtime, config);
      return;
    }

    const failed = rows.find((d) => d.status === "FAILED");
    if (failed) {
      await orgDb.query((tx) =>
        failTask(
          task.id,
          `Deployment of ${failed.targetId} (${failed.provider}) failed${failed.error ? `: ${failed.error}` : ""}`,
          tx,
          this.ctx.deps.bus,
        ),
      );
      return;
    }

    if (Date.now() - task.stageEnteredAt.getTime() > TIMEOUTS.DEPLOYMENT) {
      for (const d of rows.filter((row) => !isTerminalDeployment(row))) {
        await orgDb.query((tx) =>
          tx
            .update(deployments)
            .set({ status: "TIMED_OUT", error: "Deployment timed out after 15 minutes" })
            .where(eq(deployments.id, d.id)),
        );
        await this.ctx.deps.bus.emit(
          task.id,
          "DEPLOYMENT_UPDATED",
          {
            deploymentId: d.id,
            targetId: d.targetId,
            provider: d.provider,
            from: d.status,
            to: "TIMED_OUT",
          },
          scope,
        );
      }
      await orgDb.query((tx) =>
        failTask(task.id, "Deployment not live within 15 minutes", tx, this.ctx.deps.bus),
      );
    }
  }
}
