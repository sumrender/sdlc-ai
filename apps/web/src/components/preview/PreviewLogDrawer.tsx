import { useEffect, useMemo, useState } from "react";
import { ArrowDown } from "lucide-react";
import type { PreviewLogLine } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";
import { previewLogStreamLabel, type PreviewLogStreamState } from "~/lib/preview-log-stream";
import { useAutoScrollPane } from "~/lib/use-auto-scroll-pane";
import { cn } from "~/lib/utils";
import { formatLogTime } from "./preview-format";

export interface PreviewServiceFilter {
  value: string;
  set: (service: string) => void;
}

/**
 * Per-service log filter state, owned by the parent so the selection survives
 * collapsing and re-opening the drawer. Resets to "all" when the preview changes.
 */
export function usePreviewServiceFilter(previewId: string | undefined): PreviewServiceFilter {
  const [value, setValue] = useState<string>("all");

  useEffect(() => {
    setValue("all");
  }, [previewId]);

  return { value, set: setValue };
}

export interface PreviewLogDrawerProps {
  previewId: string | undefined;
  serviceFilter: PreviewServiceFilter;
  logLines: readonly PreviewLogLine[];
  streamState: PreviewLogStreamState;
  onReconnect: () => void;
  /** Accessible label for the scrollable log region. */
  ariaLabel?: string;
  /** Renders a header row with the stream status label alongside the service filters. */
  showHeaderStatus?: boolean;
}

/** Shared dark log drawer with per-service filtering, auto-scroll, and Jump to Latest. */
export function PreviewLogDrawer({
  previewId,
  serviceFilter: { value: serviceFilter, set: setServiceFilter },
  logLines,
  streamState,
  onReconnect,
  ariaLabel = "Preview service logs",
  showHeaderStatus = false,
}: PreviewLogDrawerProps) {
  const { serviceCounts, distinctServices } = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of logLines) {
      counts.set(entry.service, (counts.get(entry.service) ?? 0) + 1);
    }
    return { serviceCounts: counts, distinctServices: Array.from(counts.keys()) };
  }, [logLines]);

  const activeServiceFilter = serviceFilter === "all" || serviceCounts.has(serviceFilter) ? serviceFilter : "all";
  const visibleLines = useMemo(
    () => (activeServiceFilter === "all" ? logLines : logLines.filter((entry) => entry.service === activeServiceFilter)),
    [activeServiceFilter, logLines],
  );

  const { paneRef, pinnedToBottom, handleScroll, jumpToLatest } = useAutoScrollPane([visibleLines], {
    enabled: true,
    resetKey: previewId,
  });

  const serviceFilterButtons = (
    <div
      role="group"
      aria-label="Filter preview logs by service"
      className="flex flex-wrap items-center gap-1.5"
    >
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
  );

  return (
    <div className="relative border-t border-border bg-[#121214] text-zinc-100">
      {showHeaderStatus ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-3.5 py-2">
          {logLines.length > 0 ? (
            serviceFilterButtons
          ) : (
            <span className="font-mono text-[11px] text-zinc-400">Preview service logs</span>
          )}
          <span className="font-mono text-[11px] text-zinc-400">
            {previewLogStreamLabel(streamState)}
          </span>
        </div>
      ) : (
        logLines.length > 0 && (
          <div className="border-b border-zinc-800 px-3 py-1.5">
            {serviceFilterButtons}
          </div>
        )
      )}

      <div
        ref={paneRef}
        onScroll={handleScroll}
        role="log"
        aria-live="polite"
        aria-label={ariaLabel}
        className={cn(
          "h-64 overflow-auto py-2.5 font-mono text-[12px] leading-5",
          showHeaderStatus ? "px-3.5" : "px-3",
        )}
      >
        {streamState === "stopped" && (
          <p role="status" className="mb-1 flex flex-wrap items-center gap-2 text-amber-300">
            <span>Log stream stopped: your session expired or this preview is no longer available.</span>
            <button type="button" onClick={onReconnect} className="underline underline-offset-2 text-zinc-100">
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
  );
}
