import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  AgentRunDto,
  CreatePreviewSessionInput,
  ExtendPreviewInput,
  PauseTaskInput,
  ResumeTaskInput,
  SseMessage,
  StartPreviewInput,
  SteerTaskInput,
  TaskDetail,
  TokenUsage,
} from "@sdlc-ai/shared";
import { useApi } from "./api-context";
import { connectEventStream, probeWith, type EventStreamStatus } from "./event-stream";
import { projectSettingsPrefixKey, projectsQueryKey, taskQueryKey, tasksQueryKey } from "./query-keys";
import { appendActivity, applyEventToDetail, upsertChatItem, type ActivityLine } from "./task-detail";

export { taskQueryKey };

export function mergeMonotonicRunUsage(
  prev: AgentRunDto,
  next: Pick<
    TokenUsage,
    "inputTokens" | "outputTokens" | "reasoningTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costUsd" | "pricingTier"
  >,
): AgentRunDto {
  const inputTokens = Math.max(prev.inputTokens, next.inputTokens);
  const outputTokens = Math.max(prev.outputTokens, next.outputTokens);
  const reasoningTokens = Math.max(prev.reasoningTokens, next.reasoningTokens);
  const cacheReadTokens = Math.max(prev.cacheReadTokens, next.cacheReadTokens);
  const cacheWriteTokens = Math.max(prev.cacheWriteTokens, next.cacheWriteTokens);
  const pricingTier = next.pricingTier ?? prev.pricingTier;

  let costUsd: number | null;
  if (pricingTier === "free") {
    costUsd = 0;
  } else if (pricingTier === "go") {
    costUsd = null;
  } else if (next.costUsd !== null && prev.costUsd !== null) {
    costUsd = Math.max(prev.costUsd, next.costUsd);
  } else {
    costUsd = next.costUsd ?? prev.costUsd;
  }

  return {
    ...prev,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    pricingTier,
  };
}

export function mergeMonotonicTaskDetail(prev: TaskDetail | undefined, next: TaskDetail): TaskDetail {
  if (!prev || prev.id !== next.id) return next;
  const prevById = new Map(prev.agentRuns.map((r) => [r.id, r]));
  return {
    ...next,
    agentRuns: next.agentRuns.map((run) => {
      const prior = prevById.get(run.id);
      if (!prior) return run;
      const merged = mergeMonotonicRunUsage(prior, run);
      return {
        ...run,
        inputTokens: merged.inputTokens,
        outputTokens: merged.outputTokens,
        reasoningTokens: merged.reasoningTokens,
        cacheReadTokens: merged.cacheReadTokens,
        cacheWriteTokens: merged.cacheWriteTokens,
        costUsd: merged.costUsd,
        pricingTier: merged.pricingTier,
      };
    }),
  };
}

export function useTaskQuery(taskId: string | undefined) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: taskQueryKey(taskId ?? ""),
    queryFn: async () => {
      const id = taskId!;
      const fresh = await client.getTask(id);
      const cached = queryClient.getQueryData<TaskDetail>(taskQueryKey(id));
      return mergeMonotonicTaskDetail(cached, fresh);
    },
    enabled: Boolean(taskId),
  });
}

export function setTaskDetail(queryClient: QueryClient, detail: TaskDetail) {
  queryClient.setQueryData<TaskDetail>(taskQueryKey(detail.id), (prev) => mergeMonotonicTaskDetail(prev, detail));
}

export function usePauseTaskMutation(taskId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PauseTaskInput = {}) => client.pauseTask(taskId, input),
    onSuccess: (detail) => {
      setTaskDetail(queryClient, detail);
      void queryClient.invalidateQueries({ queryKey: tasksQueryKey(detail.projectId) });
    },
  });
}

export function useResumeTaskMutation(taskId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ResumeTaskInput = {}) => client.resumeTask(taskId, input),
    onSuccess: (detail) => {
      setTaskDetail(queryClient, detail);
      void queryClient.invalidateQueries({ queryKey: tasksQueryKey(detail.projectId) });
    },
  });
}

