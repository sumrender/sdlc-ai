import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { PreviewConfig, ProjectMainPreview, TaskDetail } from "@sdlc-ai/shared";
import { PreviewLogDrawer, usePreviewServiceFilter } from "~/components/preview/PreviewLogDrawer";
import { TaskPreviewControls } from "~/components/preview/TaskPreviewControls";
import { TaskPreviewSummary } from "~/components/preview/TaskPreviewSummary";
import {
  MAX_UI_PREVIEW_LOG_LINES,
  formatPreviewHost,
  openPreviewSessionWindow,
} from "~/components/preview/preview-format";
import { ErrorBanner } from "~/components/ui/error-banner";
import { useApi } from "~/lib/api-context";
import { previewLogStreamLabel, usePreviewLogStream } from "~/lib/preview-log-stream";
import { useTaskPreviewActions } from "~/lib/task-query";
import { useNowTick } from "~/lib/use-now-tick";
import { cn } from "~/lib/utils";

export interface PreviewPanelProps {
  task: TaskDetail;
  previewConfig?: PreviewConfig | null;
  mainPreview?: ProjectMainPreview | null;
}

export function PreviewPanel({ task, previewConfig, mainPreview }: PreviewPanelProps) {
  const preview = task.preview;
  const { client } = useApi();
  const actions = useTaskPreviewActions(task.id);
  const [logsOpen, setLogsOpen] = useState(false);

  const previewId = preview?.id;
  const serviceFilter = usePreviewServiceFilter(previewId);
  const {
    logLines,
    streamState,
    reconnect: reconnectLogs,
  } = usePreviewLogStream({
    enabled: logsOpen && Boolean(previewId),
    url: client.previewLogsUrl(task.id),
    previewId,
    check: async () => {
      const current = await client.getTaskPreview(task.id);
      return current !== null && current.id === previewId;
    },
    maxLines: MAX_UI_PREVIEW_LOG_LINES,
  });

  const isActive = preview?.status === "STARTING" || preview?.status === "RUNNING";
  const nowMs = useNowTick(isActive, 15_000, preview?.expiresAt);

  const handleOpen = (target: "task" | "main") =>
    openPreviewSessionWindow(() => actions.open.mutateAsync({ target }));

  if (!previewConfig?.enabled && !preview) {
    return (
      <p className="text-sm text-muted-foreground">
        Feature previews are not configured for this project yet. Add a top-level <code className="font-mono text-xs">preview</code> block in Project Settings to test branches live before merging.
      </p>
    );
  }

  const mainUrl = preview?.mainUrl ?? mainPreview?.mainUrl ?? null;
  const otherPinnedTask =
    mainPreview?.preview && mainPreview.preview.taskId !== task.id
      ? {
          taskTitle: mainPreview.taskTitle ?? mainPreview.preview.branchName,
          mainHost: mainUrl ? formatPreviewHost(mainUrl) : null,
        }
      : null;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TaskPreviewSummary
          preview={preview}
          branchName={task.branchName}
          ttlMinutes={previewConfig?.ttlMinutes ?? 30}
          mainUrl={mainUrl}
          isActive={isActive}
          nowMs={nowMs}
        />
        <TaskPreviewControls
          preview={preview}
          mainUrl={mainUrl}
          canStart={Boolean(previewConfig?.enabled && task.branchName)}
          actions={actions}
          onOpen={(target) => void handleOpen(target)}
        />
      </div>

      {isActive && !preview?.isMain && otherPinnedTask && (
        <p className="text-xs text-muted-foreground">
          Main Preview{otherPinnedTask.mainHost ? ` (${otherPinnedTask.mainHost})` : ""} is currently pinned to{" "}
          <span className="font-medium text-foreground">{otherPinnedTask.taskTitle}</span>. Pinning will switch it to this task.
        </p>
      )}

      {preview?.status === "FAILED" && preview.error && <ErrorBanner>{preview.error}</ErrorBanner>}
      {preview?.status === "STOPPED" && preview.error && (
        <p className="text-xs text-muted-foreground">{preview.error}</p>
      )}
      {preview && (
        <div className="overflow-hidden rounded-lg border border-border bg-card">
          <button
            type="button"
            onClick={() => setLogsOpen((v) => !v)}
            aria-expanded={logsOpen}
            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground hover:bg-secondary/60"
          >
            <span className="flex items-center gap-2">
              <ChevronRight
                className={cn(
                  "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform",
                  logsOpen && "rotate-90",
                )}
                aria-hidden
              />
              <span>See logs of preview</span>
            </span>
            {logsOpen && (
              <span className="text-[11px] font-normal text-muted-foreground">
                {previewLogStreamLabel(streamState)}
              </span>
            )}
          </button>

          {logsOpen && (
            <PreviewLogDrawer
              previewId={previewId}
              serviceFilter={serviceFilter}
              logLines={logLines}
              streamState={streamState}
              onReconnect={reconnectLogs}
              ariaLabel="Preview service logs"
            />
          )}
        </div>
      )}

      {actions.error && <ErrorBanner>{actions.error.message}</ErrorBanner>}
    </div>
  );
}
