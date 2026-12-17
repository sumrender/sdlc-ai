import { useEffect, useState, type ReactNode } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  HeadContent,
  Link,
  Outlet,
  Scripts,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import {
  Archive,
  Building2,
  ChevronRight,
  FlaskConical,
  FolderGit2,
  KanbanSquare,
  Menu,
  Plug,
  Plus,
  Settings as SettingsIcon,
} from "lucide-react";
import type { AuthMeResponse, BoardTask, ProjectSummary } from "@sdlc-ai/shared";
import { AppHeader } from "~/components/AppHeader";
import { BrandMark } from "~/components/BrandMark";
import { NoOrganizationScreen } from "~/components/NoOrganizationScreen";
import { OrgSwitcher, SidebarUserFooter } from "~/components/OrgSwitcher";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "~/components/ui/dialog";
import { ApiRequestError, type ApiClient } from "~/lib/api";
import { useApi } from "~/lib/api-context";
import { resetClientSessionCache, useAuthMe, useSessionSync } from "~/lib/auth-query";
import { useE2eRun } from "~/lib/e2e-query";
import { LAST_PROJECT_STORAGE_KEY, allTasksQueryKey, authMeQueryKey } from "~/lib/query-keys";
import { sanitizeReturnTo } from "~/lib/safe-url";
import { useProjectsQuery } from "~/lib/settings-query";
import { useTaskQuery } from "~/lib/task-query";
import { cn } from "~/lib/utils";
import "../styles.css";

export interface RouterContext {
  queryClient: QueryClient;
  api: ApiClient;
}

export const Route = createRootRouteWithContext<RouterContext>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "SDLC-AI" },
    ],
    links: [
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Doto:wght@500..800&family=JetBrains+Mono:wght@400;500;600&family=Rethink+Sans:wght@400;500;600;700&display=swap",
      },
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
    ],
  }),
  component: RootComponent,
});