export function useSteerTaskMutation(taskId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SteerTaskInput) => client.steerTask(taskId, input),
    onSuccess: (detail) => {
      setTaskDetail(queryClient, detail);
      void queryClient.invalidateQueries({ queryKey: tasksQueryKey(detail.projectId) });
    },
  });
}

export function useStartPreviewMutation(taskId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: StartPreviewInput = {}) => client.startTaskPreview(taskId, input),
    onSuccess: (preview) => {
      queryClient.setQueryData<TaskDetail>(taskQueryKey(taskId), (prev) =>
        prev ? { ...prev, preview } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: taskQueryKey(taskId) });
    },
  });
}

export function useStopPreviewMutation(taskId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.stopTaskPreview(taskId),
    onSuccess: (preview) => {
      queryClient.setQueryData<TaskDetail>(taskQueryKey(taskId), (prev) =>
        prev ? { ...prev, preview } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: taskQueryKey(taskId) });
    },
  });
}

export function useExtendPreviewMutation(taskId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: Partial<ExtendPreviewInput> = {}) =>
      client.extendTaskPreview(taskId, { minutes: input.minutes ?? 30 }),
    onSuccess: (preview) => {
      queryClient.setQueryData<TaskDetail>(taskQueryKey(taskId), (prev) =>
        prev ? { ...prev, preview } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: taskQueryKey(taskId) });
    },
  });
}

export function useOpenPreviewMutation(taskId: string) {
  const { client } = useApi();
  return useMutation({
    mutationFn: (input: CreatePreviewSessionInput = { target: "task" }) =>
      client.createTaskPreviewSession(taskId, input),
  });
}

export function usePromotePreviewMutation(taskId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.promoteTaskPreview(taskId),
    onSuccess: (preview) => {
      queryClient.setQueryData<TaskDetail>(taskQueryKey(taskId), (prev) =>
        prev ? { ...prev, preview } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: taskQueryKey(taskId) });
      void queryClient.invalidateQueries({ queryKey: projectSettingsPrefixKey });
    },
  });
}

export function useDemotePreviewMutation(taskId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.demoteTaskPreview(taskId),
    onSuccess: (preview) => {
      queryClient.setQueryData<TaskDetail>(taskQueryKey(taskId), (prev) =>
        prev ? { ...prev, preview } : prev,
      );
      void queryClient.invalidateQueries({ queryKey: taskQueryKey(taskId) });
      void queryClient.invalidateQueries({ queryKey: projectSettingsPrefixKey });
    },
  });
}

const RECONCILE_DELAY_MS = 250;

export interface TaskLive {
  streamStatus: EventStreamStatus;
  /** Ephemeral AGENT_OUTPUT lines received while this page has been open. */
  activity: ActivityLine[];
}

/**
 * Subscribes to the SSE endpoint scoped to one Task. Persisted Events are
 * applied to the cached TaskDetail (and a refetch reconciles anything the
 * payload cannot rebuild); AGENT_OUTPUT lines are kept in memory for the
 * activity feed, since they are persisted only inside the LOG Artifact.
 */
