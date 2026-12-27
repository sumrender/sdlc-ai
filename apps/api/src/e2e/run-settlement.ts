import { and, eq, inArray } from "drizzle-orm";
import type { E2eRunDetailDto, WorkerCompletePayload, WorkerControlResponse } from "@sdlc-ai/shared";
import { TenantArtifactStore } from "../artifacts/store.js";
import { e2eRunArtifacts, e2eRuns, type E2eRunRow } from "../db/schema.js";
import { errorMessage, HttpError } from "../errors.js";
import { resolveVcsTokenOrFake } from "../integrations/vcs-token.js";
import { renderStandaloneE2eComment } from "../pipeline/pr-report.js";
import { isUuid } from "../pipeline/tasks.js";
import { isTerminalRunStatus, type E2eContext } from "./context.js";
import type { E2eReadModel } from "./read-model.js";
import type { E2eRunLogs } from "./run-logs.js";

/** Settles runs that a worker completes or an operator cancels, including cleanup for a deleted project. */
export class E2eRunSettlement {
  constructor(
    private readonly ctx: E2eContext,
    private readonly readModel: E2eReadModel,
    private readonly logs: E2eRunLogs,
  ) {}

  async getControl(runId: string): Promise<WorkerControlResponse | null> {
    if (!(await this.ctx.isE2eRun(runId))) return null;
    if (this.ctx.state.cancelledRuns.has(runId)) {
      return { controlState: "CANCEL_REQUESTED", commands: [] };
    }
    return { controlState: "RUNNING", commands: [] };
  }

  async onComplete(runId: string, payload: WorkerCompletePayload): Promise<void> {
    if (!isUuid(runId)) return;

    const row = await this.ctx.deps.dbScope.system().query(async (tx) => {
      const [found] = await tx.select().from(e2eRuns).where(eq(e2eRuns.id, runId)).limit(1);
      return found ?? null;
    });
    if (!row) return;

    const finalStatus: E2eRunRow["status"] = this.ctx.state.cancelledRuns.has(runId)
      ? "CANCELLED"
      : payload.status;
    let settledStatus: E2eRunRow["status"] = row.status;

    if (!isTerminalRunStatus(row.status)) {
      await this.logs.flushLogArtifact(row.orgId, runId).catch((err) => {
        console.warn(`[e2e] failed to flush log artifact for ${runId}: ${errorMessage(err)}`);
      });

      const now = new Date();
      const [updated] = await this.ctx.deps.dbScope.forOrg(row.orgId).query((tx) =>
        tx
          .update(e2eRuns)
          .set({
            status: finalStatus,
            exitCode: payload.exitCode,
            passed: payload.testSummary?.passed ?? null,
            failed: payload.testSummary?.failed ?? null,
            skipped: payload.testSummary?.skipped ?? null,
            durationMs: payload.durationMs,
            summaryMarkdown: payload.testSummary?.summaryMarkdown ?? null,
            commandResults: payload.commandResults ?? [],
            commitSha: payload.commitSha ?? row.commitSha,
            error: finalStatus === "CANCELLED" ? (payload.error ?? "Cancelled") : payload.error,
            completedAt: now,
            updatedAt: now,
          })
          // Status guard: a completion that arrives after the run was cancelled, timed out or failed
          // by the reconciler must not overwrite that terminal state.
          .where(
            and(
              eq(e2eRuns.orgId, row.orgId),
              eq(e2eRuns.id, runId),
              inArray(e2eRuns.status, ["QUEUED", "RUNNING"]),
            ),
          )
          .returning(),
      );

      if (updated) {
        settledStatus = updated.status;
      } else {
        const [current] = await this.ctx.deps.dbScope.forOrg(row.orgId).query((tx) =>
          tx
            .select({ status: e2eRuns.status })
            .from(e2eRuns)
            .where(and(eq(e2eRuns.orgId, row.orgId), eq(e2eRuns.id, runId)))
            .limit(1),
        );
        settledStatus = current?.status ?? row.status;
      }

      if (row.executionRef) {
        await this.ctx.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
      }

      if (updated && updated.postPrComment && updated.pullRequestNumber) {
        await this.postPrCommentForRun(updated).catch((err) => {
          console.warn(`[e2e] failed to post PR comment for ${runId}: ${errorMessage(err)}`);
        });
      }
    } else if (row.executionRef) {
      await this.ctx.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
    }

    this.ctx.releaseRunState(runId);
    this.ctx.state.cancelledRuns.delete(runId);
    this.ctx.emitDone(runId, settledStatus);
  }