function safeDecodeParam(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function findCachedBoardTaskProjectId(queryClient: QueryClient, taskId: string | null): string | null {
  if (!taskId) return null;
  for (const [, tasks] of queryClient.getQueriesData<readonly BoardTask[]>({ queryKey: allTasksQueryKey })) {
    const match = tasks?.find((t) => t.id === taskId);
    if (match) return match.projectId;
  }
  return null;
}

function useActiveProject(projects: readonly ProjectSummary[]): {
  activeProject: ProjectSummary | null;
  onSettings: boolean;
  onTask: boolean;
  onBoard: boolean;
  onE2e: boolean;
  onE2eRun: boolean;
  onMcpSettings: boolean;
  onOrgSettings: boolean;
} {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const match = pathname.match(/^\/projects\/([^/]+)(?:\/(e2e|settings))?\/?$/);
  const rawSlug = safeDecodeParam(match?.[1]);
  const urlSlug = rawSlug && rawSlug !== "new" ? rawSlug : null;
  const subRoute = match?.[2] ?? null;
  const onSettings = Boolean(urlSlug && subRoute === "settings");
  const onE2eList = Boolean(urlSlug && subRoute === "e2e");
  const e2eMatch = pathname.match(/^\/e2e-runs\/([^/]+)\/?$/);
  const e2eRunId = safeDecodeParam(e2eMatch?.[1]);
  const onE2eRun = Boolean(e2eRunId);
  const onE2e = onE2eList || onE2eRun;
  const onTask = pathname.startsWith("/tasks/");
  const onMcpSettings = pathname === "/settings/mcp" || pathname === "/settings/mcp/";
  const onOrgSettings = pathname === "/settings/org" || pathname === "/settings/org/";
  const onBoard = Boolean(urlSlug && !onSettings && !onE2eList);

  const taskMatch = pathname.match(/^\/tasks\/([^/]+)\/?$/);
  const taskId = safeDecodeParam(taskMatch?.[1]);
  const taskQuery = useTaskQuery(taskId ?? undefined);
  const e2eRunQuery = useE2eRun(e2eRunId ?? "");
  const queryClient = useQueryClient();
  const taskProjectId = taskQuery.data?.projectId ?? findCachedBoardTaskProjectId(queryClient, taskId);
  const e2eProjectId = e2eRunQuery.data?.projectId ?? null;
  const e2eProjectSlug = e2eRunQuery.data?.projectSlug ?? null;

  const savedSlug = typeof window !== "undefined" ? window.localStorage.getItem(LAST_PROJECT_STORAGE_KEY) : null;
  const activeProject =
    (urlSlug ? projects.find((p) => p.slug === urlSlug) : undefined) ??
    (taskProjectId ? projects.find((p) => p.id === taskProjectId) : undefined) ??
    (e2eProjectId ? projects.find((p) => p.id === e2eProjectId) : undefined) ??
    (e2eProjectSlug ? projects.find((p) => p.slug === e2eProjectSlug) : undefined) ??
    (savedSlug ? projects.find((p) => p.slug === savedSlug && p.archivedAt === null) : undefined) ??
    projects.find((p) => p.archivedAt === null) ??
    null;

  return { activeProject, onSettings, onTask, onBoard, onE2e, onE2eRun, onMcpSettings, onOrgSettings };
}

function RootComponent() {
  const { client } = useApi();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  const navigate = useNavigate();
  const isPublicAuthRoute =
    pathname === "/login" || pathname === "/login/" || pathname.startsWith("/invite/");
  const isStandaloneAuthedRoute =
    pathname === "/oauth/authorize" || pathname === "/oauth/authorize/";

  const queryClient = useQueryClient();
  const authMe = useAuthMe();
  useSessionSync();
  const authErrorStatus =
    authMe.isError && authMe.error instanceof ApiRequestError ? authMe.error.status : null;
  const isUnauthorized = authErrorStatus === 401;
  // A valid session whose user belongs to no organization (left or deleted the last one).
  const isNoOrganization = authErrorStatus === 403;
  const hasStaleSession = isUnauthorized && authMe.data !== undefined;

  // The session is gone (any request that got a 401 re-validates `/auth/me`,
  // see router.tsx). Drop the previous user's cached data, including the stale
  // session payload, so nothing renders as signed-in. `hasStaleSession` turns
  // false once the reset lands, which makes this run once per expiry.
  useEffect(() => {
    if (!hasStaleSession) return;
    void resetClientSessionCache(queryClient, { announce: false }).then(() =>
      queryClient.resetQueries({ queryKey: authMeQueryKey }),
    );
  }, [hasStaleSession, queryClient]);

  useEffect(() => {
    if (isPublicAuthRoute) return;
    if (isUnauthorized) {
      void navigate({
        to: "/login",
        search: { returnTo: sanitizeReturnTo(`${pathname}${searchStr ?? ""}`) },
        replace: true,
      });
    }
  }, [isPublicAuthRoute, isUnauthorized, navigate, pathname, searchStr]);

  if (isPublicAuthRoute) {
    return (
      <RootDocument>
        <div className="min-h-screen bg-background text-foreground">
          <Outlet />
        </div>
      </RootDocument>
    );
  }

  if (authMe.isPending) {
    return (
      <RootDocument>
        <div className="flex min-h-screen items-center justify-center bg-background text-sm text-muted-foreground">
          Loading control plane…
        </div>
      </RootDocument>
    );
  }

  if (isUnauthorized) {
    return (
      <RootDocument>
        <div className="flex min-h-screen items-center justify-center bg-background text-sm text-muted-foreground">
          Redirecting to sign in…
        </div>
      </RootDocument>
    );
  }

  if (isNoOrganization) {
    return (
      <RootDocument>
        <NoOrganizationScreen reason={authMe.error instanceof Error ? authMe.error.message : "No organization"} />
      </RootDocument>
    );
  }

  if (authMe.isError || !authMe.data) {
    return (
      <RootDocument>
        <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-background p-6 text-center">
          <p role="alert" className="max-w-md rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            Could not load session: {authMe.error instanceof Error ? authMe.error.message : "Unknown error"}
          </p>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => void authMe.refetch()}>
              Retry
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void client.logout().then(() => authMe.refetch())}
            >
              Sign out
            </Button>
          </div>
        </div>
      </RootDocument>
    );
  }

  if (isStandaloneAuthedRoute) {
    return (
      <RootDocument>
        <div className="min-h-screen bg-background text-foreground">
          <Outlet />
        </div>
      </RootDocument>
    );
  }

  return (
    <RootDocument>
      <AuthenticatedShell authMe={authMe.data} />
    </RootDocument>
  );
}

