import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowDown,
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
import {
  type PreviewLogLine,
  type PreviewStatus,
  type ProjectDetail,
  type ProjectMainPreview,
} from "@sdlc-ai/shared";
import { Badge, type BadgeProps } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useApi } from "~/lib/api-context";
import { previewLogStreamLabel, usePreviewLogStream } from "~/lib/preview-log-stream";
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
import { cn } from "~/lib/utils";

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

const MAX_UI_PREVIEW_LOG_LINES = 1_000;

function formatHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname && parsed.pathname !== "/" ? `${parsed.host}${parsed.pathname}` : parsed.host;
  } catch {
    return url;
  }
}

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

function formatLogTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString(undefined, { hour12: false });
}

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
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [showStandaloneLauncher, setShowStandaloneLauncher] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [logsOpen, setLogsOpen] = useState(false);
  const [serviceFilter, setServiceFilter] = useState<string>("all");
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const paneRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setBranchInput(project.defaultBranch);
    setShowStandaloneLauncher(false);
  }, [project.id, project.defaultBranch]);

  const preview = previewQuery.data ?? null;
  const isActive = preview?.status === "STARTING" || preview?.status === "RUNNING";

  useEffect(() => {
    setServiceFilter("all");
  }, [preview?.id]);

  const previewId = preview?.id;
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

  useEffect(() => {
    if (logsOpen) setPinnedToBottom(true);
  }, [logsOpen, previewId]);

  const serviceCounts = new Map<string, number>();
  for (const entry of logLines) {
    serviceCounts.set(entry.service, (serviceCounts.get(entry.service) ?? 0) + 1);
  }
  const distinctServices = Array.from(serviceCounts.keys());
  const activeServiceFilter = serviceFilter === "all" || serviceCounts.has(serviceFilter) ? serviceFilter : "all";
  const visibleLines =
    activeServiceFilter === "all" ? logLines : logLines.filter((entry) => entry.service === activeServiceFilter);

  useEffect(() => {
    if (!logsOpen || !pinnedToBottom) return;
    const el = paneRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visibleLines, pinnedToBottom, logsOpen]);

  const handleScroll = useCallback(() => {
    const el = paneRef.current;
    if (!el) return;
    setPinnedToBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = paneRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setPinnedToBottom(true);
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current !== null) {
        clearTimeout(copyTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isActive) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(id);
  }, [isActive, preview?.expiresAt]);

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

  const handleOpen = async (target: "task" | "main" = "task") => {
    const win = window.open("about:blank", "_blank");
    try {
      const session =
        target === "main"
          ? await openMainMutation.mutateAsync()
          : await openMutation.mutateAsync({ target: "task" });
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

  const handleCopyOrigin = async (targetUrl: string) => {
    if (copyTimeoutRef.current !== null) {
      clearTimeout(copyTimeoutRef.current);
      copyTimeoutRef.current = null;
    }
    setCopyError(null);
    try {
      let textToCopy = targetUrl;
      try {
        textToCopy = new URL(targetUrl).origin;
      } catch {
        textToCopy = targetUrl;
      }
      await navigator.clipboard.writeText(textToCopy);
      setCopiedUrl(targetUrl);
      copyTimeoutRef.current = setTimeout(() => {
        setCopiedUrl(null);
        copyTimeoutRef.current = null;
      }, 2000);
    } catch {
      setCopiedUrl(null);
      setCopyError("Could not copy preview origin to clipboard.");
      copyTimeoutRef.current = setTimeout(() => {
        setCopyError(null);
        copyTimeoutRef.current = null;
      }, 4000);
    }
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
              {formatHost(mainUrl)}
            </span>
            <CopyOriginButton
              copied={copiedUrl === mainUrl}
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
                <Badge variant={VARIANT[preview.status]} className="gap-1">
                  {(preview.status === "STARTING" || preview.status === "STOPPING") && (
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                  )}
                  {LABEL[preview.status]}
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
                      {formatHost(mainUrl)}
                    </span>
                    <CopyOriginButton
                      copied={copiedUrl === mainUrl}
                      onClick={() => void handleCopyOrigin(mainUrl)}
                      label="Copy Main Preview origin"
                    />
                  </>
                ) : preview.status === "RUNNING" || preview.status === "STARTING" ? (
                  <>
                    <span className="min-w-0 break-all font-mono text-xs text-foreground" title={preview.url}>
                      {formatHost(preview.url)}
                    </span>
                    <CopyOriginButton
                      copied={copiedUrl === preview.url}
                      onClick={() => void handleCopyOrigin(preview.url)}
                      label="Copy preview origin"
                    />
                  </>
                ) : mainUrl ? (
                  <>
                    <span className="font-mono text-xs text-foreground" title={mainUrl}>
                      {formatHost(mainUrl)}
                    </span>
                    <CopyOriginButton
                      copied={copiedUrl === mainUrl}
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
                      {formatHost(mainUrl)}
                    </span>
                    <CopyOriginButton
                      copied={copiedUrl === mainUrl}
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
                      title={`Pin to ${formatHost(mainUrl)}`}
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
                      title={`Pin to ${formatHost(mainUrl)}`}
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
        <p role="alert" className="border-t border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700">
          {preview.error}
        </p>
      )}
      {preview?.status === "STOPPED" && preview.error && (
        <p className="border-t border-border bg-secondary/30 px-4 py-2 text-xs text-muted-foreground">
          {preview.error}
        </p>
      )}
      {activeError && (
        <p role="alert" className="border-t border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700">
          {activeError.message}
        </p>
      )}
      {copyError && (
        <p role="alert" className="border-t border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800">
          {copyError}
        </p>
      )}

      {preview && logsOpen && (
        <div className="relative border-t border-border bg-[#121214] text-zinc-100">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-3.5 py-2">
            {logLines.length > 0 ? (
              <div role="group" aria-label="Filter preview logs by service" className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setServiceFilter("all")}
                  aria-pressed={activeServiceFilter === "all"}
                  className={cn(
                    "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                    activeServiceFilter === "all"
                      ? "bg-zinc-100 text-zinc-950"
                      : "bg-zinc-900 text-zinc-400 hover:text-zinc-100",
                  )}
                >
                  All ({logLines.length})
                </button>
                {distinctServices.map((svc) => (
                  <button
                    key={svc}
                    type="button"
                    onClick={() => setServiceFilter(svc)}
                    aria-pressed={activeServiceFilter === svc}
                    className={cn(
                      "rounded-md px-2 py-0.5 font-mono text-[11px] font-medium transition-colors",
                      activeServiceFilter === svc
                        ? "bg-brand text-brand-foreground"
                        : "bg-zinc-900 text-zinc-400 hover:text-zinc-100",
                    )}
                  >
                    {svc} ({serviceCounts.get(svc) ?? 0})
                  </button>
                ))}
              </div>
            ) : (
              <span className="font-mono text-[11px] text-zinc-400">Preview service logs</span>
            )}
            <span className="font-mono text-[11px] text-zinc-400">
              {previewLogStreamLabel(streamState)}
            </span>
          </div>

          <div
            ref={paneRef}
            onScroll={handleScroll}
            role="log"
            aria-live="polite"
            aria-label="Project preview service logs"
            className="h-64 overflow-auto px-3.5 py-2.5 font-mono text-[12px] leading-5"
          >
            {streamState === "stopped" && (
              <p role="status" className="mb-1 flex flex-wrap items-center gap-2 text-amber-300">
                <span>Log stream stopped: your session expired or this preview is no longer available.</span>
                <button type="button" onClick={reconnectLogs} className="underline underline-offset-2 text-zinc-100">
                  Retry
                </button>
              </p>
            )}
            {visibleLines.length === 0 ? (
              <p className="text-zinc-400">
                {streamState === "ended"
                  ? "No service log lines recorded for this preview."
                  : streamState === "stopped"
                    ? "No service log lines received."
                    : "Waiting for service logs…"}
              </p>
            ) : (
              visibleLines.map((entry, idx) => (
                <div
                  key={`${entry.at}-${entry.service}-${idx}`}
                  className={cn(
                    "flex gap-2 whitespace-pre-wrap break-words",
                    entry.stream === "stderr" ? "text-red-400" : "text-zinc-100",
                  )}
                >
                  <span className="shrink-0 select-none text-zinc-500">{formatLogTime(entry.at)}</span>
                  <span className="shrink-0 font-medium text-orange-400">[{entry.service}]</span>
                  <span className="min-w-0 flex-1">{entry.line}</span>
                </div>
              ))
            )}
          </div>

          {!pinnedToBottom && visibleLines.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={jumpToLatest}
              className="absolute bottom-3 right-4 h-7 gap-1 border border-zinc-700 bg-zinc-900 px-2 text-xs text-zinc-100 shadow-sm hover:bg-zinc-800"
            >
              <ArrowDown className="h-3 w-3" aria-hidden /> Jump to latest
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
