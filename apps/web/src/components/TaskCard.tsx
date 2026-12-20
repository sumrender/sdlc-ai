import { Link } from "@tanstack/react-router";
import { motion } from "motion/react";
import {
  CircleDot,
  Clock,
  GitPullRequest,
  Loader2,
  MessageCircleQuestion,
  PauseCircle,
  ShieldCheck,
} from "lucide-react";
import type { ActionAvailability, BoardTask } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";
import { RUN_KIND_LABEL } from "~/lib/task-detail";
import { cn } from "~/lib/utils";
import { StatusBadge } from "./StatusBadge";

export interface TaskCardProps {
  task: BoardTask;
  /** Present only for TODO cards. Blocked starts stay clickable so the board can explain the limit in an alert. */
  start?: { availability: ActionAvailability; onStart: () => void; onBlocked: (reason: string) => void; pending: boolean };
  /** Optional click observer; navigation is handled natively by the stretched Link. */
  onOpenPending?: () => void;
  /** Optional click observer; navigation is handled natively by the stretched Link. */
  onOpen?: () => void;
}

function activeRunSummary(task: BoardTask): string | null {
  if (!task.activeRunKind) return null;
  const base = RUN_KIND_LABEL[task.activeRunKind];
  if (task.activeReviewerId) return `${base} · ${task.activeReviewerId}`;
  if (task.activeComponentId) return `${base} · ${task.activeComponentId}`;
  return base;
}

function formatRelativeTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

export function TaskCard({ task, start, onOpenPending, onOpen }: TaskCardProps) {
  const waiting = task.status === "WAITING";
  const paused = task.status === "PAUSED";
  const titleId = `task-${task.id}-title`;
  const observeOpen = onOpen ?? onOpenPending;
  const runSummary = task.status === "RUNNING" || paused ? activeRunSummary(task) : null;
  const relativeUpdated = formatRelativeTime(task.updatedAt);

  return (
    <motion.article
      layout
      layoutId={task.id}
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.95 }}
      transition={{ type: "spring", stiffness: 400, damping: 32 }}
      aria-labelledby={titleId}
      data-status={task.status}
      data-stage-id={task.stageId}
      data-testid={`task-card-${task.id}`}
      draggable={false}
      className={cn(
        "relative rounded-xl border border-border bg-card p-3 text-card-foreground shadow-[0_1px_2px_rgba(20,18,16,0.03)] transition-all hover:border-foreground/25 hover:shadow-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
        waiting && "border-amber-300 bg-amber-50/60 hover:bg-amber-50 has-[:focus-visible]:ring-amber-400",
        paused && "border-amber-300 bg-amber-50/40 hover:bg-amber-50/70 has-[:focus-visible]:ring-amber-400",
        task.status === "FAILED" && "border-red-300 bg-red-50/30",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <h3 id={titleId} className="text-[13px] font-medium leading-snug">
          <Link
            to="/tasks/$id"
            params={{ id: task.id }}
            onClick={(e) => {
              if (observeOpen && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
                observeOpen();
              }
            }}
            className="after:absolute after:inset-0 after:content-[''] focus-visible:outline-none"
          >
            {task.title}
          </Link>
        </h3>
        <StatusBadge status={task.status} />
      </div>

      {runSummary && !paused && (
        <p className="mt-2 flex items-center gap-1.5 text-xs font-medium text-brand">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          <span className="truncate">{runSummary}</span>
        </p>
      )}

      {paused && (
        <p className="mt-2 flex items-center gap-1.5 text-xs font-medium text-amber-700">
          <PauseCircle className="h-3.5 w-3.5" aria-hidden />
          <span className="truncate">{runSummary ? `Paused · ${runSummary}` : "Paused"}</span>
        </p>
      )}

      {waiting && (
        <p className="mt-2 flex items-center gap-1.5 text-xs font-medium text-amber-700">
          {task.pendingQuestion ? <MessageCircleQuestion className="h-3.5 w-3.5" aria-hidden /> : <ShieldCheck className="h-3.5 w-3.5" aria-hidden />}
          <span>{task.pendingQuestion ? "Planner has a Question" : "Awaiting your Approval"}</span>
        </p>
      )}

      {task.status === "FAILED" && task.error && (
        <p className="relative z-10 mt-2 line-clamp-2 select-text text-xs text-red-600" title={task.error}>
          {task.error}
        </p>
      )}

      {(task.pullRequestNumber !== null || task.issueNumber !== null || relativeUpdated) && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          {task.pullRequestNumber !== null && (
            <span className="inline-flex items-center gap-1 rounded bg-secondary/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground">
              <GitPullRequest className="h-3 w-3 text-muted-foreground" aria-hidden />
              PR #{task.pullRequestNumber}
            </span>
          )}
          {task.issueNumber !== null && (
            <span className="inline-flex items-center gap-1 rounded bg-secondary/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground">
              <CircleDot className="h-3 w-3 text-muted-foreground" aria-hidden />
              #{task.issueNumber}
            </span>
          )}
          {relativeUpdated && (
            <span
              className="ml-auto inline-flex items-center gap-1 text-[10px] tabular-nums text-muted-foreground"
              title={`Updated ${new Date(task.updatedAt).toLocaleString()}`}
            >
              <Clock className="h-2.5 w-2.5" aria-hidden />
              {relativeUpdated}
            </span>
          )}
        </div>
      )}

      {start && (
        <div className="relative z-10 mt-3">
          <Button
            size="sm"
            className="w-full"
            disabled={start.pending}
            aria-disabled={!start.availability.allowed}
            onClick={(e) => {
              e.stopPropagation();
              if (start.availability.allowed) start.onStart();
              else start.onBlocked(start.availability.reason);
            }}
            aria-describedby={!start.availability.allowed ? `task-${task.id}-start-reason` : undefined}
          >
            {start.pending ? "Starting…" : "Start"}
          </Button>
          {!start.availability.allowed && (
            <p id={`task-${task.id}-start-reason`} className="mt-1.5 text-xs text-muted-foreground">
              {start.availability.reason}
            </p>
          )}
        </div>
      )}
    </motion.article>
  );
}
