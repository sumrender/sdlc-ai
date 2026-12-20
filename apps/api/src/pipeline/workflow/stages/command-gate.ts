import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { ProjectConfigV3, StageConfig } from "@sdlc-ai/shared";
import { tasks, testRuns, type TaskRow } from "../../../db/schema.js";
import { mintRunTokenForStage } from "../../../execution/run-tokens.js";
import { renderBranchName } from "../../../integrations/github.js";
import type { ProjectRuntime } from "../../../integrations/project-registry.js";
import { acquireTaskLock, nextTestAttempt, updateTask } from "../../tasks.js";
import { formatFailureFeedback } from "../helpers.js";
import type { WorkflowContext } from "../context.js";
import type { StageHandler, TestRunCompletion } from "../stage-handler.js";

/** Pipeline stage handler for `COMMAND_GATE` stages. */
export class CommandGateStageHandler implements StageHandler<"COMMAND_GATE"> {
  constructor(private readonly ctx: WorkflowContext) {}

  readonly kind = "COMMAND_GATE" as const;

  async dispatch(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "COMMAND_GATE" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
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

    const runId = randomUUID();
    const commandSummary = stage.commands.map((c) => c.command).join(" && ");

    const inserted = await orgDb.transaction(async (tx) => {
      await acquireTaskLock(tx, activeTask.id);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, activeTask.id)))
        .for("update")
        .limit(1);
      if (
        !fresh ||
        fresh.status !== "RUNNING" ||
        fresh.stageId !== stage.id ||
        fresh.stageVisit !== activeTask.stageVisit
      ) {
        return null;
      }
      const attempt = await nextTestAttempt(fresh.id, tx);
      await tx.insert(testRuns).values({
        id: runId,
        orgId,
        taskId: fresh.id,
        stageId: stage.id,
        stageVisit: fresh.stageVisit,
        componentId: null,
        command: commandSummary,
        status: "RUNNING",
        attempt,
        startedAt: new Date(),
      });
      return { fresh, attempt };
    });

    if (!inserted) return;
    activeTask = inserted.fresh;
    const attempt = inserted.attempt;

    const spec = this.ctx.peers.launcher.assembleRunSpec({
      runId,
      runKind: "COMMAND_GATE",
      task: activeTask,
      runtime,
      config,
      stage,
      stageVisit: activeTask.stageVisit,
      attempt,
      agentPrompt: null,
      reviewerId: null,
      verifyComponentId: null,
      model: null,
    });
    this.ctx.state.activeRunSpecs.set(runId, spec);
    this.ctx.state.runOrgIds.set(runId, orgId);

    const runToken = mintRunTokenForStage(
      {
        runId,
        orgId,
        taskId: activeTask.id,
        projectId: activeTask.projectId,
        stageId: stage.id,
        stageKind: "COMMAND_GATE",
        runKind: "COMMAND_GATE",
        allowedBranch: activeTask.branchName,
      },
      this.ctx.deps.runTokenSecret,
    );

    await this.ctx.deps.bus.emit(
      activeTask.id,
      "COMMAND_GATE_STARTED",
      { testRunId: runId, stageId: stage.id, commands: stage.commands.map((c) => c.command) },
      scope,
    );

    await this.ctx.peers.launcher.launchExecution(runId, "test", activeTask, runtime, config, stage, spec, runToken);
  }

  async onTestRunCompleted(completion: TestRunCompletion<"COMMAND_GATE">): Promise<void> {
    const { task, runtime, config, stage, run, payload, passed } = completion;
    const orgId = task.orgId;
    const scope = { orgId, projectId: task.projectId };
    await this.ctx.deps.bus.emit(
      task.id,
      "COMMAND_GATE_COMPLETED",
      {
        testRunId: run.id,
        stageId: stage.id,
        status: payload.status,
        passed,
        exitCode: payload.exitCode,
      },
      scope,
    );

    if (passed) {
      await this.ctx.peers.flow.advanceToNextStage(task, runtime, config);
      return;
    }

    const feedback = formatFailureFeedback(stage.name, run, payload.commandResults, payload.error);
    await this.ctx.peers.flow.handleRejectToDevOrFail(task, runtime, config, stage, feedback);
  }
}
