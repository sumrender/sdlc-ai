import type { ProjectSummary } from "@sdlc-ai/shared";
import type { FileRoutesById } from "../routeTree.gen";

/** Every route id the generated route tree knows (including `__root__`, the leaf of a not-found page). */
export type AppRouteId = keyof FileRoutesById;

/** Path params of whichever route is active (`useParams({ strict: false })`). */
export interface ActiveRouteParams {
  slug?: string;
  id?: string;
}

/** Which part of the app the leaf route belongs to, as the sidebar and header need it. */
export interface ActiveRouteState {
  /** Project slug from a `/projects/$slug/...` route. */
  urlSlug: string | null;
  /** Task id on `/tasks/$id`. */
  taskId: string | null;
  /** E2E run id on `/e2e-runs/$id`. */
  e2eRunId: string | null;
  onProjectRoute: boolean;
  onSettings: boolean;
  onTask: boolean;
  onBoard: boolean;
  onE2e: boolean;
  onE2eRun: boolean;
  onMcpSettings: boolean;
  onOrgSettings: boolean;
  onNewProject: boolean;
}

const PROJECT_ROUTE_IDS: ReadonlySet<AppRouteId> = new Set<AppRouteId>([
  "/projects/$slug/",
  "/projects/$slug/e2e",
  "/projects/$slug/settings",
]);

function nonEmpty(value: string | undefined): string | null {
  return value ? value : null;
}

/** Derives the active section of the app from the leaf route match (replaces pathname regexes). */
export function deriveActiveRoute(leafRouteId: AppRouteId | undefined, params: ActiveRouteParams): ActiveRouteState {
  const urlSlug = leafRouteId && PROJECT_ROUTE_IDS.has(leafRouteId) ? nonEmpty(params.slug) : null;
  const onTask = leafRouteId === "/tasks/$id";
  const taskId = onTask ? nonEmpty(params.id) : null;
  const e2eRunId = leafRouteId === "/e2e-runs/$id" ? nonEmpty(params.id) : null;
  const onSettings = Boolean(urlSlug) && leafRouteId === "/projects/$slug/settings";
  const onE2eList = Boolean(urlSlug) && leafRouteId === "/projects/$slug/e2e";
  const onE2eRun = Boolean(e2eRunId);
  return {
    urlSlug,
    taskId,
    e2eRunId,
    onProjectRoute: Boolean(urlSlug) || onTask || onE2eRun,
    onSettings,
    onTask,
    onBoard: Boolean(urlSlug) && !onSettings && !onE2eList,
    onE2e: onE2eList || onE2eRun,
    onE2eRun,
    onMcpSettings: leafRouteId === "/settings/mcp",
    onOrgSettings: leafRouteId === "/settings/org",
    onNewProject: leafRouteId === "/projects/new",
  };
}

export interface ActiveProjectHints {
  urlSlug: string | null;
  taskProjectId: string | null;
  e2eProjectId: string | null;
  e2eProjectSlug: string | null;
  /** Last project the user opened (from localStorage). */
  savedSlug: string | null;
}

/**
 * Picks the project the shell should treat as current, in priority order: the
 * URL slug, the open Task's project, the open E2E run's project (by id, then
 * slug), the last opened non-archived project, then the first non-archived one.
 */
export function resolveActiveProject<P extends Pick<ProjectSummary, "id" | "slug" | "archivedAt">>(
  projects: readonly P[],
  hints: ActiveProjectHints,
): P | null {
  const { urlSlug, taskProjectId, e2eProjectId, e2eProjectSlug, savedSlug } = hints;
  return (
    (urlSlug ? projects.find((p) => p.slug === urlSlug) : undefined) ??
    (taskProjectId ? projects.find((p) => p.id === taskProjectId) : undefined) ??
    (e2eProjectId ? projects.find((p) => p.id === e2eProjectId) : undefined) ??
    (e2eProjectSlug ? projects.find((p) => p.slug === e2eProjectSlug) : undefined) ??
    (savedSlug ? projects.find((p) => p.slug === savedSlug && p.archivedAt === null) : undefined) ??
    projects.find((p) => p.archivedAt === null) ??
    null
  );
}
