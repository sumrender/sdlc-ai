import type { TaskStatus } from "@sdlc-ai/shared";
import { Badge, type BadgeProps } from "~/components/ui/badge";
import { cn } from "~/lib/utils";

const VARIANT: Record<TaskStatus, NonNullable<BadgeProps["variant"]>> = {
  READY: "secondary",
  RUNNING: "info",
  PAUSED: "warning",
  WAITING: "warning",
  FAILED: "destructive",
  COMPLETED: "success",
};

const DOT_CLASS: Record<TaskStatus, string> = {
  READY: "bg-stone-400",
  RUNNING: "bg-brand",
  PAUSED: "bg-amber-500",
  WAITING: "bg-amber-500",
  FAILED: "bg-red-600",
  COMPLETED: "bg-emerald-600",
};

export function StatusBadge({ status }: { status: TaskStatus }) {
  return (
    <Badge variant={VARIANT[status]} className="font-mono text-[10px]">
      <span className={cn("h-1.5 w-1.5 rounded-full", DOT_CLASS[status])} aria-hidden />
      {status}
    </Badge>
  );
}
