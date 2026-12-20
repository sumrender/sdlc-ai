import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  Check,
  Clock,
  Copy,
  ExternalLink,
  GitBranch,
  Loader2,
  Pin,
  PinOff,
  Play,
  RotateCcw,
  Square,
  Terminal,
} from "lucide-react";
import type { ProjectDetail, ProjectMainPreview } from "@sdlc-ai/shared";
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
import { Input } from "~/components/ui/input";
import { useApi } from "~/lib/api-context";
import { useCopyToClipboard } from "~/lib/clipboard";
import { usePreviewLogStream } from "~/lib/preview-log-stream";
import {
  useDemoteProjectMainPreviewMutation,
  useExtendProjectPreviewMutation,
  useOpenProjectMainPreviewMutation,
  useOpenProjectPreviewMutation,
  useProjectPreview,
  usePromoteProjectPreviewMutation,
  useStartProjectPreviewMutation,
  useStopProjectPreviewMutation,
} from "~/lib/settings-query";
import { useNowTick } from "~/lib/use-now-tick";
import { cn } from "~/lib/utils";

function CopyOriginButton({
  copied,
  onClick,
  label = "Copy Main Preview origin",
}: {
  copied: boolean;
  onClick: () => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={copied ? "Copied origin" : label}
      className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
    >
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
    </button>
  );
}

export interface ProjectPreviewBarProps {
  project: ProjectDetail;
  mainPreview: ProjectMainPreview | null;
}

