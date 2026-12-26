import { and, desc, eq, inArray, lte, notInArray, sql } from "drizzle-orm";
import { agentRuns, approvals, deployments, questions, tasks, testRuns } from "../../db/schema.js";
import { errorMessage } from "../../errors.js";
import type { ProjectRuntime } from "../../integrations/project-registry.js";
import { TIMEOUTS } from "../deps.js";
import { isControlPlaneTestRunRef } from "../github-checks.js";
import { acquireTaskLock, failTask, parseSnapshotConfig } from "../tasks.js";
import type { WorkflowContext } from "./context.js";

/** Recovery after restart and periodic reconciliation: run liveness, stalled Tasks, deploy / checks polling. */
export class RunReconciler {
  constructor(private readonly ctx: WorkflowContext) {}

  async recover(): Promise<void> {
    const sysDb = this.ctx.deps.dbScope.system();
    const survivesRestart = this.ctx.deps.executionPlane.capabilities.survivesApiRestart;
    const interrupted = {
      status: "CANCELLED" as const,
      completedAt: new Date(),
      error: survivesRestart
        ? "API process restarted; worker no longer running"
        : "API process restarted",
    };

    if (!survivesRestart) {
      await sysDb.query(async (tx) => {
        await tx
          .update(agentRuns)
          .set({ ...interrupted, pausedAt: null, controlState: "RUNNING" })
          .where(inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"]));
        await tx
          .update(testRuns)
          .set(interrupted)
          .where(inArray(testRuns.status, ["QUEUED", "RUNNING"]));
      });
    } else {
      await this.adoptOrCancelRunningRuns(interrupted);
    }

    const unpauseConditions = [
      eq(tasks.status, "PAUSED"),
      notInArray(tasks.stageKind, ["TODO", "DONE"]),
    ];
    if (this.ctx.state.adoptedTaskIds.size > 0) {
      unpauseConditions.push(notInArray(tasks.id, [...this.ctx.state.adoptedTaskIds]));
    }
    const open = await sysDb.query(async (tx) => {
      await tx
        .update(tasks)
        .set({ status: "RUNNING", updatedAt: new Date() })
        .where(and(...unpauseConditions));

      return tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.status, "RUNNING"), notInArray(tasks.stageKind, ["TODO", "DONE"])));
    });

    for (const t of open) {
      if (this.ctx.state.adoptedTaskIds.has(t.id)) continue;
      await this.ctx.withTaskChain(t.id, () => this.ctx.peers.flow.dispatchStage(t)).catch((err) => {
        console.error(`[workflow] recover(${t.id}) failed:`, err);
      });
    }
    this.ctx.state.adoptedTaskIds.clear();
  }

  /**
   * For execution planes whose workers outlive the API (Fargate), re-adopt runs
   * that are still RUNNING and cancel only the ones whose task is gone.
   */
  private async adoptOrCancelRunningRuns(interrupted: {
    status: "CANCELLED";
    completedAt: Date;
    error: string;
  }): Promise<void> {
    const sysDb = this.ctx.deps.dbScope.system();
    const [activeAgents, activeTests] = await sysDb.query((tx) =>
      Promise.all([
        tx
          .select()
          .from(agentRuns)
          .where(inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])),
        tx
          .select()
          .from(testRuns)
          .where(inArray(testRuns.status, ["QUEUED", "RUNNING"])),
      ]),
    );

    const adoptedTaskIds = new Set<string>();

    for (const run of activeAgents) {
      const alive = run.executionRef
        ? (await this.ctx.deps.executionPlane.inspect(run.executionRef).catch(() => null))?.state === "RUNNING"
        : false;
      if (alive) {
        const spec = await this.ctx.peers.launcher.getRunSpec(run.id).catch(() => null);
        if (spec) {
          adoptedTaskIds.add(run.taskId);
          continue;
        }
      }
      await this.ctx.deps.dbScope.forOrg(run.orgId).query((tx) =>
        tx
          .update(agentRuns)
          .set({ ...interrupted, pausedAt: null, controlState: "RUNNING" })
          .where(eq(agentRuns.id, run.id)),
      );
    }

    for (const run of activeTests) {
      if (isControlPlaneTestRunRef(run.executionRef)) {
        adoptedTaskIds.add(run.taskId);
        continue;
      }
      const alive = run.executionRef
        ? (await this.ctx.deps.executionPlane.inspect(run.executionRef).catch(() => null))?.state === "RUNNING"
        : false;
      if (alive) {
        const spec = await this.ctx.peers.launcher.getRunSpec(run.id).catch(() => null);
        if (spec) {
          adoptedTaskIds.add(run.taskId);
          continue;
        }
      }
      await this.ctx.deps.dbScope.forOrg(run.orgId).query((tx) =>
        tx
          .update(testRuns)
          .set(interrupted)
          .where(eq(testRuns.id, run.id)),
      );
    }

    this.ctx.state.adoptedTaskIds = adoptedTaskIds;
  }

  async pollDeployments(): Promise<void> {
    const rows = await this.ctx.deps.dbScope
      .system()
      .query((tx) =>
        tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.stageKind, "DEPLOY"), eq(tasks.status, "RUNNING"))),
      );

    for (const task of rows) {
      await this.ctx.withTaskChain(task.id, async () => {
        const fresh = await this.ctx.deps.dbScope
          .forOrg(task.orgId)
          .query((tx) =>
            tx
              .select()
              .from(tasks)
              .where(and(eq(tasks.orgId, task.orgId), eq(tasks.id, task.id)))
              .limit(1)
              .then((r) => r[0]),
          );
        if (!fresh || fresh.stageKind !== "DEPLOY" || fresh.status !== "RUNNING") return;
        let runtime: ProjectRuntime;
        try {
          runtime = await this.ctx.deps.registry.forProject(fresh.orgId, fresh.projectId);
        } catch (err) {
          // Without a runtime nothing can be polled, but the deploy deadline still applies.
          if (Date.now() - fresh.stageEnteredAt.getTime() > TIMEOUTS.DEPLOYMENT) {
            await this.ctx.deps.dbScope.forOrg(fresh.orgId).query((tx) =>
              failTask(
                fresh.id,
                `Deployment not live within 15 minutes (project runtime unavailable: ${errorMessage(err)})`,
                tx,
                this.ctx.deps.bus,
                { stageId: fresh.stageId, stageVisit: fresh.stageVisit },
              ),
            );
            return;
          }
          throw err;
        }
        const config = parseSnapshotConfig(fresh.configSnapshot) ?? runtime.config;
        await this.ctx.peers.deployStage.evaluateDeployStage(fresh, runtime, config);
      }).catch((err) => {
        console.error(`[workflow] pollDeployments(${task.id}) failed:`, err);
      });
    }
  }

  async pollGitHubChecks(): Promise<void> {
    const rows = await this.ctx.deps.dbScope
      .system()
      .query((tx) =>
        tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.stageKind, "GITHUB_CHECKS"), eq(tasks.status, "RUNNING"))),
      );

    for (const task of rows) {
      await this.ctx.withTaskChain(task.id, async () => {
        const fresh = await this.ctx.deps.dbScope
          .forOrg(task.orgId)
          .query((tx) =>
            tx
              .select()
              .from(tasks)
              .where(and(eq(tasks.orgId, task.orgId), eq(tasks.id, task.id)))
              .limit(1)
              .then((r) => r[0]),
          );
        if (!fresh || fresh.stageKind !== "GITHUB_CHECKS" || fresh.status !== "RUNNING") return;
        const runtime = await this.ctx.deps.registry.forProject(fresh.orgId, fresh.projectId);
        const config = parseSnapshotConfig(fresh.configSnapshot) ?? runtime.config;
        const stage = config.pipeline.find((s) => s.id === fresh.stageId);
        if (!stage || stage.kind !== "GITHUB_CHECKS") return;
        await this.ctx.peers.githubChecksStage.evaluateGitHubChecksStage(fresh, runtime, config, stage);
      }).catch((err) => {
        console.error(`[workflow] pollGitHubChecks(${task.id}) failed:`, err);
      });
    }
  }

  async reconcileActiveRuns(): Promise<void> {
    const sysDb = this.ctx.deps.dbScope.system();
    const [liveAgents, liveTests] = await sysDb.query((tx) =>
      Promise.all([
        tx
          .select()
          .from(agentRuns)
          .where(inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])),
        tx
          .select()
          .from(testRuns)
          .where(inArray(testRuns.status, ["QUEUED", "RUNNING"])),
      ]),
    );

    const activeRefs = [...liveAgents, ...liveTests];
    const activeIds = new Set(activeRefs.map((r) => r.id));
    for (const trackedId of this.ctx.state.missingOrExitedSince.keys()) {
      if (!activeIds.has(trackedId)) {
        this.ctx.state.missingOrExitedSince.delete(trackedId);
      }
    }

    const now = Date.now();
    const { maxPausedRunMin } = this.ctx.deps.settings.workflow;
    const maxPausedMs = maxPausedRunMin * 60_000;
    const cancelledPauseRunIds = new Set<string>();

    for (const run of liveAgents) {
      const pausedSince = run.pausedAt ?? run.startedAt ?? run.createdAt;
      if (run.status === "PAUSED" && now - pausedSince.getTime() > maxPausedMs) {
        cancelledPauseRunIds.add(run.id);
        this.ctx.state.missingOrExitedSince.delete(run.id);
        await this.ctx.peers.callbacks.onWorkerComplete(run.id, {
          runId: run.id,
          status: "CANCELLED",
          exitCode: 1,
          error: `Paused run exceeded ${maxPausedRunMin}m idle limit`,
          opencodeSessionId: run.opencodeSessionId,
          durationMs: run.startedAt ? Math.max(0, now - run.startedAt.getTime()) : null,
          planner: null,
          review: null,
          testSummary: null,
          commandResults: [],
          commitSha: null,
          changedFiles: [],
          artifacts: [],
          usage: null,
        }).catch((err) => {
          console.error(`[workflow] reconcile paused-timeout onWorkerComplete(${run.id}) failed:`, err);
        });
        if (run.sandboxId) {
          await this.ctx.sandboxManager
            .sendRunControl(run.sandboxId, {
              type: "RUN_CONTROL",
              runId: run.id,
              kind: "CANCEL",
              message: `Paused run exceeded ${maxPausedRunMin}m idle limit`,
            })
            .catch(() => undefined);
          await this.ctx.sandboxManager.onRunCompleted(run.sandboxId, run.id).catch(() => undefined);
        } else if (run.executionRef) {
          const pending = this.ctx.state.pendingStopTimers.get(run.executionRef);
          if (pending) {
            clearTimeout(pending.timer);
            this.ctx.state.pendingStopTimers.delete(run.executionRef);
          }
          await this.ctx.peers.cleanup.stopExecutionTracked(run.taskId, run.executionRef);
        }
      }
    }

    for (const run of activeRefs) {
      if (isControlPlaneTestRunRef(run.executionRef)) {
        this.ctx.state.missingOrExitedSince.delete(run.id);
        continue;
      }
      if (cancelledPauseRunIds.has(run.id)) {
        continue;
      }
      if (this.ctx.state.inFlightLaunches.has(run.id)) {
        this.ctx.state.missingOrExitedSince.delete(run.id);
        continue;
      }

      if (!run.executionRef) {
        const startedMs = (run.startedAt ?? run.createdAt).getTime();
        if (now - startedMs < this.ctx.reconcileGraceMs) {
          continue;
        }
        const firstSeen = this.ctx.state.missingOrExitedSince.get(run.id);
        if (firstSeen === undefined) {
          this.ctx.state.missingOrExitedSince.set(run.id, now);
          continue;
        }
        if (now - firstSeen < this.ctx.reconcileGraceMs) {
          continue;
        }
        this.ctx.state.missingOrExitedSince.delete(run.id);
        await this.ctx.peers.callbacks.onWorkerComplete(run.id, {
          runId: run.id,
          status: "FAILED",
          exitCode: 1,
          error: "Worker run never received an execution reference",
          opencodeSessionId: null,
          durationMs: Math.max(0, now - startedMs),
          planner: null,
          review: null,
          testSummary: null,
          commandResults: [],
          commitSha: null,
          changedFiles: [],
          artifacts: [],
          usage: null,
        }).catch((err) => {
          console.error(`[workflow] reconcile missing-ref onWorkerComplete(${run.id}) failed:`, err);
        });
        continue;
      }

      let execStatus;
      try {
        execStatus = await this.ctx.deps.executionPlane.inspect(run.executionRef);
      } catch {
        continue;
      }

      if (execStatus.state === "RUNNING") {
        this.ctx.state.missingOrExitedSince.delete(run.id);
        continue;
      }

      const isNonZeroExit = execStatus.state === "EXITED" && execStatus.exitCode !== 0;
      const isMissing = execStatus.state === "MISSING";
      const isCleanExitWithoutCallback = execStatus.state === "EXITED" && execStatus.exitCode === 0;

      if (!isNonZeroExit && !isMissing && !isCleanExitWithoutCallback) continue;

      const firstSeen = this.ctx.state.missingOrExitedSince.get(run.id);
      if (firstSeen === undefined) {
        this.ctx.state.missingOrExitedSince.set(run.id, now);
        continue;
      }

      if (now - firstSeen < this.ctx.reconcileGraceMs) {
        continue;
      }

      this.ctx.state.missingOrExitedSince.delete(run.id);
      const reason =
        execStatus.error ??
        (execStatus.state === "MISSING"
          ? "Worker execution disappeared without completion callback"
          : `Worker container exited (code ${execStatus.exitCode ?? "unknown"}) without completion callback`);

      await this.ctx.peers.callbacks.onWorkerComplete(run.id, {
        runId: run.id,
        status: "FAILED",
        exitCode: execStatus.exitCode ?? 1,
        error: reason,
        opencodeSessionId: null,
        durationMs: run.startedAt ? Math.max(0, now - run.startedAt.getTime()) : null,
        planner: null,
        review: null,
        testSummary: null,
        commandResults: [],
        commitSha: null,
        changedFiles: [],
        artifacts: [],
        usage: null,
      }).catch((err) => {
        console.error(`[workflow] reconcile onWorkerComplete(${run.id}) failed:`, err);
      });
      if (!run.sandboxId) {
        await this.ctx.deps.executionPlane.stop(run.executionRef).catch(() => undefined);
      } else {
        await this.ctx.sandboxManager.onRunCompleted(run.sandboxId, run.id).catch(() => undefined);
      }
    }

    const sweepIntervalMs = Math.min(60_000, this.ctx.stalledTaskThresholdMs / 4);
    if (Date.now() - this.ctx.state.lastStalledSweepAt >= sweepIntervalMs) {
      this.ctx.state.lastStalledSweepAt = Date.now();
      await this.failStalledTasks().catch((err) => {
        console.error("[workflow] stalled-task sweep failed:", err);
      });
    }
  }

  /**
   * Repair of last resort for Tasks that are RUNNING with nothing driving them (a step threw or the
   * process died between a committed transition and the next dispatch). A Task is failed as stalled
   * only when, under its advisory lock, it has been RUNNING and untouched for the whole threshold and
   * has no active run, no pending approval or question, no in-flight deployment, and no run that
   * finished within the threshold. FAILED is retryable, so Retry resumes the stage.
   * Returns the ids of the Tasks it failed.
   */
  async failStalledTasks(nowMs: number = Date.now()): Promise<string[]> {
    const cutoff = new Date(nowMs - this.ctx.stalledTaskThresholdMs);
    const thresholdMin = Math.max(1, Math.round(this.ctx.stalledTaskThresholdMs / 60_000));
    const candidates = await this.ctx.deps.dbScope.system().query((tx) =>
      tx
        .select({ id: tasks.id, orgId: tasks.orgId })
        .from(tasks)
        .where(
          and(
            eq(tasks.status, "RUNNING"),
            notInArray(tasks.stageKind, ["TODO", "DONE"]),
            lte(tasks.updatedAt, cutoff),
            lte(tasks.stageEnteredAt, cutoff),
          ),
        ),
    );

    const failedIds: string[] = [];
    for (const candidate of candidates) {
      // This process is in the middle of a step for the Task (the step may be a slow provider call).
      if (this.ctx.state.chains.has(candidate.id)) continue;
      try {
        const failed = await this.ctx.deps.dbScope.forOrg(candidate.orgId).transaction(async (tx) => {
          await acquireTaskLock(tx, candidate.id);
          const [task] = await tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.orgId, candidate.orgId), eq(tasks.id, candidate.id)))
            .for("update")
            .limit(1);
          if (!task || task.status !== "RUNNING" || task.stageKind === "TODO" || task.stageKind === "DONE") return null;
          if (task.updatedAt > cutoff || task.stageEnteredAt > cutoff) return null;

          const [activeAgent] = await tx
            .select({ id: agentRuns.id })
            .from(agentRuns)
            .where(and(eq(agentRuns.taskId, task.id), inArray(agentRuns.status, ["QUEUED", "RUNNING", "PAUSED"])))
            .limit(1);
          if (activeAgent) return null;
          const [activeTest] = await tx
            .select({ id: testRuns.id })
            .from(testRuns)
            .where(and(eq(testRuns.taskId, task.id), inArray(testRuns.status, ["QUEUED", "RUNNING"])))
            .limit(1);
          if (activeTest) return null;
          const [pendingApproval] = await tx
            .select({ id: approvals.id })
            .from(approvals)
            .where(and(eq(approvals.taskId, task.id), eq(approvals.status, "PENDING")))
            .limit(1);
          if (pendingApproval) return null;
          const [pendingQuestion] = await tx
            .select({ id: questions.id })
            .from(questions)
            .where(and(eq(questions.taskId, task.id), eq(questions.status, "PENDING")))
            .limit(1);
          if (pendingQuestion) return null;
          const [inFlightDeployment] = await tx
            .select({ id: deployments.id })
            .from(deployments)
            .where(
              and(
                eq(deployments.taskId, task.id),
                eq(deployments.stageId, task.stageId),
                eq(deployments.stageVisit, task.stageVisit),
                notInArray(deployments.status, ["LIVE", "FAILED", "TIMED_OUT"]),
              ),
            )
            .limit(1);
          if (inFlightDeployment) return null;

          // A run that finished recently may still be having its result processed (PR creation, review
          // settlement) by this or another API instance.
          const [lastAgent] = await tx
            .select({ completedAt: agentRuns.completedAt })
            .from(agentRuns)
            .where(and(eq(agentRuns.taskId, task.id), sql`${agentRuns.completedAt} is not null`))
            .orderBy(desc(agentRuns.completedAt))
            .limit(1);
          if (lastAgent?.completedAt && lastAgent.completedAt > cutoff) return null;
          const [lastTest] = await tx
            .select({ completedAt: testRuns.completedAt })
            .from(testRuns)
            .where(and(eq(testRuns.taskId, task.id), sql`${testRuns.completedAt} is not null`))
            .orderBy(desc(testRuns.completedAt))
            .limit(1);
          if (lastTest?.completedAt && lastTest.completedAt > cutoff) return null;

          const error = `Task stalled: it was RUNNING in stage "${task.stageId}" for more than ${thresholdMin} minute(s) with no active run, pending approval or question, or in-flight deployment. Retry to resume the stage.`;
          const [updated] = await tx
            .update(tasks)
            .set({ status: "FAILED", error, updatedAt: new Date() })
            .where(
              and(
                eq(tasks.id, task.id),
                eq(tasks.status, "RUNNING"),
                eq(tasks.stageId, task.stageId),
                eq(tasks.stageVisit, task.stageVisit),
              ),
            )
            .returning();
          return updated ? { prev: task, error } : null;
        });
        if (failed) {
          // Emitted after commit: the events FK would otherwise wait on the row lock held above.
          console.error(`[workflow] task ${candidate.id} failed as stalled in stage ${failed.prev.stageId}`);
          await this.ctx.peers.flow.emitTaskFailedEvents(failed.prev, failed.error);
          failedIds.push(candidate.id);
        }
      } catch (err) {
        console.error(`[workflow] stalled-task check for ${candidate.id} failed:`, err);
      }
    }
    return failedIds;
  }

  async reconcileSandboxes(): Promise<void> {
    await this.ctx.sandboxManager.reconcileSandboxes();
  }
}
