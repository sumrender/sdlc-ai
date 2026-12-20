import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  DUPLICATE_TASK_ERROR_CODE,
  ProjectConfigV3Schema,
  parseGitHubRef,
  retryAvailability,
  retryWithNewBranchAvailability,
  sendBackAvailability,
  stopAvailability,
  type BoardTask,
  type CreateTaskInput,
  type DeleteTaskInput,
  type DeleteTaskResult,
  type RunControlState,
  type StageConfig,
} from "@sdlc-ai/shared";
import {
  agentRunCommands,
  agentRuns,
  approvals,
  deployments,
  projects,
  tasks,
  testRuns,
  type TaskRow,
} from "../../db/schema.js";
import { loadProjectRepos, syncProjectPrimaryRepo, toRepoSnapshot } from "../../db/repos.js";
import { requireReturnedRow } from "../../db/returning.js";
import { TenantArtifactStore } from "../../artifacts/store.js";
import { HttpError, errorMessage } from "../../errors.js";
import { renderBranchName } from "../../integrations/github.js";
import type { ProjectRuntime } from "../../integrations/project-registry.js";
import { resolveVcsTokenOrFake } from "../../integrations/vcs-token.js";
import {
  acquireTaskLock,
  emitStageTransitionEvents,
  failTask,
  getTask,
  isUuid,
  nextStageVisit,
  parseSnapshotConfig,
  requireTask,
  reviewsForLatestReviewCycle,
  syncTaskReposAfter,
  toTaskSummary,
  transitionStageInTx,
  updateTask,
} from "../tasks.js";
import {
  GLOBAL_START_LOCK_KEY,
  activeTasksCondition,
  nextRetryBranchName,
  orConditions,
  formatReviewRejectFeedback,
} from "./helpers.js";
import type { WorkflowContext } from "./context.js";

/** Task CRUD and lifecycle commands: create, start, retry, send back, stop and delete. */
export class TaskLifecycleService {
  constructor(private readonly ctx: WorkflowContext) {}

