import { and, eq } from "drizzle-orm";
import { isPlaywrightReportAttachment } from "../artifacts/store.js";
import { e2eRunArtifacts, type E2eRunArtifactRow } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { isUuid } from "../pipeline/tasks.js";
import type { RecordArtifactInput } from "../routes/internal.js";
import type { E2eContext } from "./context.js";

/** Records worker-uploaded artifacts and looks them up, tenant-scoped, for download. */
export class E2eRunArtifacts {
  constructor(private readonly ctx: E2eContext) {}

  async recordArtifact(input: RecordArtifactInput & { orgId: string }): Promise<void> {
    if (isPlaywrightReportAttachment(input.name)) {
      // Keep relative attachments in S3/FS so Playwright HTML reports load them,
      // without cluttering the artifact table (ADR-0006).
      return;
    }

    const meta = (await this.ctx.resolveRunMeta(input.runId))?.meta;

    const firstSlash = input.name.indexOf("/");
    const prefixSeg = firstSlash > 0 ? input.name.slice(0, firstSlash) : null;
    const componentId =
      prefixSeg && meta?.componentIds.includes(prefixSeg)
        ? prefixSeg
        : meta?.componentIds.length === 1
          ? meta.componentIds[0]!
          : null;

    await this.ctx.deps.dbScope.forOrg(input.orgId).query((tx) =>
      tx.insert(e2eRunArtifacts).values({
        orgId: input.orgId,
        e2eRunId: input.runId,
        componentId,
        type: input.type,
        name: input.name,
        storageKey: input.storageKey,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
      }),
    );
  }

  async getArtifactRow(orgId: string, runId: string, artifactId: string): Promise<E2eRunArtifactRow> {
    if (!isUuid(runId) || !isUuid(artifactId)) {
      throw new HttpError(404, "Artifact not found");
    }
    const row = await this.ctx.deps.dbScope.forOrg(orgId).query(async (tx) => {
      const [found] = await tx
        .select()
        .from(e2eRunArtifacts)
        .where(
          and(
            eq(e2eRunArtifacts.id, artifactId),
            eq(e2eRunArtifacts.e2eRunId, runId),
            eq(e2eRunArtifacts.orgId, orgId),
          ),
        )
        .limit(1);
      return found ?? null;
    });
    if (!row || !row.storageKey.startsWith(`orgs/${orgId}/`)) {
      throw new HttpError(404, "Artifact not found");
    }
    return row;
  }
}
