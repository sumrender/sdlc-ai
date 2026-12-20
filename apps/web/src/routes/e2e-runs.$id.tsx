import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import type { E2eRunArtifactDto, RunStatus } from "@sdlc-ai/shared";
import { Check, Copy, ExternalLink, Eye, FileVideo, Loader2, RefreshCw, RotateCw, Square } from "lucide-react";
import { ArtifactViewer } from "~/components/ArtifactViewer";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { Markdown } from "~/components/Markdown";
import { Section } from "~/components/Section";
import { Badge, type BadgeProps } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  E2E_LOG_LINES_LIMIT,
  formatCaptureSummary,
  useCancelE2eRunMutation,
  useE2eRun,
  useE2eRunLogs,
  useStartE2eRunMutation,
} from "~/lib/e2e-query";
import { useProjectSettings } from "~/lib/settings-query";
import { formatBytes, formatDateTime, formatDuration, safeAppUrl } from "~/lib/task-detail";

const RUN_BADGE_VARIANT: Record<RunStatus, NonNullable<BadgeProps["variant"]>> = {
  QUEUED: "secondary",
  RUNNING: "info",
  PAUSED: "warning",
  COMPLETED: "success",
  FAILED: "destructive",
  TIMED_OUT: "destructive",
  CANCELLED: "secondary",
};

const TERMINAL_STATUSES = new Set<RunStatus>(["COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED"]);

export const Route = createFileRoute("/e2e-runs/$id")({
  component: E2eRunDetailPage,
});

