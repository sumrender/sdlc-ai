import { useState } from "react";
import {
  ChevronRight,
  Clock,
  ExternalLink,
  Loader2,
  Pin,
  PinOff,
  Play,
  RotateCcw,
  Square,
} from "lucide-react";
import type { PreviewConfig, ProjectMainPreview, TaskDetail } from "@sdlc-ai/shared";
import { PreviewLogDrawer, usePreviewServiceFilter } from "~/components/preview/PreviewLogDrawer";
import {
  MAX_UI_PREVIEW_LOG_LINES,
  PREVIEW_STATUS_LABEL,
  PREVIEW_STATUS_VARIANT,
  formatPreviewHost,
  formatRemaining,
  openPreviewSessionWindow,
} from "~/components/preview/preview-format";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { useApi } from "~/lib/api-context";
import { previewLogStreamLabel, usePreviewLogStream } from "~/lib/preview-log-stream";
import {
  useDemotePreviewMutation,
  useExtendPreviewMutation,
  useOpenPreviewMutation,
  usePromotePreviewMutation,
  useStartPreviewMutation,
  useStopPreviewMutation,
} from "~/lib/task-query";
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
  const startMutation = useStartPreviewMutation(task.id);
  const stopMutation = useStopPreviewMutation(task.id);
  const extendMutation = useExtendPreviewMutation(task.id);
  const openMutation = useOpenPreviewMutation(task.id);
  const promoteMutation = usePromotePreviewMutation(task.id);
  const demoteMutation = useDemotePreviewMutation(task.id);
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

  const activeMutationError =
    startMutation.error ??
    stopMutation.error ??
    extendMutation.error ??
    openMutation.error ??
    promoteMutation.error ??
    demoteMutation.error;

  const handleOpen = (target: "task" | "main" = "task") =>
    openPreviewSessionWindow(() => openMutation.mutateAsync({ target }));

  if (!previewConfig?.enabled && !preview) {
    return (
      <p className="text-sm text-muted-foreground">
        Feature previews are not configured for this project yet. Add a top-level <code className="font-mono text-xs">preview</code> block in Project Settings to test branches live before merging.
      </p>
    );
  }

  const canStart = Boolean(previewConfig?.enabled && task.branchName);
  const busy =
    startMutation.isPending ||
    stopMutation.isPending ||
    extendMutation.isPending ||
    openMutation.isPending ||
    promoteMutation.isPending ||
    demoteMutation.isPending;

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
        <div className="flex flex-wrap items-center gap-2.5 text-sm">
          {preview ? (
            <>
              <Badge variant={PREVIEW_STATUS_VARIANT[preview.status]} className="gap-1">
                {(preview.status === "STARTING" || preview.status === "STOPPING") && (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                )}
                {PREVIEW_STATUS_LABEL[preview.status]}
              </Badge>
              {preview.isMain && isActive && mainUrl && (
                <Badge variant="info" className="gap-1" data-testid="main-preview-badge">
                  <Pin className="h-3 w-3" aria-hidden />
                  Main Preview
                </Badge>
              )}
              {preview.isMain && isActive && mainUrl ? (
                <>
                  <span className="font-mono text-xs font-medium text-foreground" title={mainUrl}>
                    {formatPreviewHost(mainUrl)}
                  </span>
                  <span className="font-mono text-xs text-muted-foreground" title={preview.url}>
                    ({formatPreviewHost(preview.url)})
                  </span>
                </>
              ) : (
                <span className="font-mono text-xs text-muted-foreground" title={preview.url}>
                  {formatPreviewHost(preview.url)}
                </span>
              )}
              <span className="text-xs text-muted-foreground">
                branch <code className="font-mono">{preview.branchName}</code> · port {preview.targetPort}
              </span>
              {preview.status === "RUNNING" && (
                <span className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary/60 px-2 py-0.5 text-xs text-muted-foreground">
                  <Clock className="h-3 w-3" aria-hidden />
                  {formatRemaining(preview.expiresAt, nowMs)}
                </span>
              )}
            </>
          ) : (
            <>
              <Badge variant="secondary">Idle</Badge>
              <span className="text-xs text-muted-foreground">
                {task.branchName
                  ? `Ready to launch preview on branch ${task.branchName} (${previewConfig?.ttlMinutes ?? 30}m TTL)`
                  : "Available once Development creates a feature branch"}
              </span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {preview?.status === "RUNNING" && (
            <>
              {preview.isMain && mainUrl ? (
                <>
                  <Button size="sm" onClick={() => void handleOpen("main")} disabled={busy}>
                    {openMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    ) : (
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                    )}
                    Open Main
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => void handleOpen("task")} disabled={busy}>
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                    Open Task URL
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => demoteMutation.mutate()}
                    disabled={busy}
                    title="Unpin from project Main Preview (keeps dynamic task URL running)"
                  >
                    <PinOff className="h-3.5 w-3.5" aria-hidden />
                    Unpin Main
                  </Button>
                </>
              ) : (
                <>
                  <Button size="sm" onClick={() => void handleOpen("task")} disabled={busy}>
                    {openMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    ) : (
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                    )}
                    Open Preview
                  </Button>
                  {mainUrl && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => promoteMutation.mutate()}
                      disabled={busy}
                      title={`Pin to ${formatPreviewHost(mainUrl)}`}
                    >
                      {promoteMutation.isPending ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                      ) : (
                        <Pin className="h-3.5 w-3.5" aria-hidden />
                      )}
                      Pin to Main
                    </Button>
                  )}
                </>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => extendMutation.mutate({ minutes: 30 })}
                disabled={busy}
                title="Extend preview lifetime by 30 minutes"
              >
                +30m
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => stopMutation.mutate()}
                disabled={busy}
              >
                <Square className="h-3.5 w-3.5" aria-hidden /> Stop
              </Button>
            </>
          )}

          {preview?.status === "STARTING" && (
            <>
              {preview.isMain ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => demoteMutation.mutate()}
                  disabled={busy}
                >
                  <PinOff className="h-3.5 w-3.5" aria-hidden />
                  Unpin Main
                </Button>
              ) : (
                mainUrl && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => promoteMutation.mutate()}
                    disabled={busy}
                    title={`Pin to ${formatPreviewHost(mainUrl)}`}
                  >
                    {promoteMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    ) : (
                      <Pin className="h-3.5 w-3.5" aria-hidden />
                    )}
                    Pin to Main
                  </Button>
                )
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => stopMutation.mutate()}
                disabled={busy}
              >
                <Square className="h-3.5 w-3.5" aria-hidden /> Cancel
              </Button>
            </>
          )}

          {(!preview || preview.status === "STOPPED" || preview.status === "FAILED") && canStart && (
            <Button
              size="sm"
              variant={preview?.status === "FAILED" ? "outline" : "default"}
              onClick={() => startMutation.mutate({})}
              disabled={busy}
            >
              {startMutation.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              ) : preview?.status === "FAILED" || preview?.status === "STOPPED" ? (
                <RotateCcw className="h-3.5 w-3.5" aria-hidden />
              ) : (
                <Play className="h-3.5 w-3.5" aria-hidden />
              )}
              {preview?.status === "FAILED"
                ? "Retry Preview"
                : preview?.status === "STOPPED"
                  ? "Restart Preview"
                  : "Start Preview"}
            </Button>
          )}
        </div>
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

      {activeMutationError && <ErrorBanner>{activeMutationError.message}</ErrorBanner>}
    </div>
  );
}
