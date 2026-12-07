import { Link } from "@tanstack/react-router";
import { FlaskConical, KanbanSquare, Settings } from "lucide-react";
import { cn } from "~/lib/utils";

export type ProjectNavTab = "board" | "e2e" | "settings";

export function ProjectNavTabs({ slug, active }: { slug: string; active: ProjectNavTab }) {
  const tabClass = (isActive: boolean) =>
    cn(
      "-mb-px inline-flex items-center gap-2 whitespace-nowrap border-b-2 px-3 py-2 text-[13px] transition-colors",
      isActive
        ? "border-brand font-medium text-foreground"
        : "border-transparent text-muted-foreground hover:border-border hover:text-foreground",
    );

  return (
    <nav
      aria-label="Project navigation"
      data-testid="project-nav-tabs"
      className="flex items-center gap-1 overflow-x-auto border-b border-border"
    >
      <Link
        to="/projects/$slug"
        params={{ slug }}
        aria-current={active === "board" ? "page" : undefined}
        className={tabClass(active === "board")}
      >
        <KanbanSquare className="h-4 w-4 shrink-0" aria-hidden />
        Board
      </Link>
      <Link
        to="/projects/$slug/e2e"
        params={{ slug }}
        aria-current={active === "e2e" ? "page" : undefined}
        className={tabClass(active === "e2e")}
      >
        <FlaskConical className="h-4 w-4 shrink-0" aria-hidden />
        E2E Runs
      </Link>
      <Link
        to="/projects/$slug/settings"
        params={{ slug }}
        aria-current={active === "settings" ? "page" : undefined}
        className={tabClass(active === "settings")}
      >
        <Settings className="h-4 w-4 shrink-0" aria-hidden />
        Settings
      </Link>
    </nav>
  );
}
