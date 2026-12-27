import { and, eq, inArray } from "drizzle-orm";
import { taskPreviews, type TaskPreviewRow } from "../db/schema.js";
import { errorMessage } from "../errors.js";
import { ACTIVE_PREVIEW_STATUSES, type PreviewContext } from "./context.js";
import { TTL_EXPIRED_REASON, type PreviewLifecycle } from "./lifecycle.js";

const STARTUP_TIMEOUT_MS = 10 * 60_000;

/** Expires, times out and settles previews whose container is gone. */
export class PreviewReconciler {
  constructor(
    private readonly ctx: PreviewContext,
    private readonly lifecycle: PreviewLifecycle,
  ) {}

  async reconcilePreviews(): Promise<void> {
    const active = await this.ctx.deps.dbScope.system().query((tx) =>
      tx
        .select()
        .from(taskPreviews)
        .where(inArray(taskPreviews.status, [...ACTIVE_PREVIEW_STATUSES])),
    );

    const nowMs = Date.now();
    for (const row of active) {
      await this.reconcileRow(row, nowMs);
    }
  }

  private async reconcileRow(row: TaskPreviewRow, nowMs: number): Promise<void> {
    if (row.expiresAt.getTime() <= nowMs) {
      await this.lifecycle.stopPreviewRow(row, TTL_EXPIRED_REASON).catch(() => undefined);
      return;
    }
    if (row.status === "STOPPING") {
      // A stop that was requested but never finished.
      await this.lifecycle.stopPreviewRow(row, row.error ?? "Preview stopped").catch(() => undefined);
      return;
    }

    const ageMs = nowMs - (row.startedAt ?? row.createdAt).getTime();
    if (row.status === "STARTING" && ageMs > STARTUP_TIMEOUT_MS) {
      const message = "Preview timed out while starting";
      await this.settle(row, { status: "FAILED", message }, () => this.ctx.releaseExecution(row, message));
      return;
    }

    if (!row.executionRef) {
      if (ageMs > this.ctx.reconcileGraceMs) {
        await this.settle(row, {
          status: "FAILED",
          message: "Preview worker never registered an execution reference",
        });
      }
      return;
    }

    const execStatus = await this.ctx.deps.executionPlane.inspect(row.executionRef).catch(() => null);
    if (!execStatus || execStatus.state === "RUNNING") return;
    if (row.status === "STARTING" && ageMs < this.ctx.reconcileGraceMs) return;

    const failed = execStatus.exitCode !== 0;
    await this.settle(row, {
      status: failed ? "FAILED" : "STOPPED",
      message:
        execStatus.error ?? (failed ? `Preview exited (${execStatus.exitCode ?? "?"})` : "Preview container stopped"),
    });
  }

  /**
   * Terminal transition: updates the row, drops in-memory state, runs `cleanup`, tells the Task. Does nothing
   * when the preview left the status it was read with; the next sweep looks at it again.
   */
  private async settle(
    row: TaskPreviewRow,
    outcome: { status: "FAILED" | "STOPPED"; message: string },
    cleanup?: () => void | Promise<void>,
  ): Promise<void> {
    const { orgId, projectId } = row;
    const { status, message } = outcome;
    const settled = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) =>
        tx
          .update(taskPreviews)
          .set({ status, isMain: false, stoppedAt: new Date(), error: status === "FAILED" ? message : null })
          .where(
            and(eq(taskPreviews.orgId, orgId), eq(taskPreviews.id, row.id), eq(taskPreviews.status, row.status)),
          )
          .returning({ id: taskPreviews.id }),
      )
      .catch((err: unknown) => {
        console.warn(`[preview] could not settle preview ${row.id}: ${errorMessage(err)}`);
        return [];
      });
    if (settled.length === 0) return;
    await this.ctx.invalidatePreviewAndProject(orgId, row).catch(() => undefined);
    this.ctx.endPreview(row.id);
    await cleanup?.();

    if (row.taskId) {
      await this.ctx.deps.bus
        .emit(
          row.taskId,
          status === "FAILED" ? "PREVIEW_FAILED" : "PREVIEW_STOPPED",
          status === "FAILED"
            ? { previewId: row.id, slug: row.slug, error: message }
            : { previewId: row.id, slug: row.slug, reason: message },
          { orgId, projectId },
        )
        .catch(() => undefined);
    }
  }
}
