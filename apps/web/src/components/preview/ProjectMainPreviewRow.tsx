import { Link } from "@tanstack/react-router";
import { ExternalLink, Pin, PinOff, Play } from "lucide-react";
import type { ProjectMainPreview } from "@sdlc-ai/shared";
import { Badge } from "~/components/ui/badge";
import type { ProjectPreviewActions } from "~/lib/settings-query";
import { PreviewActionButton } from "./PreviewActionButton";
import { PreviewOrigin, type OriginCopier } from "./PreviewOrigin";

export interface ProjectMainPreviewRowProps {
  mainUrl: string;
  pinnedPreview: NonNullable<ProjectMainPreview["preview"]>;
  taskTitle: string | null | undefined;
  actions: ProjectPreviewActions;
  copier: OriginCopier;
  onOpen: () => void;
  /** Offers the "Branch preview" toggle; hidden once a standalone preview exists. */
  showLauncherToggle: boolean;
  launcherOpen: boolean;
  onToggleLauncher: () => void;
}

/** Project Main Preview currently pinned to a Task (or another branch), with open and unpin controls. */
export function ProjectMainPreviewRow({
  mainUrl,
  pinnedPreview,
  taskTitle,
  actions,
  copier,
  onOpen,
  showLauncherToggle,
  launcherOpen,
  onToggleLauncher,
}: ProjectMainPreviewRowProps) {
  return (
    <div
      data-testid="project-main-preview-bar"
      className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="info" className="gap-1">
          <Pin className="h-3 w-3" aria-hidden />
          Main Preview
        </Badge>
        <PreviewOrigin url={mainUrl} copyLabel="Copy Main Preview origin" copier={copier} wrap />
        <span className="text-xs text-muted-foreground">
          pinned to{" "}
          {pinnedPreview.taskId ? (
            <Link
              to="/tasks/$id"
              params={{ id: pinnedPreview.taskId }}
              className="font-medium text-foreground underline-offset-2 hover:underline"
            >
              {taskTitle ?? pinnedPreview.branchName}
            </Link>
          ) : (
            <span className="font-medium text-foreground">branch {pinnedPreview.branchName}</span>
          )}
          {pinnedPreview.status === "STARTING" ? " (starting…)" : ""}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {pinnedPreview.status === "RUNNING" && (
          <PreviewActionButton
            icon={ExternalLink}
            pending={actions.openMain.isPending}
            onClick={onOpen}
            disabled={actions.busy}
          >
            Open Main
          </PreviewActionButton>
        )}
        <PreviewActionButton
          icon={PinOff}
          variant="outline"
          onClick={() => actions.demoteMain.mutate()}
          disabled={actions.busy}
        >
          Unpin
        </PreviewActionButton>
        {showLauncherToggle && (
          <PreviewActionButton
            icon={Play}
            type="button"
            variant={launcherOpen ? "secondary" : "outline"}
            onClick={onToggleLauncher}
            aria-expanded={launcherOpen}
          >
            Branch preview
          </PreviewActionButton>
        )}
      </div>
    </div>
  );
}
