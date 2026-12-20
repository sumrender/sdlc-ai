import { and, eq, ne, asc } from "drizzle-orm";
import type { ProjectConfigV3, StageConfig } from "@sdlc-ai/shared";
import { agentRuns, type TaskRow, artifacts } from "../../../db/schema.js";
import { renderBranchName } from "../../../integrations/github.js";
import type { ProjectRuntime } from "../../../integrations/project-registry.js";
import { resolveVcsTokenOrFake } from "../../../integrations/vcs-token.js";
import { failTask, updateTask, getTask, setStatus } from "../../tasks.js";
import { renderVerificationComment } from "../../pr-report.js";
import { formatFailureFeedback } from "../helpers.js";
import type { WorkflowContext } from "../context.js";
import type { StageHandler, AgentRunCompletion, TestRunCompletion } from "../stage-handler.js";

/** Pipeline stage handler for `VERIFY_COMPONENT` stages. */
export class VerifyComponentStageHandler implements StageHandler<"VERIFY_COMPONENT"> {
  constructor(private readonly ctx: WorkflowContext) {}

  readonly kind = "VERIFY_COMPONENT" as const;

  async dispatch(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "VERIFY_COMPONENT" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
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

    const comp = config.components.find((c) => c.id === stage.componentId);
    if (!comp || !comp.verify) {
      await orgDb.query((tx) =>
        failTask(
          activeTask.id,
          `Component "${stage.componentId}" or its verify config was not found`,
          tx,
          this.ctx.deps.bus,
        ),
      );
      return;
    }

    const coverage = comp.verify.coverage;
    if (coverage?.enabled && coverage.writeTestsOnMiss) {
      const [existingWriter] = await orgDb.query((tx) =>
        tx
          .select()
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.taskId, activeTask.id),
              eq(agentRuns.stageId, stage.id),
              eq(agentRuns.stageVisit, activeTask.stageVisit),
              eq(agentRuns.agent, "TEST_WRITER"),
              ne(agentRuns.status, "CANCELLED"),
            ),
          )
          .limit(1),
      );

      if (!existingWriter) {
        const changedFiles = await this.ctx.peers.launcher.resolveChangedFiles(activeTask, runtime);
        const testDirPrefix = coverage.testDir === "." ? "" : `${coverage.testDir.replace(/\/+$/, "")}/`;
        const alreadyHasSpec = (changedFiles ?? []).some(
          (f) =>
            (!testDirPrefix || f.startsWith(testDirPrefix)) &&
            /\.(?:spec|test|e2e)\.[a-z]+$/i.test(f),
        );

        if (!alreadyHasSpec) {
          await this.ctx.peers.launcher.launchAgentRun(activeTask, runtime, config, stage, {
            runKind: "TEST_WRITER",
            model: runtime.models.developer,
            reviewerId: null,
            componentId: comp.id,
            allowedBranch: activeTask.branchName,
          });
          return;
        }
      }
    }

    await this.ctx.peers.launcher.launchVerifyRun(activeTask, runtime, config, stage, null);
  }

  async onAgentRunCompleted(completion: AgentRunCompletion<"VERIFY_COMPONENT">): Promise<void> {
    if (completion.runKind !== "TEST_WRITER") return;
    const { task, runtime, config, stage, payload } = completion;
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    await this.ctx.deps.bus.emit(
      task.id,
      "VERIFY_COVERAGE_DECIDED",
      {
        componentId: stage.componentId,
        covered: Boolean(payload.testSummary?.generatedSpecPath),
        generatedSpecPath: payload.testSummary?.generatedSpecPath ?? null,
        rationale: payload.testSummary?.summaryMarkdown ?? null,
      },
      scope,
    );
    const runningTask = await orgDb.query(async (tx) => {
      const freshTask = await getTask(orgId, task.id, tx, this.ctx.deps.bus);
      if (
        !freshTask ||
        (freshTask.status !== "RUNNING" && freshTask.status !== "PAUSED") ||
        freshTask.stageId !== stage.id ||
        freshTask.stageVisit !== task.stageVisit
      ) {
        return null;
      }
      return freshTask.status === "PAUSED"
        ? setStatus(freshTask, "RUNNING", {}, tx, this.ctx.deps.bus)
        : freshTask;
    });
    if (!runningTask) return;
    await this.ctx.peers.launcher.launchVerifyRun(runningTask, runtime, config, stage, payload.testSummary?.generatedSpecPath ?? null);
  }

  async onTestRunCompleted(completion: TestRunCompletion<"VERIFY_COMPONENT">): Promise<void> {
    const { task, runtime, config, stage, run, payload, passed } = completion;
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    await this.ctx.deps.bus.emit(
      task.id,
      "VERIFY_COMPLETED",
      {
        testRunId: run.id,
        componentId: stage.componentId,
        status: payload.status,
        passed,
        exitCode: payload.exitCode,
      },
      scope,
    );

    if (task.pullRequestNumber) {
      const runArtifacts = await orgDb.query((tx) =>
        tx
          .select()
          .from(artifacts)
          .where(eq(artifacts.testRunId, run.id))
          .orderBy(asc(artifacts.createdAt)),
      );

      const commentBody = renderVerificationComment({
        stageName: stage.name,
        componentId: stage.componentId,
        testRun: run,
        commandResults: payload.commandResults,
        artifacts: runArtifacts,
        controlPlaneUrl: this.ctx.controlPlanePublicUrl,
      });

      const token = await resolveVcsTokenOrFake(runtime, `task ${task.id} test run ${run.id}`);
      if (token) {
        const posted = await runtime.vcs
          .commentOnPr(
            {
              owner: runtime.primaryRepo.owner,
              repo: runtime.primaryRepo.repo,
              pullNumber: task.pullRequestNumber,
              body: commentBody,
            },
            token,
          )
          .catch(() => null);
        if (posted) {
          await this.ctx.deps.bus.emit(
            task.id,
            "PR_COMMENT_POSTED",
            { url: posted.url, testRunId: run.id },
            scope,
          );
        }
      }
    }

    if (passed) {
      await this.ctx.peers.flow.advanceToNextStage(task, runtime, config);
      return;
    }

    const feedback = formatFailureFeedback(stage.name, run, payload.commandResults, payload.error);
    await this.ctx.peers.flow.handleRejectToDevOrFail(task, runtime, config, stage, feedback);
    return;
  }
}
