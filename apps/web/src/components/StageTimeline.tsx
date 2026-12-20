import { Check } from "lucide-react";
import type { TaskStatus } from "@sdlc-ai/shared";
import { Badge } from "~/components/ui/badge";
import { formatDateTime, formatTime, type TimelineEntry } from "~/lib/task-detail";
import { cn } from "~/lib/utils";
import { STAGE_KIND_BADGE } from "./KanbanColumn";
import { StatusBadge } from "./StatusBadge";

export interface StageTimelineProps {
  entries: TimelineEntry[];
  status: TaskStatus;
}

function isToday(iso: string): boolean {
  const date = new Date(iso);
  const now = new Date();
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}

/** Dynamic pipeline stepper: TODO -> N stages -> DONE, with visited/active/upcoming states and archived fallback. */
export function StageTimeline({ entries, status }: StageTimelineProps) {
  return (
    <ol
      aria-label="Stage timeline"
      className="grid gap-2"
      style={{ gridTemplateColumns: `repeat(${Math.max(entries.length, 1)}, minmax(120px, 1fr))` }}
    >
      {entries.map((entry, index) => {
        const done = entry.state === "done";
        const current = entry.state === "current";
        return (
          <li
            key={entry.id}
            aria-current={current ? "step" : undefined}
            data-stage-id={entry.id}
            className="flex min-w-0 flex-col gap-2"
          >
            <div className="flex items-center gap-2">
              <span
                className={cn(
                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold",
                  done && "border-emerald-200 bg-emerald-100 text-emerald-800",
                  current && "border-primary bg-primary text-primary-foreground",
                  entry.state === "upcoming" && "border-border bg-secondary text-muted-foreground",
                )}
              >
                {done ? <Check className="h-3.5 w-3.5" aria-hidden /> : index + 1}
              </span>
              <span
                aria-hidden
                className={cn("h-px flex-1", done ? "bg-emerald-300" : current ? "bg-primary/40" : "bg-border")}
              />
            </div>
            <div className="min-w-0">
              <p className={cn("truncate text-xs font-medium", entry.state === "upcoming" ? "text-muted-foreground" : "text-foreground")}>
                {entry.name}
                {entry.visits > 1 && (
                  <span className="ml-1 font-normal text-amber-600" title="Entered more than once: a Reject loop">
                    ×{entry.visits}
                  </span>
                )}
              </p>
              <div className="mt-0.5 flex flex-wrap items-center gap-1">
                <span className="font-mono text-[10px] text-muted-foreground">{STAGE_KIND_BADGE[entry.kind]}</span>
                {entry.archived && (
                  <Badge variant="warning" className="px-1 py-0 text-[9px]">
                    Archived
                  </Badge>
                )}
              </div>
              <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                {current ? (
                  <StatusBadge status={status} />
                ) : entry.enteredAt ? (
                  <span title={new Date(entry.enteredAt).toLocaleString()}>
                    {isToday(entry.enteredAt) ? formatTime(entry.enteredAt) : formatDateTime(entry.enteredAt)}
                  </span>
                ) : (
                  <span>—</span>
                )}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
