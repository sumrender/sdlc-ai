import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { ProjectMainPreview, TaskPreviewDto } from "@sdlc-ai/shared";
import { taskPreviews, tasks, type TaskPreviewRow } from "../db/schema.js";
import { isUuid, requireProject } from "../pipeline/tasks.js";
import type { PreviewContext } from "./context.js";
import { buildPreviewUrl, isValidPreviewHostSlug } from "./tokens.js";

/** Read-only preview queries: by id, by Task, standalone per project, and the project Main Preview. */
export class PreviewReadModel {
  constructor(private readonly ctx: PreviewContext) {}

  async getById(orgId: string, previewId: string): Promise<TaskPreviewDto | null> {
    if (!isUuid(previewId)) return null;
    const row = await this.ctx.findRow(orgId, previewId);
    return row ? this.ctx.toDtoAsync(row) : null;
  }

  async getLatestForTask(orgId: string, taskId: string): Promise<TaskPreviewDto | null> {
    if (!isUuid(taskId)) return null;
    const [row] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskPreviews)
        .where(and(eq(taskPreviews.orgId, orgId), eq(taskPreviews.taskId, taskId)))
        .orderBy(desc(taskPreviews.createdAt))
        .limit(1),
    );
    return row ? this.ctx.toDtoAsync(row) : null;
  }

  async findLatestStandaloneRow(
    orgId: string,
    projectId: string,
    branchName?: string,
  ): Promise<TaskPreviewRow | null> {
    const cleanBranch = branchName?.trim() || undefined;
    const baseWhere = cleanBranch
      ? and(
          eq(taskPreviews.orgId, orgId),
          eq(taskPreviews.projectId, projectId),
          isNull(taskPreviews.taskId),
          eq(taskPreviews.branchName, cleanBranch),
        )
      : and(
          eq(taskPreviews.orgId, orgId),
          eq(taskPreviews.projectId, projectId),
          isNull(taskPreviews.taskId),
        );

    return this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [active] = await tx
        .select()
        .from(taskPreviews)
        .where(and(baseWhere, inArray(taskPreviews.status, ["STARTING", "RUNNING"])))
        .orderBy(desc(taskPreviews.createdAt))
        .limit(1);
      if (active) return active;

      const [latest] = await tx
        .select()
        .from(taskPreviews)
        .where(baseWhere)
        .orderBy(desc(taskPreviews.createdAt))
        .limit(1);
      return latest ?? null;
    });
  }

  async getLatestStandaloneForProject(
    orgId: string,
    projectIdOrSlug: string,
    branchName?: string,
  ): Promise<TaskPreviewDto | null> {
    const project = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) => requireProject(orgId, projectIdOrSlug, tx));
    const row = await this.findLatestStandaloneRow(orgId, project.id, branchName);
    return row ? this.ctx.toDto(row, project.previewSlug) : null;
  }

  async listStandaloneForProject(
    orgId: string,
    projectIdOrSlug: string,
    limit = 20,
  ): Promise<TaskPreviewDto[]> {
    const project = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) => requireProject(orgId, projectIdOrSlug, tx));
    const max = Math.min(Math.max(limit, 1), 100);
    const rows = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.projectId, project.id),
            isNull(taskPreviews.taskId),
          ),
        )
        .orderBy(desc(taskPreviews.createdAt))
        .limit(max),
    );
    return rows.map((row) => this.ctx.toDto(row, project.previewSlug));
  }

  async getProjectMainPreview(orgId: string, projectIdOrSlug: string): Promise<ProjectMainPreview> {
    const { project, row, taskRow } = await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const proj = await requireProject(orgId, projectIdOrSlug, tx);
      const [mainRow] = await tx
        .select()
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.projectId, proj.id),
            eq(taskPreviews.isMain, true),
            inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
          ),
        )
        .orderBy(desc(taskPreviews.promotedAt), desc(taskPreviews.createdAt))
        .limit(1);

      if (!mainRow || mainRow.expiresAt.getTime() <= Date.now()) {
        return { project: proj, row: null, taskRow: null };
      }

      const foundTask = mainRow.taskId
        ? (
            await tx
              .select({ title: tasks.title })
              .from(tasks)
              .where(and(eq(tasks.orgId, orgId), eq(tasks.id, mainRow.taskId)))
              .limit(1)
          )[0] ?? null
        : null;

      return { project: proj, row: mainRow, taskRow: foundTask };
    });

    const exposePath = project.config?.preview?.expose?.path ?? "/";
    const defaultMainUrl = isValidPreviewHostSlug(project.previewSlug, this.ctx.hostConfig.hostPrefix)
      ? buildPreviewUrl(project.previewSlug, exposePath, this.ctx.hostConfig)
      : null;

    if (!row) {
      return {
        projectId: project.id,
        projectSlug: project.slug,
        mainUrl: defaultMainUrl,
        preview: null,
        taskTitle: null,
      };
    }

    const dto = this.ctx.toDto(row, project.previewSlug);
    return {
      projectId: project.id,
      projectSlug: project.slug,
      mainUrl: dto.mainUrl ?? defaultMainUrl,
      preview: dto,
      taskTitle: taskRow?.title ?? null,
    };
  }

  async isPreviewRun(runId: string): Promise<boolean> {
    if (this.ctx.state.activeRunSpecs.has(runId)) return true;
    if (!isUuid(runId)) return false;
    const [row] = await this.ctx.deps.dbScope.system().query((tx) =>
      tx
        .select({ id: taskPreviews.id })
        .from(taskPreviews)
        .where(eq(taskPreviews.id, runId))
        .limit(1),
    );
    return Boolean(row);
  }
}
