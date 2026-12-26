import { useEffect, useState } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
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
import type { AuthMeResponse, ProjectSummary } from "@sdlc-ai/shared";
import { BrandMark } from "~/components/BrandMark";
import { OrgSwitcher, SidebarUserFooter } from "~/components/OrgSwitcher";
import { Button } from "~/components/ui/button";
import { ErrorBanner } from "~/components/ui/error-banner";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "~/components/ui/dialog";
import { cn } from "~/lib/utils";

export interface SidebarProps {
  authMe: AuthMeResponse;
  projects: readonly ProjectSummary[];
  projectsPending: boolean;
  projectsError: boolean;
  onRetryProjects: () => void;
  activeProject: ProjectSummary | null;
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

export function Sidebar(props: SidebarProps) {
  return (
    <aside
      aria-label="Primary sidebar"
      className="hidden w-60 shrink-0 flex-col border-r border-border bg-card md:flex"
    >
      <SidebarContent {...props} />
    </aside>
  );
}

/**
 * The sidebar is hidden below the `md` breakpoint, which used to leave small
 * screens with no way to change project, reach settings, switch organization
 * or sign out. This opens the same navigation in a sheet.
 */
export function MobileNav(props: SidebarProps) {
  const [open, setOpen] = useState(false);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const activeOrgId = props.authMe.activeOrg.id;

  // Following any link or switching organizations closes the sheet.
  useEffect(() => {
    setOpen(false);
  }, [pathname, activeOrgId]);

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
  projectsPending,
  projectsError,
  onRetryProjects,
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
}: SidebarProps) {
  const activeProjects = projects.filter((p) => p.archivedAt === null);
  const archivedProjects = projects.filter((p) => p.archivedAt !== null);
  const isArchivedActive = Boolean(
    onProjectRoute && activeProject && archivedProjects.some((p) => p.id === activeProject.id),
  );
  const [archivedOpen, setArchivedOpen] = useState(isArchivedActive);

  useEffect(() => {
    if (isArchivedActive) setArchivedOpen(true);
  }, [isArchivedActive]);

  const projectSwitchTo = onSettings
    ? "/projects/$slug/settings"
    : onE2e
      ? "/projects/$slug/e2e"
      : "/projects/$slug";

  return (
    <>
      <Link
        to="/"
        className="flex items-center gap-2 border-b border-border px-4 py-3.5 transition-colors hover:bg-secondary/40"
      >
        <BrandMark size="md" />
        <div className="min-w-0 leading-tight">
          <p className="truncate text-[13px] font-semibold">SDLC-AI</p>
          <p className="truncate text-[11px] text-muted-foreground">Control plane</p>
        </div>
      </Link>

      <OrgSwitcher authMe={authMe} />

      <nav aria-label="Navigation" className="flex flex-col gap-4 overflow-auto px-3 py-4 text-[13px]">
        <div>
          <div className="flex items-center justify-between px-2 pb-1.5">
            <p className="text-[11px] font-medium text-muted-foreground">Projects</p>
            <Link
              to="/projects/new"
              aria-current={onNewProject ? "page" : undefined}
              className={cn(
                "inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors hover:bg-secondary hover:text-foreground",
                onNewProject ? "bg-secondary text-foreground" : "text-muted-foreground",
              )}
            >
              <Plus className="h-3 w-3" aria-hidden /> New
            </Link>
          </div>
          {projectsPending ? (
            <div className="flex flex-col gap-1 px-1" aria-busy="true" aria-label="Loading projects">
              <div className="h-7 animate-pulse rounded-lg bg-secondary/60" />
              <div className="h-7 animate-pulse rounded-lg bg-secondary/40" />
              <div className="h-7 animate-pulse rounded-lg bg-secondary/30" />
            </div>
          ) : projectsError ? (
            <ErrorBanner className="rounded-lg bg-red-50/70 px-2.5">
              <p>Could not load projects.</p>
              <button
                type="button"
                onClick={onRetryProjects}
                className="mt-1 font-medium underline underline-offset-2 hover:text-red-900"
              >
                Retry
              </button>
            </ErrorBanner>
          ) : activeProjects.length === 0 ? (
            <p className="px-2 py-1 text-xs text-muted-foreground">No active projects</p>
          ) : (
            <div className="flex flex-col gap-0.5">
              {activeProjects.map((p) => {
                const isCurrent = onProjectRoute && activeProject?.id === p.id;
                const slotLabel = `${p.activeTaskCount} of ${p.maxConcurrentTasks} concurrent task slots in use`;
                return (
                  <Link
                    key={p.id}
                    to={projectSwitchTo}
                    params={{ slug: p.slug }}
                    aria-current={isCurrent ? "page" : undefined}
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
                      <span
                        title={slotLabel}
                        aria-label={slotLabel}
                        className="rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] tabular text-muted-foreground"
                      >
                        {p.activeTaskCount}/{p.maxConcurrentTasks}
                      </span>
                    </span>
                  </Link>
                );
              })}
            </div>
          )}
          {!projectsPending && !projectsError && archivedProjects.length > 0 && (
            <details
              open={archivedOpen}
              onToggle={(e) => setArchivedOpen(e.currentTarget.open)}
              className="group mt-2"
            >
              <summary className="flex cursor-pointer list-none items-center gap-1 px-2 py-1 text-[11px] font-medium text-muted-foreground hover:text-foreground">
                <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" aria-hidden />
                <Archive className="h-3 w-3" aria-hidden />
                <span>Archived ({archivedProjects.length})</span>
              </summary>
              <div className="mt-0.5 flex flex-col gap-0.5">
                {archivedProjects.map((p) => {
                  const isCurrent = onProjectRoute && activeProject?.id === p.id;
                  return (
                    <Link
                      key={p.id}
                      to={projectSwitchTo}
                      params={{ slug: p.slug }}
                      aria-current={isCurrent ? "page" : undefined}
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
                aria-current={onBoard ? "page" : undefined}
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
                aria-current={onE2e && !onE2eRun ? "page" : undefined}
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
                aria-current={onSettings ? "page" : undefined}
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
              aria-current={onOrgSettings ? "page" : undefined}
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
              aria-current={onMcpSettings ? "page" : undefined}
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
