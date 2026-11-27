import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, Loader2, PauseCircle, Send } from "lucide-react";
import { availableActions, type TaskDetail } from "@sdlc-ai/shared";
import { LINE_STYLE } from "~/components/LogViewer";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { classifyLogLine, matchesLogFilter, type LogFilter } from "~/lib/log-format";
import {
  activeRuns,
  formatDuration,
  latestRun,
  linesForRun,
  RUN_KIND_LABEL,
  type ActivityLine,
  type Run,
} from "~/lib/task-detail";
import { useSteerTaskMutation } from "~/lib/task-query";
import { formatRunUsageSummary, hasTokenUsage } from "~/lib/usage-format";
import { cn } from "~/lib/utils";

export interface AgentActivityProps {
  task: TaskDetail;
  activity: ActivityLine[];
  /** Opens the LOG Artifact of a finished run. */
  onOpenLog: (run: Run) => void;
}

const FILTERS: ReadonlyArray<{ id: LogFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "tools", label: "Tools" },
  { id: "thinking", label: "Thinking" },
  { id: "errors", label: "Errors" },
  { id: "output", label: "Output" },
];

/** Formats a human-readable label for an Agent Run or Test/Command Gate Run. */
export function runLabel(run: Run): string {
  if (run.kind === "test") {
    return run.run.componentId ? `Verify · ${run.run.componentId}` : `Gate · ${run.run.stageId}`;
  }
  const base = RUN_KIND_LABEL[run.run.agent];
  if (run.run.reviewerId) return `${base} · ${run.run.reviewerId}`;
  if (run.run.componentId) return `${base} · ${run.run.componentId}`;
  return base;
}

/**
 * Timestamped AGENT_OUTPUT lines from the current Agent Run or Test Run,
 * streamed over SSE, with semantic styling, category filtering, scroll lock,
 * live token/cost readout, and inline Steer composer.
 */