function E2eRunDetailPage() {
  const { id } = Route.useParams();
  const navigate = useNavigate();
  const runQuery = useE2eRun(id);
  const run = runQuery.data;
  const isActive = run ? run.status === "QUEUED" || run.status === "RUNNING" : false;
  const isTerminal = run ? TERMINAL_STATUSES.has(run.status) : false;
  const logsQuery = useE2eRunLogs(id, isActive);
  const projectSettings = useProjectSettings(run?.projectSlug ?? run?.projectId);
  const isProjectArchived = projectSettings.data?.project.archivedAt != null;
  const cancelMutation = useCancelE2eRunMutation(id);
  const rerunMutation = useStartE2eRunMutation(run?.projectId ?? "", run?.projectSlug);

  const [selectedArtifact, setSelectedArtifact] = useState<E2eRunArtifactDto | null>(null);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const [followTail, setFollowTail] = useState(true);
  const [copiedLogs, setCopiedLogs] = useState(false);
  const logPreRef = useRef<HTMLPreElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const logLines = logsQuery.data?.lines ?? [];
  const formattedLogs = useMemo(
    () =>
      logLines.length > 0
        ? logLines.map((l) => `${l.at} [${l.stream}]${l.source ? ` (${l.source})` : ""} ${l.line}`).join("\n")
        : "",
    [logLines],
  );

  useEffect(() => {
    if (!followTail || !logPreRef.current) return;
    logPreRef.current.scrollTop = logPreRef.current.scrollHeight;
  }, [followTail, formattedLogs]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  if (runQuery.isPending) {
    return <p className="p-6 text-sm text-muted-foreground">Loading E2E run…</p>;
  }
  if (runQuery.isError || !run) {
    return (
      <div className="p-6">
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
        >
          <span>Could not load E2E run: {runQuery.error?.message ?? "Not found"}</span>
          <Button variant="outline" size="sm" onClick={() => void runQuery.refetch()} disabled={runQuery.isFetching}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  const safeReportUrl = safeAppUrl(run.reportUrl);
  const isRefreshing = runQuery.isFetching || logsQuery.isFetching;
  const hitLogCap = logLines.length >= E2E_LOG_LINES_LIMIT;

  const handleRefresh = () => {
    void Promise.all([runQuery.refetch(), logsQuery.refetch()]);
  };

  const handleRerun = async () => {
    try {
      const created = await rerunMutation.mutateAsync({
        ...(run.ref ? { ref: run.ref } : {}),
        ...(run.componentIds.length > 0 ? { componentIds: run.componentIds } : {}),
        ...(run.grep ? { grep: run.grep } : {}),
        ...(run.specPaths.length > 0 ? { specPaths: run.specPaths } : {}),
        ...(run.pullRequestNumber != null ? { pullRequestNumber: run.pullRequestNumber } : {}),
        postPrComment: run.postPrComment,
        capture: {
          video: run.capture.video,
          trace: run.capture.trace,
          htmlReport: run.capture.htmlReport,
        },
      });
      void navigate({ to: "/e2e-runs/$id", params: { id: created.id } });
    } catch {
      // Error is surfaced via rerunMutation.isError banner below.
    }
  };

  const handleCopyLogs = async () => {
    if (!formattedLogs || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(formattedLogs);
      setCopiedLogs(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedLogs(false);
        copyTimerRef.current = null;
      }, 2_000);
    } catch {
      // Ignore clipboard permission errors.
    }
  };

  const requestCancel = () => {
    cancelMutation.reset();
    setConfirmRequest({
      title: "Cancel & tear down E2E run?",
      description: (
        <>
          This will immediately stop the running test suite and tear down the ephemeral sandbox and sidecar
          containers for <span className="font-mono text-foreground">{run.ref}</span>. Partial logs will remain
          available, but uncollected artifacts may be lost.
        </>
      ),
      confirmLabel: "Cancel & Tear Down",
      pendingLabel: "Cancelling…",
      destructive: true,
      run: () => cancelMutation.mutateAsync(),
    });
  };

  return (
    <div className="mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-5 p-4 lg:p-6">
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
            <Badge variant={RUN_BADGE_VARIANT[run.status]}>{run.status}</Badge>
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
          <Button variant="outline" size="sm" onClick={handleRefresh} disabled={isRefreshing}>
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
          {isTerminal && !isProjectArchived && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleRerun()}
              disabled={rerunMutation.isPending || projectSettings.isPending}
            >
              {rerunMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              ) : (
                <RotateCw className="h-3.5 w-3.5" aria-hidden />
              )}
              Re-run
            </Button>
          )}
          {isActive && (
            <Button
              variant="destructive"
              size="sm"
              onClick={requestCancel}
              disabled={cancelMutation.isPending}
            >
              {cancelMutation.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Square className="h-4 w-4" />
              )}
              Cancel & Tear Down
            </Button>
          )}
        </div>
      </header>

      {rerunMutation.isError && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Could not start re-run: {rerunMutation.error.message}
        </div>
      )}

      {cancelMutation.isError && confirmRequest === null && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          Could not cancel the run: {cancelMutation.error.message}
        </div>
      )}

      {run.error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {run.error}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-4">
        <div className="rounded-lg border border-border bg-card p-3.5">
          <div className="text-xs text-muted-foreground">Passed</div>
          <div className="mt-1 text-2xl font-semibold text-emerald-700">{run.passed ?? "—"}</div>
        </div>
        <div className="rounded-lg border border-border bg-card p-3.5">
          <div className="text-xs text-muted-foreground">Failed</div>
          <div className={`mt-1 text-2xl font-semibold ${run.failed ? "text-red-700" : ""}`}>{run.failed ?? "—"}</div>
        </div>
        <div className="rounded-lg border border-border bg-card p-3.5">
          <div className="text-xs text-muted-foreground">Skipped</div>
          <div className="mt-1 text-2xl font-semibold text-muted-foreground">{run.skipped ?? "—"}</div>
        </div>
        <div className="rounded-lg border border-border bg-card p-3.5">
          <div className="text-xs text-muted-foreground">Created</div>
          <div className="mt-1 text-sm font-medium">{formatDateTime(run.createdAt)}</div>
        </div>
      </div>

      {run.summaryMarkdown && (
        <Section title="Summary">
          <Markdown text={run.summaryMarkdown} />
        </Section>
      )}

      {run.commandResults.length > 0 && (
        <Section title="Command Results">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-border text-xs text-muted-foreground">
                  <th className="py-2 pr-3 font-medium">Component</th>
                  <th className="py-2 pr-3 font-medium">Check</th>
                  <th className="py-2 pr-3 font-medium">Command</th>
                  <th className="py-2 pr-3 font-medium">Exit</th>
                  <th className="py-2 pr-3 font-medium">Duration</th>
                  <th className="py-2 font-medium">Result</th>
                </tr>
              </thead>
              <tbody>
                {run.commandResults.map((cmd, i) => (
                  <tr key={`${cmd.name}-${i}`} className="border-b border-border/60 last:border-0">
                    <td className="py-2 pr-3 font-mono text-xs">{cmd.componentId ?? "—"}</td>
                    <td className="py-2 pr-3 text-xs font-medium">{cmd.name}</td>
                    <td className="py-2 pr-3 font-mono text-xs text-muted-foreground">{cmd.command}</td>
                    <td className="py-2 pr-3 font-mono text-xs">{cmd.exitCode}</td>
                    <td className="py-2 pr-3 text-xs text-muted-foreground">{formatDuration(cmd.durationMs)}</td>
                    <td className="py-2">
                      <Badge variant={cmd.passed ? "success" : "destructive"}>
                        {cmd.passed ? "PASS" : "FAIL"}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}

      <Section title="Captured Artifacts (Reports, Videos, Traces & Logs)" aside={<span className="text-xs text-muted-foreground">{run.artifacts.length} file(s)</span>}>
        {run.artifacts.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {isActive ? "Waiting for suite completion to upload artifacts…" : "No artifacts were recorded for this run."}
          </p>
        ) : (
          <div className="divide-y divide-border/60">
            {run.artifacts.map((art) => (
              <div key={art.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="flex min-w-0 items-center gap-2.5">
                  <Badge variant={art.type === "VIDEO" ? "info" : art.type === "TRACE" ? "warning" : "secondary"}>
                    {art.type}
                  </Badge>
                  <span className="truncate font-mono text-xs">{art.name}</span>
                  <span className="text-xs text-muted-foreground">{formatBytes(art.sizeBytes)}</span>
                </div>
                <Button variant="outline" size="sm" onClick={() => setSelectedArtifact(art)}>
                  {art.type === "VIDEO" ? <FileVideo className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  Inspect
                </Button>
              </div>
            ))}
          </div>
        )}
      </Section>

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
              variant={followTail ? "secondary" : "outline"}
              size="sm"
              aria-pressed={followTail}
              onClick={() => setFollowTail((prev) => !prev)}
            >
              Follow tail
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleCopyLogs()}
              disabled={!formattedLogs}
            >
              {copiedLogs ? (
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
        {logsQuery.isError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-red-800"
          >
            <span>
              Could not load logs: {logsQuery.error.message}
              {logsQuery.data ? " Showing the last lines that loaded." : ""}
            </span>
            <Button variant="outline" size="sm" onClick={() => void logsQuery.refetch()} disabled={logsQuery.isFetching}>
              Retry
            </Button>
          </div>
        )}
        <pre
          ref={logPreRef}
          className="max-h-[420px] overflow-auto bg-zinc-950 p-4 font-mono text-xs leading-relaxed text-zinc-100"
        >
          {formattedLogs
            ? formattedLogs
            : logsQuery.isError
              ? "Logs unavailable."
              : logsQuery.isPending
                ? "Loading logs…"
                : isActive
                  ? "Waiting for sandbox output…"
                  : "No logs captured."}
        </pre>
      </Section>

      <ArtifactViewer
        e2eRunId={run.id}
        artifact={selectedArtifact}
        onClose={() => setSelectedArtifact(null)}
      />

      <ConfirmDialog
        request={confirmRequest}
        onClose={() => setConfirmRequest(null)}
        testId="cancel-e2e-run-dialog"
      />
    </div>
  );
}
