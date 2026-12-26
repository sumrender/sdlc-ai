import { Check, Copy, Loader2 } from "lucide-react";
import { Section } from "~/components/Section";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { COPY_FAILED_HINT } from "~/lib/clipboard";
import { E2E_LOG_LINES_LIMIT, type useE2eRunLogs } from "~/lib/e2e-query";
import type { E2eLogPane } from "./use-e2e-log-pane";

export interface E2eExecutionLogsProps {
  logsQuery: ReturnType<typeof useE2eRunLogs>;
  pane: E2eLogPane;
  isActive: boolean;
}

export function E2eExecutionLogs({ logsQuery, pane, isActive }: E2eExecutionLogsProps) {
  const hitLogCap = (logsQuery.data?.lines.length ?? 0) >= E2E_LOG_LINES_LIMIT;
  return (
    <Section
      title="Execution Logs"
      flush
      aside={
        <div className="flex flex-wrap items-center gap-2">
          {isActive && (
            <span className="inline-flex items-center gap-1.5 text-xs text-blue-600">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> Live polling
            </span>
          )}
          {hitLogCap && (
            <span className="text-xs text-muted-foreground">
              Showing latest {E2E_LOG_LINES_LIMIT} lines
            </span>
          )}
          <Button
            type="button"
            variant={pane.followTail ? "secondary" : "outline"}
            size="sm"
            aria-pressed={pane.followTail}
            onClick={pane.toggleFollowTail}
          >
            Follow tail
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void pane.copyLogs()}
            disabled={!pane.text}
          >
            {pane.copyState === "copied" ? (
              <>
                <Check className="h-3.5 w-3.5" aria-hidden /> Copied
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden /> Copy logs
              </>
            )}
          </Button>
        </div>
      }
    >
      {pane.copyState === "failed" && <ErrorBanner variant="topBar">{COPY_FAILED_HINT}</ErrorBanner>}
      {logsQuery.isError && (
        <ErrorBanner
          variant="topBar"
          className="text-red-800"
          action={
            <Button variant="outline" size="sm" onClick={() => void logsQuery.refetch()} disabled={logsQuery.isFetching}>
              Retry
            </Button>
          }
        >
          Could not load logs: {logsQuery.error.message}
          {logsQuery.data ? " Showing the last lines that loaded." : ""}
        </ErrorBanner>
      )}
      <pre
        ref={pane.preRef}
        className="max-h-[420px] overflow-auto bg-zinc-950 p-4 font-mono text-xs leading-relaxed text-zinc-100"
      >
        {pane.text
          ? pane.text
          : logsQuery.isError
            ? "Logs unavailable."
            : logsQuery.isPending
              ? "Loading logs…"
              : isActive
                ? "Waiting for sandbox output…"
                : "No logs captured."}
      </pre>
    </Section>
  );
}