export function ProjectPreviewBar({ project, mainPreview }: ProjectPreviewBarProps) {
  const { client } = useApi();
  const previewConfig = project.config.preview;
  const previewEnabled = Boolean(previewConfig?.enabled);

  const previewQuery = useProjectPreview(project.id, previewEnabled);
  const startMutation = useStartProjectPreviewMutation(project.id);
  const stopMutation = useStopProjectPreviewMutation(project.id);
  const extendMutation = useExtendProjectPreviewMutation(project.id);
  const openMutation = useOpenProjectPreviewMutation(project.id);
  const promoteMutation = usePromoteProjectPreviewMutation(project.id);
  const openMainMutation = useOpenProjectMainPreviewMutation(project.id);
  const demoteMainMutation = useDemoteProjectMainPreviewMutation(project.id);

  const [branchInput, setBranchInput] = useState(project.defaultBranch);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const clipboard = useCopyToClipboard();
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

  const busy =
    startMutation.isPending ||
    stopMutation.isPending ||
    extendMutation.isPending ||
    openMutation.isPending ||
    promoteMutation.isPending ||
    openMainMutation.isPending ||
    demoteMainMutation.isPending;

  const activeError =
    startMutation.error ??
    stopMutation.error ??
    extendMutation.error ??
    openMutation.error ??
    promoteMutation.error ??
    openMainMutation.error ??
    demoteMainMutation.error;

  const handleOpen = (target: "task" | "main" = "task") =>
    openPreviewSessionWindow(() =>
      target === "main"
        ? openMainMutation.mutateAsync()
        : openMutation.mutateAsync({ target: "task" }),
    );

  const handleCopyOrigin = async (targetUrl: string) => {
    let textToCopy = targetUrl;
    try {
      textToCopy = new URL(targetUrl).origin;
    } catch {
      textToCopy = targetUrl;
    }
    const ok = await clipboard.copy(textToCopy);
    setCopiedUrl(ok ? targetUrl : null);
  };

  const handleStart = () => {
    const trimmed = branchInput.trim();
    startMutation.mutate(trimmed ? { branchName: trimmed } : {});
  };

  const archived = project.archivedAt !== null;
  const showStandaloneRow = !hasTaskMainPreview || Boolean(preview) || showStandaloneLauncher;
  const ttlMinutes = previewConfig?.ttlMinutes ?? 30;

  const logsToggleButton = preview ? (
    <Button
      type="button"
      size="sm"
      variant={logsOpen ? "secondary" : "outline"}
      onClick={() => setLogsOpen((v) => !v)}
      aria-expanded={logsOpen}
    >
      <Terminal className="h-3.5 w-3.5" aria-hidden />
      Logs
    </Button>
  ) : null;

  return (
    <div
      data-testid="project-preview-bar"
      className="overflow-hidden rounded-xl border border-border bg-card text-sm"
    >
      {hasTaskMainPreview && mainUrl && pinnedPreview && (
        <div
          data-testid="project-main-preview-bar"
          className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="info" className="gap-1">
              <Pin className="h-3 w-3" aria-hidden />
              Main Preview
            </Badge>
            <span className="min-w-0 break-all font-mono text-xs text-foreground" title={mainUrl}>
              {formatPreviewHost(mainUrl)}
            </span>
            <CopyOriginButton
              copied={clipboard.state === "copied" && copiedUrl === mainUrl}
              onClick={() => void handleCopyOrigin(mainUrl)}
              label="Copy Main Preview origin"
            />
            <span className="text-xs text-muted-foreground">
              pinned to{" "}
              {pinnedPreview.taskId ? (
                <Link
                  to="/tasks/$id"
                  params={{ id: pinnedPreview.taskId }}
                  className="font-medium text-foreground underline-offset-2 hover:underline"
                >
                  {mainPreview?.taskTitle ?? pinnedPreview.branchName}
                </Link>
              ) : (
                <span className="font-medium text-foreground">branch {pinnedPreview.branchName}</span>
              )}
              {pinnedPreview.status === "STARTING" ? " (starting…)" : ""}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {pinnedPreview.status === "RUNNING" && (
              <Button size="sm" onClick={() => void handleOpen("main")} disabled={busy}>
                {openMainMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                ) : (
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                )}
                Open Main
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              onClick={() => demoteMainMutation.mutate()}
              disabled={busy}
            >
              <PinOff className="h-3.5 w-3.5" aria-hidden />
              Unpin
            </Button>
            {!preview && (
              <Button
                type="button"
                size="sm"
                variant={showStandaloneLauncher ? "secondary" : "outline"}
                onClick={() => setShowStandaloneLauncher((v) => !v)}
                aria-expanded={showStandaloneLauncher}
              >
                <Play className="h-3.5 w-3.5" aria-hidden />
                Branch preview
              </Button>
            )}
          </div>
        </div>
      )}

      {showStandaloneRow && (
        <div
          data-testid="project-standalone-preview-bar"
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 px-4 py-2.5",
            hasTaskMainPreview && mainUrl && "border-t border-border bg-secondary/20",
          )}
        >
          <div className="flex flex-wrap items-center gap-2">
            {preview ? (
              <>
                <Badge variant={PREVIEW_STATUS_VARIANT[preview.status]} className="gap-1">
                  {(preview.status === "STARTING" || preview.status === "STOPPING") && (
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                  )}
                  {PREVIEW_STATUS_LABEL[preview.status]}
                </Badge>
                {isStandaloneMain && (
                  <Badge variant="info" className="gap-1">
                    <Pin className="h-3 w-3" aria-hidden />
                    Main
                  </Badge>
                )}
                {isStandaloneMain && mainUrl ? (
                  <>
                    <span className="font-mono text-xs text-foreground" title={mainUrl}>
                      {formatPreviewHost(mainUrl)}
                    </span>
                    <CopyOriginButton
                      copied={clipboard.state === "copied" && copiedUrl === mainUrl}
                      onClick={() => void handleCopyOrigin(mainUrl)}
                      label="Copy Main Preview origin"
                    />
                  </>
                ) : preview.status === "RUNNING" || preview.status === "STARTING" ? (
                  <>
                    <span className="min-w-0 break-all font-mono text-xs text-foreground" title={preview.url}>
                      {formatPreviewHost(preview.url)}
                    </span>
                    <CopyOriginButton
                      copied={clipboard.state === "copied" && copiedUrl === preview.url}
                      onClick={() => void handleCopyOrigin(preview.url)}
                      label="Copy preview origin"
                    />
                  </>
                ) : mainUrl ? (
                  <>
                    <span className="font-mono text-xs text-foreground" title={mainUrl}>
                      {formatPreviewHost(mainUrl)}
                    </span>
                    <CopyOriginButton
                      copied={clipboard.state === "copied" && copiedUrl === mainUrl}
                      onClick={() => void handleCopyOrigin(mainUrl)}
                      label="Copy Main Preview origin"
                    />
                  </>
                ) : null}
                <span className="text-xs text-muted-foreground">
                  branch <code className="font-mono text-foreground">{preview.branchName}</code>
                  {(preview.status === "RUNNING" || preview.status === "STARTING") && ` · port ${preview.targetPort}`}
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
                <Badge variant="secondary">Preview</Badge>
                {!hasTaskMainPreview && mainUrl && (
                  <>
                    <span className="font-mono text-xs text-foreground" title={mainUrl}>
                      {formatPreviewHost(mainUrl)}
                    </span>
                    <CopyOriginButton
                      copied={clipboard.state === "copied" && copiedUrl === mainUrl}
                      onClick={() => void handleCopyOrigin(mainUrl)}
                      label="Copy Main Preview origin"
                    />
                  </>
                )}
                <span className="text-xs text-muted-foreground">
                  {hasTaskMainPreview ? `Start a separate branch preview · ${ttlMinutes}m TTL` : `Idle · ${ttlMinutes}m TTL`}
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {preview?.status === "RUNNING" && (
              <>
                <Button
                  size="sm"
                  onClick={() => void handleOpen(isStandaloneMain ? "main" : "task")}
                  disabled={busy}
                >
                  {openMutation.isPending || openMainMutation.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                  ) : (
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                  )}
                  Open Preview
                </Button>
                {isStandaloneMain ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => demoteMainMutation.mutate()}
                    disabled={busy}
                  >
                    <PinOff className="h-3.5 w-3.5" aria-hidden />
                    Unpin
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
                  onClick={() => extendMutation.mutate({ minutes: 30 })}
                  disabled={busy}
                  title="Extend preview lifetime by 30 minutes"
                >
                  +30m
                </Button>
                {logsToggleButton}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => stopMutation.mutate({ branchName: preview.branchName })}
                  disabled={busy}
                >
                  <Square className="h-3.5 w-3.5" aria-hidden /> Stop
                </Button>
              </>
            )}

            {preview?.status === "STARTING" && (
              <>
                {isStandaloneMain ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => demoteMainMutation.mutate()}
                    disabled={busy}
                  >
                    <PinOff className="h-3.5 w-3.5" aria-hidden />
                    Unpin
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
                      <Pin className="h-3.5 w-3.5" aria-hidden />
                      Pin to Main
                    </Button>
                  )
                )}
                {logsToggleButton}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => stopMutation.mutate({ branchName: preview.branchName })}
                  disabled={busy}
                >
                  <Square className="h-3.5 w-3.5" aria-hidden /> Cancel
                </Button>
              </>
            )}

            {(!preview || preview.status === "STOPPED" || preview.status === "FAILED") && (
              <>
                <div className="relative flex items-center">
                  <GitBranch className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                  <Input
                    aria-label="Preview branch"
                    value={branchInput}
                    onChange={(e) => setBranchInput(e.target.value)}
                    placeholder={project.defaultBranch}
                    disabled={busy || archived}
                    className="h-8 w-36 pl-7 font-mono text-xs"
                  />
                </div>
                <Button size="sm" variant="outline" onClick={handleStart} disabled={busy || archived}>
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
                {logsToggleButton}
              </>
            )}
          </div>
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
      {activeError && <ErrorBanner variant="bar">{activeError.message}</ErrorBanner>}
      {clipboard.state === "failed" && (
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
