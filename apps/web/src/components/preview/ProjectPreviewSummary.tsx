import { Pin } from "lucide-react";
import type { TaskPreviewDto } from "@sdlc-ai/shared";
import { Badge } from "~/components/ui/badge";
import { PreviewOrigin, type OriginCopier } from "./PreviewOrigin";
import { PreviewStatusBadge, PreviewTimeRemaining } from "./PreviewStatusBadge";

export interface ProjectPreviewSummaryProps {
  preview: TaskPreviewDto | null;
  mainUrl: string | null;
  /** The standalone preview itself is what the Main Preview URL serves. */
  isStandaloneMain: boolean;
  /** Main Preview is pinned elsewhere and already shown in its own row. */
  hasTaskMainPreview: boolean;
  ttlMinutes: number;
  nowMs: number;
  copier: OriginCopier;
}

/** Status, origin, branch, and time remaining of the project's standalone preview, or its idle state. */
export function ProjectPreviewSummary({
  preview,
  mainUrl,
  isStandaloneMain,
  hasTaskMainPreview,
  ttlMinutes,
  nowMs,
  copier,
}: ProjectPreviewSummaryProps) {
  if (!preview) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">Preview</Badge>
        {!hasTaskMainPreview && mainUrl && (
          <PreviewOrigin url={mainUrl} copyLabel="Copy Main Preview origin" copier={copier} />
        )}
        <span className="text-xs text-muted-foreground">
          {hasTaskMainPreview ? `Start a separate branch preview · ${ttlMinutes}m TTL` : `Idle · ${ttlMinutes}m TTL`}
        </span>
      </div>
    );
  }

  const isActive = preview.status === "RUNNING" || preview.status === "STARTING";
  const showOwnUrl = isActive && !(isStandaloneMain && mainUrl);
  const originUrl = showOwnUrl ? preview.url : mainUrl;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <PreviewStatusBadge status={preview.status} />
      {isStandaloneMain && (
        <Badge variant="info" className="gap-1">
          <Pin className="h-3 w-3" aria-hidden />
          Main
        </Badge>
      )}
      {originUrl && (
        <PreviewOrigin
          url={originUrl}
          copyLabel={showOwnUrl ? "Copy preview origin" : "Copy Main Preview origin"}
          copier={copier}
          wrap={showOwnUrl}
        />
      )}
      <span className="text-xs text-muted-foreground">
        branch <code className="font-mono text-foreground">{preview.branchName}</code>
        {isActive && ` · port ${preview.targetPort}`}
      </span>
      {preview.status === "RUNNING" && <PreviewTimeRemaining expiresAt={preview.expiresAt} nowMs={nowMs} />}
    </div>
  );
}
