import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  BoardTask,
  CreatePreviewSessionInput,
  CreateProjectInputRaw,
  ExtendPreviewInput,
  ProjectSettings,
  ProjectSummary,
  StartProjectPreviewInputRaw,
  StopProjectPreviewInput,
  TestConnectionInput,
  UpdateProjectInputRaw,
  UpdateProjectSettingsInput,
  UpsertSecretInput,
} from "@sdlc-ai/shared";
import { useApi } from "./api-context";
import { forgetLastProject } from "./last-project";
import {
  allTasksQueryKey,
  modelsQueryKey,
  projectGitHubWorkflowsQueryKey,
  projectPreviewQueryKey,
  projectSettingsQueryKey,
  projectsQueryKey,
  taskPrefixKey,
  taskQueryKey,
  tasksQueryKey,
} from "./query-keys";

export { modelsQueryKey, projectPreviewQueryKey, projectSettingsQueryKey, projectsQueryKey };

function resolveProjectSlug(
  queryClient: QueryClient,
  projectId: string,
  projectSlug?: string,
): string | undefined {
  if (projectSlug) return projectSlug;
  const cachedById = queryClient.getQueryData<ProjectSettings>(projectSettingsQueryKey(projectId))?.project.slug;
  if (cachedById) return cachedById;
  const list = queryClient.getQueryData<ProjectSummary[]>(projectsQueryKey);
  return list?.find((p) => p.id === projectId)?.slug;
}

function invalidateProjectSettings(
  queryClient: QueryClient,
  projectId: string,
  projectSlug?: string,
): void {
  const resolvedSlug = resolveProjectSlug(queryClient, projectId, projectSlug);
  void queryClient.invalidateQueries({ queryKey: projectSettingsQueryKey(projectId) });
  if (resolvedSlug && resolvedSlug !== projectId) {
    void queryClient.invalidateQueries({ queryKey: projectSettingsQueryKey(resolvedSlug) });
  }
}

function cacheProjectSettings(
  queryClient: QueryClient,
  settings: ProjectSettings,
  previousKey?: string,
) {
  if (previousKey) queryClient.setQueryData(projectSettingsQueryKey(previousKey), settings);
  queryClient.setQueryData(projectSettingsQueryKey(settings.project.id), settings);
  queryClient.setQueryData(projectSettingsQueryKey(settings.project.slug), settings);
}

/**
 * Removes all React Query cache entries belonging to a deleted project (its settings
 * by both ID and slug, its board task list, and any cached individual task details).
 * Pass `type: "inactive"` while a route observing the project is still mounted so active
 * observers do not immediately re-fetch and hit 404 before navigation unmounts them.
 */
export function cleanupDeletedProjectCaches(
  queryClient: QueryClient,
  projectId: string,
  projectSlug?: string,
  filter: { type?: "active" | "inactive" | "all" } = {},
): void {
  const resolvedSlug =
    projectSlug ?? queryClient.getQueryData<ProjectSettings>(projectSettingsQueryKey(projectId))?.project.slug;
  const cachedTasks = queryClient.getQueryData<BoardTask[]>(tasksQueryKey(projectId));
  if (cachedTasks) {
    for (const task of cachedTasks) {
      queryClient.removeQueries({ queryKey: taskQueryKey(task.id), ...filter });
    }
  }
  queryClient.removeQueries({ queryKey: tasksQueryKey(projectId), ...filter });
  queryClient.removeQueries({ queryKey: projectPreviewQueryKey(projectId), ...filter });
  queryClient.removeQueries({ queryKey: projectSettingsQueryKey(projectId), ...filter });
  if (resolvedSlug) {
    queryClient.removeQueries({ queryKey: projectSettingsQueryKey(resolvedSlug), ...filter });
  }
}

export function useProjectsQuery(options?: { enabled?: boolean }) {
  const { client } = useApi();
  return useQuery({
    queryKey: projectsQueryKey,
    queryFn: () => client.listProjects(),
    enabled: options?.enabled ?? true,
  });
}

/** GET /projects/:projectId: the Project, GitHub connection, Secrets hints, and ProjectConfigV3. */
export function useProjectSettings(projectId: string | undefined) {
  const { client } = useApi();
  return useQuery({
    queryKey: projectSettingsQueryKey(projectId ?? ""),
    queryFn: () => client.getProjectSettings(projectId!),
    enabled: Boolean(projectId),
  });
}

/** GET /projects/:projectId/github-workflows: live repo GitHub Actions workflows and PR triggers. */
export function useProjectGitHubWorkflows(projectId: string | undefined, enabled = true) {
  const { client } = useApi();
  return useQuery({
    queryKey: projectGitHubWorkflowsQueryKey(projectId ?? ""),
    queryFn: () => client.getProjectGitHubWorkflows(projectId!),
    enabled: Boolean(projectId) && enabled,
    staleTime: 60_000,
  });
}

