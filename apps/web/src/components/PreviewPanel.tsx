import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDown,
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
import {
  PreviewLogLineSchema,
  type PreviewConfig,
  type PreviewLogLine,
  type PreviewStatus,
  type ProjectMainPreview,
  type TaskDetail,
} from "@sdlc-ai/shared";
import { Badge, type BadgeProps } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useApi } from "~/lib/api-context";
import type { EventSourceLike } from "~/lib/event-stream";
import { cn } from "~/lib/utils";
import {
  useDemotePreviewMutation,
  useExtendPreviewMutation,
  useOpenPreviewMutation,
  usePromotePreviewMutation,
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

const MAX_UI_PREVIEW_LOG_LINES = 1_000;

function formatLogTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString(undefined, { hour12: false });
}

export interface PreviewPanelProps {
  task: TaskDetail;
  previewConfig?: PreviewConfig | null;
  mainPreview?: ProjectMainPreview | null;
}

export function PreviewPanel({ task, previewConfig, mainPreview }: PreviewPanelProps) {
  const preview = task.preview;
  const { client, createEventSource } = useApi();
  const startMutation = useStartPreviewMutation(task.id);
  const stopMutation = useStopPreviewMutation(task.id);
  const extendMutation = useExtendPreviewMutation(task.id);
  const openMutation = useOpenPreviewMutation(task.id);
  const promoteMutation = usePromotePreviewMutation(task.id);
  const demoteMutation = useDemotePreviewMutation(task.id);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [logsOpen, setLogsOpen] = useState(false);
  const [logLines, setLogLines] = useState<PreviewLogLine[]>([]);
  const [serviceFilter, setServiceFilter] = useState<string>("all");
  const [streamState, setStreamState] = useState<"idle" | "connecting" | "live" | "ended" | "error">("idle");
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const paneRef = useRef<HTMLDivElement>(null);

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

    const url = client.previewLogsUrl(task.id);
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
  }, [logsOpen, preview?.id, task.id, client, createEventSource]);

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

  const isActive = preview?.status === "STARTING" || preview?.status === "RUNNING";
  useEffect(() => {
    if (!isActive) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 15_000);
    return () => clearInterval(id);
  }, [isActive, preview?.expiresAt]);

  const activeMutationError =
    startMutation.error ??
    stopMutation.error ??
    extendMutation.error ??
    openMutation.error ??
    promoteMutation.error ??
    demoteMutation.error;

  const handleOpen = async (target: "task" | "main" = "task") => {
    const win = window.open("about:blank", "_blank");
    try {
      const session = await openMutation.mutateAsync({ target });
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
              <Badge variant={VARIANT[preview.status]} className="gap-1">
                {(preview.status === "STARTING" || preview.status === "STOPPING") && (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                )}
                {LABEL[preview.status]}
              </Badge>
              {preview.isMain && isActive && (
                <Badge variant="info" className="gap-1" data-testid="main-preview-badge">
                  <Pin className="h-3 w-3" aria-hidden />
                  Main Preview
                </Badge>
              )}
              {preview.isMain && mainUrl ? (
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
                    Open Main Preview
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
                      Promote to Main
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
                    Promote to Main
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
          <span className="font-medium text-foreground">{otherPinnedTask.taskTitle}</span>. Promoting will switch it to this task.
        </p>
      )}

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
                aria-label="Preview service logs"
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

      {activeMutationError && (
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {activeMutationError.message}
        </p>
      )}
    </div>
  );
}
