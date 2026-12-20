import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AnswerQuestionSchema,
  DecideReviewSchema,
  HumanReviewSchema,
  SendReviewBackSchema,
  UpdateReviewSchema,
  type BoardTask,
  type DeleteTaskInput,
  type Finding,
  type HumanReviewDecision,
  type ProjectSummary,
  type TaskDetail,
  type Verdict,
} from "@sdlc-ai/shared";
import { useApi } from "./api-context";
import { upsertTask } from "./board-query";
import {
  allTasksQueryKey,
  artifactTextQueryKey,
  projectSettingsPrefixKey,
  projectsQueryKey,
  taskQueryKey,
  tasksQueryKey,
} from "./query-keys";
import type { parseNewTaskDraft } from "./task-input";
import { setTaskDetail } from "./task-query";

/*
 * Mutations and queries used by the Task detail page and the board dialogs.
 * Each hook keeps the exact cache writes and invalidations its component used
 * to run inline; component-only side effects (closing dialogs, resetting form
 * state, navigation) are passed in as `onSuccess` and run after the cache work.
 */

interface SuccessCallback<TData> {
  onSuccess?: (data: TData) => void;
}

/** Writes a returned TaskDetail into the cache and refreshes the board and project lists. */
function useApplyTaskDetail(onSuccess?: (detail: TaskDetail) => void) {
  const queryClient = useQueryClient();
  return (detail: TaskDetail) => {
    setTaskDetail(queryClient, detail);
    void queryClient.invalidateQueries({ queryKey: tasksQueryKey(detail.projectId) });
    void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
    onSuccess?.(detail);
  };
}

// --- Task actions (TaskActions) -------------------------------------------------

/** Starts a TODO/READY Task from its detail page. */
export function useStartTaskMutation(taskId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.startTask(taskId),
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: taskQueryKey(taskId) });
      void queryClient.invalidateQueries({ queryKey: tasksQueryKey(updated.projectId) });
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
    },
  });
}

export function useRetryTaskMutation(taskId: string) {
  const { client } = useApi();
  const onSuccess = useApplyTaskDetail();
  return useMutation({ mutationFn: () => client.retryTask(taskId), onSuccess });
}

export function useRetryWithNewBranchTaskMutation(taskId: string) {
  const { client } = useApi();
  const onSuccess = useApplyTaskDetail();
  return useMutation({ mutationFn: () => client.retryWithNewBranchTask(taskId), onSuccess });
}

export function useSendBackTaskMutation(taskId: string) {
  const { client } = useApi();
  const onSuccess = useApplyTaskDetail();
  return useMutation({ mutationFn: () => client.sendBackTask(taskId), onSuccess });
}

export function useStopTaskMutation(taskId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  const onSuccess = useApplyTaskDetail();
  return useMutation({
    mutationFn: () => client.stopTask(taskId),
    onSuccess,
    onError: () => void queryClient.invalidateQueries({ queryKey: allTasksQueryKey }),
  });
}

// --- Board (KanbanBoard, NewTaskDialog) ----------------------------------------

/** Starts a Task from its board card. `onError` lets the board surface limit errors. */
export function useStartBoardTaskMutation(options: { onError?: (error: Error) => void } = {}) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (taskId: string) => client.startTask(taskId),
    onSuccess: (task) => {
      upsertTask(queryClient, task);
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
      void queryClient.invalidateQueries({ queryKey: projectSettingsPrefixKey });
    },
    onError: options.onError,
  });
}

export interface CreateTaskVariables {
  force?: boolean;
  startImmediately?: boolean;
}

export interface CreateTaskResult {
  task: BoardTask;
  /** Set when the Task was created but starting it failed. */
  startError?: string;
}

/**
 * Creates a Task and, when asked, starts it straight away. A start failure is
 * returned as `startError` (the Task still exists) rather than thrown.
 */
export function useCreateTaskMutation(options: {
  /** Validates the current form; `force` overrides the form's duplicate-override flag. */
  buildInput: (force?: boolean) => ReturnType<typeof parseNewTaskDraft>;
  /** Runs at the start of every attempt, before validation. */
  onAttempt?: () => void;
  onSuccess?: (result: CreateTaskResult, variables: CreateTaskVariables | undefined) => void;
}) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (opts?: CreateTaskVariables): Promise<CreateTaskResult> => {
      options.onAttempt?.();
      const check = options.buildInput(opts?.force);
      if (!check.success) throw new Error(check.error.issues[0]?.message ?? "Title is required");
      const created = await client.createTask(check.data);
      upsertTask(queryClient, created);
      void queryClient.invalidateQueries({ queryKey: tasksQueryKey(created.projectId) });
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
      if (!opts?.startImmediately) {
        return { task: created };
      }
      try {
        const started = await client.startTask(created.id);
        upsertTask(queryClient, started);
        void queryClient.invalidateQueries({ queryKey: tasksQueryKey(created.projectId) });
        void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
        void queryClient.invalidateQueries({ queryKey: projectSettingsPrefixKey });
        return { task: started };
      } catch (err) {
        void queryClient.invalidateQueries({ queryKey: tasksQueryKey(created.projectId) });
        void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
        void queryClient.invalidateQueries({ queryKey: projectSettingsPrefixKey });
        const message = err instanceof Error ? err.message : "Could not start task";
        return { task: created, startError: message };
      }
    },
    onSuccess: options.onSuccess,
  });
}