export function AgentActivity({ task, activity, onOpenLog }: AgentActivityProps) {
  const live = activeRuns(task);
  const liveAgents = useMemo(
    () => live.filter((r): r is Extract<Run, { kind: "agent" }> => r.kind === "agent"),
    [live],
  );
  const focus: Run | null = live[live.length - 1] ?? latestRun(task);
  const rawLines = useMemo(
    () =>
      live.length > 0
        ? activity.filter((l) => live.some((r) => (r.kind === "agent" ? l.agentRunId === r.run.id : l.testRunId === r.run.id)))
        : focus
          ? linesForRun(activity, focus)
          : [],
    [activity, focus, live],
  );

  const [filter, setFilter] = useState<LogFilter>("all");
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [steerText, setSteerText] = useState("");
  const [selectedRunId, setSelectedRunId] = useState<string>("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const paneRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  pinnedRef.current = pinnedToBottom;

  const steerMutation = useSteerTaskMutation(task.id);
  const actions = availableActions(task, task);

  const pausedAgentRun = liveAgents.find((r) => r.run.status === "PAUSED")?.run ?? null;
  const anyRunning = live.some((r) => r.run.status === "QUEUED" || r.run.status === "RUNNING");
  const isPaused = task.status === "PAUSED" || pausedAgentRun !== null;
  const allPaused = live.length > 0 && live.every((r) => r.run.status === "PAUSED");

  useEffect(() => {
    if (!isPaused) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isPaused]);

  const effectiveTargetRunId = useMemo(() => {
    if (liveAgents.length === 0) return "";
    if (selectedRunId && liveAgents.some((r) => r.run.id === selectedRunId)) {
      return selectedRunId;
    }
    return liveAgents[0]!.run.id;
  }, [liveAgents, selectedRunId]);

  const targetAgentRun =
    liveAgents.find((r) => r.run.id === effectiveTargetRunId)?.run ?? liveAgents[0]?.run ?? null;

  const classifiedLines = useMemo(
    () =>
      rawLines
        .map((line) => ({ raw: line, classified: classifyLogLine(line.line) }))
        .filter((item) => matchesLogFilter(item.classified, filter)),
    [filter, rawLines],
  );

  const lastLineId = classifiedLines[classifiedLines.length - 1]?.raw.id ?? "";

  useEffect(() => {
    const pane = paneRef.current;
    if (pane && pinnedToBottom) {
      pane.scrollTop = pane.scrollHeight;
    }
  }, [classifiedLines.length, lastLineId, pinnedToBottom]);

  useEffect(() => {
    const pane = paneRef.current;
    if (!pane || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) {
        pane.scrollTop = pane.scrollHeight;
      }
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);

  const handleScroll = () => {
    const pane = paneRef.current;
    if (!pane) return;
    const atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 24;
    setPinnedToBottom(atBottom);
  };

  const jumpToLatest = () => {
    const pane = paneRef.current;
    if (pane) pane.scrollTop = pane.scrollHeight;
    setPinnedToBottom(true);
  };

  const showRunTag = live.length > 1;
  const tagFor = (line: ActivityLine) => {
    const run = live.find((r) => (r.kind === "agent" ? r.run.id === line.agentRunId : r.run.id === line.testRunId));
    return run ? runLabel(run) : "";
  };

  const focusedAgent = focus?.kind === "agent" ? focus.run : null;
  const showUsageBadge = focusedAgent && (hasTokenUsage(focusedAgent) || focusedAgent.pricingTier !== null);

  const pausedElapsedMs = pausedAgentRun?.pausedAt
    ? Math.max(0, nowMs - Date.parse(pausedAgentRun.pausedAt))
    : 0;

  const submitSteer = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = steerText.trim();
    if (!trimmed || steerMutation.isPending) return;
    steerMutation.mutate(
      {
        message: trimmed,
        ...(effectiveTargetRunId ? { agentRunId: effectiveTargetRunId } : {}),
        ...(targetAgentRun?.status !== "PAUSED" ? { pauseFirst: true } : {}),
      },
      {
        onSuccess: () => setSteerText(""),
      },
    );
  };

  const targetIsPaused = targetAgentRun?.status === "PAUSED" || task.status === "PAUSED";

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-[13px]">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {live.length > 0 ? (
            allPaused ? (
              <p className="flex items-center gap-1.5 font-medium text-amber-700">
                <PauseCircle className="h-3.5 w-3.5" aria-hidden />
                <span>
                  {live.map(runLabel).join(", ")} paused
                </span>
              </p>
            ) : isPaused && anyRunning ? (
              <p className="flex items-center gap-1.5 font-medium text-blue-700">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                <span>
                  {live.filter((r) => r.run.status !== "PAUSED").map(runLabel).join(", ")} running ·{" "}
                  {live.filter((r) => r.run.status === "PAUSED").map(runLabel).join(", ")} paused
                </span>
              </p>
            ) : (
              <p className="flex items-center gap-1.5 font-medium text-blue-700">
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                <span>
                  {live.map(runLabel).join(", ")} {live.length > 1 ? "are" : "is"} running
                </span>
              </p>
            )
          ) : focus ? (
            <p className="text-muted-foreground">
              No run is active. Last run: {runLabel(focus)} ({focus.run.status.toLowerCase().replace("_", " ")}).
            </p>
          ) : (
            <p className="text-muted-foreground">No Agent Run yet. Start the Task from the Kanban.</p>
          )}
          {showUsageBadge && (
            <span
              data-testid="agent-activity-usage"
              className="rounded-full border border-border bg-secondary/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
            >
              {formatRunUsageSummary(focusedAgent)}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1" role="group" aria-label="Filter activity">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                className={cn(
                  "rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors",
                  filter === f.id
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground",
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
          {focus && live.length === 0 && (
            <button type="button" onClick={() => onOpenLog(focus)} className="text-xs text-blue-700 hover:underline">
              Open its log
            </button>
          )}
        </div>
      </div>

      {isPaused && (
        <div
          role="status"
          data-testid="agent-paused-banner"
          className="flex items-center justify-between gap-2 border-t border-amber-200 bg-amber-50/80 px-4 py-1.5 text-xs text-amber-800"
        >
          <span>
            Agent run is paused{pausedAgentRun?.pausedAt ? ` · elapsed ${formatDuration(pausedElapsedMs)}` : ""}. Send steering guidance below or click Resume.
          </span>
        </div>
      )}

      <div className="relative">
        <div
          ref={paneRef}
          onScroll={handleScroll}
          role="log"
          aria-live="polite"
          aria-label="Agent activity"
          className="h-72 overflow-auto border-t border-border bg-secondary/40 px-4 py-3 font-mono text-[12px] leading-5"
        >
          {rawLines.length === 0 ? (
            <p className="text-muted-foreground">
              {live.length > 0 ? "Waiting for output…" : "Output appears here while a run is active."}
            </p>
          ) : classifiedLines.length === 0 ? (
            <p className="text-muted-foreground">No lines match filter “{filter}”.</p>
          ) : (
            classifiedLines.map(({ raw, classified }) => (
              <div key={raw.id} className={cn("flex gap-2.5 whitespace-pre-wrap break-words", LINE_STYLE[classified.kind])}>
                <span className="shrink-0 select-none text-muted-foreground">{time(raw.at)}</span>
                {showRunTag && <span className="shrink-0 font-medium text-blue-700">{tagFor(raw)}</span>}
                {classified.badge && (
                  <span className="mt-0.5 h-4 shrink-0 rounded bg-muted px-1 text-[10px] font-semibold leading-4 text-muted-foreground">
                    {classified.badge}
                  </span>
                )}
                <span className="min-w-0 flex-1">{classified.text}</span>
              </div>
            ))
          )}
        </div>
        {!pinnedToBottom && rawLines.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={jumpToLatest}
            className="absolute bottom-3 right-4 h-7 gap-1 px-2 text-xs shadow-sm"
          >
            <ArrowDown className="h-3 w-3" aria-hidden /> Jump to latest
          </Button>
        )}
      </div>

      {actions.steer.allowed && (
        <form
          onSubmit={submitSteer}
          className="flex flex-col gap-2 border-t border-border bg-card px-4 py-2.5"
          data-testid="steer-composer"
        >
          <div className="flex flex-wrap items-center gap-2">
            {liveAgents.length > 1 && (
              <select
                aria-label="Target agent run"
                value={effectiveTargetRunId}
                onChange={(e) => setSelectedRunId(e.target.value)}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
              >
                {liveAgents.map((r) => (
                  <option key={r.run.id} value={r.run.id}>
                    {runLabel(r)} ({r.run.status.toLowerCase()})
                  </option>
                ))}
              </select>
            )}
            <Input
              value={steerText}
              onChange={(e) => setSteerText(e.target.value)}
              placeholder="Send steering guidance to the agent…"
              aria-label="Steering guidance"
              maxLength={4000}
              disabled={steerMutation.isPending}
              className="h-8 flex-1 text-xs"
            />
            <Button type="submit" size="sm" disabled={steerMutation.isPending || steerText.trim().length === 0}>
              <Send className="h-3.5 w-3.5" aria-hidden />
              {steerMutation.isPending
                ? "Sending…"
                : targetIsPaused
                  ? "Send Steer & Resume"
                  : "Pause & Steer"}
            </Button>
          </div>
          {steerMutation.isError && (
            <p role="alert" className="text-xs text-red-600">
              {steerMutation.error.message}
            </p>
          )}
        </form>
      )}
    </div>
  );
}

const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour12: false });
