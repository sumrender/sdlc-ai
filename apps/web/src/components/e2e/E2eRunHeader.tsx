import { Link } from "@tanstack/react-router";
import { ExternalLink, Loader2, RefreshCw, RotateCw, Square } from "lucide-react";
import type { E2eRunDetailDto } from "@sdlc-ai/shared";
import { RunStatusBadge } from "~/components/RunStatusBadge";
import { Button } from "~/components/ui/button";
import { formatCaptureSummary } from "~/lib/e2e-query";
import { formatDuration, safeAppUrl } from "~/lib/task-detail";

export interface E2eRunHeaderProps {
  run: E2eRunDetailDto;
  isRefreshing: boolean;
  onRefresh: () => void;
  canRerun: boolean;
  isRerunning: boolean;
  rerunDisabled: boolean;
  onRerun: () => void;
  canCancel: boolean;
  isCancelling: boolean;
  onCancel: () => void;
}

export function E2eRunHeader({
  run,
  isRefreshing,
  onRefresh,
  canRerun,
  isRerunning,
  rerunDisabled,
  onRerun,
  canCancel,
  isCancelling,
  onCancel,
}: E2eRunHeaderProps) {
  const safeReportUrl = safeAppUrl(run.reportUrl);
  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1.5 text-[13px] text-muted-foreground">
          {run.projectSlug ? (
            <>
              <Link to="/projects/$slug" params={{ slug: run.projectSlug }} className="hover:text-foreground hover:underline">
                {run.projectSlug}
              </Link>
              <span aria-hidden>/</span>
              <Link to="/projects/$slug/e2e" params={{ slug: run.projectSlug }} className="hover:text-foreground hover:underline">
                E2E Runs
              </Link>
              <span aria-hidden>/</span>
            </>
          ) : null}
          <span className="font-mono text-xs text-foreground">{run.id}</span>
        </nav>
        <div className="mt-2 flex flex-wrap items-center gap-2.5">
          <RunStatusBadge status={run.status} />
          <h1 className="break-all text-2xl font-medium tracking-[-0.025em]">
            E2E: <span className="font-mono text-base">{run.ref}</span>
          </h1>
          {run.commitSha && (
            <span className="rounded bg-secondary px-2 py-0.5 font-mono text-xs text-muted-foreground">
              {run.commitSha.slice(0, 8)}
            </span>
          )}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          Components: <span className="font-mono">{run.componentIds.join(", ")}</span>
          {" · "}Trigger: <span className="font-mono">{run.triggerSource}</span>
          {" · "}Capture: {formatCaptureSummary(run.capture)}
          {run.durationMs != null ? ` · Duration: ${formatDuration(run.durationMs)}` : ""}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" onClick={onRefresh} disabled={isRefreshing}>
          <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} aria-hidden />
          Refresh
        </Button>
        {safeReportUrl && (
          <Button asChild variant="outline" size="sm">
            <a href={safeReportUrl} target="_blank" rel="noreferrer">
              <ExternalLink className="h-4 w-4" /> Open HTML Report
            </a>
          </Button>
        )}
        {canRerun && (
          <Button
            variant="outline"
            size="sm"
            onClick={onRerun}
            disabled={rerunDisabled}
          >
            {isRerunning ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <RotateCw className="h-3.5 w-3.5" aria-hidden />
            )}
            Re-run
          </Button>
        )}
        {canCancel && (
          <Button
            variant="destructive"
            size="sm"
            onClick={onCancel}
            disabled={isCancelling}
          >
            {isCancelling ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Square className="h-4 w-4" />
            )}
            Cancel & Tear Down
          </Button>
        )}
      </div>
    </header>
  );
}
