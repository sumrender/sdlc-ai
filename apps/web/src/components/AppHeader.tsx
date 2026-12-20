import { useState, type ReactNode } from "react";
import { useRouterState } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import type { ProjectSummary } from "@sdlc-ai/shared";
import { BrandMark } from "~/components/BrandMark";
import { Button } from "~/components/ui/button";
import { ModelSelector } from "./ModelSelector";
import { NewTaskDialog } from "./NewTaskDialog";

function getHeaderSectionLabel(pathname: string): string {
  if (pathname === "/settings/org" || pathname === "/settings/org/") return "Organization";
  if (pathname === "/settings/mcp" || pathname === "/settings/mcp/") return "MCP Access";
  if (pathname === "/projects/new" || pathname === "/projects/new/") return "New Project";
  return "Projects";
}

function isProjectOrTaskPath(pathname: string): boolean {
  if (pathname.startsWith("/tasks/")) return true;
  if (pathname.startsWith("/e2e-runs/")) return true;
  if (pathname === "/projects/new" || pathname === "/projects/new/") return false;
  return pathname.startsWith("/projects/");
}

export function AppHeader({
  activeProject,
  mobileMenu,
}: {
  activeProject?: ProjectSummary | null;
  /** Navigation trigger shown below the `md` breakpoint, where the sidebar is hidden. */
  mobileMenu?: ReactNode;
}) {
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isProjectRoute = isProjectOrTaskPath(pathname);
  const showProjectPill = isProjectRoute && Boolean(activeProject);
  const sectionLabel = getHeaderSectionLabel(pathname);
  const newTaskDisabled = !activeProject || activeProject.archivedAt !== null;
  const newTaskDisabledReason = !activeProject
    ? "Create or select a project to start a task"
    : activeProject.archivedAt !== null
      ? "Archived projects cannot accept new tasks"
      : undefined;

  return (
    <header className="sticky top-0 z-30 border-b border-border bg-background/85 backdrop-blur-md">
      <div className="flex h-14 items-center gap-2 px-3 sm:gap-3 sm:px-4 lg:px-6">
        <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
          {mobileMenu}
          <span className="flex shrink-0 items-center gap-2 whitespace-nowrap md:hidden">
            <BrandMark size="sm" />
            <span className="hidden text-sm font-semibold tracking-tight sm:inline">SDLC-AI</span>
          </span>
          <span
            title={
              showProjectPill && activeProject
                ? `${activeProject.name} (${activeProject.owner}/${activeProject.repo})`
                : sectionLabel
            }
            className="min-w-0 truncate text-xs font-medium tracking-tight text-foreground sm:hidden"
          >
            {showProjectPill && activeProject ? activeProject.name : sectionLabel}
          </span>
          {showProjectPill && activeProject ? (
            <span
              title={`${activeProject.owner}/${activeProject.repo}`}
              className="hidden max-w-[14rem] truncate rounded-full border border-border bg-card px-2.5 py-0.5 font-mono text-[11px] font-medium text-foreground shadow-sm sm:inline-block lg:max-w-[22rem]"
            >
              {activeProject.owner}/{activeProject.repo}
            </span>
          ) : (
            <span className="hidden whitespace-nowrap text-xs font-medium tracking-tight text-muted-foreground sm:inline-flex">
              {sectionLabel}
            </span>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2">
          {showProjectPill && <ModelSelector activeProject={activeProject} />}
          <Button
            size="sm"
            onClick={() => setNewTaskOpen(true)}
            disabled={newTaskDisabled}
            title={newTaskDisabledReason}
          >
            <Plus aria-hidden /> New Task
          </Button>
        </div>
      </div>

      <NewTaskDialog
        open={newTaskOpen}
        onOpenChange={setNewTaskOpen}
        defaultProjectId={activeProject && activeProject.archivedAt === null ? activeProject.id : undefined}
      />
    </header>
  );
}
