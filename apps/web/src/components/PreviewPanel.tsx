import { useEffect, useState } from "react";
import { Clock, ExternalLink, Loader2, Play, RotateCcw, Square } from "lucide-react";
import type { PreviewConfig, PreviewStatus, TaskDetail } from "@sdlc-ai/shared";
import { Badge, type BadgeProps } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  useExtendPreviewMutation,
  useOpenPreviewMutation,
  useStartPreviewMutation,
  useStopPreviewMutation,
} from "~/lib/task-query";

const VARIANT: Record<PreviewStatus, NonNullable<BadgeProps["variant"]>> = {
  STARTING: "info",
  RUNNING: "success",
  STOPPING: "secondary",
  STOPPED: "secondary",
  FAILED: "destructive",
};

const LABEL: Record<PreviewStatus, string> = {
  STARTING: "Starting…",
  RUNNING: "Live",
  STOPPING: "Stopping…",
  STOPPED: "Stopped",
  FAILED: "Failed",
};

function formatRemaining(expiresAtIso: string, nowMs: number): string {
  const diffMs = Date.parse(expiresAtIso) - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "Expired";
  const totalSec = Math.ceil(diffMs / 1000);
  if (totalSec < 60) return `${totalSec}s left`;
  const mins = Math.ceil(totalSec / 60);
  if (mins < 60) return `${mins}m left`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m left` : `${hours}h left`;
}

function formatPreviewHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname && parsed.pathname !== "/" ? `${parsed.host}${parsed.pathname}` : parsed.host;
  } catch {
    return url;
  }
}

export interface PreviewPanelProps {
  task: TaskDetail;
  previewConfig?: PreviewConfig | null;
}

export function PreviewPanel({ task, previewConfig }: PreviewPanelProps) {
  const preview = task.preview;
  const startMutation = useStartPreviewMutation(task.id);
  const stopMutation = useStopPreviewMutation(task.id);
  const extendMutation = useExtendPreviewMutation(task.id);
  const openMutation = useOpenPreviewMutation(task.id);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isActive = preview?.status === "STARTING" || preview?.status === "RUNNING";
  useEffect(() => {
    if (!isActive) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(id);
  }, [isActive, preview?.expiresAt]);

  const activeMutationError =
    startMutation.error ?? stopMutation.error ?? extendMutation.error ?? openMutation.error;

  const handleOpen = async () => {
    const win = window.open("about:blank", "_blank");
    try {
      const session = await openMutation.mutateAsync();
      if (win) {
        win.opener = null;
        win.location.href = session.url;
      } else {
        window.open(session.url, "_blank", "noopener,noreferrer");
      }
    } catch {
      win?.close();
    }
  };

  if (!previewConfig?.enabled && !preview) {
    return (
      <p className="text-sm text-muted-foreground">
        Feature previews are not configured for this project yet. Add a top-level <code className="font-mono text-xs">preview</code> block in Project Settings to test branches live before merging.
      </p>
    );
  }

  const canStart = Boolean(previewConfig?.enabled && task.branchName);
  const busy = startMutation.isPending || stopMutation.isPending || extendMutation.isPending || openMutation.isPending;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 text-sm">
          {preview ? (
            <>
              <Badge variant={VARIANT[preview.status]} className="gap-1">
                {(preview.status === "STARTING" || preview.status === "STOPPING") && (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                )}
                {LABEL[preview.status]}
              </Badge>
              <span className="font-mono text-xs text-muted-foreground" title={preview.url}>
                {formatPreviewHost(preview.url)}
              </span>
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
              <Button size="sm" onClick={() => void handleOpen()} disabled={busy}>
                {openMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                ) : (
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                )}
                Open Preview
              </Button>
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
            <Button
              variant="outline"
              size="sm"
              onClick={() => stopMutation.mutate()}
              disabled={busy}
            >
              <Square className="h-3.5 w-3.5" aria-hidden /> Cancel
            </Button>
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

      {preview?.status === "FAILED" && preview.error && (
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {preview.error}
        </p>
      )}
      {preview?.status === "STOPPED" && preview.error && (
        <p className="text-xs text-muted-foreground">{preview.error}</p>
      )}
      {activeMutationError && (
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {activeMutationError.message}
        </p>
      )}
    </div>
  );
}
