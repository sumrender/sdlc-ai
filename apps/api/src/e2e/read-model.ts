import { and, desc, eq, inArray } from "drizzle-orm";
import type { E2eRunDetailDto, E2eRunSummaryDto } from "@sdlc-ai/shared";
import { e2eRunArtifacts, e2eRuns, projects, type E2eRunArtifactRow } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { isUuid, requireProject } from "../pipeline/tasks.js";
import type { E2eContext } from "./context.js";
import { toDetailDto, toSummaryDto } from "./dto.js";

/** Org-scoped reads of standalone E2E runs. */
export class E2eReadModel {
  constructor(private readonly ctx: E2eContext) {}

  async listRuns(orgId: string, projectIdOrSlug: string, limit = 30): Promise<E2eRunSummaryDto[]> {
    const project = await this.ctx.deps.dbScope
      .forOrg(orgId)
      .query((tx) => requireProject(orgId, projectIdOrSlug, tx));

    const max = Math.min(Math.max(limit, 1), 100);
    const rows = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(e2eRuns)
        .where(and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.projectId, project.id)))
        .orderBy(desc(e2eRuns.createdAt))
        .limit(max),
    );
    if (rows.length === 0) return [];

    const runIds = rows.map((r) => r.id);
    const arts = await this.ctx.deps.dbScope.forOrg(orgId).query((tx) =>
      tx
        .select()
        .from(e2eRunArtifacts)
        .where(and(eq(e2eRunArtifacts.orgId, orgId), inArray(e2eRunArtifacts.e2eRunId, runIds))),
    );
    const artsByRun = new Map<string, E2eRunArtifactRow[]>();
    for (const art of arts) {
      const list = artsByRun.get(art.e2eRunId) ?? [];
      list.push(art);
      artsByRun.set(art.e2eRunId, list);
    }

    return rows.map((r) => toSummaryDto(r, artsByRun.get(r.id) ?? [], this.ctx.controlPlanePublicUrl, project.slug));
  }

  async getRun(orgId: string, runId: string): Promise<E2eRunDetailDto> {
    if (!isUuid(runId)) {
      throw new HttpError(404, "E2E run not found");
    }

    const result = await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [row] = await tx
        .select()
        .from(e2eRuns)
        .where(and(eq(e2eRuns.orgId, orgId), eq(e2eRuns.id, runId)))
        .limit(1);
      if (!row) return null;

      const [proj] = await tx
        .select({ slug: projects.slug })
        .from(projects)
        .where(and(eq(projects.orgId, orgId), eq(projects.id, row.projectId)))
        .limit(1);

      const arts = await tx
        .select()
        .from(e2eRunArtifacts)
        .where(and(eq(e2eRunArtifacts.orgId, orgId), eq(e2eRunArtifacts.e2eRunId, row.id)));

      return { row, projectSlug: proj?.slug, arts };
    });

    if (!result) {
      throw new HttpError(404, "E2E run not found");
    }
    return toDetailDto(result.row, result.arts, this.ctx.controlPlanePublicUrl, result.projectSlug);
  }
}