function AuthenticatedShell({ authMe }: { authMe: AuthMeResponse }) {
  const projectsQuery = useProjectsQuery({ enabled: true });
  const projects = projectsQuery.data ?? [];
  const { activeProject, onSettings, onTask, onBoard, onE2e, onE2eRun, onMcpSettings, onOrgSettings } =
    useActiveProject(projects);

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      <Sidebar
        authMe={authMe}
        projects={projects}
        activeProject={activeProject}
        onSettings={onSettings}
        onTask={onTask}
        onBoard={onBoard}
        onE2e={onE2e}
        onE2eRun={onE2eRun}
        onMcpSettings={onMcpSettings}
        onOrgSettings={onOrgSettings}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <AppHeader
          activeProject={activeProject}
          mobileMenu={
            <MobileNav
              authMe={authMe}
              projects={projects}
              activeProject={activeProject}
              onSettings={onSettings}
              onTask={onTask}
              onBoard={onBoard}
              onE2e={onE2e}
              onE2eRun={onE2eRun}
              onMcpSettings={onMcpSettings}
              onOrgSettings={onOrgSettings}
            />
          }
        />
        <main className="min-w-0 flex-1">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

interface SidebarProps {
  authMe: AuthMeResponse;
  projects: readonly ProjectSummary[];
  activeProject: ProjectSummary | null;
  onSettings: boolean;
  onTask: boolean;
  onBoard: boolean;
  onE2e: boolean;
  onE2eRun: boolean;
  onMcpSettings: boolean;
  onOrgSettings: boolean;
}

function Sidebar(props: SidebarProps) {
  return (
    <aside className="hidden w-60 shrink-0 flex-col border-r border-border bg-card md:flex">
      <SidebarContent {...props} />
    </aside>
  );
}

/**
 * The sidebar is hidden below the `md` breakpoint, which used to leave small
 * screens with no way to change project, reach settings, switch organization
 * or sign out. This opens the same navigation in a sheet.
 */
function MobileNav(props: SidebarProps) {
  const [open, setOpen] = useState(false);
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  // Following any link in the sheet closes it.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 w-8 shrink-0 px-0 md:hidden"
          aria-label="Open navigation menu"
          data-testid="mobile-nav-trigger"
        >
          <Menu aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent
        data-testid="mobile-nav"
        aria-describedby={undefined}
        className="left-0 top-0 flex h-full max-h-none w-72 max-w-[85vw] translate-x-0 translate-y-0 flex-col gap-0 overflow-y-auto rounded-none border-y-0 border-l-0 p-0 data-[state=closed]:zoom-out-100 data-[state=open]:zoom-in-100 md:hidden"
      >
        <DialogTitle className="sr-only">Navigation</DialogTitle>
        <SidebarContent {...props} />
      </DialogContent>
    </Dialog>
  );
}

