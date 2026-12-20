import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useMatches, useParams } from "@tanstack/react-router";
import type { BoardTask, ProjectSummary } from "@sdlc-ai/shared";
import { deriveActiveRoute, resolveActiveProject, type ActiveRouteState } from "~/lib/active-route";
import { useE2eRun } from "~/lib/e2e-query";
import { readLastProject } from "~/lib/last-project";
import { allTasksQueryKey } from "~/lib/query-keys";
import { useTaskQuery } from "~/lib/task-query";

function findCachedBoardTaskProjectId(queryClient: QueryClient, taskId: string | null): string | null {
  if (!taskId) return null;
  for (const [, tasks] of queryClient.getQueriesData<readonly BoardTask[]>({ queryKey: allTasksQueryKey })) {
    const match = tasks?.find((t) => t.id === taskId);
    if (match) return match.projectId;
  }
  return null;
}

export type ActiveProjectState = Omit<ActiveRouteState, "urlSlug" | "taskId" | "e2eRunId"> & {
  activeProject: ProjectSummary | null;
};

/**
 * Resolves the current project and section from the matched route (not the
 * pathname). The Task and E2E run lookups only run on their own routes: the
 * ids are null elsewhere, which leaves those queries disabled.
 */
export function useActiveProject(projects: readonly ProjectSummary[]): ActiveProjectState {
  const leafRouteId = useMatches({ select: (matches) => matches[matches.length - 1]?.routeId });
  const params = useParams({ strict: false });
  const { urlSlug, taskId, e2eRunId, ...flags } = deriveActiveRoute(leafRouteId, {
    slug: params.slug,
    id: params.id,
  });

  const taskQuery = useTaskQuery(taskId ?? undefined);
  const e2eRunQuery = useE2eRun(e2eRunId ?? "");
  const queryClient = useQueryClient();
  const taskProjectId = taskQuery.data?.projectId ?? findCachedBoardTaskProjectId(queryClient, taskId);

  const activeProject = resolveActiveProject(projects, {
    urlSlug,
    taskProjectId,
    e2eProjectId: e2eRunQuery.data?.projectId ?? null,
    e2eProjectSlug: e2eRunQuery.data?.projectSlug ?? null,
    savedSlug: readLastProject(),
  });

  return { activeProject, ...flags };
}
