import type { E2eRunArtifactDto, E2eRunDetailDto, E2eRunSummaryDto } from "@sdlc-ai/shared";
import type { E2eRunArtifactRow, E2eRunRow } from "../db/schema.js";

export function toE2eArtifactDto(row: E2eRunArtifactRow): E2eRunArtifactDto {
  return {
    id: row.id,
    e2eRunId: row.e2eRunId,
    componentId: row.componentId,
    type: row.type,
    name: row.name,
    storageKey: row.storageKey,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt.toISOString(),
  };
}

function findHtmlReportUrl(
  runId: string,
  artifacts: readonly E2eRunArtifactRow[],
  controlPlanePublicUrl: string,
): string | null {
  const report = artifacts.find(
    (a) => a.type === "REPORT" && /(?:^|\/)playwright-report\/index\.html$/i.test(a.name),
  );
  if (!report) return null;
  const idx = report.name.lastIndexOf("playwright-report/");
  const prefix = idx > 0 ? report.name.slice(0, idx) : "";
  return `${controlPlanePublicUrl}/api/e2e-runs/${runId}/report/${prefix}playwright-report/index.html`;
}

export function toSummaryDto(
  row: E2eRunRow,
  artifacts: readonly E2eRunArtifactRow[],
  controlPlanePublicUrl: string,
  projectSlug?: string,
): E2eRunSummaryDto {
  return {
    id: row.id,
    orgId: row.orgId,
    projectId: row.projectId,
    ...(projectSlug ? { projectSlug } : {}),
    triggerSource: row.triggerSource,
    ref: row.ref,
    commitSha: row.commitSha,
    pullRequestNumber: row.pullRequestNumber,
    componentIds: row.componentIds,
    capture: row.capture,
    grep: row.grep,
    specPaths: row.specPaths,
    postPrComment: row.postPrComment,
    status: row.status,
    executionRef: row.executionRef,
    exitCode: row.exitCode,
    passed: row.passed,
    failed: row.failed,
    skipped: row.skipped,
    durationMs: row.durationMs,
    summaryMarkdown: row.summaryMarkdown,
    error: row.error,
    timeoutSec: row.timeoutSec,
    reportUrl: findHtmlReportUrl(row.id, artifacts, controlPlanePublicUrl),
    uiUrl: `${controlPlanePublicUrl}/e2e-runs/${row.id}`,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toDetailDto(
  row: E2eRunRow,
  artifacts: readonly E2eRunArtifactRow[],
  controlPlanePublicUrl: string,
  projectSlug?: string,
): E2eRunDetailDto {
  return {
    ...toSummaryDto(row, artifacts, controlPlanePublicUrl, projectSlug),
    commandResults: row.commandResults ?? [],
    artifacts: artifacts.map(toE2eArtifactDto),
  };
}
