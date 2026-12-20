import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { LayoutGroup } from "motion/react";
import {
  AlertTriangle,
  MessageCircleQuestion,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { MAX_CONCURRENT_TASKS_ERROR_CODE, type BoardTask, type ProjectSettings } from "@sdlc-ai/shared";
import { boardStartAvailability, groupTasksIntoColumns } from "~/lib/board";
import { upsertTask, useBoardEvents, useTasksQuery } from "~/lib/board-query";
import type { EventStreamStatus } from "~/lib/event-stream";
import { useApi } from "~/lib/api-context";
import { ApiRequestError } from "~/lib/api";
import { projectsQueryKey, useProjectSettings } from "~/lib/settings-query";
import { cn } from "~/lib/utils";
import { KanbanColumn } from "./KanbanColumn";
import { TaskCard } from "./TaskCard";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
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

type BoardFilter = "all" | "needs-action" | "running" | "failed";

const DONE_COLLAPSE_LIMIT = 10;

export interface KanbanBoardProps {
  projectId: string;
  projectSlug: string;
  /** Pre-loaded project settings from the parent route to avoid a duplicate GET /settings fetch. */
  projectSettings?: ProjectSettings;
  /** Optional click observer when a card is opened (TaskCard navigates natively via Link). */
  onOpenTask?: (task: BoardTask) => void;
  /** Optional handler for the compact "+ Add task" button in the TODO column header. */
  onAddTask?: () => void;
  /** Optional callback to report SSE connection status up to the page header. */
  onStreamStatusChange?: (status: EventStreamStatus) => void;
}

export function KanbanBoard({
  projectId,
  projectSlug,
  projectSettings,
  onOpenTask,
  onAddTask,
  onStreamStatusChange,
}: KanbanBoardProps) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const tasksQuery = useTasksQuery(projectId);
  const settingsQuery = useProjectSettings(projectSettings ? undefined : projectId);
  const streamStatus = useBoardEvents(projectId);
  const [blockedAlert, setBlockedAlert] = useState<{
    title: string;
    description: string;
    limitScope?: "project" | "org";
  } | null>(null);
  const [filter, setFilter] = useState<BoardFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [showAllDone, setShowAllDone] = useState(false);

  useEffect(() => {
    onStreamStatusChange?.(streamStatus);
  }, [streamStatus, onStreamStatusChange]);

  useEffect(() => {
    setShowAllDone(false);
  }, [projectId]);

  const openLimitAlert = (reason: string, limitScope?: "project" | "org") =>
    setBlockedAlert({ title: "Max task limit reached", description: reason, limitScope });
  const openBlockedAlert = (reason: string, projectArchived: boolean, limitScope?: "project" | "org") =>
    setBlockedAlert({
      title: projectArchived ? "Project is archived" : "Cannot start task",
      description: reason,
      limitScope,
    });

  const start = useMutation({
    mutationFn: (taskId: string) => client.startTask(taskId),
    onSuccess: (task) => {
      upsertTask(queryClient, task);
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
      void queryClient.invalidateQueries({ queryKey: ["project-settings"] });
    },
    onError: (error) => {
      if (error instanceof ApiRequestError && error.code === MAX_CONCURRENT_TASKS_ERROR_CODE) {
        const limitScope = /organization/i.test(error.message) ? "org" : "project";
        openLimitAlert(error.message, limitScope);
      }
    },
  });

  const clearStartError = () => {
    if (start.error) start.reset();
  };

  const resolvedSettings = projectSettings ?? settingsQuery.data;

  if (tasksQuery.isPending || (!projectSettings && settingsQuery.isPending)) {
    return <p className="p-6 text-sm text-muted-foreground">Loading Tasks…</p>;
  }
  if (tasksQuery.isError) {
    return (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-3 p-6 text-sm text-red-700">
        <span>Could not load Tasks: {tasksQuery.error.message}</span>
        <Button type="button" size="sm" variant="outline" onClick={() => void tasksQuery.refetch()}>
          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          Retry
        </Button>
      </div>
    );
  }
  if (!resolvedSettings) {
    return (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-3 p-6 text-sm text-red-700">
        <span>
          Could not load project pipeline: {settingsQuery.error?.message ?? "Unknown error"}
        </span>
        <Button type="button" size="sm" variant="outline" onClick={() => void settingsQuery.refetch()}>
          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          Retry
        </Button>
      </div>
    );
  }

  const tasks = tasksQuery.data;
  const projectConfig = resolvedSettings.project.config;
  const projectArchived = resolvedSettings.project.archivedAt !== null;
  const limit = resolvedSettings.maxConcurrentTasks;
  const orgActiveTaskCount = resolvedSettings.orgActiveTaskCount;
  const maxOrgConcurrentTasks = resolvedSettings.maxOrgConcurrentTasks;

  const attentionTasks = tasks.filter((t) => t.status === "WAITING" || t.status === "FAILED");
  const runningCount = tasks.filter((t) => t.status === "RUNNING" || t.status === "PAUSED").length;
  const failedCount = tasks.filter((t) => t.status === "FAILED").length;

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const filteredTasks = tasks.filter((task) => {
    if (filter === "needs-action" && task.status !== "WAITING" && task.status !== "FAILED") return false;
    if (filter === "running" && task.status !== "RUNNING" && task.status !== "PAUSED") return false;
    if (filter === "failed" && task.status !== "FAILED") return false;
    if (normalizedSearch && !task.title.toLowerCase().includes(normalizedSearch)) return false;
    return true;
  });

  const columns = groupTasksIntoColumns(projectConfig, filteredTasks);
  const nonLimitStartError =
    start.error && !(start.error instanceof ApiRequestError && start.error.code === MAX_CONCURRENT_TASKS_ERROR_CODE)
      ? start.error
      : null;

  const filterPills: { id: BoardFilter; label: string; count: number }[] = [
    { id: "all", label: "All", count: tasks.length },
    { id: "needs-action", label: "Needs Action", count: attentionTasks.length },
    { id: "running", label: "Running", count: runningCount },
    { id: "failed", label: "Failed", count: failedCount },
  ];

  return (
    <div className="flex flex-col">
      {(streamStatus === "reconnecting" || streamStatus === "closed" || nonLimitStartError) && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-4 py-2 text-[13px]"
        >
          <div className="flex flex-wrap items-center gap-4">
            {streamStatus === "reconnecting" && (
              <span className="text-amber-800">Live updates disconnected. Reconnecting…</span>
            )}
            {streamStatus === "closed" && (
              <span className="text-amber-800">Live updates stopped. Reload the page to reconnect.</span>
            )}
            {nonLimitStartError && (
              <span className="text-red-700">Start refused: {nonLimitStartError.message}</span>
            )}
          </div>
          {nonLimitStartError && (
            <button
              type="button"
              onClick={() => start.reset()}
              aria-label="Dismiss error"
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-red-700 transition-colors hover:bg-red-100"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          )}
        </div>
      )}

      {attentionTasks.length > 0 && (
        <div
          data-testid="needs-attention-strip"
          className="flex flex-wrap items-center gap-2 border-b border-amber-200/80 bg-amber-50/60 px-4 py-2 text-xs"
        >
          <span className="font-semibold text-amber-900">Needs Your Attention ({attentionTasks.length})</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {attentionTasks.map((task) => {
              const isFailed = task.status === "FAILED";
              return (
                <Link
                  key={task.id}
                  to="/tasks/$id"
                  params={{ id: task.id }}
                  onClick={clearStartError}
                  className={cn(
                    "inline-flex max-w-[260px] items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors",
                    isFailed
                      ? "border-red-200 bg-red-50 text-red-800 hover:bg-red-100"
                      : "border-amber-300 bg-white text-amber-900 hover:bg-amber-100/60",
                  )}
                >
                  {isFailed ? (
                    <AlertTriangle className="h-3 w-3 shrink-0 text-red-600" aria-hidden />
                  ) : task.pendingQuestion ? (
                    <MessageCircleQuestion className="h-3 w-3 shrink-0 text-amber-600" aria-hidden />
                  ) : (
                    <ShieldCheck className="h-3 w-3 shrink-0 text-amber-600" aria-hidden />
                  )}
                  <span className="truncate">{task.title}</span>
                </Link>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div role="group" aria-label="Filter tasks" className="flex flex-wrap items-center gap-1.5">
          {filterPills.map((pill) => {
            const active = filter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  clearStartError();
                  setFilter(pill.id);
                }}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                  active
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-background text-muted-foreground hover:bg-secondary hover:text-foreground",
                )}
              >
                <span>{pill.label}</span>
                <span
                  className={cn(
                    "font-mono text-[10px] tabular-nums",
                    active ? "text-background/80" : "text-muted-foreground",
                  )}
                >
                  {pill.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground" aria-hidden />
          <Input
            type="text"
            aria-label="Filter tasks by title"
            placeholder="Filter by title…"
            value={searchQuery}
            onChange={(e) => {
              clearStartError();
              setSearchQuery(e.target.value);
            }}
            className="h-8 w-48 pl-8 pr-7 text-xs sm:w-56"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => {
                clearStartError();
                setSearchQuery("");
              }}
              aria-label="Clear search"
              className="absolute right-2 inline-flex h-4 w-4 items-center justify-center rounded text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" aria-hidden />
            </button>
          )}
        </div>
      </div>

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
                const isOrgLimit = blockedAlert?.limitScope === "org";
                setBlockedAlert(null);
                if (isOrgLimit) {
                  void navigate({ to: "/settings/org" });
                } else {
                  void navigate({ to: "/projects/$slug/settings", params: { slug: projectSlug } });
                }
              }}
            >
              Go to Settings
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <LayoutGroup>
        <div className="overflow-x-auto">
          <div className="flex min-w-max gap-3 p-4 lg:p-5">
          {columns.map((column) => {
            const isTruncatableDone = column.kind === "DONE" && column.tasks.length > DONE_COLLAPSE_LIMIT;
            const visibleTasks =
              isTruncatableDone && !showAllDone ? column.tasks.slice(0, DONE_COLLAPSE_LIMIT) : column.tasks;

            const todoHeaderAction =
              column.kind === "TODO" && onAddTask && !projectArchived ? (
                <button
                  type="button"
                  onClick={() => {
                    clearStartError();
                    onAddTask();
                  }}
                  className="ml-auto inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                >
                  <Plus className="h-3 w-3" aria-hidden />
                  Add task
                </button>
              ) : undefined;

            return (
              <KanbanColumn
                key={column.id}
                id={column.id}
                name={column.name}
                kind={column.kind}
                archived={column.archived}
                count={column.tasks.length}
                headerAction={todoHeaderAction}
              >
                {column.tasks.length === 0 ? (
                  <p className="rounded-md border border-dashed border-border px-2 py-4 text-center text-[11px] text-muted-foreground">
                    {filter !== "all" || normalizedSearch ? "No matching tasks" : "No tasks"}
                  </p>
                ) : (
                  <>
                    {visibleTasks.map((task) => {
                      const availability =
                        task.stageKind === "TODO"
                          ? boardStartAvailability(tasks, task, limit, {
                              projectArchived,
                              orgActiveTaskCount,
                              maxOrgConcurrentTasks,
                            })
                          : undefined;
                      return (
                        <TaskCard
                          key={task.id}
                          task={task}
                          start={
                            availability
                              ? {
                                  availability,
                                  onStart: () => {
                                    clearStartError();
                                    start.mutate(task.id);
                                  },
                                  onBlocked: (reason) => {
                                    clearStartError();
                                    openBlockedAlert(
                                      reason,
                                      projectArchived,
                                      !availability.allowed ? availability.limitScope : undefined,
                                    );
                                  },
                                  pending: start.isPending && start.variables === task.id,
                                }
                              : undefined
                          }
                          onOpen={() => {
                            clearStartError();
                            onOpenTask?.(task);
                          }}
                        />
                      );
                    })}
                    {isTruncatableDone && (
                      <button
                        type="button"
                        onClick={() => setShowAllDone((v) => !v)}
                        className="mt-1 w-full rounded-lg border border-border bg-secondary/40 px-2 py-1.5 text-center text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                      >
                        {showAllDone ? "Show less" : `Show all (${column.tasks.length})`}
                      </button>
                    )}
                  </>
                )}
              </KanbanColumn>
            );
          })}
          </div>
        </div>
      </LayoutGroup>
    </div>
  );
}
