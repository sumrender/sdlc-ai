import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  CheckCircle2,
  ChevronRight,
  Loader2,
  MessageSquare,
  Pause,
  PauseCircle,
  Play,
  Send,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import {
  availableActions,
  type AgentChatItemDto,
  type AgentSkillDto,
  type ChatDeliveryMode,
  type TaskDetail,
} from "@sdlc-ai/shared";
import { LINE_STYLE } from "~/components/LogViewer";
import { Markdown } from "~/components/Markdown";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { classifyLogLine, matchesLogFilter, type LogFilter } from "~/lib/log-format";
import {
  activeRuns,
  allRuns,
  chatItemsForRun,
  formatDuration,
  latestRun,
  linesForRun,
  RUN_KIND_LABEL,
  type ActivityLine,
  type Run,
} from "~/lib/task-detail";
import { usePauseTaskMutation, useResumeTaskMutation, useSteerTaskMutation } from "~/lib/task-query";
import { formatRunUsageSummary, hasTokenUsage } from "~/lib/usage-format";
import { cn } from "~/lib/utils";

export interface AgentActivityProps {
  task: TaskDetail;
  activity: ActivityLine[];
  /** Opens the LOG Artifact of a finished run. */
  onOpenLog: (run: Run) => void;
}

type ViewMode = "chat" | "logs";

const FILTERS: ReadonlyArray<{ id: LogFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "tools", label: "Tools" },
  { id: "thinking", label: "Thinking" },
  { id: "errors", label: "Errors" },
  { id: "output", label: "Output" },
];

