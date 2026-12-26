import { Clock, Loader2 } from "lucide-react";
import type { PreviewStatus } from "@sdlc-ai/shared";
import { Badge } from "~/components/ui/badge";
import { PREVIEW_STATUS_LABEL, PREVIEW_STATUS_VARIANT, formatRemaining } from "./preview-format";

export function PreviewStatusBadge({ status }: { status: PreviewStatus }) {
  return (
    <Badge variant={PREVIEW_STATUS_VARIANT[status]} className="gap-1">
      {(status === "STARTING" || status === "STOPPING") && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
      {PREVIEW_STATUS_LABEL[status]}
    </Badge>
  );
}

/** Pill showing how long a running preview has left before it expires. */
export function PreviewTimeRemaining({ expiresAt, nowMs }: { expiresAt: string; nowMs: number }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary/60 px-2 py-0.5 text-xs text-muted-foreground">
      <Clock className="h-3 w-3" aria-hidden />
      {formatRemaining(expiresAt, nowMs)}
    </span>
  );
}
