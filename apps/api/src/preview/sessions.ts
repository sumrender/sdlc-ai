import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { PreviewSessionResponse } from "@sdlc-ai/shared";
import { taskPreviews, type TaskPreviewRow } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { isUuid, requireProject } from "../pipeline/tasks.js";
import type { PreviewContext } from "./context.js";
import {
  buildPreviewOrigin,
  isValidPreviewHostSlug,
  PREVIEW_AUTH_CALLBACK_PATH,
  signPreviewTicket,
} from "./tokens.js";

/** Mints signed open-session URLs for Task, standalone and Main previews. */
export class PreviewSessions {
  constructor(private readonly ctx: PreviewContext) {}

  private buildSessionForRow(row: TaskPreviewRow, hostSlug: string): PreviewSessionResponse {
    if (row.status === "STARTING") {
      throw new HttpError(409, "Preview is still starting up.");
    }
    if (row.expiresAt.getTime() <= Date.now()) {
      throw new HttpError(409, "Preview has expired.");
    }

    const ticket = signPreviewTicket(this.ctx.signingKey, {
      orgId: row.orgId,
      previewId: row.id,
      slug: hostSlug,
      taskId: row.taskId,
    });
    const origin = buildPreviewOrigin(hostSlug, this.ctx.hostConfig);
    return {
      url: `${origin}${PREVIEW_AUTH_CALLBACK_PATH}?ticket=${encodeURIComponent(ticket)}`,
      expiresAt: row.expiresAt.toISOString(),
    };
  }

  private async resolveSessionForRow(
    orgId: string,
    row: TaskPreviewRow,
    target: "task" | "main",
  ): Promise<PreviewSessionResponse> {
    if (target === "main") {
      if (!row.isMain) {
        throw new HttpError(409, "Preview is not promoted to the project's Main Preview.");
      }
      const previewSlug = await this.ctx.resolveProjectPreviewSlug(orgId, row.projectId);
      if (!previewSlug || !isValidPreviewHostSlug(previewSlug, this.ctx.hostConfig.hostPrefix)) {
        throw new HttpError(400, "Project preview slug does not support Main Preview hostnames.");
      }
      return this.buildSessionForRow(row, previewSlug);
    }

    return this.buildSessionForRow(row, row.slug);
  }

  async createOpenSession(
    orgId: string,
    taskId: string,
    target: "task" | "main" = "task",
  ): Promise<PreviewSessionResponse> {
    if (!isUuid(taskId)) throw new HttpError(404, "Task not found");
    const [row] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.taskId, taskId),
            inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
          ),
        )
        .orderBy(desc(taskPreviews.createdAt))
        .limit(1),
    );

    if (!row) {
      throw new HttpError(409, "No active preview found for this task.");
    }

    return this.resolveSessionForRow(orgId, row, target);
  }

  async createOpenSessionById(
    orgId: string,
    previewId: string,
    target: "task" | "main" = "task",
  ): Promise<PreviewSessionResponse> {
    if (!isUuid(previewId)) throw new HttpError(404, "Preview not found");
    const [row] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.id, previewId),
            inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
          ),
        )
        .limit(1),
    );
    if (!row) {
      throw new HttpError(409, "No active preview found with that ID.");
    }
    return this.resolveSessionForRow(orgId, row, target);
  }

  async createStandaloneOpenSessionForProject(
    orgId: string,
    projectIdOrSlug: string,
    target: "task" | "main" = "task",
    branchName?: string,
  ): Promise<PreviewSessionResponse> {
    const project = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) => requireProject(orgId, projectIdOrSlug, tx));
    const cleanBranch = branchName?.trim() || undefined;
    const [row] = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(taskPreviews)
        .where(
          and(
            eq(taskPreviews.orgId, orgId),
            eq(taskPreviews.projectId, project.id),
            isNull(taskPreviews.taskId),
            ...(cleanBranch ? [eq(taskPreviews.branchName, cleanBranch)] : []),
            inArray(taskPreviews.status, ["STARTING", "RUNNING"]),
          ),
        )
        .orderBy(desc(taskPreviews.createdAt))
        .limit(1),
    );
    if (!row) {
      throw new HttpError(409, "No active standalone preview found for this project.");
    }
    return this.resolveSessionForRow(orgId, row, target);
  }

  async createProjectMainOpenSession(orgId: string, projectIdOrSlug: string): Promise<PreviewSessionResponse> {
    const { project, row } = await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const proj = await requireProject(orgId, projectIdOrSlug, tx);
      if (!isValidPreviewHostSlug(proj.previewSlug, this.ctx.hostConfig.hostPrefix)) {
        throw new HttpError(400, "Project preview slug does not support Main Preview hostnames.");
      }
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
      return { project: proj, row: mainRow ?? null };
    });

    if (!row) {
      throw new HttpError(409, "No Main Preview is currently pinned for this project.");
    }

    return this.buildSessionForRow(row, project.previewSlug);
  }
}
