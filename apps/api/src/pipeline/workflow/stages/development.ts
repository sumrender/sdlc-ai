import type { ProjectConfigV3, StageConfig } from "@sdlc-ai/shared";
import { and, eq, notInArray } from "drizzle-orm";
import { type TaskRow, tasks } from "../../../db/schema.js";
import { renderBranchName } from "../../../integrations/github.js";
import type { ProjectRuntime } from "../../../integrations/project-registry.js";
import { errorMessage } from "../../../errors.js";
import { updateTask, failTask, syncTaskReposAfter } from "../../tasks.js";
import { renderPrDescription } from "../../pr-report.js";
import type { WorkflowContext } from "../context.js";
import type { StageHandler, AgentRunCompletion } from "../stage-handler.js";

/** Pipeline stage handler for `DEVELOPMENT` stages. */
export class DevelopmentStageHandler implements StageHandler<"DEVELOPMENT"> {
  constructor(private readonly ctx: WorkflowContext) {}

  readonly kind = "DEVELOPMENT" as const;

  async dispatch(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "DEVELOPMENT" }>,
  ): Promise<void> {
    const orgDb = this.ctx.deps.dbScope.forOrg(task.orgId);
    let activeTask = task;
    if (!activeTask.branchName) {
      const branchName = renderBranchName(
        config.vcs.branchTemplate,
        activeTask.id,
        activeTask.title,
        activeTask.issueNumber,
      );
      activeTask = await orgDb.query((tx) => updateTask(activeTask.id, { branchName }, tx));
    }

    await this.ctx.peers.launcher.launchAgentRun(activeTask, runtime, config, stage, {
      runKind: "DEVELOPER",
      model: runtime.models.developer,
      reviewerId: null,
      componentId: null,
      allowedBranch: activeTask.branchName,
    });
  }

  async onAgentRunCompleted(completion: AgentRunCompletion<"DEVELOPMENT">): Promise<void> {
    if (completion.runKind !== "DEVELOPER") return;
    const { task, runtime, config, stage, payload } = completion;
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const branchName = task.branchName;
    if (!branchName) {
      await orgDb.query((tx) =>
        failTask(
          task.id,
          "Developer completed without branchName",
          tx,
          this.ctx.deps.bus,
          { stageId: stage.id, stageVisit: task.stageVisit },
        ),
      );
      return;
    }

    // The DEVELOPER run is already claimed COMPLETED: a token or PR failure must fail the Task
    // (retryable) instead of leaving it RUNNING with no run.
    let prRef: Awaited<ReturnType<ProjectRuntime["vcs"]["createOrUpdatePr"]>>;
    try {
      const token = await this.ctx.peers.launcher.requireVcsToken(runtime);
      const prBody = renderPrDescription({
        task,
        plan: task.plan,
        changedFiles: payload.changedFiles,
        commandResults: payload.commandResults,
        controlPlaneUrl: this.ctx.controlPlanePublicUrl,
      });
      const taskRepo = this.ctx.peers.launcher.repoForTask(task, runtime);
      prRef = await runtime.vcs.createOrUpdatePr(
        {
          owner: taskRepo.owner,
          repo: taskRepo.repo,
          head: branchName,
          base: taskRepo.defaultBranch,
          title: task.title,
          body: prBody,
        },
        token,
      );
    } catch (err) {
      await orgDb.query((tx) =>
        failTask(
          task.id,
          `Development finished but the pull request could not be opened: ${errorMessage(err)}`,
          tx,
          this.ctx.deps.bus,
          { stageId: stage.id, stageVisit: task.stageVisit },
        ),
      );
      return;
    }

    // Re-verify task was not stopped/failed while VCS call was in flight
    const [updatedTask] = await orgDb.query((tx) =>
      syncTaskReposAfter(
        tx,
        tx
          .update(tasks)
          .set({
            pullRequestNumber: prRef.number,
            pullRequestUrl: prRef.url,
            pendingFeedback: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(tasks.orgId, orgId),
              eq(tasks.id, task.id),
              eq(tasks.stageId, task.stageId),
              eq(tasks.stageVisit, task.stageVisit),
              notInArray(tasks.status, ["FAILED", "COMPLETED"]),
            ),
          )
          .returning(),
      ),
    );
    if (!updatedTask) return;

    if (prRef.created) {
      await this.ctx.deps.bus.emit(
        task.id,
        "PR_CREATED",
        { number: prRef.number, url: prRef.url, branch: branchName },
        scope,
      );
    }

    await this.ctx.peers.flow.advanceToNextStage(updatedTask, runtime, config);
    return;
  }
}