  private async postPrCommentForRun(run: E2eRunRow): Promise<void> {
    if (!run.pullRequestNumber) return;
    const runtime = await this.ctx.deps.registry.forProject(run.orgId, run.projectId).catch((err: unknown) => {
      console.warn(`[e2e] project runtime unavailable for PR comment on ${run.id}: ${errorMessage(err)}`);
      return null;
    });
    if (!runtime) return;

    const token = await resolveVcsTokenOrFake(runtime, `E2E run ${run.id}`);
    if (!token) return;

    const arts = await this.ctx.deps.dbScope.forOrg(run.orgId).query((tx) =>
      tx
        .select()
        .from(e2eRunArtifacts)
        .where(and(eq(e2eRunArtifacts.orgId, run.orgId), eq(e2eRunArtifacts.e2eRunId, run.id))),
    );

    const body = renderStandaloneE2eComment({
      run,
      artifacts: arts,
      controlPlaneUrl: this.ctx.controlPlanePublicUrl,
    });

    await runtime.vcs.commentOnPr(
      {
        owner: runtime.primaryRepo.owner,
        repo: runtime.primaryRepo.repo,
        pullNumber: run.pullRequestNumber,
        body,
      },
      token,
    );
  }

  async cancelRun(orgId: string, runId: string, reason = "Cancelled by operator"): Promise<E2eRunDetailDto> {
    if (!isUuid(runId)) {
      throw new HttpError(404, "E2E run not found");
    }

    const row = await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [found] = await tx
        .select()
        .from(e2eRuns)
        .where(and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.id, runId)))
        .limit(1);
      return found ?? null;
    });
    if (!row) {
      throw new HttpError(404, "E2E run not found");
    }

    if (!isTerminalRunStatus(row.status)) {
      this.ctx.state.cancelledRuns.add(runId);
      const now = new Date();
      const cancelled = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
        tx
          .update(e2eRuns)
          .set({
            status: "CANCELLED",
            error: reason,
            completedAt: now,
            updatedAt: now,
          })
          .where(
            and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.id, runId), inArray(e2eRuns.status, ["QUEUED", "RUNNING"])),
          )
          .returning({ id: e2eRuns.id }),
      );

      if (row.executionRef) {
        await this.ctx.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
      }
      // After the stop, so that what the run printed until then is stored too.
      await this.logs.flushLogArtifact(orgId, runId).catch(() => undefined);
      this.ctx.releaseRunState(runId);
      if (cancelled.length > 0) {
        this.ctx.emitDone(runId, "CANCELLED");
      } else {
        // The run settled on its own between the read and the update; nothing was cancelled.
        this.ctx.state.cancelledRuns.delete(runId);
      }
    }

    return this.readModel.getRun(orgId, runId);
  }

  async stopRunsForProject(orgId: string, projectId: string, reason = "Project deleted"): Promise<void> {
    const rows = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select({ id: e2eRuns.id, status: e2eRuns.status, executionRef: e2eRuns.executionRef })
        .from(e2eRuns)
        .where(and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.projectId, projectId))),
    );
    const tenantArtifacts = TenantArtifactStore.forOrg(this.ctx.deps.artifacts, orgId);

    for (const row of rows) {
      if (!isTerminalRunStatus(row.status)) {
        await this.cancelRun(orgId, row.id, reason).catch(() => undefined);
      } else if (row.executionRef) {
        await this.ctx.deps.executionPlane.stop(row.executionRef).catch(() => undefined);
      }
      this.ctx.state.activeRunSpecs.delete(row.id);
      this.ctx.state.runMeta.delete(row.id);
      this.ctx.state.logBuffers.delete(row.id);
      this.ctx.state.unstoredLogRuns.delete(row.id);
      this.ctx.state.cancelledRuns.delete(row.id);
      this.ctx.state.missingOrExitedSince.delete(row.id);
      await tenantArtifacts.deletePrefix(`e2e-runs/${row.id}/`).catch(() => undefined);
    }
  }
}
