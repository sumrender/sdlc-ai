import { Outlet } from "@tanstack/react-router";
import type { AuthMeResponse } from "@sdlc-ai/shared";
import { AppHeader } from "~/components/AppHeader";
import { useProjectsQuery } from "~/lib/settings-query";
import { MobileNav, Sidebar, type SidebarProps } from "./Sidebar";
import { useActiveProject } from "./use-active-project";

/** Authenticated layout: sidebar, header (with the mobile nav) and the routed page. */
export function AppShell({ authMe }: { authMe: AuthMeResponse }) {
  const projectsQuery = useProjectsQuery({ enabled: true });
  const projects = projectsQuery.data ?? [];
  const {
    activeProject,
    onProjectRoute,
    onSettings,
    onTask,
    onBoard,
    onE2e,
    onE2eRun,
    onMcpSettings,
    onOrgSettings,
    onNewProject,
  } = useActiveProject(projects);

  const sidebarProps: SidebarProps = {
    authMe,
    projects,
    projectsPending: projectsQuery.isPending,
    projectsError: projectsQuery.isError,
    onRetryProjects: () => void projectsQuery.refetch(),
    activeProject,
    onProjectRoute,
    onSettings,
    onTask,
    onBoard,
    onE2e,
    onE2eRun,
    onMcpSettings,
    onOrgSettings,
    onNewProject,
  };

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-md focus:ring-2 focus:ring-ring"
      >
        Skip to main content
      </a>
      <Sidebar {...sidebarProps} />
      <div className="flex min-w-0 flex-1 flex-col">
        <AppHeader activeProject={activeProject} mobileMenu={<MobileNav {...sidebarProps} />} />
        <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 focus:outline-none">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
