import { Pin } from "lucide-react";
import type { TaskPreviewDto } from "@sdlc-ai/shared";
import { Badge } from "~/components/ui/badge";
import { PreviewStatusBadge, PreviewTimeRemaining } from "./PreviewStatusBadge";
import { formatPreviewHost } from "./preview-format";

export interface TaskPreviewSummaryProps {
  preview: TaskPreviewDto | null | undefined;
  branchName: string | null | undefined;
  ttlMinutes: number;
  mainUrl: string | null;
  isActive: boolean;
  nowMs: number;
}

/** Status, host, branch, and time remaining of a Task's preview, or its idle state. */
export function TaskPreviewSummary({
  preview,
  branchName,
  ttlMinutes,
  mainUrl,
  isActive,
  nowMs,
}: TaskPreviewSummaryProps) {
  if (!preview) {
    return (
      <div className="flex flex-wrap items-center gap-2.5 text-sm">
        <Badge variant="secondary">Idle</Badge>
        <span className="text-xs text-muted-foreground">
          {branchName
            ? `Ready to launch preview on branch ${branchName} (${ttlMinutes}m TTL)`
            : "Available once Development creates a feature branch"}
        </span>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2.5 text-sm">
      <PreviewStatusBadge status={preview.status} />
      {preview.isMain && isActive && mainUrl ? (
        <>
          <Badge variant="info" className="gap-1" data-testid="main-preview-badge">
            <Pin className="h-3 w-3" aria-hidden />
            Main Preview
          </Badge>
          <span className="font-mono text-xs font-medium text-foreground" title={mainUrl}>
            {formatPreviewHost(mainUrl)}
          </span>
          <span className="font-mono text-xs text-muted-foreground" title={preview.url}>
            ({formatPreviewHost(preview.url)})
          </span>
        </>
      ) : (
        <span className="font-mono text-xs text-muted-foreground" title={preview.url}>
          {formatPreviewHost(preview.url)}
        </span>
      )}
      <span className="text-xs text-muted-foreground">
        branch <code className="font-mono">{preview.branchName}</code> · port {preview.targetPort}
      </span>
      {preview.status === "RUNNING" && <PreviewTimeRemaining expiresAt={preview.expiresAt} nowMs={nowMs} />}
    </div>
  );
}
