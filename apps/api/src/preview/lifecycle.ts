import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { MAX_PREVIEW_TTL_MINUTES, type TaskPreviewDto } from "@sdlc-ai/shared";
import { taskPreviews, tasks, type TaskPreviewRow } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { isUuid, requireProject } from "../pipeline/tasks.js";
import type { PreviewContext } from "./context.js";
import type { PreviewLogs } from "./logs.js";
import type { PreviewReadModel } from "./read-model.js";

/** Operator- and system-driven stop and TTL extension of previews. */
export class PreviewLifecycle {
  constructor(
    private readonly ctx: PreviewContext,
    private readonly readModel: PreviewReadModel,
    private readonly logs: PreviewLogs,
  ) {}

  async stopPreviewRow(row: TaskPreviewRow, reason: string): Promise<TaskPreviewRow> {
    const orgId = row.orgId;
    const [updated] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .update(taskPreviews)
        .set({
          status: "STOPPED",
          isMain: false,
          stoppedAt: new Date(),
          error: reason === "Stopped by operator" ? null : reason,
        })
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.id, row.id),
            inArray(taskPreviews.status, ["STARTING", "RUNNING", "STOPPING"]),
          ),
        )
        .returning(),
    );

    this.ctx.state.activeRunSpecs.delete(row.id);
    await this.ctx.invalidatePreviewAndProject(orgId, row);
    this.ctx.state.metaCache.delete(row.id);
    this.ctx.state.logEmitter.emit(`end:${row.id}`);

    await this.ctx.releaseExecution(row, reason);
    if (row.sandboxId && row.taskId) {
      await this.stopSandboxOfFinishedTask(orgId, row.taskId, reason);
    }

    if (updated) {
      if (updated.taskId) {
        await this.ctx.deps.bus.emit(
          updated.taskId,
          "PREVIEW_STOPPED",
          { previewId: updated.id, slug: updated.slug, reason },
          { orgId, projectId: updated.projectId },
        );
      }
      return updated;
    }
    return row;
  }

  /** The preview was the last thing keeping a DONE Task's sandbox alive, so the sandbox goes with it. */
  private async stopSandboxOfFinishedTask(orgId: string, taskId: string, reason: string): Promise<void> {
    const sandboxManager = this.ctx.sandboxManager;
    if (!sandboxManager) return;
    const [taskRow] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select({ stageKind: tasks.stageKind })
        .from(tasks)
        .where(and(eq(tasks.orgId, orgId), eq(tasks.id, taskId)))
        .limit(1),
    );
    if (taskRow?.stageKind === "DONE") {
      await sandboxManager
        .stopSandboxForTask(orgId, taskId, reason, { saveHandoff: false })
        .catch(() => undefined);
    }
  }

  async stopPreview(orgId: string, taskId: string, reason = "Stopped by operator"): Promise<TaskPreviewDto | null> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const rows = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.taskId, taskId),
            inArray(taskPreviews.status, ["STARTING", "RUNNING", "STOPPING"]),
          ),
        )
        .orderBy(desc(taskPreviews.createdAt)),
    );

    if (rows.length === 0) {
      return this.readModel.getLatestForTask(orgId, taskId);
    }

    let latestStopped: TaskPreviewRow | null = null;
    for (const row of rows) {
      latestStopped = await this.stopPreviewRow(row, reason);
    }
    return latestStopped ? this.ctx.toDtoAsync(latestStopped) : null;
  }

  async stopPreviewById(orgId: string, previewId: string, reason = "Stopped by operator"): Promise<TaskPreviewDto> {
    if (!isUuid(previewId)) throw new HttpError(404, "Preview not found");
    const row = await this.ctx.findRow(orgId, previewId);
    if (!row) {
      throw new HttpError(404, "Preview not found");
    }
    if (row.status === "STARTING" || row.status === "RUNNING" || row.status === "STOPPING") {
      const stopped = await this.stopPreviewRow(row, reason);
      return this.ctx.toDtoAsync(stopped);
    }
    return this.ctx.toDtoAsync(row);
  }

  async stopStandalonePreviewForProject(
    orgId: string,
    projectIdOrSlug: string,
    branchName?: string,
    reason = "Stopped by operator",
  ): Promise<TaskPreviewDto | null> {
    const project = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) => requireProject(orgId, projectIdOrSlug, tx));
    const cleanBranch = branchName?.trim() || undefined;
    const rows = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.projectId, project.id),
            isNull(taskPreviews.taskId),
            ...(cleanBranch ? [eq(taskPreviews.branchName, cleanBranch)] : []),
            inArray(taskPreviews.status, ["STARTING", "RUNNING", "STOPPING"]),
          ),
        )
        .orderBy(desc(taskPreviews.createdAt)),
    );

    if (rows.length === 0) {
      return this.readModel.getLatestStandaloneForProject(orgId, project.id, cleanBranch);
    }

    let latestStopped: TaskPreviewRow | null = null;
    for (const row of rows) {
      latestStopped = await this.stopPreviewRow(row, reason);
    }
    return latestStopped ? this.ctx.toDto(latestStopped, project.previewSlug) : null;
  }

  async stopAllForProject(orgId: string, projectId: string, reason = "Project deleted"): Promise<void> {
    const rows = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.projectId, projectId),
            inArray(taskPreviews.status, ["STARTING", "RUNNING", "STOPPING"]),
          ),
        ),
    );
    for (const row of rows) {
      await this.stopPreviewRow(row, reason).catch(() => undefined);
    }
    this.logs.dropLogsForProject(projectId);
  }

  private async extendPreviewRowByWhere(
    orgId: string,
    whereClause: ReturnType<typeof and>,
    notFoundMsg: string,
    minutes = 30,
  ): Promise<TaskPreviewDto> {
    const finalRow = await this.ctx.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(taskPreviews)
        .where(whereClause)
        .orderBy(desc(taskPreviews.createdAt))
        .limit(1);

      if (!row) {
        throw new HttpError(409, notFoundMsg);
      }

      const nowMs = Date.now();
      // Repeated extensions may never push a preview past its maximum total lifetime.
      const lifetimeCapMs = row.createdAt.getTime() + this.ctx.maxPreviewTotalLifetimeMs;
      if (lifetimeCapMs <= Math.max(row.expiresAt.getTime(), nowMs)) {
        throw new HttpError(
          409,
          "Preview has reached its maximum total lifetime and cannot be extended. Start a new preview instead.",
        );
      }
      const maxExpiresMs = Math.min(nowMs + MAX_PREVIEW_TTL_MINUTES * 60_000, lifetimeCapMs);
      const baseMs = Math.max(row.expiresAt.getTime(), nowMs);
      const nextExpiresAt = new Date(Math.min(maxExpiresMs, baseMs + minutes * 60_000));

      const [updated] = await tx
        .update(taskPreviews)
        .set({ expiresAt: nextExpiresAt })
        .where(and(eq(taskPreviews.orgId, orgId), eq(taskPreviews.id, row.id)))
        .returning();

      return updated ?? row;
    });

    await this.ctx.invalidatePreviewAndProject(orgId, finalRow);
    if (finalRow.taskId) {
      await this.ctx.deps.bus.emit(
        finalRow.taskId,
        "PREVIEW_EXTENDED",
        {
          previewId: finalRow.id,
          slug: finalRow.slug,
          expiresAt: finalRow.expiresAt.toISOString(),
        },
        { orgId, projectId: finalRow.projectId },
      );
    }

    return this.ctx.toDtoAsync(finalRow);
  }

  async extendPreview(orgId: string, taskId: string, minutes = 30): Promise<TaskPreviewDto> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    return this.extendPreviewRowByWhere(
      orgId,
      and(
        eq(taskPreviews.orgId, orgId),
        eq(taskPreviews.taskId, taskId),
        inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
      ),
      "No active preview found for this task.",
      minutes,
    );
  }

  async extendPreviewById(orgId: string, previewId: string, minutes = 30): Promise<TaskPreviewDto> {
    if (!isUuid(previewId)) throw new HttpError(404, "Preview not found");
    return this.extendPreviewRowByWhere(
      orgId,
      and(
        eq(taskPreviews.orgId, orgId),
        eq(taskPreviews.id, previewId),
        inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
      ),
      "No active preview found with that ID.",
      minutes,
    );
  }

  async extendStandalonePreviewForProject(
    orgId: string,
    projectIdOrSlug: string,
    minutes = 30,
    branchName?: string,
  ): Promise<TaskPreviewDto> {
    const project = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) => requireProject(orgId, projectIdOrSlug, tx));
    const cleanBranch = branchName?.trim() || undefined;
    return this.extendPreviewRowByWhere(
      orgId,
      and(
        eq(taskPreviews.orgId, orgId),
        eq(taskPreviews.projectId, project.id),
        isNull(taskPreviews.taskId),
        ...(cleanBranch ? [eq(taskPreviews.branchName, cleanBranch)] : []),
        inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
      ),
      "No active standalone preview found for this project.",
      minutes,
    );
  }
}
