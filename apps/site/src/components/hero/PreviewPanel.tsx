import { Pin, PinOff } from "lucide-react";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/Badge";
import { filterPreviewLogs, LOG_SERVICE_FILTERS, type LogServiceFilter } from "./preview-state";

export interface PreviewPanelProps {
  ttlMinutes: number;
  onExtendTtl: () => void;
  isMainPinned: boolean;
  onToggleMainPinned: () => void;
  serviceFilter: LogServiceFilter;
  onServiceFilterChange: (filter: LogServiceFilter) => void;
}

export function PreviewPanel({
  ttlMinutes,
  onExtendTtl,
  isMainPinned,
  onToggleMainPinned,
  serviceFilter,
  onServiceFilterChange,
}: PreviewPanelProps) {
  return (
    <div id="wb-panel-preview" role="tabpanel" aria-labelledby="wb-tab-preview" className="p-5 sm:p-6">
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="flex flex-col justify-between rounded-xl border border-border bg-secondary/40 p-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[11px] font-medium text-muted-foreground">TASK PREVIEW</span>
              <Badge variant="success" className="font-mono text-[10px]">
                RUNNING
              </Badge>
            </div>
            <p className="mt-2 truncate font-mono text-xs font-semibold text-brand">
              https://p-142.preview.sdlc.sumrender.in
            </p>
            <p className="mt-1 font-mono text-[11px] tabular text-muted-foreground">
              TTL remaining: {ttlMinutes}m
            </p>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={onExtendTtl}
              className="inline-flex h-7 items-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-secondary"
            >
              +30m TTL
            </button>
            <button
              type="button"
              aria-pressed={isMainPinned}
              onClick={onToggleMainPinned}
              className={cn(
                "inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium transition-colors",
                isMainPinned
                  ? "border-brand/40 bg-brand-soft text-brand"
                  : "border-border bg-card text-foreground hover:bg-secondary",
              )}
            >
              {isMainPinned ? (
                <>
                  <Pin className="h-3 w-3" aria-hidden />
                  <span>Main Pinned</span>
                </>
              ) : (
                <>
                  <PinOff className="h-3 w-3" aria-hidden />
                  <span>Pin Main URL</span>
                </>
              )}
            </button>
          </div>
        </div>

        <div className="rounded-xl border border-white/10 bg-console p-4 font-mono text-xs text-stone-200 lg:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2.5">
            <span className="text-[11px] text-stone-400">SERVICE LOGS · SECRET-REDACTED</span>
            <div className="flex flex-wrap items-center gap-1">
              {LOG_SERVICE_FILTERS.map((svc) => (
                <button
                  key={svc}
                  type="button"
                  aria-pressed={serviceFilter === svc}
                  onClick={() => onServiceFilterChange(svc)}
                  className={cn(
                    "rounded px-2 py-0.5 text-[11px] transition-colors",
                    serviceFilter === svc
                      ? "bg-brand text-white"
                      : "bg-white/10 text-stone-300 hover:bg-white/20",
                  )}
                >
                  {svc}
                </button>
              ))}
            </div>
          </div>
          <div className="mt-3 space-y-1.5 text-[11.5px] leading-relaxed">
            {filterPreviewLogs(serviceFilter).map((entry) => (
              <div key={`${entry.at}-${entry.service}`} className="flex gap-2">
                <span className="shrink-0 text-stone-500">{entry.at}</span>
                <span className="shrink-0 text-orange-400">[{entry.service}]</span>
                <span className="min-w-0 break-words text-stone-200">{entry.line}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
