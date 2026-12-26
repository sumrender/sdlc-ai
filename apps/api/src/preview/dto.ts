import type { TaskPreviewDto } from "@sdlc-ai/shared";
import type { TaskPreviewRow } from "../db/schema.js";
import { buildPreviewUrl, isValidPreviewHostSlug, type PreviewHostConfig } from "./tokens.js";

export function toTaskPreviewDto(
  row: TaskPreviewRow,
  hostConfig: PreviewHostConfig,
  previewSlug?: string | null,
): TaskPreviewDto {
  const mainUrl =
    previewSlug && isValidPreviewHostSlug(previewSlug, hostConfig.hostPrefix)
      ? buildPreviewUrl(previewSlug, row.exposePath, hostConfig)
      : null;

  return {
    id: row.id,
    orgId: row.orgId,
    taskId: row.taskId,
    projectId: row.projectId,
    slug: row.slug,
    status: row.status,
    branchName: row.branchName,
    commitSha: row.commitSha,
    url: buildPreviewUrl(row.slug, row.exposePath, hostConfig),
    isMain: row.isMain,
    promotedAt: row.promotedAt ? row.promotedAt.toISOString() : null,
    mainUrl,
    targetPort: row.targetPort,
    exposePath: row.exposePath,
    rewriteHost: row.rewriteHost,
    ttlMinutes: row.ttlMinutes,
    expiresAt: row.expiresAt.toISOString(),
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    readyAt: row.readyAt ? row.readyAt.toISOString() : null,
    stoppedAt: row.stoppedAt ? row.stoppedAt.toISOString() : null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
  };
}
