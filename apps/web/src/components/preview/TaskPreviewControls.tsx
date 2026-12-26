import { ExternalLink, Pin, PinOff, Square } from "lucide-react";
import type { TaskPreviewDto } from "@sdlc-ai/shared";
import type { TaskPreviewActions } from "~/lib/task-query";
import { ExtendPreviewButton, PreviewActionButton, StartPreviewButton } from "./PreviewActionButton";
import { formatPreviewHost } from "./preview-format";

export interface TaskPreviewControlsProps {
  preview: TaskPreviewDto | null | undefined;
  mainUrl: string | null;
  canStart: boolean;
  actions: TaskPreviewActions;
  onOpen: (target: "task" | "main") => void;
}

/** Open / pin / extend / stop / start controls for a Task's preview. */
export function TaskPreviewControls({ preview, mainUrl, canStart, actions, onOpen }: TaskPreviewControlsProps) {
  const { busy } = actions;

  const pinToMain = mainUrl && (
    <PreviewActionButton
      icon={Pin}
      pending={actions.promote.isPending}
      variant="outline"
      onClick={() => actions.promote.mutate()}
      disabled={busy}
      title={`Pin to ${formatPreviewHost(mainUrl)}`}
    >
      Pin to Main
    </PreviewActionButton>
  );

  return (
    <div className="flex flex-wrap items-center gap-2">
      {preview?.status === "RUNNING" && (
        <>
          {preview.isMain && mainUrl ? (
            <>
              <PreviewActionButton
                icon={ExternalLink}
                pending={actions.open.isPending}
                onClick={() => onOpen("main")}
                disabled={busy}
              >
                Open Main
              </PreviewActionButton>
              <PreviewActionButton
                icon={ExternalLink}
                variant="outline"
                onClick={() => onOpen("task")}
                disabled={busy}
              >
                Open Task URL
              </PreviewActionButton>
              <PreviewActionButton
                icon={PinOff}
                variant="outline"
                onClick={() => actions.demote.mutate()}
                disabled={busy}
                title="Unpin from project Main Preview (keeps dynamic task URL running)"
              >
                Unpin Main
              </PreviewActionButton>
            </>
          ) : (
            <>
              <PreviewActionButton
                icon={ExternalLink}
                pending={actions.open.isPending}
                onClick={() => onOpen("task")}
                disabled={busy}
              >
                Open Preview
              </PreviewActionButton>
              {pinToMain}
            </>
          )}
          <ExtendPreviewButton onClick={() => actions.extend.mutate({ minutes: 30 })} disabled={busy} />
          <PreviewActionButton
            icon={Square}
            variant="outline"
            onClick={() => actions.stop.mutate()}
            disabled={busy}
          >
            Stop
          </PreviewActionButton>
        </>
      )}

      {preview?.status === "STARTING" && (
        <>
          {preview.isMain ? (
            <PreviewActionButton
              icon={PinOff}
              variant="outline"
              onClick={() => actions.demote.mutate()}
              disabled={busy}
            >
              Unpin Main
            </PreviewActionButton>
          ) : (
            pinToMain
          )}
          <PreviewActionButton
            icon={Square}
            variant="outline"
            onClick={() => actions.stop.mutate()}
            disabled={busy}
          >
            Cancel
          </PreviewActionButton>
        </>
      )}

      {(!preview || preview.status === "STOPPED" || preview.status === "FAILED") && canStart && (
        <StartPreviewButton
          status={preview?.status}
          variant={preview?.status === "FAILED" ? "outline" : "default"}
          pending={actions.start.isPending}
          onClick={() => actions.start.mutate({})}
          disabled={busy}
        />
      )}
    </div>
  );
}
