import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { ProjectConfigV3, StageConfig } from "@sdlc-ai/shared";
import { tasks, testRuns, type TaskRow } from "../../../db/schema.js";
import { env } from "../../../env.js";
import { errorMessage } from "../../../errors.js";
import type { ProjectRuntime } from "../../../integrations/project-registry.js";
import {
  describeGitHubChecksCommand,
  evaluateGitHubChecks,
  extractHeadShaFromRef,
  GITHUB_CHECKS_REF_PREFIX,
} from "../../github-checks.js";
import { renderPrDescription } from "../../pr-report.js";
import { acquireTaskLock, failTask, nextTestAttempt, updateTask } from "../../tasks.js";
import type { WorkflowContext } from "../context.js";
import type { StageHandler } from "../stage-handler.js";

/** Pipeline stage handler for `GITHUB_CHECKS` stages. */
export class GitHubChecksStageHandler implements StageHandler<"GITHUB_CHECKS"> {
  constructor(private readonly ctx: WorkflowContext) {}

  readonly kind = "GITHUB_CHECKS" as const;

  async dispatch(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "GITHUB_CHECKS" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    let activeTask = task;
    const branchName = activeTask.branchName;
    if (!branchName) {
      await orgDb.query((tx) =>
        failTask(
          activeTask.id,
          "GITHUB_CHECKS requires a task branch (run DEVELOPMENT first)",
          tx,
          this.ctx.deps.bus,
          { stageId: stage.id, stageVisit: activeTask.stageVisit },
        ),
      );
      return;
    }

    const token = (await runtime.resolveVcsToken().catch(() => "")) || (env.SDLC_FAKES ? "fake-token" : "");
    if (!token) {
      await orgDb.query((tx) =>
        failTask(
          activeTask.id,
          "GITHUB_CHECKS requires a connected GitHub App installation in Project Settings",
          tx,
          this.ctx.deps.bus,
          { stageId: stage.id, stageVisit: activeTask.stageVisit },
        ),
      );
      return;
    }

    if (activeTask.pullRequestNumber == null) {
      try {
        const prBody = renderPrDescription({
          task: activeTask,
          plan: activeTask.plan,
          changedFiles: [],
          commandResults: [],
          controlPlaneUrl: this.ctx.controlPlanePublicUrl,
        });
        const taskRepo = this.ctx.peers.launcher.repoForTask(activeTask, runtime);
        const prRef = await runtime.vcs.createOrUpdatePr(
          {
            owner: taskRepo.owner,
            repo: taskRepo.repo,
            head: branchName,
            base: taskRepo.defaultBranch,
            title: activeTask.title,
            body: prBody,
          },
          token,
        );
        activeTask = await orgDb.query((tx) =>
          updateTask(activeTask.id, { pullRequestNumber: prRef.number, pullRequestUrl: prRef.url }, tx),
        );
        if (prRef.created) {
          await this.ctx.deps.bus.emit(
            activeTask.id,
            "PR_CREATED",
            { number: prRef.number, url: prRef.url },
            scope,
          );
        }
      } catch (err) {
        await orgDb.query((tx) =>
          failTask(
            activeTask.id,
            `GITHUB_CHECKS could not open pull request: ${errorMessage(err)}`,
            tx,
            this.ctx.deps.bus,
            { stageId: stage.id, stageVisit: activeTask.stageVisit },
          ),
        );
        return;
      }
    }

    let existingRun = await orgDb.query((tx) =>
      tx
        .select()
        .from(testRuns)
        .where(
          and(
            eq(testRuns.taskId, activeTask.id),
            eq(testRuns.stageId, stage.id),
            eq(testRuns.stageVisit, activeTask.stageVisit),
            inArray(testRuns.status, ["QUEUED", "RUNNING"]),
          ),
        )
        .orderBy(desc(testRuns.createdAt))
        .limit(1)
        .then((rows) => rows[0] ?? null),
    );

    if (!existingRun) {
      let headSha: string | null = null;
      try {
        headSha = await runtime.vcs.getBranchHeadSha(
          {
            owner: runtime.primaryRepo.owner,
            repo: runtime.primaryRepo.repo,
            branch: branchName,
          },
          token,
        );
      } catch (err) {
        await orgDb.query((tx) =>
          failTask(
            activeTask.id,
            `GITHUB_CHECKS failed to resolve branch SHA for "${branchName}": ${errorMessage(err)}`,
            tx,
            this.ctx.deps.bus,
            { stageId: stage.id, stageVisit: activeTask.stageVisit },
          ),
        );
        return;
      }

      if (!headSha) {
        await orgDb.query((tx) =>
          failTask(
            activeTask.id,
            `Branch "${branchName}" was not found on GitHub`,
            tx,
            this.ctx.deps.bus,
            { stageId: stage.id, stageVisit: activeTask.stageVisit },
          ),
        );
        return;
      }

      const runId = randomUUID();
      const commandSummary = describeGitHubChecksCommand(stage);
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
        const [row] = await tx
          .insert(testRuns)
          .values({
            id: runId,
            orgId,
            taskId: fresh.id,
            stageId: stage.id,
            stageVisit: fresh.stageVisit,
            componentId: null,
            command: commandSummary,
            status: "RUNNING",
            attempt,
            executionRef: `${GITHUB_CHECKS_REF_PREFIX}${headSha}`,
            startedAt: new Date(),
          })
          .returning();
        return { fresh, row: row ?? null };
      });