  async createTask(orgId: string, input: CreateTaskInput): Promise<TaskRow> {
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const runtime = await this.ctx.deps.registry.forProject(orgId, input.projectId);
    const { project, vcs } = runtime;
    if (project.archivedAt) {
      throw new HttpError(409, `Project "${project.name}" is archived. Restore it before creating tasks.`);
    }

    const id = randomUUID();
    const config = runtime.config;
    const configHash = project.configHash;

    if (input.pullRef) {
      const number = parseGitHubRef(input.pullRef);
      if (number == null) {
        throw new HttpError(400, `Could not parse PR reference "${input.pullRef}". Use a number or full PR URL.`);
      }
      const token = await this.ctx.peers.launcher.requireVcsToken(runtime);
      const pr = await vcs.getPullRequest({ owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, pullNumber: number }, token);
      if (pr.merged || pr.state !== "open") {
        throw new HttpError(422, `PR #${number} is ${pr.merged ? "merged" : pr.state}; only open PRs can be adopted.`);
      }
      await this.throwIfDuplicate(orgId, project.id, pr.number, undefined, input.force, pr.head);

      const [task] = await orgDb.query((tx) =>
        syncTaskReposAfter(
          tx,
          tx
            .insert(tasks)
            .values({
              id,
              orgId,
              projectId: project.id,
              title: pr.title.slice(0, 200),
              description: pr.body.slice(0, 10_000),
              stageId: "TODO",
              stageKind: "TODO",
              stageVisit: 1,
              status: "READY",
              branchName: pr.head,
              pullRequestNumber: pr.number,
              pullRequestUrl: pr.url,
              configHash,
              configSnapshot: config,
              stageEnteredAt: new Date(),
            })
            .returning(),
        ),
      );

      this.ctx.deps.bus.bindTaskScope(id, orgId, project.id);
      await vcs
        .commentOnPr(
          {
            owner: runtime.primaryRepo.owner,
            repo: runtime.primaryRepo.repo,
            pullNumber: pr.number,
            body: `SDLC task created: ${this.ctx.controlPlanePublicUrl}/tasks/${id}`,
          },
          token,
        )
        .catch(() => undefined);
      const created = requireReturnedRow(task, "task insert");
      await this.emitTaskCreated(created);
      return created;
    }

    if (input.issueRef) {
      const number = parseGitHubRef(input.issueRef);
      if (number == null) {
        throw new HttpError(400, `Could not parse issue reference "${input.issueRef}". Use a number or full issue URL.`);
      }
      const token = await this.ctx.peers.launcher.requireVcsToken(runtime);
      const issue = await vcs.getIssue({ owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, issueNumber: number }, token);
      await this.throwIfDuplicate(orgId, project.id, undefined, issue.number, input.force);
      const title = issue.title.slice(0, 200);
      const branchName = renderBranchName(config.vcs.branchTemplate, id, title, issue.number);

      const [task] = await orgDb.query((tx) =>
        syncTaskReposAfter(
          tx,
          tx
            .insert(tasks)
            .values({
              id,
              orgId,
              projectId: project.id,
              title,
              description: issue.body.slice(0, 10_000),
              stageId: "TODO",
              stageKind: "TODO",
              stageVisit: 1,
              status: "READY",
              branchName,
              issueNumber: issue.number,
              issueUrl: issue.url,
              configHash,
              configSnapshot: config,
              stageEnteredAt: new Date(),
            })
            .returning(),
        ),
      );

      this.ctx.deps.bus.bindTaskScope(id, orgId, project.id);
      await vcs
        .commentOnIssue(
          {
            owner: runtime.primaryRepo.owner,
            repo: runtime.primaryRepo.repo,
            issueNumber: issue.number,
            body: `SDLC task created: ${this.ctx.controlPlanePublicUrl}/tasks/${id}`,
          },
          token,
        )
        .catch(() => undefined);
      const created = requireReturnedRow(task, "task insert");
      await this.emitTaskCreated(created);
      return created;
    }

    const title = input.title;
    if (!title) throw new HttpError(400, "title: Required");

    const [task] = await orgDb.query((tx) =>
      tx
        .insert(tasks)
        .values({
          id,
          orgId,
          projectId: project.id,
          title,
          description: input.description,
          stageId: "TODO",
          stageKind: "TODO",
          stageVisit: 1,
          status: "READY",
          configHash,
          configSnapshot: config,
          stageEnteredAt: new Date(),
        })
        .returning(),
    );

    this.ctx.deps.bus.bindTaskScope(id, orgId, project.id);
    const created = requireReturnedRow(task, "task insert");
    await this.emitTaskCreated(created);
    return created;
  }

  private async emitTaskCreated(task: TaskRow): Promise<void> {
    const boardTask: BoardTask = {
      ...toTaskSummary(task),
      activeRunKind: null,
      activeReviewerId: null,
      activeComponentId: null,
      pendingQuestion: null,
      pendingApprovalId: null,
    };
    await this.ctx.deps.bus.emit(task.id, "TASK_CREATED", { task: boardTask }, {
      orgId: task.orgId,
      projectId: task.projectId,
    });
  }

