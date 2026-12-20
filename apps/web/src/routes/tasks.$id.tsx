import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, FileDiff, MessageCircleQuestion } from "lucide-react";
import type { ArtifactDto, TaskDetail } from "@sdlc-ai/shared";
import { AgentActivity, runLabel } from "~/components/AgentActivity";
import { ApprovalPanel, DecidedApproval } from "~/components/ApprovalPanel";
import { ArtifactViewer } from "~/components/ArtifactViewer";
import { DeploymentStatus } from "~/components/DeploymentStatus";
import { EventTimeline } from "~/components/EventTimeline";
import { GitHubLinks } from "~/components/GitHubLinks";
import { LogViewer } from "~/components/LogViewer";
import { Markdown } from "~/components/Markdown";
import { PlanViewer } from "~/components/PlanViewer";
import { PreviewPanel } from "~/components/PreviewPanel";
import { QuestionDialog } from "~/components/QuestionDialog";
import { ReviewPanel } from "~/components/ReviewPanel";
import { RunHistory } from "~/components/RunHistory";
import { Section } from "~/components/Section";
import { StageTimeline } from "~/components/StageTimeline";
import { StatusBadge } from "~/components/StatusBadge";
import { TaskActions } from "~/components/TaskActions";
import { TestRunResults } from "~/components/TestRunResults";
import { Button } from "~/components/ui/button";
import { ApiRequestError } from "~/lib/api";
import { useProjectSettings } from "~/lib/settings-query";
import {
  buildTimeline,
  formatDateTime,
  logArtifactFor,
  resolveStageConfig,
  resolveStageName,
  splitApprovals,
  summarizeReviews,
  type Run,
} from "~/lib/task-detail";
import { useTaskLive, useTaskQuery } from "~/lib/task-query";
import { formatTaskCostLabel, formatTokenCount, sumTaskUsage } from "~/lib/usage-format";

export const Route = createFileRoute("/tasks/$id")({
  component: TaskDetailPage,
});

function TaskDetailPage() {
  const { id } = Route.useParams();
  const query = useTaskQuery(id);
  // Only subscribe once the Task is known to exist: a 404 (deleted Task) or a
  // failed load must not open a stream that can never deliver anything.
  const live = useTaskLive(id, { enabled: query.isSuccess });

  if (query.isPending) return <p className="p-6 text-sm text-muted-foreground">Loading Task…</p>;
  if (query.isError) {
    const deleted = query.error instanceof ApiRequestError && query.error.status === 404;
    return (
      <div className="p-6">
        <p role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {deleted ? "This Task has been deleted." : `Could not load the Task: ${query.error.message}`}
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          {!deleted && (
            <Button size="sm" variant="outline" onClick={() => void query.refetch()} disabled={query.isFetching}>
              {query.isFetching ? "Retrying…" : "Retry"}
            </Button>
          )}
          <Link to="/" className="inline-flex items-center gap-1 text-sm text-blue-700 hover:underline">
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden /> Back to the board
          </Link>
        </div>
      </div>
    );
  }
  return <TaskDetailView key={query.data.id} task={query.data} live={live} />;
}

interface OpenLog {
  artifact: ArtifactDto;
  subtitle: string;
}

/** Superseded approvals stay auditable but folded, so stale REJECTEDs don't dominate. */
function PreviousDecisions({ approvals }: { approvals: TaskDetail["approvals"] }) {
  if (approvals.length === 0) return null;
  return (
    <details className="rounded-lg border border-border">
      <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground">
        Previous decisions ({approvals.length})
      </summary>
      <div className="flex flex-col gap-2 border-t border-border p-2">
        {approvals.map((a) => (
          <DecidedApproval key={a.id} approval={a} compact />
        ))}
      </div>
    </details>
  );
}

