import { and, eq, inArray } from "drizzle-orm";
import type { WorkerCompletePayload, WorkerControlResponse } from "@sdlc-ai/shared";
import { taskPreviews } from "../db/schema.js";
import { isUuid } from "../pipeline/tasks.js";
import type { PreviewEndpoint } from "../ports.js";
import { ACTIVE_PREVIEW_STATUSES, type PreviewContext } from "./context.js";
import { TTL_EXPIRED_REASON } from "./lifecycle.js";
import { buildPreviewUrl } from "./tokens.js";

/** Applies what the preview worker reports (ready, complete) and answers its control polls. */
export class PreviewWorkerCallbacks {
  constructor(private readonly ctx: PreviewContext) {}

  private async resolveEndpointWithRetry(
    executionRef: string,
    bridgePort: number,
  ): Promise<PreviewEndpoint | null> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const endpoint = await this.ctx.deps.executionPlane
        .resolvePreviewEndpoint(executionRef, bridgePort)
        .catch(() => null);
      if (endpoint) return endpoint;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    return null;
  }

  async onPreviewReady(
    previewId: string,
    payload: { targetPort: number; bridgePort: number },
  ): Promise<void> {
    if (!isUuid(previewId)) return;
    const row = await this.ctx.findRowAnyOrg(previewId);

    if (!row || row.status === "STOPPED" || row.status === "FAILED" || row.status === "STOPPING") {
      return;
    }

    const orgId = row.orgId;
    const eventScope = { orgId, projectId: row.projectId };
    const upstream = row.executionRef
      ? await this.resolveEndpointWithRetry(row.executionRef, payload.bridgePort)
      : null;

    if (!upstream) {
      const errorMsg = "Could not resolve private endpoint for running preview container";
      const [failed] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
        tx
          .update(taskPreviews)
          .set({ status: "FAILED", isMain: false, stoppedAt: new Date(), error: errorMsg })
          .where(
            and(
              eq(taskPreviews.orgId, orgId),
              eq(taskPreviews.id, previewId),
              inArray(taskPreviews.status, [...ACTIVE_PREVIEW_STATUSES]),
            ),
          )
          .returning(),
      );
      await this.ctx.invalidatePreviewAndProject(orgId, row);
      this.ctx.endPreview(previewId);
      await this.ctx.releaseExecution(row, errorMsg);
      if (failed && failed.taskId) {
        await this.ctx.deps.bus.emit(
          failed.taskId,
          "PREVIEW_FAILED",
          { previewId: failed.id, slug: failed.slug, error: errorMsg },
          eventScope,
        );
      }
      return;
    }

    const [updated] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .update(taskPreviews)
        .set({
          status: "RUNNING",
          upstreamHost: upstream.host,
          upstreamPort: upstream.port,
          targetPort: payload.targetPort,
          readyAt: new Date(),
        })
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.id, previewId),
            inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
          ),
        )
        .returning(),
    );

    if (!updated) return;
    await this.ctx.invalidatePreviewAndProject(orgId, updated);
    if (updated.taskId) {
      await this.ctx.deps.bus.emit(
        updated.taskId,
        "PREVIEW_READY",
        {
          previewId: updated.id,
          slug: updated.slug,
          url: buildPreviewUrl(updated.slug, updated.exposePath, this.ctx.hostConfig),
        },
        eventScope,
      );
    }
  }

  async onPreviewComplete(previewId: string, payload: WorkerCompletePayload): Promise<void> {
    if (!isUuid(previewId)) return;
    const row = await this.ctx.findRowAnyOrg(previewId);

    if (!row || row.status === "STOPPED" || row.status === "FAILED") {
      this.ctx.state.activeRunSpecs.delete(previewId);
      return;
    }

    const orgId = row.orgId;
    const isStopped = payload.status === "CANCELLED" || row.status === "STOPPING";
    const nextStatus = isStopped ? ("STOPPED" as const) : ("FAILED" as const);
    // The control poll cancels an expired preview, so its completion can land before the reconciler's stop.
    const expired = row.expiresAt.getTime() <= Date.now();
    const errorMsg =
      nextStatus === "FAILED"
        ? (payload.error ?? "Preview server exited unexpectedly")
        : (row.error ?? (expired ? TTL_EXPIRED_REASON : payload.error));

    const [updated] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .update(taskPreviews)
        .set({
          status: nextStatus,
          isMain: false,
          stoppedAt: new Date(),
          error: errorMsg,
        })
        // A stop or the reconciler may have settled the preview since it was read; that result stands.
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.id, previewId),
            inArray(taskPreviews.status, [...ACTIVE_PREVIEW_STATUSES]),
          ),
        )
        .returning(),
    );

    await this.ctx.invalidatePreviewAndProject(orgId, row);
    this.ctx.endPreview(previewId);

    if (row.sandboxId && this.ctx.sandboxManager) {
      await this.ctx.sandboxManager.onRunCompleted(row.sandboxId, previewId).catch(() => undefined);
    }

    if (!updated) return;
    if (updated.taskId) {
      await this.ctx.deps.bus.emit(
        updated.taskId,
        nextStatus === "STOPPED" ? "PREVIEW_STOPPED" : "PREVIEW_FAILED",
        nextStatus === "STOPPED"
          ? { previewId: updated.id, slug: updated.slug, reason: errorMsg ?? "Stopped" }
          : { previewId: updated.id, slug: updated.slug, error: errorMsg },
        { orgId, projectId: updated.projectId },
      );
    }
  }

  async getPreviewControl(previewId: string): Promise<WorkerControlResponse | null> {
    if (!isUuid(previewId)) return null;
    const row = await this.ctx.findRowAnyOrg(previewId);
    if (!row) return null;

    if (
      row.status === "STOPPING" ||
      row.status === "STOPPED" ||
      row.status === "FAILED" ||
      row.expiresAt.getTime() <= Date.now()
    ) {
      return { controlState: "CANCEL_REQUESTED", commands: [] };
    }
    return { controlState: "RUNNING", commands: [] };
  }
}
