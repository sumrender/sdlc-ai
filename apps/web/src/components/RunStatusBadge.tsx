import type { RunStatus } from "@sdlc-ai/shared";
import { Badge, type BadgeProps } from "~/components/ui/badge";

const RUN_STATUS_VARIANT: Record<RunStatus, NonNullable<BadgeProps["variant"]>> = {
  QUEUED: "secondary",
  RUNNING: "info",
  PAUSED: "warning",
  COMPLETED: "success",
  FAILED: "destructive",
  TIMED_OUT: "destructive",
  CANCELLED: "outline",
};

export interface RunStatusBadgeProps {
  status: RunStatus;
  className?: string;
}

export function RunStatusBadge({ status, className }: RunStatusBadgeProps) {
  return (
    <Badge variant={RUN_STATUS_VARIANT[status]} className={className}>
      {status.replace("_", " ")}
    </Badge>
  );
}