function TaskDetailView({ task, live }: { task: TaskDetail; live: ReturnType<typeof useTaskLive> }) {
  const [openLog, setOpenLog] = useState<OpenLog | null>(null);
  const [openArtifact, setOpenArtifact] = useState<ArtifactDto | null>(null);
  const [questionOpen, setQuestionOpen] = useState(false);
  const settings = useProjectSettings(task.projectId);
  const projectConfig = settings.data?.project.config ?? null;
  const projectSlug = settings.data?.project.slug;

  const effectiveConfig = task.configSnapshot ?? projectConfig;
  const effectivePreviewConfig = effectiveConfig?.preview ?? projectConfig?.preview ?? null;
  const stageName = resolveStageName(task.stageId, task.stageKind, effectiveConfig);
  const currentStageConfig = resolveStageConfig(task, projectConfig);

  const pendingQuestion = task.questions.find((q) => q.status === "PENDING") ?? null;
  const { pendingApproval, currentDecided, olderDecided } = splitApprovals(task.approvals);
  const reviewSummary = summarizeReviews(task, projectConfig);
  const diffs = task.artifacts.filter((a) => a.type === "DIFF");
  const usageTotals = sumTaskUsage(task.agentRuns);
  const showUsageTotals = usageTotals.totalTokens > 0 || usageTotals.tiers.length > 0;
  const showPreview = Boolean(effectivePreviewConfig?.enabled || task.preview || task.stageKind === "HUMAN_REVIEW");
  const isAwaitingPlanApproval = Boolean(pendingApproval && task.stageKind === "PLANNING");
  const isDecisionIdle = !pendingApproval && !currentDecided && olderDecided.length === 0;

  const jumpLinks = [
    { id: "decision", label: "Decision", highlight: Boolean(pendingApproval) },
    { id: "agent-chat", label: "Agent chat", highlight: false },
    { id: "plan", label: "Plan", highlight: isAwaitingPlanApproval },
    { id: "reviews", label: "Reviews", highlight: false },
    { id: "tests", label: "Tests", highlight: false },
    ...(showPreview ? [{ id: "preview", label: "Preview", highlight: false }] : []),
    { id: "runs", label: "Runs", highlight: false },
    { id: "events", label: "Events", highlight: false },
  ];

  const decisionSection = isDecisionIdle ? (
    <div
      id="decision"
      className="scroll-mt-28 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/60 px-3.5 py-2 text-xs text-muted-foreground"
    >
      <span className="font-semibold text-foreground">Decision</span>
      <span>No pending approval right now. Approvals appear during PLANNING (when required) and HUMAN REVIEW.</span>
    </div>
  ) : (
    <Section
      id="decision"
      title="Decision"
      aside={
        pendingApproval ? (
          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800">
            Awaiting your decision
          </span>
        ) : undefined
      }
    >
      {pendingApproval ? (
        <div className="flex max-w-2xl flex-col gap-3">
          <ApprovalPanel
            key={pendingApproval.id}
            task={task}
            approval={pendingApproval}
            stageConfig={currentStageConfig}
            defaultBranch={settings.data?.project.defaultBranch}
          />
          {olderDecided.length > 0 && <PreviousDecisions approvals={olderDecided} />}
        </div>
      ) : currentDecided ? (
        <div className="flex max-w-2xl flex-col gap-2">
          <DecidedApproval key={currentDecided.id} approval={currentDecided} stageKind={task.stageKind} />
          {olderDecided.length > 0 && <PreviousDecisions approvals={olderDecided} />}
        </div>
      ) : null}
    </Section>
  );

  const openRunLog = (run: Run) => {
    const artifact = logArtifactFor(task, run);
    if (artifact) setOpenLog({ artifact, subtitle: `${runLabel(run)} · attempt ${run.run.attempt}` });
  };

  return (
    <div className="flex flex-col gap-3 p-4 lg:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
            {projectSlug ? (
              <Link to="/projects/$slug" params={{ slug: projectSlug }} className="hover:text-foreground hover:underline">
                {settings.data?.project.name ?? projectSlug}
              </Link>
            ) : (
              <Link to="/" className="hover:text-foreground hover:underline">
                Board
              </Link>
            )}
            <span aria-hidden>/</span>
            <span className="max-w-[40ch] truncate font-medium text-foreground">{task.title}</span>
          </nav>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-medium tracking-[-0.025em]">{task.title}</h1>
            <StatusBadge status={task.status} />
            {showUsageTotals && (
              <span
                data-testid="task-usage-summary"
                className="rounded-full border border-border bg-secondary/60 px-2.5 py-0.5 text-xs font-medium text-muted-foreground"
                title={`Input: ${usageTotals.inputTokens.toLocaleString()} · Output: ${usageTotals.outputTokens.toLocaleString()} · Reasoning: ${usageTotals.reasoningTokens.toLocaleString()} · Cache read: ${usageTotals.cacheReadTokens.toLocaleString()}`}
              >
                {formatTokenCount(usageTotals.inputTokens)} in · {formatTokenCount(usageTotals.outputTokens)} out ·{" "}
                {formatTaskCostLabel(usageTotals)}
              </span>
            )}
          </div>
          <p className="mt-1 text-[13px] text-muted-foreground">
            in {stageName} · Created {formatDateTime(task.createdAt)} · entered {stageName} {formatDateTime(task.stageEnteredAt)}
          </p>
          {task.description && (
            <div className="mt-2 max-w-3xl text-muted-foreground">
              <Markdown text={task.description} />
            </div>
          )}
        </div>
        <div className="flex min-w-0 max-w-full flex-col items-start gap-2 sm:shrink-0 sm:items-end">
          {live.streamStatus === "reconnecting" && (
            <span role="status" className="rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-800">
              Live updates disconnected. Reconnecting…
            </span>
          )}
          {live.streamStatus === "closed" && (
            <span role="status" className="rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-800">
              Live updates stopped. Reload the page to reconnect.
            </span>
          )}
          <TaskActions task={task} projectConfig={projectConfig} />
        </div>
      </div>

      {task.status === "FAILED" && task.error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {task.error}
        </div>
      )}
      {pendingQuestion && (
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm">
          <div className="flex min-w-0 flex-1 items-start gap-2 text-amber-800">
            <MessageCircleQuestion className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="font-medium">The Planner has a Question</p>
              <Markdown text={pendingQuestion.text} className="[&>p]:my-1" />
            </div>
          </div>
          <Button size="sm" onClick={() => setQuestionOpen(true)}>
            Answer
          </Button>
        </div>
      )}

      <div className="overflow-x-auto rounded-lg border border-border bg-card p-4">
        <StageTimeline entries={buildTimeline(task, projectConfig)} status={task.status} />
      </div>

      <nav
        aria-label="Task sections"
        data-testid="task-jump-nav"
        className="sticky top-14 z-20 flex items-center gap-1 overflow-x-auto rounded-lg border border-border bg-background/95 px-2 py-1.5 backdrop-blur supports-[backdrop-filter]:bg-background/80"
      >
        {jumpLinks.map((item) => (
          <a
            key={item.id}
            href={`#${item.id}`}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            {item.highlight && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden />}
            {item.label}
          </a>
        ))}
      </nav>

      {showPreview && (
        <Section id="preview" title="Live Preview">
          <PreviewPanel
            task={task}
            previewConfig={effectivePreviewConfig}
            mainPreview={settings.data?.mainPreview ?? null}
          />
        </Section>
      )}

      {isAwaitingPlanApproval ? (
        <div className="grid gap-3 lg:grid-cols-3">
          <div className="min-w-0 lg:col-span-2">
            <Section id="plan" title="Plan">
              <PlanViewer plan={task.plan} pendingFeedback={task.pendingFeedback} />
            </Section>
          </div>
          <div className="min-w-0">{decisionSection}</div>
        </div>
      ) : (
        decisionSection
      )}

      <div className="grid gap-3 lg:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-3 lg:col-span-2">
          <Section id="agent-chat" title="Agent chat" flush>
            <AgentActivity task={task} activity={live.activity} onOpenLog={openRunLog} />
          </Section>
          <Section
            id="reviews"
            title="Reviews"
            aside={
              <span className="text-xs text-muted-foreground" data-testid="review-summary-counts">
                {reviewSummary.completed} of {reviewSummary.total} · {reviewSummary.passed} PASS · {reviewSummary.rejected} REJECT
              </span>
            }
          >
            <ReviewPanel
              task={task}
              projectConfig={projectConfig}
              pendingApprovalId={pendingApproval?.id ?? null}
              onOpenRun={(agentRunId) => {
                const run = task.agentRuns.find((r) => r.id === agentRunId);
                if (run) openRunLog({ kind: "agent", run });
              }}
            />
          </Section>
          {!isAwaitingPlanApproval && (
            <Section id="plan" title="Plan">
              <PlanViewer plan={task.plan} pendingFeedback={task.pendingFeedback} />
            </Section>
          )}
          <Section id="tests" title="Test & Verification Runs">
            <TestRunResults
              task={task}
              onOpenLog={(artifact, run) => setOpenLog({ artifact, subtitle: `${run.stageId} · attempt ${run.attempt}` })}
              onOpenArtifact={setOpenArtifact}
            />
          </Section>
          <Section title="Deployments">
            <DeploymentStatus deployments={task.deployments} />
          </Section>
        </div>
        <div className="flex min-w-0 flex-col gap-3">
          <Section title="GitHub">
            <GitHubLinks task={task} />
            {diffs.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-2">
                {diffs.map((a) => (
                  <Button
                    key={a.id}
                    variant="outline"
                    size="sm"
                    onClick={() => setOpenLog({ artifact: a, subtitle: "Diff Artifact" })}
                    title={a.name}
                  >
                    <FileDiff /> {a.name.split("/").pop()}
                  </Button>
                ))}
              </div>
            )}
          </Section>
          <Section id="runs" title="Runs">
            <RunHistory task={task} onOpenLog={openRunLog} />
          </Section>
          <Section id="events" title="Events">
            <EventTimeline events={task.events} />
          </Section>
        </div>
      </div>

      <LogViewer key={openLog?.artifact.id ?? "closed"} taskId={task.id} artifact={openLog?.artifact ?? null} subtitle={openLog?.subtitle} onClose={() => setOpenLog(null)} />
      <ArtifactViewer taskId={task.id} artifact={openArtifact} onClose={() => setOpenArtifact(null)} />
      {pendingQuestion && (
        <QuestionDialog key={pendingQuestion.id} task={task} question={pendingQuestion} open={questionOpen} onOpenChange={setQuestionOpen} />
      )}
    </div>
  );
}
