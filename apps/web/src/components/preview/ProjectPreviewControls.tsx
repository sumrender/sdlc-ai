import { ExternalLink, GitBranch, Pin, PinOff, Square, Terminal } from "lucide-react";
import type { TaskPreviewDto } from "@sdlc-ai/shared";
import { Input } from "~/components/ui/input";
import type { ProjectPreviewActions } from "~/lib/settings-query";
import { ExtendPreviewButton, PreviewActionButton, StartPreviewButton } from "./PreviewActionButton";
import { formatPreviewHost } from "./preview-format";

export interface ProjectPreviewControlsProps {
  preview: TaskPreviewDto | null;
  mainUrl: string | null;
  isStandaloneMain: boolean;
  actions: ProjectPreviewActions;
  onOpen: (target: "task" | "main") => void;
  defaultBranch: string;
  archived: boolean;
  branchInput: string;
  onBranchInputChange: (branch: string) => void;
  onStart: () => void;
  logsOpen: boolean;
  onToggleLogs: () => void;
}

/** Open / pin / extend / stop / start controls for the project's standalone preview. */
export function ProjectPreviewControls({
  preview,
  mainUrl,
  isStandaloneMain,
  actions,
  onOpen,
  defaultBranch,
  archived,
  branchInput,
  onBranchInputChange,
  onStart,
  logsOpen,
  onToggleLogs,
}: ProjectPreviewControlsProps) {
  const { busy } = actions;

  const pinToggle = isStandaloneMain ? (
    <PreviewActionButton icon={PinOff} variant="outline" onClick={() => actions.demoteMain.mutate()} disabled={busy}>
      Unpin
    </PreviewActionButton>
  ) : (
    mainUrl && (
      <PreviewActionButton
        icon={Pin}
        pending={preview?.status === "RUNNING" && actions.promote.isPending}
        variant="outline"
        onClick={() => actions.promote.mutate()}
        disabled={busy}
        title={`Pin to ${formatPreviewHost(mainUrl)}`}
      >
        Pin to Main
      </PreviewActionButton>
    )
  );

  const logsToggle = preview ? (
    <PreviewActionButton
      icon={Terminal}
      type="button"
      variant={logsOpen ? "secondary" : "outline"}
      onClick={onToggleLogs}
      aria-expanded={logsOpen}
    >
      Logs
    </PreviewActionButton>
  ) : null;

  const stop = () => {
    if (preview) actions.stop.mutate({ branchName: preview.branchName });
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {preview?.status === "RUNNING" && (
        <>
          <PreviewActionButton
            icon={ExternalLink}
            pending={actions.open.isPending || actions.openMain.isPending}
            onClick={() => onOpen(isStandaloneMain ? "main" : "task")}
            disabled={busy}
          >
            Open Preview
          </PreviewActionButton>
          {pinToggle}
          <ExtendPreviewButton onClick={() => actions.extend.mutate({ minutes: 30 })} disabled={busy} />
          {logsToggle}
          <PreviewActionButton icon={Square} variant="outline" onClick={stop} disabled={busy}>
            Stop
          </PreviewActionButton>
        </>
      )}

      {preview?.status === "STARTING" && (
        <>
          {pinToggle}
          {logsToggle}
          <PreviewActionButton icon={Square} variant="outline" onClick={stop} disabled={busy}>
            Cancel
          </PreviewActionButton>
        </>
      )}

      {(!preview || preview.status === "STOPPED" || preview.status === "FAILED") && (
        <>
          <div className="relative flex items-center">
            <GitBranch
              className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground"
              aria-hidden
            />
            <Input
              aria-label="Preview branch"
              value={branchInput}
              onChange={(e) => onBranchInputChange(e.target.value)}
              placeholder={defaultBranch}
              disabled={busy || archived}
              className="h-8 w-36 pl-7 font-mono text-xs"
            />
          </div>
          <StartPreviewButton
            status={preview?.status}
            variant="outline"
            pending={actions.start.isPending}
            onClick={onStart}
            disabled={busy || archived}
          />
          {logsToggle}
        </>
      )}
    </div>
  );
}
