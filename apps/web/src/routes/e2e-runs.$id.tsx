import { useState } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import type { E2eRunArtifactDto, RunStatus } from "@sdlc-ai/shared";
import { ArtifactViewer } from "~/components/ArtifactViewer";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { Markdown } from "~/components/Markdown";
import { Section } from "~/components/Section";
import { E2eCommandResults } from "~/components/e2e/E2eCommandResults";
import { E2eExecutionLogs } from "~/components/e2e/E2eExecutionLogs";
import { E2eRunArtifacts } from "~/components/e2e/E2eRunArtifacts";
import { E2eRunHeader } from "~/components/e2e/E2eRunHeader";
import { E2eRunStats } from "~/components/e2e/E2eRunStats";
import { useE2eLogPane } from "~/components/e2e/use-e2e-log-pane";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { useCancelE2eRunMutation, useE2eRun, useE2eRunLogs, useStartE2eRunMutation } from "~/lib/e2e-query";
import { useProjectSettings } from "~/lib/settings-query";

const TERMINAL_STATUSES = new Set<RunStatus>(["COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED"]);

export const Route = createFileRoute("/e2e-runs/$id")({
  component: E2eRunDetailPage,
});

function E2eRunDetailPage() {
  const { id } = Route.useParams();
  return <E2eRunDetailContent key={id} id={id} />;
}

function E2eRunDetailContent({ id }: { id: string }) {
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
  const logPane = useE2eLogPane(logsQuery.data?.lines);

  if (runQuery.isPending) {
    return <p className="p-6 text-sm text-muted-foreground">Loading E2E run…</p>;
  }
  if (runQuery.isError || !run) {
    return (
      <div className="p-6">
        <ErrorBanner
          size="sm"
          className="rounded-lg"
          action={
            <Button variant="outline" size="sm" onClick={() => void runQuery.refetch()} disabled={runQuery.isFetching}>
              Retry
            </Button>
          }
        >
          Could not load E2E run: {runQuery.error?.message ?? "Not found"}
        </ErrorBanner>
      </div>
    );
  }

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
      <E2eRunHeader
        run={run}
        isRefreshing={runQuery.isFetching || logsQuery.isFetching}
        onRefresh={handleRefresh}
        canRerun={isTerminal && !isProjectArchived}
        isRerunning={rerunMutation.isPending}
        rerunDisabled={rerunMutation.isPending || projectSettings.isPending}
        onRerun={() => void handleRerun()}
        canCancel={isActive}
        isCancelling={cancelMutation.isPending}
        onCancel={requestCancel}
      />

      {rerunMutation.isError && (
        <ErrorBanner size="sm" className="rounded-lg px-4 py-3 text-red-800">
          Could not start re-run: {rerunMutation.error.message}
        </ErrorBanner>
      )}

      {cancelMutation.isError && confirmRequest === null && (
        <ErrorBanner size="sm" className="rounded-lg px-4 py-3 text-red-800">
          Could not cancel the run: {cancelMutation.error.message}
        </ErrorBanner>
      )}

      {run.error && (
        <ErrorBanner size="sm" className="rounded-lg px-4 py-3 text-red-800">
          {run.error}
        </ErrorBanner>
      )}

      <E2eRunStats run={run} />

      {run.summaryMarkdown && (
        <Section title="Summary">
          <Markdown text={run.summaryMarkdown} />
        </Section>
      )}

      {run.commandResults.length > 0 && <E2eCommandResults results={run.commandResults} />}

      <E2eRunArtifacts artifacts={run.artifacts} isActive={isActive} onInspect={setSelectedArtifact} />

      <E2eExecutionLogs logsQuery={logsQuery} pane={logPane} isActive={isActive} />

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