export function useTaskLive(taskId: string, options: { enabled?: boolean } = {}): TaskLive {
  const enabled = options.enabled ?? true;
  const { client, createEventSource } = useApi();
  const queryClient = useQueryClient();
  const [streamStatus, setStreamStatus] = useState<EventStreamStatus>("connecting");
  const [activity, setActivity] = useState<ActivityLine[]>([]);

  useEffect(() => {
    setActivity([]);
    // No subscription for a Task that does not exist (404) or has not loaded.
    if (!enabled) {
      setStreamStatus("closed");
      return;
    }
    setStreamStatus("connecting");
    const key = taskQueryKey(taskId);
    let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
    const reconcile = () => {
      if (reconcileTimer) return;
      reconcileTimer = setTimeout(() => {
        reconcileTimer = null;
        void queryClient.invalidateQueries({ queryKey: key });
      }, RECONCILE_DELAY_MS);
    };

    const onMessage = (message: SseMessage) => {
      if (message.kind === "agent_output") {
        if (message.taskId === taskId) setActivity((lines) => appendActivity(lines, message));
        return;
      }
      if (message.kind === "agent_usage") {
        if (message.taskId !== taskId) return;
        queryClient.setQueryData<TaskDetail>(key, (current) => {
          if (!current) return current;
          return {
            ...current,
            agentRuns: current.agentRuns.map((run) =>
              run.id === message.agentRunId ? mergeMonotonicRunUsage(run, message.usage) : run,
            ),
          };
        });
        return;
      }
      if (message.kind === "agent_chat") {
        if (message.taskId !== taskId) return;
        queryClient.setQueryData<TaskDetail>(key, (current) => {
          if (!current) return current;
          return {
            ...current,
            chatItems: upsertChatItem(current.chatItems, message.item),
          };
        });
        if (message.truncated) reconcile();
        return;
      }
      if (message.event.taskId !== taskId) return;
      if (message.event.type === "TASK_DELETED") {
        queryClient.removeQueries({ queryKey: key });
        void queryClient.invalidateQueries({ queryKey: tasksQueryKey(message.projectId) });
        void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
        void queryClient.invalidateQueries({ queryKey: projectSettingsPrefixKey });
        return;
      }
      if (
        message.event.type === "TASK_STAGE_CHANGED" ||
        message.event.type === "STAGE_ENTERED" ||
        message.event.type === "TASK_STATUS_CHANGED" ||
        message.event.type === "TASK_FAILED"
      ) {
        void queryClient.invalidateQueries({ queryKey: tasksQueryKey(message.projectId) });
        void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
        void queryClient.invalidateQueries({ queryKey: projectSettingsPrefixKey });
      } else if (
        message.event.type === "PREVIEW_PROMOTED" ||
        message.event.type === "PREVIEW_DEMOTED" ||
        message.event.type === "PREVIEW_READY" ||
        message.event.type === "PREVIEW_STOPPED" ||
        message.event.type === "PREVIEW_FAILED" ||
        message.event.type === "PREVIEW_EXTENDED"
      ) {
        void queryClient.invalidateQueries({ queryKey: projectSettingsPrefixKey });
      }
      const current = queryClient.getQueryData<TaskDetail>(key);
      if (!current) return reconcile();
      const { detail, reconcile: stale } = applyEventToDetail(current, message.event);
      queryClient.setQueryData(key, detail);
      if (stale) reconcile();
    };

    const dispose = connectEventStream(
      client.eventsUrl({ taskId }),
      {
        onMessage,
        onReconnect: () => {
          void queryClient.invalidateQueries({ queryKey: key });
          void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
          void queryClient.invalidateQueries({ queryKey: projectSettingsPrefixKey });
        },
        onStatus: setStreamStatus,
      },
      {
        // EventSource hides the HTTP status, so ask the API why the stream
        // dropped: a 401 (expired session) or 404 (deleted Task) ends it.
        probe: probeWith(async () => {
          try {
            await client.getTask(taskId);
          } catch (err) {
            // Let the page show the real state (deleted / signed out) too.
            void queryClient.invalidateQueries({ queryKey: key });
            throw err;
          }
        }),
        ...(createEventSource ? { createSource: createEventSource } : {}),
      },
    );

    return () => {
      dispose();
      if (reconcileTimer) clearTimeout(reconcileTimer);
    };
  }, [client, createEventSource, enabled, queryClient, taskId]);

  return { streamStatus, activity };
}

/** Every preview mutation for a Task, with combined busy and error state. */
export function useTaskPreviewActions(taskId: string) {
  const start = useStartPreviewMutation(taskId);
  const stop = useStopPreviewMutation(taskId);
  const extend = useExtendPreviewMutation(taskId);
  const open = useOpenPreviewMutation(taskId);
  const promote = usePromotePreviewMutation(taskId);
  const demote = useDemotePreviewMutation(taskId);

  return {
    start,
    stop,
    extend,
    open,
    promote,
    demote,
    busy: [start, stop, extend, open, promote, demote].some((m) => m.isPending),
    /** First mutation error in the order above, if any. */
    error: start.error ??
      stop.error ??
      extend.error ??
      open.error ??
      promote.error ??
      demote.error,
  };
}

export type TaskPreviewActions = ReturnType<typeof useTaskPreviewActions>;