const DELIVERY_MODES: ReadonlyArray<{ id: ChatDeliveryMode; label: string; hint: string }> = [
  { id: "steer", label: "Steer", hint: "Inject mid-turn at next step" },
  { id: "queue", label: "Queue", hint: "Send after current turn finishes" },
  { id: "interrupt", label: "Pause & Steer", hint: "Interrupt immediately and apply" },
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

function matchesChatFilter(item: AgentChatItemDto, filter: LogFilter): boolean {
  if (filter === "all") return true;
  if (filter === "tools") return item.kind === "tool";
  if (filter === "thinking") return item.kind === "thinking";
  if (filter === "errors") return item.kind === "error" || (item.kind === "tool" && item.toolStatus === "failed");
  return item.kind === "assistant" || item.kind === "user";
}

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

function deliveryLabel(delivery: ChatDeliveryMode | null): string | null {
  if (delivery === "steer") return "Steer";
  if (delivery === "queue") return "Queued";
  if (delivery === "interrupt") return "Pause & Steer";
  return null;
}

function formatJsonBlock(value: Record<string, unknown>): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function ThinkingBlock({ item }: { item: AgentChatItemDto }) {
  const preview = item.text.replace(/\s+/g, " ").trim().slice(0, 80);
  return (
    <details className="group rounded-lg border border-amber-200/70 bg-amber-50/40 px-3 py-1.5 text-xs text-amber-950/85">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 font-medium select-none">
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-amber-700 transition-transform group-open:rotate-90" aria-hidden />
        <span className="shrink-0 text-amber-800">Thinking</span>
        {preview && (
          <span className="min-w-0 flex-1 truncate font-normal text-amber-900/70">{preview}</span>
        )}
        <span className="shrink-0 text-[10px] font-normal text-amber-700/80">{time(item.createdAt)}</span>
      </summary>
      <div className="mt-1.5 whitespace-pre-wrap break-words border-t border-amber-200/60 pt-1.5 font-mono text-[11px] leading-relaxed text-amber-950/80">
        {item.text}
      </div>
    </details>
  );
}

function ToolCallCard({ item }: { item: AgentChatItemDto }) {
  const hasDetails = Boolean(item.toolInput || item.toolOutput);
  const statusIcon =
    item.toolStatus === "running" ? (
      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600" aria-hidden />
    ) : item.toolStatus === "failed" ? (
      <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-600" aria-hidden />
    ) : (
      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden />
    );

  return (
    <div
      className={cn(
        "rounded-lg border bg-card/80 px-3 py-2 text-xs shadow-xs",
        item.toolStatus === "failed" ? "border-red-200 bg-red-50/40" : "border-border",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {statusIcon}
        {item.toolName && (
          <span className="inline-flex items-center gap-1 rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide text-secondary-foreground">
            <Wrench className="h-2.5 w-2.5" aria-hidden />
            {item.toolName}
          </span>
        )}
        <span className="min-w-0 flex-1 font-mono text-[12px] text-foreground break-words">
          {item.text || item.toolName || "Tool execution"}
        </span>
        {item.durationMs !== null && (
          <span className="shrink-0 rounded bg-secondary/70 px-1.5 py-0.5 text-[10px] text-muted-foreground">
            {formatDuration(item.durationMs)}
          </span>
        )}
        <span className="shrink-0 text-[10px] text-muted-foreground">{time(item.updatedAt)}</span>
      </div>
      {hasDetails && (
        <details className="mt-1.5">
          <summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground hover:text-foreground">
            View tool details
          </summary>
          <div className="mt-1.5 space-y-1.5">
            {item.toolInput && (
              <div>
                <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Input
                </div>
                <pre className="max-h-40 overflow-auto rounded border border-border bg-secondary/40 p-2 font-mono text-[11px] leading-4">
                  {formatJsonBlock(item.toolInput)}
                </pre>
              </div>
            )}
            {item.toolOutput && (
              <div>
                <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Output
                </div>
                <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-secondary/40 p-2 font-mono text-[11px] leading-4">
                  {item.toolOutput}
                </pre>
              </div>
            )}
          </div>
        </details>
      )}
    </div>
  );
}

function ChatMessageRow({
  item,
  agentLabel,
  showRunTag,
}: {
  item: AgentChatItemDto;
  agentLabel: string;
  showRunTag: boolean;
}) {
  if (item.kind === "thinking") {
    return <ThinkingBlock item={item} />;
  }
  if (item.kind === "tool") {
    return <ToolCallCard item={item} />;
  }
  if (item.kind === "system") {
    return (
      <div className="flex items-center justify-center gap-2 py-0.5 text-[11px] text-muted-foreground">
        <span className="h-px flex-1 bg-border/60" aria-hidden />
        <span>
          {showRunTag ? `${agentLabel}: ` : ""}
          {item.text}
        </span>
        <span className="text-[10px]">{time(item.createdAt)}</span>
        <span className="h-px flex-1 bg-border/60" aria-hidden />
      </div>
    );
  }
  if (item.kind === "error") {
    return (
      <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50/70 px-3 py-2 text-xs text-red-800">
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" aria-hidden />
        <div className="min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-[12px]">{item.text}</div>
        <span className="shrink-0 text-[10px] text-red-700/80">{time(item.createdAt)}</span>
      </div>
    );
  }
  if (item.kind === "user" || item.role === "user") {
    const modeBadge = deliveryLabel(item.delivery);
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-tr-sm border border-primary/20 bg-primary/10 px-3.5 py-2 text-xs text-foreground shadow-xs">
          <div className="mb-1 flex flex-wrap items-center justify-end gap-1.5 text-[10px] text-muted-foreground">
            {item.skillName && (
              <span className="inline-flex items-center gap-0.5 rounded bg-primary/15 px-1.5 py-0.5 font-mono font-semibold text-primary">
                /{item.skillName}
              </span>
            )}
            {modeBadge && (
              <span className="rounded bg-secondary px-1.5 py-0.5 font-medium text-secondary-foreground">
                {modeBadge}
              </span>
            )}
            <span className="font-medium text-foreground/80">You</span>
            <span>{time(item.createdAt)}</span>
          </div>
          <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed">{item.text}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex justify-start">
      <div className="max-w-[92%] rounded-2xl rounded-tl-sm border border-border bg-card px-3.5 py-2.5 shadow-xs">
        <div className="mb-1 flex items-center gap-2 text-[11px] text-muted-foreground">
          <span className="font-semibold text-foreground">{agentLabel}</span>
          <span>{time(item.createdAt)}</span>
        </div>
        <Markdown text={item.text} className="text-[13px]" />
      </div>
    </div>
  );
}

/**
 * Interactive Task Chat & Live Activity workspace streaming structured
 * `agent_chat` turns alongside formatted raw logs, inline Play/Pause
 * controls, mid-turn/queued delivery modes, and `/` skill autocomplete.
 */
export function AgentActivity({ task, activity, onOpenLog }: AgentActivityProps) {
  const orderedRuns = useMemo(() => allRuns(task), [task]);
  const live = activeRuns(task);
  const liveAgents = useMemo(
    () => live.filter((r): r is Extract<Run, { kind: "agent" }> => r.kind === "agent"),
    [live],
  );
  const focus: Run | null = live[live.length - 1] ?? latestRun(task);

  const [viewedRunId, setViewedRunId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>("chat");
  const [filter, setFilter] = useState<LogFilter>("all");
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [steerText, setSteerText] = useState("");
  const [selectedRunId, setSelectedRunId] = useState<string>("");
  const [deliveryMode, setDeliveryMode] = useState<ChatDeliveryMode>("steer");
  const [selectedSkill, setSelectedSkill] = useState<AgentSkillDto | null>(null);
  const [skillMenuOpen, setSkillMenuOpen] = useState(false);
  const [dismissedSlashQuery, setDismissedSlashQuery] = useState<string | null>(null);
  const [skillHighlightIdx, setSkillHighlightIdx] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const paneRef = useRef<HTMLDivElement>(null);
  const steerInputRef = useRef<HTMLTextAreaElement>(null);
  const runTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const deliveryModeRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pinnedRef = useRef(true);
  pinnedRef.current = pinnedToBottom;
  const skillsListboxId = useId();
  const skillOptionId = (index: number) => `${skillsListboxId}-option-${index}`;

  const steerMutation = useSteerTaskMutation(task.id);
  const pauseMutation = usePauseTaskMutation(task.id);
  const resumeMutation = useResumeTaskMutation(task.id);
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

  const viewedRun: Run | null = useMemo(() => {
    if (viewedRunId) {
      const matched = orderedRuns.find((r) => r.run.id === viewedRunId);
      if (matched) return matched;
    }
    return focus;
  }, [focus, orderedRuns, viewedRunId]);

  const rawLines = useMemo(() => {
    if (viewedRunId && viewedRun) {
      return linesForRun(activity, viewedRun);
    }
    if (live.length > 0) {
      return activity.filter((l) =>
        live.some((r) => (r.kind === "agent" ? l.agentRunId === r.run.id : l.testRunId === r.run.id)),
      );
    }
    return focus ? linesForRun(activity, focus) : [];
  }, [activity, focus, live, viewedRun, viewedRunId]);

  const scopedChatItems = useMemo(() => {
    if (viewedRunId && viewedRun) {
      return viewedRun.kind === "agent" ? chatItemsForRun(task.chatItems, viewedRun.run.id) : [];
    }
    if (liveAgents.length > 0) {
      const liveIds = new Set(liveAgents.map((r) => r.run.id));
      return task.chatItems.filter((item) => liveIds.has(item.agentRunId));
    }
    if (focus?.kind === "agent") {
      return chatItemsForRun(task.chatItems, focus.run.id);
    }
    return [];
  }, [focus, liveAgents, task.chatItems, viewedRun, viewedRunId]);

  const filteredChatItems = useMemo(
    () => scopedChatItems.filter((item) => matchesChatFilter(item, filter)),
    [filter, scopedChatItems],
  );

  const classifiedLines = useMemo(
    () =>
      rawLines
        .map((line) => ({ raw: line, classified: classifyLogLine(line.line) }))
        .filter((item) => matchesLogFilter(item.classified, filter)),
    [filter, rawLines],
  );

  const isAgentFocus = viewedRun === null || viewedRun.kind === "agent";
  const showChatView =
    viewMode === "chat" && isAgentFocus && (scopedChatItems.length > 0 || rawLines.length === 0);

  const lastContentKey = showChatView
    ? `${filteredChatItems.length}:${filteredChatItems[filteredChatItems.length - 1]?.updatedAt ?? ""}:${filteredChatItems[filteredChatItems.length - 1]?.text.length ?? 0}`
    : `${classifiedLines.length}:${classifiedLines[classifiedLines.length - 1]?.raw.id ?? ""}`;

  useEffect(() => {
    const pane = paneRef.current;
    if (pane && pinnedToBottom) {
      pane.scrollTop = pane.scrollHeight;
    }
  }, [lastContentKey, pinnedToBottom]);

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

  const showRunTag = !viewedRunId && live.length > 1;
  const tagFor = (line: ActivityLine) => {
    const run = live.find((r) => (r.kind === "agent" ? r.run.id === line.agentRunId : r.run.id === line.testRunId));
    return run ? runLabel(run) : "";
  };

  const labelForAgentRunId = (agentRunId: string): string => {
    const run = orderedRuns.find((r) => r.kind === "agent" && r.run.id === agentRunId);
    return run ? runLabel(run) : "Agent";
  };

  const focusedRunForUsage = viewedRun ?? focus;
  const focusedAgent = focusedRunForUsage?.kind === "agent" ? focusedRunForUsage.run : null;
  const showUsageBadge = focusedAgent && (hasTokenUsage(focusedAgent) || focusedAgent.pricingTier !== null);

  const pausedElapsedMs = pausedAgentRun?.pausedAt
    ? Math.max(0, nowMs - Date.parse(pausedAgentRun.pausedAt))
    : 0;

  const effectiveTargetRunId = useMemo(() => {
    if (liveAgents.length === 0) return "";
    if (selectedRunId && liveAgents.some((r) => r.run.id === selectedRunId)) {
      return selectedRunId;
    }
    if (viewedRunId && liveAgents.some((r) => r.run.id === viewedRunId)) {
      return viewedRunId;
    }
    return liveAgents[0]!.run.id;
  }, [liveAgents, selectedRunId, viewedRunId]);

  const targetAgentRun =
    liveAgents.find((r) => r.run.id === effectiveTargetRunId)?.run ?? liveAgents[0]?.run ?? null;
  const targetIsPaused = targetAgentRun?.status === "PAUSED" || task.status === "PAUSED";

  // Slash command filtering
  const slashQuery = useMemo(() => {
    const trimmedStart = steerText.trimStart();
    if (!trimmedStart.startsWith("/")) return null;
    const afterSlash = trimmedStart.slice(1);
    if (/\s/.test(afterSlash)) return null;
    return afterSlash.toLowerCase();
  }, [steerText]);

  const filteredSkills = useMemo(() => {
    if (task.availableSkills.length === 0) return [];
    const q = slashQuery ?? "";
    if (!q) return task.availableSkills;
    return task.availableSkills.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [slashQuery, task.availableSkills]);

  const hasSkills = task.availableSkills.length > 0;
  const slashMenuActive = slashQuery !== null && dismissedSlashQuery !== slashQuery;
  const autocompleteVisible = hasSkills && (skillMenuOpen || slashMenuActive);

  useEffect(() => {
    setSkillHighlightIdx(0);
  }, [slashQuery, skillMenuOpen]);

  useEffect(() => {
    const el = steerInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }, [steerText]);

  const selectSkill = (skill: AgentSkillDto) => {
    setSelectedSkill(skill);
    setSkillMenuOpen(false);
    setDismissedSlashQuery(null);
    if (steerText.trimStart().startsWith("/") && !/\s/.test(steerText.trimStart().slice(1))) {
      setSteerText("");
    }
  };

  const handleInputChange = (val: string) => {
    setSteerText(val);
    setDismissedSlashQuery(null);
    if (hasSkills && val.trimStart().startsWith("/") && !/\s/.test(val.trimStart().slice(1))) {
      setSkillMenuOpen(true);
    } else if (skillMenuOpen && !val.startsWith("/")) {
      setSkillMenuOpen(false);
    }
  };

  const triggerSubmitSteer = () => {
    const trimmed = steerText.trim();
    const messageToSend = trimmed || (selectedSkill ? `/${selectedSkill.name}` : "");
    if (!messageToSend || steerMutation.isPending) return;

    steerMutation.mutate(
      {
        message: messageToSend,
        ...(effectiveTargetRunId ? { agentRunId: effectiveTargetRunId } : {}),
        ...(targetIsPaused
          ? {}
          : {
              delivery: deliveryMode,
              ...(deliveryMode === "interrupt" ? { pauseFirst: true } : {}),
            }),
        ...(selectedSkill ? { skill: selectedSkill.name, skillKind: selectedSkill.kind } : {}),
      },
      {
        onSuccess: () => {
          setSteerText("");
          setSelectedSkill(null);
          setSkillMenuOpen(false);
          setDismissedSlashQuery(null);
        },
      },
    );
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (autocompleteVisible && e.key === "Escape") {
      e.preventDefault();
      setSkillMenuOpen(false);
      if (slashQuery !== null) setDismissedSlashQuery(slashQuery);
      return;
    }
    if (autocompleteVisible && filteredSkills.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSkillHighlightIdx((idx) => (idx + 1) % filteredSkills.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSkillHighlightIdx((idx) => (idx - 1 + filteredSkills.length) % filteredSkills.length);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        const picked = filteredSkills[skillHighlightIdx];
        if (picked) {
          e.preventDefault();
          selectSkill(picked);
          return;
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      triggerSubmitSteer();
    }
  };

  const submitSteer = (e: React.FormEvent) => {
    e.preventDefault();
    triggerSubmitSteer();
  };

  const handleRunTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (orderedRuns.length < 2) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const currentIdx = Math.max(
      0,
      orderedRuns.findIndex((r) => r.run.id === viewedRun?.run.id),
    );
    const nextIdx =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? orderedRuns.length - 1
          : e.key === "ArrowRight"
            ? (currentIdx + 1) % orderedRuns.length
            : (currentIdx - 1 + orderedRuns.length) % orderedRuns.length;
    const nextRun = orderedRuns[nextIdx];
    if (!nextRun) return;
    setViewedRunId(nextRun.run.id);
    if (nextRun.kind === "agent" && liveAgents.some((l) => l.run.id === nextRun.run.id)) {
      setSelectedRunId(nextRun.run.id);
    }
    runTabRefs.current[nextIdx]?.focus();
  };

  const handleDeliveryModeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const currentIdx = Math.max(
      0,
      DELIVERY_MODES.findIndex((m) => m.id === deliveryMode),
    );
    const delta = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1;
    const nextIdx = (currentIdx + delta + DELIVERY_MODES.length) % DELIVERY_MODES.length;
    const nextMode = DELIVERY_MODES[nextIdx];
    if (!nextMode) return;
    setDeliveryMode(nextMode.id);
    deliveryModeRefs.current[nextIdx]?.focus();
  };

  const submitLabel = steerMutation.isPending
    ? "Sending…"
    : targetIsPaused
      ? "Send Steer & Resume"
      : deliveryMode === "interrupt"
        ? "Pause & Steer"
        : deliveryMode === "queue"
          ? "Queue"
          : "Steer";

  const actionError =
    steerMutation.error ?? pauseMutation.error ?? resumeMutation.error ?? null;

  return (
    <div className="flex h-full flex-col">
      {/* Top status & controls bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-[13px]">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {live.length > 0 ? (
            allPaused ? (
              <p className="flex items-center gap-1.5 font-medium text-amber-700">
                <PauseCircle className="h-3.5 w-3.5" aria-hidden />
                <span>{live.map(runLabel).join(", ")} paused</span>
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
            <p className="text-muted-foreground">No Agent Run yet. Start the Task to begin planning.</p>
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
          {actions.pause.allowed && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2 text-[11px]"
              aria-label="Pause active agent"
              disabled={pauseMutation.isPending}
              onClick={() => pauseMutation.mutate({})}
            >
              <Pause className="h-3 w-3" aria-hidden />
              Pause
            </Button>
          )}
          {actions.resume.allowed && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2 text-[11px]"
              aria-label="Resume active agent"
              disabled={resumeMutation.isPending}
              onClick={() => resumeMutation.mutate({})}
            >
              <Play className="h-3 w-3" aria-hidden />
              Resume
            </Button>
          )}

          <div
            className="flex items-center rounded-md border border-border bg-secondary/40 p-0.5"
            role="radiogroup"
            aria-label="View mode"
          >
            <button
              type="button"
              role="radio"
              aria-checked={viewMode === "chat"}
              onClick={() => setViewMode("chat")}
              className={cn(
                "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                viewMode === "chat"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <MessageSquare className="h-3 w-3" aria-hidden />
              Chat
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={viewMode === "logs"}
              onClick={() => setViewMode("logs")}
              className={cn(
                "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                viewMode === "logs"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Terminal className="h-3 w-3" aria-hidden />
              Logs
            </button>
          </div>

          <div className="flex items-center gap-1" role="group" aria-label="Filter activity">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                aria-pressed={filter === f.id}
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
          {focusedRunForUsage && live.length === 0 && (
            <button
              type="button"
              onClick={() => onOpenLog(focusedRunForUsage)}
              className="text-xs text-blue-700 hover:underline"
            >
              Open its log
            </button>
          )}
        </div>
      </div>

      {/* Run / Thread switcher strip when multiple runs exist */}
      {orderedRuns.length > 1 && (
        <div className="flex items-center justify-between gap-2 border-t border-border bg-secondary/20 px-4 py-1.5">
          <div
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
            role="tablist"
            aria-label="Agent threads"
            onKeyDown={handleRunTabKeyDown}
          >
            {orderedRuns.map((run, index) => {
              const isSelected = viewedRun?.run.id === run.run.id;
              return (
                <button
                  key={run.run.id}
                  ref={(el) => {
                    runTabRefs.current[index] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  tabIndex={isSelected ? 0 : -1}
                  onClick={() => {
                    setViewedRunId(run.run.id);
                    if (run.kind === "agent" && liveAgents.some((l) => l.run.id === run.run.id)) {
                      setSelectedRunId(run.run.id);
                    }
                  }}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
                    isSelected
                      ? "border-primary/40 bg-background text-foreground shadow-xs"
                      : "border-transparent text-muted-foreground hover:bg-secondary/70 hover:text-foreground",
                  )}
                >
                  <span className={cn("h-1.5 w-1.5 rounded-full", statusDotClass(run.run.status))} aria-hidden />
                  <span>{runLabel(run)}</span>
                </button>
              );
            })}
          </div>
          {viewedRunId !== null && (
            <button
              type="button"
              onClick={() => setViewedRunId(null)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 px-2.5 py-0.5 text-[11px] font-medium text-blue-700 transition-colors hover:bg-blue-100"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-blue-500" aria-hidden />
              Follow live
            </button>
          )}
        </div>
      )}

      {isPaused && (
        <div
          role="status"
          data-testid="agent-paused-banner"
          className="flex items-center justify-between gap-2 border-t border-amber-200 bg-amber-50/80 px-4 py-1.5 text-xs text-amber-800"
        >
          <span>
            Agent run is paused{pausedAgentRun?.pausedAt ? ` · elapsed ${formatDuration(pausedElapsedMs)}` : ""}. Send
            steering guidance below or click Resume.
          </span>
        </div>
      )}

      {/* Main chat / log stream viewport */}
      <div className="relative">
        <div
          ref={paneRef}
          onScroll={handleScroll}
          role="log"
          aria-live="polite"
          aria-label="Agent activity"
          className={cn(
            "h-[28rem] overflow-auto border-t border-border lg:h-[34rem]",
            showChatView
              ? "space-y-2.5 bg-secondary/20 px-4 py-3 text-xs"
              : "bg-secondary/40 px-4 py-3 font-mono text-[12px] leading-5",
          )}
        >
          {showChatView ? (
            scopedChatItems.length === 0 ? (
              <p className="text-muted-foreground">
                {live.length > 0 ? "Waiting for agent response…" : "Conversation appears here while a run is active."}
              </p>
            ) : filteredChatItems.length === 0 ? (
              <p className="text-muted-foreground">No chat messages match filter “{filter}”.</p>
            ) : (
              filteredChatItems.map((item) => (
                <ChatMessageRow
                  key={item.id}
                  item={item}
                  agentLabel={labelForAgentRunId(item.agentRunId)}
                  showRunTag={showRunTag}
                />
              ))
            )
          ) : rawLines.length === 0 ? (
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
        {!pinnedToBottom && (showChatView ? filteredChatItems.length > 0 : rawLines.length > 0) && (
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

      {/* Interactive steer & skill composer */}
      {actions.steer.allowed && (
        <form
          onSubmit={submitSteer}
          className="relative flex flex-col gap-2 border-t border-border bg-card px-4 py-2.5"
          data-testid="steer-composer"
        >
          {autocompleteVisible && (
            <div
              id={skillsListboxId}
              role="listbox"
              aria-label="Available skills and commands"
              className="absolute bottom-full left-4 right-4 z-20 mb-1 max-h-60 overflow-auto rounded-lg border border-border bg-card p-1 shadow-lg"
            >
              {filteredSkills.length === 0 ? (
                <p className="px-2.5 py-2 text-xs text-muted-foreground">
                  No skills or commands match “/{slashQuery ?? ""}”.
                </p>
              ) : (
                filteredSkills.map((skill, idx) => (
                  <button
                    key={`${skill.kind}:${skill.name}`}
                    id={skillOptionId(idx)}
                    type="button"
                    role="option"
                    aria-selected={idx === skillHighlightIdx}
                    onClick={() => selectSkill(skill)}
                    className={cn(
                      "flex w-full items-start justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                      idx === skillHighlightIdx ? "bg-secondary text-foreground" : "hover:bg-secondary/60",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono font-semibold text-foreground">/{skill.name}</span>
                        <span className="rounded bg-primary/10 px-1 py-0.5 text-[10px] font-medium text-primary">
                          {skill.kind}
                        </span>
                      </div>
                      {skill.description && (
                        <p className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground">{skill.description}</p>
                      )}
                    </div>
                    <span className="shrink-0 text-[10px] text-muted-foreground">{skill.source}</span>
                  </button>
                ))
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                aria-label="Browse skills and commands"
                aria-expanded={hasSkills ? autocompleteVisible : undefined}
                disabled={!hasSkills}
                title={hasSkills ? "Browse skills and commands" : "No skills configured in this repository"}
                onClick={() => {
                  if (!hasSkills) return;
                  const next = !autocompleteVisible;
                  setSkillMenuOpen(next);
                  setDismissedSlashQuery(next ? null : slashQuery);
                }}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                  hasSkills && autocompleteVisible
                    ? "border-primary/40 bg-primary/10 text-primary"
                    : "border-border bg-secondary/40 text-muted-foreground hover:text-foreground",
                )}
              >
                <Sparkles className="h-3 w-3" aria-hidden />
                <span>/ Skills</span>
                {hasSkills && (
                  <span className="rounded-full bg-secondary px-1 text-[10px]">{task.availableSkills.length}</span>
                )}
              </button>
              {selectedSkill && (
                <span className="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-[11px] font-medium text-primary">
                  <span>/{selectedSkill.name}</span>
                  <button
                    type="button"
                    aria-label={`Remove skill ${selectedSkill.name}`}
                    onClick={() => setSelectedSkill(null)}
                    className="rounded p-0.5 hover:bg-primary/20"
                  >
                    <X className="h-2.5 w-2.5" aria-hidden />
                  </button>
                </span>
              )}
              {liveAgents.length > 1 && (
                <select
                  aria-label="Target agent run"
                  value={effectiveTargetRunId}
                  onChange={(e) => setSelectedRunId(e.target.value)}
                  className="h-6 rounded-md border border-input bg-background px-1.5 text-[11px]"
                >
                  {liveAgents.map((r) => (
                    <option key={r.run.id} value={r.run.id}>
                      {runLabel(r)} ({r.run.status.toLowerCase()})
                    </option>
                  ))}
                </select>
              )}
            </div>

            {!targetIsPaused && (
              <div
                className="flex items-center rounded-md border border-border bg-secondary/40 p-0.5"
                role="radiogroup"
                aria-label="Delivery mode"
                onKeyDown={handleDeliveryModeKeyDown}
              >
                {DELIVERY_MODES.map((m, index) => (
                  <button
                    key={m.id}
                    ref={(el) => {
                      deliveryModeRefs.current[index] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={deliveryMode === m.id}
                    tabIndex={deliveryMode === m.id ? 0 : -1}
                    title={m.hint}
                    onClick={() => setDeliveryMode(m.id)}
                    className={cn(
                      "rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                      deliveryMode === m.id
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-end gap-2">
            <Textarea
              ref={steerInputRef}
              rows={1}
              value={steerText}
              onChange={(e) => handleInputChange(e.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder="Steer the agent or type / for skills… (Shift+Enter for newline)"
              aria-label="Steering guidance"
              {...(hasSkills
                ? {
                    role: "combobox" as const,
                    "aria-autocomplete": "list" as const,
                    "aria-expanded": autocompleteVisible,
                    "aria-controls": autocompleteVisible ? skillsListboxId : undefined,
                    "aria-activedescendant":
                      autocompleteVisible && filteredSkills[skillHighlightIdx]
                        ? skillOptionId(skillHighlightIdx)
                        : undefined,
                  }
                : {})}
              maxLength={4000}
              disabled={steerMutation.isPending}
              className="min-h-8 max-h-32 flex-1 resize-none overflow-y-auto px-3 py-1.5 text-xs leading-5"
            />
            <Button
              type="submit"
              size="sm"
              disabled={steerMutation.isPending || (steerText.trim().length === 0 && !selectedSkill)}
            >
              <Send className="h-3.5 w-3.5" aria-hidden />
              {submitLabel}
            </Button>
          </div>
          {actionError && (
            <p role="alert" className="text-xs text-red-600">
              {actionError.message}
            </p>
          )}
        </form>
      )}
    </div>
  );
}

const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour12: false });
