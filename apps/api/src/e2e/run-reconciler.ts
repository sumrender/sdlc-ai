import { and, eq, inArray } from "drizzle-orm";
import { e2eRuns } from "../db/schema.js";
import type { E2eContext } from "./context.js";
import type { E2eRunLogs } from "./run-logs.js";

/** Periodic sweep: times out overdue runs and fails those whose execution never started or disappeared. */
export class E2eRunReconciler {
  constructor(
    private readonly ctx: E2eContext,
    private readonly logs: E2eRunLogs,
  ) {}

  async reconcileRuns(): Promise<void> {
    const active = await this.ctx.deps.dbScope.system().query((tx) =>
      tx
        .select()
        .from(e2eRuns)
        .where(inArray(e2eRuns.status, ["QUEUED", "RUNNING"])),
    );
    if (active.length === 0) return;

    const now = Date.now();
    for (const run of active) {
      const startedMs = (run.startedAt ?? run.createdAt).getTime();
      if (now - startedMs > run.timeoutSec * 1000) {
        await this.ctx.deps.dbScope
          .forOrg(run.orgId)
          .query((tx) =>
            tx
              .update(e2eRuns)
              .set({
                status: "TIMED_OUT",
                error: `Standalone E2E timed out after ${run.timeoutSec}s`,
                completedAt: new Date(now),
                updatedAt: new Date(now),
              })
              .where(and(eq(e2eRuns.orgId, run.orgId), eq(e2eRuns.id, run.id), inArray(e2eRuns.status, ["QUEUED", "RUNNING"]))),
          )
          .catch(() => undefined);
        if (run.executionRef) {
          await this.ctx.deps.executionPlane.stop(run.executionRef).catch(() => undefined);
        }
        // After the stop, so that what the run printed until then is stored too.
        await this.logs.flushLogArtifact(run.orgId, run.id).catch(() => undefined);
        this.ctx.releaseRunState(run.id);
        this.ctx.emitDone(run.id, "TIMED_OUT");
        continue;
      }

      if (!run.executionRef) {
        if (now - run.createdAt.getTime() > this.ctx.reconcileGraceMs) {
          await this.ctx.deps.dbScope
            .forOrg(run.orgId)
            .query((tx) =>
              tx
                .update(e2eRuns)
                .set({
                  status: "FAILED",
                  error: "E2E sandbox never obtained an execution ref",
                  completedAt: new Date(now),
                  updatedAt: new Date(now),
                })
                .where(and(eq(e2eRuns.orgId, run.orgId), eq(e2eRuns.id, run.id), eq(e2eRuns.status, "QUEUED"))),
            )
            .catch(() => undefined);
          this.ctx.releaseRunState(run.id);
          this.ctx.emitDone(run.id, "FAILED");
        }
        continue;
      }

      const inspected = await this.ctx.deps.executionPlane.inspect(run.executionRef).catch(() => null);
      if (!inspected) continue;

      if (inspected.state === "RUNNING") {
        this.ctx.state.missingOrExitedSince.delete(run.id);
        continue;
      }

      const firstSeen = this.ctx.state.missingOrExitedSince.get(run.id) ?? now;
      this.ctx.state.missingOrExitedSince.set(run.id, firstSeen);
      if (now - firstSeen < this.ctx.reconcileGraceMs) {
        continue;
      }

      await this.logs.flushLogArtifact(run.orgId, run.id).catch(() => undefined);
      await this.ctx.deps.dbScope
        .forOrg(run.orgId)
        .query((tx) =>
          tx
            .update(e2eRuns)
            .set({
              status: "FAILED",
              exitCode: inspected.exitCode ?? 1,
              error: inspected.error ?? `E2E sandbox ${inspected.state.toLowerCase()} unexpectedly`,
              completedAt: new Date(now),
              updatedAt: new Date(now),
            })
            .where(and(eq(e2eRuns.orgId, run.orgId), eq(e2eRuns.id, run.id), inArray(e2eRuns.status, ["QUEUED", "RUNNING"]))),
        )
        .catch(() => undefined);
      await this.ctx.deps.executionPlane.stop(run.executionRef).catch(() => undefined);
      this.ctx.releaseRunState(run.id);
      this.ctx.emitDone(run.id, "FAILED");
    }
  }
}