/** POST /projects/test-connection: verify GitHub repo access before saving. */
export function useTestProjectConnection() {
  const { client } = useApi();
  return useMutation({
    mutationFn: (input: TestConnectionInput) => client.testProjectConnection(input),
  });
}

/** POST /projects: create a new DB-backed Project. */
export function useCreateProject() {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateProjectInputRaw) => client.createProject(input),
    onSuccess: (settings) => {
      cacheProjectSettings(queryClient, settings);
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
    },
  });
}

/** PATCH /projects/:projectId: update repository, config, concurrency, or secrets. */
export function useUpdateProject(projectId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateProjectInputRaw) => client.updateProject(projectId, input),
    onSuccess: (settings) => {
      cacheProjectSettings(queryClient, settings, projectId);
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
    },
  });
}

/** POST /projects/:projectId/archive */
export function useArchiveProject(projectId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.archiveProject(projectId),
    onSuccess: (settings) => {
      cacheProjectSettings(queryClient, settings, projectId);
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
    },
  });
}

/** POST /projects/:projectId/restore */
export function useRestoreProject(projectId: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.restoreProject(projectId),
    onSuccess: (settings) => {
      cacheProjectSettings(queryClient, settings, projectId);
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
    },
  });
}

/** DELETE /projects/:projectId: permanently delete a project and its tasks. */
export function useDeleteProject(projectId: string, projectSlug?: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.deleteProject(projectId),
    onSuccess: () => {
      const resolvedSlug =
        projectSlug ?? queryClient.getQueryData<ProjectSettings>(projectSettingsQueryKey(projectId))?.project.slug;

      if (resolvedSlug) forgetLastProject(resolvedSlug);

      queryClient.setQueryData<ProjectSummary[]>(projectsQueryKey, (prev) =>
        prev ? prev.filter((p) => p.id !== projectId && (!resolvedSlug || p.slug !== resolvedSlug)) : prev,
      );

      void queryClient.cancelQueries({ queryKey: projectSettingsQueryKey(projectId) });
      if (resolvedSlug) {
        void queryClient.cancelQueries({ queryKey: projectSettingsQueryKey(resolvedSlug) });
      }
      void queryClient.cancelQueries({ queryKey: tasksQueryKey(projectId) });

      cleanupDeletedProjectCaches(queryClient, projectId, resolvedSlug, { type: "inactive" });
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
    },
  });
}

/** PUT /projects/:projectId/secrets/:name */
export function useUpsertProjectSecret(projectId: string, projectSlug?: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ name, input }: { name: string; input: UpsertSecretInput }) =>
      client.upsertProjectSecret(projectId, name, input),
    onSuccess: () => {
      invalidateProjectSettings(queryClient, projectId, projectSlug);
    },
  });
}

/** DELETE /projects/:projectId/secrets/:name */
export function useDeleteProjectSecret(projectId: string, projectSlug?: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => client.deleteProjectSecret(projectId, name),
    onSuccess: () => {
      invalidateProjectSettings(queryClient, projectId, projectSlug);
    },
  });
}

/** GET /models: list available OpenCode models (optionally scoped to a project). */
export function useAvailableModels(projectId?: string) {
  const { client } = useApi();
  return useQuery({
    queryKey: modelsQueryKey(projectId),
    queryFn: () => client.listModels(projectId),
    staleTime: 5 * 60_000,
  });
}

/** PATCH /projects/:projectId/settings: update concurrency limit and/or agent models. */
export function useUpdateProjectSettings(projectId: string, projectSlug?: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateProjectSettingsInput) => client.updateProjectSettings(projectId, input),
    onSuccess: (settings) => {
      cacheProjectSettings(queryClient, settings, projectSlug ?? projectId);
      invalidateProjectSettings(queryClient, settings.project.id, settings.project.slug);
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
      void queryClient.invalidateQueries({ queryKey: allTasksQueryKey });
    },
  });
}

/** PATCH /projects/:projectId/settings: change the max concurrent Tasks limit. */
export function useUpdateMaxConcurrentTasks(projectId: string, projectSlug?: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (limit: number) => client.updateMaxConcurrentTasks(projectId, limit),
    onSuccess: (settings) => {
      cacheProjectSettings(queryClient, settings, projectSlug ?? projectId);
      invalidateProjectSettings(queryClient, settings.project.id, settings.project.slug);
      void queryClient.invalidateQueries({ queryKey: projectsQueryKey });
      void queryClient.invalidateQueries({ queryKey: allTasksQueryKey });
    },
  });
}

