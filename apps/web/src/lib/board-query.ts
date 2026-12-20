import { useEffect, useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { BoardTask, EventType, SseMessage } from "@sdlc-ai/shared";
import { useApi } from "./api-context";
import { applyEventToTasks } from "./board";
import { connectEventStream, probeWith, type EventStreamStatus } from "./event-stream";
import {
  allTasksQueryKey,
  projectPreviewQueryKey,
  projectSettingsPrefixKey,
  projectsQueryKey,
  tasksQueryKey,
} from "./query-keys";

export { allTasksQueryKey, tasksQueryKey };

export function useTasksQuery(projectId: string | undefined) {
  const { client } = useApi();
  return useQuery({
    queryKey: tasksQueryKey(projectId ?? ""),
    queryFn: () => client.listTasks(projectId!),
    enabled: Boolean(projectId),
  });
}

/** Writes one Task into its project's cached list, adding it when new. */
export function upsertTask(queryClient: QueryClient, task: BoardTask) {
  queryClient.setQueryData<BoardTask[]>(tasksQueryKey(task.projectId), (tasks = []) => {
    const index = tasks.findIndex((t) => t.id === task.id);
    if (index === -1) return [...tasks, task];
    const next = [...tasks];
    next[index] = task;
    return next;
  });
}

const RECONCILE_DELAY_MS = 250;

const PREVIEW_INVALIDATING_EVENTS = new Set<EventType>([
  "PREVIEW_STARTED",
  "PREVIEW_READY",
  "PREVIEW_STOPPED",
  "PREVIEW_FAILED",
  "PREVIEW_EXTENDED",
  "PREVIEW_PROMOTED",
  "PREVIEW_DEMOTED",
]);

const PROJECT_SUMMARY_INVALIDATING_EVENTS = new Set<EventType>([
  "TASK_STAGE_CHANGED",
  "STAGE_ENTERED",
  "STAGE_COMPLETED",
  "STAGE_FAILED",
  "TASK_STATUS_CHANGED",
  "TASK_CREATED",
  "TASK_DELETED",
  "TASK_FAILED",
  ...PREVIEW_INVALIDATING_EVENTS,
]);

/**
 * Subscribes to the SSE endpoint scoped to one Project and applies every
 * persisted Event to that Project's Tasks cache. Events the board cannot
 * apply, and every reconnect, trigger a refetch to reconcile.
 */
export function useBoardEvents(projectId: string): EventStreamStatus {
  const { client, createEventSource } = useApi();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<EventStreamStatus>("connecting");

  useEffect(() => {
    const key = tasksQueryKey(projectId);
    let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
    const reconcile = () => {
      if (reconcileTimer) return;
      reconcileTimer = setTimeout(() => {
        reconcileTimer = null;
        void queryClient.invalidateQueries({ queryKey: key });
      }, RECONCILE_DELAY_MS);
    };

    const onMessage = (message: SseMessage) => {
      if (message.kind !== "event") return;
      if (message.projectId !== projectId) return;
      if (PROJECT_SUMMARY_INVALIDATING_EVENTS.has(message.event.type)) {
        void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
        void queryClient.invalidateQueries({ queryKey: projectSettingsPrefixKey });
      }
      if (PREVIEW_INVALIDATING_EVENTS.has(message.event.type)) {
        void queryClient.invalidateQueries({ queryKey: projectPreviewQueryKey(projectId) });
      }
      const current = queryClient.getQueryData<BoardTask[]>(key);
      if (!current) return reconcile();
      const { tasks, reconcile: stale } = applyEventToTasks(current, message.event);
      queryClient.setQueryData(key, tasks);
      if (stale) reconcile();
    };

    const dispose = connectEventStream(
      client.eventsUrl({ projectId }),
      {
        onMessage,
        onReconnect: () => {
          void queryClient.invalidateQueries({ queryKey: key });
          void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
          void queryClient.invalidateQueries({ queryKey: projectSettingsPrefixKey });
          void queryClient.invalidateQueries({ queryKey: projectPreviewQueryKey(projectId) });
        },
        onStatus: setStatus,
      },
      {
        // EventSource hides the HTTP status, so before each reconnect ask the
        // API whether the stream can still exist: a 401 (expired session; the
        // API client's 401 handler then sends the user to sign in) or a 404
        // (project deleted) ends it instead of reconnecting forever.
        probe: probeWith(() => client.getProjectSettings(projectId)),
        ...(createEventSource ? { createSource: createEventSource } : {}),
      },
    );

    return () => {
      dispose();
      if (reconcileTimer) clearTimeout(reconcileTimer);
    };
  }, [client, createEventSource, projectId, queryClient]);

  return status;
}
