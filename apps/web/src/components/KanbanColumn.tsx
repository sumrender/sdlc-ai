import { AnimatePresence } from "motion/react";
import type { ReactNode } from "react";
import type { TaskStageKind } from "@sdlc-ai/shared";
import { Badge } from "~/components/ui/badge";

export const STAGE_KIND_BADGE: Record<TaskStageKind, string> = {
  TODO: "TODO",
  PLANNING: "PLANNING",
  DEVELOPMENT: "DEVELOPMENT",
  VERIFY_COMPONENT: "VERIFY",
  COMMAND_GATE: "GATE",
  GITHUB_CHECKS: "GH CHECKS",
  AGENT_REVIEW: "REVIEW",
  HUMAN_REVIEW: "HUMAN REVIEW",
  DEPLOY: "DEPLOY",
  DONE: "DONE",
};

export interface KanbanColumnProps {
  id: string;
  name: string;
  kind: TaskStageKind;
  archived: boolean;
  count: number;
  headerAction?: ReactNode;
  children: ReactNode;
}

export function KanbanColumn({ id, name, kind, archived, count, headerAction, children }: KanbanColumnProps) {
  return (
    <section
      aria-label={name}
      data-stage-id={id}
      data-stage-kind={kind}
      data-testid={`kanban-column-${id}`}
      className="flex min-w-[240px] flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-[0_1px_2px_rgba(20,18,16,0.03)]"
    >
      <header className="flex flex-col gap-1 border-b border-border bg-secondary/50 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="truncate text-[13px] font-semibold tracking-tight text-foreground">{name}</h2>
          <span className="shrink-0 rounded-full border border-border bg-card px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-foreground">
            {count}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <span
            title={kind}
            className="inline-flex items-center rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground"
          >
            {STAGE_KIND_BADGE[kind]}
          </span>
          {archived && (
            <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
              Archived stage
            </Badge>
          )}
          {headerAction}
        </div>
      </header>
      <div className="flex flex-1 flex-col gap-2 p-2">
        <AnimatePresence mode="popLayout" initial={false}>
          {children}
        </AnimatePresence>
      </div>
    </section>
  );
}
