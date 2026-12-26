import { Link } from "@tanstack/react-router";
import { ExternalLink, FileVideo } from "lucide-react";
import type { E2eRunSummaryDto } from "@sdlc-ai/shared";
import { RunStatusBadge } from "~/components/RunStatusBadge";
import { formatCaptureSummary } from "~/lib/e2e-query";
import { formatDateTime, formatDuration, safeAppUrl } from "~/lib/task-detail";

function E2eRunRow({ run }: { run: E2eRunSummaryDto }) {
  const safeReportUrl = safeAppUrl(run.reportUrl);
  return (
    <tr className="border-b border-border/60 last:border-0 hover:bg-secondary/30">
      <td className="py-2.5 pr-3">
        <Link to="/e2e-runs/$id" params={{ id: run.id }} className="inline-flex items-center gap-1.5">
          <RunStatusBadge status={run.status} />
        </Link>
      </td>
      <td className="py-2.5 pr-3 font-mono text-xs">
        <Link to="/e2e-runs/$id" params={{ id: run.id }} className="hover:underline">
          {run.ref}
        </Link>
        {run.commitSha ? (
          <span className="ml-1.5 text-muted-foreground">{run.commitSha.slice(0, 7)}</span>
        ) : null}
      </td>
      <td className="py-2.5 pr-3 font-mono text-xs">{run.componentIds.join(", ")}</td>
      <td className="py-2.5 pr-3 text-xs">
        {run.passed != null || run.failed != null ? (
          <span>
            <span className="text-emerald-700">{run.passed ?? 0} passed</span>
            {" · "}
            <span className={run.failed ? "font-semibold text-red-700" : "text-muted-foreground"}>
              {run.failed ?? 0} failed
            </span>
          </span>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </td>
      <td className="py-2.5 pr-3 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <FileVideo className="h-3.5 w-3.5 shrink-0" aria-hidden />
          {formatCaptureSummary(run.capture)}
        </span>
      </td>
      <td className="py-2.5 pr-3 font-mono text-xs text-muted-foreground">{run.triggerSource}</td>
      <td className="py-2.5 pr-3 text-xs text-muted-foreground">
        {formatDuration(run.durationMs)}
      </td>
      <td className="py-2.5 text-right text-xs text-muted-foreground">
        <div className="flex items-center justify-end gap-2">
          <span>{formatDateTime(run.createdAt)}</span>
          {safeReportUrl && (
            <a
              href={safeReportUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-0.5 text-primary hover:underline"
              title="Open HTML Report"
            >
              Report <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      </td>
    </tr>
  );
}

export function E2eRunsTable({ runs }: { runs: readonly E2eRunSummaryDto[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            <th className="py-2 pr-3 font-medium">Status</th>
            <th className="py-2 pr-3 font-medium">Ref / SHA</th>
            <th className="py-2 pr-3 font-medium">Components</th>
            <th className="py-2 pr-3 font-medium">Counts</th>
            <th className="py-2 pr-3 font-medium">Capture</th>
            <th className="py-2 pr-3 font-medium">Trigger</th>
            <th className="py-2 pr-3 font-medium">Duration</th>
            <th className="py-2 font-medium text-right">Created</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run) => (
            <E2eRunRow key={run.id} run={run} />
          ))}
        </tbody>
      </table>
    </div>
  );
}
