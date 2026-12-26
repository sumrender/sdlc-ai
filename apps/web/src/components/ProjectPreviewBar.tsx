import { useEffect, useState } from "react";
import type { ProjectDetail, ProjectMainPreview } from "@sdlc-ai/shared";
import { PreviewLogDrawer, usePreviewServiceFilter } from "~/components/preview/PreviewLogDrawer";
import { useOriginCopier } from "~/components/preview/PreviewOrigin";
import { ProjectMainPreviewRow } from "~/components/preview/ProjectMainPreviewRow";
import { ProjectPreviewControls } from "~/components/preview/ProjectPreviewControls";
import { ProjectPreviewSummary } from "~/components/preview/ProjectPreviewSummary";
import { MAX_UI_PREVIEW_LOG_LINES, openPreviewSessionWindow } from "~/components/preview/preview-format";
import { ErrorBanner } from "~/components/ui/error-banner";
import { useApi } from "~/lib/api-context";
import { usePreviewLogStream } from "~/lib/preview-log-stream";
import { useProjectPreview, useProjectPreviewActions } from "~/lib/settings-query";
import { useNowTick } from "~/lib/use-now-tick";
import { cn } from "~/lib/utils";

export interface ProjectPreviewBarProps {
  project: ProjectDetail;
  mainPreview: ProjectMainPreview | null;
}

export function ProjectPreviewBar({ project, mainPreview }: ProjectPreviewBarProps) {
  const { client } = useApi();
  const previewConfig = project.config.preview;
  const previewEnabled = Boolean(previewConfig?.enabled);

  const previewQuery = useProjectPreview(project.id, previewEnabled);
  const actions = useProjectPreviewActions(project.id);

  const [branchInput, setBranchInput] = useState(project.defaultBranch);
  const copier = useOriginCopier();
  const [showStandaloneLauncher, setShowStandaloneLauncher] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);

  useEffect(() => {
    setBranchInput(project.defaultBranch);
    setShowStandaloneLauncher(false);
  }, [project.id, project.defaultBranch]);

  const preview = previewQuery.data ?? null;
  const isActive = preview?.status === "STARTING" || preview?.status === "RUNNING";
  const nowMs = useNowTick(isActive, 15_000, preview?.expiresAt);

  const previewId = preview?.id;
  const serviceFilter = usePreviewServiceFilter(previewId);
  const {
    logLines,
    streamState,
    reconnect: reconnectLogs,
  } = usePreviewLogStream({
    enabled: logsOpen && Boolean(previewId),
    url: preview ? client.projectPreviewLogsUrl(project.id, preview.branchName) : "",
    previewId,
    check: async () => {
      const current = await client.getProjectPreview(project.id, preview?.branchName);
      return current !== null && current.id === previewId;
    },
    maxLines: MAX_UI_PREVIEW_LOG_LINES,
  });

  if (!previewEnabled) {
    return null;
  }

  const mainUrl = mainPreview?.mainUrl ?? null;
  const pinnedPreview = mainPreview?.preview ?? null;
  const isStandaloneMain = Boolean(
    preview && (preview.isMain || (pinnedPreview && pinnedPreview.id === preview.id)),
  );
  const hasTaskMainPreview = Boolean(pinnedPreview && !isStandaloneMain);

  const handleOpen = (target: "task" | "main") =>
    openPreviewSessionWindow(() =>
      target === "main"
        ? actions.openMain.mutateAsync()
        : actions.open.mutateAsync({ target: "task" }),
    );

  const handleStart = () => {
    const trimmed = branchInput.trim();
    actions.start.mutate(trimmed ? { branchName: trimmed } : {});
  };

  const showStandaloneRow = !hasTaskMainPreview || Boolean(preview) || showStandaloneLauncher;

  return (
    <div
      data-testid="project-preview-bar"
      className="overflow-hidden rounded-xl border border-border bg-card text-sm"
    >
      {hasTaskMainPreview && mainUrl && pinnedPreview && (
        <ProjectMainPreviewRow
          mainUrl={mainUrl}
          pinnedPreview={pinnedPreview}
          taskTitle={mainPreview?.taskTitle}
          actions={actions}
          copier={copier}
          onOpen={() => void handleOpen("main")}
          showLauncherToggle={!preview}
          launcherOpen={showStandaloneLauncher}
          onToggleLauncher={() => setShowStandaloneLauncher((v) => !v)}
        />
      )}

      {showStandaloneRow && (
        <div
          data-testid="project-standalone-preview-bar"
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 px-4 py-2.5",
            hasTaskMainPreview && mainUrl && "border-t border-border bg-secondary/20",
          )}
        >
          <ProjectPreviewSummary
            preview={preview}
            mainUrl={mainUrl}
            isStandaloneMain={isStandaloneMain}
            hasTaskMainPreview={hasTaskMainPreview}
            ttlMinutes={previewConfig?.ttlMinutes ?? 30}
            nowMs={nowMs}
            copier={copier}
          />
          <ProjectPreviewControls
            preview={preview}
            mainUrl={mainUrl}
            isStandaloneMain={isStandaloneMain}
            actions={actions}
            onOpen={(target) => void handleOpen(target)}
            defaultBranch={project.defaultBranch}
            archived={project.archivedAt !== null}
            branchInput={branchInput}
            onBranchInputChange={setBranchInput}
            onStart={handleStart}
            logsOpen={logsOpen}
            onToggleLogs={() => setLogsOpen((v) => !v)}
          />
        </div>
      )}

      {preview?.status === "FAILED" && preview.error && (
        <ErrorBanner variant="bar">{preview.error}</ErrorBanner>
      )}
      {preview?.status === "STOPPED" && preview.error && (
        <p className="border-t border-border bg-secondary/30 px-4 py-2 text-xs text-muted-foreground">
          {preview.error}
        </p>
      )}
      {actions.error && <ErrorBanner variant="bar">{actions.error.message}</ErrorBanner>}
      {copier.failed && (
        <ErrorBanner variant="bar" tone="warning">
          Could not copy preview origin to clipboard.
        </ErrorBanner>
      )}

      {preview && logsOpen && (
        <PreviewLogDrawer
          previewId={previewId}
          serviceFilter={serviceFilter}
          logLines={logLines}
          streamState={streamState}
          onReconnect={reconnectLogs}
          ariaLabel="Project preview service logs"
          showHeaderStatus
        />
      )}
    </div>
  );
}
