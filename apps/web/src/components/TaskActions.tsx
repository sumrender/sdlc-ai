import { useState, type ReactNode } from "react";
import { CircleStop, GitBranch, Pause, Play, RotateCcw, Trash2, Undo2 } from "lucide-react";
import { availableActions, type ProjectConfigV3, type TaskDetail } from "@sdlc-ai/shared";
import { ConfirmDialog, type ConfirmRequest } from "~/components/ConfirmDialog";
import { DeleteTaskDialog } from "~/components/DeleteTaskDialog";
import { Button } from "~/components/ui/button";
import {
  useRetryTaskMutation,
  useRetryWithNewBranchTaskMutation,
  useSendBackTaskMutation,
  useStartTaskMutation,
  useStopTaskMutation,
} from "~/lib/task-actions-query";
import { resolveStageName } from "~/lib/task-detail";
import { usePauseTaskMutation, useResumeTaskMutation } from "~/lib/task-query";

export interface TaskActionsProps {
  task: TaskDetail;
  projectConfig?: ProjectConfigV3 | null;
}

/**
 * Detail-page actions: Start a TODO/READY task, Retry after a failure, Retry with new branch,
 * Send back to Development, Stop while a run is live, and Delete at any time.
 */
export function TaskActions({ task, projectConfig }: TaskActionsProps) {
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);

  const start = useStartTaskMutation(task.id);
  const retry = useRetryTaskMutation(task.id);
  const retryNewBranch = useRetryWithNewBranchTaskMutation(task.id);
  const sendBack = useSendBackTaskMutation(task.id);
  const pause = usePauseTaskMutation(task.id);
  const resume = useResumeTaskMutation(task.id);
  const stop = useStopTaskMutation(task.id);

  const effectiveConfig = task.configSnapshot ?? projectConfig ?? null;
  const actions = availableActions(task, { ...task, configSnapshot: effectiveConfig });
  const stageName = resolveStageName(task.stageId, task.stageKind, effectiveConfig);
  const canStart = task.stageKind === "TODO" && task.status === "READY";

  const handleCloseConfirm = () => {
    setConfirmRequest(null);
    stop.reset();
    retryNewBranch.reset();
  };

  if (
    !canStart &&
    !actions.retry.allowed &&
    !actions.retryWithNewBranch.allowed &&
    !actions.sendBack.allowed &&
    !actions.pause.allowed &&
    !actions.resume.allowed &&
    !actions.stop.allowed
  ) {
    return (
      <TaskActionsWithDelete
        task={task}
        deleteOpen={deleteOpen}
        setDeleteOpen={setDeleteOpen}
        confirmRequest={confirmRequest}
        onCloseConfirm={handleCloseConfirm}
        others={null}
      />
    );
  }

  const error =
    start.error ?? retry.error ?? retryNewBranch.error ?? sendBack.error ?? pause.error ?? resume.error ?? stop.error;
  const busy =
    start.isPending ||
    retry.isPending ||
    retryNewBranch.isPending ||
    sendBack.isPending ||
    pause.isPending ||
    resume.isPending ||
    stop.isPending;

  return (
    <TaskActionsWithDelete
      task={task}
      deleteOpen={deleteOpen}
      setDeleteOpen={setDeleteOpen}
      confirmRequest={confirmRequest}
      onCloseConfirm={handleCloseConfirm}
      others={
        <div className="flex flex-wrap items-center gap-2">
          {canStart && (
            <Button
              size="sm"
              onClick={() => start.mutate()}
              disabled={busy}
              title="Start this task and enter the pipeline"
              data-testid="start-task-btn"
            >
              <Play /> {start.isPending ? "Starting…" : "Start Task"}
            </Button>
          )}
          {actions.pause.allowed && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => pause.mutate({})}
              disabled={busy}
              title="Pause active LLM agent run(s)"
            >
              <Pause /> {pause.isPending ? "Pausing…" : "Pause"}
            </Button>
          )}
          {actions.resume.allowed && (
            <Button
              size="sm"
              onClick={() => resume.mutate({})}
              disabled={busy}
              title="Resume paused LLM agent run(s)"
            >
              <Play /> {resume.isPending ? "Resuming…" : "Resume"}
            </Button>
          )}
          {actions.stop.allowed && (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                setConfirmRequest({
                  title: "Stop this task?",
                  description:
                    "Stopping terminates the active agent or sandbox run and parks the task as failed. You can retry it later.",
                  confirmLabel: "Stop task",
                  pendingLabel: "Stopping…",
                  destructive: true,
                  run: () => stop.mutateAsync(),
                })
              }
              disabled={busy}
              title="Cancel live runs and park the task as failed"
            >
              <CircleStop /> {stop.isPending ? "Stopping…" : "Stop"}
            </Button>
          )}
          {actions.retry.allowed && (
            <Button size="sm" onClick={() => retry.mutate()} disabled={busy} title={`Re-run ${stageName} from scratch`}>
              <RotateCcw /> {retry.isPending ? "Retrying…" : task.stageKind === "DEPLOY" ? "Retry (re-poll)" : "Retry"}
            </Button>
          )}
          {actions.retryWithNewBranch.allowed && (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                setConfirmRequest({
                  title: "Retry with a new branch?",
                  description: (
                    <>
                      This will abandon{" "}
                      <span className="font-mono text-foreground">{task.branchName ?? "the current branch"}</span>, clear
                      the current branch/PR references, and retry this task on a fresh branch.
                    </>
                  ),
                  confirmLabel: "Retry with new branch",
                  pendingLabel: "Retrying…",
                  destructive: true,
                  run: () => retryNewBranch.mutateAsync(),
                })
              }
              disabled={busy}
              title="Clear branch/PR refs and retry on a fresh branch"
            >
              <GitBranch /> {retryNewBranch.isPending ? "Retrying…" : "Retry with new branch"}
            </Button>
          )}
          {actions.sendBack.allowed && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => sendBack.mutate()}
              disabled={busy}
              title="New Developer run with the failed verification or review as feedback"
            >
              <Undo2 /> {sendBack.isPending ? "Sending back…" : "Send back to Development"}
            </Button>
          )}
          {error && confirmRequest === null && (
            <span role="alert" className="text-xs text-red-600">
              {error.message}
            </span>
          )}
        </div>
      }
    />
  );
}

interface WithDeleteProps {
  task: TaskDetail;
  deleteOpen: boolean;
  setDeleteOpen: (open: boolean) => void;
  confirmRequest: ConfirmRequest | null;
  onCloseConfirm: () => void;
  others: ReactNode | null;
}

function TaskActionsWithDelete({
  task,
  deleteOpen,
  setDeleteOpen,
  confirmRequest,
  onCloseConfirm,
  others,
}: WithDeleteProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {others}
      <Button
        size="sm"
        variant="ghost"
        className="text-red-600 hover:bg-red-50 hover:text-red-700"
        onClick={() => setDeleteOpen(true)}
        title="Delete this task and everything it produced"
      >
        <Trash2 /> Delete
      </Button>
      <DeleteTaskDialog task={task} open={deleteOpen} onOpenChange={setDeleteOpen} key={deleteOpen ? "open" : "closed"} />
      <ConfirmDialog
        request={confirmRequest}
        onClose={onCloseConfirm}
        testId="task-action-confirm-dialog"
      />
    </div>
  );
}