      if (!inserted || !inserted.row) return;
      activeTask = inserted.fresh;
      existingRun = inserted.row;

      await this.ctx.deps.bus.emit(
        activeTask.id,
        "GITHUB_CHECKS_STARTED",
        { testRunId: existingRun.id, stageId: stage.id, headSha },
        scope,
      );
    }

    await this.evaluateGitHubChecksStage(activeTask, runtime, config, stage);
  }

  async evaluateGitHubChecksStage(
    task: TaskRow,
    runtime: ProjectRuntime,
    config: ProjectConfigV3,
    stage: Extract<StageConfig, { kind: "GITHUB_CHECKS" }>,
  ): Promise<void> {
    const orgId = task.orgId;
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: task.projectId };
    const run = await orgDb.query((tx) =>
      tx
        .select()
        .from(testRuns)
        .where(
          and(
            eq(testRuns.taskId, task.id),
            eq(testRuns.stageId, stage.id),
            eq(testRuns.stageVisit, task.stageVisit),
            eq(testRuns.status, "RUNNING"),
          ),
        )
        .orderBy(desc(testRuns.createdAt))
        .limit(1)
        .then((rows) => rows[0] ?? null),
    );

    if (!run) return;

    const token = (await runtime.resolveVcsToken().catch(() => "")) || (env.SDLC_FAKES ? "fake-token" : "");
    if (!token) {
      const msg = "GITHUB_CHECKS requires a connected GitHub App installation in Project Settings";
      await orgDb.query(async (tx) => {
        await tx
          .update(testRuns)
          .set({ status: "FAILED", exitCode: 1, error: msg, completedAt: new Date() })
          .where(eq(testRuns.id, run.id));
        await failTask(task.id, msg, tx, this.ctx.deps.bus, {
          stageId: stage.id,
          stageVisit: task.stageVisit,
        });
      });
      return;
    }

    let headSha = extractHeadShaFromRef(run.executionRef);
    if (!headSha && task.branchName) {
      headSha = await runtime.vcs
        .getBranchHeadSha(
          { owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, branch: task.branchName },
          token,
        )
        .catch(() => null);
    }
    if (!headSha) {
      const msg = "GITHUB_CHECKS could not determine commit SHA for branch";
      await orgDb.query(async (tx) => {
        await tx
          .update(testRuns)
          .set({ status: "FAILED", exitCode: 1, error: msg, completedAt: new Date() })
          .where(eq(testRuns.id, run.id));
        await failTask(task.id, msg, tx, this.ctx.deps.bus, {
          stageId: stage.id,
          stageVisit: task.stageVisit,
        });
      });
      return;
    }

    const startedMs = (run.startedAt ?? task.stageEnteredAt).getTime();
    const elapsedMs = Math.max(0, Date.now() - startedMs);

    let checks;
    try {
      checks = await runtime.vcs.listCommitChecks(
        { owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, ref: headSha },
        token,
      );
    } catch (err) {
      const errMsg = errorMessage(err);
      if (elapsedMs > stage.timeoutSec * 1000) {
        const msg = `GITHUB_CHECKS failed querying GitHub checks after ${stage.timeoutSec}s: ${errMsg}`;
        await orgDb.query((tx) =>
          tx
            .update(testRuns)
            .set({ status: "TIMED_OUT", exitCode: 1, durationMs: elapsedMs, error: msg, completedAt: new Date() })
            .where(eq(testRuns.id, run.id)),
        );
        await this.ctx.deps.bus.emit(
          task.id,
          "GITHUB_CHECKS_COMPLETED",
          { testRunId: run.id, stageId: stage.id, status: "TIMED_OUT", error: msg },
          scope,
        );
        await this.ctx.peers.flow.handleRejectToDevOrFail(task, runtime, config, stage, msg);
      } else {
        console.warn(`[workflow] listCommitChecks(${task.id}) failed (will retry): ${errMsg}`);
      }
      return;
    }

    const evalRes = evaluateGitHubChecks(checks, stage, elapsedMs, headSha);

    if (evalRes.state === "PENDING") {
      await orgDb.query((tx) =>
        tx
          .update(testRuns)
          .set({
            passed: evalRes.passed,
            failed: evalRes.failed,
            skipped: evalRes.skipped,
            durationMs: elapsedMs,
            summaryMarkdown: evalRes.summaryMarkdown,
          })
          .where(eq(testRuns.id, run.id)),
      );
      if (evalRes.summaryMarkdown !== run.summaryMarkdown) {
        await this.ctx.deps.bus.emit(
          task.id,
          "GITHUB_CHECKS_UPDATED",
          {
            testRunId: run.id,
            stageId: stage.id,
            passed: evalRes.passed,
            failed: evalRes.failed,
            skipped: evalRes.skipped,
          },
          scope,
        );
      }
      return;
    }

    if (evalRes.state === "PASSED") {
      await orgDb.query((tx) =>
        tx
          .update(testRuns)
          .set({
            status: "COMPLETED",
            exitCode: 0,
            passed: evalRes.passed,
            failed: evalRes.failed,
            skipped: evalRes.skipped,
            durationMs: elapsedMs,
            summaryMarkdown: evalRes.summaryMarkdown,
            error: null,
            completedAt: new Date(),
          })
          .where(eq(testRuns.id, run.id)),
      );
      await this.ctx.deps.bus.emit(
        task.id,
        "GITHUB_CHECKS_COMPLETED",
        {
          testRunId: run.id,
          stageId: stage.id,
          status: "COMPLETED",
          passed: evalRes.passed,
          failed: evalRes.failed,
          skipped: evalRes.skipped,
        },
        scope,
      );
      await this.ctx.peers.flow.advanceToNextStage(task, runtime, config);
      return;
    }

    const finalRunStatus = evalRes.state === "TIMED_OUT" ? ("TIMED_OUT" as const) : ("FAILED" as const);
    await orgDb.query((tx) =>
      tx
        .update(testRuns)
        .set({
          status: finalRunStatus,
          exitCode: 1,
          passed: evalRes.passed,
          failed: evalRes.failed,
          skipped: evalRes.skipped,
          durationMs: elapsedMs,
          summaryMarkdown: evalRes.summaryMarkdown,
          error: evalRes.error,
          completedAt: new Date(),
        })
        .where(eq(testRuns.id, run.id)),
    );
    await this.ctx.deps.bus.emit(
      task.id,
      "GITHUB_CHECKS_COMPLETED",
      {
        testRunId: run.id,
        stageId: stage.id,
        status: finalRunStatus,
        passed: evalRes.passed,
        failed: evalRes.failed,
        skipped: evalRes.skipped,
        error: evalRes.error,
      },
      scope,
    );
    await this.ctx.peers.flow.handleRejectToDevOrFail(task, runtime, config, stage, evalRes.feedback);
  }
}
