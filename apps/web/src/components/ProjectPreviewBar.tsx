import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowDown,
  Check,
  ChevronRight,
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
} from "lucide-react";
import {
  PreviewLogLineSchema,
  type PreviewLogLine,
  type PreviewStatus,
  type ProjectDetail,
  type ProjectMainPreview,
} from "@sdlc-ai/shared";
import { Badge, type BadgeProps } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useApi } from "~/lib/api-context";
import type { EventSourceLike } from "~/lib/event-stream";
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

export interface ProjectPreviewBarProps {
  project: ProjectDetail;
  mainPreview: ProjectMainPreview | null;
}

export function ProjectPreviewBar({ project, mainPreview }: ProjectPreviewBarProps) {
  const { client, createEventSource } = useApi();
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
  const [copiedOrigin, setCopiedOrigin] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [logsOpen, setLogsOpen] = useState(false);
  const [logLines, setLogLines] = useState<PreviewLogLine[]>([]);
  const [serviceFilter, setServiceFilter] = useState<string>("all");
  const [streamState, setStreamState] = useState<"idle" | "connecting" | "live" | "ended" | "error">("idle");
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const paneRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setBranchInput(project.defaultBranch);
  }, [project.id, project.defaultBranch]);

  const preview = previewQuery.data ?? null;
  const isActive = preview?.status === "STARTING" || preview?.status === "RUNNING";

  useEffect(() => {
    setLogLines([]);
    setServiceFilter("all");
  }, [preview?.id]);

  useEffect(() => {
    if (!logsOpen || !preview?.id) {
      setStreamState("idle");
      return;
    }

    setLogLines([]);
    setStreamState("connecting");
    setPinnedToBottom(true);

    const url = client.projectPreviewLogsUrl(project.id, preview.branchName);
    const source: EventSourceLike = (createEventSource ?? ((u) => new EventSource(u, { withCredentials: true })))(url);
    let closedByEnd = false;
    let hadError = false;

    source.onopen = () => {
      if (hadError) {
        setLogLines([]);
        hadError = false;
      }
      setStreamState("live");
    };
    source.onerror = () => {
      if (closedByEnd) return;
      hadError = true;
      setStreamState((prev) => (prev === "ended" ? "ended" : "error"));
    };
    source.addEventListener("log", (evt) => {
      if (typeof evt.data !== "string") return;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(evt.data);
      } catch {
        return;
      }
      const parsed = PreviewLogLineSchema.safeParse(parsedJson);
      if (!parsed.success) return;
      const nextLine = parsed.data;
      setLogLines((prev) => {
        const next = [...prev, nextLine];
        return next.length > MAX_UI_PREVIEW_LOG_LINES ? next.slice(next.length - MAX_UI_PREVIEW_LOG_LINES) : next;
      });
      setStreamState("live");
    });
    source.addEventListener("end", () => {
      closedByEnd = true;
      setStreamState("ended");
      source.close();
    });

    return () => {
      source.close();
    };
  }, [logsOpen, preview?.id, preview?.branchName, project.id, client, createEventSource]);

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

  const handleCopyOrigin = async () => {
    if (!mainUrl) return;
    try {
      const origin = new URL(mainUrl).origin;
      await navigator.clipboard.writeText(origin);
      setCopiedOrigin(true);
      setTimeout(() => setCopiedOrigin(false), 2000);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  const handleStart = () => {
    const trimmed = branchInput.trim();
    startMutation.mutate(trimmed ? { branchName: trimmed } : {});
  };

  const archived = project.archivedAt !== null;

  return (
    <div className="flex flex-col gap-2">
      {mainUrl && (
        <div
          data-testid="project-main-preview-bar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-2.5 text-sm"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <Badge variant={pinnedPreview ? "info" : "secondary"} className="gap-1">
              <Pin className="h-3 w-3" aria-hidden />
              Main Preview
            </Badge>
            <span className="font-mono text-xs text-foreground" title={mainUrl}>
              {formatHost(mainUrl)}
            </span>
            {pinnedPreview ? (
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
                  <span className="font-medium text-foreground">
                    branch {pinnedPreview.branchName} (standalone)
                  </span>
                )}
                {pinnedPreview.status === "STARTING" ? " (starting…)" : ""}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">
                Not pinned — start a project preview or promote any active task preview to serve it here
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {pinnedPreview ? (
              <>
                {pinnedPreview.status === "RUNNING" && (
                  <Button size="sm" onClick={() => void handleOpen("main")} disabled={busy}>
                    {openMainMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    ) : (
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                    )}
                    Open Main Preview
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
              </>
            ) : (
              <Button size="sm" variant="outline" onClick={() => void handleCopyOrigin()}>
                {copiedOrigin ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
                {copiedOrigin ? "Copied Origin" : "Copy Origin"}
              </Button>
            )}
          </div>
        </div>
      )}

      <div
        data-testid="project-standalone-preview-bar"
        className="flex flex-col gap-2.5 rounded-lg border border-border bg-card px-4 py-2.5 text-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            {preview ? (
              <>
                <Badge variant={VARIANT[preview.status]} className="gap-1">
                  {(preview.status === "STARTING" || preview.status === "STOPPING") && (
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                  )}
                  {LABEL[preview.status]}
                </Badge>
                <span className="font-mono text-xs text-foreground" title={preview.url}>
                  {formatHost(preview.url)}
                </span>
                <span className="text-xs text-muted-foreground">
                  standalone · branch <code className="font-mono">{preview.branchName}</code> · port{" "}
                  {preview.targetPort}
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
                <span className="text-xs text-muted-foreground">
                  Launch a live full-stack preview without starting a task ({previewConfig?.ttlMinutes ?? 30}m TTL)
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {preview?.status === "RUNNING" && (
              <>
                <Button size="sm" onClick={() => void handleOpen("task")} disabled={busy}>
                  {openMutation.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                  ) : (
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                  )}
                  Open Preview
                </Button>
                {mainUrl && !preview.isMain && (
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
                    Promote to Main
                  </Button>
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
                  onClick={() => stopMutation.mutate({ branchName: preview.branchName })}
                  disabled={busy}
                >
                  <Square className="h-3.5 w-3.5" aria-hidden /> Stop
                </Button>
              </>
            )}

            {preview?.status === "STARTING" && (
              <>
                {mainUrl && !preview.isMain && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => promoteMutation.mutate()}
                    disabled={busy}
                    title={`Pin to ${formatHost(mainUrl)}`}
                  >
                    <Pin className="h-3.5 w-3.5" aria-hidden />
                    Promote to Main
                  </Button>
                )}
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
                    className="h-8 w-40 pl-7 font-mono text-xs"
                  />
                </div>
                <Button
                  size="sm"
                  variant={preview?.status === "FAILED" ? "outline" : "default"}
                  onClick={handleStart}
                  disabled={busy || archived}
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
              </>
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

        {preview && (
          <div className="rounded-lg border border-border bg-card">
            <button
              type="button"
              onClick={() => setLogsOpen((v) => !v)}
              aria-expanded={logsOpen}
              className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs font-medium text-foreground hover:bg-secondary/60"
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
                  {streamState === "connecting"
                    ? "Connecting…"
                    : streamState === "live"
                      ? "Live"
                      : streamState === "ended"
                        ? "Ended"
                        : streamState === "error"
                          ? "Reconnecting…"
                          : null}
                </span>
              )}
            </button>

            {logsOpen && (
              <div className="relative">
                {logLines.length > 0 && (
                  <div
                    role="group"
                    aria-label="Filter preview logs by service"
                    className="flex flex-wrap items-center gap-1.5 border-t border-border bg-secondary/20 px-3 py-1.5"
                  >
                    <button
                      type="button"
                      onClick={() => setServiceFilter("all")}
                      aria-pressed={activeServiceFilter === "all"}
                      className={cn(
                        "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                        activeServiceFilter === "all"
                          ? "bg-foreground text-background"
                          : "bg-secondary text-muted-foreground hover:text-foreground",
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
                            ? "bg-blue-700 text-white"
                            : "bg-secondary text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {svc} ({serviceCounts.get(svc) ?? 0})
                      </button>
                    ))}
                  </div>
                )}
                <div
                  ref={paneRef}
                  onScroll={handleScroll}
                  role="log"
                  aria-live="polite"
                  aria-label="Project preview service logs"
                  className="h-64 overflow-auto border-t border-border bg-secondary/40 px-3 py-2.5 font-mono text-[12px] leading-5"
                >
                  {visibleLines.length === 0 ? (
                    <p className="text-muted-foreground">
                      {streamState === "ended"
                        ? "No service log lines recorded for this preview."
                        : "Waiting for service logs…"}
                    </p>
                  ) : (
                    visibleLines.map((entry, idx) => (
                      <div
                        key={`${entry.at}-${entry.service}-${idx}`}
                        className={cn(
                          "flex gap-2 whitespace-pre-wrap break-words",
                          entry.stream === "stderr" ? "text-red-700" : "text-foreground",
                        )}
                      >
                        <span className="shrink-0 select-none text-muted-foreground">{formatLogTime(entry.at)}</span>
                        <span className="shrink-0 font-medium text-blue-700">[{entry.service}]</span>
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
                    className="absolute bottom-3 right-4 h-7 gap-1 px-2 text-xs shadow-sm"
                  >
                    <ArrowDown className="h-3 w-3" aria-hidden /> Jump to latest
                  </Button>
                )}
              </div>
            )}
          </div>
        )}

        {activeError && (
          <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {activeError.message}
          </p>
        )}
      </div>
    </div>
  );
}
