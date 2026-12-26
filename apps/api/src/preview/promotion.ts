import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { ProjectMainPreview, TaskPreviewDto } from "@sdlc-ai/shared";
import { taskPreviews, type TaskPreviewRow } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { isUuid, requireProject, requireTask } from "../pipeline/tasks.js";
import type { PreviewContext } from "./context.js";
import type { PreviewReadModel } from "./read-model.js";
import { buildPreviewUrl, isValidPreviewHostSlug } from "./tokens.js";

/** Pins and unpins a project's Main Preview. */
export class PreviewPromotion {
  constructor(
    private readonly ctx: PreviewContext,
    private readonly readModel: PreviewReadModel,
  ) {}

  private async promotePreviewRow(
    orgId: string,
    projectId: string,
    whereClause: ReturnType<typeof and>,
    notFoundMsg: string,
  ): Promise<TaskPreviewDto> {
    const runtime = await this.ctx.deps.registry.forProject(orgId, projectId);
    const previewSlug = runtime.project.previewSlug;

    if (!isValidPreviewHostSlug(previewSlug, this.ctx.hostConfig.hostPrefix)) {
      throw new HttpError(
        400,
        `Project preview slug "${previewSlug}" cannot form a valid preview hostname with prefix "${this.ctx.hostConfig.hostPrefix}".`,
      );
    }

    const txResult = await this.ctx.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`preview-main:${projectId}`}))`);

      const [row] = await tx
        .select()
        .from(taskPreviews)
        .where(whereClause)
        .orderBy(desc(taskPreviews.createdAt))
        .limit(1);

      if (!row) {
        throw new HttpError(409, notFoundMsg);
      }
      if (row.expiresAt.getTime() <= Date.now()) {
        throw new HttpError(409, "Preview has expired.");
      }
      if (row.isMain) {
        return { kind: "already_main" as const, row, displaced: [] as TaskPreviewRow[] };
      }

      const displaced = await tx
        .update(taskPreviews)
        .set({ isMain: false })
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.projectId, projectId),
            eq(taskPreviews.isMain, true),
          ),
        )
        .returning();

      const [promoted] = await tx
        .update(taskPreviews)
        .set({ isMain: true, promotedAt: new Date() })
        .where(and(eq(taskPreviews.orgId, orgId), eq(taskPreviews.id, row.id)))
        .returning();
      if (!promoted) throw new Error(`Preview ${row.id} disappeared while promoting`);

      return { kind: "promoted" as const, row: promoted, displaced };
    });

    this.ctx.hosts.invalidate(
      previewSlug,
      txResult.row.slug,
      ...txResult.displaced.map((d) => d.slug),
    );

    if (txResult.kind === "promoted") {
      for (const prevMain of txResult.displaced) {
        if (prevMain.taskId && prevMain.taskId !== txResult.row.taskId) {
          await this.ctx.deps.bus.emit(
            prevMain.taskId,
            "PREVIEW_DEMOTED",
            {
              previewId: prevMain.id,
              slug: prevMain.slug,
              reason: txResult.row.taskId ? "Replaced by another task" : "Replaced by project preview",
              ...(txResult.row.taskId ? { replacedByTaskId: txResult.row.taskId } : {}),
            },
            { orgId, projectId: prevMain.projectId },
          );
        }
      }

      const mainUrl = buildPreviewUrl(previewSlug, txResult.row.exposePath, this.ctx.hostConfig);
      if (txResult.row.taskId) {
        await this.ctx.deps.bus.emit(
          txResult.row.taskId,
          "PREVIEW_PROMOTED",
          {
            previewId: txResult.row.id,
            slug: txResult.row.slug,
            mainUrl,
          },
          { orgId, projectId },
        );
      }
    }

    return this.ctx.toDto(txResult.row, previewSlug);
  }

  async promotePreview(orgId: string, taskId: string): Promise<TaskPreviewDto> {
    const task = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) => requireTask(orgId, taskId, tx, this.ctx.deps.bus));
    return this.promotePreviewRow(
      orgId,
      task.projectId,
      and(
        eq(taskPreviews.orgId, orgId),
        eq(taskPreviews.taskId, task.id),
        inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
      ),
      "No active preview found for this task.",
    );
  }

  async promotePreviewById(orgId: string, previewId: string): Promise<TaskPreviewDto> {
    if (!isUuid(previewId)) throw new HttpError(404, "Preview not found");
    const row = await this.ctx.findRow(orgId, previewId);
    if (!row) {
      throw new HttpError(404, "Preview not found");
    }
    return this.promotePreviewRow(
      orgId,
      row.projectId,
      and(
        eq(taskPreviews.orgId, orgId),
        eq(taskPreviews.id, row.id),
        inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
      ),
      "Preview is not active.",
    );
  }

  async promoteStandalonePreviewForProject(
    orgId: string,
    projectIdOrSlug: string,
    branchName?: string,
  ): Promise<TaskPreviewDto> {
    const project = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) => requireProject(orgId, projectIdOrSlug, tx));
    const cleanBranch = branchName?.trim() || undefined;
    return this.promotePreviewRow(
      orgId,
      project.id,
      and(
        eq(taskPreviews.orgId, orgId),
        eq(taskPreviews.projectId, project.id),
        isNull(taskPreviews.taskId),
        ...(cleanBranch ? [eq(taskPreviews.branchName, cleanBranch)] : []),
        inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
      ),
      "No active standalone preview found for this project.",
    );
  }

  async demotePreview(
    orgId: string,
    taskId: string,
    reason = "Unpinned by operator",
  ): Promise<TaskPreviewDto | null> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");

    const rows = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .update(taskPreviews)
        .set({ isMain: false })
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.taskId, taskId),
            eq(taskPreviews.isMain, true),
          ),
        )
        .returning(),
    );

    if (rows.length === 0) {
      return this.readModel.getLatestForTask(orgId, taskId);
    }

    for (const row of rows) {
      await this.ctx.invalidatePreviewAndProject(orgId, row);
      if (row.taskId) {
        await this.ctx.deps.bus.emit(
          row.taskId,
          "PREVIEW_DEMOTED",
          {
            previewId: row.id,
            slug: row.slug,
            reason,
          },
          { orgId, projectId: row.projectId },
        );
      }
    }

    // `rows` is non-empty here; keep the first of equally recent rows, as the stable sort did.
    const latest = rows.reduce((best, r) => (r.createdAt.getTime() > best.createdAt.getTime() ? r : best));
    return this.ctx.toDtoAsync(latest);
  }

  async demotePreviewById(
    orgId: string,
    previewId: string,
    reason = "Unpinned by operator",
  ): Promise<TaskPreviewDto> {
    if (!isUuid(previewId)) throw new HttpError(404, "Preview not found");
    const existing = await this.ctx.findRow(orgId, previewId);
    if (!existing) {
      throw new HttpError(404, "Preview not found");
    }
    if (!existing.isMain) {
      return this.ctx.toDtoAsync(existing);
    }
    const [updated] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .update(taskPreviews)
        .set({ isMain: false })
        .where(and(eq(taskPreviews.orgId, orgId), eq(taskPreviews.id, previewId)))
        .returning(),
    );
    const row = updated ?? { ...existing, isMain: false };
    await this.ctx.invalidatePreviewAndProject(orgId, row);
    if (row.taskId) {
      await this.ctx.deps.bus.emit(
        row.taskId,
        "PREVIEW_DEMOTED",
        {
          previewId: row.id,
          slug: row.slug,
          reason,
        },
        { orgId, projectId: row.projectId },
      );
    }
    return this.ctx.toDtoAsync(row);
  }

  async demoteProjectMainPreview(orgId: string, projectIdOrSlug: string): Promise<ProjectMainPreview> {
    const { project, rows } = await this.ctx.deps.dbScope.forOrg(orgId).transaction(async (tx) => {
      const proj = await requireProject(orgId, projectIdOrSlug, tx);
      const updated = await tx
        .update(taskPreviews)
        .set({ isMain: false })
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.projectId, proj.id),
            eq(taskPreviews.isMain, true),
          ),
        )
        .returning();
      return { project: proj, rows: updated };
    });

    this.ctx.hosts.invalidate(project.previewSlug, ...rows.map((r) => r.slug));

    for (const row of rows) {
      if (row.taskId) {
        await this.ctx.deps.bus.emit(
          row.taskId,
          "PREVIEW_DEMOTED",
          {
            previewId: row.id,
            slug: row.slug,
            reason: "Unpinned by operator",
          },
          { orgId, projectId: row.projectId },
        );
      }
    }

    return this.readModel.getProjectMainPreview(orgId, project.id);
  }
}
