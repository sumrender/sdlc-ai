import { Link } from "@tanstack/react-router";
import { Play, RefreshCw } from "lucide-react";
import type { ProjectDetail } from "@sdlc-ai/shared";
import { Button } from "~/components/ui/button";

export interface E2eRunsHeaderProps {
  slug: string;
  project: ProjectDetail | null;
  isRefreshing: boolean;
  refreshDisabled: boolean;
  onRefresh: () => void;
  runDisabled: boolean;
  onRun: () => void;
}

export function E2eRunsHeader({
  slug,
  project,
  isRefreshing,
  refreshDisabled,
  onRefresh,
  runDisabled,
  onRun,
}: E2eRunsHeaderProps) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <nav aria-label="Breadcrumb" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
          <Link to="/projects/$slug" params={{ slug }} className="hover:text-foreground hover:underline">
            {project?.name ?? slug}
          </Link>
          <span aria-hidden>/</span>
          <span className="font-medium text-foreground">E2E Runs</span>
        </nav>
        <h1 className="mt-1.5 text-2xl font-medium tracking-[-0.025em]">E2E Runs</h1>
        <p className="mt-1 text-[13px] text-muted-foreground">
          {project
            ? `Spin up ${project.owner}/${project.repo} with configured sidecars and run manifest E2E suites without creating a coding task.`
            : "Spin up an isolated environment with configured sidecars and run manifest E2E suites without creating a coding task."}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={onRefresh}
          disabled={refreshDisabled}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} aria-hidden />
          Refresh
        </Button>
        <Button
          size="sm"
          onClick={onRun}
          disabled={runDisabled}
        >
          <Play className="h-3.5 w-3.5" aria-hidden /> Run Ephemeral E2E
        </Button>
      </div>
    </header>
  );
}
