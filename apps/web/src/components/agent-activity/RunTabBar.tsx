import { useRef, type KeyboardEvent } from "react";
import type { Run } from "~/lib/task-detail";
import { cn } from "~/lib/utils";

function statusDotClass(status: Run["run"]["status"]): string {
  switch (status) {
    case "RUNNING":
      return "bg-blue-500 animate-pulse";
    case "QUEUED":
      return "bg-sky-400";
    case "PAUSED":
      return "bg-amber-500";
    case "COMPLETED":
      return "bg-emerald-500";
    case "FAILED":
    case "TIMED_OUT":
      return "bg-red-500";
    case "CANCELLED":
      return "bg-slate-400";
  }
}

export interface RunTabBarProps {
  runs: readonly Run[];
  viewedRunId: string | null;
  activeRunId: string | null;
  onSelectRun: (run: Run) => void;
  onFollowLive: () => void;
  formatLabel: (run: Run) => string;
}

/** Run / thread tab bar with roving tabindex keyboard navigation and a "Follow live" reset button. */
export function RunTabBar({
  runs,
  viewedRunId,
  activeRunId,
  onSelectRun,
  onFollowLive,
  formatLabel,
}: RunTabBarProps) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  if (runs.length <= 1) return null;

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const currentIdx = Math.max(
      0,
      runs.findIndex((r) => r.run.id === activeRunId),
    );
    const nextIdx =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? runs.length - 1
          : e.key === "ArrowRight"
            ? (currentIdx + 1) % runs.length
            : (currentIdx - 1 + runs.length) % runs.length;
    const nextRun = runs[nextIdx];
    if (!nextRun) return;
    onSelectRun(nextRun);
    tabRefs.current[nextIdx]?.focus();
  };

  return (
    <div className="flex items-center justify-between gap-2 border-t border-border bg-secondary/20 px-4 py-1.5">
      <div
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        role="tablist"
        aria-label="Agent threads"
        onKeyDown={handleKeyDown}
      >
        {runs.map((run, index) => {
          const isSelected = activeRunId === run.run.id;
          return (
            <button
              key={run.run.id}
              ref={(el) => {
                tabRefs.current[index] = el;
              }}
              type="button"
              role="tab"
              aria-selected={isSelected}
              tabIndex={isSelected ? 0 : -1}
              onClick={() => onSelectRun(run)}
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
                isSelected
                  ? "border-primary/40 bg-background text-foreground shadow-xs"
                  : "border-transparent text-muted-foreground hover:bg-secondary/70 hover:text-foreground",
              )}
            >
              <span className={cn("h-1.5 w-1.5 rounded-full", statusDotClass(run.run.status))} aria-hidden />
              <span>{formatLabel(run)}</span>
            </button>
          );
        })}
      </div>
      {viewedRunId !== null && (
        <button
          type="button"
          onClick={onFollowLive}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 px-2.5 py-0.5 text-[11px] font-medium text-blue-700 transition-colors hover:bg-blue-100"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-blue-500" aria-hidden />
          Follow live
        </button>
      )}
    </div>
  );
}
