import { motion } from "motion/react";
import { Loader2, MessageCircleQuestion, PauseCircle, ShieldCheck } from "lucide-react";
import type { ActionAvailability, BoardTask } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";
import { RUN_KIND_LABEL } from "~/lib/task-detail";
import { cn } from "~/lib/utils";
import { StatusBadge } from "./StatusBadge";

export interface TaskCardProps {
  task: BoardTask;
  /** Present only for TODO cards. Blocked starts stay clickable so the board can explain the limit in an alert. */
  start?: { availability: ActionAvailability; onStart: () => void; onBlocked: (reason: string) => void; pending: boolean };
  /** Fallback when no onOpen is provided; the board always passes onOpen so every card opens its detail page. */
  onOpenPending?: () => void;
  /** Opens the Task detail page; used for every card in every stage and status. */
  onOpen?: () => void;
}

function activeRunSummary(task: BoardTask): string | null {
  if (!task.activeRunKind) return null;
  const base = RUN_KIND_LABEL[task.activeRunKind];
  if (task.activeReviewerId) return `${base} · ${task.activeReviewerId}`;
  if (task.activeComponentId) return `${base} · ${task.activeComponentId}`;
  return base;
}

export function TaskCard({ task, start, onOpenPending, onOpen }: TaskCardProps) {
  const waiting = task.status === "WAITING";
  const paused = task.status === "PAUSED";
  const titleId = `task-${task.id}-title`;
  const activate = onOpen ?? onOpenPending;
  const clickable = Boolean(activate);
  const runSummary = task.status === "RUNNING" || paused ? activeRunSummary(task) : null;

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
      onClick={activate}
      onKeyDown={
        activate
          ? (e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                activate();
              }
            }
          : undefined
      }
      role="article"
      tabIndex={clickable ? 0 : undefined}
      className={cn(
        "select-none rounded-xl border border-border bg-card p-3 text-card-foreground shadow-[0_1px_2px_rgba(20,18,16,0.03)] transition-all",
        clickable && "cursor-pointer hover:border-foreground/25 hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        waiting && "border-amber-300 bg-amber-50/60 hover:bg-amber-50 focus-visible:ring-amber-400",
        paused && "border-amber-300 bg-amber-50/40 hover:bg-amber-50/70 focus-visible:ring-amber-400",
        task.status === "FAILED" && "border-red-300 bg-red-50/30",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <h3 id={titleId} className="text-[13px] font-medium leading-snug">
          {task.title}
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
        <p className="mt-2 line-clamp-2 text-xs text-red-600" title={task.error}>
          {task.error}
        </p>
      )}

      {start && (
        <div className="mt-3">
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