function SidebarContent({
  authMe,
  projects,
  activeProject,
  onSettings,
  onTask,
  onBoard,
  onE2e,
  onE2eRun,
  onMcpSettings,
  onOrgSettings,
}: SidebarProps) {
  const activeProjects = projects.filter((p) => p.archivedAt === null);
  const archivedProjects = projects.filter((p) => p.archivedAt !== null);
  const projectSwitchTo = onSettings
    ? "/projects/$slug/settings"
    : onE2e
      ? "/projects/$slug/e2e"
      : "/projects/$slug";

  return (
    <>
      <div className="flex items-center gap-2 border-b border-border px-4 py-3.5">
        <BrandMark size="md" />
        <div className="min-w-0 leading-tight">
          <p className="truncate text-[13px] font-semibold">SDLC-AI</p>
          <p className="truncate text-[11px] text-muted-foreground">Control plane</p>
        </div>
      </div>

      <OrgSwitcher authMe={authMe} />

      <nav className="flex flex-col gap-4 overflow-auto px-3 py-4 text-[13px]">
        <div>
          <div className="flex items-center justify-between px-2 pb-1.5">
            <p className="text-[11px] font-medium text-muted-foreground">Projects</p>
            <Link
              to="/projects/new"
              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <Plus className="h-3 w-3" aria-hidden /> New
            </Link>
          </div>
          {activeProjects.length === 0 ? (
            <p className="px-2 py-1 text-xs text-muted-foreground">No active projects</p>
          ) : (
            <div className="flex flex-col gap-0.5">
              {activeProjects.map((p) => {
                const isCurrent = activeProject?.id === p.id;
                return (
                  <Link
                    key={p.id}
                    to={projectSwitchTo}
                    params={{ slug: p.slug }}
                    className={cn(
                      "flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 transition-colors hover:bg-secondary/70",
                      isCurrent ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {isCurrent ? (
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand" aria-hidden />
                      ) : (
                        <FolderGit2 className="h-4 w-4 shrink-0" aria-hidden />
                      )}
                      <span className="truncate">{p.name}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <span className="rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] tabular text-muted-foreground">
                        {p.activeTaskCount}/{p.maxConcurrentTasks}
                      </span>
                    </span>
                  </Link>
                );
              })}
            </div>
          )}
          {archivedProjects.length > 0 && (
            <details className="group mt-2">
              <summary className="flex cursor-pointer list-none items-center gap-1 px-2 py-1 text-[11px] font-medium text-muted-foreground hover:text-foreground">
                <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" aria-hidden />
                <Archive className="h-3 w-3" aria-hidden />
                <span>Archived ({archivedProjects.length})</span>
              </summary>
              <div className="mt-0.5 flex flex-col gap-0.5">
                {archivedProjects.map((p) => {
                  const isCurrent = activeProject?.id === p.id;
                  return (
                    <Link
                      key={p.id}
                      to={projectSwitchTo}
                      params={{ slug: p.slug }}
                      className={cn(
                        "flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 opacity-65 transition-colors hover:bg-secondary/70 hover:opacity-100",
                        isCurrent ? "bg-secondary font-medium text-foreground opacity-100" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <FolderGit2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                        <span className="truncate">{p.name}</span>
                      </span>
                    </Link>
                  );
                })}
              </div>
            </details>
          )}
        </div>

        {activeProject && (
          <div>
            <p className="truncate px-2 pb-1.5 text-[11px] font-medium text-muted-foreground" title={activeProject.name}>
              {activeProject.name}
            </p>
            <div className="flex flex-col gap-0.5">
              <Link
                to="/projects/$slug"
                params={{ slug: activeProject.slug }}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 transition-colors hover:bg-secondary/70",
                  onBoard || onTask ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <KanbanSquare className="h-4 w-4 shrink-0" aria-hidden />
                Board
              </Link>
              {onTask && (
                <span className="ml-4 border-l border-border pl-3 py-1 text-xs font-medium text-foreground">
                  Task detail
                </span>
              )}
              <Link
                to="/projects/$slug/e2e"
                params={{ slug: activeProject.slug }}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 transition-colors hover:bg-secondary/70",
                  onE2e ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <FlaskConical className="h-4 w-4 shrink-0" aria-hidden />
                E2E Runs
              </Link>
              {onE2eRun && (
                <span className="ml-4 border-l border-border pl-3 py-1 text-xs font-medium text-foreground">
                  Run detail
                </span>
              )}
              <Link
                to="/projects/$slug/settings"
                params={{ slug: activeProject.slug }}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 transition-colors hover:bg-secondary/70",
                  onSettings ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <SettingsIcon className="h-4 w-4 shrink-0" aria-hidden />
                Settings
              </Link>
            </div>
          </div>
        )}

        <div>
          <p className="px-2 pb-1.5 text-[11px] font-medium text-muted-foreground">Control Plane</p>
          <div className="flex flex-col gap-0.5">
            <Link
              to="/settings/org"
              className={cn(
                "flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 transition-colors hover:bg-secondary/70",
                onOrgSettings ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Building2 className="h-4 w-4" aria-hidden />
              Organization
            </Link>
            <Link
              to="/settings/mcp"
              className={cn(
                "flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 transition-colors hover:bg-secondary/70",
                onMcpSettings ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Plug className="h-4 w-4" aria-hidden />
              MCP Access
            </Link>
          </div>
        </div>
      </nav>

      <SidebarUserFooter authMe={authMe} />
    </>
  );
}

function RootDocument({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}