/** POST /projects/:projectId/preview/main/session */
export function useOpenProjectMainPreviewMutation(projectId: string) {
  const { client } = useApi();
  return useMutation({
    mutationFn: () => client.createProjectMainPreviewSession(projectId),
  });
}

/** POST /projects/:projectId/preview/main/demote */
export function useDemoteProjectMainPreviewMutation(projectId: string, projectSlug?: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.demoteProjectMainPreview(projectId),
    onSuccess: () => {
      invalidateProjectSettings(queryClient, projectId, projectSlug);
      void queryClient.invalidateQueries({ queryKey: projectPreviewQueryKey(projectId) });
      void queryClient.invalidateQueries({ queryKey: taskPrefixKey });
    },
  });
}

/** GET /projects/:projectId/preview: latest standalone project preview (no task required). */
export function useProjectPreview(projectId: string | undefined, enabled = true) {
  const { client } = useApi();
  return useQuery({
    queryKey: projectPreviewQueryKey(projectId ?? ""),
    queryFn: () => client.getProjectPreview(projectId!),
    enabled: Boolean(projectId) && enabled,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (status === "STARTING" || status === "STOPPING") return 2_000;
      if (status === "RUNNING") return 15_000;
      return false;
    },
  });
}

/** POST /projects/:projectId/preview/start */
export function useStartProjectPreviewMutation(projectId: string, projectSlug?: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: StartProjectPreviewInputRaw = {}) => client.startProjectPreview(projectId, input),
    onSuccess: (preview) => {
      queryClient.setQueryData(projectPreviewQueryKey(projectId), preview);
      void queryClient.invalidateQueries({ queryKey: projectPreviewQueryKey(projectId) });
      invalidateProjectSettings(queryClient, projectId, projectSlug);
    },
  });
}

/** POST /projects/:projectId/preview/stop */
export function useStopProjectPreviewMutation(projectId: string, projectSlug?: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: StopProjectPreviewInput = {}) => client.stopProjectPreview(projectId, input),
    onSuccess: (preview) => {
      queryClient.setQueryData(projectPreviewQueryKey(projectId), preview);
      void queryClient.invalidateQueries({ queryKey: projectPreviewQueryKey(projectId) });
      invalidateProjectSettings(queryClient, projectId, projectSlug);
    },
  });
}

/** POST /projects/:projectId/preview/extend */
export function useExtendProjectPreviewMutation(projectId: string, projectSlug?: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ExtendPreviewInput = { minutes: 30 }) => client.extendProjectPreview(projectId, input),
    onSuccess: (preview) => {
      queryClient.setQueryData(projectPreviewQueryKey(projectId), preview);
      void queryClient.invalidateQueries({ queryKey: projectPreviewQueryKey(projectId) });
      invalidateProjectSettings(queryClient, projectId, projectSlug);
    },
  });
}

/** POST /projects/:projectId/preview/session */
export function useOpenProjectPreviewMutation(projectId: string) {
  const { client } = useApi();
  return useMutation({
    mutationFn: (input: CreatePreviewSessionInput = { target: "task" }) =>
      client.createProjectPreviewSession(projectId, input),
  });
}

/** POST /projects/:projectId/preview/promote */
export function usePromoteProjectPreviewMutation(projectId: string, projectSlug?: string) {
  const { client } = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.promoteProjectPreview(projectId),
    onSuccess: (preview) => {
      queryClient.setQueryData(projectPreviewQueryKey(projectId), preview);
      void queryClient.invalidateQueries({ queryKey: projectPreviewQueryKey(projectId) });
      invalidateProjectSettings(queryClient, projectId, projectSlug);
      void queryClient.invalidateQueries({ queryKey: taskPrefixKey });
    },
  });
}

/** Every standalone and Main Preview mutation for a project, with combined busy and error state. */
export function useProjectPreviewActions(projectId: string) {
  const start = useStartProjectPreviewMutation(projectId);
  const stop = useStopProjectPreviewMutation(projectId);
  const extend = useExtendProjectPreviewMutation(projectId);
  const open = useOpenProjectPreviewMutation(projectId);
  const promote = usePromoteProjectPreviewMutation(projectId);
  const openMain = useOpenProjectMainPreviewMutation(projectId);
  const demoteMain = useDemoteProjectMainPreviewMutation(projectId);

  return {
    start,
    stop,
    extend,
    open,
    promote,
    openMain,
    demoteMain,
    busy: [start, stop, extend, open, promote, openMain, demoteMain].some((m) => m.isPending),
    /** First mutation error in the order above, if any. */
    error: start.error ??
      stop.error ??
      extend.error ??
      open.error ??
      promote.error ??
      openMain.error ??
      demoteMain.error,
  };
}

export type ProjectPreviewActions = ReturnType<typeof useProjectPreviewActions>;
