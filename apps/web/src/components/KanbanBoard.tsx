import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { LayoutGroup } from "motion/react";
import { MAX_CONCURRENT_TASKS_ERROR_CODE, type BoardTask } from "@sdlc-ai/shared";
import { boardStartAvailability, groupTasksIntoColumns } from "~/lib/board";
import { upsertTask, useBoardEvents, useTasksQuery } from "~/lib/board-query";
import { useApi } from "~/lib/api-context";
import { ApiRequestError } from "~/lib/api";
import { projectsQueryKey, useProjectSettings } from "~/lib/settings-query";
import { KanbanColumn } from "./KanbanColumn";
import { TaskCard } from "./TaskCard";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog";

export interface KanbanBoardProps {
  projectId: string;
  projectSlug: string;
  /** Called when any card is clicked; opens the Task detail page. */
  onOpenTask: (task: BoardTask) => void;
}

export function KanbanBoard({ projectId, projectSlug, onOpenTask }: KanbanBoardProps) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const tasksQuery = useTasksQuery(projectId);
  const settingsQuery = useProjectSettings(projectId);
  const streamStatus = useBoardEvents(projectId);
  const [blockedAlert, setBlockedAlert] = useState<{ title: string; description: string } | null>(null);

  const openLimitAlert = (reason: string) =>
    setBlockedAlert({ title: "Max task limit reached", description: reason });
  const openBlockedAlert = (reason: string, projectArchived: boolean) =>
    setBlockedAlert({
      title: projectArchived ? "Project is archived" : "Cannot start task",
      description: reason,
    });

  const start = useMutation({
    mutationFn: (taskId: string) => client.startTask(taskId),
    onSuccess: (task) => {
      upsertTask(queryClient, task);
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
    },
    onError: (error) => {
      if (error instanceof ApiRequestError && error.code === MAX_CONCURRENT_TASKS_ERROR_CODE) {
        openLimitAlert(error.message);
      }
    },
  });

  if (tasksQuery.isPending || settingsQuery.isPending) {
    return <p className="p-6 text-sm text-muted-foreground">Loading Tasks…</p>;
  }
  if (tasksQuery.isError) {
    return (
      <p role="alert" className="p-6 text-sm text-red-700">
        Could not load Tasks: {tasksQuery.error.message}
      </p>
    );
  }
  if (settingsQuery.isError) {
    return (
      <p role="alert" className="p-6 text-sm text-red-700">
        Could not load project pipeline: {settingsQuery.error.message}
      </p>
    );
  }

  const tasks = tasksQuery.data;
  const projectConfig = settingsQuery.data.project.config;
  const projectArchived = settingsQuery.data.project.archivedAt !== null;
  const limit = settingsQuery.data.maxConcurrentTasks;
  const columns = groupTasksIntoColumns(projectConfig, tasks);

  return (
    <div className="flex flex-col gap-3">
      {(streamStatus === "reconnecting" ||
        streamStatus === "closed" ||
        (start.error && !(start.error instanceof ApiRequestError && start.error.code === MAX_CONCURRENT_TASKS_ERROR_CODE))) && (
        <div role="status" className="flex flex-wrap gap-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[13px]">
          {streamStatus === "reconnecting" && <span className="text-amber-800">Live updates disconnected. Reconnecting…</span>}
          {streamStatus === "closed" && (
            <span className="text-amber-800">Live updates stopped. Reload the page to reconnect.</span>
          )}
          {start.error && !(start.error instanceof ApiRequestError && start.error.code === MAX_CONCURRENT_TASKS_ERROR_CODE) && (
            <span className="text-red-700">Start refused: {start.error.message}</span>
          )}
        </div>
      )}

      <AlertDialog open={blockedAlert !== null} onOpenChange={(open) => !open && setBlockedAlert(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{blockedAlert?.title}</AlertDialogTitle>
            <AlertDialogDescription>{blockedAlert?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Close</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setBlockedAlert(null);
                void navigate({ to: "/projects/$slug/settings", params: { slug: projectSlug } });
              }}
            >
              Go to Settings
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <LayoutGroup>
        <div className="flex min-w-max gap-3 p-4 lg:p-5">
          {columns.map((column) => (
            <KanbanColumn
              key={column.id}
              id={column.id}
              name={column.name}
              kind={column.kind}
              archived={column.archived}
              count={column.tasks.length}
            >
              {column.tasks.length === 0 ? (
                <p className="rounded-md border border-dashed border-border px-2 py-4 text-center text-[11px] text-muted-foreground">
                  No tasks
                </p>
              ) : (
                column.tasks.map((task) => (
                  <TaskCard
                    key={task.id}
                    task={task}
                    start={
                      task.stageKind === "TODO"
                        ? {
                            availability: boardStartAvailability(tasks, task, limit, { projectArchived }),
                            onStart: () => start.mutate(task.id),
                            onBlocked: (reason) => openBlockedAlert(reason, projectArchived),
                            pending: start.isPending && start.variables === task.id,
                          }
                        : undefined
                    }
                    onOpen={() => onOpenTask(task)}
                  />
                ))
              )}
            </KanbanColumn>
          ))}
        </div>
      </LayoutGroup>
    </div>
  );
}
