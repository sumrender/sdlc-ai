import { and, eq, inArray } from "drizzle-orm";
import { taskPreviews, type TaskPreviewRow } from "../db/schema.js";
import type { PreviewContext } from "./context.js";
import type { PreviewLifecycle } from "./lifecycle.js";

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
        .where(inArray(taskPreviews.status, ["STARTING", "RUNNING"])),
    );

    const nowMs = Date.now();
    for (const row of active) {
      await this.reconcileRow(row, nowMs);
    }
  }

  private async reconcileRow(row: TaskPreviewRow, nowMs: number): Promise<void> {
    if (row.expiresAt.getTime() <= nowMs) {
      await this.lifecycle.stopPreviewRow(row, "Preview TTL expired").catch(() => undefined);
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

    const failed = execStatus.exitCode !== 0 && execStatus.error !== null;
    await this.settle(
      row,
      {
        status: failed ? "FAILED" : "STOPPED",
        message:
          execStatus.error ?? (failed ? `Preview exited (${execStatus.exitCode ?? "?"})` : "Preview container stopped"),
      },
      () => {
        this.ctx.state.logEmitter.emit(`end:${row.id}`);
      },
    );
  }

  /** Best-effort terminal transition: updates the row, drops in-memory state, runs `cleanup`, tells the Task. */
  private async settle(
    row: TaskPreviewRow,
    outcome: { status: "FAILED" | "STOPPED"; message: string },
    cleanup?: () => void | Promise<void>,
  ): Promise<void> {
    const { orgId, projectId } = row;
    const { status, message } = outcome;
    await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) =>
        tx
          .update(taskPreviews)
          .set({ status, isMain: false, stoppedAt: new Date(), error: status === "FAILED" ? message : null })
          .where(and(eq(taskPreviews.orgId, orgId), eq(taskPreviews.id, row.id))),
      )
      .catch(() => undefined);
    this.ctx.state.activeRunSpecs.delete(row.id);
    await this.ctx.invalidatePreviewAndProject(orgId, row).catch(() => undefined);
    this.ctx.state.metaCache.delete(row.id);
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