  private async throwIfDuplicate(
    orgId: string,
    projectId: string,
    pullNumber?: number,
    issueNumber?: number,
    force?: boolean,
    branchName?: string,
  ): Promise<void> {
    const isPrOrBranch = pullNumber != null || Boolean(branchName);
    if (force && !isPrOrBranch) return;
    const conditions: ReturnType<typeof eq>[] = [];
    if (pullNumber != null) conditions.push(eq(tasks.pullRequestNumber, pullNumber));
    if (issueNumber != null && !force) conditions.push(eq(tasks.issueNumber, issueNumber));
    if (branchName) conditions.push(eq(tasks.branchName, branchName));
    if (conditions.length === 0) return;

    const [existing] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select({ id: tasks.id, title: tasks.title, stageId: tasks.stageId })
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.projectId, projectId), orConditions(conditions)))
        .limit(1),
    );

    if (existing) {
      const ref =
        pullNumber != null ? `PR #${pullNumber}` : issueNumber != null ? `issue #${issueNumber}` : `branch ${branchName}`;
      const hint = isPrOrBranch
        ? " PR and branch ownership is exclusive (force cannot bypass it); retry or retry-with-new-branch the existing task instead."
        : " Pass force:true to create another anyway.";
      throw new HttpError(
        409,
        `A task for ${ref} already exists (${existing.title} · ${existing.stageId}).${hint}`,
        DUPLICATE_TASK_ERROR_CODE,
      );
    }
  }

  async activeTasks(orgId: string, projectId?: string): Promise<TaskRow[]> {
    const baseCond = and(eq(tasks.orgId, orgId), activeTasksCondition());
    const cond = projectId ? and(eq(tasks.projectId, projectId), baseCond) : baseCond;
    return this.ctx.deps.dbScope.forOrg(orgId).query((tx) => tx.select().from(tasks).where(cond).orderBy(asc(tasks.createdAt)));
  }

  async orgActiveTaskCount(orgId: string): Promise<number> {
    const active = await this.activeTasks(orgId);
    return active.length;
  }

  async start(orgId: string, taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const { updatedTask, firstStage, config, project } = await this.ctx.deps.dbScope.system().transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${GLOBAL_START_LOCK_KEY})`);

      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!task) throw new HttpError(404, "Task not found");
      if (task.stageKind !== "TODO" || task.status !== "READY") {
        throw new HttpError(409, `Task cannot be started from ${task.stageId} (${task.status})`);
      }

      // FOR SHARE: a concurrent repository change (which locks the row and refuses while Tasks are in
      // flight) either sees this Task as started or is fully applied before the snapshot below.
      const [project] = await tx
        .select()
        .from(projects)
        .where(and(eq(projects.orgId, orgId), eq(projects.id, task.projectId)))
        .for("share")
        .limit(1);
      if (!project) throw new HttpError(404, `Project not found: ${task.projectId}`);
      if (project.archivedAt) {
        throw new HttpError(409, `Project "${project.name}" is archived. Restore it before starting tasks.`);
      }

      await this.ctx.peers.capacity.assertTaskCapacity(tx, orgId, project, task.id);

      const config = ProjectConfigV3Schema.parse(project.config);
      const firstStage = config.pipeline[0];
      if (!firstStage) {
        throw new HttpError(409, `Project "${project.name}" pipeline has no stages.`);
      }
      const now = new Date();
      // Persist the primary repo row first so the snapshot always carries a stored (stable) repo key,
      // never one synthesized from the repository's current name.
      await syncProjectPrimaryRepo(tx, project);
      const repoSnapshot = toRepoSnapshot(await loadProjectRepos(tx, project));

      const [updated] = await tx
        .update(tasks)
        .set({
          configHash: project.configHash,
          configSnapshot: config,
          repoSnapshot,
          stageId: firstStage.id,
          stageKind: firstStage.kind,
          stageVisit: 1,
          status: "RUNNING",
          stageEnteredAt: now,
          error: null,
          updatedAt: now,
        })
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, task.id), eq(tasks.stageKind, "TODO"), eq(tasks.status, "READY")))
        .returning();
      if (!updated) {
        throw new HttpError(409, `Task cannot be started from ${task.stageId} (${task.status})`);
      }

      return { updatedTask: updated, firstStage, config, project };
    });

    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const scope = { orgId, projectId: project.id };
    this.ctx.deps.bus.bindTaskScope(updatedTask.id, orgId, project.id);

    // The Task is committed RUNNING from here on: a failure to load the runtime must fail it, not strand it.
    let runtime: ProjectRuntime;
    try {
      runtime = await this.ctx.deps.registry.forProject(orgId, project.id);
    } catch (err) {
      return orgDb.query(async (tx) => {
        await failTask(
          updatedTask.id,
          `Failed to load the project runtime: ${errorMessage(err)}. Retry to start the stage again.`,
          tx,
          this.ctx.deps.bus,
          { stageId: firstStage.id, stageVisit: 1 },
        );
        return requireTask(orgId, updatedTask.id, tx, this.ctx.deps.bus);
      });
    }
    let currentTask = updatedTask;

    if (config.vcs.createIssueOnTask && !currentTask.issueNumber) {
      const token = await resolveVcsTokenOrFake(runtime, `task ${currentTask.id}`);
      if (token) {
        try {
          const issue = await runtime.vcs.createIssue(
            {
              owner: runtime.primaryRepo.owner,
              repo: runtime.primaryRepo.repo,
              title: currentTask.title,
              body: `${currentTask.description || "_No description._"}\n\n---\nOpened by the SDLC control plane: ${this.ctx.controlPlanePublicUrl}/tasks/${currentTask.id}`,
            },
            token,
          );
          currentTask = await orgDb.query((tx) =>
            updateTask(currentTask.id, { issueNumber: issue.number, issueUrl: issue.url }, tx),
          );
        } catch (err) {
          return orgDb.query(async (tx) => {
            await failTask(
              currentTask.id,
              `Failed to create GitHub issue: ${errorMessage(err)}`,
              tx,
              this.ctx.deps.bus,
              { stageId: firstStage.id, stageVisit: 1 },
            );
            return requireTask(orgId, currentTask.id, tx, this.ctx.deps.bus);
          });
        }
      }
    }

    await this.ctx.deps.bus.emit(
      currentTask.id,
      "TASK_STAGE_CHANGED",
      {
        fromStageId: "TODO",
        fromStageKind: "TODO",
        toStageId: firstStage.id,
        toStageKind: firstStage.kind,
        stageVisit: 1,
        status: "RUNNING",
      },
      scope,
    );
    await this.ctx.deps.bus.emit(
      currentTask.id,
      "STAGE_ENTERED",
      { stageId: firstStage.id, stageKind: firstStage.kind, stageVisit: 1 },
      scope,
    );

    await this.ctx.withTaskChain(currentTask.id, async () => {
      const fresh = await orgDb.query((tx) => getTask(orgId, currentTask.id, tx, this.ctx.deps.bus));
      if (!fresh || fresh.status !== "RUNNING" || fresh.stageId !== firstStage.id || fresh.stageVisit !== 1) {
        return;
      }
      await this.ctx.peers.flow.dispatchStageOrFail(fresh, runtime, config);
    });
    return orgDb.query((tx) => requireTask(orgId, currentTask.id, tx, this.ctx.deps.bus));
  }

  async retry(orgId: string, taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const preTask = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
    const scope = { orgId, projectId: preTask.projectId };
    const runtime = await this.ctx.deps.registry.forProject(orgId, preTask.projectId);
    const config = parseSnapshotConfig(preTask.configSnapshot) ?? runtime.config;

    const claimed = await this.ctx.peers.capacity.capacityTransaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!task) throw new HttpError(404, "Task not found");
      const retryable = retryAvailability(toTaskSummary(task));
      if (!retryable.allowed) throw new HttpError(409, retryable.reason);

      const now = new Date();

      if (task.stageKind === "DEPLOY") {
        await tx
          .update(deployments)
          .set({ status: "PENDING", error: null, lastPolledAt: null })
          .where(
            and(
              eq(deployments.taskId, taskId),
              eq(deployments.stageId, task.stageId),
              eq(deployments.stageVisit, task.stageVisit),
              inArray(deployments.status, ["FAILED", "TIMED_OUT"]),
            ),
          );
        const [updated] = await tx
          .update(tasks)
          .set({ status: "RUNNING", error: null, stageEnteredAt: now, updatedAt: now })
          .where(and(eq(tasks.id, taskId), eq(tasks.status, "FAILED"), eq(tasks.stageId, task.stageId), eq(tasks.stageVisit, task.stageVisit)))
          .returning();
        if (!updated) throw new HttpError(409, "Task state changed concurrently.");
        return { mode: "deploy" as const, prev: task, updated, approvedHumanStage: null };
      }

      if (task.stageKind === "HUMAN_REVIEW") {
        const [latestAp] = await tx
          .select()
          .from(approvals)
          .where(
            and(
              eq(approvals.taskId, taskId),
              eq(approvals.stageId, task.stageId),
              eq(approvals.stageVisit, task.stageVisit),
            ),
          )
          .orderBy(desc(approvals.createdAt))
          .limit(1);

        const [updated] = await tx
          .update(tasks)
          .set({ status: "RUNNING", error: null, updatedAt: now })
          .where(and(eq(tasks.id, taskId), eq(tasks.status, "FAILED"), eq(tasks.stageId, task.stageId), eq(tasks.stageVisit, task.stageVisit)))
          .returning();
        if (!updated) throw new HttpError(409, "Task state changed concurrently.");

        const stage = config.pipeline.find((s) => s.id === task.stageId);
        const approvedHumanStage =
          latestAp?.status === "APPROVED" && stage?.kind === "HUMAN_REVIEW" ? stage : null;
        return { mode: "human" as const, prev: task, updated, approvedHumanStage };
      }

      // DEPLOY holds no slot and a HUMAN_REVIEW retry only re-opens the approval or finishes an already
      // approved merge; every other retry re-runs an executing stage and must fit under the caps.
      await this.ctx.peers.capacity.assertCapacityForResume(tx, task, task.stageKind);
      const nextVisit = await nextStageVisit(taskId, task.stageId, tx);
      const [updated] = await tx
        .update(tasks)
        .set({ status: "RUNNING", error: null, stageVisit: nextVisit, stageEnteredAt: now, updatedAt: now })
        .where(and(eq(tasks.id, taskId), eq(tasks.status, "FAILED"), eq(tasks.stageId, task.stageId), eq(tasks.stageVisit, task.stageVisit)))
        .returning();
      if (!updated) throw new HttpError(409, "Task state changed concurrently.");
      return { mode: "stage" as const, prev: task, updated, approvedHumanStage: null };
    });

    await this.ctx.deps.bus.emit(
      taskId,
      "TASK_RETRIED",
      { stageId: claimed.prev.stageId, stageKind: claimed.prev.stageKind, previousError: claimed.prev.error },
      scope,
    );

    if (claimed.mode === "deploy") {
      await this.ctx.deps.bus.emit(
        taskId,
        "TASK_STATUS_CHANGED",
        { status: "RUNNING", from: "FAILED", to: "RUNNING", stageId: claimed.prev.stageId, stageKind: claimed.prev.stageKind },
        scope,
      );
      await this.ctx.withTaskChain(taskId, () => this.ctx.peers.flow.dispatchStageOrFail(claimed.updated, runtime, config));
      return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
    }

    if (claimed.mode === "human") {
      if (claimed.approvedHumanStage) {
        const humanStage = claimed.approvedHumanStage;
        await this.ctx.withTaskChain(taskId, () =>
          this.ctx.peers.humanReview.completeApprovedHumanReview(claimed.updated, runtime, config, humanStage),
        );
      } else {
        await this.ctx.withTaskChain(taskId, () => this.ctx.peers.flow.dispatchStageOrFail(claimed.updated, runtime, config));
      }
      return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
    }

    await this.ctx.deps.bus.emit(
      taskId,
      "TASK_STATUS_CHANGED",
      {
        status: "RUNNING",
        from: "FAILED",
        to: "RUNNING",
        stageId: claimed.updated.stageId,
        stageKind: claimed.updated.stageKind,
        stageVisit: claimed.updated.stageVisit,
      },
      scope,
    );
    await this.ctx.withTaskChain(taskId, () => this.ctx.peers.flow.dispatchStageOrFail(claimed.updated, runtime, config));
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
  }

  /**
   * Retry with a fresh branch: generates `-r2` / `-r3` avoiding collision,
   * clears PR refs, resets to the DEVELOPMENT stage (`stageVisit + 1`), and dispatches DEVELOPMENT.
   */
  async retryWithNewBranch(orgId: string, taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const task = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
    const scope = { orgId, projectId: task.projectId };
    const retryable = retryWithNewBranchAvailability(toTaskSummary(task));
    if (!retryable.allowed) throw new HttpError(409, retryable.reason);

    const runtime = await this.ctx.deps.registry.forProject(orgId, task.projectId);
    const config = parseSnapshotConfig(task.configSnapshot) ?? runtime.config;
    const devStage =
      this.ctx.peers.flow.findPrecedingDevelopmentStage(config.pipeline, task.stageId) ??
      config.pipeline.find((s): s is Extract<StageConfig, { kind: "DEVELOPMENT" }> => s.kind === "DEVELOPMENT");

    if (!devStage) {
      throw new HttpError(409, "Pipeline has no DEVELOPMENT stage to retry on a new branch.");
    }

    const token = await resolveVcsTokenOrFake(runtime, `task ${task.id}`);
    let candidate = nextRetryBranchName(
      task.branchName,
      task.id,
      task.title,
      config.vcs.branchTemplate,
      task.issueNumber,
    );
    const retryRepo = this.ctx.peers.launcher.repoForTask(task, runtime);
    if (token) {
      for (let i = 0; i < 10; i += 1) {
        const exists = await runtime.vcs
          .branchExists({ owner: retryRepo.owner, repo: retryRepo.repo, branch: candidate }, token)
          .catch(() => false);
        if (!exists) break;
        candidate = nextRetryBranchName(candidate, task.id, task.title, config.vcs.branchTemplate, task.issueNumber);
      }
    }

    const claimed = await this.ctx.peers.capacity.capacityTransaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [fresh] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!fresh) throw new HttpError(404, "Task not found");
      const freshRetryable = retryWithNewBranchAvailability(toTaskSummary(fresh));
      if (!freshRetryable.allowed) throw new HttpError(409, freshRetryable.reason);
      await this.ctx.peers.capacity.assertCapacityForResume(tx, fresh, "DEVELOPMENT");

      const nextVisit = await nextStageVisit(fresh.id, devStage.id, tx);
      const updated = await transitionStageInTx(
        fresh,
        { stageId: devStage.id, stageKind: "DEVELOPMENT", stageVisit: nextVisit, status: "RUNNING" },
        {
          branchName: candidate,
          pullRequestNumber: null,
          pullRequestUrl: null,
        },
        tx,
        { allowFromFailed: true },
      );
      if (!updated) throw new HttpError(409, "Task state changed concurrently.");
      return { prev: fresh, updated };
    });

    await this.ctx.deps.bus.emit(
      taskId,
      "TASK_RETRIED",
      {
        stageId: claimed.prev.stageId,
        stageKind: claimed.prev.stageKind,
        previousError: claimed.prev.error,
        newBranch: candidate,
      },
      scope,
    );
    await emitStageTransitionEvents(
      claimed.prev,
      {
        stageId: devStage.id,
        stageKind: "DEVELOPMENT",
        stageVisit: claimed.updated.stageVisit,
        status: "RUNNING",
      },
      this.ctx.deps.bus,
    );

    await this.ctx.withTaskChain(taskId, () => this.ctx.peers.flow.dispatchStageOrFail(claimed.updated, runtime, config));
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
  }

  async sendBackToDevelopment(orgId: string, taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const task = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
    const config = parseSnapshotConfig(task.configSnapshot);
    const sendable = sendBackAvailability(toTaskSummary(task), { configSnapshot: config });
    if (!sendable.allowed) throw new HttpError(409, sendable.reason);

    const runtime = await this.ctx.deps.registry.forProject(orgId, task.projectId);
    const effectiveConfig = config ?? runtime.config;
    const devStage = this.ctx.peers.flow.findPrecedingDevelopmentStage(effectiveConfig.pipeline, task.stageId);
    if (!devStage) {
      throw new HttpError(409, "Pipeline has no earlier DEVELOPMENT stage to send back to.");
    }

    let feedback = "Sent back to Development by operator.";
    if (task.stageKind === "AGENT_REVIEW") {
      const cycleReviews = await orgDb.query((tx) => reviewsForLatestReviewCycle(task.id, tx));
      feedback = formatReviewRejectFeedback("Sent back to Development by operator", cycleReviews);
    } else {
      const [latestTr] = await orgDb.query((tx) =>
        tx
          .select()
          .from(testRuns)
          .where(and(eq(testRuns.taskId, task.id), ne(testRuns.status, "CANCELLED")))
          .orderBy(desc(testRuns.createdAt))
          .limit(1),
      );
      if (latestTr) {
        feedback = latestTr.summaryMarkdown || latestTr.error || `Stage ${task.stageId} failed (exit ${latestTr.exitCode ?? "?"}).`;
      }
    }

    const transitioned = await this.ctx.withTaskChain(taskId, () =>
      this.ctx.peers.flow.jumpToStage(task, runtime, effectiveConfig, devStage, {
        pendingFeedback: feedback,
        allowFromFailed: true,
        enforceCapacity: true,
      }),
    );
    if (!transitioned) {
      throw new HttpError(409, "Task state changed concurrently.");
    }
    await this.ctx.preview.stopPreview(orgId, taskId, "Sent back to Development").catch(() => undefined);
    return orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
  }

  async stop(orgId: string, taskId: string): Promise<TaskRow> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const stopped = await this.ctx.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await acquireTaskLock(tx, taskId);
      const [task] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .for("update")
        .limit(1);
      if (!task) throw new HttpError(404, "Task not found");
      const stoppable = stopAvailability(task);
      if (!stoppable.allowed) throw new HttpError(409, stoppable.reason);

      const now = new Date();
      const [updated] = await tx
        .update(tasks)
        .set({ status: "FAILED", error: "Stopped by operator", updatedAt: now })
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId), inArray(tasks.status, ["RUNNING", "PAUSED"])))
        .returning();
      if (!updated) throw new HttpError(409, "Task is no longer RUNNING or PAUSED.");

      const cancelledPatch = { status: "CANCELLED" as const, completedAt: now, error: "Stopped by operator" };
      const [cancelledAgent, cancelledTest] = await Promise.all([
        tx
          .update(agentRuns)
          .set({
            ...cancelledPatch,
            controlState: "CANCEL_REQUESTED" as RunControlState,
            pausedAt: null,
          })
          .where(and(eq(agentRuns.taskId, taskId), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
          .returning({
            id: agentRuns.id,
            stageId: agentRuns.stageId,
            executionRef: agentRuns.executionRef,
            sandboxId: agentRuns.sandboxId,
          }),
        tx
          .update(testRuns)
          .set(cancelledPatch)
          .where(and(eq(testRuns.taskId, taskId), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
          .returning({
            id: testRuns.id,
            stageId: testRuns.stageId,
            executionRef: testRuns.executionRef,
            sandboxId: testRuns.sandboxId,
          }),
      ]);

      if (cancelledAgent.length > 0) {
        await tx
          .update(agentRunCommands)
          .set({ status: "SUPERSEDED" })
          .where(
            and(
              inArray(
                agentRunCommands.agentRunId,
                cancelledAgent.map((r) => r.id),
              ),
              inArray(agentRunCommands.status, ["PENDING", "ACKED"]),
            ),
          );
      }

      return { prev: task, updated, cancelledAgent, cancelledTest };
    });

    await this.ctx.peers.cleanup.cleanupCancelledRuns(orgId, taskId, stopped.cancelledAgent, stopped.cancelledTest);
    await this.ctx.preview.stopPreview(orgId, taskId, "Task stopped by operator").catch(() => undefined);
    await this.ctx.sandboxManager
      .stopSandboxForTask(orgId, taskId, "Stopped by operator", { saveHandoff: true })
      .catch(() => undefined);

    const scope = { orgId, projectId: stopped.prev.projectId };
    await this.ctx.deps.bus.emit(
      taskId,
      "TASK_STATUS_CHANGED",
      {
        status: "FAILED",
        from: stopped.prev.status,
        to: "FAILED",
        stageId: stopped.prev.stageId,
        stageKind: stopped.prev.stageKind,
        stageVisit: stopped.prev.stageVisit,
      },
      scope,
    );
    await this.ctx.deps.bus.emit(
      taskId,
      "TASK_FAILED",
      {
        stageId: stopped.prev.stageId,
        stageKind: stopped.prev.stageKind,
        stageVisit: stopped.prev.stageVisit,
        error: "Stopped by operator",
      },
      scope,
    );

    return stopped.updated;
  }

  async deleteTask(orgId: string, taskId: string, input: DeleteTaskInput): Promise<DeleteTaskResult> {
    const orgDb = this.ctx.deps.dbScope.forOrg(orgId);
    const task = await orgDb.query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));

    if (task.status === "RUNNING" || task.status === "PAUSED") {
      await this.stop(orgId, taskId).catch(() => undefined);
    }
    await this.ctx.peers.cleanup.cancelActiveRuns(orgId, taskId, "Task deleted");
    await this.ctx.peers.cleanup.flushPendingStopsForTask(taskId);
    await this.ctx.preview.stopPreview(orgId, taskId, "Task deleted").catch(() => undefined);
    await this.ctx.sandboxManager.stopSandboxesForTask(orgId, taskId, "Task deleted").catch(() => undefined);

    let issuesClosed = 0;
    let pullRequestsClosed = 0;
    if (
      (input.closePullRequest && task.pullRequestNumber && !task.mergedCommitSha) ||
      (input.closeIssue && task.issueNumber)
    ) {
      const runtime = await this.ctx.deps.registry.forProject(orgId, task.projectId);
      const token = await resolveVcsTokenOrFake(runtime, `task ${task.id}`);
      if (token) {
        if (input.closePullRequest && task.pullRequestNumber && !task.mergedCommitSha) {
          await runtime.vcs
            .closePullRequest(
              { ...this.ctx.peers.launcher.repoForTask(task, runtime), pullNumber: task.pullRequestNumber },
              token,
            )
            .then(() => {
              pullRequestsClosed += 1;
            })
            .catch(() => undefined);
        }
        if (input.closeIssue && task.issueNumber) {
          await runtime.vcs
            .closeIssue(
              { owner: runtime.primaryRepo.owner, repo: runtime.primaryRepo.repo, issueNumber: task.issueNumber },
              token,
            )
            .then(() => {
              issuesClosed += 1;
            })
            .catch(() => undefined);
        }
      }
    }

    await this.ctx.deps.bus.emit(taskId, "TASK_DELETED", { title: task.title }, { orgId, projectId: task.projectId });
    await orgDb.query((tx) => tx.delete(tasks).where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId))));
    await TenantArtifactStore.forOrg(this.ctx.deps.artifacts, orgId).deletePrefix(`tasks/${taskId}/`).catch(() => undefined);
    this.ctx.dropTaskState(taskId);
    this.ctx.deps.bus.unbindTask(taskId);
    return { id: task.id, title: task.title, issuesClosed, pullRequestsClosed };
  }
}