/**
 * Deletes a Task and drops its caches. `onSuccess` receives the owning
 * project's slug when it is in the projects cache, so the caller can navigate.
 */
export function useDeleteTaskMutation(
  task: Pick<BoardTask, "id" | "projectId">,
  options: { onSuccess?: (ownerSlug: string | undefined) => void } = {},
) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: DeleteTaskInput) => client.deleteTask(task.id, input),
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: taskQueryKey(task.id) });
      void queryClient.invalidateQueries({ queryKey: tasksQueryKey(task.projectId) });
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
      const projects = queryClient.getQueryData<ProjectSummary[]>(projectsQueryKey);
      options.onSuccess?.(projects?.find((p) => p.id === task.projectId)?.slug);
    },
  });
}

// --- Questions, approvals and reviews -------------------------------------------

/** Answers an agent's question with the given text (validated with AnswerQuestionSchema). */
export function useAnswerQuestionMutation(
  taskId: string,
  questionId: string,
  options: SuccessCallback<BoardTask> = {},
) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (answer: string) => {
      const parsed = AnswerQuestionSchema.safeParse({ answer });
      if (!parsed.success) throw new Error("Answer is required");
      return client.answerQuestion(taskId, questionId, parsed.data);
    },
    onSuccess: (updated) => {
      upsertTask(queryClient, updated);
      void queryClient.invalidateQueries({ queryKey: taskQueryKey(taskId) });
      options.onSuccess?.(updated);
    },
  });
}

/** Approves or requests changes on a pending Approval; `feedback` is required to reject. */
export function useDecideApprovalMutation(
  taskId: string,
  approvalId: string,
  options: SuccessCallback<TaskDetail> & { feedback: string },
) {
  const { client } = useApi();
  const onSuccess = useApplyTaskDetail(options.onSuccess);
  return useMutation({
    mutationFn: (decision: "APPROVED" | "REJECTED") => {
      if (decision === "APPROVED") {
        return client.decideApproval(taskId, approvalId, { decision: "APPROVED" });
      }
      const rejectInput = HumanReviewSchema.safeParse({ decision: "REJECTED", feedback: options.feedback });
      if (!rejectInput.success) throw new Error("Feedback is required to request changes.");
      return client.decideApproval(taskId, approvalId, rejectInput.data);
    },
    onSuccess,
  });
}

function requireReviewId(reviewId: string | undefined): string {
  if (!reviewId) throw new Error("No review to update");
  return reviewId;
}

/** Accept / dismiss / edit / send back one Reviewer's review. */
export function useReviewMutations(
  taskId: string,
  reviewId: string | undefined,
  options: SuccessCallback<TaskDetail> = {},
) {
  const { client } = useApi();
  const onSuccess = useApplyTaskDetail(options.onSuccess);
  const decide = useMutation({
    mutationFn: (input: { decision: HumanReviewDecision; comment: string }) => {
      const parsed = DecideReviewSchema.safeParse(input);
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid review decision");
      return client.decideReview(taskId, requireReviewId(reviewId), parsed.data);
    },
    onSuccess,
  });
  const saveEdit = useMutation({
    mutationFn: (input: { verdict: Verdict; findings: Finding[] }) => {
      const parsed = UpdateReviewSchema.safeParse(input);
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid review edit");
      return client.updateReview(taskId, requireReviewId(reviewId), parsed.data);
    },
    onSuccess,
  });
  const sendBack = useMutation({
    mutationFn: (input: { comment: string; verdict: Verdict; findings: Finding[] }) => {
      const parsed = SendReviewBackSchema.safeParse(input);
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid send-back input");
      return client.sendReviewBack(taskId, requireReviewId(reviewId), parsed.data);
    },
    onSuccess,
  });
  return { decide, saveEdit, sendBack };
}

// --- Artifacts -------------------------------------------------------------------

/** Full text of a LOG Artifact; cached forever since artifacts are immutable. */
export function useArtifactText(taskId: string, artifactId: string | undefined) {
  const { client } = useApi();
  return useQuery({
    queryKey: artifactTextQueryKey(taskId, artifactId),
    queryFn: () => client.fetchArtifactText(taskId, requireArtifactId(artifactId)),
    enabled: artifactId !== undefined,
    staleTime: Infinity,
  });
}

function requireArtifactId(artifactId: string | undefined): string {
  if (!artifactId) throw new Error("No artifact selected");
  return artifactId;
}
