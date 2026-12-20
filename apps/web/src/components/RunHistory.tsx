import { useEffect, useState } from "react";
import { FileText, Loader2, PauseCircle } from "lucide-react";
import type { RunStatus, TaskDetail } from "@sdlc-ai/shared";
import { Badge, type BadgeProps } from "~/components/ui/badge";
import { allRuns, formatDateTime, formatDuration, formatTime, logArtifactFor, runDuration, type Run } from "~/lib/task-detail";
import { formatRunUsageSummary, hasTokenUsage } from "~/lib/usage-format";
import { runLabel } from "./AgentActivity";

const VARIANT: Record<RunStatus, NonNullable<BadgeProps["variant"]>> = {
  QUEUED: "secondary",
  RUNNING: "info",
  PAUSED: "warning",
  COMPLETED: "success",
  FAILED: "destructive",
  TIMED_OUT: "destructive",
  CANCELLED: "outline",
};

export interface RunHistoryProps {
  task: TaskDetail;
  onOpenLog: (run: Run) => void;
}

function isSameLocalDay(date: Date, now: Date): boolean {
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}

function formatRunStart(iso: string, nowMs: number): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return isSameLocalDay(date, new Date(nowMs)) ? formatTime(iso) : formatDateTime(iso);
}

/** Every Agent Run and Test Run, newest first, each with its LOG Artifact once finished. */
export function RunHistory({ task, onOpenLog }: RunHistoryProps) {
  const runs = allRuns(task);
  const hasActiveRun = runs.some(({ run }) => run.status === "RUNNING" || run.status === "QUEUED");
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!hasActiveRun) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [hasActiveRun]);

  if (runs.length === 0) return <p className="text-sm text-muted-foreground">No runs yet.</p>;
  return (
    <ul className="flex flex-col divide-y divide-border text-sm">
      {runs.map((entry) => {
        const { run } = entry;
        const log = logArtifactFor(task, entry);
        const live = run.status === "QUEUED" || run.status === "RUNNING";
        const paused = run.status === "PAUSED";
        const showUsage = entry.kind === "agent" && (hasTokenUsage(entry.run) || entry.run.pricingTier !== null);
        return (
          <li key={run.id} className="flex items-center gap-3 py-2 first:pt-0 last:pb-0">
            {live ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600" aria-hidden />
            ) : paused ? (
              <PauseCircle className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden />
            ) : (
              <span className="w-3.5 shrink-0" />
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13px]">
                {runLabel(entry)}{" "}
                <span className="text-xs text-muted-foreground">
                  {run.stageId} · attempt {run.attempt}
                </span>
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {run.startedAt ? (
                  <time dateTime={run.startedAt} title={new Date(run.startedAt).toLocaleString()}>
                    {formatRunStart(run.startedAt, nowMs)}
                  </time>
                ) : (
                  "queued"
                )}{" "}
                · {formatDuration(runDuration(run, nowMs))}
                {entry.kind === "agent" && entry.run.model ? ` · ${entry.run.model}` : ""}
              </p>
              {showUsage && (
                <p className="truncate text-xs text-muted-foreground" data-testid={`run-usage-${run.id}`}>
                  {formatRunUsageSummary(entry.run)}
                </p>
              )}
              {run.error && (
                <p className="truncate text-xs text-red-600" title={run.error}>
                  {run.error}
                </p>
              )}
            </div>
            <Badge variant={VARIANT[run.status]}>{run.status.replace("_", " ")}</Badge>
            {log ? (
              <button
                type="button"
                onClick={() => onOpenLog(entry)}
                className="inline-flex items-center gap-1 text-xs text-blue-700 hover:underline"
                aria-label={`Open log of ${runLabel(entry)} attempt ${run.attempt}`}
              >
                <FileText className="h-3.5 w-3.5" aria-hidden /> Log
              </button>
            ) : (
              <span className="w-10" />
            )}
          </li>
        );
      })}
    </ul>
  );
}
