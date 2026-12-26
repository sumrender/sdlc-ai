import { and, desc, eq } from "drizzle-orm";
import { projects, taskPreviews } from "../db/schema.js";
import type { PreviewContext } from "./context.js";
import type { ResolvedPreviewTarget } from "./proxy.js";
import { MAX_DNS_LABEL_LENGTH, PREVIEW_HOST_SLUG_RE, PREVIEW_TASK_SLUG_RE } from "./tokens.js";

/** Maps a preview host label to its Task preview or project Main Preview. */
export class PreviewHostResolver {
  constructor(private readonly ctx: PreviewContext) {}

  async resolvePreviewHost(hostSlug: string): Promise<ResolvedPreviewTarget | null> {
    const clean = hostSlug.trim().toLowerCase();
    // Reject anything that cannot be a preview host label before touching the cache or the database.
    if (!clean || clean.length > MAX_DNS_LABEL_LENGTH || !PREVIEW_HOST_SLUG_RE.test(clean)) return null;

    const cached = this.ctx.hosts.get(clean);
    const now = Date.now();
    if (cached) {
      if (cached.expiresAtMs > now) return cached.target;
      this.ctx.hosts.invalidate(clean);
    }

    const [proj] = await this.ctx.deps.dbScope.system().query((tx) =>
      tx
        .select({
          id: projects.id,
          orgId: projects.orgId,
          slug: projects.slug,
          previewSlug: projects.previewSlug,
          name: projects.name,
        })
        .from(projects)
        .where(eq(projects.previewSlug, clean))
        .limit(1),
    );

    let resolved: ResolvedPreviewTarget | null = null;
    if (proj) {
      const [mainRow] = await this.ctx.deps.dbScope.forOrg(proj.orgId).query((tx) =>
        tx
          .select()
          .from(taskPreviews)
          .where(
            and(
              eq(taskPreviews.orgId, proj.orgId),
              eq(taskPreviews.projectId, proj.id),
              eq(taskPreviews.isMain, true),
            ),
          )
          .orderBy(desc(taskPreviews.promotedAt), desc(taskPreviews.createdAt))
          .limit(1),
      );

      resolved = {
        kind: "project_main",
        orgId: proj.orgId,
        hostSlug: proj.previewSlug,
        project: proj,
        preview: mainRow ?? null,
      };
    } else if (PREVIEW_TASK_SLUG_RE.test(clean)) {
      const [row] = await this.ctx.deps.dbScope.system().query((tx) =>
        tx
          .select()
          .from(taskPreviews)
          .where(eq(taskPreviews.slug, clean))
          .orderBy(desc(taskPreviews.createdAt))
          .limit(1),
      );

      resolved = row ? { kind: "task", orgId: row.orgId, hostSlug: row.slug, preview: row } : null;
    }

    this.ctx.hosts.set(clean, resolved, Date.now());
    return resolved;
  }
}
